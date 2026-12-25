// Run against the dashboard release and a disposable local MaxQ server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client, StreamableHTTPClientTransport, auth } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { createHosted } from '../hosted/server.mjs';
import { record, step } from './records.mjs';

const dir = resolve(process.env.MAXQ_DASHBOARD_DIR || '../maxq/site/dashboard');
const { address, browser, service, signer } = await import(join(dir, 'fixture.mjs'));
const manual = { redirect: 'manual' };
const location = response => response.headers.get('location');

test('hosted MCP through dashboard consent, refresh and revocation', async t => {
  const srv = await service();
  t.after(srv.close);
  const port = await address();
  const origin = 'http://127.0.0.1:' + port;
  const resource = new URL('/mcp', origin);
  const socket = '/tmp/maxq-' + randomUUID() + '.sock';
  let now = Math.floor(Date.now() / 1000);
  const options = { origin, dashboard: srv.env.BASE_URL, api: srv.env.MAXQ_URL,
    database: join(srv.root, 'oauth.sqlite'), encryptionKey: randomBytes(32), clock: () => now };
  async function start() {
    const hosted = createHosted(options);
    const bridge = hosted.bridge.listen(socket);
    const server = hosted.app.listen(port, '127.0.0.1');
    await Promise.all([once(server, 'listening'), once(bridge, 'listening')]);
    return async () => {
      await Promise.all([server, bridge].map(s => new Promise(resolve => s.close(resolve))));
      await hosted.close();
    };
  }
  let stop = await start();
  t.after(() => stop());
  const release = join(srv.root, 'release');
  execFileSync(process.execPath, ['build.mjs', release], { cwd: dir });
  Object.assign(process.env, srv.env, { MAXQ_MCP_SOCKET: socket });
  const { handle } = await import(join(release, 'dashboard/server.mjs'));
  const dashboard = createServer((req,res) => handle(req,res).catch(e => {
    res.writeHead(e.status || 500).end();
  })).listen(0, '127.0.0.1');
  await once(dashboard, 'listening');
  t.after(() => dashboard.close());
  const b = browser(() => 'http://127.0.0.1:' + dashboard.address().port, srv.env.BASE_URL);
  const guide = await (await b.request('/agent.md')).text();
  assert.match(guide, /https:\/\/mcp\.maxquery\.dev\/mcp/);
  assert.doesNotMatch(guide, /\{\{hosted\}\}/);
  assert.match(guide, /30 days of inactivity or 90 days total/);
  const google = signer();
  let nonce, ageSession = false, email = 'member@example.invalid';
  const http = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token')
      return Response.json({ id_token: google.token('test', { nonce, email, email_verified: true }) });
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [google.jwk] });
    if (ageSession && url === srv.env.MAXQ_URL + '/v1/control/dashboard/session') {
      const result = await http(url, init);
      return Response.json({ ...await result.json(), created: Date.now() - 300001 });
    }
    return http(url, init);
  });

  assert.equal((await fetch(origin + '/consent', { method: 'POST' })).status, 404);
  const challenge = await fetch(resource, { method: 'POST' });
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  assert.equal((await fetch(resource, { headers: { origin: 'https://other.example.invalid' } })).status, 403);
  const callback = 'http://127.0.0.1:5050/callback';
  let info, verifier, tokens, authorization, disc;
  const provider = {
    redirectUrl: callback,
    clientMetadata: { client_name: 'Example', redirect_uris: [callback], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
    clientInformation: () => info, saveClientInformation: data => { info = data; },
    codeVerifier: () => verifier, saveCodeVerifier: data => { verifier = data; },
    discoveryState: () => disc, saveDiscoveryState: data => { disc = data; },
    tokens: () => tokens, saveTokens: data => { tokens = data; },
    redirectToAuthorization: url => { authorization = url; }, state: () => 'client-state',
  };
  const params = { serverUrl: resource, resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', origin) };
  async function begin() {
    tokens = undefined;
    assert.equal(await auth(provider, params), 'REDIRECT');
    const to = new URL(location(await fetch(authorization, manual)));
    assert.equal(to.origin, srv.env.BASE_URL);
    assert.equal(to.pathname, '/mcp/consent');
    return to.pathname + to.search;
  }
  async function login(path) {
    const page = new URL(location(await b.request(path)));
    assert.equal(page.origin, 'https://accounts.google.com');
    nonce = page.searchParams.get('nonce');
    return location(await b.request('/auth/google/callback?code=test&state=' + page.searchParams.get('state')));
  }
  const register = metadata => fetch(origin + '/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(metadata),
  });
  for (const redirect of ['https://other.example.invalid/callback', 'http://localhost.example.invalid/cb'])
    assert.equal((await register({ redirect_uris: [redirect] })).status, 400);
  // Non-array DCR metadata must fail with 400 invalid_client_metadata, never 500 TypeError.
  for (const bad of [{ redirect_uris: 'x' }, { redirect_uris: ['http://127.0.0.1/cb'], grant_types: 'authorization_code' },
    { redirect_uris: ['http://127.0.0.1/cb'], response_types: 'code' }])
    assert.equal((await register(bad)).status, 400);
  // Real-world MCP clients: loopback without trailing slash, approved HTTPS callbacks, and default/empty auth method or scope.
  assert.equal((await register({ redirect_uris: ['http://localhost:5050'] })).status, 201);
  const ephemeralReg = await (await register({ redirect_uris: ['http://127.0.0.1/cb'] })).json();
  const ephemeralAuth = await fetch(origin + '/authorize?' + new URLSearchParams({
    client_id: ephemeralReg.client_id, redirect_uri: 'http://127.0.0.1:54321/cb', response_type: 'code',
    code_challenge_method: 'plain', code_challenge: 'a'.repeat(43),
  }), manual);
  assert.equal(ephemeralAuth.status, 302);
  const ephemeralErr = new URL(location(ephemeralAuth));
  assert.equal(ephemeralErr.searchParams.get('error'), 'invalid_request');
  assert.equal(ephemeralErr.searchParams.get('iss'), origin);
  const agyReg = await register({
    client_name: 'Antigravity',
    redirect_uris: ['https://antigravity.google/oauth-callback'],
    token_endpoint_auth_method: 'client_secret_post',
    scope: '',
  });
  assert.equal(agyReg.status, 201);
  assert.equal((await agyReg.json()).token_endpoint_auth_method, 'none');
  const pending = await begin();
  for (const [name, value, error] of [
    ['resource', origin + '/other', 'invalid_target'], ['scope', 'write', 'invalid_scope'],
    ['code_challenge_method', 'plain', 'invalid_request'],
  ]) {
    const url = new URL(authorization);
    url.searchParams.set(name, value);
    assert.equal(new URL(location(await fetch(url, manual))).searchParams.get('error'), error);
  }
  const tokenPost = (path, fields) => fetch(origin + path, { method: 'POST',
    body: new URLSearchParams({ client_id: info.client_id, ...fields }) });
  email = 'other@example.invalid';
  assert.equal(await login(pending), '/login?e=noaccess');
  email = 'member@example.invalid';
  const narrow = path => path + '&scope=namespace';
  const authorizationPath = narrow(await begin());
  assert.equal(await login(authorizationPath), authorizationPath);
  ageSession = true;
  assert.equal(await login(pending), pending);
  ageSession = false;
  assert.match(await (await b.request(narrow(pending))).text(), /Create a namespace/);
  const account = await connect(null);
  const projectClient = new Client({ name: 'projects', version: '1' }, { versionNegotiation: { mode: 'auto' } });
  t.after(() => projectClient.close());
  await projectClient.connect(new StreamableHTTPClientTransport(resource, {
    requestInit: { headers: { authorization: 'Bearer ' + account.access_token } },
  }));
  const projectSkills = new SkillsClient(projectClient);
  assert.equal(projectSkills.supported, true, 'hosted MCP must expose MCP Skills extension');
  const { skills: hostedSkills } = await projectSkills.list();
  assert.equal(hostedSkills[0].frontmatter.name, 'maxq');
  assert.equal((await projectSkills.read(hostedSkills[0])).verified, true);
  const project = async (name, args = {}) => {
    const response = await projectClient.callTool({ name, arguments: args });
    assert.ok(!response.isError, response.content[0].text);
    return response.structuredContent;
  };
  const exposed = (await projectClient.listTools()).tools;
  assert.deepEqual(exposed.map(t => t.name), ['stats', 'search', 'query', 'replay', 'model_input', 'usage']);
  assert.ok(exposed.every(t => t.annotations.readOnlyHint && t.inputSchema.properties.namespace));
  assert.equal((await project('stats')).namespace_count, 0);
  assert.equal((await b.request('/namespaces', { namespace: 'first' })).status, 303);
  assert.equal((await project('stats')).namespace, 'first');
  assert.equal((await b.request('/namespaces', { namespace: 'second' })).status, 303);
  assert.deepEqual((await project('stats')).namespaces, ['first', 'second']);
  const ambiguous = await projectClient.callTool({ name: 'search', arguments: {} });
  assert.ok(ambiguous.isError);
  const ambiguousData = JSON.parse(ambiguous.content[0].text);
  assert.equal(ambiguousData.error, 'namespace_required');
  assert.deepEqual(ambiguousData.namespaces, ['first', 'second']);
  const typo = await projectClient.callTool({ name: 'search', arguments: { namespace: 'firs' } });
  assert.ok(typo.isError);
  const typoData = JSON.parse(typo.content[0].text);
  assert.equal(typoData.error, 'namespace_not_found');
  assert.deepEqual(typoData.available_namespaces, ['first', 'second']);
  const run = '01a27700-0000-7000-8000-0000000000a1';
  for (const namespace of ['first', 'second']) {
    const issued = await b.request('/keys', { name: 'fixture', days: '1', target: 'ns:' + namespace, access: 'write' });
    assert.equal(issued.status, 303);
    const key = (await (await b.request('/keys')).text()).match(/id="secret">([^<]+)/)[1];
    await record({ key, url: srv.env.MAXQ_URL }, namespace, run,
      [step('User', namespace), step('Assistant', 'ok')], { status: 'Succeeded', total_reward: 1 });
  }
  const totals = await project('usage');
  assert.deepEqual(Object.keys(totals).sort(), ['counters', 'namespace', 'period', 'tokens_remaining', 'tokens_remaining_line']);
  assert.equal(totals.period, 'cumulative');
  assert.equal(totals.namespace, null);
  assert.equal(totals.counters.runs_created, 2);
  const firstUsage = await project('usage', { namespace: 'first' });
  assert.equal(firstUsage.namespace, 'first');
  assert.equal(firstUsage.counters.runs_created, 1);
  const projects = ['first', 'second', 'first'];
  assert.deepEqual(await Promise.all(projects.map(async namespace =>
    (await project('replay', { namespace, run, step: 0 })).step.text)), projects);
  const hostedTemplates = (await projectClient.listResourceTemplates()).resourceTemplates;
  assert.ok(hostedTemplates.some(rt => rt.uriTemplate === 'maxq://runs/{namespace}/{run}'));
  const hostedRunRes = await projectClient.readResource({ uri: `maxq://runs/first/${run}` });
  assert.equal(JSON.parse(hostedRunRes.contents[0].text).steps[0].preview, 'first');
  async function approve(path, decision = 'allow', namespace = null) {
    if (namespace) path = narrow(path);
    const page = await b.request(path);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /127.0.0.1:5050/);
    assert.match(html, /30 days of inactivity or 90 days total/);
    const consent = html.match(/name="consent" value="([^"]+)"/)[1];
    if (!namespace) {
      assert.match(html, /All projects and usage \(read-only\)/);
      assert.doesNotMatch(html, /namespace-picker|name="namespace"/);
    }
    const result = await b.request(path, { decision, consent, ...(namespace ? { namespace } : {}) });
    assert.equal(result.status, 303);
    const to = new URL(location(result));
    assert.equal(to.searchParams.get('state'), 'client-state');
    assert.equal(to.searchParams.get('iss'), origin);
    assert.equal(to.origin + to.pathname, callback);
    return to.searchParams;
  }
  assert.equal((await b.request(pending, { decision: 'allow', namespace: 'first' })).status, 403);
  assert.equal((await approve(pending, 'deny')).get('error'), 'access_denied');
  assert.equal((await b.request(pending)).status, 410);
  async function connect(namespace) {
    const path = await begin();
    const code = (await approve(path, 'allow', namespace)).get('code');
    assert.ok(code);
    const exchange = { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: callback,
      resource: resource.href };
    for (const change of [{ code_verifier: 'a'.repeat(43) }, { resource: origin + '/other' }, { redirect_uri: callback + '2' }])
      assert.equal((await tokenPost('/token', { ...exchange, ...change })).status, 400);
    assert.equal(await auth(provider, { ...params, authorizationCode: code }), 'AUTHORIZED');
    assert.equal(tokens.scope, 'trajectories:read');
    assert.ok(tokens.refresh_token && tokens.expires_in <= 900);
    for (const secret of [code, tokens.refresh_token, tokens.access_token])
      assert.ok(!readFileSync(options.database).includes(secret));
    return { ...tokens, label: 'mcp-' + path.split('request=')[1].slice(0, 8) };
  }
  const needsLogin = await begin();
  ageSession = true;
  const loginPage = await b.request(needsLogin);
  ageSession = false;
  assert.equal(new URL(location(loginPage)).origin, 'https://accounts.google.com');
  const first = await connect('first');
  await stop();
  stop = await start();
  const second = await connect('second');
  assert.equal((await project('stats', { namespace: 'second' })).run_count, 1);
  async function clientFor(token, namespace) {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { authorization: 'Bearer ' + token.access_token } },
    }));
    t.after(() => client.close());
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), ['stats', 'search', 'query', 'replay', 'model_input']);
    assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
    assert.ok(tools.every(tool => !tool.inputSchema.properties.namespace));
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, result.content[0].text);
      return result.structuredContent;
    };
    const stepHelp = name => tools.find(t => t.name === name).inputSchema.properties.step.description;
    assert.match(stepHelp('replay'), /Zero-based/);
    assert.match(stepHelp('model_input'), /One-based ATIF/);
    assert.equal((await call('stats')).run_count, 1);
    assert.equal((await call('query', { group: 'status', limit: 0 })).count, 1);
    assert.deepEqual((await call('search', { status: 'Failed', limit: 5 })).hits, []);
    const invalid = await client.callTool({ name: 'replay', arguments: { run, step: 99 } });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /zero-based step from 0 to 1/);
    assert.equal((await call('search')).hits[0].run_id, run);
    assert.equal((await call('replay', { run, step: 0 })).step.text, namespace);
  }
  await Promise.all([clientFor(first, 'first'), clientFor(second, 'second')]);
  const status = async t => (await fetch(resource, { headers: { authorization: 'Bearer ' + t.access_token } })).status;
  now += 901;
  assert.equal(await status(first), 401);
  tokens = first;
  assert.equal(await auth(provider, params), 'AUTHORIZED');
  assert.notEqual(tokens.refresh_token, first.refresh_token);
  await clientFor(tokens, 'first');
  const replay = await tokenPost('/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token });
  assert.equal(replay.status, 400);
  assert.equal(await status(tokens), 401);
  tokens = second;
  assert.equal(await auth(provider, params), 'AUTHORIZED');
  assert.equal((await tokenPost('/revoke', { token: tokens.refresh_token })).status, 200);
  assert.equal(await status(tokens), 401);
  const latest = await connect('first');
  const keys = await (await b.request('/keys')).text();
  const id = keys.split('</tr>').find(row => row.includes(latest.label)).match(/value="(key_[a-f0-9]+)"/)[1];
  assert.equal((await b.request('/keys/revoke', { id })).status, 303);
  assert.equal(await status(latest), 401);
  const removed = await connect('first');
  const { spawn } = await import('node:child_process');
  const admin = (cmd, ...args) => once(spawn(process.execPath, ['admin.mjs', cmd, email, ...args], {
    cwd: join(release, 'dashboard'), env: { ...process.env, MAXQ_PLATFORM_SECRET: srv.api.MAXQ_PLATFORM_SECRET },
    stdio: 'inherit',
  }), 'exit');
  assert.equal((await admin('remove'))[0], 0);
  assert.equal(await status(removed), 401);
  assert.equal((await admin('invite', 'demo'))[0], 0);
  const expiredPath = await begin();
  assert.equal(await login(expiredPath), expiredPath);
  // Simulate only the issuer clock. The backing API still issues real, expiring keys.
  const startTime = now = Math.floor(Date.now() / 1000);
  const day = 86400;
  const idle = await connect('first');
  let active = await connect('second');
  const refresh = credential => tokenPost('/token', {
    grant_type: 'refresh_token', refresh_token: credential.refresh_token, resource: resource.href,
  });
  now += 600;
  await clientFor(active, 'second');
  now = startTime + 30 * day;
  assert.equal((await refresh(idle)).status, 400);
  // The read and each refresh move the idle deadline, never the absolute deadline.
  for (const elapsed of [30 * day + 300, 59 * day, 88 * day, 90 * day - 45]) {
    now = startTime + elapsed;
    const response = await refresh(active);
    assert.equal(response.status, 200);
    active = await response.json();
    assert.equal(active.expires_in, Math.min(900, 90 * day - elapsed));
    await clientFor(active, 'second');
  }
  now = startTime + 90 * day;
  assert.equal(await status(active), 401);
  assert.equal((await refresh(active)).status, 400);
});
