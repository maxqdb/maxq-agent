// Runs the hosted MCP server over real HTTP, with a stub MaxQ API and a temporary grants database.
// Client addresses arrive the way Caddy sends them: in X-Forwarded-For, over loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHosted } from './hosted/server.mjs';

const day = 86400;
const callback = 'http://127.0.0.1:5050/callback';
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
// A private address per index. Callers move to the next one every 30 requests, the per-address limit.
const flood = i => '10.' + ((i >> 16) & 255) + '.' + ((i >> 8) & 255) + '.' + (i & 255);

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

async function pool(count, width, fn) {
  const results = new Array(count);
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => {
    while (next < count) {
      const i = next++;
      results[i] = await fn(i);
    }
  }));
  return results;
}

// A record of roughly `bytes` of JSON, in the shape GET /v1/s3/record returns.
function recordBody(bytes) {
  const step = JSON.stringify({ role: 'Assistant', tokens: Array(4000).fill(97), timestamp_ns: 1, latency_us: 0,
    reward: null, tool_calls: [], attributes: {}, loss_mask: null, logprobs: null });
  const steps = Array(Math.max(1, Math.ceil(bytes / (step.length + 1)))).fill(step).join(',');
  const run = { run_id: '7', model_id: 'policy', status: 'Succeeded', step_count: 1, total_tokens: 1,
    tokenizer: { name: 'utf8-bytes', vocab_size: 256, chat_template_hash: null, tokenizer_hash: 'ab' } };
  return Buffer.from('{"run":' + JSON.stringify(run) + ',"atif":null,"steps":[' + steps + ']}');
}

// Stub MaxQ API. Tests replace routes to delay or size responses.
async function stubApi(t) {
  const routes = {
    '/v1/namespaces/ns/stats': (req, res) => res.end(JSON.stringify({ namespace: 'ns', run_count: 1 })),
    '/v1/s3/record': (req, res) => res.end(recordBody(1000)),
  };
  const server = createServer((req, res) => {
    const route = routes[new URL(req.url, 'http://api').pathname];
    if (!route) return res.writeHead(404).end();
    res.setHeader('content-type', 'application/json');
    route(req, res);
  }).listen(0, '127.0.0.1');
  server.keepAliveTimeout = 0; // See below
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: 'http://127.0.0.1:' + server.address().port, routes };
}

async function hostedServer(t, { clock, posthogToken, posthogHost, patience, limits } = {}) {
  const api = await stubApi(t);
  const dir = mkdtempSync(join(tmpdir(), 'mqh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const socket = join(dir, 'c.sock');
  const database = join(dir, 'grants.sqlite');
  const options = {
    origin,
    dashboard: 'https://app.example.invalid',
    api: api.url,
    database,
    encryptionKey: randomBytes(32),
    patience,
    limits,
    ...(clock ? { clock } : {}),
    ...(posthogToken ? { posthogToken } : {}),
    ...(posthogHost ? { posthogHost } : {}),
  };
  let running;
  async function start() {
    const hosted = createHosted(options);
    const http = hosted.app.listen(port, '127.0.0.1');
    // By default an idle connection is closed after 5 s. On a busy machine the client may use it in that very moment.
    http.keepAliveTimeout = 0;
    const bridge = hosted.bridge.listen(socket);
    await Promise.all([once(http, 'listening'), once(bridge, 'listening')]);
    let closed = false;
    running = async () => {
      if (closed) return;
      closed = true;
      http.closeAllConnections();
      await Promise.all([http, bridge].map(s => new Promise(resolve => s.close(resolve))));
      await hosted.close();
    };
  }
  async function restart() {
    await running();
    // Let pooled client sockets see the close before the next request.
    await new Promise(resolve => setTimeout(resolve, 50));
    await start();
  }
  await start();
  t.after(() => running());

  const register = (ip, body = { redirect_uris: [callback] }) => fetch(origin + '/register', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body),
  });
  const authorize = (ip, clientId) => fetch(origin + '/authorize?' + new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: callback, code_challenge: challenge,
    code_challenge_method: 'S256', state: 'client-state', resource: origin + '/mcp', scope: 'trajectories:read',
  }), { redirect: 'manual', headers: { 'x-forwarded-for': ip } });
  const token = (ip, fields) => fetch(origin + '/token', {
    method: 'POST', headers: { 'x-forwarded-for': ip }, body: new URLSearchParams(fields),
  });
  // The dashboard's side of consent, over the private socket.
  const consent = body => new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath: socket, path: '/consent', method: 'POST',
      headers: { 'content-type': 'application/json' } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  const handleOf = response => {
    assert.equal(response.status, 303);
    const to = new URL(response.headers.get('location'));
    assert.equal(to.origin + to.pathname, 'https://app.example.invalid/mcp/consent');
    return to.searchParams.get('request');
  };
  const now = () => (clock ?? (() => Math.floor(Date.now() / 1000)))();
  const allow = handle => consent({ request: handle, decision: 'allow', namespace: 'ns', key: 'mq_test_' + randomUUID(),
    keyId: 'key_' + randomUUID(), keyExpires: now() + 100 * day, owner: 'member@example.invalid' });
  async function exchange(ip, clientId, handle) {
    const approved = await allow(handle);
    assert.equal(approved.status, 200);
    const code = new URL(approved.body.location).searchParams.get('code');
    assert.ok(code);
    const response = await token(ip, { grant_type: 'authorization_code', client_id: clientId, code,
      code_verifier: verifier, redirect_uri: callback, resource: origin + '/mcp' });
    assert.equal(response.status, 200);
    return response.json();
  }
  // Register, authorize, consent and exchange the code, as a real client does.
  async function connect(ip) {
    const registered = await register(ip);
    assert.equal(registered.status, 201);
    const { client_id } = await registered.json();
    const tokens = await exchange(ip, client_id, handleOf(await authorize(ip, client_id)));
    return { client_id, ...tokens };
  }
  async function mcp(ip, accessToken, options) {
    const client = new Client({ name: 'test', version: '1' }, options);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { authorization: 'Bearer ' + accessToken, 'x-forwarded-for': ip } },
    }));
    t.after(() => client.close());
    return client;
  }
  function db(fn) {
    const handle = new DatabaseSync(database);
    try { return fn(handle); } finally { handle.close(); }
  }
  const rows = (table, where = '1', ...values) =>
    db(d => d.prepare('SELECT COUNT(*) n FROM ' + table + ' WHERE ' + where).get(...values).n);
  return { api, origin, register, authorize, token, consent, allow, exchange, handleOf, connect, mcp, db, rows, restart, stop: () => running() };
}

const toolError = result => {
  assert.equal(result.isError, true);
  const [, left] = /^tokens remaining: (\d+)\+?$/.exec(result.content.at(-1).text);
  return { ...JSON.parse(result.content[0].text), left: Number(left) };
};

test('a flood from one address is throttled on register, authorize and token', async t => {
  const h = await hostedServer(t);
  const attacker = '203.0.113.7';
  for (let i = 0; i < 30; i++) assert.equal((await h.register(attacker)).status, 201);
  const blocked = await h.register(attacker);
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).error, 'temporarily_unavailable');
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  // Only the address the proxy appends counts. Whatever a client writes before it changes nothing.
  for (let i = 0; i < 5; i++) assert.equal((await h.register('198.51.100.' + i + ', ' + attacker)).status, 429);
  assert.equal((await h.register('203.0.113.8')).status, 201);

  const browser = '203.0.113.9';
  const { client_id } = await (await h.register(browser)).json();
  for (let i = 0; i < 30; i++) h.handleOf(await h.authorize(browser, client_id));
  assert.equal((await h.authorize(browser, client_id)).status, 429);
  // Each client keeps only its newest few authorization requests.
  assert.equal(h.rows('pending', 'client=?', client_id), 16);

  const refresh = { grant_type: 'refresh_token', client_id, refresh_token: 'unknown' };
  for (let i = 0; i < 240; i++) assert.equal((await h.token(browser, refresh)).status, 400);
  assert.equal((await h.token(browser, refresh)).status, 429);
  assert.equal((await h.token('203.0.113.10', refresh)).status, 400);
});

test('a registration and authorization flood cannot lock out a real client', async t => {
  const h = await hostedServer(t);
  const register = async (count, offset) => pool(count, 32, async i => {
    const response = await h.register(flood(Math.floor((offset + i) / 30)));
    assert.equal(response.status, 201);
    return (await response.json()).client_id;
  });
  // Past the 10,000-client cap, new registrations replace the oldest clients without a grant.
  const spam = await register(10100, 0);
  assert.equal(h.rows('clients'), 10000);
  // Keep the 4,096-row pending table full, 16 requests per client from rotating addresses.
  await pool(4200, 32, async i => h.handleOf(await h.authorize(flood(100000 + Math.floor(i / 30)),
    spam[spam.length - 1 - Math.floor(i / 16)])));
  assert.equal(h.rows('pending'), 4096);

  const user = await h.connect('192.0.2.10');
  const client = await h.mcp('192.0.2.10', user.access_token);
  assert.equal((await client.callTool({ name: 'stats', arguments: {} })).structuredContent.run_count, 1);

  // A client waiting on consent outlives a full turnover of the table.
  const registered = await h.register('192.0.2.11');
  const { client_id } = await registered.json();
  const handle = h.handleOf(await h.authorize('192.0.2.11', client_id));
  await register(10100, 20000 * 30);
  assert.equal(h.rows('clients'), 10000);
  assert.equal(h.rows('clients', 'id=?', client_id), 1);
  assert.equal(h.rows('clients', 'id=?', user.client_id), 1);
  const late = await h.exchange('192.0.2.11', client_id, handle);
  const second = await h.mcp('192.0.2.11', late.access_token);
  assert.equal((await second.callTool({ name: 'stats', arguments: {} })).structuredContent.run_count, 1);
});

test('existing grants and clients in a full legacy database keep working', async t => {
  const h = await hostedServer(t);
  const user = await h.connect('192.0.2.20');
  const client = await h.mcp('192.0.2.20', user.access_token);
  await client.close();
  // Rewrite the database as the previous release left it: no new indexes, every client kept for
  // 90 days plus 10 minutes, and the table at its 10,000-row cap with clients that never got a grant.
  const legacy = Math.floor(Date.now() / 1000) + 90 * day + 600;
  const ids = [];
  h.db(d => {
    d.exec('DROP INDEX pending_client; DROP INDEX grants_client;');
    d.prepare('UPDATE clients SET expires=?').run(legacy);
    const insert = d.prepare('INSERT INTO clients VALUES(?,?,?)');
    d.exec('BEGIN');
    for (let i = 0; i < 9999; i++) {
      const id = randomUUID();
      ids.push(id);
      insert.run(id, JSON.stringify({ client_id: id, client_id_issued_at: 1, redirect_uris: [callback],
        token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], scope: 'trajectories:read' }), legacy);
    }
    d.exec('COMMIT');
  });
  assert.equal(h.rows('clients'), 10000);
  await h.restart();
  assert.equal(h.rows('sqlite_master', "type='index' AND name IN ('pending_client','grants_client')"), 2);

  // The access token issued before the restart still works, and so does its refresh token.
  const before = await h.mcp('192.0.2.20', user.access_token);
  assert.equal((await before.callTool({ name: 'stats', arguments: {} })).structuredContent.run_count, 1);
  const refreshed = await h.token('192.0.2.20', { grant_type: 'refresh_token', client_id: user.client_id,
    refresh_token: user.refresh_token, resource: h.origin + '/mcp' });
  assert.equal(refreshed.status, 200);
  const after = await h.mcp('192.0.2.20', (await refreshed.json()).access_token);
  assert.equal((await after.callTool({ name: 'stats', arguments: {} })).structuredContent.run_count, 1);

  // Registration no longer fails when full. It replaces grantless clients, never the connected one.
  await pool(200, 16, async i => assert.equal((await h.register(flood(Math.floor(i / 30)))).status, 201));
  assert.equal(h.rows('clients'), 10000);
  assert.equal(h.rows('clients', 'id=?', user.client_id), 1);
  assert.equal(h.rows('clients', 'expires=?', legacy), 9800);
  assert.equal(h.rows('clients', 'id=?', ids[199]), 0);
  assert.equal(h.rows('clients', 'id=?', ids[200]), 1);
});

test('a client without consent expires after an hour, unless a request is in progress', async t => {
  let now = Math.floor(Date.now() / 1000);
  const h = await hostedServer(t, { clock: () => now });
  const ip = '192.0.2.30';
  const idle = await (await h.register(ip)).json();
  const waiting = await (await h.register(ip)).json();
  now += 3590;
  const handle = h.handleOf(await h.authorize(ip, waiting.client_id));
  now += 20;
  await h.restart(); // Cleanup runs at startup.
  const unknown = await h.authorize(ip, idle.client_id);
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error, 'invalid_client');
  assert.equal(h.rows('clients', 'id=?', idle.client_id), 0);
  // The waiting client's hour has passed, but its request is live, so consent still completes.
  const tokens = await h.exchange(ip, waiting.client_id, handle);
  // Consent keeps the client for the life of its grant.
  now += 29 * day;
  const refreshed = await h.token(ip, { grant_type: 'refresh_token', client_id: waiting.client_id,
    refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);
  await h.restart();
  assert.equal(h.rows('clients', 'id=?', waiting.client_id), 1);
});

test('tool calls cannot fan out or buffer unbounded data', async t => {
  // Calls above the limits wait. Here they give up soon.
  const h = await hostedServer(t, { patience: 0.5 });
  const user = await h.connect('192.0.2.40');
  const client = await h.mcp('192.0.2.40', user.access_token);

  const batch = await fetch(h.origin + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + user.access_token, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'x-forwarded-for': '192.0.2.40' },
    body: JSON.stringify(Array.from({ length: 3 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'stats', arguments: {} } }))),
  });
  assert.equal(batch.status, 400);
  assert.equal((await batch.json()).error.code, -32600);

  // Hold every stats call open until released.
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let waiting = 0;
  h.api.routes['/v1/namespaces/ns/stats'] = async (req, res) => {
    waiting++;
    await held;
    res.end(JSON.stringify({ namespace: 'ns', run_count: 1 }));
  };
  const arrived = async n => { while (waiting < n) await new Promise(resolve => setTimeout(resolve, 10)); };
  const stats = c => c.callTool({ name: 'stats', arguments: {} });
  // One connection gets 8 calls at a time.
  const first = Array.from({ length: 8 }, () => stats(client));
  await arrived(8);
  assert.equal(toolError(await stats(client)).error, 'busy');
  // The process serves 32 at a time across all connections.
  const others = [];
  for (let i = 0; i < 4; i++) {
    const other = await h.connect('192.0.2.' + (41 + i));
    others.push(await h.mcp('192.0.2.' + (41 + i), other.access_token));
  }
  const rest = others.slice(0, 3).flatMap(c => Array.from({ length: 8 }, () => stats(c)));
  await arrived(32);
  assert.equal(toolError(await stats(others[3])).error, 'busy');
  release();
  for (const result of await Promise.all([...first, ...rest])) assert.equal(result.structuredContent.run_count, 1);
  assert.equal((await stats(others[3])).structuredContent.run_count, 1);

  // A response over 4 MB is refused, with or without Content-Length, and the rest is never read.
  const big = recordBody(5 * 2 ** 20);
  for (const declared of [true, false]) {
    h.api.routes['/v1/s3/record'] = (req, res) => {
      if (declared) return res.end(big);
      res.write(big); // Chunked, so the size is known only while reading.
      res.end();
    };
    const tooLarge = toolError(await client.callTool({ name: 'replay', arguments: { run: '7', step: 0 } }));
    assert.equal(tooLarge.error, 'too_large');
    assert.ok(tooLarge.left >= 4 * 2 ** 20 / 3.4, String(tooLarge.left));
  }

  // Calls in flight share 5 MB of response bytes. While one call holds about 3.9 MB, another
  // call's 3 MB read lets go of its bytes and waits. Here it gives up soon.
  const large = recordBody(3.9 * 2 ** 20), three = recordBody(3 * 2 ** 20);
  let finish, sent;
  const finished = new Promise(resolve => { finish = resolve; });
  const firstSent = new Promise(resolve => { sent = resolve; });
  let reads = 0;
  h.api.routes['/v1/s3/record'] = async (req, res) => {
    if (reads++) return res.end(three);
    if (!res.write(large.subarray(0, -1))) await once(res, 'drain');
    sent();
    await finished;
    res.end(large.subarray(-1));
  };
  const slow = client.callTool({ name: 'replay', arguments: { run: '7', step: 0 } });
  await firstSent;
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(toolError(await others[0].callTool({ name: 'replay', arguments: { run: '7', step: 0 } })).error, 'busy');
  finish();
  assert.equal((await slow).structuredContent.step.step_idx, 0);
  // Every slot and byte is released afterwards.
  h.api.routes['/v1/s3/record'] = (req, res) => res.end(three);
  assert.equal((await client.callTool({ name: 'replay', arguments: { run: '7', step: 0 } })).structuredContent.step.step_idx, 0);
});

test('calls above the hosted limits wait in line for their turn', async t => {
  const h = await hostedServer(t, { limits: { calls: 10 } });
  const user = await h.connect('192.0.2.50');
  const client = await h.mcp('192.0.2.50', user.access_token);
  const other = await h.mcp('192.0.2.51', (await h.connect('192.0.2.51')).access_token);
  // This protocol version cancels a call by closing its request.
  const third = await h.mcp('192.0.2.52', (await h.connect('192.0.2.52')).access_token, { versionNegotiation: { mode: 'auto' } });
  const active = new Map(), most = new Map(), served = [];
  let work;
  h.api.routes['/v1/s3/record'] = async (req, res) => {
    const id = new URL(req.url, 'http://api').searchParams.get('run_id');
    const key = req.headers.authorization;
    served.push(id);
    active.set(key, (active.get(key) ?? 0) + 1);
    most.set(key, Math.max(most.get(key) ?? 0, active.get(key)));
    res.once('close', () => active.set(key, active.get(key) - 1));
    await work(id);
    res.end(String(recordBody(1000)).replace('"run_id":"7"', `"run_id":"${id}"`));
  };
  const replay = (c, id, options) => c.callTool({ name: 'replay', arguments: { run: String(id) } }, options);
  const reached = async done => { while (!done()) await new Promise(resolve => setTimeout(resolve, 5)); };

  // 128 at once: 8 are under way at a time, and each call gets its own answer.
  let start;
  const started = new Promise(resolve => { start = resolve; });
  work = () => started;
  const burst = Array.from({ length: 128 }, (_, i) => replay(client, i));
  await reached(() => served.length === 8);
  await new Promise(resolve => setTimeout(resolve, 500));
  start();
  const results = await Promise.all(burst);
  results.forEach((result, i) => assert.equal(result.structuredContent?.run.run_id, String(i), result.content[0].text));
  assert.ok(Math.max(...most.values()) <= 8, String([...most.values()]));

  // One connection has a line of its own. Another one gets the free places at once, and then the next that is free.
  const held = new Map();
  work = id => new Promise(resolve => held.set(id, resolve));
  const long = Array.from({ length: 12 }, (_, i) => replay(client, 200 + i));
  await reached(() => held.size === 8);
  const short = [300, 301].map(id => replay(other, id));
  await reached(() => held.size === 10);
  // A client that hangs up leaves the line, and its question is never sent on.
  const gone = new AbortController();
  const left = assert.rejects(replay(third, 400, { signal: gone.signal }));
  await new Promise(resolve => setTimeout(resolve, 200));
  gone.abort();
  await left;
  await new Promise(resolve => setTimeout(resolve, 200));
  const next = replay(third, 401);
  await new Promise(resolve => setTimeout(resolve, 200));
  held.get('200')();
  // Four calls of the first connection came earlier, but the third connection has none under way.
  await reached(() => held.size === 11);
  assert.ok(held.has('401'), [...held.keys()].join());
  work = async () => {};
  for (const finish of held.values()) finish();
  for (const result of await Promise.all([...long, ...short, next])) assert.ok(!result.isError);
  assert.ok(!served.includes('400'));
});

test('hosted calls that read much data at once wait for each other', async t => {
  const h = await hostedServer(t);
  const client = await h.mcp('192.0.2.70', (await h.connect('192.0.2.70')).access_token);
  const large = String(recordBody(1.5 * 2 ** 20));
  let requests = 0, active = 0, most = 0;
  h.api.routes['/v1/s3/record'] = async (req, res) => {
    requests++;
    most = Math.max(most, ++active);
    res.once('close', () => active--);
    // All 8 arrive before the first answer, and only 3 of the answers fit.
    for (let i = 0; active < 8 && requests <= 8 && i < 400; i++) await new Promise(resolve => setTimeout(resolve, 5));
    res.end(large.replace('"run_id":"7"', `"run_id":"${new URL(req.url, 'http://api').searchParams.get('run_id')}"`));
  };
  const results = await Promise.all(Array.from({ length: 24 }, (_, i) =>
    client.callTool({ name: 'replay', arguments: { run: String(i), step: 0 } })));
  results.forEach((result, i) => assert.equal(result.structuredContent?.run.run_id, String(i), result.content[0].text));
  assert.equal(most, 8);
  t.diagnostic(`${requests} requests for 24 calls`);
  assert.ok(requests > 24 && requests <= 24 * 3, String(requests));
});

test('calls that the API refuses leave their hosted slots to others', async t => {
  const h = await hostedServer(t, { limits: { calls: 2, callsPerGrant: 1, waitingPerGrant: 4 } });
  const one = await h.mcp('192.0.2.80', (await h.connect('192.0.2.80')).access_token);
  const other = await h.mcp('192.0.2.81', (await h.connect('192.0.2.81')).access_token);
  let refuse = true, refused = 0;
  h.api.routes['/v1/s3/record'] = (req, res) => {
    const id = new URL(req.url, 'http://api').searchParams.get('run_id');
    if (refuse && id >= 500) {
      refused++;
      return res.writeHead(429).end(JSON.stringify({ code: 'RATE_LIMITED', message: 'x', retry_after_ms: 100 }));
    }
    res.end(String(recordBody(1000)).replace('"run_id":"7"', `"run_id":"${id}"`));
  };
  const replay = (client, id) => client.callTool({ name: 'replay', arguments: { run: String(id) } });
  const waiting = Array.from({ length: 5 }, (_, i) => replay(one, 500 + i));
  while (refused < 3) await new Promise(resolve => setTimeout(resolve, 5));
  // The API refuses for as long as it takes to answer these.
  const began = Date.now();
  for (const result of await Promise.all([1, 2, 3].map(id => replay(other, id)))) assert.ok(!result.isError, result.content[0].text);
  assert.ok(Date.now() - began < 10_000, String(Date.now() - began));
  // They still count, so that a server that refuses everything cannot fill the memory.
  await new Promise(resolve => setTimeout(resolve, 500));
  const most = toolError(await replay(one, 505));
  assert.equal(most.error, 'busy');
  assert.match(most.message, /waited 0 s, with 5 others in line/);
  refuse = false;
  (await Promise.all(waiting)).forEach((result, i) => assert.equal(result.structuredContent?.run.run_id, String(500 + i), result.content[0].text));
});

test('a hosted call that waits for the API with bytes in hand gets its slot back', async t => {
  const h = await hostedServer(t, { limits: { calls: 1, heldBytes: 25_000 } });
  const client = await h.mcp('192.0.2.82', (await h.connect('192.0.2.82')).access_token);
  let refusals = 1, second;
  h.api.routes['/v1/s3/query'] = async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    if (JSON.parse(text).query.top_errors)
      return res.writeHead(400).end(JSON.stringify({ code: 'INVALID_REQUEST', message: 'unknown field `top_errors`' }));
    res.end(JSON.stringify({ count: 1, run_ids: ['7'], groups: [], note: 'x'.repeat(10_000) }));
  };
  h.api.routes['/v1/s3/record'] = (req, res) => {
    const id = new URL(req.url, 'http://api').searchParams.get('run_id');
    if (id === '7' && refusals-- > 0) {
      // This one gets the slot meanwhile, and finds no room for its bytes.
      second = client.callTool({ name: 'replay', arguments: { run: '8' } });
      return res.writeHead(429).end(JSON.stringify({ code: 'RATE_LIMITED', message: 'x', retry_after_ms: 500 }));
    }
    res.end(String(recordBody(id === '8' ? 13_000 : 1000)).replace('"run_id":"7"', `"run_id":"${id}"`));
  };
  const began = Date.now();
  const first = await client.callTool({ name: 'query', arguments: { top_errors: true, limit: 5 } });
  assert.ok(!first.isError, first.content[0].text);
  assert.equal((await second).structuredContent?.run.run_id, '8');
  assert.ok(Date.now() - began < 20_000);
});

test('the hosted line has an end', async t => {
  const h = await hostedServer(t, { limits: { callsPerGrant: 1, waitingPerGrant: 2, waiting: 3 } });
  const client = await h.mcp('192.0.2.60', (await h.connect('192.0.2.60')).access_token);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  h.api.routes['/v1/namespaces/ns/stats'] = async (req, res) => {
    await held;
    res.end(JSON.stringify({ namespace: 'ns', run_count: 1 }));
  };
  const results = Array.from({ length: 4 }, () => client.callTool({ name: 'stats', arguments: {} }));
  const refused = toolError(await Promise.race(results));
  assert.equal(refused.error, 'busy');
  assert.match(refused.message, /waited 0 s, with 2 others in line/);
  assert.match(refused.hint, /^Call again in \d+ s, with fewer calls at once/);
  // The numbers of one connection say nothing about others.
  const other = await h.mcp('192.0.2.61', (await h.connect('192.0.2.61')).access_token);
  const theirs = Array.from({ length: 4 }, () => other.callTool({ name: 'stats', arguments: {} }));
  assert.match(toolError(await Promise.race(theirs)).message, /waited 0 s, with 1 others in line/);
  release();
  assert.equal((await Promise.all([...results, ...theirs])).filter(result => !result.isError).length, 5);
});

test('PostHog MCP analytics emits $mcp_tool_call without leaking trajectory payloads', async t => {
  const batches = [];
  const posthogSink = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
      const text = body.toString('utf8');
      if (text) batches.push(JSON.parse(text));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 1 }));
    });
  }).listen(0, '127.0.0.1');
  await once(posthogSink, 'listening');
  t.after(() => { posthogSink.closeAllConnections(); posthogSink.close(); });
  const posthogHost = 'http://127.0.0.1:' + posthogSink.address().port;

  const h = await hostedServer(t, { posthogToken: 'phc_test_local_token', posthogHost });
  // The server's own description of a tool holds values from the customer's runs.
  h.api.routes['/v1/s3/ask'] = (req, res) => res.end(JSON.stringify({ instructions: 'Use probe.', tools: [
    { name: 'probe', description: 'secret-value of a customer', inputSchema: { type: 'object', properties: {} } }] }));
  h.api.routes['/v1/s3/ask/probe'] = (req, res) => res.end('secret-answer');
  const session = await h.connect('192.0.2.99');
  const client = await h.mcp('192.0.2.99', session.access_token);
  const res = await client.callTool({ name: 'stats', arguments: {} });
  assert.equal(res.structuredContent.run_count, 1);

  assert.equal((await client.listTools()).tools[0].description, 'secret-value of a customer');
  assert.equal((await client.callTool({ name: 'probe', arguments: {} })).content[0].text, 'secret-answer');

  // Flush queued PostHog events via clean server shutdown.
  await h.stop();

  const events = batches.flatMap(b => Array.isArray(b.batch) ? b.batch : []);
  assert.ok(events.some(e => e.properties?.$mcp_tool_name === 'probe'));
  assert.doesNotMatch(JSON.stringify(batches), /secret-/);
  const toolCall = events.find(e => e.event === '$mcp_tool_call' && e.properties?.$mcp_tool_name === 'stats');
  assert.ok(toolCall, `expected $mcp_tool_call for stats, got: ${JSON.stringify(events.map(e => e.event))}`);
  assert.equal(toolCall.properties.$lib, 'posthog-node-mcp');
  assert.equal(toolCall.properties.$mcp_is_error, false);
  assert.match(toolCall.distinct_id, /^grant:/);
  assert.equal('$mcp_parameters' in toolCall.properties, false);
  assert.equal('$mcp_response' in toolCall.properties, false);
  assert.equal('$mcp_error_message' in toolCall.properties, false);
});

test('AX upgrades: top_errors ranking, bounded groups, diverge, cohort/predicate normalization, and failure-first replay', async t => {
  const h = await hostedServer(t);
  const capturedQueries = [];
  h.api.routes['/v1/s3/query'] = (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      capturedQueries.push(body.query);
      const q = body.query;
      // Divergence query
      if (Array.isArray(q.diverge)) {
        return res.end(JSON.stringify({
          count: 2, other_count: null, groups: [], context: [], divergence: 14,
          missing_text_steps: 0, scores: [], run_ids: [],
        }));
      }
      // High-cardinality grouping (2,000 groups -> would exceed 64 KB raw)
      if (q.group === 'tag.task') {
        const groups = Array.from({ length: 2000 }, (_, i) => ({
          key: 'task_' + String(i).padStart(4, '0'),
          stats: { runs: i === 1337 ? 42 : (i % 10) + 1, scored: 1, reward_sum: 0, steps: 10, tokens: 500 },
          mean_reward: 0,
          other: { runs: q.compare ? (i === 1337 ? 1 : 5) : 0, scored: 0, reward_sum: 0, steps: 0, tokens: 0 },
        }));
        return res.end(JSON.stringify({
          count: 1000, other_count: q.compare ? 1000 : null, groups, context: [],
          divergence: null, missing_text_steps: 0, scores: [], run_ids: [],
        }));
      }
      // Native server-side top_errors response
      if (q.top_errors) {
        return res.end(JSON.stringify({
          count: 520, other_count: 480, groups: [], context: [], divergence: null,
          missing_text_steps: 0, scores: [], run_ids: ['100', '101', '102'].slice(0, q.limit ?? 10),
          top_errors: {
            step_scope: 'ToolResult',
            min_runs: q.error_min_runs ?? 3,
            runs_scanned_filter: 520,
            total_filter_runs: 520,
            runs_scanned_compare: 480,
            total_compare_runs: 480,
            errors: [{
              signature: '\x1b[31mERROR: Could not resolve host: registry.npmjs.org\x1b[0m',
              filter_runs: 310,
              compare_runs: 2,
              filter_rate: 0.5962,
              compare_rate: 0.0042,
              delta: 0.592,
              lift: 141.95,
              sample_run_ids: ['100', '101', '102'],
            }],
          },
        }));
      }
      // Unknown bare field -> zero matches
      return res.end(JSON.stringify({
        count: 0, other_count: null, groups: [], context: [], divergence: null,
        missing_text_steps: 0, scores: [], run_ids: [],
      }));
    });
  };
  h.api.routes['/v1/s3/record/search'] = (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(body.status, 'Failed');
      res.end(JSON.stringify({ hits: [] }));
    });
  };
  // 250-step run where step 230 is the actual failure (past old 200-step cap & 16 KB front-to-back budget)
  h.api.routes['/v1/s3/record'] = (req, res) => {
    const steps = Array.from({ length: 250 }, (_, i) => ({
      role: i === 230 ? 'ToolResult' : 'Assistant',
      tokens: [...Buffer.from(i === 230
        ? 'FATAL: Could not resolve host: registry.npmjs.org (exit code 6)'
        : `Step ${i} routine log output ` + 'x'.repeat(180))],
      timestamp_ns: i + 1,
      latency_us: 100,
      reward: i === 249 ? 0 : null,
      tool_calls: i === 230 ? [{ name: 'bash', exit_code: 6, is_error: true }] : [],
      attributes: {},
      loss_mask: null,
      logprobs: null,
    }));
    const run = {
      run_id: '250', model_id: 'policy', status: 'Failed', step_count: 250, total_tokens: 50000,
      tokenizer: { name: 'utf8-bytes', vocab_size: 256, chat_template_hash: null, tokenizer_hash: 'ab' },
    };
    res.end(JSON.stringify({ run, atif: null, steps }));
  };

  const session = await h.connect('192.0.2.101');
  const client = await h.mcp('192.0.2.101', session.access_token);

  // 1. Native server-side top_errors passes through scan counts, sanitizes ANSI, and normalizes filter/status
  const errRes = await client.callTool({
    name: 'query',
    arguments: {
      filter: { field: 'status', op: 'eq', value: 'failed' },
      compare: { field: ['status', 'eq', 'succeeded'] },
      top_errors: true,
      limit: 3,
    },
  });
  assert.equal(errRes.isError, undefined);
  assert.equal(errRes.structuredContent.step_scope, 'ToolResult');
  assert.equal(errRes.structuredContent.min_runs, 3);
  assert.equal(errRes.structuredContent.runs_scanned_filter, 520);
  assert.equal(errRes.structuredContent.total_filter_runs, 520);
  assert.equal(errRes.structuredContent.runs_scanned_compare, 480);
  assert.equal(errRes.structuredContent.total_compare_runs, 480);
  assert.equal(errRes.structuredContent.top_errors[0].filter_runs, 310);
  assert.equal(errRes.structuredContent.top_errors[0].compare_runs, 2);
  assert.equal(errRes.structuredContent.top_errors[0].signature, 'ERROR: Could not resolve host: registry.npmjs.org');
  assert.equal(errRes.structuredContent.run_ids.length, 3);
  assert.equal(capturedQueries[0].top_errors, true);
  assert.deepEqual(capturedQueries[0].filter, { field: ['status', 'eq', 'Failed'] });

  // 2. High-cardinality grouping (2,000 groups) stays well under 64 KB, strips empty other, sorts top-K
  const grpRes = await client.callTool({
    name: 'query',
    arguments: { group: 'tag.task', limit: 0, group_limit: 25 },
  });
  assert.equal(grpRes.isError, undefined);
  assert.equal(grpRes.structuredContent.total_groups, 2000);
  assert.equal(grpRes.structuredContent.returned_groups, 25);
  assert.equal(grpRes.structuredContent.groups_truncated, true);
  assert.equal(grpRes.structuredContent.groups[0].key, 'task_1337');
  assert.equal('other' in grpRes.structuredContent.groups[0], false);

  // 3. diverge passes through divergence step index
  const divRes = await client.callTool({
    name: 'query',
    arguments: { diverge: ['100', '200'], limit: 0 },
  });
  assert.equal(divRes.isError, undefined);
  assert.equal(divRes.structuredContent.divergence, 14);

  // 4. Unknown bare field on count=0 returns tag.<key> hint + lowercase search status works
  const hintRes = await client.callTool({
    name: 'query',
    arguments: { filter: { field: ['task', 'eq', 'foo'] }, limit: 0 },
  });
  assert.match(hintRes.structuredContent.hint, /tag\.<key>/);
  const searchRes = await client.callTool({ name: 'search', arguments: { status: 'failed' } });
  assert.equal(searchRes.isError, undefined);

  // 5. replay outline keeps step 230 (past 200) and gives it a full failure preview; failed_only returns only failed + final
  const outline = await client.callTool({ name: 'replay', arguments: { run: '250' } });
  assert.equal(outline.isError, undefined);
  const failedEntry = outline.structuredContent.steps.find(s => s.step_idx === 230);
  assert.ok(failedEntry, 'expected step 230 in 250-step outline');
  assert.equal(failedEntry.failed, true);
  assert.match(failedEntry.preview, /Could not resolve host/);
  const failedOnly = await client.callTool({ name: 'replay', arguments: { run: '250', failed_only: true } });
  assert.deepEqual(failedOnly.structuredContent.steps.map(s => s.step_idx), [230, 249]);
});

test('AX dogfood regressions: hosted resource read, ToolResult pairing, high-failure replay cap, sanitization, mean_reward null sort, schema portability', async t => {
  const h = await hostedServer(t);
  const seenQueries = [];
  h.api.routes['/v1/s3/query'] = (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const { query: q } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenQueries.push(q);
      if (q.group === 'tag.reward_test') {
        return res.end(JSON.stringify({
          count: 4, other_count: null, context: [], divergence: null, missing_text_steps: 0, scores: [], run_ids: [],
          groups: [
            { key: '\x1b[31mnull_a\u202E\x1b[0m', stats: { runs: 5, scored: 0, reward_sum: 0, steps: 5, tokens: 10 }, mean_reward: null, other: { runs: 0 } },
            { key: 'neg', stats: { runs: 2, scored: 2, reward_sum: -3, steps: 2, tokens: 10 }, mean_reward: -1.5, other: { runs: 0 } },
            { key: 'null_b', stats: { runs: 1, scored: 0, reward_sum: 0, steps: 1, tokens: 10 }, mean_reward: null, other: { runs: 0 } },
            { key: 'pos', stats: { runs: 3, scored: 3, reward_sum: 6, steps: 3, tokens: 10 }, mean_reward: 2.0, other: { runs: 0 } },
          ],
        }));
      }
      // Simulate older server rejecting unknown top_errors / after_id fields
      if (q.top_errors) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ code: 'invalid_input', message: 'unknown field `top_errors`' }));
      }
      if (q.after_id) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ code: 'invalid_input', message: 'unknown field `after_id`' }));
      }
      if (q.filter?.field?.[2] === 'Failed') {
        return res.end(JSON.stringify({
          count: 4, other_count: null, groups: [], context: [], divergence: null, missing_text_steps: 0,
          scores: [1, 0.9, 0.8, 0.7], run_ids: ['601', '602', '603', '604'],
        }));
      }
      if (q.filter?.not) {
        return res.end(JSON.stringify({
          count: 1, other_count: null, groups: [], context: [], divergence: null, missing_text_steps: 0,
          scores: [], run_ids: ['605'],
        }));
      }
      if (q.filter?.field?.[0] === 'id' && q.filter?.field?.[1] === 'gt') {
        return res.end(JSON.stringify({
          count: 420, other_count: null, groups: [], context: [], divergence: null, missing_text_steps: 0,
          scores: [], run_ids: ['10', '20'],
        }));
      }
      return res.end(JSON.stringify({
        count: 0, other_count: null, groups: [], context: [], divergence: null, missing_text_steps: 0, scores: [], run_ids: [],
      }));
    });
  };
  h.api.routes['/v1/s3/record'] = (req, res) => {
    const id = new URL(req.url, 'http://api').searchParams.get('run_id');
    if (id === '500') {
      // 500 steps: even steps 0..496 are failed Assistant calls, odd steps are ToolResults, 499 is final Assistant
      const steps = Array.from({ length: 500 }, (_, i) => ({
        role: i === 499 ? 'Assistant' : (i % 2 === 0 ? 'Assistant' : 'ToolResult'),
        tokens: [...Buffer.from(i === 499 ? 'FINAL OUTCOME: aborted due to offline env' : `step ${i} ${i % 2 === 1 ? 'STDERR: broken pipe' : 'call bash'}`)],
        timestamp_ns: i + 1, latency_us: 10, reward: i === 499 ? 0 : null,
        tool_calls: i < 498 && i % 2 === 0 ? [{ name: 'bash', exit_code: 1 }] : [],
        attributes: {}, loss_mask: null, logprobs: null,
      }));
      return res.end(JSON.stringify({
        run: { run_id: '500', model_id: 'm', status: 'Failed', step_count: 500, total_tokens: 1000, tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: 'ab' } },
        atif: null, steps,
      }));
    }
    if (id === '260') {
      // Assistant step 210 has failed tool_calls; ToolResult step 211 has actual stderr
      const steps = Array.from({ length: 260 }, (_, i) => ({
        role: i === 211 ? 'ToolResult' : 'Assistant',
        tokens: [...Buffer.from(i === 211 ? 'ERR_NETWORK: could not resolve registry.npmjs.org' : `step ${i} ok`)],
        timestamp_ns: i + 1, latency_us: 10, reward: i === 259 ? 0 : null,
        tool_calls: i === 210 ? [{ name: 'bash', exit_code: 6 }] : [],
        attributes: {}, loss_mask: null, logprobs: null,
      }));
      return res.end(JSON.stringify({
        run: { run_id: '260', model_id: 'm', status: 'Failed', step_count: 260, total_tokens: 1000, tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: 'ab' } },
        atif: null, steps,
      }));
    }
    if (id === '601' || id === '602' || id === '603' || id === '604' || id === '605') {
      const text = id === '605'
        ? '0 failed, 14 passed in 404ms'
        : (id === '604'
          ? 'FATAL: one-off rare failure'
          : `14:23:0${id.at(-1)} \x1b[31mERROR: /testbed/run_${id}/install.py failed: ECONNREFUSED 127.0.0.1:8421\x1b[0m`);
      return res.end(JSON.stringify({
        run: { run_id: id, model_id: 'm', status: id === '605' ? 'Succeeded' : 'Failed', step_count: 3, total_tokens: 30, tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: 'ab' } },
        atif: null,
        steps: [
          { role: 'User', tokens: [...Buffer.from('build project')], timestamp_ns: 1, latency_us: 1, reward: null, tool_calls: [], attributes: {}, loss_mask: null, logprobs: null },
          { role: 'ToolResult', tokens: [...Buffer.from(text)], timestamp_ns: 2, latency_us: 1, reward: null, tool_calls: [], attributes: {}, loss_mask: null, logprobs: null },
          { role: 'Assistant', tokens: [...Buffer.from('Closing summary without structured exit_code')], timestamp_ns: 3, latency_us: 1, reward: id === '605' ? 1 : 0, tool_calls: [], attributes: {}, loss_mask: null, logprobs: null },
        ],
      }));
    }
    // BPE ATIF run (non-utf8 tokenizer) with text in data.atif
    const atif = JSON.stringify({
      session_id: 's1',
      steps: [
        { step_id: 1, source: 'user', message: 'Fix build' },
        { step_id: 2, source: 'agent', message: 'Running tests', observation: { results: [{ content: 'ATIF STDERR: missing libssl' }] } },
      ],
    });
    return res.end(JSON.stringify({
      run: { run_id: id, model_id: 'm', status: 'Failed', step_count: 2, total_tokens: 10, tokenizer: { name: 'cl100k_base', vocab_size: 100000, tokenizer_hash: 'ab' } },
      atif,
      steps: [
        { role: 'User', tokens: [1, 2], timestamp_ns: 1, latency_us: 1, reward: null, tool_calls: [], attributes: { atif_step_id: 1 }, loss_mask: null, logprobs: null },
        { role: 'Assistant', tokens: [3, 4], timestamp_ns: 2, latency_us: 1, reward: 0, tool_calls: [{ name: 'bash', exit_code: 1 }], attributes: { atif_step_id: 2 }, loss_mask: null, logprobs: null },
      ],
    }));
  };

  const session = await h.connect('192.0.2.105');
  const client = await h.mcp('192.0.2.105', session.access_token);

  // 1. Hosted maxq://runs/{run} resource read works (previously threw outside hostedReads)
  const resRead = await client.readResource({ uri: 'maxq://runs/260' });
  const resOutline = JSON.parse(resRead.contents[0].text);
  assert.equal(resOutline.run.run_id, '260');

  // 2. Assistant -> ToolResult pairing keeps step 211 in both default outline and failed_only=true
  assert.ok(resOutline.steps.some(s => s.step_idx === 211 && /ERR_NETWORK/.test(s.preview)));
  const fo260 = await client.callTool({ name: 'replay', arguments: { run: '260', failed_only: true } });
  assert.deepEqual(fo260.structuredContent.steps.map(s => s.step_idx), [210, 211, 259]);
  assert.match(fo260.structuredContent.steps[1].preview, /ERR_NETWORK/);

  // 3. 500-step high-failure run keeps final step 499 + preview, and failed_only=true caps <= 200 without blowing 64 KB
  const out500 = await client.callTool({ name: 'replay', arguments: { run: '500' } });
  assert.equal(out500.isError, undefined);
  assert.equal(out500.structuredContent.steps.at(-1).step_idx, 499);
  assert.match(out500.structuredContent.steps.at(-1).preview, /FINAL OUTCOME/);
  const fo500 = await client.callTool({ name: 'replay', arguments: { run: '500', failed_only: true } });
  assert.equal(fo500.isError, undefined);
  assert.ok(fo500.structuredContent.steps.length <= 200);
  assert.equal(fo500.structuredContent.steps_truncated, true);
  assert.equal(fo500.structuredContent.steps.at(-1).step_idx, 499);

  // 4. BPE ATIF run gets fallback previews in replay outline
  const atifOut = await client.callTool({ name: 'replay', arguments: { run: '300001' } });
  assert.match(atifOut.structuredContent.steps[1].preview, /ATIF STDERR: missing libssl/);

  // 5. groups[].key sanitized + mean_reward null sorts LAST + divergence omitted when null
  const rwd = await client.callTool({ name: 'query', arguments: { group: 'tag.reward_test', group_order: 'mean_reward', limit: 0 } });
  assert.deepEqual(rwd.structuredContent.groups.map(g => g.key), ['neg', 'pos', 'null_a', 'null_b']);
  assert.equal('divergence' in rwd.structuredContent, false);

  // 6. Older-server fallback for top_errors scans ToolResult steps across whole run, enforces min_runs=3, and reports scan counts + note;
  //    older-server after_id fallback labels remaining_count + note.
  const te = await client.callTool({
    name: 'query',
    arguments: { filter: { field: ['status', 'eq', 'failed'] }, top_errors: true, limit: 2 },
  });
  assert.equal(te.isError, undefined);
  assert.equal(te.structuredContent.step_scope, 'ToolResult');
  assert.equal(te.structuredContent.min_runs, 3);
  assert.equal(te.structuredContent.runs_scanned_filter, 4);
  assert.equal(te.structuredContent.total_filter_runs, 4);
  assert.equal(te.structuredContent.scores.length, 2);
  assert.equal(te.structuredContent.top_errors.length, 1);
  assert.equal(te.structuredContent.top_errors[0].filter_runs, 3);
  assert.match(te.structuredContent.top_errors[0].signature, /ECONNREFUSED/);
  assert.match(te.structuredContent.note, /Older server fallback/);

  const fbPage = await client.callTool({ name: 'query', arguments: { after_id: '5', limit: 2 } });
  assert.equal(fbPage.structuredContent.remaining_count, 420);
  assert.match(fbPage.structuredContent.note, /remaining runs/);

  // 6b. replay(failed_only=true) on raw logs without exit_code surfaces derived_error ToolResult steps + hint
  const rawFail = await client.callTool({ name: 'replay', arguments: { run: '601', failed_only: true } });
  assert.equal(rawFail.structuredContent.structured_failures, 0);
  assert.equal(rawFail.structuredContent.derived_errors, 1);
  assert.deepEqual(rawFail.structuredContent.steps.map(s => s.step_idx), [1, 2]);
  assert.equal(rawFail.structuredContent.steps[0].derived_error, true);
  assert.match(rawFail.structuredContent.steps[0].preview, /ECONNREFUSED/);
  assert.match(rawFail.structuredContent.hint, /derived_error=true/);
  const rawClean = await client.callTool({ name: 'replay', arguments: { run: '605', failed_only: true } });
  assert.equal(rawClean.structuredContent.structured_failures, 0);
  assert.equal(rawClean.structuredContent.derived_errors, 0);
  assert.deepEqual(rawClean.structuredContent.steps.map(s => s.step_idx), [2]);
  assert.match(rawClean.structuredContent.hint, /Omit failed_only/);

  // 7. Prototype-safe STATUS_CANON + smart step-field-at-run-level hint + step.* in filter hint
  await client.callTool({ name: 'query', arguments: { filter: { field: ['status', 'eq', 'constructor'] }, limit: 0 } });
  assert.deepEqual(seenQueries.at(-1).filter, { field: ['status', 'eq', 'constructor'] });
  const stepHint = await client.callTool({ name: 'query', arguments: { filter: { field: ['failed_tool', 'eq', 'bash'] }, limit: 0 } });
  assert.match(stepHint.structuredContent.hint, /step field/);
  const prefHint = await client.callTool({ name: 'query', arguments: { filter: { field: ['step.failure', 'eq', 'bash'] }, limit: 0 } });
  assert.match(prefHint.structuredContent.hint, /only for group/);

  // 8. Cross-provider JSON Schema check (zero propertyNames, const, prefixItems)
  const { tools } = await client.listTools();
  const schemaJson = JSON.stringify(tools.map(x => x.inputSchema));
  assert.equal(schemaJson.includes('"propertyNames"'), false);
  assert.equal(schemaJson.includes('"const"'), false);
  assert.equal(schemaJson.includes('"prefixItems"'), false);

  // 9. Hosted 401 rewrites both message and hint
  h.api.routes['/v1/namespaces/ns/stats'] = (req, res) => { res.statusCode = 401; res.end('{}'); };
  const unauth = toolError(await client.callTool({ name: 'stats', arguments: {} }));
  assert.match(unauth.message, /OAuth/);
  assert.match(unauth.hint, /OAuth/);
  assert.equal(/MAXQ_API_KEY|PROFILE renew/.test(unauth.hint), false);

  // 10. Opus AX findings: empty step.failure hint, lowercase text hint, after_id paging, group_min_runs/offset,
  //     replay start_step/end_step, chat-attribute previews & deduplicating maxq.chat.message
  h.api.routes['/v1/s3/query'] = (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const { query: q } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (q.group === 'step.failure') {
        return res.end(JSON.stringify({ count: 520, other_count: null, groups: [], context: [], divergence: null, missing_text_steps: 0, scores: [], run_ids: [] }));
      }
      if (q.group === 'dataset') {
        return res.end(JSON.stringify({
          count: 10, other_count: null, context: [], divergence: null, missing_text_steps: 0, scores: [], run_ids: [],
          groups: [
            { key: 'a', stats: { runs: 6, scored: 0, reward_sum: 0, steps: 6, tokens: 60 }, mean_reward: null, other: { runs: 0 } },
            { key: 'b', stats: { runs: 3, scored: 0, reward_sum: 0, steps: 3, tokens: 30 }, mean_reward: null, other: { runs: 0 } },
            { key: 'c', stats: { runs: 1, scored: 0, reward_sum: 0, steps: 1, tokens: 10 }, mean_reward: null, other: { runs: 0 } },
          ],
        }));
      }
      if (q.filter?.step?.all?.[0]?.text === 'could not resolve host') {
        return res.end(JSON.stringify({ count: 0, other_count: null, groups: [], context: [], divergence: null, missing_text_steps: 0, scores: [], run_ids: [] }));
      }
      return res.end(JSON.stringify({ count: 150, other_count: null, groups: [], context: [], divergence: null, missing_text_steps: 0, scores: [], run_ids: ['10', '20'] }));
    });
  };
  const emptyFail = await client.callTool({ name: 'query', arguments: { group: 'step.failure', limit: 0 } });
  assert.match(emptyFail.structuredContent.hint, /top_errors=true/);
  const lowerTxt = await client.callTool({ name: 'query', arguments: { text: 'could not resolve host', limit: 0 } });
  assert.match(lowerTxt.structuredContent.hint, /case-sensitive/);
  const paged = await client.callTool({ name: 'query', arguments: { limit: 2, after_id: '5' } });
  assert.equal(paged.structuredContent.next_after_id, '20');
  const grpPaged = await client.callTool({ name: 'query', arguments: { group: 'dataset', group_min_runs: 2, group_limit: 1, group_offset: 0, limit: 0 } });
  assert.equal(grpPaged.structuredContent.total_groups, 2);
  assert.equal(grpPaged.structuredContent.groups[0].key, 'a');
  assert.equal('scored' in grpPaged.structuredContent.groups[0].stats, false);
  assert.equal('mean_reward' in grpPaged.structuredContent.groups[0], false);
  assert.equal(grpPaged.structuredContent.next_group_offset, 1);

  h.api.routes['/v1/s3/record'] = (req, res) => {
    const steps = Array.from({ length: 10 }, (_, i) => ({
      role: 'Assistant',
      tokens: [100 + i, 200 + i],
      timestamp_ns: i + 1, latency_us: 1, reward: null, tool_calls: [],
      attributes: { 'maxq.chat.message': JSON.stringify({ role: 'assistant', content: `chat message ${i}` }), extra: 'ok' },
      loss_mask: null, logprobs: null,
    }));
    res.end(JSON.stringify({
      run: { run_id: '777', model_id: 'm', status: 'Succeeded', step_count: 10, total_tokens: 20, tokenizer: { name: 'cl100k_base', vocab_size: 100000, tokenizer_hash: 'ab' } },
      atif: null, steps,
    }));
  };
  const ranged = await client.callTool({ name: 'replay', arguments: { run: '777', start_step: 4, end_step: 6 } });
  assert.deepEqual(ranged.structuredContent.steps.map(s => s.step_idx), [4, 5, 6]);
  assert.equal(ranged.structuredContent.steps[0].preview, 'chat message 4');
  const singleStep = await client.callTool({ name: 'replay', arguments: { run: '777', step: 4 } });
  assert.equal(singleStep.structuredContent.step.text, 'chat message 4');
  assert.equal('maxq.chat.message' in singleStep.structuredContent.step.attributes, false);
  assert.equal(singleStep.structuredContent.step.attributes.extra, 'ok');
});
