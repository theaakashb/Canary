# Canary

Canary is planned as a small uptime monitor. The v1 design is for it to check
HTTP endpoints and accept push heartbeats, record each monitor as `up`,
`degraded` or `down`, and keep uptime as three separate shares instead of one
score.

**Status: early. Canary is not usable yet.** The admin API can create and
manage monitors, pause them, and set public visibility, and a read-only public
status endpoint exists. The scheduler runs HTTP checks and push deadlines.
Alerts and the user interface are not built yet.

## Two targets (planned)

The v1 design is for Canary to run on either of two targets, from one codebase:

- **Cloudflare Free** — a Worker with D1 and a cron trigger. Nothing to keep
  running. It cannot reach hosts on a private network, and it has limits: a
  planned budget of 50 results a minute, of which at most 40 can be HTTP
  checks, and a daily D1 write budget.
- **Docker / local** — one Node 24 container with SQLite. It can reach hosts on
  a private network, pull checks as often as every 10 seconds, and is limited
  only by the host.

Both targets run the scheduler and HTTP checks, but there is no API or UI to
create monitors yet. The full comparison, limits and design are
in [docs/SPEC.md](docs/SPEC.md).

## Run it locally

Requirements: Node.js 24.11 or later in the 24 line (the tested version is
24.22.1) and npm.

Clone the repository and install dependencies:

```sh
git clone https://github.com/theaakashb/Canary.git
cd Canary
npm ci
```

Start the Cloudflare target locally with `cf dev`. It refuses every client
until `ALLOWED_CLIENTS` is set, so allow your own machine:

```sh
ALLOWED_CLIENTS=127.0.0.1 npm run dev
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

Docker commands are in [CONTRIBUTING.md](CONTRIBUTING.md#running-locally).

## Guides

- [Documentation index](docs/README.md) — guides, and which ones are planned
- [Configuration](docs/configuration.md) — every setting that exists today
- [Access](docs/access.md) — who can reach Canary, by network
- [API and public status](docs/api.md) — admin token, endpoints, limits and public visibility
- [Push checks](docs/push.md) — push heartbeats, sub-checks, TTL and limits
- [HTTP checks](docs/http-checks.md) — how pull monitors are checked and scheduled
- [Specification](docs/SPEC.md) — the v1 design reference

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
