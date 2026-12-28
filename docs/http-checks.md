# HTTP checks

How and when Canary checks HTTP(S) endpoints ("pull" monitors). Create
monitors as shown in [First steps with the API](first-steps.md); this guide
describes how a monitor's settings are used. To check a port instead of a web
address, see [Port checks](port-checks.md).

## What a check does

Each check sends one request to the monitor's URL and records a result:

| Result | When |
|---|---|
| `up` | The response has a 2xx status, or exactly the expected status if the monitor sets one, and the body passes the monitor's [keyword](#keyword-checks) or [JSON check](#json-checks), if it has one. |
| `degraded` | As `up`, but slower than the monitor's latency threshold, or its certificate has 14 days or less left (Docker / Node only, see below). |
| failure | Any other status, a timeout, a network error, a failed keyword or JSON check, or a target Canary refuses to check. |

- One failure does not change the monitor's state, raises no event and sends
  no alert; it shows as a failed result. A second failure in a row makes the
  monitor `down`, unless you
  [set another number](#failed-checks-until-down).
- The latency is the time until the response headers arrive. Without a keyword
  Canary never reads the response body, so a large or endless body costs
  nothing. With a keyword, the body is read as a stream after the headers
  arrive (see below); the latency still measures only up to the headers.
- Checks are never answered from a cache: on Cloudflare each request bypasses
  Cloudflare's cache, so a dead target cannot look `up` from a cached copy.
- If a monitor's URL or check settings change while it is being checked, that
  result is dropped and the new settings are checked on the next tick.
- The admin page checks a monitor as soon as you save or resume it. **Check now**
  in its side page checks it again. A success counts like any other and can bring
  the monitor back up. A failure only shows you the reason: scheduled checks
  decide when a monitor is down.
- Only `GET` and `HEAD` are sent.
- Redirects are not followed unless the monitor enables them. Without that, a
  `301` or `302` is a failure unless it is the expected status. With it, Canary
  follows at most 3 redirects; a fourth is a failure.
- The timeout covers the whole check, redirects included, and starts when the
  check itself starts, not when it was queued.
- Certificates are verified. A self-signed, expired or wrongly named
  certificate is a failure, unless the monitor sets `ignore_tls` (Docker /
  Node only, see below).

### Failure messages

A request that fails without a response stores "network error" and the cause.

- On **Docker / Node** the common causes use a short fixed message, such as
  "connection refused", "connection closed", "TLS error", "certificate
  error", "invalid HTTP response" or "could not resolve the name". It reads
  the same whether or not the monitor verifies certificates.
- A rarer cause shows as "network error" with its error code, such as
  `network error (ERR_SOMETHING)`, without addresses.
- A certificate failure names which one, as
  `certificate error (CERT_HAS_EXPIRED)`,
  `certificate error (DEPTH_ZERO_SELF_SIGNED_CERT)` or
  `certificate error (ERR_TLS_CERT_ALTNAME_INVALID)` (a wrong name). A key or
  signature that is too weak reads `certificate error (UNSPECIFIED)`.
- On **Docker / Node**, a `407` answer stores "HTTP 407" and is always a
  failure, even when 407 is the expected status.
- On **Cloudflare** the runtime's own error text is stored, cut to 200
  characters.

## Failed checks until down

**Failed checks in a row until down** is a number from 1 to 10 on every web and
port monitor. It is 2 unless you change it. The form says how long an outage
takes to show with the number and interval you typed.

- With **1**, the first failed check makes the monitor `down` and sends the
  alert. A hiccup of a few seconds can do that too.
- With **2 or more**, the monitor keeps its state while Canary counts, and
  sends nothing. The failed checks are in its recent results. Above 2, or when
  it shows no data yet, the monitor's page also shows the count, such as "2 of
  5 failed checks".
- The outage starts at the failed check that reaches the number. The time
  before it counts as up.
- Canary does not check more often after a failure. At one check a minute, 5
  failed checks take 4 to 5 minutes from the start of an outage.
- A check that works starts the count again, and so does a slow answer. A new
  address or other check setting does too, and so does a pause or a maintenance
  window. With the number at 2, a failure just before a pause still counts
  after it.
- You can change the number at any time. It applies from the next check, and a
  monitor that is down stays down until a check works.

A push monitor has no such number. It has its interval and extra wait.

## Pages behind a login

A web check can send a basic login (the kind where the browser itself asks for a
user name and password), other request headers such as an API key, or both. In
the form they are under **More options**. Through the API:

```sh
curl -X PATCH https://canary.example.com/api/v1/monitors/<id> \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"basic_auth": {"username": "canary", "password": "<password>"},
       "request_headers": [{"name": "X-Api-Key", "value": "<key>"}]}'
```

Make an account for Canary that can only read, or an API key with the fewest
rights the service offers. Canary has to store the value in a form it can send,
so anyone who can read its database or a backup file can read it.

- **Never shown again.** Canary shows that a login is set and the names of the
  headers. The user name, the password and the values appear in no answer,
  message, alert or log.
- **One server only.** They go to the scheme, host and port of the monitor's
  address. After a redirect to any other, Canary sends none of them for the rest
  of that check, even if a later redirect leads back. A login page on another
  host therefore does not work with this.
- **A new address.** If you change the monitor's address to another scheme, host
  or port, Canary deletes them, and the dashboard says so. Type them again if
  the new address needs them.
- **`http://` addresses.** Canary sends them there too, and the form warns you.
  Many devices at home have no `https`, and their own login page would send the
  password the same way. Anyone on the network path can read it, so use `https`
  for anything outside your own network.
- **`ignore_tls`.** Anyone who can intercept the connection can pose as the host
  and read them. The form warns about that too.
- A wrong or missing login usually shows as `HTTP 401, expected 2xx`. Some
  services block an account after several failed logins, and Canary tries again
  at every check.
- A page with its own login form is not supported. A session cookie in a `Cookie`
  header works until the session ends.

What can be sent:

| | Limit |
|---|---|
| User name and password | 512 characters each, no control characters, no colon in the user name. Other letters are sent as UTF-8; a very old server may expect another encoding and refuse them. |
| Headers | 10, with 4,096 characters in all, names included. |
| Values | Plain ASCII characters, without line breaks or spaces around them. |
| Names | Each name once, in any case. Not together: a login and an `Authorization` header. |

Canary refuses headers that belong to the connection (`Connection`,
`Transfer-Encoding`, `Upgrade`, `Proxy-*` and similar), frame the request
(`Host`, `Content-Length`), change its method (`X-HTTP-Method-Override`), or are
set by Canary or Cloudflare (`Accept`, `Accept-Encoding`, `Cache-Control`,
`Pragma`, `Range`, `User-Agent`, `CF-*`, `Sec-*`, `X-Forwarded-*` and similar).
Cloudflare Access service tokens are `CF-*` headers, so they cannot be used.

A [backup](two-canaries.md) does not check these monitors, because the settings
copy never carries a login or header.

## Keyword checks

A pull monitor may set an optional `keyword`: a text that must appear in the
response body. The match is exact and case-sensitive, as in Uptime Kuma: no
patterns or regular expressions.
Canary looks at the page's source, not at the page as a browser draws it, so
text that scripts add later is not seen.

- Empty or null means no keyword. At most 200 characters; control characters
  are refused.
- A `HEAD` monitor cannot have a keyword, because a `HEAD` answer has no body:
  the API refuses the combination with 400.
- The status is judged first. The body is read only when the response would
  be `up` or `degraded`; an unexpected status is reported as usual and its
  body is not read.
- If the text is missing, the result is `down` with the message
  `HTTP 200, keyword not found` (with the response's own status).
- With `keyword_inverted` (in the form: **Down when the text appears**) it is
  the other way round, for an error message that should never be on the page.
  Finding it gives `HTTP 200, keyword found`. Canary calls the page clean only
  after reading all of it: a page longer than the limit is `down` with
  `HTTP 200, only the first 64 KB could be checked for the keyword`.
- An inverted check also needs to read the page. If the text is not found and
  the page does not decode cleanly as UTF-8 text (another charset with accented
  letters, UTF-16, an encoding Canary cannot unpack), the result is `down` with
  `HTTP 200, the page could not be read as UTF-8 text`. Canary spots this by the
  replacement character `U+FFFD`, a NUL character or `ESC $` (used by
  ISO-2022-JP and ISO-2022-KR) in the decoded page, so a page that really
  contains one of them is `down` with this check too. Two rare old encodings,
  HZ and UTF-7, look like plain text and are not noticed.
- On Docker / Node, a compressed page whose data stops early can pass an
  inverted check if the server still sends a complete answer: Node reports no
  error for it. Monitors with `ignore_tls` do notice this for `gzip`.
- The body is read as a stream and reading stops at the first match.
  Cloudflare reads at most **64 KB** of decoded body; Docker / Node reads at
  most **1 MB**. If the limit is reached without a match, the result is `down`
  with the message `HTTP 200, keyword not found in the first 64 KB` (or
  `first 1 MB` on Docker / Node): Canary reports only what it verified and
  says how much it read. Match a text that appears early in the page, or check
  an API that answers less.
- Canary reads a page in at most **81 pieces** on Cloudflare and 1,310 on
  Docker / Node, because every piece costs CPU time however small it is. A
  piece is usually one chunk as the server sent it. Pages sent in chunks of
  1 KB or more normally fit. Pages that an app server streams row by row, such
  as a Flask or Starlette generator or a Go handler that flushes after each row,
  often need more. If a page needs more pieces, the result is `down`
  with `HTTP 200, not checked, the answer came in too many small pieces`. Have
  the server send larger chunks, or match a text near the top of the page.
- Compressed data is limited too, to 68 KB on Cloudflare and 1,088 KB on
  Docker / Node. A normal page inside the limits above does not reach this. One
  that does is `down` with
  `HTTP 200, not checked, the compressed answer is too long`.
- Only the final response's body is read; the bodies of redirect hops are
  discarded.
- The timeout covers the whole check, the body read included. A server that
  sends slowly or never ends its body is cut off at the timeout. Checks still
  run in the same pool and within the tick's deadline, so it does not hold up
  other monitors.
- The body is never stored, logged or shown, and the message never quotes it
  or the keyword. The admin API shows the keyword; the public status endpoint
  never returns it. Without a keyword, the body is not read.

## JSON checks

For an API that answers JSON, a pull monitor can check one value instead of a
keyword: `json_path` and `json_value` (in the form: **JSON path** and
**Expected value**).

For the answer `{"data":{"items":[{"state":"ready","count":3}]}}`:

| Path | Expected value |
|---|---|
| `data.items.0.state` | `ready` |
| `data.items.0.count` | `3` |

- Put dots between keys and use numbers for list items. There are no brackets,
  wildcards or expressions, and a key with a dot in it cannot be reached.
- Write text without quotes; capital letters matter. Numbers match by value,
  so `3` and `3.0` are the same. `true`, `false` and `null` match those words.
  A number beyond 9007199254740991 (positive or negative) never matches,
  because Canary could not tell it from its neighbours; have the API send it
  as text.
  A missing value, an object or a list never matches.
- The result is `down` with `HTTP 200, JSON value does not match`,
  `JSON value not found`, `answer is not JSON`, or
  `JSON not checked, the answer is longer than the first 64 KB` (1 MB on
  Docker / Node). No message quotes the answer.
- On Cloudflare, an answer with more than 1,024 `{` or 4,096 `[` is `down` with
  `HTTP 200, JSON not checked, the answer holds too many objects or lists`.
  Check an address that answers less, such as one page of a list.
- Everything else is as for keywords: `GET` only, the status is judged first,
  the same limits on size and pieces, and the same limit on Cloudflare.

### Keyword limit on Cloudflare

On Cloudflare, Canary allows at most **4 keyword checks a minute** for the
whole installation, JSON checks included. This is Canary's own limit, not a Cloudflare quota.
Docker / Node has no keyword budget.

- It is counted like web checks a minute: a monitor checked every 5 minutes
  counts one fifth, and each keyword monitor counts one keyword check per run
  (following redirects does not multiply it).
- The API refuses a create, change or resume that raises the use over it with
  400 `over_budget`, and the form shows the reason at the keyword field. A
  change that does not raise the use (a rename, a slower interval, removing a
  keyword) is still allowed when an installation is already over a limit.
- The scheduler starts at most 4 keyword checks in one tick, after a gap too.
  It picks them by when they were due, shorter interval first on a tie. The
  rest wait for the next tick, without delaying monitors that have no keyword.
- So near a full budget, keyword checks can run late: when more than 4 fall
  due in the same minute, some wait a tick or more.

The limits on what is read and on how often keep the CPU time of keyword checks small.
Real CPU time on Cloudflare is not measured; the local measurements are in
[SPEC.md](SPEC.md).

### How the body is decoded

- The body is decoded as UTF-8, as a browser's `fetch` does. A match works
  across chunk borders and inside multi-byte characters; invalid bytes become
  `U+FFFD`. Only UTF-8 pages match letters beyond plain English ones (Workers
  can decode only UTF-8), so a page in another charset may not match its
  accented text. An inverted keyword goes `down` on such a page (see above).
- On Cloudflare, Canary asks for uncompressed pages. Cloudflare's network may
  still ask your server for `gzip` or `brotli` and should unpack the answer
  before Canary sees it. Canary unpacks `gzip` that arrives compressed anyway;
  `brotli` that does is `down` with
  `HTTP 200, not checked, the answer arrived compressed with brotli`. If you see
  that, turn brotli off for the checked address. A `deflate` answer may not match.
- A `gzip` answer with more data after its end, such as two `gzip` files joined
  together, can be `down` on Cloudflare with
  `network error: Gzip decompression failed.`
- On Docker / Node, `gzip`, `brotli` and `deflate` are decoded, also for
  `ignore_tls` monitors. An answer compressed more than once is `down` with
  `HTTP 200, not checked, the answer is compressed more than once`.
  On the `ignore_tls` path, `deflate` must be zlib-wrapped.
- An empty body, a `204`, `205` or `304` answer, or a `HEAD` answer contains
  no keyword.

## Certificate expiry (Docker / Node only)

On Docker / Node, an `https` monitor becomes `degraded` when its certificate has
14 days or less left. The message says how long, as
`HTTP 200, certificate expires in 9 days`. This is always on and has no setting.

- You get one alert when the monitor becomes `degraded` and one when a check
  sees the renewed certificate, like for any other change. The alert names the
  states; the days are in the dashboard. If the monitor is already `degraded`
  because it is slow, the certificate adds no second alert.
- A check that fails is still a failure. Once the certificate has expired, new
  connections fail with `certificate error (CERT_HAS_EXPIRED)` and the monitor
  goes `down`.
- If the monitor follows redirects, Canary looks at the certificate of every
  `https` address on the way and warns about the one that ends first.
- There is no warning for a monitor whose URL starts with `http://`, or for one
  with `ignore_tls`.
- The date comes from the connection the check already uses, so it costs no
  extra request.

On **Cloudflare** there is no warning, because a Worker cannot read the
certificate of a site it calls. A backup there shows a copied monitor as `up`
while the main Canary on Docker shows it as `degraded`. It sends nothing about
the certificate, neither a warning nor a recovery.

## Self-signed certificates (Docker / Node only)

A pull monitor with `ignore_tls: true` accepts a certificate Canary cannot
verify, such as a self-signed one on a router or NAS. It is off by default and
applies to that one monitor only.

**The risk.** With verification off, Canary cannot tell the real host from
anyone who can intercept the connection on the way to it. `up` then only means
"something answered at that address", and an expired certificate or one for
the wrong name goes unnoticed too. Canary also does not warn before it expires. Turn it on only for hosts you control on a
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

URLs are `http://` or `https://` only. A check whose URL holds a user name or
password is refused without a request; use a
[login](#pages-behind-a-login) instead.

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
