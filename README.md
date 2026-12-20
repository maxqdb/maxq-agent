<img src="./wordmark.svg" width="84" alt="MaxQ">

# MaxQ MCP server and CLI

Query, inspect, and fork AI agent trajectories stored in MaxQ over MCP or from the command line.

## Hosted MCP

Connect Antigravity, Claude Code, Cursor, Codex, VS Code, ChatGPT, or any MCP client that supports OAuth 2.1 over Streamable HTTP.

```text
https://mcp.maxquery.dev/mcp
```

Sign in, approve read access to your account or a single project, and try this prompt.

> Check MaxQ stats. Replay the first failed run you find. Where did it go wrong?

A successful `stats` call confirms access, even with zero runs.

## Local MCP

Use `@maxqdb/mcp` over stdio for clients without OAuth, write profiles with `fork`, or tenant `audit` and `usage` access. Local MCP clients also expose `maxq://guide`, `maxq://operations`, and `maxq://runs/{run}`.

See [Local MCP setup](mcp/README.md).

## CLI

Use `@maxqdb/cli` (`maxq-agent`) to script queries, inspect steps, and share saved profiles with the local MCP server. Inspect any saved profile offline before hitting the API.

```sh
maxq-agent lab help
maxq-agent lab schema search
```

Both interfaces show only the operations allowed by the active profile. See [CLI guide](cli/README.md) and [shell completions](cli/README.md#completion).

## Agent skill

The bundled skill in [skills/maxq/SKILL.md](skills/maxq/SKILL.md) teaches agents how to pick the right tool, write query filters, and handle untrusted trajectory text. Hosted and local MCP servers expose it as `skill://maxq/SKILL.md` and `maxq://guide`. The generated parameter reference lives in [skills/maxq/references/operations.md](skills/maxq/references/operations.md).

More setup details live at [agent.md](https://app.maxquery.dev/agent.md).

## Develop locally

Requires Node.js 22.22.2+, 24.15+, or 26+ and npm. Offline contract tests run without a MaxQ account.

```sh
npm ci --ignore-scripts
npm test
npm run build
```

`npm run build` writes the `@maxqdb/cli` and `@maxqdb/mcp` tarballs to `dist/`. After changing an operation schema, run `npm run generate` to refresh the bundled operation reference.

To run the full server contract against a local `maxq-server` binary:

```sh
MAXQ_SERVER_BIN=/path/to/maxq-server npm test
```

`npm run test:hosted` runs the hosted OAuth and MCP server over HTTP against a stub API, including registration floods and a database left by the previous release. `npm run test:hosted:dashboard` runs the full consent flow through the dashboard. Set `MAXQ_DASHBOARD_DIR` to its directory and `MAXQ_SERVER_BIN` to a matching server build.

Set `MAXQ_REQUIRE_SERVER=1` before releases so a missing binary fails the test suite instead of skipping.

## License

Licensed under the [MIT License](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines and [SECURITY.md](SECURITY.md) to report vulnerabilities.
