# HTTP checks

How Canary checks HTTP(S) endpoints ("pull" monitors) and when. Create
monitors through the API, as shown in [First steps with the API](first-steps.md);
this guide describes how a monitor's settings are used.

## What a check does

Each check sends one request to the monitor's URL and records a result:

| Result | When |
|---|---|
| `up` | The response has a 2xx status, or exactly the expected status if the monitor sets one, and, if the monitor sets a keyword, the body contains it. |
| `degraded` | As `up`, but slower than the monitor's latency threshold. |
| failure | Any other status, a timeout, a network error, a missing keyword, or a target Canary refuses to check. |

- One failure does not change the monitor's state, raises no event and sends
  no alert; it shows as a failed result. A second failure in a row makes the
  monitor `down`.
- The latency is the time until the response headers arrive. Without a keyword
  Canary never reads the response body, so a large or endless body costs
  nothing. With a keyword, the body is read as a stream after the headers
  arrive (see below); the latency still measures only up to the headers.
- Checks are never answered from a cache: on Cloudflare each request bypasses
  Cloudflare's cache, so a dead target cannot look `up` from a cached copy.
- If a monitor's URL or check settings change while it is being checked, that
  result is dropped and the new settings are checked on the next tick.
- Only `GET` and `HEAD` are sent.
- Redirects are not followed unless the monitor enables them. Without that, a
  `301` or `302` is a failure unless it is the expected status. With it, Canary
  follows at most 3 redirects; a fourth is a failure.
- The timeout covers the whole check, redirects included, and starts when the
  check itself starts, not when it was queued.
- A request that fails without a response stores "network error" and the
  cause. On **Docker / Node** the common causes use a short fixed message,
  such as "connection refused", "connection closed", "TLS error",
  "certificate error", "invalid HTTP response" or "could not resolve the
  name", the same whether or not the monitor verifies certificates; a rarer
  cause shows as "network error" with its error code, such as
  `network error (ERR_SOMETHING)`, without addresses. A certificate failure
  names which one, as `certificate error (CERT_HAS_EXPIRED)`,
  `certificate error (DEPTH_ZERO_SELF_SIGNED_CERT)` or
  `certificate error (ERR_TLS_CERT_ALTNAME_INVALID)` (a wrong name); a key or
  signature that is too weak reads `certificate error (UNSPECIFIED)`. On
  **Docker / Node**, a `407` answer stores "HTTP 407" and is always a failure,
  even when 407 is the expected status. On **Cloudflare** the runtime's own
  error text is stored, cut to 200 characters.
- Certificates are verified. A self-signed, expired or wrongly named
  certificate is a failure, unless the monitor sets `ignore_tls` (Docker /
  Node only, see below).

## Keyword checks

A pull monitor may set an optional `keyword`: a text that must appear in the
response body. The match is exact and case-sensitive, as in Uptime Kuma: no
patterns or regular expressions, no "must not appear" and no JSON paths.
Canary looks at the page's source, not at the page as a browser draws it, so
text that scripts add later is not seen. Empty or null means no keyword; at
most 200 characters; control characters are refused. A `HEAD` monitor cannot
have a keyword: a `HEAD` answer has no body, so the API refuses the
combination with 400.

- The answer's status is judged as today. Only when the response would be `up`
  or `degraded` is the body read; an unexpected status is reported as before
  and its body is not read.
- If the text is missing, the result is `down` with the message
  `HTTP 200, keyword not found` (with the response's own status).
- The body is read as a stream and reading stops at the first match. Cloudflare
  reads at most **64 KB** of decoded body; Docker / Node reads at most **1 MB**.
  If the limit is reached without a match, the result is `down` with the
  message `HTTP 200, keyword not found in the first 64 KB` (or `first 1 MB` on
  Docker / Node): Canary reports only what it verified and says how much it
  read, so it does not call a monitor `up` on text it did not see. Match a
  text that appears early in the page, or check an API that answers less.
- On Cloudflare, Canary allows at most **4 keyword checks a minute** for the
  whole installation, counted like web checks a minute: a monitor checked
  every 5 minutes counts one fifth, and each keyword monitor counts one
  keyword check per run (following redirects does not multiply it). This is
  Canary's own limit, not a Cloudflare quota. The API refuses a create, change
  or resume that raises the use over it with 400 `over_budget`, and the form
  shows the reason at the keyword field; a change that does not raise the use
  (a rename, a slower interval, removing a keyword) is still allowed when an
  installation is already over a limit. The scheduler starts at most 4
  keyword checks in one tick, after a gap too; it picks them by when they were
  due, shorter interval first on a tie, and the rest wait for the next tick
  without delaying monitors that have no keyword. Docker / Node has no
  keyword budget.
- The body is decoded as UTF-8, as a browser's `fetch` does. A match works
  across chunk borders and inside multi-byte characters; invalid bytes become
  `U+FFFD`. Only UTF-8 pages match letters beyond plain English ones (Workers
  can decode only UTF-8), so a page in another charset may not match its
  accented text.
- `gzip` and `brotli` answers are decoded on both request paths, including
  `ignore_tls` monitors. Node's `fetch` also decodes `deflate`; local workerd
  did not decode `deflate`, so a `deflate` answer may not match on Cloudflare.
  On the `ignore_tls` path, `deflate` must be zlib-wrapped. An empty body, a
  `204`, `205` or `304` answer, or a `HEAD` answer contains no keyword.
- Redirects behave as today: only the final response's body is read; the
  bodies of redirect hops are discarded.
- The timeout covers the whole check, the body read included. A server that
  sends slowly or never ends its body is cut off at the timeout, and checks
  still run in the same pool and within the tick's deadline, so it does not
  hold up other monitors.
- The body is never stored, logged or shown, and the message never quotes it
  or the keyword. The admin API shows the keyword; the public status endpoint
  never returns it. Monitors without a keyword send the same requests as
  before and their bodies are not read.

**CPU cost.** Real CPU time on Cloudflare is not measured. In local workerd
(miniflare; workerd process CPU from `/proc/<pid>/schedstat`, 40 checks of
64 KB with 6 at once, median of 5 runs), reading and scanning the bodies added
about 11 to 18 ms over the same 40 checks without a keyword on a quiet
machine; the independent review measured 25 to 68 ms on a busy machine. The
scanner alone took about 56 µs per check; reading the body through `fetch` is
most of the cost. That is why Cloudflare reads 64 KB and allows 4 keyword
checks a minute and 4 a tick. On Docker / Node, 40 checks of 1 MB took about
85 to 95 ms CPU in total in a local measurement. See [SPEC.md](SPEC.md) for
the full method.

## Self-signed certificates (Docker / Node only)

A pull monitor with `ignore_tls: true` accepts a certificate Canary cannot
verify, such as a self-signed one on a router or NAS. It is off by default and
applies to that one monitor only.

**The risk.** With verification off, Canary cannot tell the real host from
anyone who can intercept the connection on the way to it. `up` then only means
"something answered at that address", and an expired certificate or one for
the wrong name goes unnoticed too. Turn it on only for hosts you control on a
network you trust, and prefer a valid certificate where you can.

What it does and does not change:

- Only that monitor's own requests skip verification, and only to the host
  named in its URL (any port). A redirect to a different host is verified as
  usual, so a self-signed host cannot vouch for another one.
- Each unverified request opens its own connection, closed once the headers
  arrive. It is never reused, by that monitor or any other; monitors without
  the setting never share a connection with it.
- Alerts, other monitors and everything else always verify. Nothing
  process-wide is switched off.
- Address checks, redirects, methods and the timeout work as for every check.
  Two things differ: proxy settings from the environment (such as
  `HTTPS_PROXY`) are not used, the request always connects directly, and the
  ports `fetch` refuses to call (such as 6000) are not refused.
- The admin API shows `ignore_tls` on the monitor. The public status endpoint
  does not return it, stored messages never name it, and the common failure
  messages read the same with or without it. That does not hide it
  completely: a rare failure may read differently, and a monitor that is
  `up` on a host known to have a self-signed certificate gives it away.
- Changing the monitor's URL keeps the setting. Switch it off when the new
  host has a valid certificate.

On **Cloudflare** it is not available: a Worker always verifies the
certificates of the hosts it calls, with no per-request way to skip that, so
the API refuses a request that sets `ignore_tls: true`. A monitor moved from
Docker / Node that still has it can be renamed, paused or switched off, but its
checks fail with "this check is not supported on this target" until it is
switched off. Run the Docker / Node target to check such hosts.

## Which URLs are checked

URLs are `http://` or `https://` only, without a user name or password in the
URL.

On **Cloudflare**, Canary refuses private-network and local targets and makes no
request to them: private, loopback, link-local and CGNAT addresses (such as
`10.0.0.1`, `192.168.1.10`, `127.0.0.1`, `169.254.169.254`, `[::1]`,
`[fd00::1]`), `localhost`, names without a dot (such as `nas`) and local
suffixes such as `.local`, `.lan`, `.internal` and `.home.arpa`. A redirect to
such a target is refused too. A public name that resolves to a private address
is not detected, but Cloudflare cannot reach it either. To check hosts on your
own network, run the Docker / Node target.

On **Docker / Node**, private and local targets are allowed.

## When checks run

| | Cloudflare | Docker / Node |
|---|---|---|
| Scheduler | Cron trigger, every minute | Timer, every 10 seconds |
| Checks per tick | At most 40 | No fixed limit |
| Checks at once | 6 | 16 |
| Longest timeout | 8 seconds | 30 seconds |
| A check must finish within | 58 s of the tick's start | 45 s of the tick's start |

A monitor is checked when its interval has passed since its last result. When
more monitors are due than a tick can take, the ones whose last result is
oldest go first and the rest run on the next ticks, so a burst of due monitors
spreads out by itself. On Cloudflare, a monitor that follows redirects counts
as 4 of the 40, because each redirect is another outbound request; 10 of
Cloudflare's 50 outbound requests per run are kept for alerts.

Results are written once per tick, after all of its checks finish, so a slow
target delays when the tick's other results appear by up to its timeout.

Two ticks never run at the same time: a tick holds a lease in the database, and
a tick that starts while another still runs does nothing. On Docker / Node,
stopping the container ends the running tick at once: checks still running are
dropped without a result and the others are saved.

## Data kept

Each tick also deletes old data, once an hour and a little at a time: hourly
uptime after 7 days, daily uptime after 1 year, and state changes after 90
days. The amount grows with the number of monitors, so it keeps up however
many there are.

## When Canary itself was not running

If no tick has finished for more than 4 minutes, Canary treats that time as
not running: a push deadline that passed then is not reported as missed, and
the sender gets a full interval and grace from when Canary is back. One failed
tick is not enough. On Cloudflare a tick evaluates at most 60 monitors, oldest
first, so with many monitors this catching up can take a few ticks.
