# Contributing

## Setup

You need npm and Node.js 24.11 or later in the 24 line (the repo targets
`24.22.1`).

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

CI runs the same three commands, with the tests split into groups that run side by side. `TEST_SHARD=1/4 make test` runs the first of four groups. CI also builds both targets, smoke tests the health route and page under Node and `cf dev`, builds the Docker image and checks the running container (`scripts/check-image.sh`), and scans the full Git history for secrets.

If your change is one people can see, also check it in the running app: [docs/verify.md](docs/verify.md).

## Documentation

A pull request that changes behaviour updates the guide that covers it. If the
feature has no guide yet, add one under `docs/` and list it in
`docs/README.md`. Add every
new setting to `docs/configuration.md`. If a design decision changes, update
`docs/SPEC.md`.

## Running locally

Cloudflare target (Worker, static assets, D1 binding and cron trigger):

```sh
ALLOWED_CLIENTS=127.0.0.1 npm run dev
```

The Vite SPA and the Hono app are served together at http://localhost:5173. `GET /api/health` answers 503 `{"status":"unavailable"}` here, because no cron tick runs under `cf dev`; on the Node target it returns `{"status":"ok"}`.

The Cloudflare target refuses every client until `ALLOWED_CLIENTS` is set. The command above allows loopback; use your own list there, or put the value in an untracked `.dev.vars` file. The Node target allows loopback and private addresses by default. See [docs/access.md](docs/access.md).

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

## Releasing

The release workflow publishes the Docker image and a GitHub release when a
version tag is pushed.

1. In one pull request, set the new version in `package.json` and
   `package-lock.json` (`npm version X.Y.Z --no-git-tag-version`), and in
   `compose.example.yml`, `README.md` and the guides. `make test` fails if one
   of them names another version.
2. Merge it and wait until CI is green on `main`.
3. Tag that commit and push the tag:

   ```sh
   git fetch origin
   git tag vX.Y.Z origin/main
   git push origin vX.Y.Z
   ```

The workflow stops before it publishes if the tag does not match
`package.json`, is not on `main`, is older than another version tag, was
deleted or moved in the meantime, or already has a release. GitHub refuses to
delete or move a version tag, because people rely on a version staying the
same. If a release cannot be finished, publish the next version instead.

GitHub may create a new package as private. If the step "Anyone can pull it"
fails on the first release, make the package public in its settings, then
choose "Re-run failed jobs" on that run. Do it within 7 days: after that the
checked images are gone, and only "Re-run all jobs" builds them again.

A pull request that changes the image or this workflow runs all of it except
the last job, which publishes.

## Build

```sh
npm run build
```

- `npm run build:cloudflare` runs `cf build` and writes the Cloudflare build output under `.cloudflare/output`.
- `npm run build:node` builds the SPA to `dist/client` and compiles the Node server to `dist-node`.

No build or check deploys anything or needs credentials. Only `npm run deploy:production` and `npm run deploy:preview` do; they are for Cloudflare Workers Builds, see [docs/deploy.md](docs/deploy.md).
