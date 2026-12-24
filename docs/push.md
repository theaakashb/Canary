# Push checks

A push monitor waits for your job, cron script or device to send a heartbeat. If no heartbeat arrives within the monitor's interval plus grace, the monitor becomes `down` at the first scheduler tick after the deadline. The scheduler ticks every minute on Cloudflare and every 10 seconds on Docker/Node. If Canary was not running when the deadline passed, the monitor shows "no data" when Canary returns and gets one fresh interval plus grace before a missed push is reported; see [Counting time](SPEC.md#counting-time).

**A push monitor that has never received a push has no deadline.** It stays "no data" and raises no alert, however long its sender stays silent; its first push starts the clock. After an import, a sender that was never switched over to Canary therefore goes unnoticed until it pushes once, so check that every imported push monitor shows a state.

The push endpoint is outside the network gate, because senders can be anywhere. A push is authorised by its monitor's push token alone. Treat the token as a password: anyone with it can mark the monitor up, degraded or down. See [Access](access.md) for how the gate treats push paths.

## Push URL

```text
GET|POST https://canary.example.com/api/push/<token>?status=up&msg=OK&ping=
```

Uptime Kuma push URLs keep working: change only the host to your Canary host. Uptime Kuma's default `status=up&msg=OK&ping=` works as it is; an empty `ping` means no latency. One trailing slash after the token is accepted too (`/api/push/<token>/?status=up`), as is `POST /api/push/` with a Bearer token.

Canary generates a random token for each push monitor. When creating a push monitor you can supply your own with `push_token`, for example an existing Uptime Kuma token, so your senders change only the host: 10 to 32 characters from letters, digits, `_` and `-`. A token already in use is refused with 409 `push_token_in_use`. A token you supply must be random, like the ones Canary and Uptime Kuma generate: it is the push endpoint's only protection, and Canary accepts any token of the right shape, `aaaaaaaaaa` included.

### Parameters

| Parameter | Meaning |
|---|---|
| `status` | `up`, `degraded` or `down`. Missing or empty means `up`, as in Uptime Kuma. Anything else is rejected with 400. |
| `msg` | Optional message. Cut to 512 Unicode characters, never in the middle of a character. |
| `ping` | Optional latency in milliseconds, stored with the result. Read as Uptime Kuma reads it, with `parseFloat`: the leading number counts, so `ping=12ms`, `ping=12s` and `ping=12,5` store 12. A value that gives no usable latency (empty, `N/A`, negative or above 100,000,000,000) stores none. A `ping` never refuses the push. |
| `check` | Optional sub-check name. Updates only that sub-check. Names are 1 to 64 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `-` and space; a monitor has at most 20 sub-checks. Anything else is rejected with 400. |
| `ttl` | Optional lifetime in seconds for a sub-check; a positive integer. Without `ttl` the sub-check never expires. With `ttl`, when the time passes without another push the sub-check becomes `degraded` with the message `expired`. |

Examples:

```sh
# A plain heartbeat, with a latency in milliseconds.
curl "https://canary.example.com/api/push/<token>?status=up&msg=OK&ping=42"

# Report a failure.
curl "https://canary.example.com/api/push/<token>?status=down&msg=backup%20failed"

# A sub-check that expires after 300 s without a push.
curl "https://canary.example.com/api/push/<token>?check=backup&status=up&msg=ok&ttl=300"
```

## Sub-checks

A sub-check is a named part of one monitor, such as a backup job or a second host. The monitor's state is the worst of its own state and its live sub-checks: `down` beats `degraded`, which beats `up`.

**A sub-check push does not count as the monitor's own push.** Senders must also push the monitor itself, without `check=`. Otherwise the monitor is marked `down` for a missed push, whatever its sub-checks say.

For example, a backup job that should report itself and a sub-check on every run sends both:

```sh
curl "https://canary.example.com/api/push/<token>?status=up&msg=OK&ping=42"
curl "https://canary.example.com/api/push/<token>?check=backup&status=up&msg=ok&ttl=300"
```

Until the monitor itself has been pushed for the first time, it shows "no data" whatever its sub-checks say. A sub-check pushed before then raises no event or alert, and the push response includes `"awaitingMainPush": true`. After an outage, a monitor can also show "no data" while it waits for its next push; the response then says `"awaitingMainPush": false`.

## Token in a header

Instead of putting the token in the URL, send a `POST` to `/api/push` with the token as a Bearer token:

```sh
curl -X POST \
  -H "Authorization: Bearer <token>" \
  "https://canary.example.com/api/push?status=up&msg=OK&ping=42"
```

Prefer the header where your sender supports it: with the token in the URL, the URL ends up in proxy logs, with `POST` as well as `GET`. The token-in-URL form stays for compatibility, including with Uptime Kuma.

## Paused monitors

While a monitor is paused, pushes to it are still accepted with 200, but nothing is written: the response has `ok: true`, `written: false`, `changed: false` and `state: null`. No result, state, sub-check, deadline, event or alert changes, and a paused monitor stays "no data". A paused monitor raises no missed-push or sub-check expiry alert.

During a maintenance window, pushes are remembered instead; see
[Maintenance windows](api.md#maintenance-windows).

Resuming, by hand or when a timed pause ends, starts a fresh interval plus grace from the resume time; pushes sent while paused are not replayed. A monitor that has never received a push gets no deadline from resuming either: it waits for its first push.

## Responses

| Status | Meaning |
|---|---|
| 200 | The push was accepted. The JSON body has `ok: true`, `state`, `written`, `changed` and `duplicate`. A repeat inside the duplicate window returns 200 with `written: false` and `duplicate: true`. A push to a paused monitor returns 200 with `written: false`, `changed: false` and `state: null`. |
| 400 | Bad input: unknown `status`, invalid `check` name, invalid `ttl`, or more than 20 sub-checks. Nothing is written. |
| 404 | Unknown or missing push token. Nothing is written. |
| 429 | The push is over a limit. The response has a `Retry-After` header in whole seconds; a sender that waits that long is accepted. Nothing is written. |
| 503 | The database write lost a race three times. Retry later. |

## Duplicates and limits

- A push identical to the last written one returns 200 and writes nothing, if it would change neither the stored state nor a TTL.
  - For a push to the monitor itself, "identical" means the same `status` and `msg` within the smaller of 30 s and the monitor's grace.
  - A sub-check push without `ttl` is dropped when it repeats that sub-check's `status` and `msg` within 30 s.
  - A sub-check push with `ttl` is never dropped as a duplicate.
- A dropped duplicate does not move the monitor's deadline. A sender that keeps to its interval never misses because of a dropped push.
- The monitor's own pushes have an hourly allowance of `max(120, 2 × ⌈3600 / interval⌉)` written pushes, where 120 is the monitor's `push_limit_per_hour` setting. Above it, a push is still written once half an interval has passed since the last written one, so a steady sender is never marked down. Over the limit, Canary returns 429 with `Retry-After`.
- All sub-checks of one monitor share an hourly budget of `max(1500, 25 × ⌈3600 / interval⌉)` database rows written, counting state changes and TTL expiries too. A push that would go over the budget gets 429 with `Retry-After` until the end of the clock hour. The monitor's own pushes have a separate limit, so sub-checks can never cause the monitor's own push to be refused.

The full rules, including time accounting and outage handling, are in the [specification](SPEC.md).
