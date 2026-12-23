import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { listTools, preparing } from '../shared/ask.mjs';
import { standIn, tooBusy } from '../shared/burst.mjs';
import { UNSEEN, fail, operations, namespaceId, request } from '../shared/operations.mjs';
import { ROUTING, RULES, createMcpServer, loadBundledSkills } from '../mcp/server.mjs';

// One hosted process serves every tenant within a 256 MB memory limit, and parsing a record takes
// 10 to 30 times its JSON size. Tool calls therefore share a fixed number of slots, and the API
// bytes they hold at once are capped. A call keeps its slot and bytes until it returns.
// Calls above these limits wait. In the line for a slot each takes about 0.2 MB, or 0.4 MB with the largest
// arguments, so it has room for the 128 calls that one connection may send at once and some of others.
// A call that waits for the API or for bytes gives up its slot meanwhile, but still counts as one of its connection.
const hostedLimits = {
  calls: 32, callsPerGrant: 8, waiting: 160, waitingPerGrant: 120, responseBytes: 4 * 2 ** 20, heldBytes: 5 * 2 ** 20,
};
const hostedReads = new AsyncLocalStorage();

// Reads a response up to `limit` bytes. `take` says whether there is room for more in all.
async function readBounded(response, limit, take) {
  const tooLarge = bytes => fail(`MaxQ returned more than ${limit / 2 ** 20} MB, the hosted read limit.`, {
    [UNSEEN]: { bytes, more: true }, code: 'too_large', next: 'This data is too large to read over hosted MCP. Do not retry the same call.',
  });
  const declared = Number(response.headers.get('content-length'));
  if (declared > limit) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge(declared);
  }
  const chunks = [];
  let size = 0;
  try {
    // Leaving the loop early cancels the stream.
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > limit) throw tooLarge(size);
      if (!take(chunk.byteLength)) throw fail('MaxQ is reading too much data for other calls right now.', {
        code: 'busy', retryable: true, next: 'Retry in a few seconds.',
      });
      chunks.push(chunk);
    }
  } catch (error) {
    if (error.code === 'too_large' || error.code === 'busy') throw error;
    return ''; // The caller reports a failed response.
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function toolGate(limits) {
  let calls = 0, held = 0;
  const perGrant = new Map(), line = [], forBytes = [], all = [];
  const running = grant => perGrant.get(grant) ?? 0;
  const free = grant => calls < limits.calls && running(grant) < limits.callsPerGrant;
  function enter(grant) {
    calls++;
    perGrant.set(grant, running(grant) + 1);
  }
  // The connection with the fewest calls under way is next, so that one with a long line cannot hold up the others.
  function next() {
    let first;
    for (const entry of line)
      if (free(entry.grant) && (!first || running(entry.grant) < running(first.grant))) first = entry;
    if (!first) return;
    enter(first.grant);
    first.go();
  }
  function leave(grant) {
    calls--;
    const left = running(grant) - 1;
    if (left) perGrant.set(grant, left);
    else perGrant.delete(grant);
    next();
  }
  return async grant => {
    const turn = async () => free(grant) ? enter(grant) : standIn(line, { grant });
    const own = all.filter(other => other === grant).length;
    // The error tells only how many calls of the same connection wait.
    if (all.length >= limits.calls + limits.waiting || own >= limits.callsPerGrant + limits.waitingPerGrant ||
        (!free(grant) && line.length >= limits.waiting)) throw tooBusy(own - running(grant));
    all.push(grant);
    const gone = () => all.splice(all.indexOf(grant), 1);
    await turn().catch(error => {
      gone();
      throw error;
    });
    let inside = true, reserved = 0, others;
    const drop = () => {
      held -= reserved;
      reserved = 0;
    };
    // Others use the slot during the wait. Afterwards the call stands in line for one again, at its old position.
    const park = async wait => {
      inside = false;
      leave(grant);
      await wait();
      await turn();
      inside = true;
    };
    return {
      read: response => readBounded(response, limits.responseBytes, bytes => {
        if (held + bytes > limits.heldBytes) {
          others = held > reserved;
          return false;
        }
        held += bytes;
        reserved += bytes;
        return true;
      }),
      // Runs a call that only reads. When the bytes of others leave no room, it lets go of its own, waits until
      // another call returns, and reads again. So two calls never wait for each other.
      async run(work) {
        for (;;) {
          others = false;
          try { return await hostedReads.run(this, work); }
          catch (error) { if (!others) throw error; }
          drop();
          if (held) await park(() => standIn(forBytes));
        }
      },
      park,
      release() {
        gone();
        drop();
        forBytes[0]?.go();
        if (inside) leave(grant);
      },
    };
  };
}

// Resolve each call independently. Concurrent projects must never change each other's target.
function accountTools(config) {
  const readNs = namespace => operations({ ...config, mode: 'read', namespace });
  const tools = readNs(undefined);
  for (const [name, tool] of Object.entries(tools)) {
    const discovery = name === 'stats';
    tool.schema = tool.schema.extend({
      namespace: namespaceId.optional().describe('Exact RL project namespace (from user, MAXQ_NAMESPACE, or stats).'),
      ...(discovery ? { offset: z.number().int().min(0).max(4294967294).optional().describe('Next namespace page offset returned by stats.') } : {}),
    });
    if (discovery) {
      tool.description = 'Read storage and dedup stats for a namespace, or omit namespace to list accessible project namespaces. ' +
        'Use with no arguments when discovering namespaces, or with namespace set for namespace scale/dedup stats. ' +
        'Do not use as a warm-up when namespace is already known, or for cumulative account counters (use usage).';
    }
    tool.call = async ({ namespace, ...args }) => {
      const offset = discovery ? args.offset ?? 0 : 0;
      if (discovery) delete args.offset;
      if (!namespace) {
        const { namespaces } = await request(config, 'control/namespaces');
        if (namespaces.length !== 1) {
          const names = namespaces.slice(offset, offset + 100).map(n => n.namespace);
          if (!discovery) {
            if (namespaces.length === 0) {
              throw Object.assign(new Error('This MaxQ account has no project namespaces yet.'), {
                code: 'no_namespaces',
                next: 'Offer to set up trajectory recording in the user\'s project and wait for confirmation.',
              });
            }
            throw Object.assign(new Error('Multiple project namespaces exist; specify namespace on this call.'), {
              code: 'namespace_required',
              namespace_count: namespaces.length,
              namespaces: namespaces.slice(0, 50).map(n => n.namespace),
              next: 'Ask the user which of these namespaces to inspect, or pass the intended namespace directly.',
            });
          }
          return {
            namespace_count: namespaces.length,
            namespaces: names,
            next_offset: offset + 100 < namespaces.length ? offset + 100 : null,
            [UNSEEN]: { rows: { namespaces: namespaces.length - offset } },
          };
        }
        namespace = namespaces[0].namespace;
      }
      const verifyNamespace = async () => {
        const { namespaces } = await request(config, 'control/namespaces');
        const names = namespaces.map(n => n.namespace);
        if (!names.includes(namespace)) {
          throw Object.assign(new Error(`Namespace "${namespace}" does not exist.`), {
            code: 'namespace_not_found',
            status: 404,
            available_namespaces: names.slice(0, 50),
            next: names.length
              ? 'Retry with the matching name from available_namespaces, or ask the user if ambiguous.'
              : 'This account has no project namespaces yet. Offer recording setup and wait for confirmation.',
          });
        }
      };
      try {
        const result = await readNs(namespace)[name].call(args);
        const isEmpty = (name === 'search' && result.hits?.length === 0) ||
          (name === 'query' && result.count === 0) ||
          (name === 'stats' && result.run_count === 0);
        if (isEmpty) await verifyNamespace();
        return discovery ? { ...result, namespace } : result;
      } catch (error) {
        if (error.code === 'namespace_not_found') throw error;
        if (error.status === 404) {
          try { await verifyNamespace(); } catch (inner) {
            if (inner.code === 'namespace_not_found') throw inner;
          }
        }
        throw error;
      }
    };
  }
  tools.usage = {
    title: 'Usage',
    description: 'Read cumulative account usage counters, optionally scoped to one project namespace. Use for cumulative totals or comparing dated snapshots. Do not use for live namespace dedup/storage stats or namespace discovery (use stats). Counters do not represent a bill.',
    schema: z.strictObject({
      namespace: namespaceId.optional().describe('Optional project namespace; omit for account-wide totals.'),
    }),
    async call({ namespace }) {
      const { counters } = await request(config, 'control/usage', { query: namespace ? { namespace } : {} });
      return { namespace: namespace ?? null, period: 'cumulative', counters };
    },
  };
  return tools;
}

// Reads outside a tool call have no slot, so only their size is bounded.
const outside = (config, limit) => ({ ...config, reads: () => ({ read: response => readBounded(response, limit, () => true) }) });

// What the server offers for the one namespace of a connection: { ask, namespace }, or {} to stay with the older tools.
// An account with several namespaces has no single list of columns and values, so it stays with them too.
async function findTools(config, entry) {
  let { namespace } = config;
  if (!namespace) {
    // The older tools work for any number of projects. They serve until it is known, with a line that says so.
    const unsure = reason => {
      if (!entry.known) entry.found = { note: `MaxQ could not list the projects yet: ${reason} ` +
        'So these are the tools for several projects. A single project may have others: ask for the list of tools again later.' };
    };
    unsure('It takes long.');
    const get = () => request(outside(config, hostedLimits.responseBytes), 'control/namespaces');
    const { namespaces } = await get().catch(error => {
      if (!error.retryable) throw error;
      return sleep(300).then(get);
    }).catch(error => {
      unsure([401, 403].includes(error.status) ? 'Access was refused.' : error.message);
      throw error;
    });
    if (namespaces.length !== 1) return {};
    ({ namespace } = namespaces[0]);
  }
  // Serves while the server prepares its list. Only a server without one gets the older tools.
  if (!entry.known) entry.found = { ask: preparing(), namespace };
  const ask = await listTools(outside({ ...config, namespace }, 2 ** 16));
  return ask ? { ask, namespace } : {};
}

// Every request builds its own MCP server, so the list is kept for a while. It describes stored data, so the entry
// belongs to the API key and never to the name of the namespace alone.
function toolCache({ entries = 500, keepMs = 30_000, retryMs = 5000, waitMs = 2000 } = {}) {
  const cache = new Map();
  return async config => {
    const id = createHash('sha256').update(JSON.stringify([config.url, config.key, config.namespace])).digest('base64');
    let entry = cache.get(id), renewed;
    if (!entry || entry.until < Date.now()) {
      const fresh = { found: entry?.found ?? {}, known: entry?.known, until: Date.now() + keepMs };
      fresh.loading = findTools(config, fresh).then(found => Object.assign(fresh, { found, known: true }),
        () => { fresh.until = Date.now() + retryMs; }); // Keeps what was there before.
      entry = fresh;
      renewed = true;
      cache.delete(id);
      cache.set(id, entry);
      if (cache.size > entries) cache.delete(cache.keys().next().value);
    }
    // What was found before serves the others at once, and also the request that asks again if the answer takes long.
    if (renewed || !entry.known) await Promise.race([entry.loading, sleep(entry.known ? 500 : waitMs, undefined, { ref: false })]);
    return entry.found;
  };
}

const accountAbout = [
  'MaxQ hosted trajectory store MCP server (read-only across all projects in your account).',
  'Namespaces: pass namespace directly when known (never call stats as a warm-up). Call stats with no arguments only to discover namespaces; ask if ambiguous.',
  'Routing: usage (cumulative counters); stats (live namespace dedup/scale or discovery); ' + ROUTING,
  RULES,
];

export async function createHostedMcpHandler(resolveConfig, { instrumentServer, patience, limits } = {}) {
  const skills = await loadBundledSkills();
  const gate = toolGate({ ...hostedLimits, ...limits });
  const offered = toolCache();
  return createMcpHandler(async ctx => {
    const config = { ...await resolveConfig(ctx), reads: () => hostedReads.getStore() };
    const { ask, namespace, note } = await offered(config);
    // Count per user connection. Several users may share one OAuth client registration.
    const admit = () => gate(ctx.authInfo?.extra?.grant);
    return createMcpServer(config, undefined, {
      hosted: true,
      skills,
      admit,
      patience,
      readsStore: { run: (slot, work) => slot.run(work) },
      ask,
      askConfig: { ...config, namespace },
      ...(config.mode === 'account' ? { customTools: accountTools(config), about: [...accountAbout, ...(note ? [note] : [])] } : {}),
      instrumentServer: instrumentServer ? server => instrumentServer(server, ctx) : undefined,
    });
  });
}
