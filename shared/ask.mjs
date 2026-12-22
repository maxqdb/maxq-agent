// Tools that the server describes and answers in finished text. It alone knows their names, parameters and wording,
// except for save_to, which asks the client to write all rows to a file.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fail, readBody, refused, send } from './operations.mjs';

// An error whose text goes to the agent as it is.
const said = (text, fields) => fail(text, { said: true, ...fields });

// An answer is never empty, so an empty one broke off.
async function whole(response, slot) {
  const text = await readBody(response, slot);
  if (!text) throw fail('The connection to MaxQ broke before the whole answer arrived.', { code: 'broken_off', retryable: true });
  return text;
}

async function problem(response, slot) {
  const text = await readBody(response, slot);
  try {
    const { code, message, retry_after_ms } = JSON.parse(text);
    if (message && ['INVALID_INPUT', 'LIMIT_REACHED'].includes(code)) return said(message);
    if (message && code === 'INDEXING') return said(message, { retryAfter: retry_after_ms || 1000 });
  } catch {}
  return refused(response.status, text);
}

const query = (config, files) => ({ prefix: config.namespace, ...(files ? { files: true } : {}) });

// { instructions, tools }, or null when this server does not have them.
export async function listTools(config, files) {
  // Hosted MCP reads the list outside a tool call, so its size is bounded here.
  const slot = { limit: 2 ** 16, take: () => true };
  const response = await send({ ...config, reads: undefined }, 's3/ask', { query: query(config, files), seconds: 30 });
  if (response.status === 404) return null;
  if (!response.ok) throw await problem(response, slot);
  const text = await whole(response, slot);
  try {
    const list = JSON.parse(text);
    return list.tools.length ? list : null;
  } catch { return null; }
}

// The text for the agent. With `files` it may name a file, only below the folder `inside` if that is set.
export async function callTool(config, tool, args, { files, inside, signal } = {}) {
  const path = 's3/ask/' + encodeURIComponent(tool.name);
  const options = { query: query(config, files), body: args, signal, seconds: 150 };
  if (files && tool.inputSchema.properties?.save_to) {
    const { save_to: file, ...body } = args;
    options.body = body;
    if (file) return save(config, path, options, target(file, inside));
  }
  const response = await send(config, path, options);
  if (!response.ok) throw await problem(response, config.reads?.());
  return whole(response, config.reads?.());
}

const written = new Set();

function target(path, inside) {
  if (typeof path !== 'string') throw said('save_to must be a string.');
  const file = resolve(path);
  if (!Object.hasOwn(formats, extname(file)))
    throw said('save_to must end in .json, .jsonl or .csv, or in .txt for a single column.');
  if (inside) {
    let folder = dirname(file);
    while (!existsSync(folder)) folder = dirname(folder);
    const way = relative(realpathSync(inside), realpathSync(folder));
    if (/^\.\.(?:[\\/]|$)/.test(way) || isAbsolute(way)) throw said(`save_to must be a path inside ${inside}.`);
    // An agent may write its own files again, but not replace others.
    if (existsSync(file) && !written.has(file)) throw said(`${file} exists already. Choose another name for save_to.`);
  }
  return file;
}

const plain = value => value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
const quoted = text => /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
const csv = row => row.map(value => quoted(plain(value))).join(',') + '\n';
const object = (row, names) => '{' + row.map((value, i) => names[i] + ':' + JSON.stringify(value)).join(',') + '}';
const formats = {
  '.json': {
    head: () => '[',
    row: (row, names, i) => (i ? ',\n' : '\n') + (row.length === 1 ? JSON.stringify(row[0]) : object(row, names)),
    tail: '\n]\n',
  },
  '.jsonl': { row: (row, names) => object(row, names) + '\n' },
  '.csv': { head: csv, row: csv },
  '.txt': { row: row => plain(row[0]) + '\n' },
};

// Numbers keep the digits they were sent with.
const exact = (_, value, context) => typeof value === 'number' ? JSON.rawJSON(context.source) : value;

// Keys of an object. Two columns with one name would replace each other.
function keys(names) {
  const used = new Set();
  return names.map(name => {
    let key = name;
    for (let n = 2; used.has(key); n++) key = name + '_' + n;
    used.add(key);
    return JSON.stringify(key);
  });
}

async function save(config, path, options, file) {
  const response = await send(config, path, { ...options, accept: 'application/x-ndjson', seconds: 0 });
  if (!response.ok) throw await problem(response);
  const kind = extname(file), { head, row, tail } = formats[kind];
  let names, end, count = 0;
  function convert(line) {
    const value = JSON.parse(line, exact);
    if (Array.isArray(value)) return row(value, names, count++);
    if (value.error) throw said(value.error);
    if (value.names) {
      if (kind === '.txt' && value.names.length !== 1)
        throw said(`.txt is for a single column, and this result has ${value.names.length}. Use .json, .jsonl or .csv.`);
      names = keys(value.names);
      return head?.(value.names) ?? '';
    }
    end = value;
    return tail ?? '';
  }
  async function* contents() {
    const decoder = new TextDecoder();
    let rest = '';
    for await (const piece of response.body ?? []) {
      const lines = (rest + decoder.decode(piece, { stream: true })).split('\n');
      rest = lines.pop();
      yield lines.map(convert).join('');
    }
    if (!end) throw new Error('The last line is missing.');
  }
  const part = join(dirname(file), `.${randomUUID()}.part`);
  try {
    mkdirSync(dirname(file), { recursive: true });
    await pipeline(contents(), (await open(part, 'wx')).createWriteStream());
    renameSync(part, file);
  } catch (error) {
    rmSync(part, { force: true });
    if (error.said) throw error;
    throw said(error.syscall ? `Cannot write ${file}: ${error.message}`
      : 'The connection broke before all rows arrived, so no file was written. Send the statement again.');
  }
  written.add(file);
  return `Saved ${count} ${count === 1 ? 'row' : 'rows'} to ${file}. ${end.text}`;
}
