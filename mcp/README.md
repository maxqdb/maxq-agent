# MaxQ MCP

## Hosted MCP

For read access, point any client with OAuth 2.1 at the hosted server.

```text
https://mcp.maxquery.dev/mcp
```

Sign in, approve access, and ask your agent to call `stats`. Zero runs still confirms access.

Use [local stdio](#local) for clients without OAuth, `fork` writes, or tenant `audit` access.

## Local

Build and install `@maxqdb/mcp` from the repository root with Node.js 22.22.2+, 24.15+, or 26+.

```sh
npm ci --ignore-scripts
npm run build -- mcp
npm install -g --ignore-scripts ./dist/maxqdb-mcp-0.2.0.tgz
command -v maxq-mcp
```

Reuse a saved CLI profile, or create a read key in [Keys](https://app.maxquery.dev/keys), replace `my-corpus` with your corpus name, and enter the key at the hidden prompt.

```sh
maxq-mcp connect lab https://api.maxquery.dev read my-corpus
```

In `mcpServers`, use the path that `command -v maxq-mcp` printed.

```json
{
  "mcpServers": {
    "maxq": {
      "command": "/absolute/path/to/maxq-mcp",
      "args": ["lab"]
    }
  }
}
```

Restart the client and call `stats`. Clients with MCP Skills load `skill://maxq/SKILL.md`. Others can read `maxq://guide`, `maxq://operations`, and `maxq://runs/{run}`.

## Tools by profile

| Profile | Tools |
| --- | --- |
| Read | `stats`, `search`, `query`, `replay`, `model_input` |
| Write | All read tools plus `fork` |
| Audit | `usage`, `audit` |

Profiles store keys in plaintext in `~/.config/maxq` with owner-only permissions (`0600`) on Unix. Rotate a key with `maxq-mcp lab renew`. See [agent.md](https://app.maxquery.dev/agent.md) for environment-based credentials and audit setup.

Results end with `tokens remaining: X`, the estimated tokens left out of that answer (`0` = complete, `+` = at least). It is not the agent's own budget. The first text block stays pure JSON.

Calls above your plan's limits wait up to 45 s for their turn before they fail with `busy`.

Tool errors include a `hint` and a `retryable` flag. Never retry `fork` automatically. If its outcome is uncertain, check the child ID and reuse its `child_run_id` to retry.
