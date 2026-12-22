# MaxQ MCP

Connect your agent to MaxQ trajectories over hosted Streamable HTTP or a local stdio server.

## Hosted MCP

For read access with OAuth 2.1 in Antigravity, Claude Code, Cursor, Codex, VS Code, or ChatGPT, point your client at the hosted server.

```text
https://mcp.maxquery.dev/mcp
```

Sign in, approve access, and ask your agent to call `stats`. A run count of zero confirms access to an empty corpus.

Use [local stdio](#local) for clients without OAuth, `fork` writes, or tenant `audit` access.

## Local

Build and install `@maxqdb/mcp` from the repository root with Node.js 22.22.2+, 24.15+, or 26+.

```sh
npm ci --ignore-scripts
npm run build -- mcp
npm install -g --ignore-scripts ./dist/maxqdb-mcp-0.2.0.tgz
command -v maxq-mcp
```

If you already saved a CLI profile named `lab`, reuse it. Otherwise create a read key in [Keys](https://app.maxquery.dev/keys), replace `my-corpus` with your corpus name, and enter the key at the hidden prompt.

```sh
maxq-mcp connect lab https://api.maxquery.dev read my-corpus
```

For clients configured with `mcpServers`, replace the command path with the output of `command -v maxq-mcp`.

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

Restart the client and call `stats`. Clients that support MCP Skills load `skill://maxq/SKILL.md` automatically. Other clients can read `maxq://guide`, `maxq://operations`, and `maxq://runs/{run}`.

## Tools by profile

| Profile | Tools |
| --- | --- |
| Read | `stats`, `search`, `query`, `replay`, `model_input` |
| Write | All read tools plus `fork` |
| Audit | `usage`, `audit` |

Profiles store keys in plaintext in `~/.config/maxq` with owner-only permissions (`0600`) on Unix. Rotate a key with `maxq-mcp lab renew`. See [agent.md](https://app.maxquery.dev/agent.md) for environment-based credentials and audit setup.

Every tool result ends with a text block `tokens remaining: X`, an estimate of how much of that answer was left out: rows after the page, groups or steps not listed, text cut from a long message, or the full size of a refused `too_large` reply. `0` means the answer is complete, and `X+` means at least X because the server does not report the rest. It does not describe the calling agent's own budget. The first text block stays pure JSON, and `structuredContent` carries the number as `tokens_remaining`. Outline previews are summaries, so the text behind them is not counted.

Tool errors include a `hint` and a `retryable` flag. Never retry `fork` automatically. If its outcome is uncertain, check the child ID and reuse the same `child_run_id` for any confirmed retry.
