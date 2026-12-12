#!/usr/bin/env node
import { z } from 'zod';
import { operations } from '../shared/operations.mjs';
import { run } from '../shared/profile.mjs';

await run('maxq-agent', '<profile> <schema|operation> [JSON object]', (config, command, args, help) => {
  const tools = operations(config);
  if (command === 'schema') return Object.fromEntries(Object.entries(tools).map(([name, t]) =>
    [name, { description: t.description, write: t.write, input: z.toJSONSchema(t.schema, { io: 'input' }) }]));
  if (!Object.hasOwn(tools, command)) throw new Error('Available operations: ' + Object.keys(tools).join(', '));
  if (args.length > 1) throw new Error(help.invoke);
  let input;
  try { input = JSON.parse(args[0] ?? '{}'); } catch { throw new Error('Pass one valid JSON object.'); }
  const tool = tools[command];
  return tool.call(tool.schema.parse(input));
});
