// A namespace can hold recorded runs, imported runs or both. A stub API with both collections, through MCP and the CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createHostedMcpHandler } from './hosted/mcp.mjs';
import { oneCall } from './shared/burst.mjs';
import { UNSEEN, operations, remaining } from './shared/operations.mjs';
import { step } from './integration/records.mjs';

const root = import.meta.dirname;
const tokenizer = { name: 'utf8-bytes', vocab_size: 256, chat_template_hash: null, tokenizer_hash: 'ab' };
// What the server tells of a run whose outcome nobody knows: a closed status, and this tag.
const noOutcome = { 'maxq.outcome': 'unknown' };
const ended = run => run.status !== 'Running' && run.tags?.['maxq.outcome'] === 'unknown' ? 'Unknown' : run.status;
const makeRun = (id, status, text) => ({ id, status, text });
const recordedRuns = [1, 2, 3].map(i => makeRun(`01a27700-0000-7000-8000-00000000000${i}`, 'Succeeded', 'recorded text'));
const importedRuns = [0, 1, 2, 3, 4].map(i =>
  makeRun(`20000000-0000-4000-8000-00000000000${i}`, i < 2 ? 'Failed' : 'Succeeded', 'imported text'));

// Answers as maxq-server does. `requests` lists what arrived, `store` holds the runs of each collection.
// `failures` replaces the answer of a path, or of its imported or recorded side alone, up to `times` times.
async function setup(t, namespaces) {
  const requests = [];
  const failures = new Map();
  const missing = { status: 404, body: { code: 'NOT_FOUND', message: 'not found' } };
  const summary = run => ({ run_id: run.id, model_id: 'm', status: run.status, step_count: 1, total_tokens: 1, tokenizer, tags: run.tags ?? {} });
  const api = (path, args) => {
    if (path === 'control/namespaces') return { namespaces: Object.keys(namespaces).map(namespace => ({ namespace })) };
    if (path === 's3/ask') return missing; // A server without tools of its own.
    const store = namespaces[args.prefix];
    const history = args.history === true || args.history === 'true';
    const runs = history ? store.imported : store.recorded;
    if (path === 's3/import/history') return { part: store.imported.length ? 1 : 0, next_file: 0 };
    if (path === 's3/runs') return store.recorded.length ? { run_ids: [store.recorded[0].id] } : missing;
    if (path === 's3/record') {
      const run = runs.find(r => r.id === args.run_id);
      const atif = JSON.stringify({ session_id: 's', steps: [{ source: 'user', message: 'hello' }] });
      return run ? { run: summary(run), atif, steps: [step('ToolResult', run.text)] } : missing;
    }
    if (path === 's3/record/search') {
      const hits = runs.filter(r => (!args.status || (store.older ? r.status : ended(r)) === args.status) &&
        Object.entries(args.tags ?? {}).every(([k, v]) => r.tags?.[k] === v)).map(r => ({ ...summary(r), score: 1 }));
      return { hits: hits.slice(args.offset, args.offset + args.limit) };
    }
    assert.equal(path, 's3/query');
    const q = args.query;
    if (q.diverge && !q.diverge.every(id => runs.some(r => r.id === id))) return missing;
    const wanted = q.filter?.field?.[2];
    const matches = runs.filter(r => !wanted || r.status === wanted);
    const groups = q.group ? [...new Set(matches.map(r => r.status))].map(key =>
      ({ key, stats: { runs: matches.filter(r => r.status === key).length } })) : [];
    return { count: matches.length, other_count: null, groups, context: [], scores: [], missing_text_steps: 0,
      divergence: q.diverge ? 7 : null,
      run_ids: matches.map(r => r.id).filter(id => !q.after_id || id > q.after_id).slice(0, q.limit) };
  };
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url, 'http://api');
    const path = url.pathname.replace('/v1/', '');
    const args = text ? JSON.parse(text) : Object.fromEntries(url.searchParams);
    if (path !== 's3/ask') requests.push({ path, args, key: req.headers.authorization });
    const side = path + (args.history === true || args.history === 'true' ? ' imported' : ' recorded');
    const from = failures.has(side) ? side : path;
    const reply = failures.get(from) ?? api(path, args);
    if (reply.times && !--reply.times) failures.delete(from);
    if (reply.delay) await new Promise(done => setTimeout(done, reply.delay));
    res.writeHead(reply.status ?? 200).end(JSON.stringify(reply.body ?? (reply.delay ? api(path, args) : reply)));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: 'http://127.0.0.1:' + server.address().port, requests, failures,
    count: path => requests.filter(r => r.path === path).length };
}

const read = result => {
  const data = JSON.parse(result.content[0].text);
  return Object.assign(data, { isError: result.isError });
};

async function local(t, recorded, imported) {
  const store = { recorded, imported };
  const api = await setup(t, { sample: store });
  const env = { PATH: process.env.PATH, MAXQ_URL: api.url, MAXQ_MODE: 'write', MAXQ_API_KEY: 'example', MAXQ_NAMESPACE: 'sample' };
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'mcp/mcp.mjs'), 'env'], env }));
  t.after(() => client.close());
  const raw = (name, args = {}) => client.callTool({ name, arguments: args });
  const call = async (name, args) => read(await raw(name, args));
  const cli = (name, args = {}) => new Promise(done => execFile(process.execPath,
    [join(root, 'cli/cli.mjs'), 'env', name, JSON.stringify(args)], { env }, (_error, out, err) => done(JSON.parse(out || err.split('\n')[0]))));
  return { ...api, client, store, raw, call, cli };
}

test('only imported runs: the first call of each tool finds them', async t => {
  const failed = { filter: { field: ['status', 'eq', 'Failed'] } };
  for (const via of ['call', 'cli']) {
    const found = (await (await local(t, [], importedRuns))[via]('query', failed)).imported;
    assert.deepEqual([found.count, found.run_ids], [2, importedRuns.slice(0, 2).map(r => r.id)], via);
    const { imported: page } = await (await local(t, [], importedRuns))[via]('search', { status: 'Failed', limit: 1 });
    assert.deepEqual([page.hits.map(h => h.run_id), page.next_offset], [[importedRuns[0].id], 1], via);
    const outline = await (await local(t, [], importedRuns))[via]('replay', { run: importedRuns[3].id });
    assert.deepEqual([outline.imported, outline.steps?.[0].preview], [true, 'imported text'], via);
    const input = await (await local(t, [], importedRuns))[via]('model_input', { run: importedRuns[3].id, step: 2 });
    assert.deepEqual([input.imported, input.messages?.[0].content], [true, 'hello'], via);
  }
});

test('only recorded runs: the answer stays the same, for one lookup in all', async t => {
  const { call, cli, requests, count } = await local(t, recordedRuns, []);
  const query = await call('query', { group: 'status', limit: 2 });
  assert.deepEqual(query, { count: 3, other_count: null, run_ids: recordedRuns.slice(0, 2).map(r => r.id),
    groups: [{ key: 'Succeeded', stats: { runs: 3 } }], context: [], scores: [], missing_text_steps: 0,
    next_after_id: recordedRuns[1].id, total_groups: 1, isError: undefined });
  assert.deepEqual(Object.keys(await call('search')), ['hits', 'next_offset', 'isError']);
  const replay = await call('replay', { run: recordedRuns[0].id });
  assert.equal('imported' in replay, false);
  assert.deepEqual(requests.map(r => r.path), ['s3/import/history', 's3/query', 's3/record/search', 's3/record']);
  assert.equal('history' in requests[2].args, false);
  assert.equal(count('s3/runs'), 0);
  assert.deepEqual(Object.keys(await cli('search')), ['hits', 'next_offset']);
});

test('both kinds: each answer stands under its name, and nothing is added up', async t => {
  const { raw, call, cli } = await local(t, recordedRuns, importedRuns);
  for (const via of [call, cli]) {
    const query = await via('query', { group: 'status', limit: 2 });
    assert.equal('count' in query, false);
    assert.deepEqual([query.recorded.count, query.imported.count], [3, 5]);
    assert.deepEqual(query.imported.groups.map(g => [g.key, g.stats.runs]).sort(), [['Failed', 2], ['Succeeded', 3]]);
    assert.deepEqual([query.recorded.next_after_id, query.imported.next_after_id], [recordedRuns[1].id, importedRuns[1].id]);
    assert.match(query.note, /history=true/);
    const search = await via('search', { limit: 2 });
    assert.deepEqual([search.recorded, search.imported].map(p => [p.hits[0].run_id, p.next_offset]),
      [[recordedRuns[0].id, 2], [importedRuns[0].id, 2]]);
    // A question that one kind cannot answer still shows both.
    const failed = await via('query', { filter: { field: ['status', 'eq', 'Failed'] } });
    assert.deepEqual([failed.recorded.count, failed.imported.count], [0, 2]);
    // The cursor of one collection means nothing in the other.
    for (const [name, args] of [['query', { after_id: importedRuns[1].id }], ['query', { group: 'status', group_offset: 1 }], ['search', { offset: 2 }]]) {
      const refused = await via(name, args);
      assert.equal(refused.error, 'history_required');
      assert.match(refused.next, /history=true/);
    }
    const next = await via('query', { after_id: importedRuns[1].id, limit: 2, history: true });
    assert.deepEqual(next.run_ids, importedRuns.slice(2, 4).map(r => r.id));
    const pair = await via('query', { diverge: [importedRuns[0].id, importedRuns[2].id], limit: 0 });
    assert.deepEqual([pair.recorded, pair.imported.divergence, pair.note], [undefined, 7, undefined]);
    const live = await via('query', { diverge: [recordedRuns[0].id, recordedRuns[2].id], limit: 0 });
    assert.deepEqual([live.recorded?.divergence, live.imported, live.note], [7, undefined, undefined]);
    const across = await via('query', { diverge: [importedRuns[0].id, recordedRuns[2].id], limit: 0 });
    assert.equal(across.error, 'not_found');
    assert.match(across.next, /in one collection/);
    // An error of the input is told as it is.
    assert.equal((await via('search', { min_reward: 2, max_reward: 1 })).hint, 'min_reward must be at most max_reward.');
    for (const [kind, runs] of [[undefined, recordedRuns], [true, importedRuns], [undefined, recordedRuns]])
      assert.equal((await via('replay', { run: runs[1].id })).imported, kind);
  }
  // The tokens line covers both parts: 1 and 3 run IDs are left out.
  const last = (await raw('query', { limit: 2 })).content.at(-1).text;
  assert.ok(Math.abs(parseInt(last.split(': ')[1]) - 4 * 39 / 1.7) < 8, last);
});

test('an explicit history asks one collection, without a lookup', async t => {
  const { call, requests } = await local(t, recordedRuns, importedRuns);
  for (const [history, runs] of [[true, importedRuns], [false, recordedRuns]]) {
    assert.equal((await call('query', { history })).count, runs.length);
    assert.equal((await call('search', { history })).hits.length, runs.length);
  }
  assert.deepEqual(requests.map(r => [r.path, r.args.history]),
    [['s3/query', true], ['s3/record/search', true], ['s3/query', false], ['s3/record/search', undefined]]);
});

test('a burst shares one lookup, and later bursts need none', async t => {
  const burst = (call, name, args) => Promise.all(Array.from({ length: 64 }, () => call(name, args)));
  for (const [recorded, imported, lookups, perCall] of [[recordedRuns, [], 1, 1], [[], importedRuns, 2, 1], [recordedRuns, importedRuns, 2, 2]]) {
    const { call, requests, count } = await local(t, recorded, imported);
    await burst(call, 'query', {});
    assert.equal(requests.length, 64 * perCall + lookups);
    await burst(call, 'search', {});
    assert.ok(requests.length <= 128 * perCall + 2 * lookups, String(requests.length)); // A second one after 10 seconds.
    requests.length = 0;
    // Where the last run was found is asked first.
    await burst(call, 'replay', { run: (imported[1] ?? recorded[1]).id });
    await burst(call, 'replay', { run: (imported[1] ?? recorded[1]).id });
    assert.ok(count('s3/record') <= (perCall > 1 ? 192 : 128), String(count('s3/record')));
    // Empty answers look again, together.
    requests.length = 0;
    await burst(call, 'query', { filter: { field: ['status', 'eq', 'Cancelled'] } });
    assert.ok(requests.length <= 64 * perCall + 16, String(requests.length));
  }
});

test('an import or a recording that comes later is noticed', async t => {
  const { store, call } = await local(t, [], []);
  assert.equal((await call('query')).count, 0);
  store.imported.push(...importedRuns);
  assert.equal((await call('query')).imported.count, 5);
  // An answer that is not empty may be up to 10 seconds behind.
  store.recorded.push(...recordedRuns);
  const none = { filter: { field: ['status', 'eq', 'Running'] } };
  assert.equal((await call('query', none)).recorded.count, 0);
  assert.equal((await call('query')).recorded.count, 3);
});

test('without the lookup the answer says what it does not cover', async t => {
  const { call, failures } = await local(t, recordedRuns, importedRuns);
  failures.set('s3/import/history', { status: 403, body: { code: 'ACCESS_DENIED', message: 'no' } });
  const unsure = await call('query');
  assert.equal(unsure.count, 3);
  assert.match(unsure.note, /Imported runs were not checked/);
  const older = await local(t, recordedRuns, []);
  older.failures.set('s3/import/history', { status: 404, body: '' });
  assert.equal((await older.call('query')).note, undefined);
  failures.clear();
  assert.equal((await call('query', { filter: { field: ['status', 'eq', 'Cancelled'] } })).imported.count, 0);
  failures.set('s3/query', { status: 403, body: { code: 'ACCESS_DENIED', message: 'no' } });
  const refused = await call('query');
  assert.deepEqual([refused.error, refused.hint], ['access_denied', 'Check the key role and corpus in the dashboard.']);
});

test('fork refuses an imported run', async t => {
  const { call, count } = await local(t, recordedRuns, importedRuns);
  assert.equal((await call('fork', { run: importedRuns[0].id, step: 0, confirm: true })).error, 'imported_run');
  assert.equal(count('s3/record/fork'), 0);
});

const broken = { status: 500, body: { code: 'OOPS', message: 'no' } };
const none = { filter: { field: ['status', 'eq', 'Cancelled'] } };

// The operations in this process, with a clock that the test moves.
async function inside(t, recorded, imported) {
  const store = { recorded, imported };
  const api = await setup(t, { sample: store });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const config = { url: api.url, key: 'example', mode: 'write', namespace: 'sample' };
  const tools = operations(config);
  const call = async (name, args = {}) => tools[name].call(tools[name].schema.parse(args));
  return { ...api, config, store, call, later: ms => t.mock.timers.tick(ms) };
}

test('an ID in both collections opens the recorded run, whatever was opened before', async t => {
  const twin = makeRun(importedRuns[3].id, 'Failed', 'recorded twin');
  const { call, cli } = await local(t, [...recordedRuns, twin], importedRuns);
  const seen = run => [run.imported, run.steps?.[0].preview];
  for (const before of [importedRuns[2].id, recordedRuns[0].id]) {
    await call('replay', { run: before });
    for (const via of [call, cli]) {
      assert.deepEqual(seen(await via('replay', { run: twin.id })), [undefined, 'recorded twin']);
      assert.deepEqual(seen(await via('replay', { run: twin.id, history: false })), [undefined, 'recorded twin']);
      assert.deepEqual(seen(await via('replay', { run: twin.id, history: true })), [true, 'imported text']);
      assert.equal((await via('model_input', { run: twin.id, step: 2 })).imported, undefined);
      assert.equal((await via('model_input', { run: twin.id, step: 2, history: true })).imported, true);
    }
    // This stub gives every run an ATIF document, which fork refuses after it has found the recorded run.
    assert.equal((await call('fork', { run: twin.id, step: 0, confirm: true })).error, 'atif_run');
  }
  assert.equal((await call('replay', { run: recordedRuns[0].id, history: true })).error, 'not_found');
});

test('a failed lookup never hides imported runs', async t => {
  const { call, later, failures, count } = await inside(t, [], importedRuns);
  assert.equal((await call('query')).imported.count, 5);
  // Known before, then the lookup fails.
  failures.set('s3/import/history', broken).set('s3/runs', broken);
  later(11_000);
  assert.equal((await call('query')).imported.count, 5);
  assert.equal((await call('search')).imported.hits.length, 5);
  // It fails from the start: an empty answer is given only after both were asked.
  const fresh = await local(t, [], importedRuns);
  fresh.failures.set('s3/import/history', broken);
  const first = await fresh.call('query');
  assert.deepEqual([first.recorded.count, first.imported.count], [0, 5]);
  // Imported runs were found, and only the question for recorded ones is refused.
  const half = await local(t, [], importedRuns);
  half.failures.set('s3/runs', { status: 403, body: { code: 'ACCESS_DENIED', message: 'no' } });
  for (const name of ['query', 'search']) assert.ok((await half.call(name)).imported);
  // A failed lookup is not repeated by every call.
  const asked = count('s3/runs');
  for (let i = 0; i < 5; i++) await call('query');
  assert.equal(count('s3/runs'), asked);
});

test('without a lookup and with nothing imported the answer stays flat', async t => {
  const { call, failures, requests } = await local(t, recordedRuns, []);
  failures.set('s3/import/history', { status: 403, body: { code: 'ACCESS_DENIED', message: 'no' } });
  for (let i = 0; i < 3; i++) assert.equal((await call('query')).count, 3);
  assert.equal(requests.length, 4);
  const empty = await call('query', none);
  assert.deepEqual([empty.count, empty.imported, empty.note], [0, undefined, undefined]);
});

test('one collection that fails does not take the answer of the other', async t => {
  const { raw, call, cli, failures } = await local(t, recordedRuns, importedRuns);
  for (const [name, path, size] of [['query', 's3/query', part => part.count], ['search', 's3/record/search', part => part.hits?.length]]) {
    for (const [bad, good, runs, status] of [['imported', 'recorded', 3, 403], ['recorded', 'imported', 5, 500]]) {
      failures.set(`${path} ${bad}`, { status, body: { code: 'OOPS', message: 'no' } });
      for (const via of [call, cli]) {
        const answer = await via(name);
        assert.equal(size(answer[good]), runs);
        const { error, retryable, next } = answer[bad];
        assert.deepEqual([error, retryable, next], ['oops', status === 500, `Pass history=${bad === 'imported'} to ask these runs alone.`]);
        assert.match(answer.note, /Incomplete/);
      }
      assert.match((await raw(name)).content.at(-1).text, /\+$/);
      failures.clear();
    }
  }
  // Two run IDs that recorded runs do not have, and no word from the imported ones: not "not found".
  failures.set('s3/query imported', broken);
  assert.equal((await call('query', { diverge: importedRuns.slice(0, 2).map(r => r.id) })).error, 'oops');
});

test('slow imported runs or a slow lookup do not hold up recorded runs', async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const { call, failures } = await inside(t, recordedRuns, importedRuns);
  await call('search', { limit: 1 });
  t.mock.method(AbortSignal, 'timeout', ms => timeout(ms === 20_000 ? 100 : ms));
  failures.set('s3/record/search imported', { delay: 1000 });
  const page = await call('search');
  assert.deepEqual([page.recorded.hits.length, page.imported.error], [3, 'timeout']);
  t.mock.timers.reset();
  const other = await inside(t, recordedRuns, []);
  AbortSignal.timeout.mock.mockImplementation(ms => timeout(ms === 3000 ? 100 : ms));
  other.failures.set('s3/import/history', { delay: 1000 });
  const query = await other.call('query');
  assert.equal(query.count, 3);
  assert.match(query.note, /not checked/);
});

test('recorded runs that fit alone are not refused because of the imported ones', async t => {
  const long = runs => runs.map(r => ({ ...r, id: r.id, tags: { note: 'x'.repeat(9000) } }));
  const { raw, call } = await local(t, long([...recordedRuns, ...recordedRuns]), long(importedRuns));
  const page = await call('search');
  assert.deepEqual([page.recorded?.hits.length, page.imported?.error], [6, 'too_large']);
  assert.match(page.imported.next, /history=true/);
  assert.equal((await call('search', { history: true })).hits.length, 5);
  assert.ok(parseInt((await raw('search')).content.at(-1).text.slice(18)) > 5 * 9000 / 3.4);
});

test('the lookup is repeated after 10 seconds until both kinds are found', async t => {
  const { call, later, store, count, requests } = await inside(t, [...recordedRuns], []);
  const lookups = () => [count('s3/import/history'), count('s3/runs')];
  for (let i = 0; i < 3; i++) await call('query');
  assert.deepEqual(lookups(), [1, 0]);
  store.imported = importedRuns;
  later(9000);
  assert.equal((await call('query')).count, 3);
  later(2000);
  assert.equal((await call('query')).imported.count, 5);
  assert.deepEqual(lookups(), [2, 1]);
  for (let i = 0; i < 3; i++, later(20_000)) await call('query', none);
  assert.deepEqual(lookups(), [2, 1]);
  // With one kind, an empty answer costs one more request.
  for (const runs of [[recordedRuns, []], [[], importedRuns]]) {
    t.mock.timers.reset();
    const one = await inside(t, ...runs);
    await one.call('query');
    one.requests.length = 0;
    for (let i = 0; i < 5; i++) { one.later(1); await one.call('query', none); }
    assert.equal(one.requests.length, 10);
  }
  assert.ok(requests.length);
});

test('one step of an imported run has the mark, and a part of unknown size its plus', async t => {
  const { call } = await inside(t, recordedRuns, importedRuns);
  assert.equal((await call('replay', { run: importedRuns[0].id, step: 0 })).imported, true);
  assert.equal('imported' in JSON.parse(JSON.stringify(await call('replay', { run: recordedRuns[0].id, step: 0 }))), false);
  const search = await call('search', { limit: 1 });
  assert.equal(search[UNSEEN].parts.imported.more, true);
  assert.match(remaining(search, search[UNSEEN]), /^tokens remaining: \d+\+$/);
  assert.match(remaining({ a: {}, b: {} }, { parts: { a: {}, b: {} } }), /^tokens remaining: 0$/);
});

test('a process forgets namespaces after a thousand', async t => {
  const namespaces = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => ['n' + i, { recorded: recordedRuns, imported: [] }]));
  const { url, requests } = await setup(t, namespaces);
  const ask = async namespace => {
    const { query } = operations({ url, key: 'many', mode: 'read', namespace });
    await query.call(query.schema.parse({}));
  };
  await ask('n0');
  for (let i = 1; i < 1001; i += 50) await Promise.all(Array.from({ length: 50 }, (_, j) => ask('n' + (i + j))));
  await ask('n0');
  assert.equal(requests.filter(r => r.path === 's3/import/history' && r.args.prefix === 'n0').length, 2);
});

test('hosted calls share lookups for one key and namespace only', async t => {
  const api = await setup(t, { old: { recorded: [], imported: importedRuns }, live: { recorded: recordedRuns, imported: [] },
    mixed: { recorded: recordedRuns, imported: importedRuns } });
  let key = 'one';
  const handler = await createHostedMcpHandler(() => ({ url: api.url, key, mode: 'account' }));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(api.url + '/mcp'),
    { fetch: (to, init) => handler.fetch(new Request(to, init)) }));
  t.after(() => client.close());
  const call = async namespace => read(await client.callTool({ name: 'query', arguments: { namespace } }));
  for (let i = 0; i < 3; i++) {
    const [old, live] = await Promise.all([call('old'), call('live')]);
    assert.deepEqual([old.imported.count, live.count], [5, 3]);
  }
  assert.deepEqual([api.count('s3/import/history'), api.count('s3/runs')], [2, 1]);
  const pair = await client.callTool({ name: 'query', arguments: { namespace: 'mixed', diverge: recordedRuns.slice(0, 2).map(r => r.id), limit: 0 } });
  assert.equal(read(pair).recorded?.divergence, 7);
  key = 'two';
  await call('live');
  assert.deepEqual(api.requests.filter(r => r.path === 's3/import/history' && r.args.prefix !== 'mixed').map(r => r.key).sort(),
    ['Bearer one', 'Bearer one', 'Bearer two']);
});

const refused = times => ({ status: 429, body: { code: 'RATE_LIMITED', message: 'no', retry_after_ms: 20 }, times });

test('a lookup that is refused for a moment changes no answer', async t => {
  const { call, failures, requests } = await local(t, recordedRuns, []);
  const want = [await call('query'), await call('query', none)];
  const other = await local(t, recordedRuns, []);
  other.failures.set('s3/import/history', refused(3));
  assert.deepEqual(await Promise.all([other.call('query'), other.call('query', none)]), want);
  other.failures.set('s3/import/history', refused(1));
  assert.deepEqual(await other.call('query', none), want[1]);
  assert.equal(other.failures.size, 0);
  assert.ok(requests.length <= 6 && !failures.size);
});

test('a caller that cancels does not end the lookup for the others', async t => {
  const { url, failures, requests } = await setup(t, { sample: { recorded: [], imported: importedRuns } });
  const { query } = operations({ url, key: 'cancel', mode: 'read', namespace: 'sample' });
  failures.set('s3/import/history', { delay: 300 });
  const first = new AbortController();
  const ask = signal => oneCall(() => query.call(query.schema.parse({})), signal);
  const gone = assert.rejects(ask(first.signal));
  const others = Array.from({ length: 5 }, () => ask());
  setTimeout(() => first.abort(new Error('cancelled')), 100);
  for (const answer of await Promise.all(others)) assert.deepEqual([answer.imported.count, answer.recorded], [5, undefined]);
  await gone;
  assert.equal(requests.filter(r => r.path === 's3/import/history').length, 1);
});

test('an empty answer beside a failed one is an error', async t => {
  const { raw, cli, failures } = await local(t, recordedRuns, importedRuns);
  const failed = { filter: { field: ['status', 'eq', 'Failed'] } };
  failures.set('s3/query imported', broken);
  for (const args of [failed, { ...failed, limit: 0 }]) {
    const result = await raw('query', args);
    assert.equal(result.isError, true);
    const { error, retryable, next } = read(result);
    assert.deepEqual([error, retryable], ['oops', true]);
    assert.match(next, /^Only the recorded runs answered, and none matches\./);
  }
  assert.equal((await cli('query', failed)).error, 'oops');
  failures.set('s3/query imported', { status: 403, body: { code: 'ACCESS_DENIED', message: 'no' } });
  const denied = read(await raw('query', failed));
  assert.deepEqual([denied.retryable, denied.next],
    [false, 'Only the recorded runs answered, and none matches. Check the key role and corpus in the dashboard.']);
  assert.equal(read(await raw('query')).recorded.count, 3);
});

test('of two answers the one that fits is kept, and the advice for the other one works', async t => {
  const big = run => ({ ...run, tags: { note: 'x'.repeat(30_000) } });
  // Nothing recorded matches, and the imported runs alone are too large.
  const one = await local(t, recordedRuns, importedRuns.map(big));
  const empty = await one.raw('search', { status: 'Failed', limit: 3 });
  assert.deepEqual([empty.isError, read(empty).recorded?.hits.length], [undefined, 0]);
  importedRuns.forEach(run => one.store.imported.push({ ...big(run), id: run.id.replace(/^2/, '3'), status: 'Failed' }));
  const refusal = await one.raw('search', { status: 'Failed' });
  assert.deepEqual([refusal.isError, read(refusal).error], [true, 'too_large']);
  // Something recorded matches: the advice names the smaller limit too.
  const { recorded, imported } = await one.call('search');
  assert.deepEqual([recorded.hits.length, imported.error], [3, 'too_large']);
  assert.match(imported.next, /history=true.*Lower limit/);
  // The recorded runs are too large, the imported ones fit.
  const two = await local(t, recordedRuns.map(big), importedRuns);
  const page = await two.call('search');
  assert.deepEqual([page.imported.hits.length, page.recorded.error], [5, 'too_large']);
  assert.match(page.recorded.next, /history=false.*Lower limit/);
  // A side that failed is no answer.
  one.failures.set('s3/record/search recorded', broken);
  assert.equal((await one.raw('search')).isError, true);
});

const mixed = history => [['Succeeded'], ['Succeeded', noOutcome], ['Failed'], ['Cancelled', noOutcome], ['Running', noOutcome],
  ['Succeeded', { 'maxq.outcome': 'other' }]].map(([status, tags], i) =>
  ({ ...makeRun(`${history ? 2 : 1}0000000-0000-4000-8000-00000000000${i}`, status, 'text'), tags }));
const outcomes = ['Succeeded', 'Unknown', 'Failed', 'Unknown', 'Running', 'Succeeded'];

test('a run whose outcome nobody knows is shown as Unknown', async t => {
  const { client, call, cli, store } = await local(t, mixed(false), mixed(true));
  for (const via of [call, cli]) {
    for (const [side, runs] of Object.entries(store)) {
      const history = side === 'imported';
      assert.deepEqual((await via('search'))[side].hits.map(h => h.status), outcomes);
      assert.deepEqual((await via('search', { history })).hits.map(h => h.status), outcomes);
      for (const [i, { id }] of runs.entries()) {
        const shown = [await via('replay', { run: id, history }), await via('replay', { run: id, history, step: 0 })];
        assert.deepEqual(shown.map(x => x.run.status), [outcomes[i], outcomes[i]]);
      }
    }
    // The tag stays visible.
    assert.deepEqual((await via('search', { history: false })).hits[1].tags, noOutcome);
  }
  const { contents } = await client.readResource({ uri: 'maxq://runs/' + store.recorded[1].id });
  assert.equal(JSON.parse(contents[0].text).run.status, 'Unknown');
});

test('search finds runs by the outcome that it shows, also on an older server', async t => {
  for (const older of [false, true]) {
    const { call, cli, store } = await local(t, mixed(false), mixed(true));
    store.older = older;
    for (const via of [call, cli]) for (const history of [false, true]) for (const status of ['Unknown', 'Succeeded', 'Failed', 'Cancelled', 'Running']) {
      const runs = history ? store.imported : store.recorded;
      const wanted = runs.filter((_, i) => outcomes[i] === status).map(r => r.id);
      const page = await via('search', { status: status.toLowerCase(), history });
      assert.deepEqual([page.hits.map(h => h.run_id), page.next_offset], [wanted, null], `${status}, older: ${older}`);
      assert.ok(page.hits.every(h => h.status === status));
      // Page by page: none is missing, none comes twice.
      const found = [];
      for (let offset = 0; offset !== null;) {
        const next = await via('search', { status, history, limit: 1, offset });
        found.push(...next.hits.map(h => h.run_id));
        offset = next.next_offset;
      }
      assert.deepEqual(found, wanted);
      // What the server could not leave out itself is said.
      const extra = older && ['Succeeded', 'Cancelled'].includes(status);
      if (extra) assert.match(page.note, /^1 run.*another outcome.*next_offset/);
      else if (status !== 'Unknown') assert.equal('note' in page, false);
    }
    const none = await call('search', { status: 'Unknown', tags: { 'maxq.outcome': 'other' }, history: false });
    assert.deepEqual(none.hits, []);
  }
});

test('an empty page of an older server is no empty answer', async t => {
  const { call, store, failures } = await local(t, mixed(false).slice(1), mixed(true));
  store.older = true;
  failures.set('s3/record/search imported', broken);
  const { recorded, imported } = await call('search', { status: 'Succeeded', limit: 1 });
  assert.deepEqual([recorded.hits, recorded.next_offset, imported.error], [[], 1, 'oops']);
});
