# Canary

Canary is a small uptime monitor. It checks web addresses and ports and listens for
reports from your jobs. Each monitor is `up`, `degraded` or `down`, and uptime
is kept as those three shares, never folded into one score.

**Status: early.** The dashboard, HTTP and port checks, push monitors, maintenance
windows, Telegram, webhook, Discord, Slack, ntfy, Gotify and email alerts, the Uptime Kuma import page and a public
status page work. Numbered versions are on the
[Releases](https://github.com/theaakashb/Canary/releases) page.

## Start it with Docker

```sh
docker run -d --name canary --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v canary-data:/data \
  -e ADMIN_TOKEN="$(openssl rand -hex 32)" \
  ghcr.io/theaakashb/canary:0.1.0
```

Open http://127.0.0.1:3000 on the same machine and sign in with the token that
`docker exec canary printenv ADMIN_TOKEN` prints. The image runs on 64-bit
Intel/AMD and 64-bit ARM. To keep Canary running, with backups and updates,
follow [Running with Docker](docs/docker.md).

## Coming from Uptime Kuma

- **Import your monitors.** Canary reads your `kuma.db` (version 1 or 2) or a
  version 1 JSON backup in the browser and shows what it can take over before
  it creates anything. Web, keyword, JSON, port and push monitors come over,
  with their Telegram, webhook, Discord, Slack, ntfy, Gotify and email alerts if you
  choose so. Push monitors can keep their tokens. The history does not come over. See
  [Importing from Uptime Kuma](docs/import.md).
- **Use the API.** You can create, change, pause and delete monitors with one
  admin token. See [API](docs/api.md).
- **Choose the history on the public page.** Its uptime figures cover 7, 30 or
  90 days, or everything Canary has stored, up to a year. See
  [History length](docs/api.md#history-length).
- **See how long an outage was.** The alert for a recovery says it, for example
  "4 min after it went down". See [Alerts](docs/alerts.md#what-sends-an-alert).

## Two targets

One codebase runs on either target:

- **Cloudflare Free:** a Worker with D1 and a cron trigger, with nothing for
  you to keep running. It cannot reach hosts on a private network. It allows
  50 results a minute, at most 40 of them HTTP checks, and D1 has a daily
  write budget.
- **Docker / local:** one Node 24 container with SQLite. It can reach hosts on
  a private network and check as often as every 10 seconds. The host is the
  only limit.

Both run the same dashboard, checks, push endpoint, alerts and admin API.
[docs/README.md](docs/README.md) compares them; the limits and design are in
[docs/SPEC.md](docs/SPEC.md).

## Run it from the source

You need npm and Node.js 24.11 or later in the 24 line (tested on 24.22.1).

```sh
git clone https://github.com/theaakashb/Canary.git
cd Canary
npm ci
```

Start the Cloudflare target with `cf dev`. It refuses every client until
`ALLOWED_CLIENTS` is set, so allow your own machine:

```sh
ALLOWED_CLIENTS=127.0.0.1 npm run dev
```

The page and API are at http://localhost:5173. The health check answers
`{"status":"unavailable"}` there, because no cron tick runs under `cf dev`; on
the Node target below it answers `{"status":"ok"}`:

```sh
curl http://localhost:5173/api/health
```

Or run the Node target, on port 3000 (`PORT=8080 npm start` changes it):

```sh
npm run build
export ADMIN_TOKEN="$(openssl rand -hex 32)"
npm start
```

```sh
curl http://localhost:3000/api/health
```

The admin API answers 503 `admin_disabled` until `ADMIN_TOKEN` is set to at
least 32 characters; see [First steps](docs/first-steps.md). For Docker, see
[docs/docker.md](docs/docker.md).

## Guides

- [Documentation index](docs/README.md): every guide, and Docker or Cloudflare side by side
- [Running with Docker](docs/docker.md): run, back up and update the container
- [Running on Cloudflare](docs/cloudflare.md): from an empty account to a working site
- [First steps](docs/first-steps.md): create monitors and an alert destination
- [Configuration](docs/configuration.md): every setting
- [Access](docs/access.md): who can reach Canary, by network
- [API and public status](docs/api.md): admin token, endpoints, limits and public visibility
- [Push checks](docs/push.md): push heartbeats, sub-checks, TTL and limits
- [HTTP checks](docs/http-checks.md): how web monitors are checked and scheduled
- [Your own agent](docs/agents.md): have Hermes or another AI agent look into an outage
- [Specification](docs/SPEC.md): the v1 design reference

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). The bundled fonts in `public/status/fonts/` keep their own
license, the SIL Open Font License.
