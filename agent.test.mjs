import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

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
  return { status: out.status, stdout: out.stdout, get json() { return JSON.parse(out.stdout || out.stderr); } };
}

async function mcp(env) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, 'mcp/mcp.mjs'), 'env'], env: { PATH: process.env.PATH, ...env },
  }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    // The MCP SDK rejects schema violations itself, in plain text, before the tool runs.
    const data = text.startsWith('{') ? JSON.parse(text) : { rejected: text };
    return { error: Boolean(result.isError), data };
  };
  return { client, call };
}

for (const [mode, names] of Object.entries(expected)) {
  test(mode + ' exposes matching operations in both clients', async () => {
    const env = { MAXQ_URL: 'http://127.0.0.1:1', MAXQ_MODE: mode, MAXQ_API_KEY: randomUUID() };
    if (mode !== 'audit') env.MAXQ_NAMESPACE = 'sample';
    const schema = cli(env, 'env', 'schema');
    assert.equal(schema.status, 0);
    assert.deepEqual(Object.keys(schema.json), names);
    const { client, call } = await mcp(env);
    try {
      assert.match(client.getInstructions(), mode === 'audit' ? /tenant usage/ : /namespace sample/);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(t => t.name), names);
      for (const tool of tools) {
        assert.ok(tool.title);
        assert.equal(tool.annotations.readOnlyHint, tool.name !== 'fork');
      }
      const guide = await client.readResource({ uri: 'maxq://guide' });
      assert.equal(guide.contents[0].text, skill);
      const failure = await call(names[0]);
      assert.equal(failure.error, true);
      assert.equal(failure.data.error, 'unreachable');
      assert.ok(!JSON.stringify(failure.data).includes(env.MAXQ_API_KEY));
    } finally {
      await client.close();
    }
  });
}

test('the CLI explains itself without a profile', () => {
  for (const flag of ['help', '--help', '-h']) assert.ok(cli({}, flag).json.invoke);
  for (const flag of ['version', '--version', '-v']) assert.match(cli({}, flag).json.version, /^\d+\.\d+\.\d+$/);
  assert.equal(cli({}, 'skill').stdout, skill);
  assert.equal(cli({}, '--unknown').json.error, 'usage');
  const missing = cli({ MAXQ_URL: 'http://127.0.0.1:1' }, 'env', 'stats').json;
  assert.equal(missing.error, 'missing_environment');
  assert.match(missing.message, /MAXQ_API_KEY, MAXQ_NAMESPACE/);
});

// The contract below runs every operation against a real maxq-server, so a route the server stops serving fails here.
const bin = process.env.MAXQ_SERVER_BIN;
const skip = bin ? false : 'set MAXQ_SERVER_BIN to a maxq-server binary to run the server contract';
if (!bin && process.env.MAXQ_REQUIRE_SERVER === '1')
  test('server contract requires MAXQ_SERVER_BIN', () => assert.fail('MAXQ_SERVER_BIN is not set'));

const freePort = () => new Promise(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startServer(t) {
  const store = mkdtempSync(join(tmpdir(), 'maxq-agent-test-'));
  const port = await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MAXQ_')));
  const proc = spawn(bin, ['--bind', '127.0.0.1:' + port, '--bootstrap-tenant', 'agent-tests', '--log-level', 'warn',
    '--s3-local-dir', store], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { proc.kill(); rmSync(store, { recursive: true, force: true }); });
  let log = '';
  for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { log += chunk; });
  const url = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 300; i++) {
    const key = log.match(/^MAXQ_BOOTSTRAP_API_KEY=(.+)$/m)?.[1];
    if (key && await fetch(url + '/healthz').then(r => r.ok, () => false)) return { url, key };
    if (proc.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('maxq-server did not start:\n' + log.replace(/^MAXQ_BOOTSTRAP_API_KEY=.*$/m, ''));
}

const bytes = text => [...Buffer.from(text)];
const tokenizer = { name: 'utf8-bytes', vocab_size: 256, chat_template_hash: null,
  tokenizer_hash: bytes(Buffer.from('d3554f298d9858434682714b17b5a147139f0eedb54b83b2be8e714dbfe87a3a', 'hex')) };
const step = (role, text, extra = {}) => ({ role, tokens: bytes(text), timestamp_ns: 0, latency_us: 0, reward: null,
  tool_calls: [], attributes: {}, loss_mask: null, logprobs: null, kv_cache_hash: null, encoding: {}, ...extra });

async function record({ url, key }, ns, run_id, steps, { status, total_reward, atif, ...identity } = {}) {
  const response = await fetch(url + '/v1/s3/record?prefix=' + ns, {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ run_id, tokenizer, revision: 0, steps, status, total_reward, atif, create: {
      model_id: 'policy-a', dataset: 'agent', tags: {}, legal_hold: false, parent_run_id: null, fork_step_idx: null,
      fork_token_offset: null, ...identity } }),
  });
  assert.equal(response.status, 200, await response.text());
}

test('every operation works against maxq-server', { skip }, async t => {
  const server = await startServer(t);
  const ns = 'contract';
  const [failed, passed, session] = ['01a27700-0000-7000-8000-0000000000a1', '01a27700-0000-7000-8000-0000000000a2',
    '01a27700-0000-7000-8000-0000000000a3'];
  await record(server, ns, failed, [
    step('System', 'be brief'), step('User', 'fix the build'),
    step('Assistant', 'run build', { tool_calls: [{ name: 'build', token_start: 0, token_len: 9, call_id: 'c1', exit_code: 1 }] }),
    step('ToolResult', 'No such file: main.c', { reward: 0 }),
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
    return { cli: viaCli.json, mcp: viaMcp.data };
  };

  const stats = await ok('stats');
  assert.equal(stats.mcp.run_count, 3);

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
  assert.equal((await ok('search', { since_ns: '18446744073709551615' })).mcp.hits.length, 0);
  assert.match((await call('search', { since_ns: '18446744073709551616' })).data.rejected, /since_ns/);

  const groups = await ok('query', { limit: 0, group: 'status' });
  assert.equal(groups.mcp.count, 3);
  assert.deepEqual(groups.mcp.groups.map(g => [g.key, g.stats.runs]).sort(),
    [['Failed', 1], ['Running', 1], ['Succeeded', 1]]);
  const text = await ok('query', { filter: { step: { all: [{ text: 'needle' }] } }, context: 200 });
  assert.deepEqual(text.mcp.run_ids, [session]);
  assert.ok(text.mcp.context[0].excerpts.some(e => e.text.includes('needle')));
  const sequence = await ok('query', { filter: { within: [
    { all: [{ field: ['role', 'eq', 'User'] }] }, { all: [{ field: ['role', 'eq', 'ToolResult'] }] }, 4] } });
  assert.deepEqual(sequence.mcp.run_ids, [failed]);
  const combined = await ok('query', { filter: { all: [
    { field: ['model', 'eq', 'policy-a'] }, { not: { field: ['status', 'eq', 'Failed'] } }] }, order: '-steps' });
  assert.deepEqual(combined.mcp.run_ids, [session]);
  const rejected = await call('query', { filter: { text: 'needle' } });
  assert.equal(rejected.data.error, 'invalid_input');
  assert.match(rejected.data.detail, /text belongs inside step/);

  const outline = await ok('replay', { run: failed });
  assert.deepEqual(outline.mcp.steps.map(s => s.role), ['System', 'User', 'Assistant', 'ToolResult']);
  assert.deepEqual(outline.mcp.steps[2].tools, ['build']);
  const one = await ok('replay', { run: failed, step: 3 });
  assert.equal(one.mcp.step.text, 'No such file: main.c');
  assert.equal(one.mcp.step.token_offset, 30);
  assert.equal(one.mcp.step.tokens, undefined);
  assert.deepEqual((await ok('replay', { run: failed, step: 3, tokens: true })).mcp.step.tokens,
    bytes('No such file: main.c'));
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

  const created = await fetch(server.url + '/v1/control/namespaces', {
    method: 'POST', headers: { authorization: 'Bearer ' + server.key, 'content-type': 'application/json' },
    body: JSON.stringify({ namespace: 'empty', tenant_id: 'agent-tests' }),
  });
  assert.equal(created.status, 201, await created.text());
  const empty = cli({ ...env, MAXQ_NAMESPACE: 'empty' }, 'env', 'stats');
  assert.equal(empty.status, 0);
  assert.equal(empty.json.run_count, 0);
  assert.deepEqual(cli({ ...env, MAXQ_NAMESPACE: 'empty' }, 'env', 'search').json, { hits: [], next_offset: null });
  const ghost = cli({ ...env, MAXQ_NAMESPACE: 'ghost' }, 'env', 'stats').json;
  assert.equal(ghost.error, 'not_found');
  assert.match(ghost.message, /Namespace ghost is not registered/);

  const audit = { MAXQ_URL: server.url, MAXQ_API_KEY: server.key, MAXQ_MODE: 'audit' };
  assert.equal(cli(audit, 'env', 'usage').json.run_count, 4);
  const records = cli(audit, 'env', 'audit', '{"limit":2}').json.records;
  assert.equal(records.length, 2);
  assert.match(records[0].event_hash, /^[0-9a-f]{64}$/);
  assert.equal(typeof records[0].timestamp_ns, 'string');
  const denied = cli({ ...env, MAXQ_API_KEY: 'not-a-key' }, 'env', 'stats').json;
  assert.equal(denied.status, 401);
});
