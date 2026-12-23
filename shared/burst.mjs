// An agent may send more calls at once than MaxQ takes. They wait here for their turn, in the order they came.
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const calls = new AsyncLocalStorage();
let tickets = 0;
const thisCall = () => calls.getStore() ?? newCall();

// The official TypeScript SDK gives up on a call after 60 s, so waiting ends after 45 s and leaves time for the answer.
function newCall(signal, seconds = 45) {
  const began = Date.now();
  return { ticket: tickets++, began, until: began + seconds * 1000, signal };
}

// All requests of `work` share one place in the order and one time limit.
export const oneCall = (work, signal, seconds) => calls.run(newCall(signal, seconds), work);

// A write is sent again only after a 429, which promises that nothing was done.
export const asWrite = work => calls.run({ ...thisCall(), write: true }, work);

export function tooBusy(others, wait = 5000) {
  const { began, write } = thisCall();
  const waited = Math.round((Date.now() - began) / 1000);
  return Object.assign(new Error(`MaxQ takes no more calls right now. This one waited ${waited} s, with ${others} others in line` +
    (write ? ', and changed nothing.' : '.')), {
    code: 'busy', retryable: !write,
    next: `Call again in ${Math.ceil(wait / 1000)} s, with fewer calls at once or a narrower question.`,
  });
}

// Resolves on go(). Leaves the line when the time is up or the client cancels.
export function standIn(line, more) {
  const { ticket, until, signal } = thisCall();
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const leave = (settle, value) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      line.splice(line.indexOf(entry), 1);
      settle(value);
    };
    const entry = { ...more, ticket, go: () => leave(resolve) };
    const cancel = () => leave(reject, signal.reason);
    const timer = setTimeout(() => leave(reject, tooBusy(line.length - 1)), until - Date.now());
    signal?.addEventListener('abort', cancel);
    line.push(entry);
    line.sort((a, b) => a.ticket - b.ticket);
  });
}

// By API key. There is no limit until MaxQ refuses a call. Then it is the number of calls that MaxQ had accepted.
const lines = new Map();

// fetch in turn. A call keeps its place until its answer is read, because the server counts it until then.
export async function fetchInTurn(url, init) {
  const { until, signal, write } = thisCall();
  const key = init.headers.authorization;
  const line = lines.get(key) ?? { limit: Infinity, active: 0, waiting: [] };
  lines.set(key, line);
  const free = () => line.active + 1 <= line.limit;
  let placed;
  const leave = () => {
    if (!placed) return;
    placed = false;
    line.active--;
    while (line.waiting.length && free()) {
      line.active++;
      line.waiting[0].go();
    }
    if (!line.active && lines.size > 1) lines.delete(key);
  };
  try {
    for (let tries = 0; ; tries++) {
      if (!placed) {
        if (free()) line.active++;
        else await standIn(line.waiting);
        placed = true;
      }
      signal?.throwIfAborted();
      const response = await fetch(url, signal && !write ? { ...init, signal: AbortSignal.any([init.signal, signal]) } : init);
      const { status } = response;
      if (response.ok && response.body) {
        line.limit += 1 / line.limit;
        return new Response(response.body.pipeThrough(new TransformStream({ flush: leave, cancel: leave })), response);
      }
      if (status !== 429 && status !== 503) {
        leave();
        return response;
      }
      const text = await response.text();
      let body;
      try { body = JSON.parse(text); } catch {}
      const named = Number(body?.retry_after_ms ?? response.headers.get('retry-after') * 1000) || 0;
      // INDEXING is an answer that tells how far the server is. A 503 that names no time may last.
      if (status === 503 && (write || body?.code === 'INDEXING' || (!named && tries > 2))) {
        leave();
        return new Response(text, response);
      }
      const wait = Math.max(named, Math.min(1000, 50 * 2 ** tries)) * (1 + Math.random() / 4);
      line.limit = Math.max(1, line.active - 1);
      if (Date.now() + wait > until) throw tooBusy(line.waiting.length, wait);
      // The last one keeps its place, so that the others do not ask in vain meanwhile.
      if (line.active > 1) leave();
      await sleep(wait, undefined, { signal });
    }
  } catch (error) {
    leave();
    throw error;
  }
}
