import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = import.meta.dirname;
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
const files = {
  cli: ['cli/cli.mjs'],
  mcp: ['mcp/mcp.mjs', 'mcp/server.mjs', 'skills/maxq/SKILL.md'],
};
const targets = process.argv.slice(2);
for (const name of targets.length ? targets : Object.keys(files)) {
  if (!Object.hasOwn(files, name)) throw new Error('Choose mcp or cli.');
  const dir = mkdtempSync(join(tmpdir(), 'maxq-pack-'));
  try {
    copyFileSync(join(root, name, 'package.json'), join(dir, 'package.json'));
    for (const path of ['shared/profile.mjs', 'shared/operations.mjs', ...files[name]]) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      copyFileSync(join(root, path), join(dir, path));
    }
    execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dist], { cwd: dir, stdio: 'inherit' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
