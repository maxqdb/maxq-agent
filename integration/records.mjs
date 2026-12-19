import assert from 'node:assert/strict';

export const bytes = text => [...Buffer.from(text)];
const tokenizer = { name: 'utf8-bytes', vocab_size: 256, chat_template_hash: null,
  tokenizer_hash: bytes(Buffer.from('d3554f298d9858434682714b17b5a147139f0eedb54b83b2be8e714dbfe87a3a', 'hex')) };
export const step = (role, text, extra = {}) => ({ role, tokens: bytes(text), timestamp_ns: 0, latency_us: 0, reward: null,
  tool_calls: [], attributes: {}, loss_mask: null, logprobs: null, kv_cache_hash: null, encoding: {}, ...extra });

export async function record({ url, key }, ns, run_id, steps, { status, total_reward, atif, ...identity } = {}) {
  const response = await fetch(url + '/v1/s3/record?prefix=' + ns, {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ run_id, tokenizer, revision: 0, steps, status, total_reward, atif, create: {
      model_id: 'policy-a', dataset: 'agent', tags: {}, legal_hold: false, parent_run_id: null, fork_step_idx: null,
      fork_token_offset: null, ...identity } }),
  });
  assert.equal(response.status, 200, await response.text());
}
