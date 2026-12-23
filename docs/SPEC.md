# Canary v1 spec

One TypeScript codebase, two targets. Items marked **(default)** are provisional choices that may still change. Any change that adds database writes per check must restate the write budget below.

## Targets

| | Cloudflare Free | Docker / local |
|---|---|---|
| Runtime | Worker (Hono) + Workers Static Assets | One container, Node 24 (Hono) + static files |
| Database | D1 | SQLite through built-in `node:sqlite`, WAL **(default)** |
| Scheduler | One Cron Trigger, `* * * * *` | In-process timer |
| Shortest pull interval | 60 s | 10 s **(default)** |
| Shortest push interval | 60 s, which bounds the write quota (see Runaway senders) | 10 s **(default)** |
| Private-network hosts | No | Yes |
| Pull capacity | 40 checks per minute, see below | Limited by the host |
| Tooling | `cf` 1.x, `cloudflare.config.ts`, Cloudflare Vite plugin. No Wrangler | `Dockerfile` |

Node, not Bun: `cf` cannot load `cloudflare.config.ts` on Bun, and Node 24 has SQLite built in, so there is no native dependency.

Both targets share the UI (Vite SPA), schema, API and state logic. `DbAdapter` is the small part of the D1 interface we use (`prepare`, `bind`, `first`, `all`, `run`, `batch`). D1 satisfies it directly; `node:sqlite` gets a thin wrapper that sets `journal_mode = WAL` and `busy_timeout = 5000`. The Docker base image is pinned to a Node 24 minor version. Target differences live only in the entrypoints, the adapter and the reported limits.

Migrations are the files in `migrations/`, applied in the order of their number prefix. On Cloudflare they are applied before each deploy by `cf d1 migrations apply`, which records them in its own `d1_migrations` table; the Worker never applies them itself. `src/db` holds the same SQL and runs all of it, idempotently and with no record of what it ran, on SQLite at Node startup and in tests; no Worker code calls it, so on D1 `d1_migrations` is the only record. Each migration runs while the previous version is still deployed, so it must work with that version too: add before you remove. Worker Previews bind a separate database, `canary-preview`, shared by all Previews, and refuse everyone until `ALLOWED_CLIENTS` is set for Previews. Previews get no Cron Trigger, so they write only when used, but their writes count against the same account-wide D1 quota. See [Deploying to Cloudflare](deploy.md).

## States

- `up`, `degraded`, `down`. A monitor with no data yet, or a paused one, is shown as "no data"; that is not a fourth state and does not count towards uptime.
- A monitor's state is the worst of its own result and its live sub-checks.
- **Push:** `GET|POST /api/push/<token>?status=up|degraded|down&msg=&ping=&check=<name>&ttl=<seconds>`. Missing `status` means `up`. An unknown `status` is rejected with 400. `msg` is cut to 512 Unicode characters, never through one. `ping` is an optional latency in milliseconds, stored with the result; a negative or non-numeric value is rejected with 400.
- **Sub-checks:** `check=<name>` updates only that sub-check. Names are 1 to 64 characters from `A-Z a-z 0-9 . _ -` and space, at most 20 per monitor; anything else gets 400. Without `ttl` a sub-check never expires and keeps its state until pushed again or deleted. With `ttl`, when the time passes without a push it becomes `degraded` with the message "expired".
- **Before the first push:** a monitor shows "no data" until it has a result of its own, whatever its sub-checks say. A sub-check that is `down` before then raises no event or alert, and the push response says that the monitor itself has not been pushed yet. After a gap a monitor can also show "no data" while waiting for its next push (see Counting time); the response then does not say it was never pushed.
- **Missed push:** a push monitor with no push of its own within interval + grace becomes `down` **(default)**. A sub-check push does not count: senders must also push the monitor itself, without `check=`. The UI and docs say so next to every sub-check example.
- **Pull:** HTTP(S). Unexpected status, timeout or network error is a failure. A success slower than the latency threshold is `degraded`. `down` needs 2 consecutive failures **(default)**: the first failure keeps the current state and raises no event or alert, and the recent results record it as a failure, not as a slow success. Redirects are not followed unless enabled on the monitor **(default)**, because each hop uses the subrequest budget; when enabled, at most 3 hops **(default)**, and more is a failure. Success is a 2xx status, or exactly the expected status when one is set. Only `GET` and `HEAD` are sent. The latency is the time to the final response's headers; the body is never read, and is cancelled. Requests are sent with `cache: "no-store"`, so Cloudflare never answers a check from its cache (a cached 200 would hide a dead target). Target URLs are hostile input: http and https only, no credentials in the URL, and on Cloudflare no private-network or local host (literal private, loopback, link-local, CGNAT, multicast or reserved addresses, including NAT64 and 6to4 forms; `localhost`, single-label names and local suffixes such as `.local`, `.lan`, `.internal`, `.home.arpa`), checked again on every redirect hop. A refused target is a failure and makes no request. Cloudflare cannot resolve names without a subrequest, so a public name that resolves to a private address is not caught; Cloudflare's network does not route to private addresses either.
- **Uptime:** three time-weighted shares, `up`, `degraded` and `down`, of the time with data. Never folded into one number without showing the split.

### Counting time

Each monitor stores `evaluated_at`. An evaluation credits the seconds since then to the state the monitor was in, splits them at hour boundaries, and moves `evaluated_at` forward. The number of results does not matter, so 1-minute and 15-minute monitors weigh the same.

- A state is credited until its deadline (interval + grace, or a sub-check's TTL), however long ago the last evaluation was. After the deadline, pull time is "no data"; push time is `down`, except where Canary itself was not running, where it is "no data". While Canary was not running, a `down` still within its own deadline or TTL (the monitor's or a sub-check's) is still credited as `down`, because the worst-of is `down` whatever the parts past their deadline would have been.
- "Not running" comes from the scheduler, not from the monitor row: the scheduler stores the time of its last run (one row written per tick, in `scheduler_state`; other writers read it with `readSchedulerContext`), and every evaluation gets that time. If it is more than 240 s ago, Canary was not running from then until now. 240 s is the 60 s tick, plus one failed tick (a failed write, or a tick killed while it holds its 90 s lease, which also blocks the next tick), plus 60 s for the Cron Trigger starting late: one failed tick is therefore never mistaken for Canary being down, and does not restart every push deadline. The cost: a real outage shorter than 240 s is not seen, so a push deadline that passed during it is reported as missed, as if Canary had been running. The scheduler passes the tick's start time as the evaluation time, and stores the new last-run time only after the tick's evaluation batch has succeeded, so a tick that is cut short leaves the gap visible to the next one.
- After a gap, a push monitor whose deadline passed while Canary was not running goes to "no data", without an event or alert, and gets one interval + grace from the time Canary is back before the push counts as missed. This repeats if that new deadline also falls in a gap, so a dead sender is still reported `down` once Canary runs through a deadline. For long intervals this is slow: if Canary is off when a daily job is due and the job is dead, it is reported about a day later, and each further outage at that moment adds another day. A sub-check whose TTL ran out in the gap gets its TTL again from then. A sender that never stopped therefore sees no `down` and "recovered" pair. The cost: a dead sub-check shows and counts as `up` for up to one more TTL after each gap.
- A monitor that was `down` before its deadline passed in the gap stays `down`: pushed as `down`, or already missed before the gap. Its time in the gap after that deadline is "no data".
- "No data" after a gap keeps the last known state, and the next state is compared with it for events and alerts: `up`, gap, `up` raises nothing; `up`, gap, `degraded` alerts; `down`, gap, `down` does not alert again; and a monitor that stayed silent is reported as `up` to `down`.
- A monitor is evaluated on a result, a push deadline, a sub-check expiry, or the end of an hour, so a monitor that stays quietly `down` still accrues time. The first tick after a gap evaluates every monitor, so the gap is closed before the stored last-run time moves on.

### Concurrent results

D1 has no interactive transactions, so each monitor row has a random `rev`. A write reads the row, computes the new one, and updates it only where `rev` is unchanged. Rollup, event and alert inserts are in the same `batch()` and apply only if the row now holds this write's own new `rev`; a counter would not do, because a competing write could reach the same number. A lost race is read again and recomputed, three times at most, then a push gets 503 and a pull result is dropped until the next check.

Computing a monitor's new row and its statements is separate from reading and committing, so one read and one `batch()` cover every monitor in a tick. `rev` still guards each monitor on its own: only the monitors that lost their race are read again and retried.

### Scheduler

One tick a minute on Cloudflare (the Cron Trigger), every 10 s on Node (an in-process timer, started one period after the previous tick's start; a longer tick delays the next, so ticks in one process never overlap). Both run the same tick:

1. **Read:** one `batch()` takes the lease and reads the last-run time and every unpaused monitor. The lease is a single row: a tick takes it only if it is free or expired (90 s on Cloudflare, 75 s on Node), and a tick that cannot take it does nothing. Overlapping ticks, from a retried Cron Trigger, a slow tick or a second process on the same SQLite file, therefore never run a check twice. A tick that dies leaves the lease to expire, and the next tick after that runs.
2. **Choose:** a pull monitor is due when `interval` has passed since its last result, less 10 s on Cloudflare (2 s on Node) for jitter in the tick's start. Due monitors go oldest result first, never-checked first. On Cloudflare a tick takes at most 40, and their subrequests must fit in 40: a monitor that follows redirects reserves 1 + 3. Choosing stops at the first monitor that does not fit, so the rest go first on later ticks and none starves. This also staggers checks: 100 monitors that fall due together are checked in three ticks and stay spread over the minute.
3. **Check:** a pool of 6 on Cloudflare (16 on Node); each timeout starts when its own check starts and is cut to 8 s on Cloudflare (30 s on Node). A check starts only if its timeout ends within 58 s of the tick's start on Cloudflare (45 s on Node); otherwise it waits for the next tick with no result. A full Cloudflare tick of 40 dead targets takes ⌈40 / 6⌉ × 8 = 56 s.
4. **Write:** one `batch()` with every pull result, the monitors due for evaluation (push deadline, sub-check expiry, hour end, and every monitor after a gap, see `isEvaluationDue`), the new last-run time, which also releases the lease, and, in the first tick of each clock hour, the retention deletes. All use the tick's start time. A monitor that is not due is not written. A tick evaluates at most 60 monitors on Cloudflare (1,000 on Node), oldest `evaluated_at` first, so its CPU time stays bounded; the rest go first on the next tick, and none starves. When those include monitors still to be taken through a gap, the tick also stores the gap's window in `scheduler_state`, so they get it on later ticks after the last-run time has moved on; the last tick that closes it clears it. A pull result is dropped, and the monitor stays due, when the monitor's check settings (type, URL, method, expected status, timeout, threshold, redirects) changed during the check, or when it already holds a newer result. Monitors that lost their race are read again and retried (see Concurrent results). If the batch fails, the tick releases the lease and the last-run time stays where it was. Finishing a tick never moves the last-run time back, and never releases or overwrites a lease or gap that a newer tick holds.

On Node, stopping the process stops the timer: the running tick starts no new checks, drops the ones in flight without a result, writes the rest and releases the lease.

**Retention.** Hourly rollups are kept 7 days, daily rollups 1 year, events 90 days. Every monitor with data closes one hourly rollup an hour and one daily rollup a day, whatever its interval, so each hourly run deletes, oldest first, at most 2N + 20 hourly rollups, ⌈N / 12⌉ + 5 daily rollups and 30 events, where N is the number of unpaused monitors: twice the steady rate or more, at any N, and a backlog after a gap drains at the difference. The rollups are found through each monitor's primary-key range, so a run reads about one row per monitor plus the expired rows. Events have no steady rate per monitor; 30 an hour is far above normal state changes. Alerts have no retention yet.

## Cloudflare Free budget

Limits read from Cloudflare's docs on 2026-12-22. D1 quotas are shared by the whole account.

| Limit | Value | Consequence |
|---|---|---|
| Worker requests | 100,000/day on the Free plan | With `runWorkerFirst: true`, every request runs the Worker, including static assets and refused requests, so one page load uses a request per file fetched. Cloudflare's docs do not say whether asset requests that invoke the Worker count; assume they do |
| D1 rows written | 100,000/day | The binding limit. See below |
| D1 rows read | 5 million/day | The overview reads monitor rows and daily rollups only; public responses are cached |
| External subrequests | 50/invocation, redirects included | At most 40 checks per tick, and at most 40 subrequests for them, redirect hops reserved in advance; 10 kept for alerts and the self-heartbeat |
| D1 queries | 50/invocation; one `batch()` counts as one | Two per tick: the read `batch()` (which also takes the lease) and the write `batch()`, plus retries for lost races, and one more to release the lease if the write fails |
| Open connections | 6 waiting for headers | Checks queue, so at most 6 checks run at once, each timeout starts with its own check, and timeouts are at most 8 s: 40 dead targets then take 56 s, inside one tick |
| CPU | 10 ms/invocation | Not measured yet; a tick parses and rewrites the JSON of every monitor it writes |

**Writes.** An index entry counts as a written row. A row per heartbeat costs about 6 rows per check (heartbeat, its index, monitor state, rollup, and two for the later delete). At one check a minute that is 8,640 rows a day, so the quota runs out at **11 monitors**.

So there is no raw heartbeat table, on either target:

- The monitor row holds the current state, the open hour's counters, and, as JSON, the last 60 results and the sub-checks. A check or a sub-check push is **one row written**. Columns changed on every check are not indexed.
- When the hour ends, its counters go to `rollup_hourly` (kept 7 days) and `rollup_daily` (kept 1 year).
- State changes go to `events` (kept 90 days).

That is about 1,540 rows a day for a monitor checked every minute: measured on local D1, 1,440 monitor rows, 48 for the 24 new hourly rollups and 25 for the daily one (2 when new, then 1 per update), plus 25 when retention later deletes those rollups (a deleted row costs 1 row written on local D1, whatever its indexes). The scheduler adds a fixed 2,880 rows a day, two per tick: taking the lease and storing the last-run time, which also releases it. That leaves room for about 63 such monitors at the quota. Retention deletes at most 2N + ⌈N / 12⌉ + 55 rows in an hourly run (4,488 a day at 63 monitors), and only while there is something past its retention: in steady state they match the rollups and events written a retention period earlier. The last known state and the sub-checks' row counters live in the monitor row, so they add no rows and the supported number of monitors is unchanged. Closing a gap after Canary was not running costs one row per monitor, plus, for each hour that ended in the gap, its hourly rollup (2 rows on D1 with its index entry) and the day's rollup (2 rows when the day's row is new, 1 when it is updated, once per day): a 3.5 h gap within one day costs 9 rows. Those hours would have been closed anyway, so the gap adds no rows over a tick-by-tick run. **Supported budget: 50 results per minute in total, pull and push, of which at most 40 are pull.** A sub-check push counts as one. The API refuses pull configurations over budget and says why.

Trade-off: past the last 60 results, there are hourly figures and state changes but no individual checks. For a 1-minute monitor that is one hour of per-check bars. The UI shows those, then hourly bars for 7 days, then daily bars.

**Runaway senders.** A push identical to the last written one returns 200 and writes nothing, but only if it would change neither the stored state nor a TTL. For a push to the monitor itself, "identical" means the same `status` and `msg` within the smaller of 30 s and the monitor's grace, so a dropped push cannot cause a missed push for a sender that keeps to its interval. A sub-check push without `ttl` is dropped when it repeats that sub-check's `status` and `msg` within 30 s. A sub-check push with `ttl` is never dropped as a duplicate.

A dropped push does not move the deadline, because moving it would cost a written row. The exact cost: after a dropped push at time *t*, the next push must arrive by the last written push + interval + grace, which is at least interval after *t* (the window is at most the grace). A sender that keeps to its interval never misses; one that also relies on its grace after a dropped push can be marked missed early, by up to the smaller of 30 s and the grace. For example, interval 60 s and grace 10 s with pushes at 0, 9 (dropped) and 71 s is `down` at 70 s.

Beyond that, writes are limited per clock hour, in two separate parts, so sub-checks can never cause the monitor's own push to be refused:

- **The monitor's own pushes** are counted. Up to `max(120, 2 × ⌈3600 / interval⌉)` an hour are written, where 120 is the monitor's limit **(default, adjustable per monitor)**. Above that, a push is still written once half an interval has passed since the last written one. A sender that pushes steadily, at least once per interval, therefore never misses its deadline, however often it pushes: for example interval 60 s, grace 10 s, pushed every 20, 25 or 29 s, including a sender that waits as `Retry-After` says. A sender that pushes in bursts can still miss it, because the push that is written may be the first of a burst: for example interval 60 s, grace 10 s, five pushes 5 s apart and then 60 s without one. Above the allowance, a state change in the monitor's own push, such as `down` or a recovery, is written only if it arrives once half an interval has passed, so a sender that repeats it is recorded up to half an interval late and never later than the next clock hour (29 s at a 60 s interval, 30 minutes at 1 h). A sender that does not repeat it loses it.
- **Sub-checks** share one budget per monitor of `max(1500, 25 × ⌈3600 / interval⌉)` **rows written an hour**, counted in D1 rows: a push costs its monitor row (1), plus 4 for each event and 3 for each alert it causes, plus up to 2 for each rollup it closes; a TTL expiry costs 1, plus its event and alert. A push that would take the monitor's sub-checks over the budget is refused; an expiry is never refused, but counts. At Cloudflare's shortest push interval of 60 s the budget is 1,500, and 20 sub-checks pushed once a minute use 1,200. On Docker, where the interval can be as short as 10 s, the budget grows with the interval so that 20 sub-checks pushed once per interval still fit: 3,000 rows at 30 s, 9,000 at 10 s. No D1 quota applies there; the rows are SQLite writes on the local disk. The cost: one looping sub-check can use up the budget for the other sub-checks of the same monitor. A sub-check with a TTL then shows "expired"; one without a TTL keeps its last written state, so a `down` pushed to it is not recorded and the monitor can show `up` until the next hour.

Over a limit, Canary returns 429 with `Retry-After` and writes nothing. For a sub-check it is the time to the end of the clock hour. For the monitor's own push it is the time until half an interval after the last written push, or to the end of the hour if that is sooner, in whole seconds rounded up, so a sender that waits that long is accepted. Refused pushes still use the account's daily Worker requests and D1 reads.

**Worst case for one monitor**, with alerts on and the shortest push interval of 60 s, in D1 rows an hour:

| Part | Rows an hour |
|---|---|
| Own pushes: 120, then one every 30 s (120 more), each changing the state (1 + 4 + 3) | 240 × 8 = 1,920 |
| Sub-checks: the budget, plus at most one expiry per sub-check after it runs out (20 × 8) | 1,500 + 160 = 1,660 |
| Closing the hour: an evaluation and two rollups | 5 |
| **Total** | **3,585 an hour, 86,040 a day** |

A missed deadline adds an event and an alert, but needs 70 s without a push, which costs more own pushes than it adds. So one runaway monitor stays under the daily quota of 100,000, but takes up to 86% of it: with the scheduler's 2,880 rows a day and retention's 1,680 at most for a handful of monitors, about 9,400 rows are left for every other monitor, enough for about 6 one-minute monitors, and two runaway monitors exhaust the quota in about 13 hours. A runaway writes about 450 events an hour, more than retention deletes (30 an hour), so its events outlive 90 days until it stops; that costs storage, not writes. A shorter push interval or a higher limit raises the first part (own pushes at a 30 s interval: 3,840 an hour), which is why Cloudflare's shortest push interval is 60 s. Measured on local D1 over a full clock hour, with a tick every minute: a sub-check with `ttl=5` pushed every 10 s, plus the monitor every 60 s, wrote 1,559 rows (5,509 without the budget); 20 sub-checks expiring and changing state on every push, plus the monitor itself alternating on every push it can write, wrote 2,424 (57,672 for a similar sender without the budget). The monitor's own pushes alone, pushed every second and alternating, reach 1,886 of their 1,920 (counted from the writes, events and alerts on `node:sqlite`).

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

- Telegram and a generic JSON webhook, sent on state changes. Configurable per monitor. A monitor's first known state alerts only when it is `down`. "No data" after a gap is not a change: alerts compare with the last known state. Messages name both states: `down` to `degraded` is "partially recovered, still degraded", and only a change to `up` is "recovered".
- Alerts are stored before sending and retried on later ticks, so a failed send is not lost. On Cloudflare a tick sends at most 9, oldest first, plus the self-heartbeat; the rest wait for the next tick. Alerts can therefore arrive a minute or more after the change.
- Optional outbound self-heartbeat URL.

## Uptime Kuma import

- `kuma.db` is parsed in the browser with `sql.js`. The file is never uploaded; only the monitors chosen in the preview are sent, through the normal API.
- The v1 JSON backup is a fallback. Uptime Kuma 2 removed it, and can also run on MariaDB, which has no `kuma.db` to import.
- Secrets are left out unless the user opts in. Push tokens are kept only if chosen; then senders change just the host, since the push path matches.
- `Watchdog - X` and `Watchdog - X Health` are suggested as one monitor with a sub-check, ignoring case. Never merged without confirmation. Merging does not change the sender: the summary lists each merged pair whose Health sender must now push to the first token with `check=health` on every push, `check=health&status=up&ttl=<seconds>` when healthy and `check=health&status=degraded&ttl=<seconds>` instead of `status=down`. A push without `check=health` reports the first monitor itself, so `status=degraded` alone is cleared by the main sender's next push. The `ttl` is the longer of twice the Health monitor's interval and its interval plus its retries.
- Telegram settings come from `notification.config`: bot token (secret opt-in), chat, thread and silent mode. Custom templates and status-page groups (`monitor_group`) have no equivalent in v1 and are listed as not imported.
- The `sql.js` WASM loads only on the import page and must be served as `application/wasm`. A strict CSP needs `wasm-unsafe-eval` there.
- Monitor types Canary does not support are listed as skipped, with the reason. History is not imported **(default)**.

## Not in v1

TCP, ping, DNS and keyword checks; multiple users; multiple regions; maintenance windows; other notification providers.
