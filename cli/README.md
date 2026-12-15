# MaxQ CLI

Inspect trajectories from your terminal. Access requires an invited [MaxQ account](https://app.maxquery.dev/login).

Install with Node.js 22.22.2+, 24.15+ or 26+ and npm.

```sh
npm install -g @maxqdb/cli
maxq-agent connect lab https://api.maxquery.dev read NAMESPACE
maxq-agent lab stats
maxq-agent lab search '{"status":"Failed","limit":5}'
maxq-agent lab query '{"limit":0,"group":"status"}'
maxq-agent lab schema
```

Every command prints one JSON value. Failures print `{"error","message"}` to stderr and exit 1. `maxq-agent lab schema` lists each operation with its JSON input schema, and `maxq-agent help` shows usage.

Replace NAMESPACE with your namespace. Create a scoped read key in [Keys](https://app.maxquery.dev/keys) and enter it at the hidden prompt. Never pass credentials in command arguments or chat.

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

## Agent skill

Run `maxq-agent skill` to print the bundled skill. Save it as `maxq/SKILL.md` in your client's skills directory. Preserve local changes.

Profiles are plaintext files in ~/.config/maxq with owner-only permissions on Unix. Use `maxq-agent lab renew` to replace the key. To avoid saving it, inject MAXQ_URL, MAXQ_API_KEY, MAXQ_MODE and MAXQ_NAMESPACE from a secret manager and use the profile `env`.

See [agent setup](https://app.maxquery.dev/agent.md) for write and audit access.
