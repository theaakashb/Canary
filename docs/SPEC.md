# Canary v1 spec

One TypeScript codebase, two targets. Items marked **(default)** are provisional choices that may still change. Any change that adds database writes per check must restate the write budget below.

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

Both targets share the UI (Vite SPA), schema, API and state logic. `DbAdapter` is the small part of the D1 interface we use (`prepare`, `bind`, `first`, `all`, `run`, `batch`). D1 satisfies it directly; `node:sqlite` gets a thin wrapper that sets `journal_mode = WAL` and `busy_timeout = 5000`. The Docker base image is pinned to a Node 24 minor version. Target differences live only in the entrypoints, the adapter and the reported limits.

## States

- `up`, `degraded`, `down`. A monitor with no data yet, or a paused one, is shown as "no data"; that is not a fourth state and does not count towards uptime.
- A monitor's state is the worst of its own result and its live sub-checks.
- **Push:** `GET|POST /api/push/<token>?status=up|degraded|down&msg=&ping=&check=<name>&ttl=<seconds>`. Missing `status` means `up`. An unknown `status` is rejected with 400. `msg` is cut to 512 characters.
- **Sub-checks:** `check=<name>` updates only that sub-check. Names are 1 to 64 characters from `A-Z a-z 0-9 . _ -` and space, at most 20 per monitor; anything else gets 400. Without `ttl` a sub-check never expires and keeps its state until pushed again or deleted. With `ttl`, when the time passes without a push it becomes `degraded` with the message "expired".
- **Missed push:** a push monitor with no push of its own within interval + grace becomes `down` **(default)**. A sub-check push does not count: senders must also push the monitor itself, without `check=`. The UI and docs say so next to every sub-check example.
- **Pull:** HTTP(S). Unexpected status, timeout or network error is a failure. A success slower than the latency threshold is `degraded`. `down` needs 2 consecutive failures **(default)**. Redirects are not followed unless enabled on the monitor **(default)**, because each hop uses the subrequest budget.
- **Uptime:** three time-weighted shares, `up`, `degraded` and `down`, of the time with data. Never folded into one number without showing the split.

### Counting time

Each monitor stores `evaluated_at`. An evaluation credits the seconds since then to the state the monitor was in, splits them at hour boundaries, and moves `evaluated_at` forward. The number of results does not matter, so 1-minute and 15-minute monitors weigh the same.

- A state is credited at most until its deadline (interval + grace). For a push monitor, time after the deadline is `down`. If Canary itself was not running, the time after the deadline is "no data".
- A monitor is evaluated on a result, a push deadline, a sub-check expiry, or the end of an hour, so a monitor that stays quietly `down` still accrues time.

### Concurrent results

D1 has no interactive transactions, so each monitor row has a random `rev`. A write reads the row, computes the new one, and updates it only where `rev` is unchanged. Rollup, event and alert inserts are in the same `batch()` and apply only if the row now holds this write's own new `rev`; a counter would not do, because a competing write could reach the same number. A lost race is read again and recomputed, three times at most, then a push gets 503 and a pull result is dropped until the next check.

## Cloudflare Free budget

Limits read from Cloudflare's docs on 2026-12-22. D1 quotas are shared by the whole account.

| Limit | Value | Consequence |
|---|---|---|
| Worker requests | 100,000/day on the Free plan | With `runWorkerFirst: true`, every request runs the Worker, including static assets and refused requests, so one page load uses a request per file fetched. Cloudflare's docs do not say whether asset requests that invoke the Worker count; assume they do |
| D1 rows written | 100,000/day | The binding limit. See below |
| D1 rows read | 5 million/day | The overview reads monitor rows and daily rollups only; public responses are cached |
| External subrequests | 50/invocation, redirects included | At most 40 checks per tick; 10 kept for alerts and the self-heartbeat |
| D1 queries | 50/invocation; one `batch()` counts as one | One read and one batched write per tick, plus retries for lost races |
| Open connections | 6 waiting for headers | Checks queue, so at most 6 checks run at once, each timeout starts with its own check, and timeouts are at most 8 s: 40 dead targets then take 56 s, inside one tick |
| CPU | 10 ms/invocation | Not measured yet |

**Writes.** An index entry counts as a written row. A row per heartbeat costs about 6 rows per check (heartbeat, its index, monitor state, rollup, and two for the later delete). At one check a minute that is 8,640 rows a day, so the quota runs out at **11 monitors**.

So there is no raw heartbeat table, on either target:

- The monitor row holds the current state, the open hour's counters, and, as JSON, the last 60 results and the sub-checks. A check or a sub-check push is **one row written**. Columns changed on every check are not indexed.
- When the hour ends, its counters go to `rollup_hourly` (kept 7 days) and `rollup_daily` (kept 1 year).
- State changes go to `events` (kept 90 days).

That is about 1,540 rows a day for a monitor checked every minute, or about 65 monitors at the quota. **Supported budget: 50 results per minute in total, pull and push, of which at most 40 are pull.** A sub-check push counts as one. The API refuses pull configurations over budget and says why.

Trade-off: past the last 60 results, there are hourly figures and state changes but no individual checks. For a 1-minute monitor that is one hour of per-check bars. The UI shows those, then hourly bars for 7 days, then daily bars.

**Runaway senders.** A push with the same `status` and `msg` as the last one, within 30 s, returns 200 and writes nothing. Beyond that, each monitor accepts 120 written pushes an hour **(default, adjustable per monitor)**, then returns 429 with `Retry-After` and writes nothing. Refused pushes still use the account's daily Worker requests and D1 reads.

When the write quota runs out, D1 rejects queries until 00:00 UTC and Canary is blind. The outbound self-heartbeat is therefore sent only after the tick's database write succeeds, so an outside service notices.

## API and access

- CRUD under `/api/v1` with one admin Bearer token, set as a secret or environment variable **(default)**. The token must be at least 32 characters, and comparisons are constant-time. No endpoint runs SQL or restarts anything.
- The UI exchanges the token for a signed session cookie: `HttpOnly`, `SameSite=Strict`, and `Secure` over HTTPS. It holds an expiry and a signature, never the token, and nothing is kept in `localStorage`. Requests that change data with a cookie must also have a matching `Origin`.
- Docs show `POST /api/push` with the push token as a Bearer token. The token-in-URL form stays for compatibility, but the URL ends up in proxy logs with `POST` as well as `GET`.
- Push tokens are random, one per monitor, and authorise pushes to that monitor only.
- Notification secrets are write-only: the API never returns them.
- Public visibility: `off` (default on both targets), `status` (state and uptime), `details` (adds check names and messages). Enforced on the server. Target URLs, tokens and notification settings are never public.

### Network gate

A first layer in front of everything except push. It does not replace the admin token. User guide: [`docs/access.md`](access.md).

- `ALLOWED_CLIENTS`, on both targets: comma-separated IPs, CIDR ranges and hostnames, or `*` for everyone. Invalid entries match nothing and are logged.
- **Cloudflare:** the client is `CF-Connecting-IP`; a request without it is refused. Unset means nobody gets in **(default)**. The Worker runs before static assets (`runWorkerFirst: true`), so the page and assets are gated too. The value is a Worker secret, so it survives deploys.
- **Node / Docker:** the client is the socket address. Unset means loopback and private ranges only **(default)**. A direct request from loopback with no forwarding headers is allowed, for the container health check; when `TRUSTED_PROXIES` is set at all, only the exact path `/api/health` is exempt, and any other request from loopback without forwarding headers is refused, even when the proxy list names only the other loopback address or a hostname that fails to resolve. A request carrying `CF-Connecting-IP`, `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `Via`, `X-Forwarded-Proto` or `X-Forwarded-Host` is refused unless its sender is in `TRUSTED_PROXIES` (IPs, ranges, hostnames; no `*`). From a trusted proxy the client is the rightmost `X-Forwarded-For` entry, so the proxy must set or append that header itself; a proxy that passes a visitor's header through unchanged lets the visitor choose the address, which Canary cannot detect. A trusted proxy that sends no valid one is refused. `CF-Connecting-IP` is not read on Node, because a proxy other than Cloudflare would pass on a forged one.
- **Hostnames** resolve to A and AAAA records with a 60 s cache. On Cloudflare only finished results are shared between requests; each request does its own lookup when the cache is cold, so a lookup left pending by a cancelled request cannot block later ones. On Node and Docker, concurrent requests share one pending lookup, which settles on its own timeout. When lookups overlap, a late result replaces an unexpired entry only when it is a full answer and the entry is not a newer full answer, or when it is a partial answer with addresses and the entry has none (a cached failure or empty result); a kept entry keeps its original expiry, so a late failure never renews a cached failure's 10 s. A successful DNS-over-HTTPS reply with no records of a type is an empty result, not a failure. A failed or empty lookup matches nothing and is retried after 10 s; a partly failed lookup, with only one of the two record types fetched, is cached for the same 10 s, keeps the records it got, and the missing family matches nothing. Resolved IPv4 addresses match exactly. Resolved IPv6 addresses match by /64, because one AAAA record names one device and the others at home share its /64. Typed IPv6 addresses match exactly. Cloudflare resolves over DNS-over-HTTPS; Node uses the system resolver.
- **Push** (`/api/push` and below) is outside the gate and needs only its token **(default)**, because senders can be anywhere.
- A refusal is a 403 HTML page, marked `no-store`. It names the refused address and the setting to change, and nothing else.

## Alerts

- Telegram and a generic JSON webhook, sent on state changes. Configurable per monitor. Messages name both states: `down` to `degraded` is "partially recovered, still degraded", and only a change to `up` is "recovered".
- Alerts are stored before sending and retried on later ticks, so a failed send is not lost. On Cloudflare a tick sends at most 9, oldest first, plus the self-heartbeat; the rest wait for the next tick. Alerts can therefore arrive a minute or more after the change.
- Optional outbound self-heartbeat URL.

## Uptime Kuma import

- `kuma.db` is parsed in the browser with `sql.js`. The file is never uploaded; only the monitors chosen in the preview are sent, through the normal API.
- The v1 JSON backup is a fallback. Uptime Kuma 2 removed it, and can also run on MariaDB, which has no `kuma.db` to import.
- Secrets are left out unless the user opts in. Push tokens are kept only if chosen; then senders change just the host, since the push path matches.
- `Watchdog - X` and `Watchdog - X Health` are suggested as one monitor with a sub-check, ignoring case. Never merged without confirmation. Merging does not change the sender: the summary lists each merged pair whose sender must now push `status=degraded` or `check=<name>` instead of `status=down` to the second token.
- Telegram settings come from `notification.config`: bot token (secret opt-in), chat, thread and silent mode. Custom templates and status-page groups (`monitor_group`) have no equivalent in v1 and are listed as not imported.
- The `sql.js` WASM loads only on the import page and must be served as `application/wasm`. A strict CSP needs `wasm-unsafe-eval` there.
- Monitor types Canary does not support are listed as skipped, with the reason. History is not imported **(default)**.

## Not in v1

TCP, ping, DNS and keyword checks; multiple users; multiple regions; maintenance windows; other notification providers.
