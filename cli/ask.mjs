// The server's own tools as commands. Their usage, flags and texts come from the list that the server sends.
import { callTool, listTools } from '../shared/ask.mjs';
import { remaining, sanitizeText } from '../shared/operations.mjs';

const usage = message => Object.assign(new Error(message), { code: 'usage' });
const flag = name => '--' + name.replaceAll('_', '-');
const isHelp = word => ['help', '--help', '-h'].includes(word);

function parts({ inputSchema: { properties = {}, required = [] } }) {
  return { properties, required, first: required[0] };
}

function help(tool, invoke) {
  const { properties, required, first } = parts(tool);
  const names = [...new Set([first, ...Object.keys(properties)])].filter(Boolean);
  const signature = names.map(name => {
    const { type } = properties[name];
    const text = name === first ? `<${name}>` : `${flag(name)} <${type === 'array' ? properties[name].items?.type ?? 'value' : type}>`;
    return required.includes(name) ? text : `[${text}]${type === 'array' ? '...' : ''}`;
  });
  return [
    ['Usage:', invoke, tool.name, ...signature].join(' '), '', tool.description, '',
    ...names.map(name => `  ${name === first ? `<${name}>` : flag(name)}  ${properties[name].description ?? ''}`),
  ].join('\n').trimEnd() + '\n';
}

function convert(text, { type } = {}) {
  if (type === 'integer' || type === 'number') return text.trim() && Number.isFinite(Number(text)) ? Number(text) : text;
  if (type === 'boolean') return { true: true, false: false }[text] ?? text;
  if (type === 'object') try { return JSON.parse(text); } catch {}
  return text;
}

// Values follow the schema. What does not fit it is sent as text, because the server says what would have been right.
export function parameters(tool, words) {
  const { properties, first } = parts(tool);
  const given = {};
  for (let i = 0; i < words.length; i++) {
    const [, long, inline] = /^--([a-z][\w-]*)(?:=([^]*))?$/i.exec(words[i]) ?? [];
    const name = long?.replaceAll('-', '_') ?? first;
    if (!long && (!first || first in given))
      throw usage(`Unexpected argument ${JSON.stringify(words[i])}. Quote a value with spaces, and name the others, such as ${
        Object.keys(properties).filter(name => name !== first).map(flag).join(', ') || 'none here'}.`);
    const text = !long ? words[i] : inline ?? (properties[name]?.type === 'boolean' ? 'true' : words[++i]);
    if (text === undefined) throw usage(`${flag(name)} needs a value.`);
    const value = convert(text, properties[name]);
    given[name] = properties[name]?.type === 'array' ? [...given[name] ?? [], value] : value;
  }
  return given;
}

// Recorded text can hold escape sequences, which only a terminal would obey.
const print = (stream, text) => stream.write((stream.isTTY ? sanitizeText(text) : text).replace(/\n?$/, '\n'));

// Runs one command. Returns the names of the tools if it is none of them, or null if this server has no such tools.
export async function ask(config, command, words, invoke) {
  try {
    const list = await listTools(config, true).catch(error => { throw Object.assign(error, { unlisted: true }); });
    if (!list) return null;
    if (isHelp(command) && !words.length) {
      print(process.stdout, [list.instructions, ...list.tools.map(tool => help(tool, invoke))].join('\n\n'));
      return;
    }
    if (isHelp(command)) [command, ...words] = [...words, '--help'];
    const tool = list.tools.find(tool => tool.name === command);
    if (!tool) return list.tools.map(tool => tool.name);
    if (words.includes('--help') || words.includes('-h')) print(process.stdout, help(tool, invoke));
    else print(process.stdout, await callTool(config, tool, parameters(tool, words), { files: true }));
  } catch (error) {
    if (!error.said) throw error;
    print(process.stderr, error.message + '\n' + remaining());
    process.exitCode = 1;
  }
}
