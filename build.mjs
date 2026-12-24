import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = import.meta.dirname;
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
const files = {
  cli: ['cli/ask.mjs', 'cli/cli.mjs', 'cli/completion.mjs', 'cli/maxq.mjs'],
  mcp: ['mcp/mcp.mjs', 'mcp/server.mjs'],
};
// The workspace version is the single release version for both packages.
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const targets = process.argv.slice(2);
for (const name of targets.length ? targets : Object.keys(files)) {
  if (!Object.hasOwn(files, name)) throw new Error('Choose mcp or cli.');
  const dir = mkdtempSync(join(tmpdir(), 'maxq-pack-'));
  try {
    const manifest = JSON.parse(readFileSync(join(root, name, 'package.json'), 'utf8'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, version }));
    copyFileSync(join(root, name, 'README.md'), join(dir, 'README.md'));
    copyFileSync(join(root, 'LICENSE'), join(dir, 'LICENSE'));
    for (const path of ['shared/ask.mjs', 'shared/burst.mjs', 'shared/discovery.mjs', 'shared/profile.mjs', 'shared/operations.mjs', 'skills/maxq/SKILL.md', ...files[name]]) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      const text = readFileSync(join(root, path), 'utf8');
      // Comments, indentation and line breaks inside brackets or after a semicolon stay in the repository. No template literal here has more than one line.
      const short = text => text.replace(/^ *\/\/.*\n|^ +|^\n| \/\/ .*/gm, '').replace(/(?<=[,;{([])\n|,?\n(?=[})\]])/g, '');
      writeFileSync(join(dir, path), path.endsWith('.mjs') ? short(text) : text);
    }
    execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dist], { cwd: dir, stdio: 'inherit' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
