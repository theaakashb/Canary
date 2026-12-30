# Canary v1 spec

One TypeScript codebase, two targets. Items marked **(default)** are provisional choices that may still change. Any change that adds database writes per check must restate the write budget below.

## Targets

| | Cloudflare Free | Docker / local |
|---|---|---|
| Runtime | Worker (Hono) + Workers Static Assets | One container, Node 24 (Hono) + static files |
| Database | D1 | SQLite through built-in `node:sqlite`, WAL **(default)** |
| Scheduler | One Cron Trigger, `* * * * *`, which can run near the database (see Placed tick) | In-process timer |
| Shortest pull interval | 60 s | 10 s **(default)** |
| Shortest push interval | 60 s, which bounds the write quota (see Runaway senders) | 10 s **(default)** |
| Private-network hosts | Only with a home route (see Home routes) | Yes |
| Pull capacity | 40 checks per minute, see below | Limited by the host |
| Tooling | `cf` 1.x, `cloudflare.config.ts`, Cloudflare Vite plugin. No Wrangler | `Dockerfile` |

Node, not Bun: `cf` cannot load `cloudflare.config.ts` on Bun, and Node 24 has SQLite built in, so there is no native dependency.

Both targets share the UI (Vite SPA), schema, API and state logic. Target differences live only in the entrypoints, the adapter and the reported limits.

- `DbAdapter` is the small part of the D1 interface Canary uses (`prepare`, `bind`, `first`, `all`, `run`, `batch`). D1 satisfies it directly; `node:sqlite` gets a thin wrapper that sets `journal_mode = WAL` and `busy_timeout = 5000`.
- The Docker base image is pinned to a Node 24 minor version.
- The Docker image is published as `ghcr.io/theaakashb/canary` for `linux/amd64` and `linux/arm64`, under the tags `X.Y.Z`, `X.Y` and `latest`. Only a tag `vX.Y.Z` that matches `package.json`, is on `main` and is the newest version publishes it (`.github/workflows/release.yml`). Each kind is built and checked on its own kind of machine, and the checked files are the ones that are pushed.

**Migrations** are the files in `migrations/`, applied in the order of their number prefix.

- On Cloudflare they are applied before each deploy by `cf d1 migrations apply`, which records them in its own `d1_migrations` table. The Worker never applies them itself, and no Worker code calls `src/db`, so on D1 `d1_migrations` is the only record.
- `src/db` holds the same SQL and runs all of it, idempotently and with no record of what it ran, on SQLite at Node startup and in tests.
- Each migration runs while the previous version is still deployed, so it must work with that version too: add before you remove.
- Worker Previews bind a separate database, `canary-preview`, shared by all Previews, and refuse everyone until `ALLOWED_CLIENTS` is set for Previews. Previews get no Cron Trigger, so they write only when used, but their writes count against the same account-wide D1 quota. See [Deploying to Cloudflare](deploy.md).

## States

- `up`, `degraded`, `down`. A monitor with no data yet, or a paused one, is shown as "no data". That is not a fourth state and does not count towards uptime.
- A monitor's state is the worst of its own result and its live sub-checks.
- **Uptime:** three time-weighted shares, `up`, `degraded` and `down`, of the time with data. Never folded into one number without showing the split.

**Pause.**

- A pause can be open-ended or timed (`paused_until`). Time while paused is not credited.
- Pausing credits elapsed time only up to the first push deadline or sub-check TTL that passes before the pause, keeps the open hour's counters and raises no missed-push or expiry alert.
- Resuming, by hand or at the end time, starts a fresh push deadline and renews any sub-check TTL that ran out while paused, without a missed-push alert.
- The scheduler resumes timed pauses whose end time has passed before its evaluation batch.
- Maintenance windows reuse this pause: an active window pauses the monitors it covers as a timed pause ending when the last covering window ends (`pause_reason` `maintenance`). A manual pause always wins and is never undone by a window ending.

**Push.** `GET|POST /api/push/<token>?status=up|degraded|down&msg=&ping=&check=<name>&ttl=<seconds>`, with one optional trailing slash after the token, and `POST /api/push` (also with one trailing slash) with a Bearer token.

- Missing or empty `status` means `up`, as in Uptime Kuma. An unknown `status` is rejected with 400.
- `msg` is cut to 512 Unicode characters, never through one.
- `ping` is an optional latency in milliseconds, stored with the result. It is read with `parseFloat`, as in Uptime Kuma, so a trailing unit or a decimal comma is ignored (`12ms`, `12s` and `12,5` are 12). A value that gives no number from 0 to 1e11, Uptime Kuma's own limit, (empty, `N/A`, negative) stores no latency. A `ping` never refuses a push, so a healthy sender cannot go `down` over it.
- A push to a paused monitor returns 200 with `written: false` and changes nothing.

**Sub-checks.** `check=<name>` updates only that sub-check.

- Names are 1 to 64 characters from `A-Z a-z 0-9 . _ -` and space, at most 20 per monitor; anything else gets 400.
- Without `ttl` a sub-check never expires and keeps its state until pushed again or deleted. With `ttl`, when the time passes without a push it becomes `degraded` with the message "expired".

**Before the first push**, a monitor shows "no data" until it has a result of its own, whatever its sub-checks say. A sub-check that is `down` before then raises no event or alert, and the push response says that the monitor itself has not been pushed yet. After a gap a monitor can also show "no data" while waiting for its next push (see Counting time); the response then does not say it was never pushed.

**Missed push.** A push monitor with no push of its own within interval + grace becomes `down` **(default)**. A sub-check push does not count: senders must also push the monitor itself, without `check=`. The UI and docs say so next to every sub-check example.

**Pull.** HTTP(S), or a TCP port (see Port check).

- Unexpected status, timeout or network error is a failure. A success slower than the latency threshold is `degraded`, and so is one whose certificate is about to expire (see Certificate expiry). Success is a 2xx status, or exactly the expected status when one is set.
- `down` needs 2 consecutive failures **(default)**, or 1 to 10 as set on the monitor (see Failed checks until down). Until then a failure keeps the current state and raises no event or alert, and the recent results record it as a failure, not as a slow success.
- Redirects are not followed unless enabled on the monitor **(default)**, because each hop uses the subrequest budget. When enabled, at most 3 hops **(default)**; more is a failure.
- Only `GET` and `HEAD` are sent.
- The latency is the time to the final response's headers. Without a keyword the body is never read and is cancelled; with a keyword it is read as described next, and the latency still measures only to the headers.
- Requests are sent with `cache: "no-store"`, so Cloudflare never answers a check from its cache (a cached 200 would hide a dead target).
- Target URLs are hostile input: http and https only, no credentials in the URL. On Cloudflare, no private-network or local host without a home route (see Home routes): literal private, loopback, link-local, CGNAT, multicast or reserved addresses, including NAT64 and 6to4 forms; `localhost`, single-label names and local suffixes such as `.local`, `.lan`, `.internal`, `.home.arpa`. This is checked again on every redirect hop. A refused target is a failure and makes no request.
- A web check can send a basic login and request headers (see Login and request headers).
- Cloudflare cannot resolve names without a subrequest, so a public name that resolves to a private address is not caught; Cloudflare's network does not route to private addresses either.

### Failed checks until down

`failures_for_down` (migration 0021, default 2) is how many failed checks in a row make a pull monitor `down`, 1 to 10. Push monitors do not have it: a missed deadline or a pushed `down` counts at once.

- **While failures are counted** the monitor keeps the state it had, `up` or `degraded`, and the time is credited to that state. A monitor that has never had a result, or lost its state to "no data", keeps showing no data. Each failure is in the recent results. The admin page says how many failures there are so far when the number is above 2, or 2 for a monitor that shows no data. The badge and the public status page show the kept state.
- **The outage is dated from the failure that reaches the number**, in the event, the alert, the uptime and the message to the owner's agent. With 1 that is the first failure.
- **No faster re-check.** Every failure is counted at the monitor's own interval, so the number adds no checks and the limits of a tick stay as they are, also when many monitors fail at once.
- **What resets the count:** an `up` or `degraded` result, a change of the check settings (`checkChanged`), and a pause or maintenance window. "No data" from a home route is no result and does not add to it.
- **Exception at 2.** With the default number a pause or a window leaves the count alone, as before the number could be set: one failure before a pause and one right after it are `down`. This keeps existing monitors exactly as they were.
- **Changing the number** keeps the count and writes no event or alert. The next result is judged by the new number. A monitor that is `down` stays `down` until a check works, also when the number is raised. If a home route loses such a monitor to "no data", it shows no data until the failures reach the new number.
- The count is `monitors.fail_count`, written in the row update every result already makes. It survives a restart. The lease, the due rule and the row's `rev` keep two overlapping runs from counting one check twice.

### Port check

A pull monitor whose `url` is `tcp://host:port` opens a TCP connection, times it and closes it. It sends and reads nothing. There is no new type or column: a copy, an export and the state engine treat it as any pull monitor, and no database write is added.

- An open connection is `up` with `port open`, or `degraded` over the latency threshold. A refusal, an error or a timeout is a failure. The latency is the time until the connection is open, name lookup included.
- The API stores the address in one spelling (`tcp://`, the host as a URL parser reads it, the port) and refuses `method` other than `GET`, `expected_status`, `follow_redirects`, `ignore_tls`, `basic_auth`, `request_headers`, `keyword` and `json_path` with it.
- The target is hostile input. No credentials, path or query. The host is read by the URL parser before the address rules, so `0x7f.1` is `127.0.0.1`. On Cloudflare the private-network rules of web checks apply, and port 25 and Cloudflare's own address ranges are refused as well, because `connect()` blocks them. After connecting, the peer's address is checked by the same rules where the runtime tells it. The Workers runtime gives back the name instead, so there a name that leads to a private address is left to Cloudflare, which refuses such connections.
- Home routes are for web checks only.
- Docker/Node uses `node:net` and the fixed failure messages of web checks. The Workers runtime has one text for a closed port, an unknown name and a blocked address, so Canary's message names all three.
- The socket is closed on every way out. In the Workers runtime `close()` first waits until the connection is open or has failed, so a silent port can hold one of the 6 connections until the run ends. On Cloudflare port checks therefore start after the tick's web checks, at most 3 at once, and each timeout takes one of those 3 places for the rest of the tick. The port checks left wait for the next tick. This keeps 3 connections for alerts and the heartbeat.
- On Cloudflare ports go after web checks (see Order of a tick on Cloudflare). Within the check budget web checks always leave places over time, so no port waits for ever. With N failing ports, each gets a turn about every N / 3 minutes, or at its interval if that is longer. The exception is time: when 37 or more web checks time out at 8 s in one tick, they take 56 s, and a port check with an 8 s timeout no longer fits before the 58 s deadline.
- Each check counts as one pull check and is counted as one subrequest. Cloudflare's documentation counts `connect()` toward the open connections and does not say whether it is a subrequest.

### Keyword check

An optional `keyword` per pull monitor (column `keyword`, migration 0010): exact, case-sensitive text that must appear in the final response's body, as in Uptime Kuma. No patterns. With `keyword_inverted` (migration 0015) the text must not appear instead. A pull monitor can have a JSON check in place of a keyword (see JSON check below); "keyword" limits and budgets count both.

- Empty or null is none. At most 200 Unicode characters, no control characters, not trimmed.
- A `HEAD` monitor cannot have a keyword: a create, a change of `method` or `keyword`, or turning on `keyword_inverted`, that leaves both is refused with 400.
- The status is judged first. Only when the response would be `up` or `degraded` is the body read; an unexpected status is reported as without a keyword, and its body is not read.
- Missing text is `down` with `HTTP <status>, keyword not found`. An inverted keyword that is found is `down` with `HTTP <status>, keyword found`.
- An inverted check is `up` only when the whole body was read without a match. A body that reaches the limit is `down` with `HTTP <status>, only the first 64 KB could be checked for the keyword`, for the same reason as below: the rest was never seen. An empty body does not contain the text. One exception: Node's `fetch` reports no error for a `gzip` or `brotli` body whose compressed data stops early inside a complete HTTP answer, so there the missing end goes unnoticed. The `ignore_tls` path and local workerd fail on such a `gzip` body. `fetch` gives Canary no sign of it, so there is no small fix.
- An inverted check is not `up` on a page it could not read. When the text is not found but the decoded body holds `U+FFFD`, a NUL character or `ESC $`, it is `down` with `HTTP <status>, the page could not be read as UTF-8 text`. That covers another charset with letters beyond plain English, UTF-16, ISO-2022-JP and ISO-2022-KR, and an encoding the runtime does not decode. HZ and UTF-7 use only plain ASCII bytes and are not noticed; no current browser reads them. A page that really contains such a character is `down` too.
- The body is read as a stream, decoded as UTF-8 with streaming `TextDecoder`, as `fetch().text()` does: matches span chunk borders and multi-byte characters, and invalid bytes become `U+FFFD`. Other charsets are not transcoded, and Workers can decode only UTF-8.
- Reading stops at the first match, and reads at most **64 KB** of decoded body on Cloudflare and **1 MB** on Docker/Node (`TickLimits.keywordBodyLimitBytes`). At the limit without a match the result is `down` with `HTTP <status>, keyword not found in the first 64 KB` (or `first 1 MB`). Canary reports only what it verified and says how much it read, rather than calling it `up` on text it did not see, or `degraded` as if it were merely slow.
- A body is also read in at most **81 pieces** on Cloudflare and **1,310** on Docker/Node (`maxBodyReads`: the byte limit divided by 800). A piece is what one read returns, often one chunk as the server sent it. A body that needs more is `down` with `HTTP <status>, not checked, the answer came in too many small pieces`, for a keyword, an inverted keyword and a JSON check alike. A match found before that still counts. The limit leaves room for a 64 KB page sent in 1 KB chunks. The network can split a chunk in two, so on a slow connection a page near both limits can still go over. The same goes for a page sent without chunks, with a `Content-Length`: it arrives in as many pieces as the network makes of it. A shorter page sent in more than 81 separate chunks does not fit on Cloudflare.
- Compressed bytes are limited too: at most **68 KB** on Cloudflare and **1,088 KB** on Docker/Node (`maxCompressedBytes`: the limit on decoded bytes plus a sixteenth). Compressed data can unpack to nothing, which no limit on decoded text sees. Text packs to no more than its own size plus a little framing, so a page inside the decoded limit fits. A body over it is `down` with `HTTP <status>, not checked, the compressed answer is too long`. On Docker/Node a compressed piece counts as at least 64 bytes; on Cloudflare the 81 pieces are counted before and after unpacking.
- On Cloudflare a body check sends `Accept-Encoding: identity` with `encodeResponseBody: "manual"`. The origin does not see that header: Cloudflare's network [writes its own](https://developers.cloudflare.com/speed/optimization/content/compression/), `gzip, br` for HTTPS in [a production test by a workers-sdk contributor](https://github.com/cloudflare/workers-sdk/pull/17783#issuecomment-7894500482) (December 2026). By the same source it unpacks an answer in an encoding the Worker did not accept and removes `Content-Encoding`, so the Worker gets plain text. Then the limits on decoded bytes and pieces and the monitor's timeout hold. Compressed data that unpacks to nothing would reach the Worker as silence, and the check would wait for the timeout without using CPU time in the Worker. None of this is verified for Canary on real Cloudflare: not `identity` itself, not that this unpacking stays outside the Worker's CPU time, and not home routes.
- Compressed data that reaches the Worker anyway is limited there. Canary unpacks `gzip` with `DecompressionStream` (`worker-fetch.ts`), 2 KB at a time. `DecompressionStream` keeps all output of one write in memory, about 1,000 times the input at most for `gzip`, so one write gives up to 2 MB. Canary may write a second one before it sees the output of the first. `brotli` has no such ratio (106 bytes unpacked to 64 MB), so an answer that arrives in `brotli` is `down` with `HTTP <status>, not checked, the answer arrived compressed with brotli`. Home routes use the same code. Checks that read no body send the same request as before.
- On Docker/Node an answer with more than one encoding in `Content-Encoding` (`identity` aside) is `down` in a body check, with `HTTP <status>, not checked, the answer is compressed more than once`: the limit on compressed bytes covers one layer. On Cloudflare such an answer is not unpacked, as before.
- Data after the end of the first `gzip` member, a second member included, is `down` when the Worker unpacks it, with `network error: Gzip decompression failed.`, unless the text was found in an earlier part. Local workerd reads a second member when it unpacks by itself; `DecompressionStream` does not.
- On Docker/Node `gzip` and `brotli` are decoded before matching on both request paths. On the `ignore_tls` path, `node:https` does not decode them itself, so `insecureFetch` streams the body through `node:zlib` when, and only when, the monitor has a keyword. Node's `fetch` also decodes `deflate`; local workerd did not decode `deflate`; the `ignore_tls` path decodes zlib-wrapped `deflate` only.
- A `HEAD` answer, an empty body and `204`, `205` or `304` answers have no body and never match. On the `ignore_tls` path those statuses and `HEAD` answer with no body stream, so `Response` accepts them.
- Redirect hops' bodies are discarded; only the final body is read.
- The monitor's timeout covers the body read too, and the check still runs in the tick's pool and deadline, so a slow or endless body is cut off at the timeout and does not hold up other checks.
- The body is never stored, logged or shown, and messages never quote it or the keyword. The admin API shows the keyword; the public status endpoint never returns it.
- Monitors without a keyword make the same requests as before keyword checks existed, and their bodies are not read; no extra rows or queries.

**Canary's keyword limit on Cloudflare** (not a Cloudflare quota). Docker/Node has no keyword budget.

- At most **4 keyword checks a minute** for the whole installation, counted like web checks a minute: a 5-minute monitor counts one fifth, and each keyword monitor counts one keyword check per run, whatever its redirects. The API refuses a create, change, resume or resume-all that raises the use over it with 400 `over_budget`.
- The scheduler also starts at most **4 keyword checks in one tick**, after a gap too (`TickLimits.keywordChecksPerTick`). It chooses them by when they were due: last result plus interval, rounded to the minute; shorter interval first on a tie; monitors never checked first. So a 1-minute keyword monitor does not lose its turns to slower ones. The rest are deferred to later ticks without blocking monitors without a keyword. Near a full budget, keyword checks that fall due together can therefore run a tick or more late.

#### Login and request headers

`basic_auth` and `request_headers` (migration 0019) on a web check, off by default. Both are secrets and write-only: the API returns `basic_auth_set` and `request_header_names`. No answer, stored message, log, alert, agent request, public status or settings copy holds a value or the user name. A refusal names a header by its place in the list, because a value is easily pasted into the name.

- **Bound to one origin.** Each is stored with the origin of the monitor's address, like the ntfy token, and sent only while the address has that origin. A change of scheme, host or port deletes both, unless the same request brings new ones; the form says so before and after saving. The form sends the address it shows as `secrets_url`, and the API refuses the request if the address moved in the meantime. A version without the columns that edits the address cannot make a later version send them elsewhere.
- **Only typed text.** Every secret field in the monitor form and the bulk dialog undoes a fill made by the browser and says so in a line under the field. A login saved with an empty password is allowed, and the message after saving says so.
- **Redirects.** The first hop to another origin ends sending for the rest of the check. A later hop back to the first origin gets none either, because the other site chose that address. The rule is applied once, before the request function is chosen, so it is the same for `fetch`, the unverified path and home routes. On the unverified path another port of the same host is another origin.
- **`http://` is allowed, with a warning in the form.** Refusing it would shut out the devices at home that have no `https`, the main use, and Canary cannot tell from a name whether an address is on the owner's network. The form also warns when `ignore_tls` is on.
- **Login:** user name and password of at most 512 characters each, one of them not empty, no control characters, valid Unicode, no colon in the user name (RFC 7617). Encoded as UTF-8.
- **Headers:** at most 10, and 4,096 characters for all names and values. A name is an HTTP token and is used once, ignoring case. A value is printable ASCII without spaces at its ends, so no line break can start another header.
- **Refused names:** hop-by-hop and framing headers (`Connection`, `Keep-Alive`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`, `HTTP2-Settings`, `Expect`, `Proxy-*`, `Host`, `Content-Length`), `Set-Cookie`, method overrides, what Canary or `fetch` sets (`User-Agent`, `Accept`, `Accept-Encoding`, `Range`, `Cache-Control`, `Pragma`, `Sec-*`), and what Cloudflare or a proxy sets (`CF-*`, `CDN-Loop`, `Forwarded`, `Via`, `X-Forwarded-*`, `X-Real-IP`, `True-Client-IP`). `CF-*` includes Cloudflare Access service tokens. `Authorization` is refused together with a login. `Cookie` is allowed once.
- On Cloudflare the runtime's error text is stored, so the values are taken out of it first.
- Both are part of the check settings: a change during a check drops its result, and resets the failure count. They are written only when a monitor is changed, so checks cost no extra write.
- An address with a login in it (`https://user:password@host/`) is still refused at every check, without a request.

#### JSON check

`json_path` and `json_value` (migration 0015), set together, on a pull monitor without a keyword. Same status rule, reader, limits, budget, timeout and redirect handling as a keyword.

- The path is dotted keys and array indexes (`data.items.0.state`), at most 200 characters. No brackets, wildcards or expressions, so a key that holds a dot cannot be addressed. Only the document's own properties are found: `__proto__` or `constructor` find nothing unless the answer holds such a key. An array takes indexes only.
- The expected value is 1 to 200 characters of text. A string must equal it exactly, case included. A number matches an expected JSON number of the same value (`1`, `1.0` and `1e0` are equal, compared as IEEE doubles). A number larger than 9007199254740991 either side of zero never matches, because a double cannot tell it from its neighbours. `true`, `false` and `null` match only that word. A missing value never matches, not even `null`; objects and arrays never match.
- Failures are `down` with `HTTP <status>, ` and `JSON value does not match`, `JSON value not found`, `answer is not JSON`, or `JSON not checked, the answer is longer than the first 64 KB`. A body that reaches the limit is never parsed. No message holds the path or a value.
- On Cloudflare, an answer with more than 1,024 `{` or 4,096 `[` (`TickLimits.limitJsonParts`) is not parsed and is `down` with `HTTP <status>, JSON not checked, the answer holds too many objects or lists`. Brackets inside strings count too. Parsing objects that all differ costs far more than their bytes suggest. A 64 KB list of records of 64 bytes or more fits. Docker/Node has no such limit: no CPU quota applies there.

**CPU cost, measured.** Real CPU time on Cloudflare is unmeasured; a real Cloudflare deployment still needs measuring. The 64 KB limit, the limits on compressed bytes, pieces, objects and lists, the 4-a-minute budget and the 4-a-tick cap bound the work per run.

- In local workerd (miniflare, workerd process CPU from `/proc/<pid>/schedstat`, 40 checks of 64 KB with 6 at once, median of 5 runs), adding keyword scans to the same 40 checks added 11.4 to 17.9 ms on a quiet machine: ASCII uncompressed 16.3, CJK 12.3, gzip 17.9, brotli 11.4, CJK gzip 14.9.
- The independent review measured 25 to 68 ms added on a busy machine, and a V8 profile 10 to 65 ms.
- The scanner alone took about 56 µs CPU per 64 KB check (87 µs with 4 KB chunks), so reading and decoding through `fetch` is most of the cost.
- On Node, 40 checks of 1 MB took about 85 to 95 ms CPU in total in a local run (about 2 to 2.5 ms per check); the review measured 30 to 300 ms total.
- JSON checks, measured the same way on a busy machine (load about 7 to 11; CPU added to 40 checks of 64 KB, against cancelling the body; median of 5): a keyword scan without a match 21 ms; JSON of one long string 23 ms; of many small objects 32 to 41 ms, 30 to 32 ms gzipped; of CJK text 41 to 45 ms; nested 30,000 levels deep 98 to 105 ms. So an ordinary JSON check costs up to about 1 ms, and an unusually nested one about 2.6 ms. Those figures are from before objects and lists were limited; an answer nested that deep is no longer parsed.
- On Node, 40 checks of 1 MB took 149 ms CPU in total for one long string and 373 ms for many small objects, against 93 ms for a keyword scan and 56 ms for cancelling the body.
- Four checks at once, as in the fullest tick (local workerd, process CPU added to cancelling the four bodies, median of 41 on a busy machine): four ordinary 64 KB pages 2 ms; four bodies stopped at the limit on pieces 5 ms, where reading 65,000 pieces to the end took over 1,000 ms for a single page; four JSON answers near every limit at once 7 ms. The rest of a tick comes on top (see CPU below), so four of the costliest answers together leave no margin.
- Most of that cost is the read itself, 10 to 25 µs whatever it returns. Letting the runtime join the pieces first still took about 200 ms for 65,000 of them, so joining cannot replace the limit.
- Pieces that arrive one by one, a few milliseconds apart, each wake the runtime and cost about 0.1 ms: up to 9 ms for a page that reaches the limit, 35 to 40 ms for four. Nearly all of it is the runtime's network work, which joining does not remove. Whether Cloudflare counts it as CPU time is unknown.
- Compressed data that unpacks to nothing, in plain local workerd (`workerd serve`, process CPU of a whole request with its checks, median of 41 on a busy machine): 3 ms a page for the simplest kind and 8 ms for the costliest one tried, 9 and 28 ms for four at once. With the runtime unpacking, one page used CPU for as long as the timeout allowed (2,005 ms in 2 s). A 64 MB page packed into 62 KB cost 3 ms, and 11 ms for four. So one such page stays near 10 ms, and four in one tick can go over it.
- Ordinary `gzip` pages that the Worker unpacks cost more than when the runtime does it. Same setup, alternating, median of 200, before and after: 3 KB 1.3 and 1.5 ms, 45 KB 1.3 and 1.9 ms, 200 KB (stopped at the limit) 1.6 and 2.3 ms; four at once 1.8 and 2.5, 2.5 and 4.6, 3.5 and 6.5 ms. These figures include the request to the Worker itself.
- On Node, data that unpacks to nothing cost 5 to 68 ms CPU a page, against over 2,000 ms in a 2 s timeout before. A 45 KB page cost 1.5 ms before and 1.2 after, a 200 KB one 2.5 and 2.1.

### Home routes

A Canary on Cloudflare can check chosen devices in the owner's home through Workers VPC services, so a backup still sees them when the main Canary is dead.

- **Configuration.** The build variable `HOME_ROUTES` is a JSON list of `{"origin", "service"}` entries and exactly one `{"check": true, "service"}`. `cloudflare.config.ts` turns it into one VPC binding per entry and one plain variable that maps each origin to its binding. Previews get none of these, and `npm run deploy:preview` does not read the variable. A broken list, a repeated origin or a missing check entry fails the build; the message names the entry by number and quotes no value. Unset, nothing changes. Docker ignores it.
- **Choice of route.** By the exact origin (scheme, host, port) of the address, again on every redirect hop. A private address without a route is refused as before, without a request. A route whose binding is missing makes no request and gives no result.
- **Verdict.** An HTTP answer, a refused connection and a TLS error count as for any web check. `destination_unavailable` means a dead device or a dead tunnel, and a timeout can too. Cloudflare documents `connection_terminated`, `tls_certificate_error`, `tls_protocol_error`, `http_protocol_error` and `http_response_incomplete` as faults of the service, but they have not been seen on a real route. After any of these the tick asks the tunnel check, once for all monitors and after the last check, with a limit of 2 s. It connects to a port on the tunnel's own device where nothing listens. Only `connection_refused` proves the tunnel alive, and then the failures count. Any other outcome, and any other error text on a route, is no result.
- **No result.** Nothing is written for the first missed check. Once a monitor is 30 s past its next check without a result, it shows no data with the reason ("Home can't be reached right now" when the tunnel is not proven alive), in one write of its row. There is no event, no alert and no uptime minute, and a single failure from before no longer counts towards `down`. The state from before is kept for the next comparison, so the same state afterwards raises no event and a different one does.
- **A route that is gone.** The backup keeps the origins that had a route since the last copy (settings row `home_routes_seen`, written before the first check through a new route). A copied monitor makes no request to such an origin once its route is gone, on a redirect hop either, and gives no result. This matters for a device with a name, which would pass the public rules. The next copy the backup accepts cuts the list back to the present routes. If that copy keeps monitors whose names could not be looked up, the removed origins still apply to those monitors, and only to them. A later copy does not add monitors to origins removed earlier. The row stays a list that holds every such origin, followed by `{origins, only}` entries that name the monitors. An older version skips those entries, so after a rollback it holds back more monitors, never fewer.
- **Order.** Monitors in this state stay due every tick and go last, keyword checks too, so a dead tunnel does not take the slots of checks that work.
- **Cost.** A check through a route is one subrequest, like any other, and counts towards the pull budget. The tunnel check adds at most one a tick. `home_routes_seen` is one row read a tick (1,440 a day) in the tick's read `batch()`, and one row written when a route is new, when a copy drops one, and with every copy while removed origins still apply to kept monitors.
- **Privacy.** Origins are returned only to the admin (`GET /api/v1/installation`) and in the answer to a settings copy, and service ids nowhere. The stored messages are fixed texts without an address. `npm run deploy:production` leaves the lines that contain either out of its log, for the new build and for the Worker that is live, and says where it left something out.
- **Deploy after a dashboard change.** `cf deploy` then stops for every setting that differs. The routes come from the build alone, so when only `HOME_ROUTES` and the `HOME_*` services differ, `npm run deploy:production` runs `cf deploy` again with `--force`. For any other difference it stops, and names the settings.
- **Known limit.** A tunnel that recovers between a failed check and the tunnel check in the same tick gives one false failure. `down` needs two in a row by default. With `failures_for_down` at 1 that one false failure is an outage.

### Certificate expiry

Docker/Node only, always on for pull monitors with an `https:` URL that verify certificates. There is no setting.

- A check that would be `up` or slow is `degraded` when the certificate has 14 days or less left. The message is the usual one plus `, certificate expires in N days` (rounded to whole days), `less than 1 day`, or `certificate has expired` on a connection opened before the end. A failure stays a failure: an expired certificate on a new connection is `certificate error (CERT_HAS_EXPIRED)`.
- Events and alerts follow the normal rules: one when the monitor becomes `degraded`, one when it is `up` again after the renewal. A monitor already `degraded` for another reason raises nothing new.
- With redirects, the certificate that ends first among the `https:` hops counts. A monitor with an `http:` URL or with `ignore_tls` gets no warning, wherever it redirects.
- **Where the date comes from.** `nodeFetch` reads it from the TLS socket that carries the check's own request, through the `undici:request:create` and `undici:client:sendHeaders` diagnostics channels of Node's `fetch`. These checks use their own connection pool with TLS session caching off: on a resumed session Node shows no certificate, and a renewed one could go unseen. So each new connection makes a full handshake. A connection kept open from a check moments before is still reused. No extra request, no extra row or query: the result is the same one write as before.
- **Cloudflare cannot do this.** A Worker's `fetch` response has no certificate, `connect()` sockets do not show one, and in local workerd `getPeerCertificate` and `getPeerX509Certificate` of `node:tls` throw "not implemented" (compatibility date 2026-12-22).
- **On a backup.** A copied monitor keeps its own state on the backup; the main Canary's state is not copied. On Cloudflare it therefore stays `up`, with no event and no alert, when the warning starts and when it ends. A backup on Docker/Node sees the certificate itself and holds its alert like any other while the main one is alive.

### Unverified certificates

`ignore_tls`, Docker/Node only, off by default, set per pull monitor. When on, that monitor's `https:` requests to its own host (the hostname in its URL, any port) accept any certificate: self-signed, expired or for another name. The risk: anyone who can intercept the connection can answer for the host, so `up` then only means something answered.

- A redirect to another host is verified as usual: the owner vouched for one host, not for wherever it redirects.
- The requests go through a separate `node:https` request with `rejectUnauthorized: false` and no agent. Each opens its own connection and TLS session, closed once the headers arrive, and never shares a connection or session with the verified `fetch` pool or with another check.
- Nothing process-wide changes (no `NODE_TLS_REJECT_UNAUTHORIZED`, no global dispatcher); alerts and every other request always verify.
- Address checks, redirects, methods and the timeout are those of every pull check. Environment proxy settings and `fetch`'s blocked ports do not apply to these requests, which also send `cache-control: no-cache`.
- A response without headers, such as a `101`, a closed connection or an error, still ends the check.
- Changing the URL keeps the setting.

**Failure messages on Docker/Node.** A request that fails without a response stores a fixed message chosen by error code or class for the common failures, so these read the same on both paths:

- "could not resolve the name", "connection refused", "host unreachable", "connection closed", "TLS error", "invalid HTTP response", "timeout while connecting";
- "certificate error" followed by the verification result's code in brackets, such as "certificate error (CERT_HAS_EXPIRED)", for every certificate verification result Node reports. Only a verified request can fail this way, and a code never holds an address.

Any other failure stores "network error" with its error code, or a short code-like cause such as `bad port`, never an address, and may rarely differ between the paths. Of several addresses tried for one name, the most useful failure is kept, read from each address's own error rather than the code Node copies from the first onto the combined one. Where one path has a common failure the other lacks, it lands on its counterpart's message: a `407` fails as `fetch` does and both store "HTTP 407", a `101` reads as a closed connection, and the unverified request gives up connecting after 10 s like `fetch`. Cloudflare has no unverified path and stores the runtime's own text, as for every check there.

**Cloudflare cannot do this.** A Worker's requests to hosts outside its zone always use Full (strict) TLS, and the only way around is a zone-wide custom trust store. So the API refuses a request that sets it to true there. A row that has it anyway (moved from Docker/Node) is `down` without a request, with the neutral message "this check is not supported on this target", since messages are public at `details` visibility.

**Visibility.** The admin API shows the field. The public status endpoint does not return it, stored messages never name it, and the common failure messages read the same on both paths. That does not make it impossible to infer: a monitor that is `up` on a host known to have a self-signed certificate gives it away by itself.

### Counting time

Each monitor stores `evaluated_at`. An evaluation credits the seconds since then to the state the monitor was in, splits them at hour boundaries, and moves `evaluated_at` forward. The number of results does not matter, so 1-minute and 15-minute monitors weigh the same.

- A state is credited until its deadline (interval + grace, or a sub-check's TTL), however long ago the last evaluation was. After the deadline, pull time is "no data". Push time is `down`, except where Canary itself was not running, where it is "no data".
- While Canary was not running, a `down` still within its own deadline or TTL (the monitor's or a sub-check's) is still credited as `down`, because the worst-of is `down` whatever the parts past their deadline would have been.
- A monitor is evaluated on a result, a push deadline, a sub-check expiry, or the end of an hour, so a monitor that stays quietly `down` still accrues time.

**"Not running"** comes from the scheduler, not from the monitor row.

- The scheduler stores the time of its last run (one row written per tick, in `scheduler_state`; other writers read it with `readSchedulerContext`), and every evaluation gets that time. If it is more than 240 s ago, Canary was not running from then until now.
- 240 s is the 60 s tick, plus one failed tick (a failed write, or a tick killed while it holds its 90 s lease, which also blocks the next tick), plus 60 s for the Cron Trigger starting late. One failed tick is therefore never mistaken for Canary being down, and does not restart every push deadline.
- The cost: a real outage shorter than 240 s is not seen, so a push deadline that passed during it is reported as missed, as if Canary had been running.
- The scheduler passes the tick's start time as the evaluation time, and stores the new last-run time only after the tick's evaluation batch has succeeded, so a tick that is cut short leaves the gap visible to the next one.
- The first tick after a gap evaluates every monitor, so the gap is closed before the stored last-run time moves on.

**After a gap:**

- A push monitor whose deadline passed while Canary was not running goes to "no data", without an event or alert. It gets one interval + grace from the time Canary is back before the push counts as missed. This repeats if that new deadline also falls in a gap, so a dead sender is still reported `down` once Canary runs through a deadline.
- For long intervals this is slow: if Canary is off when a daily job is due and the job is dead, it is reported about a day later, and each further outage at that moment adds another day.
- A sub-check whose TTL ran out in the gap gets its TTL again from then. A sender that never stopped therefore sees no `down` and "recovered" pair. The cost: a dead sub-check shows and counts as `up` for up to one more TTL after each gap.
- A monitor that was `down` before its deadline passed in the gap stays `down`: pushed as `down`, or already missed before the gap. Its time in the gap after that deadline is "no data".
- "No data" after a gap keeps the last known state, and the next state is compared with it for events and alerts: `up`, gap, `up` raises nothing; `up`, gap, `degraded` alerts; `down`, gap, `down` does not alert again; and a monitor that stayed silent is reported as `up` to `down`.

### Concurrent results

D1 has no interactive transactions, so each monitor row has a random `rev`.

- A write reads the row, computes the new one, and updates it only where `rev` is unchanged.
- Rollup, event and alert inserts are in the same `batch()` and apply only if the row now holds this write's own new `rev`. A counter would not do, because a competing write could reach the same number.
- A lost race is read again and recomputed, three times at most. Then a push gets 503 and a pull result is dropped until the next check.

Computing a monitor's new row and its statements is separate from reading and committing, so one read and one `batch()` cover every monitor in a tick. `rev` still guards each monitor on its own: only the monitors that lost their race are read again and retried.

### Scheduler

One tick a minute on Cloudflare (the Cron Trigger), every 10 s on Node: an in-process timer, started one period after the previous tick's start. A longer tick delays the next, so ticks in one process never overlap. Both run the same tick:

1. **Read:** one `batch()` takes the lease and reads the last-run time and every unpaused monitor.
   - The lease is a single row. A tick takes it only if it is free or expired (90 s on Cloudflare, 75 s on Node); a tick that cannot take it does nothing. Overlapping ticks, from a retried Cron Trigger, a slow tick or a second process on the same SQLite file, therefore never run a check twice.
   - A tick that dies leaves the lease to expire, and the next tick after that runs.
2. **Choose:** a pull monitor is due when `interval` has passed since its last result, less 10 s on Cloudflare (2 s on Node) for jitter in the tick's start. Due monitors go oldest result first, never-checked first; the order on Cloudflare is under Order of a tick on Cloudflare.
   - On Cloudflare a tick takes at most 40, and their subrequests must fit in 40: a monitor that follows redirects reserves 1 + 3.
   - At most 4 of them may be keyword checks, chosen as described under Keyword check.
   - Choosing web checks stops at the first monitor that does not fit the subrequest budget, so the rest go first on later ticks and none starves. This also staggers checks: 100 monitors that fall due together are checked in three ticks and stay spread over the minute.
3. **Check:** a pool of 6 on Cloudflare (16 on Node). Each timeout starts when its own check starts and is cut to 8 s on Cloudflare (30 s on Node). A check starts only if its timeout ends within 58 s of the tick's start on Cloudflare (45 s on Node); otherwise it waits for the next tick with no result. A full Cloudflare tick of 40 dead targets takes ⌈40 / 6⌉ × 8 = 56 s.
4. **Write:** one `batch()` with every pull result, the monitors due for evaluation (push deadline, sub-check expiry, hour end, and every monitor after a gap, see `isEvaluationDue`), the new last-run time, which also releases the lease, and, in the first tick of each clock hour, the retention deletes. All use the tick's start time. A monitor that is not due is not written.
   - A tick evaluates at most 60 monitors on Cloudflare (1,000 on Node), oldest `evaluated_at` first, so its CPU time stays bounded; the rest go first on the next tick, and none starves.
   - When those include monitors still to be taken through a gap, the tick also stores the gap's window in `scheduler_state`, so they get it on later ticks after the last-run time has moved on. The last tick that closes it clears it.
   - A pull result is dropped, and the monitor stays due, when the monitor's check settings (type, URL, method, expected status, timeout, threshold, redirects, `ignore_tls`, `basic_auth`, `request_headers`, `keyword`, `keyword_inverted`, `json_path`, `json_value`) changed during the check, or when it already holds a newer result.
   - Monitors that lost their race are read again and retried (see Concurrent results).
   - If the batch fails, the tick releases the lease and the last-run time stays where it was. Finishing a tick never moves the last-run time back, and never releases or overwrites a lease or gap that a newer tick holds.
5. **Send:** only after the write `batch()` succeeded: the stored alerts, then the self-heartbeat (see Alerts). The heartbeat follows the alerts so it can say whether they could be delivered. After it, the owner's agent may be asked about a `down` just delivered (see Asking your own agent). A tick whose write failed, or that did not get the lease, sends neither.

**A check on request.** `POST /api/v1/monitors/:id/check` runs one check of one pull monitor at once and answers with its result and the monitor (`src/scheduler/check-now.ts`). The admin page asks for it after saving a monitor, after Resume, and when someone presses "Check now", so the first result does not wait for a tick and then for the page's next refresh.

- It is the same check as the tick's, with the same limits, refusals and home routes. It does not take the lease.
- **Only an answer is stored** (`up` or `degraded`), through the state engine like a tick's. It can bring a monitor back up and sets its failures to 0. An alert is stored with it and sent by the next tick. The monitor is next due one interval after it, at the first tick from then. On Cloudflare a 1-minute monitor can therefore go up to about 110 s until its next check, once per request.
- **A failure is stored nowhere.** The answer has it, and the page shows it, as it does "Checked." after a success, only while the monitor's `rev` is the one in the answer: until it is changed, checked again or has a newer result. Times cannot tell which of two is newer, because a tick's writes carry the time it started. Only the tick's checks count towards `down`. They never overlap, so no failure counts twice.
- Whatever changed the monitor during the check wins, such as an edit, a pause or a tick's result: the write is guarded by the `rev` from before the check and is not tried again. A tick's check that started before a stored answer is dropped as older, and one that started after it counts. `result` is then null, so a page never shows it for another address.
- When a home route cannot tell, `result` is null and nothing is stored. Only a tick writes "no data".
- Push monitors are refused (400), and so are paused ones and those in a maintenance window (409). There is no rate limit: only the admin can ask, and the button is off while a check of that monitor runs.
- On Cloudflare it uses the subrequests of its own request, at most 5 (4 with redirects, 1 for the tunnel check), so it takes nothing from a tick.

On Node, stopping the process stops the timer: the running tick starts no new checks, drops the ones in flight without a result, writes the rest, releases the lease and sends nothing.

**Placed tick.** Cloudflare runs a Cron Trigger on any underused machine in the world, whatever the Worker's placement says. It places only `fetch()` calls to a Worker's default entrypoint; RPC methods and named entrypoints always run where the caller is ([placement](https://developers.cloudflare.com/workers/configuration/placement/#review-limitations)). With the build variable `PLACEMENT_REGION`, the build therefore sets the Worker's placement to that region, binds the Worker to itself as `SELF` and writes its own name as `SELF_NAME`, and `scheduled()` calls its own `fetch()` (`src/placed-tick.ts`). Without the variable none of them is in the build, and the tick runs inside `scheduled()`. Previews never get them.

- **Two calls.** The first, `ready`, starts nothing. If it fails, is refused or takes over 5 s, no tick has started, and the tick runs inside `scheduled()`. The second, `run`, runs the tick and answers when it has ended. The calls and the answers are signed with `SELF_NAME`, and an answer without the right signature is a failed call. A Worker's name is unique in its account. The deploy script writes the name of the Worker that Workers Builds is connected to, because `cf deploy` deploys there whatever the config says. So a `SELF` bound to any other Worker in the dashboard cannot stop the checks or start a tick there, also when that Worker is a second Canary with the same `ADMIN_TOKEN`. Without `SELF_NAME` the Worker calls nobody and takes no call.
- **Never twice.** After a failed `run` nobody can tell whether the tick started, so it is not repeated: the run is reported as failed and the next minute's tick goes on. If `run` never answers, the next runs still start on time. A tick that died in it leaves the lease to expire after 90 s, as in any tick that dies. If `scheduled()` itself is stopped, Cloudflare can cancel the call, which has the same effect.
- **Nobody else can start one.** A call counts only with the exact address `https://tick.invalid/`, a name that cannot exist on the internet, and a signature (HMAC-SHA256 with a key derived from `ADMIN_TOKEN`) over the Worker's name, the step and the time, good for 60 s. Any other request, with the header or without, goes on to the network gate and gets its usual answer. Without a usable `ADMIN_TOKEN` the tick runs inside `scheduled()`.
- **Limits.** The deadline, the lease and the 8 s timeouts count from the start of the tick, wherever it runs. Cloudflare states its limits per invocation, and a call through a service binding is one, but does not say outright that the called Worker gets its own 50 requests and 10 ms of CPU. So the calls count towards the tick's 50: 2 for a placed tick, 1 for one that runs in place after a failed `ready`. The caller signs four short texts (two calls, two expected answers) and waits, so it adds little CPU. The 6 open connections are shared, and the call itself is not one of them ([limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/#limits)). Calls to itself are not billed as requests. D1 queries and writes stay the same.
- **Everything else moves too.** The dashboard, the API, the public page and pushes run in the region as well, also for a visitor far away. A second Worker would move only the tick, but it needs its own copy of every secret, binding and deploy step. Cloudflare adds a `cf-placement` header with the place to every answer.
- **First deploy.** A Worker can bind only to a Worker that exists. The setup creates `canary` before the first deploy, because the secrets need it too.
- **Deploy after a dashboard change.** As with home routes, `npm run deploy:production` deploys over a difference in the placement, `SELF` and `SELF_NAME` alone, and stops for any other. It also stops when a `SELF` binding points anywhere but at this Worker's default entrypoint, when `SELF_NAME` is another name, or when Smart Placement was chosen in the dashboard, because the build did not set those. `cf` compares only the kind of placement, so a region chosen in the dashboard is replaced.

**Order of a tick on Cloudflare.** Due checks take the 40 places from the top of this table, oldest result first within a row. A check left out stays due. Web checks also start before port checks.

| Order | Kind of check | When it may wait |
|---|---|---|
| 0 | In its turn, once an interval, or at the next tick after a missed one: a home check on "no data" that follows redirects | If more than 10 have their turn in the same minute, or more than 4 with a keyword or JSON check (see the bound for row 0) |
| 1 | Web checks, home devices that give results included | Over 40 checks or 40 subrequests. The first web check that does not fit stops the web checks behind it and goes first next tick; ports may use the places left |
| 1 | Keyword and JSON checks | As above, and at most 4 a tick; among themselves by when they were due |
| 2 | Ports whose last check worked, or never checked | Until web checks leave places, and after 3 silent ports in the tick |
| 3 | The first 3 failing ports | As above |
| 4 | Home checks on "no data" because home, or the route, can't be reached, also those of row 0 outside their turn | Until the rows above leave places. One that does not fit stops none behind it. For 10 of every 29 minutes they go before all ports (see below) |
| 5 | The other failing ports | They move up as the ones before them are checked, 3 a tick |

**The bound for row 0.** A check that follows redirects needs 4 free subrequests at once. With 37 to 39 web checks due every minute it would never find them in row 4. So while it is on "no data" it goes before everything else once every interval, rounded up to whole minutes. It is then tried at least once an interval, whatever web checks, ports, keyword and JSON checks and other home devices are due, and also when another device never comes back.

- **Condition.** At most 10 such checks have their turn in the same minute, at most 4 of them with a keyword or JSON check, and the monitors that follow redirects are not changed. In about 5,300 random mixes near the limit this always held while home checks that follow redirects took at most 20 of the 40 checks a minute and at most 4 of them had a keyword or JSON check. Outside that, some mixes had too many turns in one minute: five devices with a keyword, every 1, 1, 1, 2 and 5 minutes, are enough. Longer intervals then go first, and the others take a free place or their next turn. A change to the monitors that follow redirects can move a turn, so that one wait can be longer.
- **Missed ticks.** A turn in a minute without a completed tick is taken at the next tick, known from the stored last-run time. So a missed tick makes the wait a minute longer, also when the same minute is missed every time. Only the last 5 minutes count, so if the same five or more minutes are missed every hour, an hourly home device can wait without end. After a longer gap, such as an outage of Canary itself, older turns are not made up and those checks have their next turn within an interval. In random mixes with such a gap web checks ran at most 3 minutes later than without row 0. More than 10 turns can meet in the first tick after a gap. The rest then wait for their next turn. If about half of all ticks are missed for a long time, made-up turns can take every place, and other checks do not run while that lasts.
- **When the turn comes.** The minute since 1970 plus the check's place in the list of all unpaused monitors that follow redirects, sorted by body check, interval and ID, is a multiple of the interval. Consecutive places keep checks of one interval apart. Nothing is stored, and a failed try does not move the turn.
- **What waits instead.** Each turn takes the 4 checks a minute that the budget already counts for the monitor, so other checks still fit while the tunnel stays down. Near the limit, the web checks with the newest results wait, usually one minute. It can be the same ones each time: with 38 web monitors every minute and one 5-minute device that stays away, the same two web monitors skip one minute in five for as long as it stays away, so an outage of theirs can be found a minute later. In mixes that meet the condition, web checks ran at most 5 minutes late, and 7 with missed ticks, against 4 and 6 on the order without row 0. Outside it they can be much later: when home checks that follow redirects take more than half of the 40, a web check waited 39 minutes in one plausible setup. Ports wait for the places web checks leave, as before.
- **Never a result.** Running out of places never records `up` or `down`: a check starts only with all its hops reserved.

**The bound for row 4.** In those 10 minutes web and home checks are chosen as if there were no ports. So a home check that without ports would get a place within 5 minutes, at whatever moment the wait starts, gets one within 29 minutes with them: a wait that starts in the first 5 minutes of a turn ends in it, and a later one ends in the first 5 minutes of the next turn. The condition matters only close to the 40-a-minute limit. A home check that can wait longer than 5 minutes without ports can wait longer than 29 with them: one tested setup takes 8 minutes without and 35 with. A check that follows redirects also has the bound for row 0. With several home devices, ports can also change which one recovers first. In rare cases near the limit, a device then stays on "no data" behind one that never comes back, as can happen without ports. The turn is 10 minutes in a row because monitors that fall due together can fill the same single minute every time. It is not decided by the age of the last result: while a tunnel stays down every home check is old, and they would keep ports out for good. The cost is that ports can then wait up to 10 minutes, if home checks fill every place left.

These have no row of their own:

- **After a pause or maintenance:** a monitor keeps its last result, so it is usually the oldest of its row. It is checked from the tick after the one that resumes it.
- **Already late, or after a gap:** the same order. The oldest result makes a late check first in its row.
- **Certificate expiry:** part of the web check on Docker/Node, not a check of its own. A Worker cannot read a certificate.
- **A backup, on duty or not:** the same order. Being on duty changes alerts only.

**Retention.** Hourly rollups are kept 7 days, daily rollups 1 year, events 90 days.

- Every monitor with data closes one hourly rollup an hour and one daily rollup a day, whatever its interval. So each hourly run deletes, oldest first, at most 2N + 20 hourly rollups, ⌈N / 12⌉ + 5 daily rollups and 30 events, where N is the number of unpaused monitors. That is twice the steady rate or more, at any N, and a backlog after a gap drains at the difference.
- The rollups are found through each monitor's primary-key range, so a run reads about one row per monitor plus the expired rows.
- Events have no steady rate per monitor; 30 an hour is far above normal state changes.
- Alerts are deleted as soon as they are delivered, given up or dropped from a backlog (see Alerts). The `alerts` table therefore holds the alerts waiting to be sent, about 10 per monitor at most, and for up to 20 minutes those whose fallback email is still owed, and the change itself stays in `events` for 90 days. Keeping sent alerts would cost 2 more rows each (marking them sent, then deleting them), which the budget below cannot spare.
- Alerts stored before alert delivery existed are marked never to be sent by migration 0005 (`sent_at` 0), and the first tick that sends alerts deletes them all, so they are read by one tick only: a one-time cost of 2 rows written each (marking and deleting), and about 3 rows read each in that tick.
- The last give-up of each monitor stays in `alert_status` until the next one replaces it, and is deleted with the monitor.

## Cloudflare Free budget

Limits read from Cloudflare's docs on 2026-12-22. D1 quotas are shared by the whole account.

| Limit | Value | Consequence |
|---|---|---|
| Worker requests | 100,000/day on the Free plan | With `runWorkerFirst: true`, every request runs the Worker, including static assets and refused requests, so one page load uses a request per file fetched. Cloudflare's docs do not say whether asset requests that invoke the Worker count; assume they do |
| D1 rows written | 100,000/day | The binding limit. See Writes |
| D1 rows read | 5 million/day | With `HEARTBEAT_URL` set, each tick also reads the one `heartbeat_degraded` settings row (1,440 rows a day); `alert_status` is read only when alerts wait, as for any waiting alert. The overview reads monitor rows and daily rollups only (see Admin page reads). Public status traffic reads at most about 760,000 rows a day at 50 monitors and 100,000 requests a day with the public page refreshing every minute (the default), about 530,000 every 5 minutes and 470,000 every 15 minutes, from one stored snapshot (see Public status snapshot) |
| External subrequests | 50/invocation, redirects included | At most 40 checks per tick, and at most 40 subrequests for them, redirect hops reserved in advance, and with home routes at most one tunnel check; then at most 9 requests for alerts and reminders together, never more than those left over, and the self-heartbeat: 50. A placed tick counts its 2 calls to itself among the 50, so alerts and reminders get at most 7 after 40 checks (see Placed tick). The request to the owner's agent is made only if one is still left. Alerts and the heartbeat never follow redirects. A test alert uses one subrequest of its own request |
| D1 queries | 50/invocation; one `batch()` counts as one | See D1 queries below |
| Open connections | 6 waiting for headers | Checks queue, so at most 6 checks run at once (3 port checks, after the others), each timeout starts with its own check, and timeouts are at most 8 s: 40 dead targets then take 56 s, inside one tick |
| CPU | 10 ms/invocation | See CPU below |

**D1 queries.**

- A tick makes two: the read `batch()` (which also takes the lease and reads maintenance windows) and the write `batch()`. Add retries for lost races, one more to release the lease if the write fails, and one write when a home route is new.
- Sending adds one read, and with alerts waiting a second read `batch()`, a claim `batch()` and a result `batch()`: 6 at most without races, as simulated without an agent (see Simulated day). Emails can add 4 more claim batches, one for each wave after the first; add those 4 to every total below too. With `HEARTBEAT_URL` set, add the one read of `heartbeat_degraded` (7), and one write when that row changes, as after a give-up (8).
- The fallback setting is read in delivery's read `batch()`. A tick that sends fallback emails adds one write `batch()`, and one claim `batch()` for each wave with an email that needs its own claim: at most 5 waves on Cloudflare, so 6 more at most. A tick without such an email adds none.
- While a monitor with reminders is down, a tick adds one read `batch()` (about 3 rows a monitor), and when one is due a claim `batch()` and at most one result `batch()`: 3 more at most. A tick without such a monitor adds none.
- A delivered `down` with a subrequest left then adds one read of the agent's settings while it is off, and when a request is made also a read `batch()`, a claim `batch()` and one write for its answer. A lost claim adds one more try: a settings read, a read `batch()` and a claim `batch()`. Without a lost claim, that is 7 at most while it is off and 10 with a request, or 9 and 12 with `HEARTBEAT_URL`. On a backup after a recovery it told, add one batch of `events` reads (see Backup mode).
- A push uses 4 (as simulated, before maintenance windows), plus one read of `maintenance_windows` (without a sort). While any window is stored, add one read of its monitor row to bring the pause in line, and a write when that changes it.
- A public snapshot rebuild adds one; window admin routes add their own reads and writes.
- On a backup with the copy on, the channel rule after the checks adds 3 queries (the `standby_for` setting, its monitor row, and the copied rows whose channel differs), and 1 write `batch()` only when a channel differs. The copy off, or the main, adds none.
- The main's `sync_out` is read in the tick's read `batch()` and `sync_in` in delivery's read `batch()`, so a Canary using neither the copy nor backup mode makes no more queries per tick than without them.

**CPU.** Not measured on Cloudflare.

- A tick parses and rewrites the JSON of every monitor it writes. A rough local figure only (see Simulated day): about 3 ms of Node CPU a tick on average and 5 to 7 ms at the 99th percentile. A few single ticks a day, at no fixed time and most of them during garbage collection, took over 10 ms, up to 34 ms on a busy machine. Whether Workers would count such ticks the same way is unknown.
- Keyword checks read at most 64 KB per check, with at most 4 keyword checks a minute and 4 a tick; their measured cost is under Keyword check.
- If Cloudflare stops a run for CPU, that tick stores nothing: no check result, evaluation, end of a pause or window, last-run time, alert or self-heartbeat. Its lease stays until it expires after 90 s, so the next minute is skipped too. The tick after that closes the gap as not running. The monitors it takes are the same ones, because none got a newer result.
- Saving the other results before the body checks would limit that loss. It needs no more monitor rows, because each is written once either way, but it needs one more write `batch()` a tick, and the lease, the last-run time and the closing of gaps would have to work across two batches. It is not done.
- Maintenance windows: with no windows the tick only sees an empty result (measured on Node: about 0.001 ms). 20 repeating windows across 5 time zones and 50 monitors took about 1.6 ms a tick on Node, leaving the 10 ms Cloudflare budget for the rest of the tick.

When the write quota runs out, D1 rejects queries until 00:00 UTC and Canary is blind. The outbound self-heartbeat is therefore sent only after the tick's database write succeeds, so an outside service notices.

### Writes

An index entry counts as a written row. A row per heartbeat costs about 6 rows per check (heartbeat, its index, monitor state, rollup, and two for the later delete). At one check a minute that is 8,640 rows a day, so the quota runs out at **11 monitors**. So there is no raw heartbeat table, on either target:

- The monitor row holds the current state, the open hour's counters, and, as JSON, the last 60 results and the sub-checks. A check or a sub-check push is **one row written**. Columns changed on every check are not indexed.
- When the hour ends, its counters go to `rollup_hourly` (kept 7 days) and `rollup_daily` (kept 1 year).
- State changes go to `events` (kept 90 days).
- The last known state and the sub-checks' row counters live in the monitor row, so they add no rows and the supported number of monitors is unchanged.

Trade-off: past the last 60 results, there are hourly figures and state changes but no individual checks. For a 1-minute monitor that is one hour of per-check bars. The UI shows those, then hourly bars for 7 days, then daily bars (`GET /api/v1/monitors/:id/history`).

**A monitor checked every minute** writes about 1,540 rows a day, measured on local D1: 1,440 monitor rows, 48 for the 24 new hourly rollups and 25 for the daily one (2 when new, then 1 per update), plus 25 when retention later deletes those rollups. A deleted row costs 1 row written on local D1, whatever its indexes.

**A check on request** that gets an answer writes the rows a scheduled one would: 1, the hourly and daily rows of the hours it closes (5 in all for one hour, 9 for three, measured on local D1), and those of a change of state. A failed one writes nothing. Either writes 1 row more, once, for a home route that no check has used yet (`home_routes_seen`). Each save, resume or press of "Check now" is one such check. It does not mark the public status snapshot. The page reads the list once more after it.

**Fixed costs:**

- The scheduler: 2,880 rows a day, two per tick (taking the lease, and storing the last-run time, which also releases it).
- The public status snapshot: at most 5,765 (see Public status snapshot); about 1,157 with the page refreshing every 5 minutes and 389 every 15 minutes while rebuilds succeed.

That leaves room for about 59 such monitors at the quota.

**Retention** deletes at most 2N + ⌈N / 12⌉ + 55 rows in an hourly run (4,488 a day at 63 monitors), and only while there is something past its retention. In steady state the deletes match the rollups and events written a retention period earlier.

**Closing a gap** after Canary was not running costs one row per monitor, plus, for each hour that ended in the gap, its hourly rollup (2 rows on D1 with its index entry) and the day's rollup (2 rows when the day's row is new, 1 when it is updated, once per day). A 3.5 h gap within one day costs 9 rows. Those hours would have been closed anyway, so the gap adds no rows over a tick-by-tick run.

**Alerts.**

- An alert costs 3 rows, charged to the monitor when it is raised: 2 to insert it (the row and the `AUTOINCREMENT` sequence; migration 0005 drops the index that made it 3) and 1 to delete it once delivered or given up.
- Sending costs at most 2 rows a tick per monitor on top, whatever the number of its waiting alerts, because one request carries all of them and the delivery state is one `alert_status` row per monitor. That is 1 to claim it before the send, and 1 for everything else that tick: ending the batch when delivered or given up, a longer wait asked by the destination, the count of trimmed alerts, or bringing the wait forward when the destination answered for another monitor. Add 1 the first time a monitor gets its row.
- A monitor sends at most once a tick, so that is at most 120 rows an hour for one monitor, and about 2 rows per state change for a quiet one.
- An email that was not reached in a tick costs nothing (see Emails go in waves). 50 monitors that go down together and alert by email through 50 servers that never answer cost 8 rows each until Canary gives up, 400 in all, besides the 2 that insert each alert: 5 claims, 1 for the first `alert_status` row, 1 for the give-up and 1 to delete the alert.
- The fallback email writes nothing while it is off, and nothing while channels work. For a batch that fails twice, its email adds 1 row, once. An email for a batch that waits for its turn adds 2, its claim and its result (measured with 10 and 20 monitors on one dead bot: 20 and 40 rows in all, until every batch was given up). While the mail server fails too, each of its tries adds 1, for at most 2 emails a tick. For a batch given up at once, an email that arrives adds none, because it shares the row that records the give-up (1 more for settings that cannot be used). If the email fails after a give-up, each alert kept adds 1 row, each later try 1, and the last one 1 more. Each email is one of the tick's sends and one subrequest.
- For a monitor that changes 480 times an hour, measured on local D1 over 3 hours: a channel that keeps failing adds nothing, with the mail server working or not, because the row of each tick's trimming holds the email's state too. A channel that refuses for good adds nothing while the emails arrive. If the mail server fails as well, it is about 460 rows an hour: see Worst case for one monitor.
- A test alert writes 1 row (2 the first time).
- A reminder writes 1 row, its claim on `alert_status`, and 1 more if it failed or was the first message to arrive about the outage. At one an hour that is at most 48 rows a day for a monitor. All 50 monitors of the supported budget down all day with hourly reminders write 50 × 48 = 2,400: with their checks (50 × 1,544), the scheduler's 2,880, the public snapshot's 5,765 and the agent's 30 that is 88,275 of 100,000. After Canary itself was off for longer than the interval, add 1 row for each monitor that is down (2 the first time).
- Asking the owner's agent writes 3 rows (1 more the first time): `asked_at` on the monitor's `alert_status` row, the claim and its answer in `settings`. That is at most 30 a day, and none per check. A test writes 2 rows and counts towards the same 10 a day. The runaway worst case below then leaves 725 rows a day instead of 755, above the reserve of 700. With `HEARTBEAT_URL` set, that worst case is already over the quota, and this adds the same 30.

**Supported budget: 50 results per minute in total, pull and push, of which at most 40 are pull.**

- A sub-check push counts as one.
- The API refuses pull configurations over budget and says why.
- A pull monitor that follows redirects counts as 4 checks, because each redirect hop is a subrequest.
- A timed pause still counts towards the budget because it resumes by itself; only an open-ended pause frees a place.

**No per-check writes from these:**

- The scheduler's timed-pause resume runs in the tick's read and write batches and writes one monitor row per monitor resumed when its pause ends.
- Maintenance windows: the tick reads every window in its existing read `batch()` (no extra query, 0 rows read when there are none; at most 40 rows a tick, 57,600 rows a day). It writes one monitor row per monitor only when a window starts or ends for it or its end time changes. The hourly retention run deletes once windows a day after they ended (1 row each).
- Admin window changes write the window row (about 2 rows on D1 with its primary-key index) plus one monitor row per affected pause or resume, and reconcile reads the monitors once.
- The public snapshot rebuild adds one query and at most 40 rows read for the windows, at most 2,880 rebuilds a day (115,200 rows read).
- A push reads the windows too (at most 40 rows, no sort). At the supported 50 results a minute with 40 rows stored, that is at most 2.9 million rows read a day, plus 1 row for the monitor while any window is stored. Measured on local D1 before this change with 20 windows: 32 rows a push; with no windows 10, as before windows.

**Admin actions** are not per-check writes. Measured on local D1:

- Creating a monitor writes 3 rows (the row and its index entries); a change or a pause/resume writes 1.
- A change of interval or grace writes 2 (the monitor row twice in one batch), plus the rollups, event and alert of a deadline that had already passed.
- Deleting cascades.
- The first visibility change writes 2 rows (the `settings` row and its index entry), later changes 1, plus 1 for the public snapshot's copy of the visibility. A change of `public_refresh_seconds` writes the same: 2 rows the first time, later 1, plus 1 for the snapshot's copy. Both in one request write 1 snapshot row.
- Choosing a `public_history_days` writes 2 rows the first time and later 1, and going back to every stored day deletes the row (1); each also marks the public snapshot (1 row). The next rebuild then reads the history for the new length (up to about 20,000 rows when going back to every stored day) and writes it once (1 row), on top of the 5 a day counted under Public status snapshot.
- Saving an announcement writes 2 rows the first time and later 1, and taking it down deletes the row (1); each also marks the public snapshot (1 row). Nothing is written when it ends, per check or per visit.
- Hiding a monitor or showing it again is a monitor change like any other: its own row and the public snapshot, 2 rows. A bulk change writes 1 row a monitor and 1 for the snapshot. Saving a page title writes 2 rows the first time and later 1, and removing it deletes the row (1); each also marks the public snapshot (1 row). None of this writes per check.
- A monitor change through the API also marks the public snapshot for a rebuild (1 row), which may bring its next claim and write forward.
- A list of monitors may write the stored copy of the settled days (1 row, see Admin page reads).
- Saving the fallback email writes 2 rows the first time and later 1, switching it off 1, and its test 1.
- Setting `standby_for` or `canary_url` the first time writes 2 rows, later changes 1, and unsetting it 1.
- The migration tracking table adds no rows per check.

### Public status snapshot

`GET /api/status` never aggregates per request. One row in `settings` (`public_snapshot`) holds the public answer for the whole deployment, with the visibility and refresh setting it was built for and the daily rollup totals it was built from.

**Refresh setting.** `public_refresh_seconds` (in `settings`, through `PATCH /api/v1/settings`; no migration) is 60 **(default)**, 300 or 900, nothing else. Call it R. It sets three things together:

- the stored snapshot is served while it is under R old and rebuilt once it is R / 2 old (30, 150 or 450 s);
- `Cache-Control: max-age` is what is left of R;
- the public page's one timer.

At 60 everything is as before this setting existed, headers included; a snapshot stored before it has no `refresh_seconds` and reads as 60. At 60 nothing changes except that, after a failed rebuild, the next claim may come once the 15 s claim runs out instead of after 30 s. The answer adds `refresh_seconds` and `updated_at` (when the snapshot was built). Check results do not mark the snapshot, so a state change from a check reaches the public answer within R (plus 5 s) instead of 60 s. The network gate's visibility cache stays 60 s. Checks, alerts and the admin page keep their pace.

**The public page.** One timer, one request at a time.

- After an answer the page waits `max(60 s, R − the answer's age)`, so a shown answer is at most about R + 60 s old. After a failed load it waits 60 s. An error while drawing is treated as a failed load: the next request comes after 60 s.
- While visible, the page looks at least every 60 s, and whenever it is shown, whether that wait has passed on either `Date.now()` or `performance.now()`, and asks as soon as it has on either. A clock set back or forward, or a sleep that pauses timers without a visibility event, cannot hold it on an old answer.
- A look costs no request. It uses the same clocks to mark the shown answer "Out of date" once it is older than the later of R and its age on arrival plus the wait chosen for it, plus 5 s. A normal refresh never marks it. A sleep, a clock set forward, or a due request that takes longer than 5 s does; a request that fails within those 5 s shows "could not be loaded" instead, never the mark.
- An answer that arrives older than R + 5 s is marked "Out of date" at once, with the list dimmed, so it never reads as live; one already shown is marked by the rule above.
- The first load runs even in a background tab, so the page is not empty when shown; after that a hidden page asks nothing.
- An open page takes a new R from its next answer.
- The page shows when the answer was built ("Updated 10:13") in the visitor's own clock, and how often it refreshes. The answer's age is measured on the server's clock, from the `Date` header when there is one, so a device clock that is off changes neither the time shown nor the warning.

**After an admin change** (monitors, windows, visibility, R itself, or a settings copy), the snapshot counts the change (`change_seq`, in the same 1-row write that marks it), and each stored rebuild records the count it read before its claim (`built_seq`).

- Until a rebuild that started after the change is stored, the stored answer follows the 60-second rules whatever R is: it is always due for a rebuild, and is served only while under 60 s old, with `max-age` counted from 60 s and `refresh_seconds: 60`.
- A rebuild that started before the change does not count: its write is refused, and the request that ran it gets its answer under the same 60-second rules.
- Clearing the claim's `dirty` flag does not end this, so neither a failed rebuild nor a second request at the same time brings the old answer back as fresh.
- Badges follow the same rule.
- Each process or isolate still keeps the row it read in memory for 5 s, so another instance can send its copy, with the full R, for up to 5 s after a change.

**History length.** `public_history_days` (in `settings`, through `PATCH /api/v1/settings`; no migration) is `null` **(default)**, 7, 30 or 90, and never comes from a public request. `null` shows every stored day, at most a year (daily rollups are kept that long), and the answer is as it was before the setting existed. A chosen length is today and the days before it, in UTC: the shares are of the time with data in those days, the open hour's counters count only if the hour is inside them, and `no_data_days` counts the days with no data at all, so they are never read as up. A day with any data counts as a day with data. The page says the length, and under each service how many days have no data ("No data: 78 days"). It shows no figure per day. A change marks the snapshot like any other admin change.

**Which monitors it shows.** `on_public_page` on a monitor (migration 0022, 1 by default) says whether the public page shows it. Existing monitors and new ones are shown, also those from an Uptime Kuma import. There is one public page, so there is one switch.

- A hidden monitor leaves no trace in any answer without a sign-in. `GET /api/status` holds only shown monitors, at both levels, so its name, state, uptime, message, sub-checks, maintenance and place in the count are missing. Its badge takes the same path as an unknown id: same 404, headers and body. The other answers without a sign-in (`/api/health`, the page's files and every 401) never depended on a monitor.
- **Hiding is written into the stored snapshot at once**, as switching off is. The write that hides a monitor and the one that takes it out of the stored `monitors` are one batch, which also marks the snapshot, so no answer read after it has the monitor, whatever R is, also when the rebuild fails. A rebuild that read the monitors before the change is refused by `change_seq`. The instance that handled the change forgets its copy; another one can send the row it has in memory for up to 5 s.
- Showing a monitor again reaches the page at the next rebuild, as any change does.
- A snapshot carries `choice: 1`. One without it was stored by a version from before migration 0022 (which can run for a moment beside the new one during a deploy, or after a rollback) and may hold hidden monitors, so it is filtered in the database before it is used, and read back in the same transaction: 1 row written and 1 more read, once.
- A rebuild reads the same rows as before, with the hidden ones left out after the read. A check reads and writes nothing more.

**Page title.** `public_title` (in `settings`, through `PATCH /api/v1/settings`; no migration) is plain text of at most 80 characters (code points), tidied and refused by the same rules as a group name. `null` **(default)** or empty is no title, and then the answer and the page are as before the setting existed.

- With a title, `GET /api/status` adds `title` at both `status` and `details`. With visibility `off` the answer is the usual 404. Badges never carry it.
- The page sets it as text, never as HTML: as its `h1` in the header, with the state as `h2`, and as the document's title. Until the first answer the tab says "Status".
- A change marks the snapshot like any other admin change. A rebuild reads one more row for it (at most 2,880 a day at R = 60).
- The settings copy does not include it, like the other settings of the page.

**Announcement.** One notice on the public page, in the `settings` row `public_notice` (`text`, `level`, `ends_at`), set through `PATCH /api/v1/settings`; no migration. None **(default)** until the owner writes one, and `null` takes it down.

- `text` is plain text of 1 to 280 characters (UTF-16 units, after line breaks are tidied to at most one empty line in a row), never read as HTML or links. `level` is `info` or `problem`. `ends_at` is a time in epoch ms that must be in the future when saved, or `null`.
- `GET /api/status` adds `notice` with those three fields at both `status` and `details`, only while it has not ended. With visibility `off` the answer is the usual 404, and badges never carry it. The settings copy does not include it, like the other public page settings.
- The page shows it above the services, also with no monitors, when the answer is out of date and after a failed load. The level is written as "Notice" or "Problem", not told by colour alone.
- A save, change or removal marks the snapshot like any other admin change, so it shows as fast as they do.
- **The end time** is checked against the server's clock for every answer, however old the stored snapshot or an isolate's copy is, and `max-age` never reaches past it. An open page takes the notice down by itself, by the server's `Date` header rather than the device's clock. That header has whole seconds, so the worst delay is under 1 s plus the time the answer took to arrive, plus the browser's own timer delay; a hidden page drops it when shown. A change of the end time, like any other change, can take until the next refresh to reach an open page. These delays assume there is no shared cache. A caching proxy in front of a Docker install that keeps the original `Date` and adds `Age` can keep the notice on an open page longer, by up to that `Age`.
- A rebuild reads one more row for it (at most 2,880 a day at R = 60).

**Reads and rebuilds.** The numbers below are at R = 60 unless a figure names R.

- A request reads that row (1 row) and serves it while it is under R / 2 old.
- Once it is older, or after an admin change, one request rebuilds it. It wins a guarded `UPDATE` of the claim time (the claim, 1 row read and 1 written; losers read 1 row and write none), then reads the visibility and the refresh setting (1 row each, one query each) and the monitor rows (about 100 rows read on D1 at 50 monitors, including the sort), then writes the row back (1 row).
- A stored date up to 5 s ahead of a request's start (its read is limited to 3 s) counts as just now, because another request claimed or built it meanwhile, so a claim holds against requests that started earlier. A date further ahead means the clock was set back and is not trusted, so after a clock correction the next request rebuilds at once.
- On Workers the read, claim and rebuild run under the request's `waitUntil()`, so a visitor who disconnects does not stop a rebuild halfway with the claim taken. No request ever waits on another request's promise.
- Claims are at least 15 s apart for the whole deployment, including the first build (when `built_at` is 0). A claim holds for 15 s, longer than the 10 s rebuild limit, so a slow build keeps its claim and its result is stored, and no build can overwrite a newer snapshot.
- Every other request meanwhile is served the previous snapshot while it is under R old, or gets 503 with `Retry-After`. That happens only when no snapshot under R old exists, for example the first request after a quiet minute. The request that wins the claim is served the new one.
- **Daily totals** are kept in the snapshot. Days before yesterday (a scan of every daily rollup: 20,000 rows at 50 monitors and 400 days) are recomputed when the day changes and at least every 6 h. They are stored at once in their own guarded write (1 row), which also marks the recent totals for a re-read so the day that moved into the history is not counted twice; so a rebuild that stops later never makes the next claim scan them again. Yesterday and today (one keyed lookup per monitor, about 500 rows on D1 when both days have rollups) are re-read every 10 minutes. Uptime can therefore lag by up to 10 minutes for hours that closed meanwhile.
- The network gate's visibility check adds 1 row per isolate per minute.

**Rows read a day** at 50 monitors, 400 days of rollups and 100,000 requests (the Free plan's daily requests), however many isolates:

| Part | Rows |
|---|---|
| Requests, at most 3 rows each (snapshot, gate check, a losing claim) | 300,000 |
| Rebuilds, at most 2,880 × about 100 | 288,000 |
| Recent totals, 144 × about 500 | 72,000 |
| History, at most 5 × 20,000 | 100,000 |
| **Total, at most about** | **760,000**, inside the 1 million budgeted for public traffic |

Measured on local D1 in `test/public-cache.test.ts`: one simulated hour across midnight at that rate over 200 isolates read 58,165 rows, two history scans included, so about 537,000 a day. A burst of 300 concurrent cold requests read 20,449 rows (one rebuild with the history scan), and the same burst on a stale snapshot 702.

**Rows written a day:** claims at least 15 s apart and successful writes at least 30 s apart give at most 5,760 (a successful rebuild is a claim and a write per 30 s, a failed one a claim per 15 s). Add the history's own write at most 5 times a day (it is written only when the stored history is due): at most 5,765. Measured: 241 in the simulated hour. These rows are in the push limit below.

**With a history length chosen**, each rebuild reads one more row (the setting: at most 2,880 a day), and the totals read only the chosen days: about 50 rows a day of history at 50 monitors, so at most 5 × 4,500 = 22,500 a day for 90 days where every stored day takes 100,000, and the recent totals read about 200 rows where they read about 500. The bound above holds for every length. Measured on local D1 for one cold rebuild at 50 monitors and 400 days of rollups: 20,452 rows with every stored day, 605 for 7 days, 1,755 for 30 and 4,755 for 90 (`test/public-cache.test.ts`). The default reads what it did before.

**Per refresh setting**, at 50 monitors, 400 days of rollups and 100,000 requests a day. Bounds are worked out as above. Measured is one simulated hour across midnight on local D1 at that rate over 200 isolates, the two history scans taken out and counted at 5 a day (`test/public-cache.test.ts`, run on 2026-12-24). Recent totals are re-read at the first rebuild 10 minutes after the last read, so every 4th rebuild at 300 and every 2nd at 900. Writes at 300 and 900 assume rebuilds succeed; a database failing every rebuild can still claim every 15 s, so the 5,765 worst case holds for every setting.

| A day | Every minute (60) | Every 5 minutes (300) | Every 15 minutes (900) |
|---|---|---|---|
| Rebuilds, at most | 2,880 | 576 | 192 |
| Rows read, bound | 760,000 | 529,600 | 467,200 |
| Rows read, measured | 458,648 | 214,424 | 160,592 |
| Rows written, bound | 5,765 | 1,157 | 389 |
| Rows written, measured | 5,789 | 1,181 | 413 |
| Requests from one page open and visible all day | 1,440 | 288 to 576 | 96 to 192 |
| Such pages that use up 100,000 requests | 69 | 173 to 347 | 520 to 1,041 |

- A page alone asks every R, because its own request rebuilds the snapshot. When other visitors keep the stored answer warm, it arrives up to R / 2 old and the page asks again sooner, so up to twice as often. After an admin change, while the 60-second rules apply, and after a failed load it asks every minute.
- The measured writes are an hour times 24 and include the hour's day-change writes, which happen once a day, so they sit a little above the bound.
- Requests are the larger cost: every open page and every embedded badge a browser reloads is a Worker request, and push senders share the same 100,000. A browser keeps a badge for what is left of R, so at 900 a page that shows a badge and reloads often asks at most once per 15 minutes for it.

**Badge.** `GET /api/badge/<id>.svg` answers a small plain SVG badge for one monitor: its name and state word (Up, Degraded, Down, Paused, Maintenance or No data). Its headers forbid scripts and framing, and the name is escaped.

- It comes from the same stored snapshot, with the same cache time: browser `max-age` of what is left of R, at most R + 5 s with the clock tolerance. It is served while the stored snapshot is under R old (R + 5 s with the clock tolerance), so a slower refresh lets a badge be as old as the page and no older.
- Badge answers also send `CDN-Cache-Control: no-store` and `Cloudflare-CDN-Cache-Control: no-store`. Some CDNs cache SVG files by default, and these headers tell a CDN that reads them not to. A shared cache that reads only `Cache-Control` may keep a badge for the remaining cache time, as a browser does ([RFC 9213](https://www.rfc-editor.org/rfc/rfc9213.html#section-2.2)). The same holds for `/api/status`, which does not send them.
- An unknown id, a monitor hidden from the public page, and visibility `off` answer the same 404. Switching off is written into the stored snapshot at once, so a badge answers 404 even from an old stored snapshot that says `off`. After public status is switched off, the server answers 404 with `Cache-Control: no-store`; another isolate can send a badge from the row it has in memory for up to 5 s. A browser or a shared cache can use an earlier badge while its `max-age` lasts, and a cache that cannot reach Canary may use it after that ([RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.html#section-4.2.4)).
- A badge answers 200 with a small grey badge that says "unknown", carries no monitor name and is sent with `Cache-Control: no-store` when the stored snapshot is older than R, cannot be read or rebuilt, or does not say whether public status is on, and when a badge loses the first claim while no snapshot exists yet. So a page embedding it shows no broken image, and nothing can be cached. Unlike `/api/status`, a badge never answers 503.
- When the stored snapshot is older than the rebuild interval, one request rebuilds it. The other badge requests read the stored row again at most five times, pausing 50, 100, 150 and 200 ms between reads (about half a second in all). If a stored answer is still within the public limit when they stop, it is served with its remaining cache time, as `/api/status` would serve it while another request rebuilds; otherwise the badge is the grey "unknown" one. Each try reads the clock again, so a claim another request made meanwhile counts as recent rather than as a clock set back.
- A failed read or rebuild holds off both badges and `/api/status` for 5 seconds without reading the database: `/api/status` answers 503 with `Retry-After`, and a badge answers the grey "unknown" badge.
- A snapshot that has never been built (a placeholder left by a failed first build, `built_at` 0) is not trusted as `off`, and a badge may claim and start that first build after the same 5-second pause. So badges recover by themselves once the database works again.

### Admin page reads

Every admin monitor answer carries the monitor's last 30 UTC days and their shares (see API and access). The monitors page may stay open all day in several tabs and poll the list every 30 to 60 s, so a list never reads 30 days of every monitor.

- One row in `settings` (`days_snapshot`) holds every monitor's settled days: those that ended more than 1 h ago (the last hour of a day reaches the rollups at the first evaluation after midnight).
- Today, and yesterday while it is not settled, come from one keyed lookup per monitor in the same query as the monitor rows, and each monitor's open hour from its row, whatever day that hour belongs to.
- The copy is built from the daily rollups (about 29 rows per monitor) and stored by one statement (1 row written, 2 the first time), in one batch with a new read of the monitor rows, so nothing is counted twice or missed. It is rebuilt when the day changes, when it is marked stale, and at least every 6 h as a safety net.
- If the copy cannot be written, the list answers from the rollups it read and logs the error.
- The copy is about 1.2 KB per monitor, so D1's 2 MB limit for a value would be reached at about 1,650 monitors, far above the 50 results a minute Cloudflare Free supports.

**Marking stale.** An hour of a day that has already ended can be closed late, for example when a monitor paused before midnight is resumed and then pushed or checked the next morning, or when Canary was not running past midnight.

- Every such write goes through the state engine, which adds to its batch an update of the copy that marks it stale when the copy already holds that day. So the list and the monitor's own answer agree at once.
- That statement is added only to writes whose daily rollup is for a day before the write's own day (about one per monitor a day, the close of the last hour after midnight). It reads 2 rows on local D1, and writes 1 row only when it marks the copy, which happens at most once between two rebuilds.
- Because the rebuild reads the rollups and writes the copy in one statement, a late write lands either before it, and is in the copy, or after it, and marks it.

**Measured** on local D1 in `test/history.test.ts` with 50 monitors and 400 days of daily rollups up to the current time:

- A list read 101 rows before the 30 days existed (monitor rows and alert status) and 152 now, 201 in the hour after midnight, and 1,851 when it rebuilds the copy. Two tabs polling every 30 s all day therefore read about 880,000 rows a day, about 50% more than before, plus about 25,000 for rebuilds and the hour after midnight, and write a few rows.
- One monitor's answer reads 32 rows, its uptime by period and changes (`/uptime`) 240, its bars (`/history`) 535, and the installation's facts (`/installation`) one row per monitor. Only the list is meant to be polled.

### Runaway senders

A push identical to the last written one returns 200 and writes nothing, but only if it would change neither the stored state nor a TTL.

- For a push to the monitor itself, "identical" means the same `status` and `msg` within the smaller of 30 s and the monitor's grace, so a dropped push cannot cause a missed push for a sender that keeps to its interval.
- A sub-check push without `ttl` is dropped when it repeats that sub-check's `status` and `msg` within 30 s.
- A sub-check push with `ttl` is never dropped as a duplicate.

A dropped push does not move the deadline, because moving it would cost a written row. The exact cost: after a dropped push at time *t*, the next push must arrive by the last written push + interval + grace, which is at least interval after *t* (the window is at most the grace). A sender that keeps to its interval never misses. One that also relies on its grace after a dropped push can be marked missed early, by up to the smaller of 30 s and the grace. For example, interval 60 s and grace 10 s with pushes at 0, 9 (dropped) and 71 s is `down` at 70 s.

Beyond that, writes are limited per clock hour, in two separate parts, so sub-checks can never cause the monitor's own push to be refused.

**The monitor's own pushes** are counted. Up to `max(120, 2 × ⌈3600 / interval⌉)` an hour are written, where 120 is the monitor's limit **(default, adjustable per monitor)**. Above that, a push is still written once half an interval has passed since the last written one.

- A sender that pushes steadily, at least once per interval, therefore never misses its deadline, however often it pushes: for example interval 60 s, grace 10 s, pushed every 20, 25 or 29 s, including a sender that waits as `Retry-After` says.
- A sender that pushes in bursts can still miss it, because the push that is written may be the first of a burst: for example interval 60 s, grace 10 s, five pushes 5 s apart and then 60 s without one.
- Above the allowance, a state change in the monitor's own push, such as `down` or a recovery, is written only if it arrives once half an interval has passed. A sender that repeats it is recorded up to half an interval late and never later than the next clock hour (29 s at a 60 s interval, 30 minutes at 1 h). A sender that does not repeat it loses it.

**Sub-checks** share one budget per monitor of `max(1500, 25 × ⌈3600 / interval⌉)` **rows written an hour**, counted in D1 rows.

- A push costs its monitor row (1), plus 4 for each event and 3 for each alert it causes, plus up to 2 for each rollup it closes. A TTL expiry costs 1, plus its event and alert.
- A push that would take the monitor's sub-checks over the budget is refused. An expiry is never refused, but counts.
- At Cloudflare's shortest push interval of 60 s the budget is 1,500, and 20 sub-checks pushed once a minute use 1,200. On Docker, where the interval can be as short as 10 s, the budget grows with the interval so that 20 sub-checks pushed once per interval still fit: 3,000 rows at 30 s, 9,000 at 10 s. No D1 quota applies there; the rows are SQLite writes on the local disk.
- The cost: one looping sub-check can use up the budget for the other sub-checks of the same monitor. A sub-check with a TTL then shows "expired"; one without a TTL keeps its last written state, so a `down` pushed to it is not recorded and the monitor can show `up` until the next hour.

**Over a limit**, Canary returns 429 with `Retry-After` and writes nothing. For a sub-check it is the time to the end of the clock hour. For the monitor's own push it is the time until half an interval after the last written push, or to the end of the hour if that is sooner, in whole seconds rounded up, so a sender that waits that long is accepted. Refused pushes still use the account's daily Worker requests and D1 reads.

### `push_limit_per_hour` maximum

The API caps `push_limit_per_hour` at **120** on Cloudflare, the default. On Docker there is no D1 quota and the cap is 86,400 (one written push a second). A monitor that stored a higher limit under an earlier version (138 was allowed) is held to the cap at run time on Cloudflare: its pushes are counted against 120.

From the worst-case table below, at a 60 s interval:

- own pushes are `8 × (limit + 120)` rows an hour, sub-checks take at most 1,660, closing the hour 5 and sending 120, so a monitor writes `8 × limit + 2,745` rows an hour, `192 × limit + 65,880` a day;
- with the scheduler's 2,880 rows a day, retention's 1,680 and the public snapshot's 5,765, that is `192 × limit + 76,205`;
- a reserve of at least 700 rows a day is kept for every other monitor: 120 gives 99,245, leaving 755; 121 gives 99,437, leaving 563.

A limit below 120 does not lower this worst case, because a 60 s monitor may always write `2 × 60` pushes an hour.

**With `HEARTBEAT_URL` set**, a tick that gives up a batch writes two more rows: the pending mark in the batch, and the end of the hour after the heartbeat (measured: 5 rows a tick without the URL, 7 with it). A give-up every tick therefore sends 240 rows an hour instead of 120, and the worst case becomes `192 × limit + 79,085`: 120 gives **102,125**, over the 100,000 quota. That needs a sender changing state at the limit and a channel refusing every message for good at the same time; ordinary retries give up about every 15 minutes.

**The settings copy** adds to this on Cloudflare (see Cost under Settings copy): an unchanged daily copy makes the worst case 102,128, and the hourly retry while a name cannot be looked up 102,200.

### Worst case for one monitor

With alerts on and the shortest push interval of 60 s, in D1 rows an hour:

| Part | Rows an hour |
|---|---|
| Own pushes: 120, then one every 30 s (120 more), each changing the state (1 + 4 + 3) | 240 × 8 = 1,920 |
| Sub-checks: the budget, plus at most one expiry per sub-check after it runs out (20 × 8) | 1,500 + 160 = 1,660 |
| Closing the hour: an evaluation and two rollups | 5 |
| Sending its alerts: a claim and one more write a tick, at most (60 × 2); with `HEARTBEAT_URL` set, a give-up every tick adds 2 more (pending mark and end of the hour): (60 × 4) | 120 (240 with `HEARTBEAT_URL`) |
| **Total** | **3,705 an hour, 88,920 a day (3,825 an hour, 91,800 a day with `HEARTBEAT_URL`)** |

- A missed deadline adds an event and an alert, but needs 70 s without a push, which costs more own pushes than it adds.
- Reminders add nothing here: a monitor that changes state all the time is never down for the hour the shortest interval needs. An hour in which it does stay down replaces its 1,920 rows of own changes with at most 2, so the reserve stays 755 (725 with the agent).
- Sending is counted per tick, not per alert, so a broken destination (a claim and a retry or give-up write every tick) is inside the 120; with `HEARTBEAT_URL` set, inside the 240.
- Without `HEARTBEAT_URL` one runaway monitor stays under the daily quota of 100,000, but takes up to 89% of it. With the scheduler's 2,880 rows a day, retention's 1,680 at most for a handful of monitors and the public snapshot's 5,765, that is 99,245, and 755 rows are left for every other monitor: less than one one-minute monitor. Two runaway monitors exhaust the quota in about 13 hours.
- With `HEARTBEAT_URL` set the same worst case is 102,125 (102,128 with an unchanged daily copy), 2,125 over the quota.
- **With the fallback email on**, this monitor writes no more while mail works. If its channel refuses for good while the mail server fails as well, it writes about 460 more an hour (461 to 464 measured at 480 changes an hour), because each alert is kept for its email and marked: about 11,000 over a whole day, which takes that case to about 110,000, over the quota.
- A runaway writes about 450 events an hour, more than retention deletes (30 an hour), so its events outlive 90 days until it stops. That costs storage, not writes.
- A shorter push interval or a higher limit raises the first part (own pushes at a 30 s interval: 3,840 an hour), which is why Cloudflare's shortest push interval is 60 s.

**A failing or flapping web monitor** costs less. Checked every minute with alerts on, it writes 60 rows an hour for its results and 5 for closing the hour. Counting failures adds nothing, and neither does staying `down`. Each change of state adds 9: 4 for the event, 3 for the alert and 2 for sending it. The most changes come from N failures followed by one success, over and over, where N is `failures_for_down`:

| N | Changes an hour | Rows an hour | Rows a day |
|---|---|---|---|
| any, healthy or steadily failing | 0 | 65 | 1,560 |
| 1 | 60 | 605 | 14,520 |
| 2 (default) | 40 | 425 | 10,200 |
| 3 | 30 | 335 | 8,040 |
| 10 | about 11 | about 163 | about 3,920 |

605 is no new maximum: a monitor that alternates between `up` and `degraded` already changes state at every check. So the worst case above and its reserve of 755 rows stay the same. That reserve does not cover many monitors that flap at every check. With the 10,325 rows of the scheduler, retention and the public snapshot, six such monitors stay under the quota for a day and seven do not.

Measured on local D1 over a full clock hour, with a tick every minute:

- a sub-check with `ttl=5` pushed every 10 s, plus the monitor every 60 s, wrote 1,559 rows (5,509 without the budget);
- 20 sub-checks expiring and changing state on every push, plus the monitor itself alternating on every push it can write, wrote 2,424 (57,672 for a similar sender without the budget);
- the monitor's own pushes alone, pushed every second and alternating, reach 1,886 of their 1,920 (counted from the writes, events and alerts on `node:sqlite`).

### Simulated day

`node scripts/simulate-day.ts` runs 1,440 one-minute ticks through the real scheduled tick with Cloudflare's limits, and 10 pushes a minute through the real push routes, at 40 pull and 10 push monitors, on Miniflare's local D1 with injected time, from a database holding 90 days of history, with `HEARTBEAT_URL` set and no agent. It counts rows from D1's own result metadata. Results on 2026-12-25, against the Free plan's limits as stated on 2026-12-23 in Cloudflare's [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/):

| A day | All healthy | Ordinary failures | Bad day | Free plan |
|---|---|---|---|---|
| Rows written | 80,070 | 80,913 | 78,922 | 100,000 |
| Rows read | 777,527 | 784,005 | 846,736 | 5,000,000 |
| Subrequests a tick, highest | 41 | 42 | 50 | 50 |
| Queries a tick, highest | 4 | 8 | 8 | 50 |

- Ordinary failures: three pull monitors down 5 minutes every 2 hours, one sender silent for 5 minutes every 6 hours and one pushing `down` for 3 minutes every 3 hours.
- Bad day: in addition, from 00:30 a third of the monitors down and every alert webhook failing.
- The writes are about 1,544 rows a monitor a day plus the scheduler's 2,880, as computed above. The public status snapshot, not simulated, adds at most 5,765 and its reads at most about 760,000 (see Public status snapshot), so the total stays under both quotas.
- These are simulated figures: production D1 may count rows differently, the other projects on the account share the quota, and Workers CPU time cannot be measured locally.

## API and access

**Health.** `GET /api/health` answers 200 `{"status":"ok"}` while the scheduler's last-run time is at most 240 s old (the same limit after which Canary counts itself as not running) and no more than 300 s in the future. Otherwise it answers 503 `{"status":"unavailable"}`: before the first tick, after a stopped timer, or while the database refuses work, as when D1's daily quota is used up.

- Nothing else is in the answer, which is `no-store`.
- It reads one row, `scheduler_state` by primary key, with a 2 s limit; a read that fails or takes longer is unavailable.
- A clock set back leaves the last-run time ahead, since it never moves back. A board without a clock battery that starts after a power cut with its clock behind the last stored tick is unhealthy until its clock catches up.
- On Node and Docker, the first 60 s after the server starts count as healthy if that read succeeds and no scheduler tick has failed since the start. So a container that has just started, or that starts on a database whose last tick is old, passes the image's health check before its first tick, while one whose ticks fail is unhealthy within seconds of a start. A Worker has no such start: until its first cron tick it is unavailable.
- The route is inside the network gate like everything else, except the loopback health check on Node.

**Admin token.** CRUD under `/api/v1` with one admin Bearer token, set as a Worker secret or environment variable (`ADMIN_TOKEN`) **(default)**.

- The token must be at least 32 characters and contain no whitespace. Comparisons are constant-time (SHA-256 digests compared byte by byte).
- When the token is unset, short or invalid, every `/api/v1` route refuses with 503 and the Node server logs why; the health route still answers.
- No endpoint runs SQL or restarts anything. The admin token is never returned.

**Routes:** `POST /api/v1/session` (sign-in), `DELETE /api/v1/session` (sign-out), `GET|POST /api/v1/monitors`, `GET|PATCH|DELETE /api/v1/monitors/:id`, `POST /api/v1/monitors/:id/pause`, `/resume` and `/check`, `POST /api/v1/monitors/pause` and `/resume` (all monitors), `POST /api/v1/monitors/bulk` (chosen monitors), `GET /api/v1/monitors/:id/uptime` and `/history`, `GET /api/v1/installation`, `GET|POST /api/v1/maintenance-windows`, `GET|PATCH|DELETE /api/v1/maintenance-windows/:id`, `POST /api/v1/maintenance-windows/:id/end`, `GET|PATCH /api/v1/settings` (`visibility`, `public_refresh_seconds`, `public_history_days`, `public_title`, `public_notice`, `standby_for` and `canary_url`), `GET|PATCH /api/v1/agent`, `POST /api/v1/agent/secret`, `GET /api/v1/agent/preview`, `POST /api/v1/agent/test`, `GET|PATCH|DELETE /api/v1/fallback-email`, `POST /api/v1/fallback-email/test`, `POST /api/v1/sync` (authorised by `SYNC_TOKEN`), and `GET /api/v1/sync` and `POST /api/v1/sync/confirm` (admin).

- Every route other than sign-in and the copy endpoint rejects a missing or wrong credential with 401. An `Authorization` header is checked as a Bearer token only.
- Admin responses carry `Cache-Control: no-store`.

**Session.** Sign-in exchanges the token (in a JSON body or as a Bearer header) for a signed session cookie named `canary_session`: `HttpOnly`, `SameSite=Strict`, `Path=/`, `Secure` over HTTPS (including a trusted proxy's `X-Forwarded-Proto: https`), and a 7-day `Max-Age`.

- The value holds only an expiry and an HMAC signature keyed from the admin token, never the token. Nothing is kept in `localStorage`.
- Requests that change data (anything but `GET`, `HEAD`, `OPTIONS`) with a cookie must also have an `Origin` matching the request's origin, or they get 403. Bearer requests need no `Origin`.

**Push tokens** are random, one per monitor, and authorise pushes to that monitor only.

- A push monitor may be created with a caller-supplied `push_token` of 10 to 32 characters from `A-Z`, `a-z`, `0-9`, `_` and `-`. That is enough to hold Uptime Kuma's 10- and 32-character alphanumeric tokens and at least about 59 bits of randomness.
- It is refused on pull monitors and on update. A token already in use is refused with 409 `push_token_in_use` without naming the monitor.
- Push tokens are returned to the admin API so a sender can be configured. They are never public and never logged.
- Docs show `POST /api/push` with the push token as a Bearer token. The token-in-URL form stays for compatibility, but the URL ends up in proxy logs with `POST` as well as `GET`.

**Notification secrets** (`notify_telegram_bot_token`, `notify_webhook_url`, `notify_ntfy_token`, `notify_gotify_token`, `notify_email_password`) are write-only: the API never returns them, only `notify_telegram_bot_token_set`, `notify_webhook_url_set`, `notify_ntfy_token_set`, `notify_gotify_token_set` and `notify_email_password_set`. Omitting them on update keeps them; `null` clears them; setting `notify_type` to `null` clears the notification settings and secrets.

**Groups.** A monitor has an optional `group` (column `group_name`, migration 0009), for the admin list only; there is no groups table. The public status endpoint never returns it.

- White space is trimmed and each run of it becomes one space; empty is no group; at most 64 characters.
- Control and format characters are refused, except the zero-width joiner that emoji use. Text that is not valid Unicode, or has no visible character, is refused too.
- A name that matches another monitor's group ignoring case takes that group's spelling.

**Several monitors at once.** `POST /api/v1/monitors/bulk` pauses, resumes, groups, shows or hides on the public page, sets the alerts of, or deletes up to 500 chosen monitors. Each follows the rules of the single-monitor action. A monitor that cannot be changed is left as it is and listed in `refused` with the reason; the others are changed.

- A timed pause leaves an open-ended pause as it is, as pause-all does.
- When resuming would exceed the Cloudflare budget, every chosen monitor with an open-ended pause stays paused, so none is picked over another. Chosen monitors that already count (timed or maintenance pauses) resume.
- On Cloudflare one bulk delete takes at most 50 monitors (more is 400). Their history goes with them, and each row removed is a row written: about 530 a monitor with a year of daily and a week of hourly figures, as measured on local D1, so about 27,000 of the day's 100,000 writes for 50. Single and repeated deletes are not limited.
- Alert settings are written from the request only, never from another monitor's row, and turning them off empties every one. An address, token or email password that does not carry over to the new channel is emptied. The write matches each monitor's `rev` and is tried again for a monitor that changed meanwhile.
- The number of D1 queries does not grow with the number of monitors (a `batch()` counts as one), so 500 stay inside 50. A request that loses a race reads and writes again, as a tick does.

**Uptime figures.** Days are UTC days, as the daily rollups are. A day or hour without data is `null`, and shares are of the time with data, `null` when there is none, so unknown time never reads as uptime.

- Every admin monitor answer adds `days_start`, `days` (30 days, today last, the open hour included) and `uptime_30d`.
- `GET /api/v1/monitors/:id/uptime` gives the shares over `24h` (the current hour plus the 23 before it, so 23 to 24 hours), `7d` (the current hour plus the 167 before it) and the same 30 days. It also gives the 20 newest state changes from `events` (kept 90 days; pauses and "no data" are not stored as changes). A recovery carries the time since the monitor stopped being up, measured as its alert measures it, or `null` when that start is more than 40 changes back.
- `GET /api/v1/monitors/:id/history` gives the hourly figures of the last 168 clock hours and the daily figures of the last 365 days.
- `GET /api/v1/installation` gives the target, its limits, the checks a minute the budget counts now (web, results and keyword checks; rounded to 6 decimals), the keyword body limit in bytes, whether unverified certificates are possible, and whether `HEARTBEAT_URL` is set, never the URL.
- Canary does not store when the heartbeat was last sent or which alerts were delivered, so neither is offered.

**Pause.** `POST /api/v1/monitors/:id/pause` takes an optional `{ "duration_seconds": n }`. No body is an open-ended pause, and a body sets `paused_until`. Pause-all does the same for every monitor. `resume` clears both.

- The engine operations are `setMonitorPaused` and `resumeDueMonitors` (with `dueResumeIds`).
- Each scheduler tick resumes the timed pauses that have ended itself: its monitors scan also selects `paused_until <= now`, and it writes the `set_paused` operations, which re-check the end time, in its write batch.
- Resuming raises no missed-push alert.
- `pause_reason` stores `manual` or `maintenance` (NULL, including rows from before migration 0007, reads as manual); resuming clears it.

**Limits enforced on write.** Any broken limit is refused with 400.

- `interval_seconds` at least 60 on Cloudflare and 10 on Docker/Node; `grace_seconds` and `interval_seconds` at most one year.
- `push_limit_per_hour` 1 to 120 on Cloudflare and 1 to 86,400 on Docker/Node.
- `timeout_ms` 1 to 8000 on Cloudflare and 1 to 30,000 on Docker/Node (the scheduler's limits).
- `keyword`: at most 200 Unicode characters, no control characters, valid Unicode, empty or `null` for none. Refused on push monitors, and refused together with `HEAD` when `method` or `keyword` is part of the request (on create or update), or when the request turns on `keyword_inverted`.
- `failures_for_down`: a whole number from 1 to 10. Refused on push monitors.
- `keyword_inverted` needs a keyword; removing the keyword turns it off. `json_path` and `json_value` take the same text rules as `keyword`, go together, and are refused with a keyword, with `HEAD` and on push monitors.

**Budget on Cloudflare.** A create, update, resume or resume-all that would take pull checks over 40 a minute, pull and push together over 50 results a minute, or keyword checks over 4 a minute is refused with 400 `over_budget` and the reason.

- A pull monitor that follows redirects counts as 4 pull checks, and each keyword monitor counts one keyword check per run.
- The comparison is the exact fraction. `budgetUsage` rounds to 6 decimals so a full budget shows as its limit, not 4.000000000000001.
- A change that does not raise the use of a budget already over its limit (a rename, a slower interval, removing a keyword, a monitor without one) is allowed, so an installation copied into the database over budget can be edited back down. This applies to the pull, total and keyword budgets.
- The keyword refusal is pinned to the keyword field in the form.
- Paused monitors are left out except timed pauses, which resume by themselves.
- Pause-all with a duration leaves open-ended pauses open-ended. Turning one monitor's open-ended pause into a timed one runs the budget check first.

Changing interval or grace credits the elapsed time under the old deadline, then moves a pending deadline to one new period from the change, in the same `rev`-guarded batch.

**Public visibility** is one setting, stored in the `settings` table and changed with `PATCH /api/v1/settings` (`{"visibility":"off"|"status"|"details"}`): `off` (default on both targets), `status` (state and uptime), `details` (adds check names and messages). It is enforced on the server. Target URLs, tokens, notification settings, keywords, results, and sub-check state at the `status` level are never public.

**Public endpoint:** `GET /api/status`.

- When visibility is `off` it answers 404 `{"error":"not_found"}` and reveals nothing else.
- At `status` it returns `{"visibility":"status","refresh_seconds","updated_at","monitors":[{"name","state","uptime":{"up","degraded","down"},"maintenance":null|{"ends_at"}}]}`; at `details` each monitor adds `message` and `checks: [{"name","state","message"}]`.
- `maintenance` shows an active maintenance window's end time at both levels and never its name.
- `state` is `up`, `degraded`, `down` or `null` for no data or paused. `uptime` holds the three time-weighted shares of daily rollups plus the open hour's counters (all zero when there is no data).
- `refresh_seconds` is 60, 300 or 900 (see Refresh setting), and `updated_at` the time in epoch ms when the snapshot was built.
- The answer comes from the public status snapshot (see Public status snapshot), whatever the query string.
- Monitors with `on_public_page` 0 are not in it (see Which monitors it shows), and a page title adds `title` (see Page title).
- While there is an announcement that has not ended, the answer adds `notice` (see Announcement).
- When `public_history_days` is set, the answer adds `history_days` (7, 30 or 90) and each monitor `no_data_days` (see History length).
- Its `Cache-Control: public, max-age=N` gives what is left of R after the snapshot was built. So while the answer is fresh, the stored copy and the browser's together are never more than R + 5 s old (65, 305 or 905 s: R, plus the 5 s a stored date may be ahead of a request's clock), for states and for the visibility alike. A visibility change or a hidden monitor is written into the snapshot at once, and any other change reaches it at the next rebuild.
- Each process or isolate keeps the row in memory for 5 s, and an admin change through the API forgets that copy. On Node, concurrent requests share one read; on Workers a pending read belongs to the request that started it and is never shared.
- A failed read or rebuild is not cached: the endpoint returns 503 `no-store` with `Retry-After`, and that isolate refuses without reading for 5 s.
- Reading the snapshot or claiming it times out after 3 s, and a rebuild after 10 s.
- If reading visibility fails, or takes more than 2 s, the gate refuses outsiders.

### Settings copy

The main Canary copies its monitors and maintenance windows to its backup, in one direction only.

**Settings.**

- `SYNC_TOKEN` (at least 32 characters, no whitespace, compared in constant time) is set on both Canaries. Unset, the copy endpoint answers 503 `sync_disabled` and a Canary sends nothing.
- `SYNC_URL` (the backup's address; `https`, `http` only for localhost, no credentials, no path or query) is set on the main Canary only.
- A Canary sends only when both `SYNC_URL` and `SYNC_TOKEN` are valid, and only to `SYNC_URL`'s origin, without following redirects. A Canary without `SYNC_URL` never sends.
- A Canary with `SYNC_URL` set never accepts a copy and answers 409 `sync_url_set`. This also ends a Canary that accepted a copy before `SYNC_URL` was set.
- Nothing is guessed from `standby_for`, `HEARTBEAT_URL` or received copies.
- The sync token opens `POST /api/v1/sync` and nothing else, and that endpoint stays behind the network gate: the main Canary's address must be in the backup's `ALLOWED_CLIENTS`.
- A missing local token says "SYNC_TOKEN is not set here"; the backup's endpoint answers a missing token with "The backup has no SYNC_TOKEN".

**`degraded` because of the copy** follows one rule: `SYNC_URL` is set on this Canary (even if it is not valid), a copy has succeeded before, and none has succeeded for 2 days, whatever the reason (token missing or wrong, address wrong, backup refusing). A Canary without `SYNC_URL` is switched off on purpose and never reports `degraded` because of the copy, whatever its stored state says. To switch the copy off on the main, remove both `SYNC_URL` and `SYNC_TOKEN`. After 2 days without a successful copy the main Canary's heartbeat says `degraded` with `msg=settings copy failing`, so `Home Canary` turns degraded and alerts, and the backup treats the main as not alive.

**Switched off and on again.** While the copy is off or misconfigured on the main, its state is marked `needs_copy`, so the first copy after the settings work again sends the full set. The backup always compares the rows it really holds with the payload, not only the fingerprint, so edits or deletions made on the backup while the copy was off are replaced by the main's settings. If only the backup was switched off, edits or deletions on the backup wait for the next change on the main or the daily copy.

**When it runs.** Inside the existing scheduler tick, with no new timer: when the snapshot's SHA-256 fingerprint changed, once a day, or again 60 s after a failed attempt. A quiet tick reads the rows to build the snapshot and sends nothing. A copy uses one subrequest and its own timeout.

**Format.** `version` 1, `main_id` (a random id stored with the main's copy state, new for a new database), `fingerprint`, `monitors`, `windows`, `keep` and `skipped`.

- The backup validates every field strictly. It refuses an unknown version, an unknown field or a value out of range with 400 `unsupported_version`, `unsupported_field` or `invalid_copy`, and keeps its last copy; the main shows the reason. A reply whose version the main does not know is refused too.
- Error answers never echo the body, so a push token cannot appear in one.
- No notification setting is copied: `alerts` says only whether the main monitor has a channel, and the backup uses its own channel from its `Home Canary` monitor (`standby_for`).
- Push tokens travel in the HTTPS body because senders use the same token on both Canaries. They are never logged or returned by the copy.

The inverted switch and JSON check are sent only when set, so a backup on an older version refuses a copy only while a monitor uses them.

`remind_hours` is sent only when set, and only to a backup whose last answer said `"reminders": true`. An older backup therefore keeps taking copies, without reminders. If a backup goes back to such a version, it refuses one copy and gets the next, a minute later, without the field.

**The public page.** The backup has its own visibility, title and other page settings, and none of them is copied. Which monitors are hidden is copied as `on_public_page: false`, in `monitors` and in `keep`. A shown monitor is sent without the field, so a backup from before migration 0022 refuses a copy only while a copied monitor is hidden. It then keeps what it has, and nothing is deleted.

- The main sends the header `canary-public-choice: 1` with every copy. With it, a monitor without the field is shown. Without it (an older main, or a proxy that drops the header) the choice is not known: the backup keeps what its copy has, and a new copy starts hidden.
- Copies that started hidden are shown by the first copy with the header: within a minute of a change, or a day after the main is updated.
- A change of the choice is applied in the copy's own batch, and a hidden monitor is taken out of the backup's stored snapshot there too. For a `keep` entry it is the only thing changed.
- **Limits.** Until a copy succeeds, the backup shows what it had: about a minute normally, longer while it cannot be reached, and until it is updated when it is the older one. A backup rolled back to a version from before migration 0022 shows its hidden copies while its page is on, so turn the page off first.

**What is copied:** monitor name, type, interval (at least 60 s), grace, URL, method, expected status, timeout (at most 8 s), latency threshold, redirects, keyword and whether it is inverted, JSON check, failed checks until down (sent only when it is not 2, so a backup from before migration 0021 refuses a copy only while a monitor uses another number; a copy without it means 2), group, push token, push limit (at most 120), manual pause and its end time, maintenance pause (with the windows), whether it alerts, and its reminder interval.

- Skipped and listed: pull checks at private or local addresses, names resolving to one (resolved on the main Canary), the backup's own origin, and `ignore_tls` checks. The exception is a check whose exact origin the backup has a home route for: it is copied, also with `ignore_tls`.
- The backup lists the origins of its home routes as `home_routes` in its answer to every authorized copy it can read, refusals included, when it has any. The main stores the list and uses it from its next copy on, so no home address leaves before the backup has listed it. A backup without the list, such as an older version, gets no home check. The main keeps at most 100 entries, and only `http` and `https` origins.
- The backup also answers `port_checks: true`. Without it, as from an older version, the main leaves port checks out, so the rest of the copy still goes through; an old backup would refuse all of it. A port check a Worker may not make (port 25, or a host that is or resolves to a Cloudflare address) is left out too. Neither is in the payload's `skipped`, because an old backup refuses a reason it does not know: only the main lists them (`old-backup`, `port`), and they count in the fingerprint.
- A web check with a login or request headers is left out, also with a home route. Like the bot token, they never leave this Canary, and without them the backup would report the page as down. The payload does not mention the monitor, so a backup of any version takes the copy; only the main lists it (`login`), and it counts in the fingerprint. A copy the backup already has is deleted by the next copy. A login typed on a copied monitor while the copy was off is removed by the next copy too.
- A copy with monitors sent because of a route lists their origins as `home_routes`; a copy without any has no such field.
- When a route is gone, the backup refuses a copy that still lists it (400 `invalid_copy`), and the main leaves the monitor out a minute later. Until then the copied monitor gives no result ("This Canary has no route to this device"). A failure that says nothing about routes, such as a 503 or 409 without the list, keeps the stored list.
- A pull check whose origin is `SYNC_URL`'s or `HEARTBEAT_URL`'s is skipped as the backup itself, with reason `backup`. It is listed as "this is the backup itself" and is not counted among the home checks. The guide explains a backup reachable under a second hostname.
- The count of home checks is stored on the backup and added to the message sent when the main Canary goes silent (`N checks at home aren't being watched`). The count includes copied checks whose home route gives no result at that moment, for example because the tunnel is down.
- Windows are copied with their fields and early end. Their monitor ids are mapped to the backup's copied monitors. A window covering all monitors covers every copied monitor and never a hand-made one, and a window left covering none is not copied.

**Unknown names.** A name that cannot be looked up (the resolver fails or returns no addresses) is neither home nor public: its monitor is named in `keep`, with no address and no setting except `on_public_page` when it is hidden (see The public page above).

- The backup leaves its existing copy as it is apart from that choice, still watched and alerting, and lists it as "couldn't look up its address yet" only if it has no copy.
- A monitor deleted on the main is in neither `monitors` nor `keep`, and is deleted.
- Each `keep` entry carries `since`, when its name first could not be looked up; both dashboards name the copies kept that way and since when.
- The next copy (a change, or the daily one) tries again, and one retry an hour runs while `keep` is non-empty and the sole reason is an unknown name. After a failed hourly retry the next attempt is a minute later, like any other failure.
- Nothing remembers past lookups in memory.

**Marking and safety.**

- Copied rows carry `copied_from` (migration 0011), the main row's id. A row without it was made on this Canary by hand, and a copy never changes or deletes it.
- Copied monitors and windows are read-only through the admin API (403 `read_only`); pause-all and resume-all skip them.
- A copy updates copied rows in place and keeps state, events, alerts, delivery state, failure counts (reset only when the check settings changed) and history. So it never restarts a hold, resends a told failure or loses a recovery.
- Pause and interval changes go through the state engine, so a resumed monitor gets a fresh deadline.
- The backup takes a settings lease (`sync_lock`, 30 s) before applying, so two copies never overlap.
- A push token clash names the hand-made monitor that holds the token.

**The backup's channel.**

- A copy with any monitor that should alert needs `standby_for` to name an existing monitor with an alert channel. Otherwise it is refused with 400 `no_alert_channel` and the message "On the backup, open Settings. Under Backup mode, choose the monitor that watches the main Canary, and give it an alert channel.", and earlier copies keep their channel.
- If `standby_for` is unset or its monitor is deleted later, copied monitors keep the last channel they had and alert at once; the backup's status reports `channel_problem` and Settings shows it.
- On every tick of a backup whose copy is on, after the checks and right before alerts are sent, the backup gives every copied monitor that alerts (and only those) the channel of the `standby_for` monitor when any channel field differs, including only the silent flag. It writes only differing rows and leaves the backup's own monitors alone; if that monitor has no channel, nothing changes. An error in this rule is logged and does not stop the tick. There is no query when the copy is off or the Canary is the main.
- Delivery reads the channel from the `standby_for` monitor's row in the same batch, so a change made while a tick was checking reaches that tick's alerts.
- A copied monitor with `sync_alerts` 1 raises its alert while the copy is on even when it has no stored channel, because delivery chooses the backup's channel.
- When a copy turns a monitor's alerts off, it clears that monitor's `alert_status.sent_state` and `sent_note` in the same batch. A copy that turns them back on (`sync_alerts` 0 to 1) clears them too, and so does removing a monitor's channel by hand on the backup.
- With the copy off or on the main, copied monitors use their stored channel and alert, whatever `sync_alerts` says, and removing the standby channel never clears theirs.

**Whole copy or none.** The backup checks the whole snapshot before writing one batch:

- check budget: hand-made monitors plus the copied set against Cloudflare's limits when the backup runs on Cloudflare, keyword checks included;
- maintenance-window limits: 20 active or upcoming, 40 stored, hand-made included;
- push-token clashes with hand-made monitors.

Over any limit it answers 400 (`over_budget`, `over_window_limit`, `push_token_in_use`) and keeps its last copy. The batch writes every changed monitor and window and the status row; the lock is released after the rows are read back and match what was sent. If a push or check result landed meanwhile and a rev-guarded edit was lost, the copy is not recorded as success: it answers 409 `conflict`, stores that error, and the main tries again a minute later. A cut before the batch leaves the last copy whole, and a lost answer is safe to retry.

**Confirmation.** If the backup holds copied rows and the copy comes from a different `main_id`, or has no monitors at all (neither in `monitors` nor in `keep`), the backup refuses with 409 `confirmation_required` and keeps its copies.

- The backup's Settings screen shows the waiting copy and an outline button. `POST /api/v1/sync/confirm` with the admin token (`{"main_id","allow_empty"}`) accepts it, and the next copy replaces or empties the copies.
- Hand-made rows are never removed.
- A first copy into an empty backup needs no confirmation.

**What backup mode holds** is decided in one place; the first match wins:

1. Nothing when `standby_for` is unset or `SYNC_URL` is set.
2. Nothing while a copy waits for confirmation (`sync_in.pending_confirm`), and nothing after the owner confirms a new or empty main until the first copy from that main succeeds (`sync_in.confirmed_awaiting_copy`). Copied monitors alert at once meanwhile.
3. When the copy is not on here and no copy was ever received (`sync_in.last_success_at` empty), monitors made by hand are held, dropped and sent exactly as before the copy existed.
4. Otherwise only copied monitors are held while the copy is on, and with the copy off after a received copy nothing is held.

A monitor made by hand on the backup always alerts at once while the copy is on. The copy's answer and both dashboards list copied push monitors the backup has never received a push for (`unheard_push`): senders must report to both Canaries with the same token, or those monitors raise no alert.

**Status.** `GET /api/v1/sync` reports:

- the configured state, `SYNC_URL` and token problems included; a copy refused for a short or whitespace token reports the token problem from the API in Settings;
- whether Settings should show the copy box at all: only when `SYNC_URL` or `SYNC_TOKEN` is set, or copied monitors exist;
- the role: main when `SYNC_URL` is set, backup otherwise. An unset `SYNC_URL` means the Canary is on the backup side and never sends;
- last copy time, last error, pending confirmation, skipped checks (including unknown lookups), kept copies with their `since`, unheard push senders, and counts on both sides.

Settings shows them briefly.

**Cost.** A copy adds 3 rows on the backup for its lock, status and lock release (fewer the first time for new rows), about 2 rows per changed monitor or window, any maintenance pause it starts, and 1 row on the main per attempt (2 the first time). An unchanged daily copy adds 3 rows a day on the backup and 1 on the main. While a name cannot be looked up, the hourly retry adds at most 72 rows a day on a Cloudflare backup (24 copies of 3 rows) and 24 rows a day on a main running on Cloudflare (its settings row): at most 102,200 rows a day in the worst case above, instead of 4,320 rows a day if it retried every minute. A refused copy writes its error state again each minute until it is solved.

### Maintenance windows

A maintenance window is a planned pause. It is stored once in `maintenance_windows` (migration 0007), never per occurrence or per monitor. Whether it is active is worked out from the row at each tick, API read and public snapshot rebuild.

**Fields:** `name`; `monitor_ids` (null for every monitor, or a non-empty list of existing monitor ids); `mode` `once` (`starts_at`, `ends_at` in epoch ms, at most one year long) or `repeating` (`weekdays` 0 = Sunday to 6 = Saturday, `local_start` `HH:MM`, `duration_seconds` 60 to 604,800, IANA `timezone`, stored as given); `enabled` (default true; migration 0018).

- At most 20 windows that have not ended are stored, on create and after an edit alike, and at most 40 rows in all. The hourly retention run deletes a once window a day after it ended.
- Ids of monitors deleted later are ignored, and only ids sent in a request are checked.
- An edit writes only the fields it names, so another change saved at the same moment stays. The fields that say when a window runs are checked together. If they changed after they were read, an edit of any of them answers 503 `conflict` and changes nothing.

**Local times.** Repeating local times are resolved with the platform's `Intl`, with no dependency. A local start that exists twice on a daylight-saving change (fall back) uses the first, earlier instant; one that does not exist (spring forward) moves forward by the gap (02:30 becomes 03:30). `duration_seconds` is real elapsed time from that instant. A window can cross midnight and a daylight-saving change.

**Pausing.**

- Overlapping windows covering a monitor count as one until the latest end time; the admin answer names the window that ends last.
- During a window the monitor is paused through the existing timed pause: `paused = 1`, `paused_until` = the latest covering end, `pause_reason = maintenance`. It is not checked or evaluated, no alert is raised, and the time is no data.
- If Canary was off when a window began or ended, the next tick pauses or resumes it correctly. A window that began and ended while Canary was off is not applied: no tick saw it, and the gap rule covers that time (no data, except a reported `down` still within its deadline).

**A window stops the clock** (windows only; a manual pause still resumes with a fresh period).

- What happened before the window's start is evaluated as usual, at the start: a deadline that passed before it is a missed push.
- Of overlapping windows covering a monitor, the clock stops at the earliest start.
- A gap that is an outage at the tick, but shorter than the outage limit at the window's start, is still treated as an outage up to the start.
- An event's message is the sub-check's own when a sub-check is the worst state.
- A change of interval or grace inside a window starts one new period from the window's start, where the clock stopped.

**What a sender says in a window is remembered and takes effect at the window's end.**

- A push in a window stores the monitor's own state, message and time, and a sub-check push its state, message, time and `ttl`, as a normal push does, while the monitor stays paused: no event, alert or uptime until the end.
- Only the first push in a window, and any whose status differs from the stored one, are written (1 row each, within the usual hourly limits).
- At the end the monitor's state is what it last said, with a full period (interval + grace, or the `ttl`) from the end. A change from the state before the window is recorded once: a recovery if it was `down` before, an alert if the last push said `down`. This also holds for the first push ever, and for a job that only runs inside the window.
- A change remembered while paused is recorded on whichever resume ends the pause, also when the owner paused the monitor by hand in the same window. An ordinary manual pause and resume with no change records nothing.

**A push monitor that was ever pushed always has a deadline while it runs**, unless it is already `down` for a missed push.

- This is decided by `own_at`, because after a Canary outage the state is "no data" while a deadline is pending.
- At a window's end a pending deadline moves by the time the window took, whatever the state. So a sender that pushed nothing in the window has only the time it had left when the window began, and a repeating window cannot hide a dead sender.
- A manual resume gives every pushed monitor a deadline one period from the resume.
- The cost: a dead sender is reported after its period plus grace plus the windows that fall inside it (one daily 1 h window: up to 2 h later for a daily job, up to 8 h for a weekly one), plus the time Canary was off.

**A manual pause always wins.**

- An open-ended or timed manual pause is never changed by a window starting or ending, also when it is made while a tick or a window change is being written (the engine re-checks the row it writes).
- `POST …/pause` and `PATCH {"paused": true}` take the same path, and so do `POST …/resume` and `PATCH {"paused": false}`.
- A resume inside a window is checked against the pull budget like any other, because a monitor under maintenance counts towards it (it comes back by itself).
- A manual pause made during a window replaces the maintenance pause and survives the window's end.
- A manual timed pause that ends inside a window becomes a maintenance pause until the window ends.
- A manual resume during a window clears a manual pause but leaves the monitor paused for maintenance.

**Switched off.** A window with `enabled` false has no occurrence. That one rule (`activeOccurrence`) is what the tick, the push route, the API answers, bulk resume, the public status page and a copy's pauses read, so none checks the switch itself. Switching reconciles like any other window change: off ends the pause as the window's end does, on applies it as a new window would. It writes the window row and the covered monitors' rows, nothing per check. The settings copy sends `enabled: false` only for a window that is off, so a backup from before the switch refuses that copy rather than treating the window as on. A version from before migration 0018 ignores the column and treats every window as on.

**Reconciling.** Each tick reads every window in its existing read `batch()`, reconciles unpaused and maintenance-paused monitors (start, extend, shorten, end), and converts a due manual timed pause inside a window. Window create, change, delete and end also reconcile at once in the same request. Changing or deleting a window during its occurrence extends, shortens or clears the pause of the monitors it covers.

**Ending early.** `POST /api/v1/maintenance-windows/:id/end` ends the occurrence active now early.

- A once window's `ends_at` becomes now.
- A repeating window records `early_end_at`, which ends every occurrence that had started before then, leaving future occurrences unchanged.
- The early end stays in force after any edit. After a change of schedule it still ends the occurrences that started before it; an occurrence of the new schedule that starts after it is active.
- Ending when no occurrence is active answers 409 `not_active`.
- If the schedule or the switch changed after the window was read, ending answers 503 `conflict` and changes nothing.

**Answers.** Admin monitor answers include `pause_reason` (`manual`, `maintenance` or null) and `maintenance`: null, or `{"id","name","ends_at"}` of the active window covering the monitor. Window answers include `current`: the active occurrence's `{"starts_at","ends_at"}`, or null.

### Network gate

A first layer in front of everything except push and, while public visibility is not `off`, the public status page and its read-only endpoint. It does not replace the admin token. User guide: [`docs/access.md`](access.md).

- `ALLOWED_CLIENTS`, on both targets: comma-separated IPs, CIDR ranges and hostnames, or `*` for everyone. Invalid entries match nothing and are logged.
- A refusal is a 403 HTML page, marked `no-store`. It names the refused address and the setting to change, and nothing else.

**Cloudflare.** The client is `CF-Connecting-IP`; a request without it is refused. Unset means nobody gets in **(default)**. The Worker runs before static assets (`runWorkerFirst: true`), so the page and assets are gated too. The value is a Worker secret, so it survives deploys.

**Node / Docker.** The client is the socket address. Unset means loopback and private ranges only **(default)**.

- A direct request from loopback with no forwarding headers is allowed, for the container health check.
- When `TRUSTED_PROXIES` is set at all, only the exact path `/api/health` is exempt. Any other request from loopback without forwarding headers is refused, even when the proxy list names only the other loopback address or a hostname that fails to resolve.
- A request carrying `CF-Connecting-IP`, `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `Via`, `X-Forwarded-Proto` or `X-Forwarded-Host` is refused unless its sender is in `TRUSTED_PROXIES` (IPs, ranges, hostnames; no `*`).
- From a trusted proxy the client is the rightmost `X-Forwarded-For` entry, so the proxy must set or append that header itself. A proxy that passes a visitor's header through unchanged lets the visitor choose the address, which Canary cannot detect. A trusted proxy that sends no valid one is refused.
- `CF-Connecting-IP` is not read on Node, because a proxy other than Cloudflare would pass on a forged one.

**Hostnames** resolve to A and AAAA records with a 60 s cache. Cloudflare resolves over DNS-over-HTTPS; Node uses the system resolver.

- On Cloudflare only finished results are shared between requests; each request does its own lookup when the cache is cold, so a lookup left pending by a cancelled request cannot block later ones. On Node and Docker, concurrent requests share one pending lookup, which settles on its own timeout.
- When lookups overlap, a late result replaces an unexpired entry only when it is a full answer and the entry is not a newer full answer, or when it is a partial answer with addresses and the entry has none (a cached failure or empty result). A kept entry keeps its original expiry, so a late failure never renews a cached failure's 10 s.
- A successful DNS-over-HTTPS reply with no records of a type is an empty result, not a failure.
- A failed or empty lookup matches nothing and is retried after 10 s. A partly failed lookup, with only one of the two record types fetched, is cached for the same 10 s, keeps the records it got, and the missing family matches nothing.
- Resolved IPv4 addresses match exactly. Resolved IPv6 addresses match by /64, because one AAAA record names one device and the others at home share its /64. Typed IPv6 addresses match exactly.

**Push** is outside the gate and needs only its token **(default)**, because senders can be anywhere. Only the exact shapes the push routes serve skip it: `/api/push` and `/api/push/` for a Bearer token, and `/api/push/<token>` with at most one trailing slash, the token being `A-Z`, `a-z`, `0-9`, `_` or `-`. Any other path, including a deeper path, a double slash or a percent-encoded segment, stays inside the gate.

**Public status page and endpoint.** Once visibility is `status` or `details`, anyone with the link may read the public status page.

- Exactly these paths, as exact strings and only for `GET`, pass the gate: `/api/status`, `/status`, `/status/app.js`, `/status/shared.js`, `/status/app.css`, the three fonts `/status/fonts/Doto.woff2`, `/status/fonts/Geist.woff2`, `/status/fonts/GeistMono.woff2`, and a status badge `/api/badge/<id>.svg`. The badge has one exact shape: the id is 1 to 64 of `A-Z a-z 0-9 _ -`, the extension lower-case `.svg`, no query-dependent or encoded spelling.
- No trailing slash, prefix, case variant or percent-encoding passes. A `..` path is resolved first (`/assets/../status` is `/status`), so it passes only when it names one of these paths.
- Everything else, including the admin page and assets, sign-in and every other `/api/v1` route, stays behind the gate on both targets.
- While visibility is `off` (the default), the gate applies as for any other path, and the refusal page does not reveal that the page exists.
- The public page is its own HTML and assets at those paths, separate from the admin bundle. A missing file answers 404 on both targets and never the admin page. The page build fails if the public page would load any file outside this list. Any further asset path is added to the exact list, never as a prefix.
- Every page and file with a fixed name is sent with `Cache-Control: no-cache`, so an upgrade never leaves an old script beside a new page; hashed asset files with `public, max-age=31536000, immutable`. A 304 from the asset store for a file the browser already holds passes through with the same headers and access rules.
- On Docker, Canary answers that 304 itself. Each file and each compressed copy has its own `ETag` made from its content, read once and again only when that file changes. `Last-Modified` is not used for this, because its date goes back when an older image is started.
- On Docker the Node build writes a brotli and a gzip copy beside each script, stylesheet, page and WASM file, and the server sends one according to `Accept-Encoding`, with `Vary: Accept-Encoding`. A copy older than its file is never sent, a `Range` request gets the file itself, and API answers are not compressed. Cloudflare compresses at its edge.
- The admin page fetches the code for Alerts, Settings, Maintenance and the Uptime Kuma import when the screen is first opened. If that fails, for example because an update removed the old file names, the screen says so and offers to reload. The page never reloads by itself.
- The gate caches the visibility answer in memory: 60 s for a successful read, whatever the refresh setting (so turning visibility `off` closes the exemption within 60 s), and 10 s for a failed read, during which the gate refuses. A missing database or a failed read is treated as `off`. Caching bounds the D1 reads a flood of refused public-path requests can cause to one read per isolate per minute (six per minute while the database is failing).

## Alerts

Telegram, a generic JSON webhook, Discord, Slack, ntfy, Gotify and email, sent on state changes. One channel per monitor **(default)**: `notify_type` is `telegram`, `webhook`, `discord`, `slack`, `ntfy`, `gotify`, `email` or none. Sending works per request, so a second channel per monitor later would cost only its alerts' rows.

**What alerts.**

- A monitor's first known state alerts only when it is `down`.
- "No data" after a gap is not a change: alerts compare with the last known state.
- Messages name both states: `down` to `degraded` is "partially recovered, still degraded", and only a change to `up` is "recovered".
- A recovery says how long ago the monitor stopped being `up`, and whether it was down, degraded or both since, from `events`: "recovered (was down), 1 h 5 min after it went down". That is time on the clock since the change, not measured downtime: a pause, or a time when Canary was not running, in between is included. That is why the words say "after it went down" and not "down for"; uptime itself counts those times as no data.

**Stored, then sent.** An alert is inserted in the same `batch()` as the state change.

- After each tick's write succeeds, the sender scans the waiting alerts (one row read each). When there are any, it reads every monitor's notification settings and delivery state (one row each).
- One request carries a monitor's newest 10 waiting alerts: one Telegram, Discord, Slack, ntfy, Gotify or email message, or one webhook call.
- On Cloudflare a tick sends at most 9 (fewer if the checks left fewer subrequests), plus the self-heartbeat; on Node at most 50.
- Up to 5 requests run at once on Cloudflare (with the heartbeat, the 6 connections allowed), 16 on Node. Each has its own timeout, 5 s on Cloudflare and 10 s on Node.
- An email counts as one of these sends and as one subrequest. [Each open TCP socket counts toward the 6 connections](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#considerations), and in the Workers runtime `close()` waits until the connection is open or has failed, so a silent mail server keeps its connection until the tick ends. Canary therefore opens at most 2 connections to mail servers at once on Cloudflare. With 3 silent port checks one connection is still left for the other alerts and the heartbeat.
- **Emails go in waves.** The first wave is every chosen alert of the other channels and at most 2 emails; each wave after it is at most 2 more emails. A wave is claimed right before it is sent. After a wave in which an email failed and can be tried again, or its connection did not close in time, no more emails go out in that tick. A refused email (a permanent failure) does not stop the waves. Emails that were not reached were never claimed: they cost no row, keep their attempts and their wait, and go in a later tick.
- Emails after the first wave take only sends that no other due alert needs. When an email retry is due, one of the first 2 connections is kept for the one due longest, so new alerts cannot hold it back.
- 9 emails to healthy servers go in one tick. The longest a tick's alerts can take is 10 s for the first wave and 5 s for each of 4 more, 30 s in all, inside the 50 s a claim is protected. On Docker as many mail connections can be open as a tick sends, so there is one wave.
- Alerts can therefore arrive a minute or more after the change.

**A bounded backlog.** A monitor keeps at most 10 waiting alerts, the newest.

- Older ones are trimmed: deleted, counted in `alert_status.skipped`, and the next message that arrives says "(N earlier changes were not sent)" (`"skipped": N` in a webhook).
- Trimming changes nothing else: an open batch keeps its attempts and its wait.
- So a runaway monitor with a dead destination keeps about 10 rows waiting, and the read stays small. Measured per query on local D1 with 50 monitors holding 10 waiting alerts each: 500 rows for the scan, 50 for the monitors and up to 50 for the delivery state, about 600 a tick plus the claims and spell reads of the sends. That is at most about 870,000 a day if every monitor kept a full backlog all day, inside the 5 million read quota.
- A tick with nothing waiting reads only the scan, normally no rows.

**One batch, at most 5 sends.** The delivery state is explicit, one `alert_status` row per monitor.

- A send with no batch open starts one: it records the newest alert it carries (`tried_upto`), `attempts` 1, the wait until the next attempt and a digest of the destination.
- Every send is claimed first in one `batch()`, guarded on the values read and on its oldest alert still waiting, so two overlapping senders never send the same monitor, and a send whose tick is cut off still counts.
- A batch ends only when a send is delivered or the batch is given up; nothing else lowers `attempts`.
- After a failure the batch waits 1, 2, 4 and then 8 minutes (attempts at 0, 1, 3, 7 and 15 minutes), or longer when Telegram's `retry_after` or a webhook's, Discord's, Slack's, ntfy's or Gotify's `Retry-After` asks for it (at most an hour). Alerts raised meanwhile go along in its sends.
- After 5 failed sends, or at once when retrying cannot help (settings that cannot be used, a refused address, a redirect, or a 4xx answer other than 408, 429 and Telegram's 400 to a message with the look), the batch is given up. Its alerts are deleted and counted as dropped (kept a little longer while a fallback email is owed, see Fallback email). The time, the number of alerts its last send carried and the error are kept in `alert_status`, shown as `alert_failure` in the admin API's monitor answers, and logged.
- Alerts raised after its first send stay, and the next send starts a new batch, so after an outage of the destination the newest state still arrives.
- A monitor alone on a dead destination is therefore recorded about 15 minutes after its batch starts.
- Monitors that share one dead destination take turns, because a failing destination gets one send a tick. On Cloudflare N of them are all recorded after at most about 5 × N minutes (measured with one alert each: 41 minutes for 10, 91 for 20, 216 for 45; the first after 32, 72 and 172). On Docker, which ticks every 10 s, it is about six times sooner. Nothing could be delivered meanwhile anyway, and the first success there brings every waiting batch forward. The turn goes to the monitor that has been due longest, so a monitor that keeps changing is not starved by the others. For email, an untried batch counts from its oldest waiting alert, or from the monitor's last send once 10 alerts wait, because trimming keeps removing the oldest.

**When a wait ends early.** A batch is sent before its wait ends only in three cases, and each keeps its attempt count:

- a send to the same destination succeeded for another monitor. The wait is brought forward, also a long `Retry-After`, but not for a batch claimed less than 50 s ago, which may still be in flight; the claim time is stored;
- the monitor's destination changed: a new destination does not inherit the old one's wait;
- the wait is longer than any Canary sets, which means the clock went back. The test alert's rate limit treats a last test in the future the same way.

**A broken destination does not delay healthy ones.**

- Due monitors on a destination where no batch is waiting after a failure go first, oldest alert first.
- The others, on a failing destination, get at most one send per destination a tick (a monitor with no batch open before a retry; for email the batch that has been ready longest, tried or not), at least 2 of the 9 sends when they are due, and any the first group leaves.
- So 45 monitors on one broken webhook take one send a tick after the first tick, and a healthy monitor's first send goes in the next tick or the one after.
- A batch waiting on a `Retry-After` keeps its destination marked as failing until a send there succeeds. Until then the other monitors on that destination also get one send a tick between them; the first success brings every waiting batch on it forward.

**At least once, for the newest alerts.** An alert is deleted only after its destination answered success (a 2xx; for Telegram also `"ok": true`), or when its batch is given up or it is trimmed.

- A duplicate happens when a send reached the destination but Canary did not learn it: the answer was lost or timed out, or the tick was cut off or its result `batch()` failed after the send. The alert is then sent again with its batch's next attempt, at most 5 sends for a batch. For an email the answer after the message (`DATA`) is the one that can be lost. Canary sends it again, because a second copy does less harm than a missing alert. Both copies have the same Message-ID when they carry the same alerts, so a mail program can drop one. An alert raised after a batch's first send can go along in that batch's sends and then in its own batch's, so it can be sent up to 10 times in all.
- An alert is not delivered when its batch is given up, when 10 newer alerts of its monitor wait behind it, when the monitor's alerts are turned off or the monitor is deleted before it is sent, or when the state change itself was never written. The first two are counted in the next message.
- When two ticks overlap, a trim by one of them while the other is sending is reset by that send's delivery, so the next message does not report alerts that were delivered.

**Fallback email.** Off by default. One mail account and recipient for the whole Canary (`src/alerts/fallback.ts`), used when a monitor's own channel fails. It is one `settings` row, `fallback_email`, with the fields, checks and password rules of an email channel.

- **When.** A batch gets one email about a minute after its first send: once it has failed twice, or once it has failed and its next try was due, but another monitor had the turn on that destination and the destination did not take that send either. This is decided after the tick's sends, so a send that succeeds there causes no email. A batch that is given up gets its email at once. The usual channel's attempts, waits, order, caps and texts do not change, and the email does not count as a delivery: the monitor keeps its waiting alerts and its `sent_state`, the owner's agent is not asked, and the self-heartbeat stays `degraded` as without the email.
- **For which monitors.** Every monitor with a channel, except one that already sends to the same mail server and recipient. The port and the user name are not compared.
- **What it says.** The alert's plain text, the reason stored with the change (as in Telegram's look; none for a recovery), the usual channel's error in Canary's words (for a batch that waits for its turn, the one its destination gave in this tick), and whether that channel is still being tried. The count of trimmed changes stays with the usual channel.
- **One a batch.** `alert_status.fallback` (migration 0024, JSON) holds the newest alert that was emailed. A batch had its email when that id is not below its `tried_upto`. An alert that joins the batch later goes in the email of the monitor's next batch, which can be about 17 minutes later.
- **Overlap, restart and a cut-off tick.** The claim of the failed send covers its email too: what came of the send is written after the email, in a second `batch()`. A tick cut off in between repeats both and loses neither. An email without such a claim is claimed by itself, guarded on the state read. A lost answer can cause a second copy, as with every alert. Two overlapping ticks can in rare cases send the same email twice: one while the batch waits for its turn, the other after its second try.
- **Bounded tries.** While the batch is open, an email that fails or finds no room is asked for again at the batch's next failure. For a batch that waits for its turn it is tried again after 1, 2, 4 and 8 minutes, and after 5 tries it rests for 20 minutes, until the batch ends. These tries do not count at the give-up. When the batch is given up with its email still owed, its alerts stay in `alerts` with `sent_at` set to the time of the give-up, and the email is tried after 1, 2, 4 and 8 minutes: 5 tries from the give-up on, and none for an alert given up more than 20 minutes ago. A 5xx answer from the mail server ends the tries.
- **A changed channel.** An email that is still owed names the channel that failed, which is stored with the error.
- **Dropped unsent** when the usual channel delivers something for the monitor first, when its alerts or the fallback are turned off, and when its channel becomes the same mailbox.
- **Room.** The emails go after all first sends and retries, and before reminders, the heartbeat, the owner's agent and Telegram's edits. One request is kept for the owner's agent when a `down` was told in the tick. They use what is left of the tick's 9 sends (50 on Docker) and 2 mail connections; a connection that a monitor's own silent mail server still holds counts. After an email that failed, the others wait for a later tick. No email starts when its timeout could end more than 40 s after sending began, inside the 50 s a claim is protected. A Telegram edit or a reminder can therefore wait or be skipped while emails go out.
- **Many monitors on one dead destination** take turns there (see above), and the email does not change that order. A monitor whose first try had to wait gets its email a minute after that try. Measured on Cloudflare's limits with monitors that go down together, first and last email: minutes 1 and 2 for 10 monitors, 1 and 12 for 20, 1 and 37 for 45.
- **Reminders.** A failed reminder causes no email. The outage itself was told, or had its own email.
- **Backup mode.** A held alert is not sent, so it cannot fail and causes no email. For the alerts a backup does send, it uses its own fallback. The setting is not part of the settings copy.
- **On show.** `alert_failure` keeps the usual channel's failure and gains `"emailed"`, how many of its `alerts` an email carried, when that is not 0. The state holds the ids of those that none carried, so an email that comes later, also one for several give-ups, corrects the count.
- **Test.** `POST /api/v1/fallback-email/test` sends one message with the saved settings, at most one every 30 s (`test_at` in the setting).

**Telegram's look.** Telegram gets the same facts laid out with `entities`; every other channel's text and the webhook JSON do not change with it (`src/alerts/telegram.ts`).

- The bold headline has the newest state: 🔴 `<name> is down`, 🟡 `<name> is degraded`, 🟢 `<name> is back up`. A backup names itself first. Then the reason and `Down since <time>`, or `Back up after <time on the clock>`; then the skipped count, one line per change when there are several, and a backup's note.
- The reason is the text stored with that change in `events`, as the owner's agent gets it (no addresses from a web or port check), on one line of at most 300 code points. A missed push says `Missed its check-in`, with `Last heard <time>` only while the monitor's row still holds that miss.
- Times are [`date_time` entities](https://core.telegram.org/bots/api#messageentity), shown in the reader's time zone: the time alone under 12 hours old, else date and time. The text under them is the full UTC time.
- With `canary_url` set (in `settings`, through `PATCH /api/v1/settings`) there is a button to `<canary_url>/monitors/<id>`. The setting is an http or https origin without credentials. An address that opens only on Canary's own machine is refused. It is in no public answer and not in the settings copy.
- **Never at the price of an alert.** Only a batch's first send has the look, and not while another batch to the same destination has failed and is open, nor after a refusal in the same tick. Every other send is the plain text the other channels get. A 400 to the look is therefore not permanent; a 400 to the plain text is. A reminder has one attempt, so its plain text goes at once after a 400, if a request is left. A test shows the error.
- **Recovery.** `alert_status.telegram_message` (migration 0023) holds the number of the message that told the outage, a digest of its bot, chat and topic, and when the outage began, written in the row update that ends the batch, so it adds no row. Later messages about the same outage in the same place are replies to it, with `allow_sending_without_reply`. The newest message that said `down` is the one kept. When `up` is delivered, that message is edited: that it is over, the reason, from when to when. When any of the three does not match, nothing is answered or edited.
- **The edit** runs last in the tick, after the reminders, the heartbeat and the owner's agent, with what is left of the 9 (50 on Docker) and of the subrequests. It has one try and is no `trouble`. On Docker the tick does not wait for it.

**Untrusted text.** Monitor names and reasons reach Telegram with no parse mode and link previews off, so they cannot inject Markdown or HTML. A reason is a `code` entity, so nothing in it becomes a link, a mention or a command. Control, format and separator characters become spaces, so a name cannot add lines or reverse text, and a name is cut to 128 characters; the whole message stays under Telegram's 4,096. A webhook gets the name as a JSON string. Discord gets the same text with its Markdown characters escaped, `allowed_mentions: {"parse": []}` so nothing pings, link previews off, cut to 2,000 characters. Slack gets the same text with [`&`, `<` and `>` escaped](https://docs.slack.dev/messaging/formatting-message-text/#escaping), so nothing in it is a mention or a labelled link, and with `mrkdwn: false`, `parse: "none"`, `unfurl_links: false` and `unfurl_media: false`, which [turn off formatting](https://docs.slack.dev/messaging/formatting-message-text/#disabling-formatting), links made from bare addresses and [previews](https://docs.slack.dev/messaging/unfurling-links-in-messages/). An emoji code such as `:fire:` may still become an emoji. The text is not cut: it stays under the [4,000 characters](https://docs.slack.dev/reference/methods/chat.postMessage/#truncating) past which Slack may split a message. ntfy gets it as a plain-text body cut to 4,096 bytes, past which ntfy would make it an attachment. Gotify gets the first line, the name, as `title` and the rest as `message`, with `contentType` `text/plain`, so neither is read as Markdown. Since 3.2 Gotify limits the whole request, to 10 MiB unless `GOTIFY_SERVER_MAX_BODY_BYTES` says otherwise. Canary stays far below that with its own limits, a title of at most 143 characters and at most 4,096 in all.

**Secrets.** The fallback email's password follows the rules of a monitor's: write-only, sent only to the server and port it was saved for, and in no log, error, API answer or settings copy. The bot token, the webhook, Discord, Slack, ntfy and Gotify addresses, the ntfy and Gotify tokens and the email password never appear in logs, stored errors or API answers: errors are Canary's own words, the HTTP status, Telegram's `description` with the token removed, and Slack's error word, such as `no_service`. Only the words Slack documents are kept, because other text could hold a part of the address.

- A bot token must look like one (`<digits>:<20 to 100 of A-Z a-z 0-9 _ ->`), so it cannot change the API path.
- Discord and ntfy are stored as `notify_type` `webhook` with `notify_service` set (migration 0014), so the table's check constraint, and with it the monitors' history, stays as it is. A version from before them sends such a monitor the webhook JSON without the ntfy token: an open ntfy topic shows it as text, a topic that needs a token refuses it, Discord refuses it, and the failure is recorded.
- Gotify is stored the same way, with `notify_service` `gotify` and its app token in the `notify_ntfy_token` column, so it needed no migration. A version from before it posts the webhook JSON to the server address without the token, which Gotify refuses, and drops the token when such a monitor is saved there.
- Slack is stored the same way, with `notify_service` `slack` and no token, so it needed no migration. A version that knows Gotify but not Slack posts the webhook JSON, which has no `text`, so Slack refuses it; the failure is recorded as `undefined answered HTTP 400`. Its edit page does not open for such a monitor; the bulk dialog and the API can still change the channel. The address is kept.
- Email is stored the same way, with `notify_service` `email`, so it needed no migration. `notify_webhook_url` holds `smtp://<host>:<port>/?from=&to=&user=`, or `smtps://` for port 465, and `notify_ntfy_token` holds the password with that scheme, host and port. A version that knows Slack but not email refuses the address because it is not http or https, sends nothing and records `undefined URL refused`. Saving the monitor there drops the password.
- Email goes out over SMTP with the platform's own sockets: [`connect()`](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/) on Cloudflare, `node:net` and `node:tls` on Docker. Port 465 is TLS from the start. Every other port must offer STARTTLS, or nothing more is sent. Port 25 is refused on both targets: it is for mail between servers, and Cloudflare blocks it. The certificate and host name are always checked.
- Before the encryption only `EHLO` and `STARTTLS` are sent, and what the server offered before it is forgotten. Bytes that arrive with the answer to `STARTTLS` end the connection, because anybody on the way could have added them.
- The sign-in is `AUTH PLAIN`, or `AUTH LOGIN` if the server has only that. If the user name and password would make the `AUTH PLAIN` line longer than the [512 characters](https://www.rfc-editor.org/rfc/rfc5321#section-4.5.3.1.4) a server must take, they follow on [their own line](https://www.rfc-editor.org/rfc/rfc4954#section-4), which may have 12,288; the longest Canary saves need about 3,100. The other commands stay below 512. A 5xx answer, no STARTTLS and no usable sign-in are given up at once. A 4xx answer, a broken connection, a timeout and a refused certificate are tried again. An error shows the server's number and Canary's words, never the server's text, which can repeat what was sent.
- One sender and one recipient, each a plain ASCII address, so neither can add a recipient or a command. The message is plain text with `Date`, `Message-ID`, `From`, `To` and `Subject`. The subject has no control characters and is [encoded](https://www.rfc-editor.org/rfc/rfc2047) when it is not ASCII; the body is base64 when it is not ASCII, and a line that starts with a dot gets a second one.
- The settings are shown again, unlike a webhook address, because they hold no secret. The password is not, and another host or port needs it again.
- The address is `notify_webhook_url`. An ntfy address needs a topic. A Gotify address is the server's, with its path if it has one and no query. Moving a monitor to or from Discord, Slack, ntfy or Gotify needs a new address.
- Gotify gets `POST <address>/message` with the token in the `X-Gotify-Key` header, never in the address. Priority is 8 when the newest change is to `down` and 5 for anything else, a reminder and a test included.
- Saving a Discord monitor accepts only `https` on `discord.com`, `discordapp.com`, `ptb.discord.com` or `canary.discord.com`, with the path `/api/[vN/]webhooks/<id>/<token>`. Canary posts to `/api/v10/webhooks/`, so a rate limit's wait is in seconds.
- Saving a Slack monitor accepts only an [incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/): `https` on `hooks.slack.com`, or `hooks.slack-gov.com` for [GovSlack](https://docs.slack.dev/govslack/), with the path `/services/<workspace>/<webhook>/<secret>`. Workflow Builder's `/triggers/` addresses are refused. No Slack app or bot token.
- Slack answers [errors](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/#handling_errors) in plain text with a matching status, so the usual rule holds: a removed webhook (`no_service`), an archived channel (`channel_is_archived`) and any other 4xx but 408 and 429 are given up at once, a 408 and a 5xx are tried again. A [rate limit](https://docs.slack.dev/apis/web-api/rate-limits/) is a 429 with `Retry-After` in seconds.
- The ntfy or Gotify token is stored with the origin of its address and sent only there. It is removed when the channel changes or the address moves to another server, and a version without these columns that edits the address cannot send it elsewhere. The form never sees the address, so with a token that comes without one it sends `secrets_server_mark`, the `notify_server_mark` it opened with: an HMAC of the monitor's id and the address's origin, keyed from `ADMIN_TOKEN`. The API refuses the request if the mark is another one by then. The bulk dialog always sends the address with the token. Gotify always needs a token, so the API refuses an address on another server without a new one.
- A settings copy to a backup carries no channel, so it needs no new field and an older backup reads it unchanged.
- Webhook, Discord, Slack, ntfy and Gotify URLs follow the same rules as check targets: http and https only, no credentials, and on Cloudflare no private-network or local host, checked again at sending time. On Docker private addresses are allowed.
- Alerts never follow redirects.
- The API refuses channel settings that delivery would always refuse (a bot token that is not one, a thread that is not a number, a webhook URL that breaks these rules), so the first alert is not given up at once.

**Webhook payload:** `POST` with `Content-Type: application/json` and `{"event": "state_change", "monitor": {"id", "name"}, "state": <latest to-state>, "skipped": <earlier changes dropped unsent>, "alerts": [{"id", "from", "to", "at" (ISO 8601), "text", "since_change_seconds"}]}`, oldest first. `since_change_seconds` is set on a recovery: the time on the clock since the monitor stopped being up. A test sends `"event": "test"` with no alerts. A reminder sends `"event": "reminder"`, `"state": "down"`, an empty `alerts`, `"at"` and `"reminder": {"down_since", "down_seconds", "every_hours", "text"}`; the first two are null once the event is past retention. The `state_change` shape is unchanged, so a receiver that acts on that event, or on `alerts`, sees no new outage.

**Monitor changes and queued alerts.**

- Queued alerts are sent with the monitor's settings at sending time: a changed channel or destination gets them, and turning alerts off (`notify_type` null) deletes them unsent at the next tick.
- Pausing does not hold them back, because they describe changes that happened. Pausing and resuming, by hand or when a timed pause ends, raise no alert.
- Deleting a monitor deletes its queued alerts and its `alert_status` row with it (foreign keys), also while a send is in flight: the send's result then writes nothing for it.

**Reminders.** Off by default. With `remind_hours` 1, 3, 6, 12 or 24 (migration 0016), a monitor that stays `down` sends one message each time that many hours have passed since its last message. `src/alerts/remind.ts` runs after the tick's alerts and in what they left of the 9 requests (50 on Docker/Node), longest overdue first; the rest wait for the next tick. On Cloudflare at most 2 of them are emails, and none if an alert's email failed for now in the same tick, so when 50 email reminders are due at once the last one can go out 25 minutes late. While one mail server keeps failing, its alerts can hold back every email reminder for as long as that lasts, also those to healthy servers. Those left over are not claimed and cost no row. When the tick delivered a new `down`, one request is kept free of reminders, so on a full tick the owner's agent can still be asked about it.

- **One clock.** `alert_status.claimed_at`, which every alert's claim already sets, is when the last message was claimed. A reminder sets it too. It is due when `remind_hours` have passed since the latest of that time and the change to `down`. So a late or skipped run sends one, and nothing is written per check.
- **At most once.** A reminder is claimed before it is sent, guarded on the time read, on the monitor still being down and unpaused, and on no alert of it waiting. Two overlapping runs or a restart cannot send it twice. It has one attempt: a retry after a lost answer could be a second message. Only a 400 from Telegram to the look is followed by the plain text, because then nothing arrived. The price is that a failed reminder, or one whose tick was cut off after the claim, is lost and the next comes an interval later.
- **A failed reminder** is recorded as the monitor's `alert_failure` with `alerts` 0, and the app calls it a failed reminder. It never replaces the record of an alert that was given up. It does not mark the self-heartbeat `degraded`, because no change went untold.
- **A failed first alert.** Nothing is sent while an alert of the monitor waits, so reminders do not pile up behind it. Once it is given up, the next reminder comes `remind_hours` after its last attempt, carries the count of changes not sent, and records that the outage is now told. The failure stays on show.
- **Pause and maintenance.** A paused monitor has no state, by hand or in a window, so it sends none. The pause does not restart the interval, or a daily window would silence a 24 h reminder for good. If the monitor is still down afterwards, an overdue reminder is sent once, after a result from after the pause: the next failed check, or for a push monitor the next push or missed deadline. A push monitor that had already missed its push before a window needs no new result.
- **The owner's agent** is asked about alerts only, never by a reminder.
- **Settings copy and backup:** see Settings copy and Backup mode.

**Test alert.** `POST /api/v1/monitors/:id/test-alert` (admin token or session) sends a test message through its stored channel and reports success, or the error in the same safe words, never a secret. At most one per monitor every 30 s, kept in `alert_status` so every isolate shares it. It makes one request, without redirects, with the alert timeout.

### Self-heartbeat

Optional: `HEARTBEAT_URL` (a Worker secret on Cloudflare, an environment variable on Node and Docker). After each tick whose write succeeded, and after its alerts were sent, Canary sends one `GET` with the alert timeout, no redirects and the same address rules as checks; never when the write failed. Its URL never appears in logs.

- On Cloudflare it is not declared in `cloudflare.config.ts`, because `cf deploy` refuses to deploy while a declared secret is missing. A secret set on the Worker is still bound and is kept across deploys.
- While alerts cannot be delivered, the URL's `status` query parameter is set to `degraded` and `msg` to `alerts cannot be delivered` (Canary's push format). After 2 days without a successful settings copy it is also `degraded`, with `msg=settings copy failing`.
- "Cannot be delivered" means: delivery failed on the database this tick, a batch is open after a failed send (waiting for its retry, or failed this tick), a give-up is pending, or the hour after one is running.
- The hour is there because the give-up means a change was never told, and a backup Canary must still hear of it. It starts at the first heartbeat that gets an answer (2xx) after the give-up, not at the give-up itself: an internet cut can keep heartbeats from getting through long after the give-up, and the backup must still be told when they do.

**Stored state.** It lives in `settings` (key `heartbeat_degraded`, one JSON row: the give-up pending, and the end of the hour), read once a tick with `HEARTBEAT_URL` set and written only when it changes. It survives a restart of Canary.

- A give-up marks it pending in the same `batch()` as the give-up itself, so a process stopped between the give-up and the heartbeat cannot lose it (1 row).
- The first heartbeat that gets through after it clears pending and sets the end of the hour (1 row, or the same single row when the heartbeat gets through at the give-up's own tick).
- No row per heartbeat otherwise.
- An attempt claimed as the fifth and left open by a stopped process is given up on the next tick that finds it due, with the same pending mark.
- A give-up without a heartbeat URL stores nothing.

### Asking your own agent

Optional, off by default. When a monitor goes down, Canary can send one signed request to an AI agent the owner runs. The agent posts its finding itself; Canary reads nothing back but the status. The message and the API are in [API and public status](api.md#asking-your-own-agent).

**The alert always comes first.** The request is made only for a monitor whose delivered message ended with `down`, after the alerts, the settings copy and the heartbeat. It waits at most 5 s and follows no redirects.

- On Cloudflare a run that has used all its subrequests skips it. On Node it runs beside the timer, so the next tick is not late; stopping Canary aborts it.
- An error in it is logged and never fails the run or changes the heartbeat.
- A backup has its own setting, which the settings copy leaves alone, and asks only about alerts it delivered itself.

**Limits.** One request per outage: not again until the monitor has been `up`. At most one an hour per monitor, one every 15 minutes overall, and 10 per UTC day (adjustable from 1 to 10). None for a paused monitor or during maintenance. When several monitors go down together, the request is about the first one and names up to 20 others.

- The request is claimed in one `batch()` before it is sent, guarded on what was read, so two overlapping runs ask once. The last request is compared by its id, so storing its answer does not make another claim fail. A failed or lost request counts and is not repeated.
- `alert_status.asked_at` (migration 0012) holds when a monitor was last asked about. The last request, its answer and the day's count are one `settings` row (`agent_state`).
- A stored time less than 60 s ahead belongs to a request another run or test made meanwhile. It counts as recent: the limits, the UTC day and the message then use that time. A time further ahead means the clock went back, and does not block.
- **A test** from Settings sends the message for one chosen monitor with `test: true`, also while asking is off. It counts towards the daily limit and is refused within 30 s of any other request, but does not start the 15 minutes (`agent_state.asked_at` holds the last request about an outage). It is claimed the same way. If a test and a run claim in the same moment, only one claim succeeds. A test that loses sends nothing. A run that loses reads everything again and tries once more, under the same limits. A test that used the day's last request still leaves the outage unasked.

**What is sent.** Name, type, state, since when, the text of the `down` event ("missed push", a failed result's or a sub-check's pushed text; absent if the event is gone), the last 10 results with the texts of those that failed, and the other names. Texts are cut to 512 characters, in fields named as untrusted. The reason is read in the same query as since when. A web check's text also loses anything shaped like an address, because on Cloudflare it is the runtime's own wording. A pushed text is sent as written.

**The secret** is 32 random bytes that Canary makes, in the `settings` row `agent`. The API returns it once, when it is made. It is never logged. The address may hold a token, so the API returns only its origin and errors never name it.

### Backup mode

Optional: the setting `standby_for` (in `settings`, through `PATCH /api/v1/settings`) holds the id of the push monitor through which this Canary hears a main Canary's self-heartbeat. It is checked to be a push monitor when set. Unset, nothing changes.

- It is a database setting rather than an environment variable because it names a row of this database, and it can then be changed on both targets without a redeploy or a new container.
- Set, the sender decides each tick from stored rows only, so a restart changes nothing.
- The main Canary is **alive** while that monitor is unpaused, `up`, and within its deadline (last own push + interval + grace).
- `aliveSince` is when it last became `up`: `monitors.up_since` (migration 0008), set in the monitor row's own update when the effective state becomes `up` from down, degraded or no data, so it adds no row per check.
- Which monitors are held follows What backup mode holds, under Settings copy. Copied monitors (`copied_from` not null) come from the settings copy; a monitor made by hand on the backup is held only before the first copy was received with the copy off.

**D and H.** D is how long the main one can be gone without the backup knowing: the larger of 5 minutes and the main-watching monitor's interval + grace, plus 30 s for the stored push lag (a repeated push is not written, so the last stored push can be up to 30 s older than the last real one). H is D for a push monitor. For a pull check it is D plus the monitor's interval, once for each failed check it needs after the first and at least once: interval + D at 1 and 2, 9 × interval + D at 10. The main one may notice that much later, because after a return it counts every failure itself.

**Rule 1, holding and dropping.**

- Main not alive: send now, except rule 2.
- Main alive: hold until it has been alive without a break for H, counted from the later of the change and `aliveSince`. Then:
  - A change at or after `aliveSince` is deleted, without being counted as dropped: the main one was there the whole time and had its chance to report it.
  - A change before `aliveSince` was raised while the main one may not have been able to tell it. It is sent if the monitor is still failing (its state is not `up`), and deleted if it has recovered and nothing about that failure was sent.
- **After a recovery this backup sent.** A waiting failure is never deleted while all of these hold:
  - the last message this backup sent itself about the monitor was a recovery (`sent_state` `up`);
  - the monitor is still failing;
  - the failure came before the main one can have seen that recovery: H after the later of `aliveSince` and the monitor's last change to `up` before that failure, and at the latest 4 × H after `aliveSince`.

  The last change to `up` is the `up` before it in the same queue, otherwise `up_since` if it is not later than the failure, otherwise the newest `up` in `events` at or before the failure (one read through the monitor's events index, only in that last case). Until the main one has been alive with the monitor up for H, it may not have seen that recovery, as when the monitor fails again while the main one returns, and would then say nothing. The failure is sent instead, so one message may repeat, never none.
- When the backup deletes a monitor's waiting alerts because the main one was there, it clears that monitor's `sent_state` in the same batch if it is `up` and one of the deleted alerts is an `up` with nothing newer waiting, or a failure that came at or after that same moment. Later failures then follow the rule above.
- **When the repeats end.** The moment the main one has seen that recovery is never later than 4 × H after `aliveSince`. From then on every failure follows the usual rule, so for a monitor that keeps flapping as the main one returns, both Canaries can send failures that start less than 4 × H after `aliveSince`. The backup holds such a failure for H like any other and then sends its whole waiting queue, including any newer changes, and later the recovery. So its last such message can arrive up to 5 × H after `aliveSince`.
- A held queue is not claimed, so it uses no attempt, no send and no row; the delete is the 1 row already charged to the alert. If the main one stops being alive during the hold, the alerts go out at once. A batch already open is finished as usual.
- The longest hold is H after the later of the change and the moment the main one last became `up`. For a web check with the default number of failed checks that is its interval + D: 24 h 5 min 30 s for a daily check with the guide's 60 + 240 s, and longer for a longer grace or a higher number, while the API allows intervals up to a year.
- A `degraded` spell, however short, counts as the main one not being alive: while it lasts the backup sends rather than holds, and after it the main one has to be `up` without a break for H again.
- A monitor whose last delivered state, kept in `alert_status.sent_state` (migration 0008, written in the row update that ends a delivered batch, so no extra row), is not `up` is never held. So a failure the backup reported is always followed by its recovery. When alerts are turned off for a monitor, by a copy or by removing its channel by hand on the backup, `sent_state` and `sent_note` are cleared.
- The main-watching monitor's own alerts are never held.

**Rule 2, dark.** Home is dark when all of these hold:

- the main one missed its deadline;
- no other push monitor was heard more than 60 s after the main one's last push. The 60 s allow for the main one's last push being stored up to 30 s late (repeats are not written);
- at least one other push monitor that was still within its deadline when the main one was last heard has missed its own deadline now. A sender silent since long before the main one went quiet is no evidence of a home outage.

In the dark, the alerts of copied push monitors that missed their push wait, but only while the owner was told they wait: the main one's own `down` message is still on its way (queued, a usable channel, fewer than 5 attempts), or its last delivered message carried the dark text (`alert_status.sent_note` is `dark`, written in the same row update as `sent_state`). In every other case (the message said "This backup is alerting", it was given up, there is no channel, or home turned dark after it went out) they are sent. Pull checks still alert.

**Messages.** The main-watching monitor's message gets a line about what its newest change means: back, `degraded` (alerts or the settings copy), pushed `down`, silent with other senders still reporting, silent with home dark (saying how many push monitors wait), or silent with nothing to tell.

- The back line says the backup holds its alerts again only when backup mode holds something. While a copy waits for confirmation it says a copy waits for confirmation in Settings and the backup keeps alerting. Otherwise it says the backup is alerting.
- A silent message adds how many checks at home the backup cannot watch (and how many with unverified certificates), from the skipped list of the last copy.
- Every message names itself "Backup Canary:" on its first line, and a webhook gets `"backup": true` and `"note"` (the line, or null).

**Reminders in backup mode.** The rule above decides about a reminder as about a change made now, whatever this backup told before.

- While the main one is alive, and for missed pushes in an announced dark, the backup sends no reminders.
- On duty, it counts from when the main one stopped being `up` (the change in `events`), so its first reminder comes a full interval later. After a gap of its own it waits until the main one has pushed or missed its deadline.
- When nothing is held (a copy waits for confirmation, or the copy was turned off), reminders go out like alerts, and an overdue one is sent at once.
- A Canary with `HEARTBEAT_URL` or `SYNC_URL` set may have a backup. When it returns after a gap at least as long as a monitor's interval, the count starts again in the tick's write batch, because the backup may have reminded. After a shorter gap the backup cannot have, so an overdue reminder is sent.

**Cost.**

- The sender reads the `standby_for` row and the `sync_in` row with the monitor rows and delivery state it already reads when alerts wait, in the same `batch()`, and the same few monitor columns more. While alerts are held each tick reads those rows again, as for any waiting alert.
- Holding writes nothing; it only removes sends, so the subrequest budget holds.
- Finding the last `up` before a failure in `events` adds one read batch a tick, shared by all monitors that need it. It runs only when the backup's last message about a monitor was a recovery, that `up` is neither waiting nor `up_since`, and the failure came less than 4 × H after `aliveSince`.
- Clearing `sent_state` adds one row only when it changes.

## Uptime Kuma import

- `kuma.db` is parsed in the browser with `sql.js`. The file is never uploaded; only the monitors chosen in the preview are sent, through the normal API.
- The v1 JSON backup is a fallback. Uptime Kuma 2 removed it, and can also run on MariaDB, which has no `kuma.db` to import.
- Secrets are left out unless the user opts in. Push tokens are kept only if chosen; then senders change just the host, since the push path matches.
- `Watchdog - X` and `Watchdog - X Health` are suggested as one monitor with a sub-check, ignoring case, and never merged without confirmation. Merging does not change the sender: the summary lists each merged pair whose Health sender must now push to the first token with `check=health` on every push, `check=health&status=up&ttl=<seconds>` when healthy and `check=health&status=degraded&ttl=<seconds>` instead of `status=down`. A push without `check=health` reports the first monitor itself, so `status=degraded` alone is cleared by the main sender's next push. The `ttl` is the longer of twice the Health monitor's interval and its interval plus its retries.
- Types: `http`, `keyword` (`invert_keyword` becomes `keyword_inverted`), `json-query`, `port` and `push`. What Canary cannot do the same way is left out or named on the row, never approximated silently.
- `json-query` is taken only when it means the same: no operator (v1) or `==` (v2), a JSONata path made only of names and list numbers, and an expected value both compare alike (not `null`, a number past 2^53 - 1 or one JavaScript writes differently, such as `1.0`). JSONata maps over lists and Canary does not, so every such row says that a list needs the item's number.
- Uptime Kuma searches a keyword in `JSON.stringify` of a JSON answer, Canary in the answer as sent. A keyword that is more than plain ASCII words gets a note, and an inverted one goes under Needs a look, because it could stay up silently.
- `port` becomes `tcp://hostname:port` with a 5 s timeout, the fixed wait of Uptime Kuma's check. What `checkPortTarget` refuses on the target is left out. A v2 port with `expected_tls_alert` is left out; `smtp_security` with certificate expiry on is named as not checked.
- `resend_interval` counts failed checks: times the monitor's own `interval` it is a time, and the nearest `remind_hours` choice is taken, the longer on a tie. Without an imported channel it is reported as not imported.
- Discord, Slack, ntfy, Gotify and SMTP settings (secret opt-in) become the fields the form sends, with the service's token or password, which the API binds to its server as for the form. Left out with the reason: Discord threads and forum posts, ntfy user name and password logins, SMTP on port 25, without encryption or encrypted from the start on a port other than 465, addresses the target cannot reach, and anything the API would refuse. Options without an equivalent (priorities, channel and bot names, rich messages, templates, further email recipients) are named. Only linked notifications count, never `is_default` alone, and the first usable one is taken.
- A basic login (`auth_method` exactly `basic`) and `headers` (secret opt-in) become `basic_auth` and `request_headers`, checked with the API's own parser, each whole or not at all. Left out with the reason: a login with neither a user name nor a password, or next to one in the address, a login next to an `Authorization` header (Uptime Kuma sends the header), an `Authorization` header next to a login in the address (Uptime Kuma sends the address's login; the other headers are kept), a header Canary refuses, a value that is not text. Broken JSON leaves the monitor out, as Uptime Kuma cannot check it either. NTLM, OAuth2, bearer and mTLS are named and put the row under Needs a look. The row says "set" for them, that a backup Canary gets no copy, and when the connection does not protect them. No reason quotes the file.
- The preview never shows an address, topic or token of an alert channel, only its server and that a token is set.
- Telegram settings come from `notification.config`: bot token (secret opt-in), chat, thread and silent mode. Custom templates and status-page groups (`monitor_group`) have no equivalent in v1 and are listed as not imported.
- The `sql.js` WASM loads only on the import page and must be served as `application/wasm`. The admin page's CSP carries `'wasm-unsafe-eval'` for it (the admin app is one document, so every admin path has the same policy); the public status page's CSP does not.
- A web or port monitor's `maxretries` becomes `failures_for_down`: Uptime Kuma counts the retries after the first failure, so 0 is 1 and 2 is 3. More than 9 retries become 10, and the preview says so. An unreadable value leaves the default. A separate retry interval has no equivalent, because Canary checks again at the normal interval. A push monitor's retries become its grace period.
- Monitor types Canary does not support are listed as skipped, with the reason. History is not imported **(default)**.
- The preview checks the Cloudflare budget with the API's shared budget code (`src/budget.ts`), including the redirect weight and what is already in use. When the choice does not fit it offers fewer monitors or not following redirects, and never changes redirects silently.
- A refused monitor (4xx other than 401) is recorded and the rest carry on; at the end it can be corrected, skipped or retried. A lost connection, an ended session or a 5xx stops the run, and signing in again continues it. A lost answer is reported as unknown until the monitor list has been read again. The list is read again right before the import starts and before each retry, so another tab does not create duplicates where that check can prevent it.

## Not in v1

Ping and DNS checks; keyword patterns or regular expressions, JSON expression languages; multiple users; multiple regions; cron-style maintenance schedules and notifications about windows; other notification providers.
