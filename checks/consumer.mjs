// Exercise the documented CLI commands and stdio configuration from installed archives.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const home = resolve(process.argv[2]);
const modules = join(home, 'node_modules');
const load = name => readFileSync(join(modules, '@maxqdb', name, 'README.md'), 'utf8');
const bin = name => join(modules, '.bin', name);
const run = { run_id: '42', status: 'Failed' };
const server = createServer((req, res) => {
  assert.equal(req.headers.authorization, 'Bearer example');
  req.resume();
  const route = req.url.split('?')[0].split('/').pop();
  if (route === 'ask') return res.writeHead(404).end();
  const data = {
    stats: { namespace: 'training', run_count: 1 },
    search: { hits: [run] },
    query: { run_ids: [], count: 1 },
    record: { run, steps: [{ role: 'Assistant', tokens: [65], tool_calls: [] }] },
    history: { part: 0 }, // No imported runs.
  };
  assert.ok(Object.hasOwn(data, route));
  res.end(JSON.stringify(data[route]));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const env = { HOME: home, PATH: process.env.PATH };
const client = new Client({ name: 'readme', version: '1' });
try {
  const dir = join(home, '.config', 'maxq');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'lab.json'), JSON.stringify({
    mode: 'read', key: 'example', namespace: 'training', url: 'http://127.0.0.1:' + server.address().port,
  }), { mode: 0o600 });
  const docs = readFileSync(new URL('../README.md', import.meta.url), 'utf8') + '\n' + load('cli');
  const commands = docs.match(/^maxq-agent lab .*$/gm);
  assert.ok(commands.length >= 12);
  for (const line of commands) {
    const [, args, json] = /^maxq-agent ([a-z_ ]+?)(?: '([^']+)')?$/.exec(line);
    const argv = args.split(' ');
    if (json) argv.push(json.replaceAll('RUN_ID', run.run_id));
    const { stdout } = await promisify(execFile)(bin('maxq-agent'), argv, { env, timeout: 10000 });
    if (argv[1] === 'skill') assert.match(stdout, /## search/);
    else assert.ok(JSON.parse(stdout));
  }
  const config = JSON.parse(load('mcp').split('```json\n')[1].split('```')[0]).mcpServers.maxq;
  await client.connect(new StdioClientTransport({
    command: bin(config.command.split('/').pop()), args: config.args, env,
  }));
  assert.match((await client.readResource({ uri: 'maxq://operations' })).contents[0].text, /## search/);
  const stats = await client.callTool({ name: 'stats', arguments: {} });
  assert.equal(JSON.parse(stats.content[0].text).run_count, 1);
} finally {
  await client.close();
  server.close();
}
