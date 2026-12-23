# MaxQ MCP server and CLI

Ask questions about AI agent trajectories stored in MaxQ, read them and fork them, over MCP or from the command line.

## Hosted MCP

Connect Antigravity, Claude Code, Cursor, Codex, VS Code, ChatGPT, or any MCP client that supports OAuth 2.1 over Streamable HTTP.

```text
https://mcp.maxquery.dev/mcp
```

Sign in, approve read access to your account or a single project, and try this prompt.

> Count my MaxQ runs by status. Read the first failed one. Where did it go wrong?

## Local MCP

Use `@maxqdb/mcp` over stdio for clients without OAuth, write profiles with `fork`, or tenant `audit` and `usage` access. Local MCP clients also expose `maxq://guide`, `maxq://operations`, and `maxq://runs/{run}`.

See [Local MCP setup](mcp/README.md).

## Two sets of tools

Some MaxQ servers describe read-only tools of their own, among them `sql`, and answer with finished text. The clients show these tools as the server describes them and leave out the older read tools, because a short list is quicker to choose from. Set `MAXQ_ALL_TOOLS=1` for the local MCP server to have both. `fork` and `usage` stay.

The server's own tools do not show runs that were ingested as token batches, or text that was stored only as byte tokens. The older tools and `maxq-agent` read both.

With other servers, and for a hosted connection to an account with several projects, you get `stats`, `search`, `query`, `replay` and `model_input` as before.

## CLI

If your server has tools of its own, use them from `@maxqdb/cli` with `maxq`:

```sh
maxq help
maxq sql "SELECT status, count(*) FROM runs GROUP BY status"
maxq sql "SELECT run_id, steps FROM runs" --save-to runs.csv
```

Its second command, `maxq-agent`, works with every server. Use it to script queries, inspect steps, and share saved profiles with the local MCP server. Inspect any saved profile offline before hitting the API.

```sh
maxq-agent lab help
maxq-agent lab schema search
```

Both interfaces show only the operations allowed by the active profile. See [CLI guide](cli/README.md) and [shell completions](cli/README.md#completion).

## Agent skill

The bundled skill in [skills/maxq/SKILL.md](skills/maxq/SKILL.md) teaches agents how to pick the right tool, write query filters, and handle untrusted trajectory text. Hosted and local MCP servers expose it as `skill://maxq/SKILL.md` and `maxq://guide`.

More setup details live at [agent.md](https://app.maxquery.dev/agent.md).

## Develop locally

Requires Node.js 22.22.2+, 24.15+, or 26+ and npm. Offline contract tests run without a MaxQ account.

```sh
npm ci --ignore-scripts
npm test
npm run build
```

`npm run build` writes the `@maxqdb/cli` and `@maxqdb/mcp` tarballs to `dist/`.

To run the full server contract against a local `maxq-server` binary:

```sh
MAXQ_SERVER_BIN=/path/to/maxq-server npm test
```

`npm run test:hosted` runs the hosted OAuth and MCP server over HTTP against a stub API, including registration floods and a database left by the previous release. `npm run test:hosted:dashboard` runs the full consent flow through the dashboard. Set `MAXQ_DASHBOARD_DIR` to its directory and `MAXQ_SERVER_BIN` to a matching server build.

Set `MAXQ_REQUIRE_SERVER=1` before releases so a missing binary fails the test suite instead of skipping.

## License

Licensed under the [MIT License](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines and [SECURITY.md](SECURITY.md) to report vulnerabilities.
