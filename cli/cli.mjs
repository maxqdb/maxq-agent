#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { operations } from '../shared/operations.mjs';
import { run } from '../shared/profile.mjs';

if (process.argv.length === 3 && process.argv[2] === 'skill') {
  process.stdout.write(readFileSync(new URL('../skills/maxq/SKILL.md', import.meta.url)));
} else await run('maxq-agent', '<profile> <schema|operation> [JSON object]', (config, command, args, help) => {
  const tools = operations(config);
  if (command === 'schema') return Object.fromEntries(Object.entries(tools).map(([name, t]) =>
    [name, { title: t.title, description: t.description, write: t.write, input: z.toJSONSchema(t.schema, { io: 'input' }) }]));
  if (!Object.hasOwn(tools, command)) throw Object.assign(
    new Error('Available operations: schema, ' + Object.keys(tools).join(', ')), { code: 'unknown_operation' });
  if (args.length > 1) throw new Error(help.invoke);
  let input;
  try { input = JSON.parse(args[0] ?? '{}'); }
  catch { throw Object.assign(new Error(`Pass one valid JSON object, for example '{"limit":5}'.`), { code: 'usage' }); }
  const tool = tools[command];
  let parsed;
  try { parsed = tool.schema.parse(input); }
  catch (error) { throw Object.assign(error, { validFields: Object.keys(tool.schema.shape) }); }
  return tool.call(parsed);
}, undefined, { skill: 'maxq-agent skill prints the agent guide as Markdown.' });
