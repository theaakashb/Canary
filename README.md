# Canary

Canary is a small uptime monitor. It checks HTTP endpoints and accepts push
heartbeats, records each monitor as `up`, `degraded` or `down`, and keeps
uptime as three separate shares instead of one score.

**Status: early. Canary is not usable yet.** The repository holds the project
skeleton. The API answers a health check and serves a placeholder page. There
are no monitors, checks, alerts or user interface yet.

## Two targets

Canary runs on either of two targets, from one codebase:

- **Cloudflare Free** — a Worker with D1 and a cron trigger. Nothing to keep
  running. It cannot reach hosts on a private network, and it has limits: 40
  pull checks a minute and a daily D1 write budget (about 50 monitors at one
  check a minute).
- **Docker / local** — one Node 24 container with SQLite. It can reach hosts on
  a private network, pull checks as often as every 10 seconds, and is limited
  only by the host.

The full comparison, limits and design are in [docs/SPEC.md](docs/SPEC.md).

## Run it locally

Requirements: Node.js 24 (the tested version is 24.22.1) and npm.

Install dependencies:

```sh
npm ci
```

Start the Cloudflare target locally with `cf dev`:

```sh
npm run dev
```

It serves the page and API at http://localhost:5173. Check the API:

```sh
curl http://localhost:5173/api/health
```

To run the Node target instead:

```sh
npm run build
npm start
```

It listens on port 3000 by default and serves the same page and API:

```sh
curl http://localhost:3000/api/health
```

Set `PORT` to change the port, for example `PORT=8080 npm start`.

## Guides

- [Documentation index](docs/README.md) — guides, and which ones are planned
- [Configuration](docs/configuration.md) — every setting that exists today
- [Specification](docs/SPEC.md) — the v1 design reference

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
