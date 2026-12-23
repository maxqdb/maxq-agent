#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { reference, schemas } from '../shared/discovery.mjs';
import { ask } from './ask.mjs';
import { scripts, suggestions } from './completion.mjs';
import { oneCall } from '../shared/burst.mjs';
import { UNSEEN, operations, remaining } from '../shared/operations.mjs';
import { profiles, run } from '../shared/profile.mjs';

const guide = () => readFileSync(new URL('../skills/maxq/SKILL.md', import.meta.url), 'utf8');

function discover(profile, command, args) {
  if (profile === 'profiles' && command === undefined) return profiles();
  if (profile === 'skill' && command === undefined) { process.stdout.write(guide()); return; }
  if (profile === 'completion' && args.length === 0 && Object.hasOwn(scripts, command)) {
    console.log(scripts[command]);
    return;
  }
  if (profile === 'completion' && !profiles().includes(profile))
    throw Object.assign(new Error('Choose bash, zsh or fish.'), { code: 'usage' });
  if (profile === '__complete') {
    try {
      const names = suggestions(command, args[0]);
      if (names.length) console.log(names.join('\n'));
    } catch { /* Incomplete or unavailable profiles have no suggestions. */ }
    return;
  }
  return null;
}

// The server may have tools that this package does not know.
async function unknown(config, tools, command, words) {
  let names = Object.keys(tools), reason = '';
  if (config.mode !== 'audit') {
    try {
      const more = await ask(config, command, words, 'maxq-agent <profile>');
      if (more === undefined) return;
      names = [...names, ...more ?? []];
    } catch (error) {
      if (!error.unlisted) throw error;
      reason = ' The server could not be asked for more: ' + error.message;
    }
  }
  throw Object.assign(new Error('Available operations: schema, ' + names.join(', ') + '.' + reason), { code: 'unknown_operation' });
}

await run('maxq-agent', '<profile> <schema|operation> [JSON object]', async (config, command, args, help) => {
  const tools = operations(config);
  if (command === 'skill' && !args.length) {
    process.stdout.write(guide() + '\n' + reference([config.mode]));
    return;
  }
  if (['help', '--help', '-h', 'schema'].includes(command)) {
    const [name] = args;
    if (args.length > 1 || (name && !Object.hasOwn(tools, name))) return unknown(config, tools, 'help', args);
    if (name) return schemas(tools)[name];
    if (command === 'schema') return schemas(tools);
    return { mode: config.mode, operations: Object.fromEntries(Object.entries(tools).map(([key, t]) => [key, t.title])) };
  }
  if (!Object.hasOwn(tools, command)) return unknown(config, tools, command, args);
  if (args.length > 1) throw new Error(help.invoke);
  // stdout stays pure JSON. The line follows it, or the error, on stderr.
  let line = remaining();
  process.on('exit', () => console.error(line));
  let input;
  try { input = JSON.parse(args[0] ?? '{}'); }
  catch { throw Object.assign(new Error(`Pass one valid JSON object, for example '{"limit":5}'.`), { code: 'usage' }); }
  const tool = tools[command];
  let parsed;
  try { parsed = tool.schema.parse(input); }
  catch (error) { throw Object.assign(error, { validFields: Object.keys(tool.schema.shape) }); }
  const result = await oneCall(() => tool.call(parsed));
  line = remaining(result, result[UNSEEN]);
  return result;
}, undefined, {
  skill: 'maxq-agent [profile] skill',
  profiles: 'maxq-agent profiles',
  help: 'maxq-agent <profile> help [operation]',
  schema: 'maxq-agent <profile> schema [operation]',
  completion: 'maxq-agent completion <bash|zsh|fish>',
}, discover);
