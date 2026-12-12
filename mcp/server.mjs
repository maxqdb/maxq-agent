import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { operations, failure } from '../shared/operations.mjs';
import { readFileSync } from 'node:fs';

// Keep full wire metadata available in the CLI without repeating it in agent context.
function runSummary(run) {
  const { run_id, parent_run_id, fork_step_idx, model_id, status, step_count, total_tokens, total_reward } = run;
  return { run_id, parent_run_id, fork_step_idx, model_id, status, step_count, total_tokens, total_reward };
}

function compact(name, data, args) {
  if (name === 'search') {
    const hits = data.hits.slice(0, args.limit).map(({ run, score }) => ({ ...runSummary(run), score }));
    return { hits, next_offset: data.hits.length > args.limit ? args.offset + hits.length : null };
  }
  if (name === 'fork') return { run: runSummary(data.run), shared_prefix_tokens: data.shared_prefix_tokens };
  if (name === 'replay') {
    const step = data.steps.find(s => s.step_idx === args.step);
    if (!step) throw new Error('No matching step returned. Check the zero-based index.');
    const { step_idx, role, token_offset, token_len, timestamp_ns, latency_us, reward, tool_calls } = step;
    return {
      run: runSummary(data.run),
      step: { step_idx, role, token_offset, token_len, timestamp_ns, latency_us, reward, tool_calls },
      ...(args.tokens ? { tokens: data.tokens, logprobs: step.logprobs } : {}),
    };
  }
  if (name === 'model_input') {
    const { run_id, at_step_id, model_name, token_provenance, prompt_token_count, context_window_start_step,
      messages, tool_definitions, prompt_token_ids } = data;
    return { run_id, at_step_id, model_name, token_provenance, prompt_token_count, context_window_start_step,
      messages, tool_definitions, ...(args.tokens ? { prompt_token_ids } : {}) };
  }
  return data;
}

export async function serve(config, reload) {
  const server = new McpServer({ name: 'maxq', version: '0.1.0' });
  const uri = 'maxq://guide';
  server.registerResource('maxq-guide', uri, { mimeType: 'text/markdown' }, async () => ({
    contents: [{ uri, text: readFileSync(new URL('../skills/maxq/SKILL.md', import.meta.url), 'utf8') }],
  }));
  for (const [name, tool] of Object.entries(operations(config))) {
    server.registerTool(name, {
      description: (config.namespace ? config.namespace + ': ' : '') + tool.description,
      inputSchema: tool.schema,
      annotations: { readOnlyHint: !tool.write, destructiveHint: false, idempotentHint: !tool.write },
    }, async args => {
      try {
        const input = tool.schema.parse(args);
        if (reload) {
          const current = reload();
          if (current.url !== config.url || current.namespace !== config.namespace || current.mode !== config.mode)
            throw new Error('Profile target changed. Restart MCP to load the new scope.');
          config.key = current.key;
        }
        // The server caps total_matches on the first page. Probe one extra hit for an accurate cursor.
        const query = name === 'search' ? { ...input, limit: input.limit + 1 } : input;
        const result = compact(name, await tool.call(query), input);
        const text = JSON.stringify(result);
        if (Buffer.byteLength(text) > 64000) {
          const hint = ['search', 'audit'].includes(name) ? 'Lower limit' : 'Omit tokens';
          throw new Error(`Result exceeds 64 KB. ${hint} or use the CLI for the complete response.`);
        }
        return { content: [{ type: 'text', text }], structuredContent: result };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(error)) }] };
      }
    });
  }
  await server.connect(new StdioServerTransport());
}
