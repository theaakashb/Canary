# Canary documentation

Guides for people who run Canary themselves. You create and change monitors in
the dashboard or through the API, or import them from
[Uptime Kuma](import.md). Start with [First steps](first-steps.md).

## Choosing Docker or Cloudflare

| | Docker (Node) | Cloudflare Free |
|---|---|---|
| Where it runs | One container on a machine you keep on | A Worker with D1 and a cron trigger |
| Checks as often as | Every 10 seconds | Every 60 seconds |
| Pull checks | No fixed budget; limited by the host (not measured) | At most 40 a minute, and 50 results a minute with pushes |
| Private addresses (home network) | Yes | No |
| Self-signed certificates | Yes, per monitor (`ignore_tls`) | No; always verified |
| Warning before a certificate expires | Yes, from 14 days before | No; a Worker cannot read the date |
| Cost | Your machine and electricity | Cloudflare Free plan, with D1 daily row limits |
| Who keeps it running | You: the machine and Docker must stay on | Cloudflare: the cron trigger runs every minute |
| HTTPS | Not included; use a reverse proxy | Included on `workers.dev` and custom domains |
| Database | SQLite file in a local folder | D1, created by the deploy command |

## Guides

- [Docker](docker.md): start the published image, run it with Compose, check where the image came from, data folder and backup, update and go back, HTTPS with a reverse proxy, build the image yourself, next to Uptime Kuma.
- [Cloudflare](cloudflare.md): from an empty account to a working site, and the secrets to set first.
- [First steps with the API](first-steps.md): create a web monitor, a push monitor, a self-signed monitor, and an alert destination with a test alert.
- [Alerts](alerts.md): Telegram, webhook, Discord, Slack, ntfy, Gotify and email setup, what sends an alert, testing, and what to check when nothing arrives.
- [Configuration](configuration.md): every setting.
- [Access](access.md): restrict who can reach Canary by network, proxies, tunnels and Cloudflare Access.
- [API and public status](api.md): admin token, session cookie, monitor endpoints, limits, pausing and public visibility.
- [Push checks](push.md): push heartbeats, sub-checks, TTL and limits.
- [HTTP checks](http-checks.md): how pull monitors are checked and scheduled.
- [Port checks](port-checks.md): check that a port on a host accepts connections.
- [Your own agent](agents.md): have Hermes or another AI agent look into an outage.
- [Two Canaries](two-canaries.md): two Canaries that watch each other, and a quiet backup that alerts only while the main one cannot.
- [Deploying to Cloudflare from GitHub](deploy.md): deploy `main` and branch Previews from GitHub with Workers Builds.
- [Importing from Uptime Kuma](import.md): export `kuma.db` safely, preview monitors, secrets and push tokens, Watchdog pairs, retry and limits.
- [Checking a change in the running app](verify.md): for contributors. Start a throwaway Canary and walk through what people see.
- [Specification](SPEC.md): the v1 design reference, not a user guide.
