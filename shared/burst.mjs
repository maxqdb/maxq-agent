// An agent may send more calls at once than MaxQ takes. They wait here for their turn, in the order they came.
import { AsyncLocalStorage } from 'node:async_hooks';

const calls = new AsyncLocalStorage();
let tickets = 0;

// The official TypeScript SDK gives up on a call after 60 s, so a call waits at most 45 s in all.
const thisCall = (signal, seconds = 45) => calls.getStore() ?? { ticket: tickets++, signal, waited: 0, patience: seconds * 1000 };

// All requests of `work` share one place in the order and one waiting time.
export const oneCall = (work, signal, seconds) => calls.run(thisCall(signal, seconds), work);

// For work that other calls wait for too: it keeps the place of this call, but does not end with it.
export const forOthers = (work, seconds = 45) =>
  calls.run({ ...thisCall(), signal: undefined, waited: 0, patience: seconds * 1000 }, work);

// A write is sent again only after a 429, which promises that nothing was done.
export const asWrite = work => calls.run({ ...thisCall(), write: true }, work);

export function tooBusy(others, wait = 5000) {
  const { waited, write, refusal } = thisCall();
  return Object.assign(new Error(`MaxQ takes no more calls right now. This one waited ${Math.round(waited / 1000)} s, with ${others} others in line` +
    (write ? ', and changed nothing.' : '.')), {
    ...refusal, code: 'busy', retryable: !write,
    next: `Call again in ${Math.ceil(wait / 1000)} s${refusal?.status === 503 ? '' : ', with fewer calls at once or a narrower question'}.`,
  });
}

// Resolves on go(). Leaves the line when the time is up or the client cancels.
export function standIn(line, more) {
  const call = thisCall(), { ticket, signal } = call, began = Date.now();
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const leave = settle => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      line.splice(line.indexOf(entry), 1);
      call.waited += Date.now() - began;
      settle();
    };
    const entry = { ...more, ticket, go: value => leave(() => resolve(value)) };
    const cancel = () => leave(() => reject(signal.reason));
    const timer = setTimeout(() => leave(() => reject(tooBusy(line.filter(({ grant }) => grant === entry.grant).length))), call.patience - call.waited);
    signal?.addEventListener('abort', cancel);
    line.push(entry);
    line.sort((a, b) => a.ticket - b.ticket);
  });
}

// By API key. There is no limit until MaxQ refuses a call. Then it is the number of calls that MaxQ had accepted.
const lines = new Map();

// Lets waiting calls go while there is room. When no answer came for a moment, one more goes than the limit allows,
// because the limit may be out of date while only slow calls are under way.
function move(line) {
  const now = Date.now();
  let room;
  for (;;) {
    room = line.active + 1 <= line.limit;
    const first = line.waiting.find(({ from }) => from <= now);
    if (!first || !room && now < line.probe) break;
    line.active++;
    if (!room) {
      line.limit = line.active;
      line.probe = now + line.pause;
    }
    first.go(!room);
  }
  clearTimeout(line.timer);
  const next = Math.min(...line.waiting.map(({ from }) => from));
  if (line.waiting.length) line.timer = setTimeout(move, Math.max(next, room ? 0 : line.probe) - now, line).unref();
}

// fetch in turn. A call keeps its place until its answer is read, because the server counts it until then.
// `park` runs a wait, during which the call gives up what others may need.
export async function fetchInTurn(url, { park = wait => wait(), seconds = 90, ...init }) {
  if (!calls.getStore()) return oneCall(() => fetchInTurn(url, { park, seconds, ...init }));
  const call = thisCall(), { signal, write } = call;
  const key = init.headers.authorization;
  const line = lines.get(key) ?? { limit: Infinity, active: 0, waiting: [], probe: 0, pause: 100, down: 0 };
  let placed, probing, from = 0, down = 0;
  const leave = () => {
    if (placed) {
      placed = false;
      line.active--;
      move(line);
    }
    if (!line.active && !line.waiting.length && lines.size > 1) lines.delete(key);
  };
  const enter = async () => {
    lines.set(key, line);
    call.refusal = line.refusal;
    const turn = standIn(line.waiting, { from });
    move(line);
    probing = await turn;
    placed = true;
  };
  try {
    for (;;) {
      await (from || line.active + 1 > line.limit ? park(enter) : enter());
      // The time for the answer starts here, after the wait.
      const signals = [seconds && AbortSignal.timeout(seconds * 1000), !write && signal].filter(Boolean);
      const response = await fetch(url, { ...init, signal: AbortSignal.any(signals) });
      const { status } = response, now = Date.now();
      if (response.ok && response.body) {
        line.limit += 1 / line.limit;
        line.pause = 100;
        line.probe = now + 100;
        line.down = 0;
        call.refusal = null;
        return new Response(response.body.pipeThrough(new TransformStream({ flush: leave, cancel: leave })), response);
      }
      if (status !== 429 && status !== 503) {
        leave();
        return response;
      }
      const text = await response.text();
      let body;
      try { body = JSON.parse(text); } catch {}
      // INDEXING is an answer that tells how far the server is.
      if (status === 503 && (write || body?.code === 'INDEXING')) {
        leave();
        return new Response(text, response);
      }
      line.limit = line.active - 1;
      if (probing) line.pause = Math.min(1000, line.pause * 2);
      line.probe = now + line.pause;
      if (status === 503) {
        down++;
        if (probing || !line.down) line.down++;
        // A server that is down says so itself to all who wait.
        if (line.down > 3) line.limit = Infinity;
        if (down > 3 || line.down > 3) {
          leave();
          return new Response(text, response);
        }
      }
      call.refusal = line.refusal = { status, text };
      const wait = (Number(body?.retry_after_ms ?? response.headers.get('retry-after') * 1000) || 0) * (1 + Math.random() / 4);
      if (wait > call.patience - call.waited) throw tooBusy(line.waiting.length, wait);
      // After a 429 others may still have room. After a 503 nobody has.
      if (status === 503) line.probe = now + Math.max(line.pause, wait);
      from = now + wait;
      leave();
    }
  } catch (error) {
    leave();
    throw error;
  }
}
