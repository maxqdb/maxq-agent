// Each way a reply can be cut, over a stub API, through the local MCP server and the CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createHostedMcpHandler } from './hosted/mcp.mjs';
import { bytes, step } from './integration/records.mjs';
import { remaining } from './shared/operations.mjs';

const root = import.meta.dirname;
const ids = Array.from({ length: 100 }, () => randomUUID()).sort();
const empty = { other_count: null, groups: [], context: [], scores: [], divergence: null, missing_text_steps: 0 };
const tokenizer = { name: 'utf8-bytes', vocab_size: 256, chat_template_hash: null, tokenizer_hash: 'ab' };
const idTokens = n => n * 39 / 1.7; // A quoted UUID and its comma.
const near = (got, want, slack = 0.05) => assert.ok(Math.abs(got - want) <= want * slack + 2, `${got} is not near ${want}`);

async function setup(t, api, mode = 'read') {
  let requests = 0, lookups = 0;
  const server = createServer(async (req, res) => {
    if (req.url.startsWith('/v1/s3/ask')) return res.writeHead(404).end();
    let text = '';
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url, 'http://api');
    const path = url.pathname.replace('/v1/', '');
    const lookup = path === 's3/import/history'; // Whether there are imported runs. It sizes nothing.
    if (lookup) lookups++;
    else requests++;
    const reply = lookup ? { part: 0 } : api(path, text ? JSON.parse(text) : Object.fromEntries(url.searchParams));
    res.writeHead(reply ? 200 : 500).end(JSON.stringify(reply ?? {}));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const env = { PATH: process.env.PATH, MAXQ_URL: 'http://127.0.0.1:' + server.address().port,
    MAXQ_MODE: mode, MAXQ_API_KEY: 'example', ...(mode === 'read' ? { MAXQ_NAMESPACE: 'sample' } : {}) };
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'mcp/mcp.mjs'), 'env'], env }));
  t.after(() => client.close());
  const parse = line => {
    const [, count, more] = /^tokens remaining: (\d+)(\+?)$/.exec(line) ?? assert.fail(line);
    return { count: Number(count), more: more === '+' };
  };
  // Both clients cut the same rows. The MCP server measures its shorter rows, so only its size is returned.
  return async (name, args = {}, { mcpOnly = false } = {}) => {
    requests = lookups = 0;
    const result = await client.callTool({ name, arguments: args });
    assert.equal(requests, 1, name + ' must size its reply without another request');
    assert.ok(lookups <= 1, name + ' asks at most once whether there are imported runs');
    const data = JSON.parse(result.content[0].text);
    const left = parse(result.content.at(-1).text);
    if (!mcpOnly) {
      const { stdout, stderr } = await new Promise(done => execFile(process.execPath,
        [join(root, 'cli/cli.mjs'), 'env', name, JSON.stringify(args)], { env, maxBuffer: 1e8 },
        (_error, stdout, stderr) => done({ stdout, stderr })));
      const lines = stderr.trimEnd().split('\n');
      const viaCli = parse(lines.pop());
      if (result.isError) assert.deepEqual([stdout, JSON.parse(lines.join('')).error], ['', data.error]);
      else assert.ok(JSON.parse(stdout) && !lines.length);
      assert.deepEqual([viaCli.more, viaCli.count > 0], [left.more, left.count > 0]);
    }
    return { data, ...left };
  };
}

test('sizes follow what the text is made of', () => {
  assert.equal(remaining(), 'tokens remaining: 0');
  assert.equal(remaining({}, { cut: 'word '.repeat(68) }), 'tokens remaining: 100');
  assert.equal(remaining({}, { cut: '12345'.repeat(34) }), 'tokens remaining: 100');
  assert.equal(remaining({ rows: [] }, { rows: { rows: 9 }, more: true }), 'tokens remaining: 0+');
  assert.equal(remaining({ rows: ['a'] }, { rows: { rows: -5 } }), 'tokens remaining: 0');
});

test('a page of hits, run IDs or groups counts the rows after it', async t => {
  const hit = i => ({ run_id: ids[i], model_id: 'm', status: 'Failed', step_count: 1, total_tokens: 1, score: 1 });
  const call = await setup(t, (path, { query: q, ...body }) => {
    if (path === 's3/record/search') return { hits: ids.map((_, i) => hit(i)).slice(body.offset, body.offset + body.limit) };
    if (q.group) return { ...empty, count: 100, run_ids: [], groups: ids.slice(0, 40).map(key => ({ key, stats: { runs: 1 } })) };
    // The count ignores after_id. Some servers also report how many runs follow it.
    const after = ids.filter(id => !q.after_id || id > q.after_id);
    return { ...empty, count: 100, ...(q.order === 'id' ? { remaining_count: after.length } : {}), run_ids: ids.filter(id => !q.after_id || id > q.after_id).slice(0, q.limit),
      ...(q.context ? { context: [{ id: ids[0], excerpts: [{ step: 0, text: 'x', truncated: q.context < 10 }] }] } : {}),
      ...(q.top_errors ? { top_errors: { errors: Array.from({ length: q.error_min_runs }, () => ({ signature: 'e' })) } } : {}) };
  });
  const search = await call('search', { limit: 10, offset: 20 });
  // One more hit is known to exist, and no more is claimed.
  assert.equal(search.more, true);
  near(search.count, Buffer.byteLength(JSON.stringify(search.data.hits)) / 10 / 3.4);
  const last = await call('search', { limit: 10, offset: 90 });
  assert.deepEqual([last.count, last.more], [0, false]);

  near((await call('query', { limit: 10 })).count, idTokens(90));
  const later = await call('query', { limit: 10, after_id: ids[49] });
  assert.deepEqual([later.count, later.more], [0, true]);
  const counted = await call('query', { limit: 10, after_id: ids[49], order: 'id' });
  near(counted.count, idTokens(40));
  assert.equal(counted.more, false);
  const short = await call('query', { limit: 10, after_id: ids[94] });
  assert.deepEqual([short.count, short.more], [0, false]);
  assert.equal((await call('query', { limit: 0 })).count, 0); // No run IDs were asked for.

  const groups = await call('query', { limit: 0, group: 'tag.task', group_limit: 10, group_offset: 20 });
  near(groups.count, 10 * Buffer.byteLength(JSON.stringify(groups.data.groups)) / 10 / 1.7);
  assert.equal((await call('query', { limit: 0, group: 'tag.task', group_offset: 30 })).count, 0);

  // Shortened excerpts and a full list of error lines do not say how much is left.
  assert.equal((await call('query', { limit: 10, context: 5 })).more, true);
  assert.equal((await call('query', { limit: 10, context: 50 })).more, false);
  assert.equal((await call('query', { limit: 1, top_errors: true, error_min_runs: 20 })).more, true);
  assert.equal((await call('query', { limit: 1, top_errors: true, error_min_runs: 19 })).more, false);
});

test('an outline counts unlisted steps, a message its cut text, and a refused reply its full size', async t => {
  const steps = Array.from({ length: 500 }, (_, i) => step(i % 2 ? 'ToolResult' : 'Assistant', 'step ' + i,
    { tool_calls: i % 2 ? [] : [{ name: 'bash', exit_code: 1 }] }));
  steps[1] = step('ToolResult', 'word '.repeat(4000));
  steps[2] = { ...steps[2], tokens: bytes('a'.repeat(40000)) };
  const call = await setup(t, path => path === 's3/record'
    ? { run: { run_id: ids[0], model_id: 'm', status: 'Failed', step_count: 500, total_tokens: 1, tokenizer }, atif: null, steps } : null);
  const run = ids[0];
  const entry = data => Buffer.byteLength(JSON.stringify(data.steps)) / data.steps.length / 3.4;
  const outline = await call('replay', { run });
  assert.equal(outline.data.steps.length, 200);
  near(outline.count, 300 * entry(outline.data));
  // A range asks for those steps alone, so only its own overflow counts.
  const range = await call('replay', { run, start_step: 100, end_step: 349 });
  near(range.count, 50 * entry(range.data));
  assert.equal((await call('replay', { run, start_step: 100, end_step: 120 })).count, 0);
  const failed = await call('replay', { run, failed_only: true });
  near(failed.count, 300 * entry(failed.data));

  const long = await call('replay', { run, step: 1 });
  assert.equal(long.data.step.text_truncated, true);
  assert.equal(long.count, Math.ceil(12000 / 3.4));
  assert.equal((await call('replay', { run, step: 3 })).count, 0);

  // The CLI has no size limit, so only the MCP server refuses this one.
  const refused = await call('replay', { run, step: 2, tokens: true }, { mcpOnly: true });
  assert.equal(refused.data.error, 'too_large');
  near(refused.count, (40000 * 3 + 8000) / 1.7);
  assert.equal((await call('model_input', { run, step: 1 })).count, 0);
  const missing = await call('replay', { run, step: 900 });
  assert.deepEqual([missing.data.error, missing.count, missing.more], ['invalid_step', 0, false]);
});

test('a full audit page may not be the last', async t => {
  const call = await setup(t, () => ({ records: ids.slice(0, 5).map(subject => ({ subject })) }), 'audit');
  assert.deepEqual([(await call('audit', { limit: 5 })).more, (await call('audit', { limit: 6 })).more], [true, false]);
  assert.equal((await call('usage')).count, 0);
});

test('a hosted namespace list counts the names after the page', async t => {
  const api = createServer((req, res) => res.end(JSON.stringify({
    namespaces: Array.from({ length: 250 }, (_, i) => ({ namespace: 'project-' + (1000 + i) })) }))).listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => { api.closeAllConnections(); api.close(); });
  const url = 'http://127.0.0.1:' + api.address().port;
  const handler = await createHostedMcpHandler(() => ({ url, key: 'example', mode: 'account' }));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'),
    { fetch: (to, init) => handler.fetch(new Request(to, init)) }));
  t.after(() => client.close());
  const list = async offset => (await client.callTool({ name: 'stats', arguments: { offset } })).content.at(-1).text;
  const perName = Buffer.byteLength('"project-1000",') / 1.7;
  near(Number((await list(0)).split(': ')[1]), 150 * perName);
  assert.equal(await list(200), 'tokens remaining: 0');
  const refused = await client.callTool({ name: 'search', arguments: {} });
  assert.equal(JSON.parse(refused.content[0].text).error, 'namespace_required');
  assert.equal(refused.content.at(-1).text, 'tokens remaining: 0');
});
