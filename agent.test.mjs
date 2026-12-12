import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

for (const [mode, expected] of Object.entries({
  read: ['stats', 'search', 'replay', 'model_input'],
  write: ['stats', 'search', 'replay', 'model_input', 'fork'],
  audit: ['usage', 'audit'],
})) {
  test(mode + ' exposes matching operations in both clients', async () => {
    const env = { MAXQ_URL: 'http://127.0.0.1:1', MAXQ_MODE: mode, MAXQ_API_KEY: randomUUID() };
    if (mode !== 'audit') env.MAXQ_NAMESPACE = 'sample';
    const cli = spawnSync(process.execPath, [join(import.meta.dirname, 'cli/cli.mjs'), 'env', 'schema'], {
      env,
      encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(Object.keys(JSON.parse(cli.stdout)), expected);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dirname, 'mcp/mcp.mjs'), 'env'],
        env,
      }),
    );
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        expected,
      );
      for (const tool of tools) assert.equal(tool.annotations.readOnlyHint, tool.name !== 'fork');
      const guide = await client.readResource({ uri: 'maxq://guide' });
      assert.equal(
        guide.contents[0].text,
        readFileSync(new URL('./skills/maxq/SKILL.md', import.meta.url), 'utf8'),
      );
      const failure = await client.callTool({ name: expected[0], arguments: {} });
      assert.equal(failure.isError, true);
      assert.equal(JSON.parse(failure.content[0].text).error, 'unreachable');
      assert.ok(!failure.content[0].text.includes(env.MAXQ_API_KEY));
    } finally {
      await client.close();
    }
  });
}
