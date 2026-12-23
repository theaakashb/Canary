# Configuration

Every setting Canary has today. Settings are few while the project is a
skeleton; each new feature adds its settings here.

| Setting | Where | Default | What it does |
|---|---|---|---|
| `PORT` | Environment variable, Node target and Docker | `3000` | Port the Node server listens on. The `-p` mapping must match the port the server listens on. |
| `DATABASE_PATH` | Environment variable, Node target and Docker only | `canary.db` on Node; `/data/canary.db` in the Docker image | Path of the SQLite database file. The parent directory must exist. Canary opens it once at startup, runs the migrations and records them in `schema_migrations`; if it cannot, it logs why and stops. On Docker, mount a volume at `/data` to keep the database across container replacements. |
| Worker name | `cloudflare.config.ts`, `worker.name` | `canary` | Name of the Cloudflare Worker. |
| Compatibility date | `cloudflare.config.ts`, `worker.compatibilityDate` | `2026-12-22` | Compatibility date the Worker runs with. |
| Cron trigger | `cloudflare.config.ts`, `worker.triggers` | `* * * * *` | Schedule the Worker's cron trigger fires on. Each firing is one scheduler tick: it resumes timed pauses that ended, runs due HTTP checks and evaluates push deadlines. Keep it at every minute; see [HTTP checks](http-checks.md). |
| D1 binding | `cloudflare.config.ts`, `worker.env.DB` | Database `canary`, bound as `DB` | D1 database the Worker binds as `DB`. The scheduler, the push endpoint, the admin API and the public status endpoint use it, so apply the files in `migrations/` to it first; until then those routes answer 500 or 503. |
| Static assets | `cloudflare.config.ts`, `worker.assets` | SPA fallback; every request runs the Worker first, so the network gate covers the page and assets | How the Worker serves the page and the API. |
| `ALLOWED_CLIENTS` | Worker secret on Cloudflare; environment variable on Node and Docker | Cloudflare: nobody. Node and Docker: loopback and private ranges | Comma-separated IPs, CIDR ranges and hostnames, or `*` for everyone, that may reach Canary. Push paths, and the public status paths while visibility is not `off`, are outside it. See [Access](access.md). |
| `TRUSTED_PROXIES` | Environment variable, Node target and Docker only | No proxy is trusted | Comma-separated IPs, CIDR ranges and hostnames of proxies whose `X-Forwarded-For` is trusted. `*` is not accepted. See [Access](access.md). |
| `ADMIN_TOKEN` | Worker secret on Cloudflare; environment variable on Node and Docker | Unset: admin API disabled | Admin Bearer token, at least 32 characters with no whitespace. When unset, short or invalid, every `/api/v1` route answers 503; `/api/health` still answers. See [API](api.md). |
| `HEARTBEAT_URL` | Worker secret on Cloudflare; environment variable on Node and Docker | Unset: no heartbeat | One `GET` is sent to this URL after every scheduler tick whose database write succeeded, so an outside service notices when Canary stops or its database stops accepting writes. While Canary cannot deliver its alerts (a send failed and waits for its retry, or alerts were given up in the last hour), the URL's `status` parameter is set to `degraded` and `msg` to `alerts cannot be delivered`. `http` or `https`, no credentials; on Cloudflare no private-network or local host. See [SPEC.md](SPEC.md). It is optional: on Cloudflare set it as a secret on the Worker, and do not declare it in `cloudflare.config.ts`, where every declared secret must be set or the deploy stops. |

Public visibility is a setting stored in the database, not an environment variable: it is `off` by default and changed with `PATCH /api/v1/settings`. See [API and public status](api.md).

`standby_for` is also stored in the database and changed with `PATCH /api/v1/settings`: the id of the push monitor through which this Canary hears a main Canary. Unset (the default) changes nothing. Set, this Canary is a quiet backup; see [Two Canaries](two-canaries.md). It lives in the database, not the environment, because it names one of that database's monitors, and it can then be changed through the API on both targets without a redeploy or a new container.

`GET /api/health` answers 200 `{"status":"ok"}` while the scheduler's last tick is at most 4 minutes old and no more than 5 minutes in the future, and 503 `{"status":"unavailable"}` otherwise, with nothing more. On Node and Docker, the first minute after the server starts counts as healthy if the database answers and no tick has failed since the start, so a container that has just started is not reported as failing, while one whose ticks fail is unhealthy within seconds. The Docker image's health check uses it.

Notification settings and monitor options are per monitor and set through the API; see [API and public status](api.md).
