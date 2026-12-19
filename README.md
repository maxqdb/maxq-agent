<h1><img src="./wordmark.svg" width="94" alt="MaxQ" align="middle"> <samp>/ agents</samp></h1>

Give your agent read access to trajectories in MaxQ.

## connect

Add this URL to your MCP client as a Streamable HTTP server.

```text
https://mcp.maxquery.dev/mcp
```

Sign in, approve access, then try this prompt.

> Check MaxQ stats. Find up to five failed runs. Replay the first one and show me the step where it failed. If the cause is unclear, tell me what’s missing.

A successful `stats` call confirms access, even with zero runs.

## other ways to work

| Interface | Start here |
| --- | --- |
| [CLI](cli/README.md) | Inspect runs from the terminal or pipe JSON into scripts |
| [Local MCP](mcp/README.md) | Use stdio for local profiles, forks or audit access |
| [Skill](skills/maxq/SKILL.md) | Give an agent the investigation guide |
| [agent.md](https://app.maxquery.dev/agent.md) | Let an agent walk you through setup |

## discover operations

With a CLI profile named `lab`, inspect a command without making an API request.

```sh
maxq-agent lab help
maxq-agent lab schema search
```

Local MCP clients can read `maxq://operations`. Both interfaces show only the operations available to the profile.

[All operations](skills/maxq/references/operations.md) · [Shell completions](cli/README.md#completion)

## develop locally

Use Node.js 22.22.2+, 24.15+ or 26+ and npm. Tests run without a MaxQ account.

```sh
npm ci --ignore-scripts
npm test
npm run build
```

Both packages are written to `dist/`. Run `npm run generate` after changing an operation schema.

## server verification

The server contract runs every operation through both clients against a real server on a temporary local store:

```sh
MAXQ_SERVER_BIN=/path/to/maxq-server npm test
```

Set `MAXQ_REQUIRE_SERVER=1` in release checks so a missing binary fails instead of skipping. Run the contract against the server build that production serves before every release: it is the check that catches an operation calling a route the server no longer has.
