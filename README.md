<img src="./wordmark.svg" width="84" alt="MaxQ">

Connect your agent to MaxQ over Streamable HTTP.

```text
https://mcp.maxquery.dev/mcp
```

Sign in and try this prompt.

> Check MaxQ stats. Replay the first failed run you find. Where did it go wrong?

A successful `stats` call confirms access, even with zero runs.

[CLI](cli/README.md) · [Local MCP](mcp/README.md) · [Skill](skills/maxq/SKILL.md) · [agent.md](https://app.maxquery.dev/agent.md)

### discover operations

Inspect a saved CLI profile offline.

```sh
maxq-agent lab help
maxq-agent lab schema search
```

Local MCP clients can read `maxq://operations`. Both interfaces show only the operations available to the profile.

[All operations](skills/maxq/references/operations.md) · [Shell completions](cli/README.md#completion)

### develop locally

Use Node.js 22.22.2+, 24.15+ or 26+ and npm. Tests run without a MaxQ account.

```sh
npm ci --ignore-scripts
npm test
npm run build
```

Both packages are written to `dist/`. Run `npm run generate` after changing an operation schema.

### server verification

Run both clients against a temporary local store.

```sh
MAXQ_SERVER_BIN=/path/to/maxq-server npm test
```

Before each release, test the production server build with `MAXQ_REQUIRE_SERVER=1` so a missing binary fails the check.
