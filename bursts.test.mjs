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
// answer shows which question it belongs to. `refuse`, `work` and `answer` may be replaced by a test.
async function api(t, most = Infinity) {
  const it = { most, refuse: () => {}, work: () => sleep(20), answer: () => {}, waitMs: 50, active: 0, peak: 0, requests: 0, refused: 0, served: [], forks: [] };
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
    res.end(JSON.stringify(it.answer({ route, id }) ?? (route === 'record' ? { run, atif: null, steps: [
      { role: 'User', tokens: [97], timestamp_ns: 1, latency_us: 0, reward: null, tool_calls: [], attributes: {} }] } : run)));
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

test('a slow call does not hold up others after a refusal', async t => {
  const server = await api(t);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.work = id => id >= 900 ? held : sleep(5);
  let refusals = 1;
  server.refuse = ({ id }) => id < 900 && refusals-- > 0
    ? { status: 429, body: { code: 'RATE_LIMITED', message: 'x', retry_after_ms: 20 } } : null;
  const { replay } = await agent(t, server);
  const slow = [replay(900)];
  await until(() => server.active === 1);
  right([await replay(0)]);
  // Now only the slow call was under way when the server refused one, and the next ones to go are slow too.
  refusals = 1;
  const again = replay(1);
  await until(() => server.refused === 2);
  slow.push(replay(901), replay(902));
  right([await again], 1);
  right(await Promise.all(Array.from({ length: 20 }, (_, i) => replay(2 + i))), 2);
  await until(() => server.active === 3);
  release();
  right(await Promise.all(slow), 900);
});

test('the limit grows again while answers come', async t => {
  const server = await api(t, 2);
  const { replay } = await agent(t, server);
  right(await Promise.all(Array.from({ length: 20 }, (_, i) => replay(i))));
  server.most = Infinity;
  right(await Promise.all(Array.from({ length: 200 }, (_, i) => replay(i))));
  assert.ok(server.peak >= 10, String(server.peak));
});

test('each key has a line of its own', async t => {
  const server = await api(t);
  server.refuse = ({ id }) => id === '999' ? { status: 429, body: { code: 'RATE_LIMITED', message: 'x', retry_after_ms: 100 } } : null;
  server.work = () => sleep(200);
  const [one, other] = [await direct(server, 1), await direct(server)];
  const refused = one('replay', { run: '999' });
  await until(() => server.refused > 0);
  right(await Promise.all(Array.from({ length: 30 }, (_, i) => other('replay', { run: String(i) }))));
  assert.equal(server.peak, 30);
  assert.equal((await refused).error, 'busy');
});

test('waiting calls stand in the order in which they came', async () => {
  const { oneCall, standIn } = await import('./shared/burst.mjs');
  const line = [];
  const calls = [oneCall(() => sleep(20).then(() => standIn(line, { name: 'first' }))), oneCall(() => standIn(line, { name: 'second' }))];
  await until(() => line.length === 2);
  assert.deepEqual(line.map(({ name }) => name), ['first', 'second']);
  while (line.length) line[0].go();
  await Promise.all(calls);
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
  // It asks less and less often.
  server.requests = 0;
  assert.equal((await (await direct(server, 3))('replay', { run: '0' })).error, 'busy');
  assert.ok(server.requests >= 3 && server.requests <= 8, String(server.requests));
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
  const indexing = await (await agent(t, server)).replay(1);
  assert.deepEqual([indexing.error, indexing.detail, server.requests], ['indexing', '3 of 9 are ready.', 1]);
});

test('a server that is down says so itself, and soon', async t => {
  const server = await api(t);
  server.refuse = () => ({ status: 503, body: { code: 'CLUSTER_UNAVAILABLE', message: 'Unavailable for now.', retry_after_ms: 200 } });
  const { replay } = await agent(t, server);
  const said = ({ error, status, detail, retryable }) =>
    assert.deepEqual([error, status, detail, retryable], ['cluster_unavailable', 503, 'Unavailable for now.', true]);
  said(await replay(0));
  assert.ok(server.requests <= 4, String(server.requests));
  // A burst hears it too. Then the server is back.
  const burst = await agent(t, server);
  server.requests = 0;
  const began = Date.now();
  (await Promise.all(Array.from({ length: 40 }, (_, i) => burst.replay(i)))).forEach(said);
  assert.ok(Date.now() - began < 10_000);
  assert.ok(server.requests <= 90, String(server.requests));
  server.refuse = () => {};
  right(await Promise.all(Array.from({ length: 40 }, (_, i) => burst.replay(i))));
});

test('a burst waits as long as a single call for a server that comes back', async t => {
  const server = await api(t);
  const { replay } = await agent(t, server);
  const back = Date.now() + 2500;
  server.refuse = () => Date.now() < back
    ? { status: 503, body: { code: 'CLUSTER_UNAVAILABLE', message: 'x', retry_after_ms: 1000 } } : null;
  right(await Promise.all(Array.from({ length: 128 }, (_, i) => replay(i))));
});

test('INDEXING says nothing about how many calls the server takes', async t => {
  const server = await api(t);
  const { replay } = await agent(t, server);
  server.refuse = () => ({ status: 503, body: { code: 'INDEXING', message: 'x', retry_after_ms: 1000 } });
  for (const { error } of await Promise.all(Array.from({ length: 6 }, (_, i) => replay(i)))) assert.equal(error, 'indexing');
  assert.equal(server.requests, 6);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.refuse = () => {};
  server.work = () => held;
  const burst = Array.from({ length: 40 }, (_, i) => replay(i));
  await until(() => server.active > 0);
  await sleep(500);
  const { active } = server;
  release();
  right(await Promise.all(burst));
  assert.equal(active, 40);
});

test('a call that gave up repeats what the server said', async t => {
  const server = await api(t);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.work = () => held;
  const call = await direct(server, 1);
  const slow = call('replay', { run: '0' });
  await until(() => server.active === 1);
  server.refuse = () => ({ status: 429, body: { code: 'RATE_LIMITED', message: 'Heavy questions wait.', retry_after_ms: 50 } });
  const { error, status, detail, hint } = await call('replay', { run: '1' });
  assert.deepEqual([error, status, detail], ['busy', 429, 'Heavy questions wait.']);
  assert.match(hint, /fewer calls/);
  server.refuse = () => ({ status: 503, body: { code: 'UNAVAILABLE', message: 'Down.', retry_after_ms: 70_000 } });
  const down = await call('replay', { run: '2' });
  assert.deepEqual([down.error, down.status, down.detail], ['busy', 503, 'Down.']);
  // Fewer calls would not help here.
  assert.match(down.hint, /^Call again in \d\d s\.$/);
  release();
  assert.ok((await slow).ok);
});

test('only waiting counts as waiting', async t => {
  const server = await api(t);
  const call = await direct(server, 1);
  // An older server does not know top_errors, so the tool reads the runs itself.
  const older = ({ route, body }) => route === 'query' && body.query.top_errors
    ? { status: 400, body: { code: 'INVALID_REQUEST', message: 'unknown field `top_errors`' } } : null;
  server.answer = ({ route }) => route === 'query' ? { count: 1, run_ids: ['5'], groups: [] } : null;
  server.work = id => sleep(id === null ? 1300 : 5);
  let refusals = 1;
  server.refuse = it => older(it) ?? (it.route === 'record' && refusals-- > 0
    ? { status: 429, body: { code: 'RATE_LIMITED', message: 'x', retry_after_ms: 50 } } : null);
  const worked = await call('query', { top_errors: true, limit: 5, history: false, group_limit: 5, group_offset: 0 });
  assert.ok(worked.ok, JSON.stringify(worked));
  // Without room for the reads there is no answer, rather than one that looks complete.
  server.refuse = it => older(it) ?? (it.route === 'record'
    ? { status: 429, body: { code: 'RATE_LIMITED', message: 'x', retry_after_ms: 70_000 } } : null);
  const refused = await call('query', { top_errors: true, limit: 5, history: false, group_limit: 5, group_offset: 0 });
  assert.equal(refused.error, 'busy');
  assert.match(refused.message, /waited 0 s/);
  server.refuse = it => older(it) ?? (it.route === 'record' ? { status: 503, body: { code: 'UNAVAILABLE', message: 'Down.' } } : null);
  const down = await call('query', { top_errors: true, limit: 5, history: false, group_limit: 5, group_offset: 0 });
  assert.deepEqual([down.error, down.detail], ['unavailable', 'Down.']);
});

test('the time for an answer starts after the wait', async t => {
  const server = await api(t);
  const { timeout } = AbortSignal;
  t.mock.method(AbortSignal, 'timeout', () => timeout.call(AbortSignal, 1000));
  server.refuse = () => server.requests < 2
    ? { status: 429, body: { code: 'RATE_LIMITED', message: 'x', retry_after_ms: 900 } } : null;
  server.work = () => sleep(400);
  right([await (await direct(server))('replay', { run: '0' })]);
  server.work = () => sleep(1500);
  assert.equal((await (await direct(server))('replay', { run: '0' })).error, 'timeout');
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

test('a cancelled call stops waiting, but a write under way is finished', async t => {
  const server = await api(t);
  server.refuse = () => ({ status: 429, body: { code: 'RATE_LIMITED', message: 'x', retry_after_ms: 20_000 } });
  const read = new AbortController();
  const began = Date.now();
  const waiting = (await direct(server))('replay', { run: '0' }, read.signal);
  await until(() => server.refused === 1);
  await sleep(50);
  read.abort();
  assert.equal((await waiting).ok, false);
  assert.ok(Date.now() - began < 5000);
  server.refuse = () => {};
  const write = new AbortController();
  server.work = () => sleep(300);
  const fork = (await direct(server, 45, 'write'))('fork', { run: '5', step: 0, confirm: true }, write.signal);
  await until(() => server.forks.length === 1);
  write.abort();
  const done = await fork;
  assert.ok(done.ok, JSON.stringify(done));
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
  // The same without a tool. `park` is only used when there is no place.
  const { fetchInTurn } = await import('./shared/burst.mjs');
  let parked = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  const work = server.work;
  server.work = (id, res) => id === '7' ? held : work(id, res);
  server.most = 2;
  const read = id => fetchInTurn(server.url + '/v1/s3/record?run_id=' + id, { headers: { authorization: 'key' },
    park: wait => { parked++; return wait(); } }).then(response => id === 9 ? response.body.cancel() : response.text());
  const slow = read(7);
  await until(() => server.active === 1);
  await Promise.all([1, 2].map(read));
  assert.equal(parked, 1);
  for (let i = 0; i < 5; i++) {
    await assert.rejects(read(0));
    await read(9);
  }
  assert.equal(parked, 1);
  release();
  await slow;
});
