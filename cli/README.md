# MaxQ CLI

Search failed runs, inspect individual steps, or count outcomes from the terminal.

## Install

Build and install from the repository root with Node.js 22.22.2+, 24.15+, or 26+.

```sh
npm ci --ignore-scripts
npm run build -- cli
npm install -g --ignore-scripts ./dist/maxqdb-cli-0.2.0.tgz
```

This installs two commands. `maxq` asks the tools that some servers describe themselves. `maxq-agent` manages profiles and has operations that work with every server.

## Connect

Create a read key in [Keys](https://app.maxquery.dev/keys). Replace `my-corpus` with your corpus name and enter the key at the hidden prompt. `lab` names the local profile.

```sh
maxq-agent connect lab https://api.maxquery.dev read my-corpus
```

## Ask

```sh
maxq help
maxq sql "SELECT status, count(*) FROM runs GROUP BY status"
maxq sql --help
maxq read RUN_ID
maxq sql "SELECT run_id, steps FROM runs" --save-to runs.csv
```

The commands, their flags and their help come from the server. The first required parameter needs no name, the others are flags. Answers are plain text on stdout. Errors go to stderr with exit status 1. `--save-to` writes every row to a `.json`, `.jsonl`, `.csv` or `.txt` file and prints only the first rows.

`maxq` uses the profile in `MAXQ_PROFILE`, else the `MAXQ_URL` variables described below, else your only saved profile. `maxq-agent lab sql "SELECT 1"` does the same for a named profile.

If the server has no such tools, `maxq` says so. Use the operations below. They also read runs ingested as token batches and text stored only as byte tokens, which the server's own tools do not show.

## Find a failed run

```sh
maxq-agent lab stats
maxq-agent lab search '{"status":"Failed","limit":5}'
```

A run with status `Unknown` has no known outcome. A search for `Failed` leaves it out, but some may have failed: search for `Unknown` too.

Copy a run ID from the results and replace `RUN_ID` below to print the step outline, then the first step.

```sh
maxq-agent lab replay '{"run":"RUN_ID"}'
maxq-agent lab replay '{"run":"RUN_ID","step":0}'
```

## Scripts

Operations write JSON to stdout. Errors write JSON to stderr and exit with status 1. After either, the last line of stderr is `tokens remaining: X`, an estimate of how much of that answer was left out (`0` = complete, `X+` = at least X). Pipes from stdout still receive only JSON.

```sh
maxq-agent lab query '{"limit":0,"group":"status"}'
maxq-agent lab schema
```

The first command counts runs by status. The second prints the JSON Schema for every operation available to the profile.

## Profiles

The CLI and local MCP server share plaintext profiles in `~/.config/maxq` with owner-only permissions (`0600`) on Unix. Rotate a key with `maxq-agent lab renew`.

To run without saving a profile on disk, inject `MAXQ_URL`, `MAXQ_API_KEY`, `MAXQ_MODE`, and `MAXQ_NAMESPACE` from your secret manager. Run `maxq-agent env stats` for read or write keys. For audit keys, omit `MAXQ_NAMESPACE` and run `maxq-agent env usage`.

Run `maxq-agent skill` to print the bundled agent guide. See [agent.md](https://app.maxquery.dev/agent.md) for setup details.

## Discover operations

`maxq-agent profiles` lists saved profile names. Inspect available operations and input schemas offline without calling the API.

```sh
maxq-agent lab help
maxq-agent lab help search
maxq-agent lab schema search
maxq-agent lab skill
```

`maxq-agent lab skill` prints the agent guide followed by the operation reference scoped to that profile.

## Completion

Add the line for your shell to its startup file. In Zsh, load completion after `compinit`.

| Shell | Setup |
| --- | --- |
| Bash | `source <(maxq-agent completion bash)` |
| Zsh | `source <(maxq-agent completion zsh)` |
| Fish | `maxq-agent completion fish \| source` |

## Errors

Read `hint` for the recovery step. Transient read failures set `retryable` to `true`. Never retry `fork` automatically. If a fork outcome is uncertain, check for the child run ID first and reuse the same `child_run_id` for any manual retry.
