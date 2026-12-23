# Configuration

Every setting Canary has today. Settings are few while the project is a
skeleton; each new feature adds its settings here.

| Setting | Where | Default | What it does |
|---|---|---|---|
| `PORT` | Environment variable, Node target and Docker | `3000` | Port the Node server listens on. The `-p` mapping must match the port the server listens on. |
| Worker name | `cloudflare.config.ts`, `worker.name` | `canary` | Name of the Cloudflare Worker. |
| Compatibility date | `cloudflare.config.ts`, `worker.compatibilityDate` | `2026-12-22` | Compatibility date the Worker runs with. |
| Cron trigger | `cloudflare.config.ts`, `worker.triggers` | `* * * * *` | Schedule the Worker's cron trigger fires on. The trigger fires but does nothing yet. |
| D1 binding | `cloudflare.config.ts`, `worker.env.DB` | Database `canary`, bound as `DB` | D1 database the Worker binds as `DB`. Migrations live under `migrations/`. |
| Static assets | `cloudflare.config.ts`, `worker.assets` | SPA fallback; every request runs the Worker first, so the network gate covers the page and assets | How the Worker serves the page and the API. |
| `ALLOWED_CLIENTS` | Worker secret on Cloudflare; environment variable on Node and Docker | Cloudflare: nobody. Node and Docker: loopback and private ranges | Comma-separated IPs, CIDR ranges and hostnames, or `*` for everyone, that may reach Canary. Push paths, and the public status paths while visibility is not `off`, are outside it. See [Access](access.md). |
| `TRUSTED_PROXIES` | Environment variable, Node target and Docker only | No proxy is trusted | Comma-separated IPs, CIDR ranges and hostnames of proxies whose `X-Forwarded-For` is trusted. `*` is not accepted. See [Access](access.md). |
| `ADMIN_TOKEN` | Worker secret on Cloudflare; environment variable on Node and Docker | Unset: admin API disabled | Admin Bearer token, at least 32 characters with no whitespace. When unset, short or invalid, every `/api/v1` route answers 503; `/api/health` still answers. See [API](api.md). |
| `DATABASE_PATH` | Environment variable, Node target and Docker | `canary.db` (Docker: `/data/canary.db`) | SQLite database file for the Node target. Migrations run at startup and are recorded in `schema_migrations`. |

Public visibility is a setting stored in the database, not an environment variable: it is `off` by default and changed with `PATCH /api/v1/settings`. See [API and public status](api.md).

Notification settings and monitor options are per monitor and set through the API; see [API and public status](api.md).
