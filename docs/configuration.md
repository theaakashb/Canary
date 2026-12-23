# Configuration

Every setting Canary has today. Settings are few while the project is a
skeleton; each new feature adds its settings here.

| Setting | Where | Default | What it does |
|---|---|---|---|
| `PORT` | Environment variable, Node target and Docker | `3000` | Port the Node server listens on. The `-p` mapping must match the port the server listens on. |
| `DATABASE_PATH` | Environment variable, Node target and Docker only | `canary.db` on Node; `/data/canary.db` in the Docker image | Path of the SQLite database file. The parent directory must exist. On Docker, mount a volume at `/data` to keep the database across container replacements. Canary stops at startup if it cannot open it. |
| Worker name | `cloudflare.config.ts`, `worker.name` | `canary` | Name of the Cloudflare Worker. |
| Compatibility date | `cloudflare.config.ts`, `worker.compatibilityDate` | `2026-12-22` | Compatibility date the Worker runs with. |
| Cron trigger | `cloudflare.config.ts`, `worker.triggers` | `* * * * *` | Schedule the Worker's cron trigger fires on. Each firing is one scheduler tick: it runs due HTTP checks and evaluates push deadlines. Keep it at every minute; see [HTTP checks](http-checks.md). |
| D1 binding | `cloudflare.config.ts`, `worker.env.DB` | Database `canary`, bound as `DB` | D1 database the Worker binds as `DB`. Apply the files in `migrations/` to it before the first tick. |
| Static assets | `cloudflare.config.ts`, `worker.assets` | SPA fallback; every request runs the Worker first, so the network gate covers the page and assets | How the Worker serves the page and the API. |
| `ALLOWED_CLIENTS` | Worker secret on Cloudflare; environment variable on Node and Docker | Cloudflare: nobody. Node and Docker: loopback and private ranges | Comma-separated IPs, CIDR ranges and hostnames, or `*` for everyone, that may reach Canary. Push paths are always outside it. See [Access](access.md). |
| `TRUSTED_PROXIES` | Environment variable, Node target and Docker only | No proxy is trusted | Comma-separated IPs, CIDR ranges and hostnames of proxies whose `X-Forwarded-For` is trusted. `*` is not accepted. See [Access](access.md). |
| `HEARTBEAT_URL` | Worker secret on Cloudflare; environment variable on Node and Docker | Unset: no heartbeat | One `GET` is sent to this URL after every scheduler tick whose database write succeeded, so an outside service notices when Canary stops or its database stops accepting writes. `http` or `https`, no credentials; on Cloudflare no private-network or local host. See [SPEC.md](SPEC.md). It is optional: on Cloudflare set it as a secret on the Worker, and do not declare it in `cloudflare.config.ts`, where every declared secret must be set or the deploy stops. |

Not set yet: Canary has no admin token, no monitor options and no notification
settings. Those arrive with their features, and their guides will document
them.
