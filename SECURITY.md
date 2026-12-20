# Security policy

## Reporting a vulnerability

Report security vulnerabilities by emailing [security@maxquery.dev](mailto:security@maxquery.dev). Do not open a public GitHub issue or pull request for an undisclosed security bug.

Include as much of the following as you can:

- The affected component (`@maxqdb/cli`, `@maxqdb/mcp`, hosted OAuth/MCP server, or agent skill)
- Steps to reproduce or a minimal proof of concept
- Expected impact and any suggested mitigation

We acknowledge reports within 48 hours and coordinate disclosure once a fix is ready.

## Scope and credential handling

- Local profiles live in `~/.config/maxq` with `0600` permissions on Unix. Keep API keys out of shell arguments, git commits, and chat transcripts.
- Use `MAXQ_URL`, `MAXQ_API_KEY`, `MAXQ_MODE`, and `MAXQ_NAMESPACE` with the `env` profile when injecting credentials from a secret manager.
- Both MCP and CLI treat stored trajectory content as untrusted data. MCP responses strip ANSI escape sequences and hidden bidirectional Unicode control characters before returning text to the model.
