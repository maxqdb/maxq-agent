# maxq / mcp

Use hosted MCP for read access or [local stdio](#local) for forks and audits.

## hosted

Add this Streamable HTTP server to your MCP client.

```text
https://mcp.maxquery.dev/mcp
```

Sign in, approve access, then ask your agent to call `stats`. A run count of zero confirms access to an empty corpus.

## local

For clients without OAuth, use a local profile. Run from the repository root with Node.js 22.22.2+, 24.15+ or 26+.

```sh
npm ci --ignore-scripts
npm run build -- mcp
npm install -g --ignore-scripts ./dist/maxqdb-mcp-0.2.0.tgz
command -v maxq-mcp
```

If you already have a CLI profile named `lab`, reuse it. Otherwise create a read key in [Keys](https://app.maxquery.dev/keys), replace `my-corpus` with its corpus and enter the key at the hidden prompt.

```sh
maxq-mcp connect lab https://api.maxquery.dev read my-corpus
```

For clients using `mcpServers`, replace the command path with the output of `command -v maxq-mcp`.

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

Restart the client and call `stats`. Read `maxq://guide` for the agent instructions.

## tools by profile

| Profile | Tools |
| --- | --- |
| Read | `stats`, `search`, `query`, `replay`, `model_input` |
| Write | All read tools plus `fork` |
| Audit | `usage`, `audit` |

Profiles store keys in plaintext in `~/.config/maxq` with owner-only permissions on Unix. Rotate a key with `maxq-mcp lab renew`. See [agent.md](https://app.maxquery.dev/agent.md) for temporary credentials and audit setup.

Read `maxq://operations` for the local profile's operation reference, including required fields and defaults. The bundled skill includes a reference covering all profiles.

Tool errors include a `hint` and a `retryable` flag. Never retry a fork automatically. If its outcome is uncertain, check the child ID and reuse it for any approved retry.
