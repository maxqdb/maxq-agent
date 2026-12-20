# Contributing

## Prerequisites

- Node.js 22.22.2+, 24.15+, or 26+
- npm

## Setup and verification

Install dependencies without lifecycle scripts and run the test suite and package build:

```sh
npm ci --ignore-scripts
npm test
npm run build
```

If you change any tool schema or description in `shared/operations.mjs`, regenerate the bundled reference before committing:

```sh
npm run generate
```

When you have a local `maxq-server` binary available, run the end-to-end server contract:

```sh
MAXQ_SERVER_BIN=/path/to/maxq-server npm test
```

## Pull requests

- Keep changes focused and add a test covering new or fixed behavior.
- Never commit API keys, `.env` files, or private session logs.
- Run `npm test` and `npm run build` locally before opening a pull request.

## License

By contributing to this repository, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
