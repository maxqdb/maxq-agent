#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { run } from '../shared/profile.mjs';
import { serve } from './server.mjs';

await run('maxq-mcp', '<profile>', (config, command, args, help, reload) => {
  if (command !== undefined) throw new Error(help.invoke);
  return serve(config, reload);
}, fileURLToPath(import.meta.url));
