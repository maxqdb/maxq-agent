#!/usr/bin/env node
import { failure } from '../shared/operations.mjs';
import { open, profiles, version } from '../shared/profile.mjs';
import { ask } from './ask.mjs';

const fail = (message, code = 'usage') => { throw Object.assign(new Error(message), { code }); };

// MAXQ_PROFILE, else the variables of the profile env, else the only saved profile.
function choose() {
  const { MAXQ_PROFILE, MAXQ_URL } = process.env;
  if (MAXQ_PROFILE || MAXQ_URL) return MAXQ_PROFILE || 'env';
  const saved = profiles();
  if (saved.length === 1) return saved[0];
  return fail(saved.length ? 'Set MAXQ_PROFILE to one of ' + saved.join(', ') + '.' : 'Save a profile first with maxq-agent connect.');
}

try {
  const [command = 'help', ...words] = process.argv.slice(2);
  if (['version', '--version', '-v'].includes(command)) console.log(version);
  else {
    const { config } = open(choose());
    if (config.mode === 'audit') fail('This profile reads audit records only. Use maxq-agent.');
    const names = await ask(config, command, words, 'maxq');
    if (names) fail(`Unknown command ${command}. Choose one of ${names.join(', ')}.`);
    if (names === null) fail('This MaxQ server does not have these commands. Use maxq-agent.', 'unsupported');
  }
} catch (error) {
  console.error(JSON.stringify(failure(error)));
  process.exitCode = 1;
}
