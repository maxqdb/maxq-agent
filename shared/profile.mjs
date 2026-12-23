import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { listTools, preparing, toolNames } from './ask.mjs';
import { failure, operations, settings, targetSettings } from './operations.mjs';

let executable = 'maxq-agent';
export const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const usage = (message, code = 'usage') => Object.assign(new Error(message), { code });
const environment = 'Use profile env with MAXQ_URL, MAXQ_API_KEY, MAXQ_MODE (read, write or audit) and MAXQ_NAMESPACE.';
const directory = join(homedir(), '.config', 'maxq');
function validName(profile) {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile) && !['env', 'connect', 'help', 'skill', 'version'].includes(profile);
}

export function profiles() {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter(f => f.isFile() && f.name.endsWith('.json'))
      .map(f => f.name.slice(0, -5)).filter(validName).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function profileMode(profile) {
  return profile === 'env' ? process.env.MAXQ_MODE || 'read' : loadProfile(filename(profile)).mode;
}

function filename(profile) {
  if (!validName(profile))
    throw usage('Profile names are lowercase letters, digits, dashes and underscores. Run ' + executable + ' help.');
  return join(directory, profile + '.json');
}

function loadProfile(file) {
  if (!existsSync(file)) throw usage('Unknown profile. Run ' + executable + ' connect first, or use the profile env.', 'unknown_profile');
  if (process.platform !== 'win32' && (statSync(file).mode & 0o077))
    throw new Error('Restrict the profile to its owner with chmod 600 before connecting.');
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error('Cannot read the profile. Restore it or connect a new profile.'); }
  return settings.parse(data);
}

function registerCodex(profile, entry) {
  const name = 'maxq-' + profile;
  const args = [entry, profile];
  const env = { ...process.env };
  delete env.MAXQ_API_KEY;
  const list = spawnSync('codex', ['mcp', 'list', '--json'], { env, encoding: 'utf8' });
  if (list.status !== 0) throw new Error('Check that the Codex CLI is installed and on PATH.');
  let existing;
  try { existing = JSON.parse(list.stdout).find(s => s.name === name); }
  catch { throw new Error('Cannot read the Codex MCP server list. Check the client configuration.'); }
  if (existing) {
    const { command, args: current } = existing.transport ?? {};
    if (existing.enabled && command === process.execPath && JSON.stringify(current) === JSON.stringify(args)) return;
    throw new Error('This MCP name is already in use. Choose a different profile.');
  }
  const result = spawnSync('codex', ['mcp', 'add', name, '--', process.execPath, ...args], {
    env, stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (result.status !== 0) throw new Error('Codex registration failed. Check the client configuration.');
}

async function credential(target) {
  const { default: password } = await import('@inquirer/password');
  const key = process.stdin.isTTY ? await password({ message: 'MaxQ API key' }) : process.env.MAXQ_API_KEY;
  if (!key) throw new Error('Use an interactive terminal or inject MAXQ_API_KEY.');
  return settings.parse({ ...target, key });
}

async function renew(profile) {
  const file = filename(profile);
  const config = await credential(loadProfile(file));
  const tools = operations(config);
  await (tools.stats || tools.usage).call({});
  const temp = file + '.' + crypto.randomUUID();
  writeFileSync(temp, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
  try { renameSync(temp, file); }
  catch (error) { unlinkSync(temp); throw error; }
  return { profile, renewed: true };
}

async function connect(args, entry, help) {
  const register = entry && args.at(-1) === 'codex' && args.length === (args[2] === 'audit' ? 4 : 5);
  if (register) args.pop();
  const [profile, url, mode, namespace] = args;
  if (args.length !== (mode === 'audit' ? 3 : 4)) throw new Error(help.connect);
  const file = filename(profile);
  const target = targetSettings.parse({ url, mode, namespace });
  const reuse = existsSync(file);
  let config;
  if (reuse) {
    config = loadProfile(file);
    if (config.url !== target.url || config.mode !== mode || config.namespace !== namespace)
      throw new Error('Profile already targets a different origin or scope. Choose another profile name.');
  } else {
    config = await credential(target);
  }
  const tools = operations(config);
  try {
    await (tools.stats || tools.usage).call({});
  } catch (error) {
    if (reuse && error.code === 401) error.message = 'Key expired or revoked. Run ' + executable + ' ' + profile + ' renew or connect a new profile.';
    throw error;
  }
  if (!reuse) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
  }
  try {
    if (register) registerCodex(profile, entry);
  } catch (error) {
    if (!reuse) unlinkSync(file);
    throw error;
  }
  const list = mode === 'audit' ? null : await listTools(config, true).catch(() => preparing());
  return { profile, tools: toolNames(tools, list), codex: Boolean(register), reused: reuse };
}

// The target of a saved profile, or of the variables of the profile env.
export function open(profile) {
  const env = process.env;
  if (profile === 'env') {
    const needed = ['MAXQ_URL', 'MAXQ_API_KEY', ...(env.MAXQ_MODE === 'audit' ? [] : ['MAXQ_NAMESPACE'])];
    const missing = needed.filter(key => !env[key]);
    if (missing.length) throw usage('Set ' + missing.join(', ') + '. ' + environment, 'missing_environment');
  }
  const config = profile === 'env' ? settings.parse({
    url: env.MAXQ_URL, key: env.MAXQ_API_KEY, namespace: env.MAXQ_NAMESPACE, mode: env.MAXQ_MODE || 'read',
  }) : loadProfile(filename(profile));
  const reload = profile === 'env' ? undefined : () => loadProfile(filename(profile));
  return { config, reload };
}

export async function run(name, invoke, callback, entry, extra = {}, discover) {
  executable = name;
  const help = {
    connect: name + ' connect <profile> <origin> <read|write|audit> [corpus]' + (entry ? ' [codex]' : ''),
    renew: name + ' <profile> renew',
    invoke: name + ' ' + invoke,
    environment,
    ...extra, version,
  };
  async function main([profile, command, ...args]) {
    if (!profile || ['help', '--help', '-h'].includes(profile)) return help;
    if (['version', '--version', '-v'].includes(profile)) return { version };
    if (discover) {
      const local = discover(profile, command, args);
      if (local !== null) return local;
    }
    if (profile.startsWith('-')) throw usage('Unknown option. Run ' + name + ' help.');
    if (profile === 'connect') return connect([command, ...args], entry, help);
    if (command === 'renew') {
      if (args.length || profile === 'env') throw new Error(help.renew);
      return renew(profile);
    }
    const { config, reload } = open(profile);
    return callback(config, command, args, help, reload);
  }
  try {
    const result = await main(process.argv.slice(2));
    if (result !== undefined) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(JSON.stringify(failure(error, error?.validFields)));
    process.exitCode = 1;
  }
}
