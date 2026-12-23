# Push checks

A push monitor waits for your job, cron script or device to send a heartbeat. If no heartbeat arrives within the monitor's interval plus grace, the monitor becomes `down`.

The push endpoint is outside the network gate, because senders can be anywhere. A push is authorised by its monitor's push token alone. Treat the token as a password: anyone with it can mark the monitor up, degraded or down. See [Access](access.md) for how the gate treats push paths.

## Push URL

```text
GET|POST https://canary.example.com/api/push/<token>?status=up&msg=OK&ping=
```

Uptime Kuma push URLs keep working: change only the host to your Canary host. Uptime Kuma's default `status=up&msg=OK&ping=` works as it is; an empty `ping` means no latency.

### Parameters

| Parameter | Meaning |
|---|---|
| `status` | `up`, `degraded` or `down`. Missing means `up`. Anything else is rejected with 400. |
| `msg` | Optional message. Cut to 512 Unicode characters, never in the middle of a character. |
| `ping` | Optional latency in milliseconds, stored with the result. Must be a non-negative number; an empty value means no latency. A negative or non-numeric value is rejected with 400. |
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

Before the monitor itself has been pushed for the first time, it shows "no data" whatever its sub-checks say. A sub-check pushed before then raises no event or alert, and the push response includes `"awaitingMainPush": true`. After an outage, a monitor can also show "no data" while it waits for its next push; the response then says `"awaitingMainPush": false`.

## Token in a header

Instead of putting the token in the URL, send a `POST` to `/api/push` with the token as a Bearer token:

```sh
curl -X POST \
  -H "Authorization: Bearer <token>" \
  "https://canary.example.com/api/push?status=up&msg=OK&ping=42"
```

The token-in-URL form stays for compatibility, including Uptime Kuma, but the URL ends up in proxy logs with `POST` as well as `GET`. Prefer the header where your sender supports it.

## Responses

| Status | Meaning |
|---|---|
| 200 | The push was accepted. The JSON body has `ok: true`, `state`, `written`, `changed` and `duplicate`. A repeat inside the duplicate window returns 200 with `written: false` and `duplicate: true`. |
| 400 | Bad input: unknown `status`, invalid `check` name, invalid `ttl` or `ping`, or more than 20 sub-checks. Nothing is written. |
| 404 | Unknown or missing push token. Nothing is written. |
| 429 | The push is over a limit. The response has a `Retry-After` header in whole seconds; a sender that waits that long is accepted. Nothing is written. |
| 503 | The database write lost a race three times. Retry later. |

## Duplicates and limits

- A push identical to the last written one returns 200 and writes nothing, if it would change neither the stored state nor a TTL. For a push to the monitor itself, "identical" means the same `status` and `msg` within the smaller of 30 s and the monitor's grace. A sub-check push without `ttl` is dropped when it repeats that sub-check's `status` and `msg` within 30 s. A sub-check push with `ttl` is never dropped as a duplicate.
- A dropped duplicate does not move the monitor's deadline. A sender that keeps to its interval never misses because of a dropped push.
- The monitor's own pushes have an hourly allowance of `max(120, 2 × ⌈3600 / interval⌉)` written pushes, where 120 is the monitor's `push_limit_per_hour` setting. Above it, a push is still written once half an interval has passed since the last written one, so a steady sender is never marked down. Over the limit, Canary returns 429 with `Retry-After`.
- All sub-checks of one monitor share an hourly budget of `max(1500, 25 × ⌈3600 / interval⌉)` database rows written, counting state changes and TTL expiries too. A push that would go over the budget gets 429 with `Retry-After` until the end of the clock hour. The monitor's own pushes have a separate limit, so sub-checks can never cause the monitor's own push to be refused.

The full rules, including time accounting and outage handling, are in the [specification](SPEC.md).
