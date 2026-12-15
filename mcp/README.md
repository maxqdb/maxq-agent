# MaxQ MCP

A local stdio server for inspecting MaxQ trajectories. Access requires an invited [MaxQ account](https://app.maxquery.dev/login).

Install with Node.js 22.22.2+, 24.15+ or 26+ and npm.

```sh
npm install -g @maxqdb/mcp
maxq-mcp connect lab https://api.maxquery.dev read NAMESPACE
```

Replace NAMESPACE with your namespace. Create a scoped read key in [Keys](https://app.maxquery.dev/keys) and enter it at the hidden prompt. Never pass credentials in command arguments or chat.

Register the absolute path to `maxq-mcp` as a stdio server with one argument, `lab`. Call `stats` to verify access. The agent guide is available at `maxq://guide`.

## Operations

| Operation | Purpose |
| --- | --- |
| `stats` | Storage, deduplication and run counts for the namespace |
| `search` | List runs by status, model, tool, parent, reward, tags or time |
| `query` | Count, group and select runs by conditions on runs and steps, including text and step sequences |
| `replay` | Outline a run, or read one step |
| `model_input` | Rebuild what the model saw before an ATIF step |
| `fork` | Branch a run at a step (write profiles) |
| `usage`, `audit` | Tenant counters and audit records (audit profiles) |

Profiles are plaintext files in ~/.config/maxq with owner-only permissions on Unix. Run `maxq-mcp lab renew` to replace the key. To avoid saving it, inject MAXQ_URL, MAXQ_API_KEY, MAXQ_MODE and MAXQ_NAMESPACE from a secret manager and use the profile `env`.

See [agent setup](https://app.maxquery.dev/agent.md) for write and audit access.
