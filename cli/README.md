# maxq / cli

Search failed runs, inspect a step, or count outcomes from the terminal.

[Profiles](#profiles) · [Completion](#completion) · [Errors](#errors)

## install

Run from the repository root with Node.js 22.22.2+, 24.15+ or 26+.

```sh
npm ci --ignore-scripts
npm run build -- cli
npm install -g --ignore-scripts ./dist/maxqdb-cli-0.2.0.tgz
```

## find a failed run

Create a read key in [Keys](https://app.maxquery.dev/keys). Replace `my-corpus` with its corpus and enter the key at the hidden prompt. `lab` names the local profile.

```sh
maxq-agent connect lab https://api.maxquery.dev read my-corpus
```

```sh
maxq-agent lab stats
maxq-agent lab search '{"status":"Failed","limit":5}'
```

Copy a run ID from the results. Replace `RUN_ID` below to see the step outline and then the first step.

```sh
maxq-agent lab replay '{"run":"RUN_ID"}'
maxq-agent lab replay '{"run":"RUN_ID","step":0}'
```

## scripts

Operations write JSON to stdout. Errors go to stderr and exit with status 1.

```sh
maxq-agent lab query '{"limit":0,"group":"status"}'
maxq-agent lab schema
```

The first command counts runs by status. The second prints the input schema for every operation available to the profile.

## profiles

The CLI and local MCP server share plaintext profiles in `~/.config/maxq` with owner-only permissions on Unix. Replace a key with `maxq-agent lab renew`.

To avoid saving a profile, inject `MAXQ_URL`, `MAXQ_API_KEY`, `MAXQ_MODE` and `MAXQ_NAMESPACE` through your secret manager. Use `maxq-agent env stats` for a read or write key. For audit access, omit `MAXQ_NAMESPACE` and run `maxq-agent env usage`.

Run `maxq-agent skill` to print the bundled agent instructions. See [agent.md](https://app.maxquery.dev/agent.md) for setup.

## discover operations

`maxq-agent profiles` lists saved profile names. Inspect the available operations and their inputs without making an API request.

```sh
maxq-agent lab help
maxq-agent lab help search
maxq-agent lab schema search
maxq-agent lab skill
```

The last command prints the guide and the operation reference for this profile. After changing an operation schema, run `npm run generate` to refresh the bundled reference.

## completion

Add the line for your shell to its startup file. In Zsh, load completion after `compinit`.

| Shell | Setup |
| --- | --- |
| Bash | `source <(maxq-agent completion bash)` |
| Zsh | `source <(maxq-agent completion zsh)` |
| Fish | `maxq-agent completion fish \| source` |

## errors

Read `hint` for the next step. A transient read failure can set `retryable` to `true`. Never retry a fork automatically. If its outcome is uncertain, check the child ID before trying again and reuse the same `child_run_id`.
