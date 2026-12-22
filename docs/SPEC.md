# Canary v1 spec

One TypeScript codebase, two targets. Items marked **(default)** were filled in during triage and hold until the owner changes them.

## Targets

| | Cloudflare Free | Docker / local |
|---|---|---|
| Runtime | Worker (Hono) + Workers Static Assets | One container, Node 24 (Hono) + static files |
| Database | D1 | SQLite through built-in `node:sqlite`, WAL **(default)** |
| Scheduler | One Cron Trigger, `* * * * *` | In-process timer |
| Shortest pull interval | 60 s | 10 s **(default)** |
| Private-network hosts | No | Yes |
| Pull capacity | 40 checks per minute, see below | Limited by the host |
| Tooling | `cf` 1.x, `cloudflare.config.ts`, Cloudflare Vite plugin. No Wrangler | `Dockerfile` |

Node, not Bun: `cf` cannot load `cloudflare.config.ts` on Bun, and Node 24 has SQLite built in, so there is no native dependency.

Both targets share the UI (Vite SPA), schema, API and state logic. `DbAdapter` is the small part of the D1 interface we use (`prepare`, `bind`, `first`, `all`, `run`, `batch`). D1 satisfies it directly; `node:sqlite` gets a thin wrapper. Target differences live only in the entrypoints, the adapter and the reported limits.

## States

- `up`, `degraded`, `down`. A monitor with no data yet, or a paused one, is shown as "no data"; that is not a fourth state and does not count towards uptime.
- A monitor's state is the worst of its own result and its live sub-checks.
- **Push:** `GET|POST /api/push/<token>?status=up|degraded|down&msg=&ping=&check=<name>&ttl=<seconds>`. Missing `status` means `up`. An unknown `status` is rejected with 400.
- **Sub-checks:** `check=<name>` updates only that sub-check. When its TTL passes without a push it becomes `degraded` with the message "expired", until pushed again or deleted **(default)**.
- **Missed push:** a push monitor with no push of its own within interval + grace becomes `down` **(default)**.
- **Pull:** HTTP(S). Unexpected status, timeout or network error is a failure. A success slower than the latency threshold is `degraded`. `down` needs 2 consecutive failures **(default)**. Redirects are not followed unless enabled on the monitor **(default)**, because each hop uses the subrequest budget.
- **Uptime:** three time-weighted shares, `up`, `degraded` and `down`, of the time with data. Never folded into one number without showing the split.

## Cloudflare Free budget

Limits read from Cloudflare's docs on 2026-12-22. D1 quotas are shared by the whole account.

| Limit | Value | Consequence |
|---|---|---|
| D1 rows written | 100,000/day | The binding limit. See below |
| D1 rows read | 5 million/day | The overview reads monitor rows and daily rollups only; public responses are cached |
| External subrequests | 50/invocation, redirects included | At most 40 checks per tick; 10 kept for alerts and the self-heartbeat |
| D1 queries | 50/invocation; one `batch()` counts as one | One read and one batched write per tick |
| Open connections | 6 waiting for headers | Checks queue, so timeouts must start when a check starts |
| CPU | 10 ms/invocation | Not measured yet |

**Writes.** An index entry counts as a written row. A row per heartbeat costs about 6 rows per check (heartbeat, its index, monitor state, rollup, and two for the later delete). At one check a minute that is 8,640 rows a day, so the quota runs out at **11 monitors**.

So there is no raw heartbeat table, on either target:

- The monitor row holds the current state, the open hour's counters, and the last 60 results as JSON. A check is **one row written**. Columns changed on every check are not indexed.
- When the hour ends, its counters go to `rollup_hourly` (kept 7 days) and `rollup_daily` (kept 1 year).
- State changes go to `events` (kept 90 days).

That is about 1,540 rows a day for a monitor checked every minute, or about 65 monitors at the quota. **Supported budget: 50 results per minute in total, pull and push, of which at most 40 are pull.** A sub-check push writes its own row and possibly the monitor's, so count it as two. The API refuses pull configurations over budget and says why.

Trade-off: past the last 60 results, there are hourly figures and state changes but no individual checks.

When the write quota runs out, D1 rejects queries until 00:00 UTC and Canary is blind. The outbound self-heartbeat is therefore sent only after the tick's database write succeeds, so an outside service notices.

## API and access

- CRUD under `/api/v1` with one admin Bearer token, set as a secret or environment variable **(default)**. The UI uses the same token. No endpoint runs SQL or restarts anything.
- Push tokens are random, one per monitor, and authorise pushes to that monitor only.
- Notification secrets are write-only: the API never returns them.
- Public visibility: `off` (default on both targets), `status` (state and uptime), `details` (adds check names and messages). Enforced on the server. Target URLs, tokens and notification settings are never public.

## Alerts

- Telegram and a generic JSON webhook, sent on state changes, including recovery. Configurable per monitor.
- Alerts are stored before sending and retried on later ticks, so a failed send is not lost.
- Optional outbound self-heartbeat URL.

## Uptime Kuma import

- `kuma.db` is parsed in the browser with `sql.js`. The file is never uploaded; only the monitors chosen in the preview are sent, through the normal API.
- The v1 JSON backup is a fallback. Uptime Kuma 2 removed it, and can also run on MariaDB, which has no `kuma.db` to import.
- Secrets are left out unless the user opts in. Push tokens are kept only if chosen; then senders change just the host, since the push path matches.
- `Watchdog - X` and `Watchdog - X Health` are suggested as one monitor with a sub-check. Never merged without confirmation.
- Monitor types Canary does not support are listed as skipped, with the reason. History is not imported **(default)**.

## Not in v1

TCP, ping, DNS and keyword checks; multiple users; multiple regions; maintenance windows; other notification providers.
