import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const freePort = () => new Promise(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

export async function startServer(t) {
  const bin = process.env.MAXQ_SERVER_BIN;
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
