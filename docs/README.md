# Canary documentation

Guides for people who run Canary themselves.

## Guides

- [Configuration](configuration.md) — every setting that exists today.
- [Access](access.md) — restrict who can reach Canary by network.
- [Push checks](push.md) — push heartbeats, sub-checks, TTL and limits.
- [HTTP checks](http-checks.md) — how pull monitors are checked and scheduled.
- [Deploying to Cloudflare](deploy.md) — deploy `main` and branch Previews from GitHub with Workers Builds.
- [Specification](SPEC.md) — the v1 design reference, not a user guide.

## Planned guides

Each guide is written with the feature it covers. None of these exist yet.

| Guide | Covers | Status |
|---|---|---|
| API | Endpoints, admin token, push tokens, session cookie, request formats and public visibility | Planned |
| Alerts | Telegram and JSON webhook notifications | Planned |
| Uptime Kuma import | Importing monitors from `kuma.db` | Planned |
| Deploying to Docker | Running the container in production | Planned |
