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

The server describes its own tools (`shared/ask.mjs`). Do not copy their names, parameters or texts into this repository. The tests use invented ones. The one exception is `preparing()`: four tools with short descriptions of their own, which a client gets until the server has sent its list. Keep their names and parameters in step with the server.

When you have a local `maxq-server` binary available, run the end-to-end server contract:

```sh
MAXQ_SERVER_BIN=/path/to/maxq-server npm test
```

## Pull requests

- Keep changes focused and add a test covering new or fixed behavior.
- Never commit API keys, `.env` files, or private session logs.
- Run `npm test` and `npm run build` locally before opening a pull request.

## License

By contributing to this repository, you agree that your contributions will be licensed under the [MIT License](LICENSE).
