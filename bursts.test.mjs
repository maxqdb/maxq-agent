// An agent sends many calls at once to a server that takes only a few. The calls wait instead of failing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const until = async done => { while (!done()) await sleep(5); };

// Takes `most` requests at once and refuses the others as MaxQ does. A run's model repeats its ID, so that each
// answer shows which question it belongs to. `refuse` and `work` may be replaced by a test.
async function api(t, most = Infinity) {
  const it = { most, refuse: () => {}, work: () => sleep(20), waitMs: 50, active: 0, peak: 0, requests: 0, refused: 0, served: [], forks: [] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://api');
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const route = url.pathname.slice(7);
    if (!['record', 'record/fork', 'query'].includes(route)) return res.writeHead(404).end();
    const id = body?.parent_run_id ?? url.searchParams.get('run_id');
    it.requests++;
    if (route === 'record/fork') it.forks.push(body.run_id);
    const refusal = it.refuse({ route, id, body }) ?? (it.active >= it.most
      ? { status: 429, body: { code: 'CONCURRENCY_LIMITED', message: 'Too many requests in flight.', retry_after_ms: it.waitMs } } : null);
    if (refusal) {
      it.refused++;
      return res.writeHead(refusal.status, refusal.headers).end(refusal.body && JSON.stringify(refusal.body));
    }
    it.active++;
    it.peak = Math.max(it.peak, it.active);
    res.once('close', () => { it.active--; });
    it.served.push(id);
    await it.work(id, res);
    res.setHeader('content-type', 'application/json');
    const run = { run_id: body?.run_id ?? id, model_id: 'model-' + id, status: 'Succeeded', step_count: 1, total_tokens: 1 };
    res.end(JSON.stringify(route === 'record' ? { run, atif: null, steps: [
      { role: 'User', tokens: [97], timestamp_ns: 1, latency_us: 0, reward: null, tool_calls: [], attributes: {} }] } : run));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  it.url = 'http://127.0.0.1:' + server.address().port;
  return it;
}

async function agent(t, { url }, mode = 'read') {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dirname, 'mcp/mcp.mjs'), 'env'],
    env: { PATH: process.env.PATH, MAXQ_URL: url, MAXQ_API_KEY: randomUUID(), MAXQ_NAMESPACE: 'sample', MAXQ_MODE: mode },
  }));
  t.after(() => client.close());
  const call = async (name, args, options) => {
    const result = await client.callTool({ name, arguments: args }, options);
    return { ok: !result.isError, ...JSON.parse(result.content[0].text) };
  };
  return { call, replay: (id, options) => call('replay', { run: String(id) }, options) };
}

// The tools without a client between, so that a test can shorten the patience.
async function direct({ url }, seconds, mode = 'read') {
  const { oneCall } = await import('./shared/burst.mjs');
  const { failure, operations } = await import('./shared/operations.mjs');
  const tools = operations({ url, key: randomUUID(), namespace: 'sample', mode });
  return (name, args, signal) => oneCall(() => tools[name].call(args), signal, seconds)
    .then(data => ({ ok: true, ...data }), error => ({ ok: false, ...failure(error) }));
}

const right = (results, from = 0) => results.forEach((result, i) => {
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual([result.run.run_id, result.run.model_id], [String(from + i), 'model-' + (from + i)]);
});

test('128 calls at once to a server that takes 4 all get their own answer', async t => {
  const server = await api(t, 4);
  const { replay } = await agent(t, server);
  right(await Promise.all(Array.from({ length: 128 }, (_, i) => replay(i))));
  assert.equal(server.peak, 4);
  assert.equal(server.served.length, 128);
  const first = server.requests;
  t.diagnostic(`${first} requests for 128 calls`);
  // At most one refusal for each call of the burst, and then one now and then to find out whether more is allowed.
  assert.ok(first <= 128 + 124 + 64, String(first));
  // The process has learned what the server takes, so the next burst is refused rarely.
  right(await Promise.all(Array.from({ length: 128 }, (_, i) => replay(200 + i))), 200);
  t.diagnostic(`${server.requests - first} requests for the next 128 calls`);
  assert.ok(server.requests - first <= 128 + 64, String(server.requests - first));
});

test('a server that refuses nothing gets all calls at once', async t => {
  const server = await api(t);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.work = () => held;
  const { replay } = await agent(t, server);
  const results = Array.from({ length: 128 }, (_, i) => replay(i));
  await until(() => server.active === 128);
  release();
  right(await Promise.all(results));
  assert.equal(server.requests, 128);
});

test('a slow call holds up only its own place, and waiting calls keep their order', async t => {
  const server = await api(t, 2);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  // The sleep is longer than any wait after a refusal, so all calls stand in line before the second one is served.
  server.work = id => id === '0' ? held : sleep(server.served.length === 2 ? 1000 : 5);
  const { replay } = await agent(t, server);
  const slow = replay(0);
  await until(() => server.active === 1);
  const quick = [];
  for (let i = 1; i <= 20; i++) {
    quick.push(replay(i));
    if (i === 1) await until(() => server.active === 2);
  }
  right(await Promise.all(quick), 1);
  assert.equal(server.active, 1);
  release();
  right([await slow]);
  // A call that was refused while the limit was probed returns a moment later than its place in the order.
  const order = server.served.slice(2).map(Number);
  const late = order.filter((id, i) => i && id < order[i - 1]).length;
  assert.ok(late <= 6, order.join());
});

test('a server that refuses for ever gets few requests, and the error says what to do', async t => {
  const server = await api(t, 0);
  const call = await direct(server, 1.5);
  const began = Date.now();
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => call('replay', { run: String(i) })));
  const took = Date.now() - began;
  assert.ok(took < 10_000, String(took));
  assert.ok(server.requests <= 100, String(server.requests));
  for (const { ok, error, message, retryable, hint } of results) {
    assert.deepEqual([ok, error, retryable], [false, 'busy', true]);
    assert.match(message, /waited [1-9]\d* s, with \d+ others in line/);
    assert.match(hint, /^Call again in \d+ s, with fewer calls at once or a narrower question/);
  }
  assert.ok(results.some(({ message }) => Number(/with (\d+) others/.exec(message)[1]) >= 10));
  // Nothing goes on in the background.
  const { requests } = server;
  await sleep(1500);
  assert.equal(server.requests, requests);
});

test('a wait that is longer than the time left is told at once', async t => {
  const server = await api(t);
  const { replay } = await agent(t, server);
  for (const refusal of [{ status: 429, body: { code: 'RATE_LIMITED', message: 'x', retry_after_ms: 70_000 } },
    { status: 503, headers: { 'retry-after': '70' } }]) {
    server.refuse = () => refusal;
    server.requests = 0;
    const { error, hint } = await replay(1);
    assert.deepEqual([error, server.requests], ['busy', 1]);
    const [, seconds] = /^Call again in (\d+) s/.exec(hint);
    assert.ok(seconds >= 70 && seconds <= 90, hint);
  }
});

test('reads are sent again after 503, but not for long when it names no time', async t => {
  const server = await api(t);
  const { replay } = await agent(t, server);
  server.refuse = () => server.requests < 3 ? { status: 503, headers: { 'retry-after': '0' } } : null;
  right([await replay(0)]);
  assert.equal(server.requests, 3);
  server.requests = 0;
  server.refuse = () => ({ status: 503 });
  const down = await replay(1);
  assert.deepEqual([down.ok, down.status, down.retryable], [false, 503, true]);
  assert.ok(server.requests <= 5, String(server.requests));
  // A server that prepares its index says how far it is. The agent should read that now.
  server.requests = 0;
  server.refuse = () => ({ status: 503, body: { code: 'INDEXING', message: '3 of 9 are ready.', retry_after_ms: 1000 } });
  const indexing = await replay(1);
  assert.deepEqual([indexing.error, indexing.detail, server.requests], ['indexing', '3 of 9 are ready.', 1]);
});

test('a fork is sent again only when it was surely not done, with the same child ID', async t => {
  const server = await api(t);
  const { call } = await agent(t, server, 'write');
  const fork = { run: '5', step: 0, confirm: true };
  const refused = { status: 429, body: { code: 'CONCURRENCY_LIMITED', message: 'x', retry_after_ms: 10 } };
  server.refuse = ({ route }) => route === 'record/fork' && server.forks.length < 3 ? refused : null;
  const done = await call('fork', fork);
  assert.ok(done.ok, JSON.stringify(done));
  assert.equal(server.forks.length, 3);
  assert.deepEqual([...new Set(server.forks)], [done.run.run_id]);
  assert.equal(server.served.length, 2); // The parent was read once, and one fork was done.
  // 503 may come after the work, even if it names a time.
  server.forks = [];
  server.refuse = ({ route }) => route === 'record/fork' ? { status: 503, headers: { 'retry-after': '1' } } : null;
  const unknown = await call('fork', fork);
  assert.deepEqual([unknown.ok, unknown.retryable, server.forks.length], [false, false, 1]);
  assert.match(unknown.message, /outcome unknown.*Child ID/);
  // A fork that never got its turn changed nothing, and says so.
  server.refuse = ({ route }) => route === 'record/fork' ? refused : null;
  const never = await (await direct(server, 0.5, 'write'))('fork', fork);
  assert.deepEqual([never.error, never.retryable], ['busy', false]);
  assert.match(never.message, /changed nothing/);
});

test('the CLI waits too, and tells how long', async t => {
  const server = await api(t);
  const run = promisify(execFile);
  const cli = () => run(process.execPath, [join(import.meta.dirname, 'cli/cli.mjs'), 'env', 'replay', '{"run":"5"}'],
    { env: { PATH: process.env.PATH, MAXQ_URL: server.url, MAXQ_API_KEY: randomUUID(), MAXQ_NAMESPACE: 'sample' } });
  const refusal = wait => ({ status: 429, body: { code: 'RATE_LIMITED', message: 'x', retry_after_ms: wait } });
  server.refuse = () => server.requests < 2 ? refusal(1000) : null;
  assert.equal(JSON.parse((await cli()).stdout).run.run_id, '5');
  server.requests = 0;
  server.refuse = () => refusal(server.requests < 2 ? 1000 : 70_000);
  await assert.rejects(cli(), error => {
    const { error: code, message, hint } = JSON.parse(error.stderr.split('\n')[0]);
    assert.equal(code, 'busy');
    assert.match(message, /This one waited [1-9]\d* s/);
    assert.match(hint, /^Call again in \d\d s/);
    return true;
  });
});

test('a call that is already cancelled does not join the line', async () => {
  const { oneCall, standIn } = await import('./shared/burst.mjs');
  const line = [];
  await assert.rejects(oneCall(() => standIn(line), AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(line.length, 0);
});

test('a cancelled call leaves its place at once', async t => {
  const server = await api(t, 1);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.work = id => id === '0' ? held : sleep(5);
  const { replay } = await agent(t, server);
  const cancel = [new AbortController(), new AbortController()];
  const first = assert.rejects(replay(0, { signal: cancel[0].signal }));
  await until(() => server.active === 1);
  const second = assert.rejects(replay(1, { signal: cancel[1].signal }));
  await until(() => server.refused >= 1);
  const third = replay(2);
  // The one in line goes, then the one under way. The third gets the place although nobody released the first.
  cancel[1].abort();
  await second;
  cancel[0].abort();
  await first;
  right([await third], 2);
  assert.deepEqual(server.served, ['0', '2']);
  release();
});

test('an answer that breaks off gives its place back', async t => {
  const server = await api(t, 1);
  server.work = (id, res) => {
    if (id !== '0') return sleep(5);
    res.writeHead(200, { 'content-length': 100 }).write('{');
    setTimeout(() => res.destroy(), 20);
    return new Promise(() => {});
  };
  const { replay } = await agent(t, server);
  const [broken, ...rest] = await Promise.all([0, 1, 2, 3].map(id => replay(id)));
  assert.equal(broken.ok, false);
  right(rest, 1);
});
