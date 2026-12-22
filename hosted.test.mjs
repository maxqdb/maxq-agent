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
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: 'http://127.0.0.1:' + server.address().port, routes };
}

async function hostedServer(t, { clock, posthogToken, posthogHost } = {}) {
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
    ...(clock ? { clock } : {}),
    ...(posthogToken ? { posthogToken } : {}),
    ...(posthogHost ? { posthogHost } : {}),
  };
  let running;
  async function start() {
    const hosted = createHosted(options);
    const http = hosted.app.listen(port, '127.0.0.1');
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
  async function mcp(ip, accessToken) {
    const client = new Client({ name: 'test', version: '1' });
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
  return JSON.parse(result.content[0].text);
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
  const h = await hostedServer(t);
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
  }

  // Calls in flight share 5 MB of response bytes. While one call holds about 3.9 MB, another
  // call's 3 MB read fails fast instead of waiting.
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
  const session = await h.connect('192.0.2.99');
  const client = await h.mcp('192.0.2.99', session.access_token);
  const res = await client.callTool({ name: 'stats', arguments: {} });
  assert.equal(res.structuredContent.run_count, 1);

  // Flush queued PostHog events via clean server shutdown.
  await h.stop();

  const events = batches.flatMap(b => Array.isArray(b.batch) ? b.batch : []);
  const toolCall = events.find(e => e.event === '$mcp_tool_call' && e.properties?.$mcp_tool_name === 'stats');
  assert.ok(toolCall, `expected $mcp_tool_call for stats, got: ${JSON.stringify(events.map(e => e.event))}`);
  assert.equal(toolCall.properties.$lib, 'posthog-node-mcp');
  assert.equal(toolCall.properties.$mcp_is_error, false);
  assert.match(toolCall.distinct_id, /^grant:/);
  assert.equal('$mcp_parameters' in toolCall.properties, false);
  assert.equal('$mcp_response' in toolCall.properties, false);
  assert.equal('$mcp_error_message' in toolCall.properties, false);
});
