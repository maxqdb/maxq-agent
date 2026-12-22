// Every operation result ends with the line `tokens remaining: X`. X estimates how much of that one answer the
// caller has not been shown. It is never the caller's own context or budget, which this code cannot see.

// An operation attaches what it left out under this key. JSON.stringify skips symbols, so the reply is unchanged.
//   rows: { field: rows available from the start of this page }, for each array field of the result
//   cut:  text removed from a message, or a whole refused reply
//   bytes: size of a refused reply that was never read in full
//   more: more exists but its size is unknown, so X is a minimum
export const UNSEEN = Symbol('unseen');
// The finished line, for the CLI to print after the JSON.
export const LINE = Symbol('line');

// UTF-8 bytes per token, measured with two common public tokenizers (they agree within 1%) on 78 replies
// from real coding-agent runs: 3.0 for groups, 3.1 for search hits, 3.4 for text context, 3.5 for steps and 3.7 for
// outlines. Run ID lists (1.7) and token ID arrays (1.9) are much denser, and over a quarter of their characters are digits.
const BYTES_PER_TOKEN = 3.4;
const BYTES_PER_TOKEN_IDS = 1.7;

function tokens(text) {
  const digits = text.match(/\d/g)?.length ?? 0;
  return Buffer.byteLength(text) / (digits > text.length / 4 ? BYTES_PER_TOKEN_IDS : BYTES_PER_TOKEN);
}

// `shown` is the result as returned. Unreturned rows are taken to be as large as the average returned row.
export function remaining(shown, { rows = {}, cut = '', bytes = 0, more = false } = {}) {
  let left = tokens(cut) + bytes / BYTES_PER_TOKEN;
  for (const [field, available] of Object.entries(rows)) {
    const page = shown[field];
    if (page?.length) left += Math.max(0, available - page.length) * tokens(JSON.stringify(page)) / page.length;
  }
  const count = Math.ceil(left);
  return { count, line: `tokens remaining: ${count}${more ? '+' : ''}` };
}
