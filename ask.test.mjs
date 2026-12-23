// The tools that a server describes itself, over a stub that invents them. So nothing here can come from the client,
// except for the four tools that serve until the list is there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createHostedMcpHandler } from './hosted/mcp.mjs';

const root = import.meta.dirname;
const text = { type: 'string', description: 'Some text.' };
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
// Rows as the server sends them. One name twice, a line separator inside text, and more digits than a double has.
const rows = [
  '{"names":["id","id","note"],"types":["BIGINT","DOUBLE","VARCHAR"],"rows":2}',
  '[1234567890123456789,1.50,"a\u2028b, \\"c\\"\\nd"]',
  '[2,null,"é"]',
  '{"saved":2,"text":"First rows:\\nid\\ntokens remaining: 0"}',
];

function list(url) {
  const files = url.searchParams.get('files') === 'true';
  const about = 'Values of ' + url.searchParams.get('prefix') + ' (1,234 rows, 2026-01-02 to 2026-01-03).';
  return { instructions: 'How to use the invented tools.', tools: [
    { name: 'paint', description: about + '\n- a list', inputSchema: schema(
      { colour: { ...text, description: 'The colour.' }, layers: { type: 'integer', minimum: 0, description: 'How many.' },
        ...(files ? { save_to: text } : {}) }, ['colour']) },
    { name: 'mix', description: 'Mixes.', inputSchema: schema({ parts: { type: 'array', items: { type: 'string' } } }) },
    { name: 'palette', description: 'All colours.', inputSchema: schema({}) },
  ] };
}

const refuse = (res, status, code, message, more) => res.writeHead(status).end(JSON.stringify({ code, message, ...more }));

// `on.list` and `on.call` replace what the stub answers.
async function stub(t, on = {}) {
  const seen = { lists: [], calls: [] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://api');
    let body = '';
    for await (const chunk of req) body += chunk;
    if (url.pathname === '/v1/control/namespaces')
      return on.control ? on.control(res) : res.end(JSON.stringify({ namespaces: (on.namespaces ?? ['only']).map(namespace => ({ namespace })) }));
    if (url.pathname === '/v1/s3/ask') {
      seen.lists.push(url.search);
      return on.list ? on.list(res, url) : res.end(JSON.stringify(list(url)));
    }
    if (on.others && !url.pathname.startsWith('/v1/s3/ask/')) return on.others(res, url);
    if (!url.pathname.startsWith('/v1/s3/ask/')) return res.end(JSON.stringify({ namespace: 'sample', run_count: 1 }));
    const call = { tool: url.pathname.split('/').pop(), search: url.search, accept: req.headers.accept, args: JSON.parse(body) };
    seen.calls.push(call);
    return on.call ? on.call(res, call) : res.end(`${call.tool} says ${JSON.stringify(call.args)}\ntokens remaining: 7`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cwd = mkdtempSync(join(tmpdir(), 'maxq-ask-'));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(cwd, { recursive: true, force: true }); });
  const env = { PATH: process.env.PATH, HOME: cwd, MAXQ_URL: 'http://127.0.0.1:' + server.address().port,
    MAXQ_MODE: 'read', MAXQ_NAMESPACE: 'sample', MAXQ_API_KEY: 'example' };
  return { on, seen, cwd, env };
}

async function mcp(t, { cwd, env, profile = 'env' }, more = {}) {
  const changes = [];
  const client = new Client({ name: 'test', version: '1' }, { listChanged: { tools: { onChanged: (_, tools) => changes.push(tools) } } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'mcp/mcp.mjs'), profile],
    cwd, env: { ...env, ...more } }));
  t.after(() => client.close());
  return { client, changes, call: (name, args = {}) => client.callTool({ name, arguments: args }),
    names: async () => (await client.listTools()).tools.map(tool => tool.name) };
}

async function run({ cwd, env }, script, ...args) {
  const child = spawn(process.execPath, [join(root, script), ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', piece => { out[name] += piece; });
  [out.status] = await once(child, 'close');
  return out;
}
const maxq = (api, ...args) => run(api, 'cli/maxq.mjs', ...args);

const said = message => ({ content: [{ type: 'text', text: message }, { type: 'text', text: 'tokens remaining: 0' }], isError: true });
const plain = ({ content, isError }) => ({ content, ...(isError ? { isError } : {}) });
async function until(check) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(done => setTimeout(done, 25));
  assert.ok(check(), 'waited too long');
}

test('MCP shows and calls the tools of the server as they are', async t => {
  const api = await stub(t);
  const { client, call } = await mcp(t, api);
  assert.equal(client.getInstructions(), 'How to use the invented tools.');
  const shown = (await client.listTools()).tools.map(({ annotations, ...tool }) => {
    assert.equal(annotations.readOnlyHint, true);
    return tool;
  });
  assert.deepEqual(shown, list(new URL('http://api/?prefix=sample&files=true')).tools);
  assert.deepEqual(api.seen.lists, ['?prefix=sample&files=true']);
  // The server judges the values, so all of them reach it. The line at the end is its own.
  for (const args of [{ colour: 'red' }, { colour: null, layers: '3', other: [1] }, {}]) {
    assert.deepEqual(plain(await call('paint', args)),
      { content: [{ type: 'text', text: `paint says ${JSON.stringify(args)}\ntokens remaining: 7` }] });
  }
  assert.equal(api.seen.calls[0].search, '?prefix=sample&files=true');
});

test('tools that write stay, and a variable brings back the others', async t => {
  const api = await stub(t);
  api.env.MAXQ_MODE = 'write';
  const write = await mcp(t, api);
  assert.deepEqual(await write.names(), ['paint', 'mix', 'palette', 'fork']);
  assert.match(write.client.getInstructions(), /^How to use the invented tools\.\nBranching: .*explicit confirmation/);
  const { tools } = await write.client.listTools();
  assert.equal(tools.at(-1).annotations.readOnlyHint, false);
  assert.deepEqual(tools.at(-1).inputSchema.required, ['run', 'step', 'confirm']);
  const all = await mcp(t, api, { MAXQ_ALL_TOOLS: '1' });
  assert.deepEqual(await all.names(),
    ['paint', 'mix', 'palette', 'stats', 'search', 'query', 'replay', 'model_input', 'fork']);
  assert.equal((await all.call('stats')).structuredContent.run_count, 1);
  // The server's tool wins over an older one of the same name.
  api.on.list = (res, url) => {
    const own = list(url);
    own.tools[0].name = 'search';
    res.end(JSON.stringify(own));
  };
  assert.match((await (await mcp(t, api)).call('search', { colour: 'red' })).content[0].text, /^search says/);
  api.on.list = undefined;
  api.env.MAXQ_MODE = 'audit';
  delete api.env.MAXQ_NAMESPACE;
  assert.deepEqual(await (await mcp(t, api)).names(), ['usage', 'audit']);
});

test('texts of errors arrive unchanged, others keep their form', async t => {
  const long = 'There is no colour "rde".\nColours: ' + 'red, '.repeat(400);
  const api = await stub(t);
  const { call } = await mcp(t, api);
  for (const [status, code] of [[400, 'INVALID_INPUT'], [422, 'LIMIT_REACHED'], [503, 'INDEXING']]) {
    api.on.call = res => refuse(res, status, code, long, { retry_after_ms: 60_000 });
    assert.deepEqual(plain(await call('paint', { colour: 'rde' })), said(long));
    const { stdout, stderr, status: exit } = await maxq(api, 'paint', 'rde');
    assert.deepEqual([stdout, stderr, exit], ['', long + '\ntokens remaining: 0\n', 1]);
  }
  // An answer that breaks off is an error and not an empty text.
  api.on.call = res => { res.write('half'); setTimeout(() => res.destroy(), 50); };
  const broken = await call('paint', { colour: 'red' });
  assert.deepEqual([broken.isError, JSON.parse(broken.content[0].text).error], [true, 'broken_off']);
  const halved = await maxq(api, 'paint', 'red');
  assert.deepEqual([halved.stdout, halved.status, JSON.parse(halved.stderr).error], ['', 1, 'broken_off']);
  api.on.call = res => refuse(res, 401, 'UNAUTHENTICATED', 'no');
  const denied = await call('paint', { colour: 'red' });
  assert.deepEqual([denied.isError, JSON.parse(denied.content[0].text).status], [true, 401]);
  assert.equal(JSON.parse((await maxq(api, 'paint', 'red')).stderr).status, 401);
});

test('a server without the tools changes nothing', async t => {
  const old = ['stats', 'search', 'query', 'replay', 'model_input'];
  for (const answer of [res => res.writeHead(404).end(), res => refuse(res, 404, 'NOT_ENABLED', 'Not switched on.'),
    res => res.end('{}')]) {
    const api = await stub(t, { list: answer });
    const { client, names, call } = await mcp(t, api);
    assert.deepEqual(await names(), old);
    assert.match(client.getInstructions(), /namespace "sample"/);
    assert.equal((await call('stats')).structuredContent.run_count, 1);
    const { status, stderr } = await maxq(api, 'paint', 'red');
    assert.deepEqual([status, JSON.parse(stderr).error], [1, 'unsupported']);
    assert.equal(JSON.parse((await run(api, 'cli/cli.mjs', 'env', 'paint')).stderr).error, 'unknown_operation');
  }
});

const early = ['schema', 'sql', 'explain', 'read'];

test('a list that comes late replaces the first tools, and the older ones still answer', async t => {
  let ready = false, broken = 0;
  const api = await stub(t, { list: (res, url) => !broken++ ? res.writeHead(200).write('{') && setTimeout(() => res.destroy(), 20) : ready ? res.end(JSON.stringify(list(url)))
    : refuse(res, 503, 'INDEXING', 'Being prepared: 3 of 9.', { retry_after_ms: 50 }) });
  const { names, changes, call } = await mcp(t, api);
  assert.deepEqual(await names(), early);
  const soon = await maxq(api, 'paint', 'red');
  assert.deepEqual([soon.status, soon.stderr], [1, 'Being prepared: 3 of 9.\ntokens remaining: 0\n']);
  ready = true;
  await until(() => changes.length);
  assert.deepEqual(changes[0].map(tool => tool.name), ['paint', 'mix', 'palette']);
  assert.equal((await call('stats')).structuredContent.run_count, 1);
  assert.match((await call('paint', { colour: 'red' })).content[0].text, /^paint says/);

  // INDEXING as the answer of a call: ask again, and tell the client only if the list differs.
  const lists = api.seen.lists.length;
  api.on.call = res => refuse(res, 503, 'INDEXING', 'Again.', { retry_after_ms: 50 });
  await call('paint', { colour: 'red' });
  await until(() => api.seen.lists.length > lists);
  // More rows are no reason to tell it.
  api.on.list = (res, url) => res.end(JSON.stringify(list(url)).replace('1,234', '99,999').replace('01-03', '04-05'));
  await call('paint', { colour: 'red' });
  await until(() => api.seen.lists.length > lists + 1);
  api.on.list = (res, url) => {
    const changed = list(url);
    changed.tools[0].description = 'Newer.';
    res.end(JSON.stringify(changed));
  };
  await call('paint', { colour: 'red' });
  await until(() => changes.length > 1);
  assert.equal(changes.length, 2);
  assert.equal(changes[1][0].description, 'Newer.');
});

test('a server that does not answer cannot hold up the start', async t => {
  const waiting = [];
  const api = await stub(t, { list: (res, url) => waiting.push(() => res.end(JSON.stringify(list(url)))) });
  const started = Date.now();
  const { names, changes } = await mcp(t, api);
  assert.deepEqual(await names(), early);
  assert.ok(Date.now() - started < 15_000);
  waiting.forEach(answer => answer());
  await until(() => changes.length);
  assert.equal(changes[0][0].name, 'paint');
});

test('a refused or slow list never brings the older tools', async t => {
  // Refused for a moment: the start waits for the list itself.
  let refusals = 3;
  const busy = await stub(t, { list: (res, url) => refusals-- > 0
    ? refuse(res, 429, 'RATE_LIMITED', 'no', { retry_after_ms: 100 }) : res.end(JSON.stringify(list(url))) });
  const { client } = await mcp(t, busy);
  assert.equal(client.getInstructions(), 'How to use the invented tools.');

  // After 12 s: tools that the package knows, with a word about it, until the list is there.
  const real = url => ({ instructions: 'Real.', tools: [{ name: 'sql', description: 'Real.',
    inputSchema: schema({ query: text, save_to: text, more: text }, ['query']) }] });
  const slow = await stub(t, { list: (res, url) => setTimeout(() => res.end(JSON.stringify(real(url))), 12_000), call: res => lines(res) });
  slow.env.MAXQ_MODE = 'write';
  const late = await mcp(t, slow);
  assert.deepEqual(await late.names(), [...early, 'fork']);
  assert.match(late.client.getInstructions(), /not described its tools yet: It may still be preparing.*\nBranching/);
  const [answer] = (await late.call('sql', { query: 'SELECT 1', save_to: 'a.csv' })).content;
  assert.match(answer.text, /^Saved 2 rows/);
  assert.deepEqual(slow.seen.calls[0].args, { query: 'SELECT 1' });
  await until(() => late.changes.length);
  assert.deepEqual(late.changes[0].map(tool => [tool.name, tool.description === 'Real.']), [['sql', true], ['fork', false]]);

  // Refused for good: the reason stands beside the tools.
  const denied = await mcp(t, await stub(t, { list: res => refuse(res, 401, 'UNAUTHENTICATED', 'no') }));
  assert.deepEqual(await denied.names(), early);
  assert.match(denied.client.getInstructions(), /yet: Key expired, revoked or invalid/);

  // Only a server that says 404 gets the older tools, also when it says so late.
  const old = await stub(t, { list: res => setTimeout(() => res.writeHead(404).end(), 6000) });
  const older = await mcp(t, old);
  assert.deepEqual(await older.names(), early);
  await until(() => older.changes.length);
  assert.deepEqual(older.changes[0].map(tool => tool.name), ['stats', 'search', 'query', 'replay', 'model_input']);
  assert.equal((await older.call('stats')).structuredContent.run_count, 1);
});

test('a key that works again brings the right tools', async t => {
  // A profile, because only its key can change during a session.
  const start = async list => {
    const api = await stub(t, { list: res => refuse(res, 401, 'UNAUTHENTICATED', 'no') });
    const dir = join(api.cwd, '.config', 'maxq'), { MAXQ_URL: url, PATH, HOME } = api.env;
    const save = key => writeFileSync(join(dir, 'lab.json'), JSON.stringify({ mode: 'read', url, key, namespace: 'sample' }), { mode: 0o600 });
    mkdirSync(dir, { recursive: true });
    save('old');
    const session = await mcp(t, { cwd: api.cwd, env: { PATH, HOME }, profile: 'lab' });
    assert.deepEqual(await session.names(), early);
    await new Promise(done => setTimeout(done, 1100));
    save('new');
    api.on.list = list;
    return { ...session, api };
  };
  const without = await start(res => refuse(res, 404, 'NOT_ENABLED', 'Not switched on.'));
  without.api.on.call = res => refuse(res, 404, 'NOT_ENABLED', 'Not switched on.');
  const lost = JSON.parse((await without.call('sql', { query: 'SELECT 1' })).content[0].text);
  assert.equal(lost.error, 'unsupported');
  assert.match(lost.hint, /list of tools again/);
  await until(() => without.changes.length);
  assert.deepEqual(await without.names(), ['stats', 'search', 'query', 'replay', 'model_input']);
  assert.equal((await without.call('stats')).structuredContent.run_count, 1);
  const own = await start((res, url) => res.end(JSON.stringify(list(url))));
  await own.call('sql', { query: 'SELECT 1' });
  await until(() => own.changes.length);
  assert.deepEqual(await own.names(), ['paint', 'mix', 'palette']);
});

test('the tools describe runs that were imported after the start', async t => {
  let text = 'Nothing yet.';
  const api = await stub(t, { list: (res, url) => {
    const own = list(url);
    own.tools[0].description = text;
    res.end(JSON.stringify(own));
  } });
  const { client, changes, call } = await mcp(t, api);
  const shown = async () => (await client.listTools(undefined, { cacheMode: 'refresh' })).tools[0].description;
  assert.equal(await shown(), text);
  text = 'Runs.';
  assert.equal(await shown(), 'Nothing yet.');
  assert.equal(api.seen.lists.length, 1, 'a new list is not asked for each time');
  await new Promise(done => setTimeout(done, 10_100));
  // A client that asks gets the new list at once.
  assert.equal(await shown(), 'Runs.');
  text = 'More runs.';
  await new Promise(done => setTimeout(done, 10_500));
  // After a change it takes longer until the next one, because each costs the agent its prompt cache.
  await call('palette');
  assert.equal(await shown(), 'Runs.');
  await new Promise(done => setTimeout(done, 10_000));
  const before = changes.length;
  // So does an answer of the tools.
  await call('palette');
  await until(() => changes.length > before);
  assert.equal(changes.at(-1)[0].description, 'More runs.');
});

test('connect, the guide and the inputs name the tools that are there', async t => {
  const api = await stub(t);
  const { client } = await mcp(t, api);
  const guide = async (client, uri = 'maxq://guide') => (await client.readResource({ uri })).contents[0].text;
  assert.match(await guide(client), /^Tools: paint, mix, palette\.$/m);
  const inputs = await guide(client, 'maxq://operations');
  assert.match(inputs, /^## paint\n[^]*- `colour` \(string, required\) The colour\./m);
  for (const text of [await guide(client), inputs]) assert.doesNotMatch(text, /stats|model_input|other server/);
  assert.match(await guide(client), /^## Fork$/m);
  const connect = async (name, mode = 'read') => {
    const { stdout, stderr } = await run(api, 'cli/cli.mjs', 'connect', name, api.env.MAXQ_URL, mode, 'sample');
    assert.equal(stderr, '');
    return JSON.parse(stdout).tools;
  };
  assert.deepEqual(await connect('one'), ['paint', 'mix', 'palette']);
  assert.deepEqual(await connect('two', 'write'), ['paint', 'mix', 'palette', 'fork']);
  api.on.list = res => refuse(res, 500, 'OOPS', 'no');
  assert.deepEqual(await connect('three'), early);
  api.on.list = res => res.writeHead(404).end();
  assert.deepEqual(await connect('four'), ['stats', 'search', 'query', 'replay', 'model_input']);
  assert.match(await guide((await mcp(t, api)).client), /`stats`/);
});

const lines = res => { for (const row of rows) res.write(row + '\n'); res.end(); };

test('save_to writes every row and gives the agent the short text', async t => {
  const api = await stub(t, { call: lines });
  const { call } = await mcp(t, api);
  const want = {
    'out/a.json': '[\n{"id":1234567890123456789,"id_2":1.50,"note":"a\u2028b, \\"c\\"\\nd"},\n{"id":2,"id_2":null,"note":"é"}\n]\n',
    'a.jsonl': '{"id":1234567890123456789,"id_2":1.50,"note":"a\u2028b, \\"c\\"\\nd"}\n{"id":2,"id_2":null,"note":"é"}\n',
    'a.csv': 'id,id,note\n1234567890123456789,1.50,"a\u2028b, ""c""\nd"\n2,,é\n',
  };
  for (const [name, content] of Object.entries(want)) {
    const { content: [answer], isError } = await call('paint', { colour: 'red', save_to: name });
    assert.ok(!isError, answer.text);
    assert.equal(answer.text, `Saved 2 rows to ${join(api.cwd, name)}. First rows:\nid\ntokens remaining: 0`);
    assert.equal(readFileSync(join(api.cwd, name), 'utf8'), content);
    // The server never sees the name of the file.
    assert.deepEqual(api.seen.calls.at(-1),
      { tool: 'paint', search: '?prefix=sample&files=true', accept: 'application/x-ndjson', args: { colour: 'red' } });
  }
  // Its own file may be written again.
  assert.ok(!(await call('paint', { colour: 'red', save_to: 'a.csv' })).isError);
  const cli = await maxq(api, 'paint', 'red', '--save-to', 'a.csv');
  assert.match(cli.stdout, /^Saved 2 rows to .*a\.csv\. First rows:\nid\ntokens remaining: 0\n$/);

  api.on.call = res => res.end('{"names":["n"],"types":["VARCHAR"],"rows":1}\n["x"]\n{"saved":1,"text":"."}\n');
  assert.match((await call('paint', { save_to: 'one.txt' })).content[0].text, /^Saved 1 row to /);
  assert.equal(readFileSync(join(api.cwd, 'one.txt'), 'utf8'), 'x\n');
  await call('paint', { save_to: 'one.json' });
  assert.deepEqual(JSON.parse(readFileSync(join(api.cwd, 'one.json'))), ['x']);
  api.on.call = undefined;
  assert.match((await call('paint', { save_to: '' })).content[0].text, /^paint says \{\}/);
});

test('save_to leaves no file behind when something fails', async t => {
  const api = await stub(t);
  const { call } = await mcp(t, api);
  const failing = async (args, pattern) => {
    const { content, isError } = await call('paint', args);
    assert.ok(isError);
    assert.match(content[0].text, pattern);
    assert.deepEqual(content.slice(1), [{ type: 'text', text: 'tokens remaining: 0' }]);
  };
  const half = rows.slice(0, 2).join('\n') + '\n';
  api.on.call = res => res.end(half + '{"error":"Stopped: too much."}\n');
  await failing({ save_to: 'a.csv' }, /^Stopped: too much\.$/);
  api.on.call = res => res.end(half);
  await failing({ save_to: 'a.csv' }, /before all rows arrived/);
  api.on.call = res => { res.write(half + '[3,'); setTimeout(() => res.destroy(), 50); };
  await failing({ save_to: 'a.csv' }, /before all rows arrived/);
  assert.equal((await maxq(api, 'paint', 'red', '--save-to=a.csv')).status, 1);
  api.on.call = res => refuse(res, 400, 'INVALID_INPUT', 'No such colour.');
  await failing({ save_to: 'a.csv' }, /^No such colour\.$/);
  api.on.call = lines;
  await failing({ save_to: 'a.txt' }, /single column/);
  assert.deepEqual(readdirSync(api.cwd), []);

  // Names are checked before the server is asked.
  const calls = api.seen.calls.length, outside = mkdtempSync(join(tmpdir(), 'maxq-out-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(outside, join(api.cwd, 'link'));
  writeFileSync(join(api.cwd, 'mine.json'), 'keep');
  mkdirSync(join(api.cwd, '..odd'));
  await failing({ save_to: 'a.sh' }, /must end in/);
  await failing({ save_to: 7 }, /must be a string/);
  for (const name of ['../a.csv', join(outside, 'a.csv'), 'link/a.csv', 'link/new/a.csv'])
    await failing({ save_to: name }, /must be a path inside/);
  await failing({ save_to: 'mine.json' }, /exists already/);
  assert.equal(api.seen.calls.length, calls);
  assert.equal(readFileSync(join(api.cwd, 'mine.json'), 'utf8'), 'keep');
  assert.deepEqual(readdirSync(outside), []);
  assert.ok(!(await call('paint', { save_to: '..odd/a.csv' })).isError);
});

test('the CLI builds its commands from the list', async t => {
  const api = await stub(t);
  const args = async (...words) => {
    const { stdout, stderr, status } = await maxq(api, ...words);
    assert.deepEqual([stderr, status], ['', 0]);
    assert.match(stdout, /\ntokens remaining: 7\n$/);
    assert.equal(stdout.match(/tokens remaining/g).length, 1);
    return api.seen.calls.at(-1).args;
  };
  assert.deepEqual(await args('paint', 'red', '--layers', '3'), { colour: 'red', layers: 3 });
  assert.deepEqual(await args('paint', '--colour=-- a comment', '--layers=many'), { colour: '-- a comment', layers: 'many' });
  assert.deepEqual(await args('paint', '-- a comment\nred'), { colour: '-- a comment\nred' });
  assert.deepEqual(await args('mix', '--parts', 'a', '--parts', 'b'), { parts: ['a', 'b'] });
  assert.deepEqual(await args('paint', '--no-such', 'x'), { no_such: 'x' });
  assert.deepEqual(await args('palette'), {});
  assert.match((await run(api, 'cli/cli.mjs', 'env', 'paint', 'red')).stdout, /^paint says \{"colour":"red"\}/);
  for (const words of [['paint', 'red', 'blue'], ['mix', 'a'], ['paint', '--layers'], ['nothing']]) {
    const { stdout, stderr, status } = await maxq(api, ...words);
    assert.deepEqual([stdout, status, JSON.parse(stderr).error], ['', 1, 'usage'], words.join(' '));
  }
  // The other command reports the same mistakes, not an unknown operation.
  assert.equal(JSON.parse((await run(api, 'cli/cli.mjs', 'env', 'paint', '--layers')).stderr).error, 'usage');
  const usage = 'Usage: maxq paint <colour> [--layers <integer>] [--save-to <string>]\n\nValues of sample (1,234 rows, 2026-01-02 to 2026-01-03).\n- a list\n\n' +
    '  <colour>  The colour.\n  --layers  How many.\n  --save-to  Some text.\n';
  assert.equal((await maxq(api, 'paint', '--help')).stdout, usage);
  assert.equal((await maxq(api, 'help', 'paint')).stdout, usage);
  const all = (await maxq(api, '--help')).stdout;
  assert.ok(all.startsWith('How to use the invented tools.') && all.includes(usage.trim()) && all.includes('Usage: maxq palette'));
  assert.match(JSON.parse((await run(api, 'cli/cli.mjs', 'env', 'nothing')).stderr).message, /stats.*paint, mix, palette/);
});

test('maxq finds its profile', async t => {
  const api = await stub(t);
  const { MAXQ_URL: url, MAXQ_API_KEY: key, PATH, HOME } = api.env;
  api.env = { PATH, HOME };
  assert.match(JSON.parse((await maxq(api, 'palette')).stderr).message, /maxq-agent connect/);
  const dir = join(HOME, '.config', 'maxq');
  mkdirSync(dir, { recursive: true });
  const save = name => writeFileSync(join(dir, name + '.json'),
    JSON.stringify({ mode: 'read', url, key, namespace: name }), { mode: 0o600 });
  save('lab');
  assert.equal((await maxq(api, 'palette')).status, 0);
  save('other');
  assert.match(JSON.parse((await maxq(api, 'palette')).stderr).message, /MAXQ_PROFILE to one of lab, other/);
  api.env.MAXQ_PROFILE = 'other';
  assert.equal((await maxq(api, 'palette')).status, 0);
  assert.deepEqual(api.seen.calls.map(call => call.search), ['?prefix=lab&files=true', '?prefix=other&files=true']);
});

test('hosted MCP offers the tools without files, for each key on its own', async t => {
  const api = await stub(t);
  const connect = async config => {
    const handler = await createHostedMcpHandler(() => ({ url: api.env.MAXQ_URL, ...config }));
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://mcp.invalid/mcp'),
      { fetch: (url, init) => handler.fetch(new Request(url, init), { authInfo: { extra: { grant: 'g' } } }) }));
    t.after(() => client.close());
    return client;
  };
  const names = async client => (await client.listTools()).tools.map(tool => tool.name);
  const one = await connect({ mode: 'read', key: 'a', namespace: 'sample' });
  assert.equal(one.getInstructions(), 'How to use the invented tools.');
  const { tools } = await one.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['paint', 'mix', 'palette']);
  assert.ok(!('save_to' in tools[0].inputSchema.properties));
  // save_to means nothing here, so the server hears of it and explains.
  const args = { colour: 'red', save_to: 'a.csv' };
  assert.equal((await one.callTool({ name: 'paint', arguments: args })).content[0].text,
    `paint says ${JSON.stringify(args)}\ntokens remaining: 7`);
  assert.equal(api.seen.calls[0].search, '?prefix=sample');
  assert.ok(!existsSync('a.csv'));
  assert.equal(api.seen.lists.length, 1, 'the list is kept between requests');

  // After half a minute a request asks for it again. Others do not wait for that.
  const { now } = Date;
  try {
    api.on.list = (res, url) => setTimeout(() => res.end(JSON.stringify(list(url)).replace('1,234', '5,678')), 100);
    Date.now = () => now() + 31_000;
    const described = async () => (await one.listTools(undefined, { cacheMode: 'refresh' })).tools[0].description;
    const [first, other] = await Promise.all([described(), described()]);
    assert.match(first, /5,678 rows/);
    assert.match(other, /1,234 rows/);
    assert.equal(api.seen.lists.length, 2);
  } finally {
    Date.now = now;
    api.on.list = undefined;
  }

  // An account with one namespace has its tools. With several, no single list is right.
  const account = await connect({ mode: 'account', key: 'b' });
  assert.deepEqual(await names(account), ['paint', 'mix', 'palette', 'usage']);
  assert.equal((await account.listTools()).tools[0].description, 'Values of only (1,234 rows, 2026-01-02 to 2026-01-03).\n- a list');
  await account.callTool({ name: 'palette', arguments: {} });
  assert.equal(api.seen.calls.at(-1).search, '?prefix=only');
  api.on.namespaces = ['x', 'y'];
  assert.equal((await names(await connect({ mode: 'account', key: 'c' })))[0], 'stats');

  // Without the names of the projects nobody knows which tools are right. The older ones take one, and a line says so.
  for (const [key, answer, reason] of [['f', res => refuse(res, 500, 'OOPS', 'no'), 'Check the MaxQ server'],
    ['g', res => refuse(res, 403, 'FORBIDDEN', 'no'), 'Access was refused'], ['h', () => {}, 'takes long']]) {
    api.on.control = answer;
    const unsure = await connect({ mode: 'account', key });
    assert.deepEqual(await names(unsure), ['stats', 'search', 'query', 'replay', 'model_input', 'usage']);
    assert.match(unsure.getInstructions(), new RegExp(`could not list the projects yet.*${reason}.*list of tools again`));
  }
  // One refusal is not the end.
  let refusals = 1;
  api.on.control = res => refusals-- > 0 ? refuse(res, 500, 'OOPS', 'no') : res.end('{"namespaces":[{"namespace":"only"}]}');
  assert.deepEqual(await names(await connect({ mode: 'account', key: 'i' })), ['paint', 'mix', 'palette', 'usage']);
  api.on.control = undefined;

  // While the server refuses or is slow, tools that the package knows. After a 404, the older ones.
  api.on.namespaces = undefined;
  for (const [key, config, more] of [['d', { mode: 'read', namespace: 'sample' }, []], ['e', { mode: 'account' }, ['usage']]]) {
    api.on.list = res => refuse(res, 500, 'OOPS', 'no');
    assert.deepEqual(await names(await connect({ key, ...config })), [...early, ...more]);
    api.on.list = () => {};
    assert.deepEqual(await names(await connect({ key, ...config })), [...early, ...more]);
    api.on.list = res => res.writeHead(404).end();
    assert.equal((await names(await connect({ key, ...config })))[0], 'stats');
  }

  // One handler, two keys that call their namespace the same.
  let key = 'first';
  api.on.list = (res, url) => {
    const own = list(url);
    own.tools[0].description = 'Of ' + key;
    res.end(JSON.stringify(own));
  };
  const handler = await createHostedMcpHandler(() => ({ url: api.env.MAXQ_URL, mode: 'read', key, namespace: 'same' }));
  for (key of ['first', 'second']) {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://mcp.invalid/mcp'),
      { fetch: (url, init) => handler.fetch(new Request(url, init), { authInfo: { extra: { grant: key } } }) }));
    t.after(() => client.close());
    assert.equal((await client.listTools()).tools[0].description, 'Of ' + key);
  }
});
