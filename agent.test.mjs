import { bytes, step, record } from './integration/records.mjs';
import { startServer } from './integration/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { reference } from './shared/discovery.mjs';
import { operations } from './shared/operations.mjs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';

const root = import.meta.dirname;
const skill = readFileSync(join(root, 'skills/maxq/SKILL.md'), 'utf8');
const expected = {
  read: ['stats', 'search', 'query', 'replay', 'model_input'],
  write: ['stats', 'search', 'query', 'replay', 'model_input', 'fork'],
  audit: ['usage', 'audit'],
};

function cli(env, ...args) {
  const out = spawnSync(process.execPath, [join(root, 'cli/cli.mjs'), ...args], {
    env: { PATH: process.env.PATH, ...env }, encoding: 'utf8',
  });
  // An operation ends with its tokens line on stderr. stdout, or the error before that line, is pure JSON.
  const [, problem, line] = /^([^]*?)(?:(tokens remaining: .*)\n)?$/.exec(out.stderr);
  return { status: out.status, stdout: out.stdout, line, get json() { return JSON.parse(out.stdout || problem); } };
}

const tokensLine = /^tokens remaining: (\d+)\+?$/;

async function mcp(env, era = 'auto') {
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: era } });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, 'mcp/mcp.mjs'), 'env'], env: { PATH: process.env.PATH, ...env },
  }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const [{ text }, last] = result.content;
    // Every result ends with the line, and shows it in both forms a client may pass to the model.
    assert.equal(result.content.length, 2);
    assert.match(last.text, tokensLine);
    if (!result.isError) {
      const { tokens_remaining, tokens_remaining_line, ...rest } = result.structuredContent;
      assert.deepEqual(rest, JSON.parse(text));
      assert.equal(tokens_remaining, Number(tokensLine.exec(last.text)[1]));
      assert.equal(tokens_remaining_line, last.text);
      assert.equal(Object.keys(result.structuredContent).at(-1), 'tokens_remaining_line');
    }
    // The MCP SDK rejects schema violations itself, in plain text, before the tool runs.
    const data = text.startsWith('{') ? JSON.parse(text) : { rejected: text };
    return { error: Boolean(result.isError), data, line: last.text };
  };
  return { client, call };
}

for (const [mode, names] of Object.entries(expected)) {
  test(mode + ' exposes matching operations in both clients (2026-07-28 + 2025-11-25 + Skills)', async t => {
    const env = { MAXQ_URL: 'http://127.0.0.1:1', MAXQ_MODE: mode, MAXQ_API_KEY: randomUUID() };
    if (mode !== 'audit') env.MAXQ_NAMESPACE = 'sample';
    const schema = cli(env, 'env', 'schema');
    assert.equal(schema.status, 0);
    assert.deepEqual(Object.keys(schema.json), names);
    assert.deepEqual(Object.keys(cli(env, 'env', 'help').json.operations), names);
    assert.deepEqual(cli(env, 'env', 'help', names[0]).json, schema.json[names[0]]);
    assert.deepEqual(cli(env, 'env', '__never__').json.retryable, false);
    assert.deepEqual(cli(env, '__complete', 'env', 'schema').stdout.trim().split('\n'), names);
    const scoped = cli(env, 'env', 'skill').stdout;
    assert.equal(scoped, skill + '\n' + reference([mode]));
    assert.ok(!scoped.includes(env.MAXQ_API_KEY));
    // An older server, which says 404 for the list of its tools. It answers nothing else.
    const older = createServer((req, res) => req.url.startsWith('/v1/s3/ask') ? res.writeHead(404).end() : req.destroy()).listen(0, '127.0.0.1');
    await once(older, 'listening');
    t.after(() => { older.closeAllConnections(); older.close(); });
    for (const era of ['auto', 'legacy']) {
      const { client, call } = await mcp({ ...env, MAXQ_URL: 'http://127.0.0.1:' + older.address().port }, era);
      try {
        assert.match(client.getInstructions(), mode === 'audit' ? /tenant audit/ : /namespace "sample"/);
        const listRes = await client.listTools();
        const { tools } = listRes;
        if (era === 'auto') assert.equal(listRes.ttlMs, 300_000);
        assert.deepEqual(tools.map(t => t.name), names);
        for (const tool of tools) {
          assert.ok(tool.title);
          assert.ok(tool.description.includes('Use '), `${tool.name} missing Use trigger`);
          assert.ok(tool.description.includes('Do not use'), `${tool.name} missing Do not use boundary`);
          assert.equal(tool.annotations.readOnlyHint, tool.name !== 'fork');
          assert.equal(tool.annotations.openWorldHint, false);
        }
        const skillsClient = new SkillsClient(client);
        assert.equal(skillsClient.supported, true);
        const { skills } = await skillsClient.list();
        assert.equal(skills.length, 1);
        assert.equal(skills[0].frontmatter.name, 'maxq');
        assert.equal((await skillsClient.read(skills[0])).verified, true);
        const guide = await client.readResource({ uri: 'maxq://guide' });
        assert.equal(guide.contents[0].text, skill);
        const ops = await client.readResource({ uri: 'maxq://operations' });
        assert.equal(ops.contents[0].text, reference([mode]));
        const failure = await call(names[0]);
        assert.equal(failure.data.retryable, true);
        assert.ok(failure.data.hint);
        assert.equal(failure.error, true);
        assert.equal(failure.data.error, 'unreachable');
        assert.ok(!JSON.stringify(failure.data).includes(env.MAXQ_API_KEY));
      } finally {
        await client.close();
      }
    }
  });
}

test('a count of 0 says what this server may not know', async t => {
  const bodies = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    bodies.push(text && JSON.parse(text));
    res.end(JSON.stringify({ hits: [], count: 0, other_count: 0, run_ids: [], groups: [], part: 0 }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { search, query } = operations({ url: 'http://127.0.0.1:' + server.address().port, key: 'k', mode: 'read', namespace: 'sample' });
  assert.equal(search.schema.parse({ status: 'unknown' }).status, 'Unknown');
  for (const tool of [search, query]) {
    const text = tool.description + JSON.stringify(z.toJSONSchema(tool.schema, { io: 'input' }));
    assert.match(text, /Unknown = no known outcome, found by neither Failed nor Succeeded/);
    assert.doesNotMatch(text, /apparent_failure/);
  }
  const hint = async args => (await query.call(query.schema.parse({ ...args, history: false }))).hint;
  assert.match(await hint({ filter: { field: ['status', 'eq', 'unknown'] } }), /may not know status Unknown and count such runs as Succeeded\. .*proves nothing/);
  assert.equal(bodies[0].query.filter.field[2], 'Unknown');
  const step = { step: { field: ['apparent_failure', 'eq', true] } };
  assert.match(await hint({ filter: step }), /may not know apparent_failure.*traceback.*proves nothing/);
  assert.match(await hint({ filter: { field: ['status', 'eq', 'Failed'] }, compare: step, group: 'step.apparent_failure' }),
    /In compare: .*may not know.*In group.*may not know/);
  assert.equal(await hint({ filter: { field: ['status', 'eq', 'canceled'] } }), undefined);
});

test('the CLI explains itself without a profile', () => {
  for (const flag of ['help', '--help', '-h']) assert.ok(cli({}, flag).json.invoke);
  for (const flag of ['version', '--version', '-v']) assert.match(cli({}, flag).json.version, /^\d+\.\d+\.\d+$/);
  assert.equal(cli({}, 'skill').stdout, skill);
  assert.equal(cli({}, '--unknown').json.error, 'usage');
  const missing = cli({ MAXQ_URL: 'http://127.0.0.1:1' }, 'env', 'stats').json;
  assert.equal(missing.error, 'missing_environment');
  assert.match(missing.message, /MAXQ_API_KEY, MAXQ_NAMESPACE/);
});

test('CLI and MCP return the same scoped stats over HTTP', async t => {
  const requests = [];
  const stats = { namespace: 'lab/sample', run_count: 7 };
  const server = createServer((req, res) => {
    if (req.url.startsWith('/v1/s3/ask')) return res.writeHead(404).end();
    requests.push([req.method, req.url, req.headers.authorization === 'Bearer ' + key]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(stats));
  });
  const key = randomUUID();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => server.close());
  const env = {
    PATH: process.env.PATH,
    MAXQ_URL: 'http://127.0.0.1:' + server.address().port,
    MAXQ_MODE: 'read', MAXQ_NAMESPACE: stats.namespace, MAXQ_API_KEY: key,
  };
  const { stdout } = await promisify(execFile)(process.execPath, [join(root, 'cli/cli.mjs'), 'env', 'stats'], { env });
  assert.deepEqual(JSON.parse(stdout), stats);
  const { client, call } = await mcp(env);
  t.after(() => client.close());
  assert.deepEqual(await call('stats'), { error: false, data: stats, line: 'tokens remaining: 0' });
  assert.deepEqual(requests, Array(2).fill(['GET', '/v1/namespaces/lab%2Fsample/stats', true]));
});

test('profile discovery and shell completion stay local', t => {
  const HOME = mkdtempSync(join(tmpdir(), 'maxq-profiles-'));
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  const dir = join(HOME, '.config', 'maxq');
  mkdirSync(dir, { recursive: true });
  const key = randomUUID();
  writeFileSync(join(dir, 'lab.json'), JSON.stringify({ mode: 'audit', url: 'http://127.0.0.1:1', key }), { mode: 0o600 });
  writeFileSync(join(dir, 'bad name.json'), '{}');
  assert.deepEqual(cli({ HOME }, 'profiles').json, ['lab']);
  assert.deepEqual(cli({ HOME }, '__complete', 'lab', 'help').stdout.trim().split('\n'), expected.audit);
  for (const shell of ['bash', 'zsh', 'fish']) {
    const result = cli({ HOME }, 'completion', shell);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /maxq-agent __complete/);
    assert.ok(!result.stdout.includes(key));
  }
});

test('an ambiguous fork outcome never authorizes an automatic retry', async t => {
  let mutations = 0;
  const server = createServer((req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ steps: [{}] }));
    mutations++;
    res.writeHead(503);
    res.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => server.close());
  const env = {
    MAXQ_URL: 'http://127.0.0.1:' + server.address().port,
    MAXQ_MODE: 'write', MAXQ_NAMESPACE: 'sample', MAXQ_API_KEY: randomUUID(),
  };
  const { client, call } = await mcp(env);
  t.after(() => client.close());
  const result = await call('fork', { run: '1', step: 0, confirm: true, child_run_id: '42' });
  assert.equal(result.error, true);
  assert.equal(result.data.retryable, false);
  assert.match(result.data.hint, /Child ID: 42/);
  assert.equal(mutations, 1);
});

// The contract below runs every operation against a real maxq-server, so a route the server stops serving fails here.
const bin = process.env.MAXQ_SERVER_BIN;
const skip = bin ? false : 'set MAXQ_SERVER_BIN to a maxq-server binary to run the server contract';
if (!bin && process.env.MAXQ_REQUIRE_SERVER === '1')
  test('server contract requires MAXQ_SERVER_BIN', () => assert.fail('MAXQ_SERVER_BIN is not set'));

test('a run that nobody judged is no success and no failure', { skip }, async t => {
  const server = await startServer(t);
  const ns = 'outcomes';
  const ends = [['01a27700-0000-7000-8000-0000000000b1', 'Succeeded'], ['01a27700-0000-7000-8000-0000000000b2', 'Failed'],
    ['01a27700-0000-7000-8000-0000000000b3', 'Unknown']];
  for (const [id, end] of ends) await record(server, ns, id, [step('User', 'go'), step('ToolResult', 'Error: disk is full')],
    end === 'Unknown' ? { status: 'Succeeded', tags: { 'maxq.outcome': 'unknown' } } : { status: end });
  const env = { MAXQ_URL: server.url, MAXQ_API_KEY: server.key, MAXQ_NAMESPACE: ns, MAXQ_MODE: 'read' };
  const { client, call } = await mcp(env);
  t.after(() => client.close());
  const viaCli = async (name, args) => {
    const { status, json } = cli(env, 'env', name, JSON.stringify(args));
    assert.equal(status, 0, JSON.stringify(json));
    return json;
  };
  const viaMcp = async (name, args) => {
    const { error, data } = await call(name, args);
    assert.equal(error, false, JSON.stringify(data));
    return data;
  };
  const is = end => ({ field: ['status', 'eq', end] });
  for (const via of [viaCli, viaMcp]) {
    assert.deepEqual((await via('search', {})).hits.map(h => [h.run_id, h.status]).sort(), ends);
    const { groups } = await via('query', { group: 'status', limit: 0 });
    assert.deepEqual(groups.map(g => [g.key, g.stats.runs]).sort(), [['Failed', 1], ['Succeeded', 1], ['Unknown', 1]]);
    for (const [id, end] of ends) {
      assert.deepEqual((await via('search', { status: end })).hits.map(h => h.run_id), [id]);
      assert.deepEqual((await via('query', { filter: is(end) })).run_ids, [id]);
      for (const args of [{}, { step: 0 }, { failed_only: true }])
        assert.equal((await via('replay', { run: id, ...args })).run.status, end);
    }
    const errors = await via('query', { filter: is('Failed'), compare: is('Succeeded'), top_errors: true, error_min_runs: 1 });
    assert.deepEqual([errors.count, errors.other_count], [1, 1]);
  }
  for (const [id, end] of ends) {
    const { contents } = await client.readResource({ uri: 'maxq://runs/' + id });
    assert.equal(JSON.parse(contents[0].text).run.status, end);
  }
});

test('the guides say what a search for failed runs leaves out', () => {
  for (const file of ['skills/maxq/SKILL.md', 'cli/README.md'])
    assert.match(readFileSync(join(root, file), 'utf8'), /`Unknown`[^]{0,200}some may have failed/, file);
});

test('every operation works against maxq-server', { skip }, async t => {
  const server = await startServer(t);
  const ns = 'contract';
  const [failed, passed, session] = ['01a27700-0000-7000-8000-0000000000a1', '01a27700-0000-7000-8000-0000000000a2',
    '01a27700-0000-7000-8000-0000000000a3'];
  await record(server, ns, failed, [
    step('System', 'be brief'), step('User', 'fix the build'),
    step('Assistant', 'run build', { tool_calls: [{ name: 'build', token_start: 0, token_len: 9, call_id: 'c1', exit_code: 1 }] }),
    step('ToolResult', '\x1b[31mNo such file: main.c\x1b[0m\u202E', { reward: 0 }),
  ], { status: 'Failed', total_reward: 0, tags: { language: 'python' } });
  await record(server, ns, passed, [step('User', 'hello'), step('Assistant', 'hi')],
    { status: 'Succeeded', total_reward: 1, model_id: 'policy-b' });
  const document = { schema_version: 'ATIF-v1.4', session_id: 'sess-1', agent: { name: 'demo', version: '1' }, steps: [
    { step_id: 1, source: 'system', message: 'be brief' }, { step_id: 2, source: 'user', message: 'look around' },
    { step_id: 3, source: 'agent', message: 'found the needle' }] };
  await record(server, ns, session, document.steps.map(s =>
    step(s.source === 'agent' ? 'Assistant' : 'User', s.message, { attributes: { atif_step_id: s.step_id } })),
    { atif: JSON.stringify(document), dataset: 'atif', tags: { session_id: 'sess-1', logged_ids: false } });

  const env = { MAXQ_URL: server.url, MAXQ_API_KEY: server.key, MAXQ_NAMESPACE: ns, MAXQ_MODE: 'write' };
  const { client, call } = await mcp(env);
  t.after(() => client.close());
  const ok = async (name, args) => {
    const viaCli = cli(env, 'env', name, JSON.stringify(args ?? {}));
    assert.equal(viaCli.status, 0, name + ' failed in the CLI: ' + JSON.stringify(viaCli.json));
    const viaMcp = await call(name, args);
    assert.equal(viaMcp.error, false, name + ' failed in MCP: ' + JSON.stringify(viaMcp.data));
    assert.match(viaCli.line, tokensLine);
    return { cli: viaCli.json, mcp: viaMcp.data, line: viaMcp.line, cliLine: viaCli.line };
  };

  const stats = await ok('stats');
  assert.equal(stats.mcp.run_count, 3);
  assert.deepEqual([stats.line, stats.cliLine], Array(2).fill('tokens remaining: 0'));
  assert.equal(stats.mcp.estimated_monthly_cost_usd, undefined);
  assert.equal(stats.mcp.counters, undefined);

  const search = await ok('search', { status: 'Failed' });
  assert.deepEqual(search.mcp.hits.map(h => h.run_id), [failed]);
  assert.equal(search.mcp.hits[0].tags.language, 'python');
  assert.equal(typeof search.cli.hits[0].created_at_ns, 'string');
  assert.match(search.cli.hits[0].tokenizer.tokenizer_hash, /^[0-9a-f]{64}$/);
  assert.deepEqual((await ok('search', { tool_name: 'build' })).mcp.hits.map(h => h.run_id), [failed]);
  assert.deepEqual((await ok('search', { min_reward: 1 })).mcp.hits.map(h => h.run_id), [passed]);
  const first = await ok('search', { limit: 2 });
  assert.equal(first.mcp.hits.length, 2);
  assert.equal(first.mcp.next_offset, 2);
  const rest = await ok('search', { limit: 2, offset: 2 });
  assert.equal(rest.mcp.hits.length, 1);
  assert.equal(rest.mcp.next_offset, null);
  assert.equal(rest.line, 'tokens remaining: 0');
  // One more hit is known. It is sized like the two shown.
  assert.ok(first.line.endsWith('+'));
  const shown = Buffer.byteLength(JSON.stringify(first.mcp.hits)) / 2 / 3.4;
  assert.ok(Math.abs(parseInt(first.line.split(': ')[1]) - shown) < 2, first.line);
  assert.equal((await ok('search', { since_ns: '18446744073709551615' })).mcp.hits.length, 0);
  assert.match((await call('search', { since_ns: '18446744073709551616' })).data.rejected, /since_ns/);

  const groups = await ok('query', { limit: 0, group: 'status' });
  assert.equal(groups.mcp.count, 3);
  assert.deepEqual(groups.mcp.groups.map(g => [g.key, g.stats.runs]).sort(),
    [['Failed', 1], ['Running', 1], ['Succeeded', 1]]);
  const text = await ok('query', { filter: { step: { all: [{ text: 'needle' }] } }, context: 200 });
  assert.deepEqual(text.mcp.run_ids, [session]);
  assert.ok(text.mcp.context[0].excerpts.some(e => e.text.includes('needle')));
  const textShort = await ok('query', { text: 'needle' });
  assert.deepEqual(textShort.mcp.run_ids, [session]);
  const sequence = await ok('query', { filter: { within: [
    { all: [{ field: ['role', 'eq', 'User'] }] }, { all: [{ field: ['role', 'eq', 'ToolResult'] }] }, 4] } });
  assert.deepEqual(sequence.mcp.run_ids, [failed]);
  const combined = await ok('query', { filter: { all: [
    { field: ['model', 'eq', 'policy-a'] }, { not: { field: ['status', 'eq', 'Failed'] } }] }, order: '-steps' });
  assert.deepEqual(combined.mcp.run_ids, [session]);
  const rejected = await call('query', { filter: { text: 'needle' } });
  assert.equal(rejected.data.error, 'invalid_input');
  assert.match(rejected.data.detail, /text belongs inside step/);
  assert.match(rejected.data.next, /top-level "text"/);

  const outline = await ok('replay', { run: failed });
  assert.deepEqual(outline.mcp.steps.map(s => s.role), ['System', 'User', 'Assistant', 'ToolResult']);
  assert.deepEqual(outline.mcp.steps[2].tools, ['build']);
  assert.equal(outline.mcp.steps[2].failed, true);
  assert.equal(outline.mcp.steps[3].preview, 'No such file: main.c');
  const one = await ok('replay', { run: failed, step: 3 });
  assert.equal(one.mcp.step.text, 'No such file: main.c');
  assert.equal(one.cli.step.text, '\x1b[31mNo such file: main.c\x1b[0m\u202E');
  assert.equal(one.mcp.step.token_offset, 30);
  assert.equal(one.mcp.step.tokens, undefined);
  assert.deepEqual((await ok('replay', { run: failed, step: 3, tokens: true })).mcp.step.tokens,
    bytes('\x1b[31mNo such file: main.c\x1b[0m\u202E'));
  const templates = (await client.listResourceTemplates()).resourceTemplates;
  assert.ok(templates.some(rt => rt.uriTemplate === 'maxq://runs/{run}'));
  const runRes = await client.readResource({ uri: `maxq://runs/${failed}` });
  const runResJson = JSON.parse(runRes.contents[0].text);
  assert.equal(runResJson.run.run_id, failed);
  assert.equal(runResJson.steps[3].preview, 'No such file: main.c');
  assert.equal((await call('replay', { run: failed, step: 4 })).data.error, 'invalid_step');
  const missing = await call('replay', { run: '01a27700-0000-7000-8000-0000000000ff' });
  assert.equal(missing.data.error, 'not_found');
  assert.equal(missing.data.status, 404);

  const input = await ok('model_input', { run: session, step: 3, tokens: true });
  assert.deepEqual(input.mcp.messages, [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'look around' }]);
  assert.equal(input.mcp.token_provenance, 'synthesized');
  assert.deepEqual(input.mcp.prompt_token_ids, bytes('be brieflook around'));
  assert.equal((await call('model_input', { run: failed, step: 1 })).data.error, 'not_atif');

  const child = '01a27700-0000-7000-8000-0000000000c1';
  assert.match((await call('fork', { run: failed, step: 1 })).data.rejected, /confirm/);
  const fork = await call('fork', { run: failed, step: 1, confirm: true, child_run_id: child });
  assert.equal(fork.error, false, JSON.stringify(fork.data));
  assert.deepEqual([fork.data.run.run_id, fork.data.run.parent_run_id, fork.data.run.step_count], [child, failed, 2]);
  const retry = cli(env, 'env', 'fork', JSON.stringify({ run: failed, step: 1, confirm: true, child_run_id: child }));
  assert.equal(retry.json.run.run_id, child);
  assert.deepEqual((await ok('search', { parent_run_id: failed })).mcp.hits.map(h => h.run_id), [child]);
  assert.equal((await call('fork', { run: failed, step: 9, confirm: true })).data.error, 'invalid_step');
  assert.equal((await call('fork', { run: session, step: 0, confirm: true })).data.error, 'atif_run');

  const audit = { MAXQ_URL: server.url, MAXQ_API_KEY: server.key, MAXQ_MODE: 'audit' };
  assert.equal(cli(audit, 'env', 'usage').json.run_count, 4);
  const records = cli(audit, 'env', 'audit', '{"limit":2}').json.records;
  assert.equal(records.length, 2);
  assert.match(cli(audit, 'env', 'audit', '{"limit":2}').line, /^tokens remaining: 0\+$/);
  assert.equal(cli(audit, 'env', 'usage').line, 'tokens remaining: 0');
  assert.match(records[0].event_hash, /^[0-9a-f]{64}$/);
  assert.equal(typeof records[0].timestamp_ns, 'string');
  const denied = cli({ ...env, MAXQ_API_KEY: 'not-a-key' }, 'env', 'stats').json;
  assert.equal(denied.status, 401);
  assert.equal(cli({ ...env, MAXQ_API_KEY: 'not-a-key' }, 'env', 'stats').line, 'tokens remaining: 0');
});
