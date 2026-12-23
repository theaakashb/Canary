# Contributing

## Setup

Requirements: Node.js 24.11 or later in the 24 line (the repo targets
`24.22.1`) and npm.

```sh
npm ci
```

`make install` runs the same command.

## Checks

Every change must pass these three checks at the repo root:

```sh
make lint
make typecheck
make test
```

- `make lint` runs ESLint with the TypeScript rules.
- `make typecheck` generates Worker types from `cloudflare.config.ts` and runs `tsc --noEmit` for the server and client code.
- `make test` runs the `node --test` suite.

CI runs the same three commands, builds both targets, smoke tests the health route and page under Node and `cf dev`, builds the Docker image and checks the container's health route, and scans the full Git history for secrets.

## Documentation

A pull request that changes behaviour updates the guide that covers it, in the
same pull request. If the feature has no guide yet, add one under `docs/` and
move its row in `docs/README.md` from the planned guides table to the guides
list. Add every new setting to `docs/configuration.md`. If a design decision
changes, update `docs/SPEC.md`.

## Running locally

Cloudflare target (Worker, static assets, D1 binding and cron trigger):

```sh
ALLOWED_CLIENTS=127.0.0.1 npm run dev
```

The Vite SPA and the Hono app are served together at http://localhost:5173. `GET /api/health` returns `{"status":"ok"}`.

The Cloudflare target refuses every client until `ALLOWED_CLIENTS` is set, so the command above allows loopback; use your own list there, or put the value in an untracked `.dev.vars` file. The Node target allows loopback and private addresses by default. See [docs/access.md](docs/access.md).

Node target:

```sh
npm run build
npm start
```

The Node server listens on `PORT` (default `3000`) and serves the built SPA from `dist/client` and the Hono app from `dist-node`.

Docker:

```sh
docker build -t canary .
docker run --rm -p 3000:3000 canary
```

## Build

```sh
npm run build
```

- `npm run build:cloudflare` runs `cf build` and writes the Cloudflare build output under `.cloudflare/output`.
- `npm run build:node` builds the SPA to `dist/client` and compiles the Node server to `dist-node`.

No build or check deploys anything or needs credentials. `npm run deploy:production` and `npm run deploy:preview` do; they are for Cloudflare Workers Builds, see [docs/deploy.md](docs/deploy.md).
