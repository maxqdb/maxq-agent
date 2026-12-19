# MaxQ agent tools

The MCP server and CLI run locally. Both use the same API client and profile directory. The skill is a standalone Markdown file.

Use a supported Node release (see package.json) and npm. Build only the desired archive from the repository root.

| Component | Build | Install |
| --- | --- | --- |
| MCP | `npm run build -- mcp` | `npm install -g --ignore-scripts ./dist/maxqdb-mcp-VERSION.tgz` |
| CLI | `npm run build -- cli` | `npm install -g --ignore-scripts ./dist/maxqdb-cli-VERSION.tgz` |
| Skill | None | Copy `skills/maxq` into your client's skills directory, or run `maxq-agent skill`. Preserve any local changes. |

## Connect

Use the API origin from your dashboard and a scoped key from Keys. Replace the uppercase placeholders. Enter the key at the hidden terminal prompt.

```sh
maxq-mcp connect PROFILE API_ORIGIN read NAMESPACE
```

Register the absolute path to `maxq-mcp` with the single argument `PROFILE` as a stdio server. For Codex you can append `codex` to the connect command for automatic registration. Call `stats` through the client to verify access. The server also provides the skill at `maxq://guide`.

With the CLI alone, use `maxq-agent connect PROFILE API_ORIGIN read NAMESPACE`, then `maxq-agent PROFILE stats`. Run `maxq-agent PROFILE schema` to list operations.

Use `write` for branching or `audit` without a namespace for tenant usage and audit logs. A read verifies connectivity and read access only. Profiles store plaintext keys under ~/.config/maxq with owner-only file permissions on Unix. Use `maxq-mcp PROFILE renew` or `maxq-agent PROFILE renew` to replace a key. For secret managers, use profile `env` with MAXQ_API_KEY, MAXQ_URL, MAXQ_MODE and MAXQ_NAMESPACE. Omit the namespace for audit.

## Development

Run `npm ci --ignore-scripts`, then `npm test`. The offline tests always run. The server contract runs every operation through both clients against a real server on a temporary local store:

```sh
MAXQ_SERVER_BIN=/path/to/maxq-server npm test
```

`npm run test:hosted` runs the hosted OAuth and MCP server over HTTP against a stub API, including registration floods and a database left by the previous release. `npm run test:hosted:dashboard` runs the full consent flow through the dashboard. Set `MAXQ_DASHBOARD_DIR` to its directory and `MAXQ_SERVER_BIN` to a matching server build.

Set `MAXQ_REQUIRE_SERVER=1` in release checks so a missing binary fails instead of skipping. Run the contract against the server build that production serves before every release: it is the check that catches an operation calling a route the server no longer has.

The version in the root `package.json` is the release version of both packages. `npm run build` writes it into each archive along with the package README in `cli/` or `mcp/` and the skill. Publish the archives from `dist/`.
