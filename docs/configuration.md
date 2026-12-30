# Configuration

Every setting Canary has. Each new feature adds its settings here.

| Setting | Where | Default | What it does |
|---|---|---|---|
| `PORT` | Environment variable, Node target and Docker | `3000` | Port the Node server listens on. The `-p` mapping must match it. |
| `DATABASE_PATH` | Environment variable, Node target and Docker only | `canary.db` on Node; `/data/canary.db` in the Docker image | Path of the SQLite database file. The parent directory must exist. Canary opens it once at startup, runs the migrations and records them in `schema_migrations`; if it cannot, it logs why and stops. On Docker, mount a volume at `/data` to keep the database when the container is replaced. |
| Worker name | `cloudflare.config.ts`, `WORKER` | `canary` | Name of the Cloudflare Worker. Workers Builds always deploys to the Worker it is connected to, also when that has another name. |
| Compatibility date | `cloudflare.config.ts`, `worker.compatibilityDate` | `2026-12-22` | Compatibility date the Worker runs with. |
| Cron trigger | `cloudflare.config.ts`, `worker.triggers` | `* * * * *` | When the Worker's cron trigger fires. Each firing is one scheduler tick: it resumes timed pauses that ended, runs due HTTP checks and evaluates push deadlines. Keep it at every minute; see [HTTP checks](http-checks.md). |
| D1 binding | `cloudflare.config.ts`, `worker.env.DB` | Database `canary`, bound as `DB` | The D1 database the Worker binds as `DB`. The scheduler, the push endpoint, the admin API and the public status endpoint use it, so apply the files in `migrations/` to it first; until then those routes answer 500 or 503. |
| Static assets | `cloudflare.config.ts`, `worker.assets` | SPA fallback; every request runs the Worker first, so the network gate covers the page and assets | How the Worker serves the page and the API. |
| `ALLOWED_CLIENTS` | Worker secret on Cloudflare; environment variable on Node and Docker | Cloudflare: nobody. Node and Docker: loopback and private ranges | Comma-separated IPs, CIDR ranges and hostnames, or `*` for everyone, that may reach Canary. Push paths, and the public status paths while visibility is not `off`, are outside it. See [Access](access.md). |
| `TRUSTED_PROXIES` | Environment variable, Node target and Docker only | No proxy is trusted | Comma-separated IPs, CIDR ranges and hostnames of proxies whose `X-Forwarded-For` is trusted. `*` is not accepted. See [Access](access.md). |
| `ADMIN_TOKEN` | Worker secret on Cloudflare; environment variable on Node and Docker | Unset: admin API disabled | Admin Bearer token, at least 32 characters with no whitespace. When it is unset, short or invalid, every `/api/v1` route answers 503; `/api/health` still answers. See [API](api.md). |
| `HEARTBEAT_URL` | Worker secret on Cloudflare; environment variable on Node and Docker | Unset: no heartbeat | A URL Canary calls after every tick, so an outside service notices when it stops. See [Self-heartbeat](#self-heartbeat). |
| `SYNC_TOKEN` | Worker secret on Cloudflare; environment variable on Node and Docker | Unset: settings copy off | Lets the main Canary copy its monitors and maintenance windows to the backup. At least 32 characters with no whitespace, the same on both Canaries. It opens only `POST /api/v1/sync`, which stays behind the network gate. See [Two Canaries](two-canaries.md). |
| `SYNC_URL` | Worker secret on Cloudflare; environment variable on Node and Docker, main Canary only | Unset: this Canary never sends copies | The backup's address, set on the main Canary, for example `https://canary.example.com`. `https` only (`http` only for localhost tests), with no path or query. A Canary with `SYNC_URL` set sends copies only to that origin and refuses copies sent to it (409). A Canary without it never sends, and accepts copies when `SYNC_TOKEN` is set. |
| `HOME_ROUTES` | Build variable in Workers Builds (Cloudflare only), as a secret | Unset: no home routes | Devices at home that this Canary may check through Workers VPC: a JSON list of `{"origin", "service"}` entries and one `{"check": true, "service"}` entry. The build reads it, so a change needs a new build. A broken list fails the build. Previews and Docker ignore it. Do not set it for `cf dev`, which would then connect to Cloudflare. See [Let the backup see your home](two-canaries.md#let-the-backup-see-your-home). |
| `PLACEMENT_REGION` | Build variable in Workers Builds (Cloudflare only) | Unset: Cloudflare chooses where each request and each tick runs | A cloud region, such as `aws:us-east-1`, near your D1 database. The Worker then runs near it, scheduled checks and pages alike. The build reads it, so a change needs a new build. A value that is not `aws:`, `gcp:` or `azure:` and a region fails the build. Previews and Docker ignore it. See [Run the checks near your database](cloudflare.md#optional-run-the-checks-near-your-database). |

On Cloudflare, set `HEARTBEAT_URL`, `SYNC_TOKEN` and `SYNC_URL` as Worker
secrets and do not declare them in `cloudflare.config.ts`: every declared
secret must be set, or the deploy stops. In Docker Compose, a setting reaches
the container only if `compose.yaml` names it under `environment:`, as well
as `.env` setting it; with `docker run`, pass `-e SYNC_TOKEN=...`, `-e SYNC_URL=...` and so on.

## Self-heartbeat

With `HEARTBEAT_URL` set, Canary sends one `GET` to it after every scheduler
tick whose database write succeeded. An outside service then notices when
Canary stops or its database stops accepting writes. The URL must be `http` or
`https` with no credentials, and on Cloudflare not a private-network or local
host.

The URL's `status` parameter is set to `degraded`, and `msg` to
`alerts cannot be delivered`, while Canary cannot deliver its alerts:

- while a send has failed and waits for its retry;
- for one hour after an alert was given up. The hour starts at the first
  heartbeat that gets through after the give-up, so a backup Canary still
  hears that alerts were lost after a long internet cut. This survives a
  restart.

After 2 days without a successful settings copy, it is also `degraded`, with
`msg=settings copy failing`. The full rules are in [SPEC.md](SPEC.md).

## Settings in the database

These are stored in the database, not in the environment. Change them with
`PATCH /api/v1/settings`, or in Settings:

- **Public visibility:** `off` by default. See [API and public status](api.md).
- **`public_refresh_seconds`:** how often the public page refreshes: `60`
  (default), `300` or `900`. See [Refresh](api.md#refresh).
- **`public_history_days`:** how many days the public page's uptime covers:
  `7`, `30`, `90`, or `null` (default) for every stored day, at most a year.
  See [History length](api.md#history-length).
- **`public_title`:** the heading and browser tab of the public page, up to 80
  characters. None by default. See [Page title](api.md#page-title).
- **`public_notice`:** a short notice on the public page, with a level and an
  optional end time. None by default. See
  [Announcement](api.md#announcement).
- **`standby_for`:** the id of the push monitor through which this Canary
  hears a main Canary. Unset (the default) changes nothing; set, this Canary
  is a quiet backup. You can change it without a redeploy or a new container.
  See [Two Canaries](two-canaries.md).
- **`canary_url`:** the address you open this Canary at, for the button in
  Telegram alerts. None by default, and then there is no button. It is never
  public and is not copied to a backup. See
  [Add a button](alerts.md#5-add-a-button-that-opens-canary).

- **Fallback email:** off by default. One mail account that gets an alert when
  the monitor's own channel fails. Set it up in Settings. Its password is never
  shown again, and it is not copied to a backup. See
  [Get an email when a channel fails](alerts.md#get-an-email-when-a-channel-fails).
- **Your own agent:** off by default. Its address, a shared secret and a daily
  limit of 1 to 10 requests (default 10). Set it up in Settings, under Your
  own agent; the daily limit is changed with `PATCH /api/v1/agent`. See
  [Your own agent](agents.md).

Notification settings and monitor options are per monitor; see
[API and public status](api.md).

## Health check

`GET /api/health` answers 200 `{"status":"ok"}` while the scheduler's last
tick is at most 4 minutes old and no more than 5 minutes in the future.
Otherwise it answers 503 `{"status":"unavailable"}`. It says nothing more and
needs no token. The Docker image's health check uses it.

- On Node and Docker, the first 60 seconds after the server starts count as
  healthy if the database answers and no tick has failed since the start. A
  container that has just started is not reported as failing, while one whose
  ticks fail is unhealthy within seconds.
- A board without a clock battery can start after a power cut with its clock
  behind the last stored tick. It shows as unhealthy until its clock is right
  again (which needs the network for time sync), and an automatic restarter
  may restart the container meanwhile.
