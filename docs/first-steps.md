# First steps with the API

There is no dashboard yet and no Uptime Kuma import page yet: today you create
and manage monitors with the admin API. This page walks through the first
monitors and an alert destination. Every field and endpoint is listed in
[API and public status](api.md).

Set two shell variables first: your Canary address, and the admin token from
your environment or `.env`. Replace both values with your own.

```sh
export CANARY_URL=http://127.0.0.1:3000
export ADMIN_TOKEN=paste-your-admin-token-here
```

On Cloudflare, set `CANARY_URL` to `https://canary.your-subdomain.workers.dev`
(or your custom domain). On Docker, `http://127.0.0.1:3000` is the port
published by `compose.example.yml`. The token goes in the `Authorization`
header only, never in a URL. Check that the server answers:

```sh
curl "$CANARY_URL/api/health"
```

The answer is `{"status":"ok"}`. All the admin requests below need the
network gate to let you in: from the same machine on Docker that is automatic,
and on Cloudflare your device must be in `ALLOWED_CLIENTS` (see
[Access](access.md)).

## Create a web monitor

A web monitor (type `pull`) checks an HTTP or HTTPS address on its interval.
This one checks `https://example.com/` every 60 seconds:

```sh
curl -sS -X POST "$CANARY_URL/api/v1/monitors" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Website - Example","type":"pull","interval_seconds":60,"url":"https://example.com/"}'
```

The answer is the new monitor, including its `id`. Copy that id into a
variable so the next commands can use it:

```sh
export MONITOR_ID=paste-the-id-here
```

Read it back:

```sh
curl -sS "$CANARY_URL/api/v1/monitors/$MONITOR_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

`state` is `null` until the first check runs, then `up`, `degraded` or `down`.
The first failure does not change the state; two failures in a row make the
monitor `down`. See [HTTP checks](http-checks.md). On Cloudflare the scheduler
runs once a minute; on Docker it runs every 10 seconds.

## Create a push monitor

A push monitor (type `push`) waits for your script or device to send a
heartbeat. It becomes `down` if no heartbeat arrives within its interval plus
grace. This one expects a heartbeat every 5 minutes and allows 60 seconds of
grace:

```sh
curl -sS -X POST "$CANARY_URL/api/v1/monitors" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Backup - Example","type":"push","interval_seconds":300,"grace_seconds":60}'
```

The answer includes a random `push_token`. Treat it as a secret: anyone with
it can mark the monitor up, degraded or down. Copy it into a variable:

```sh
export PUSH_TOKEN=paste-the-push-token-here
```

Send a heartbeat with the token in a header, so it stays out of URLs and proxy
logs:

```sh
curl -sS -X POST -H "Authorization: Bearer $PUSH_TOKEN" \
  "$CANARY_URL/api/push?status=up&msg=OK&ping=42"
```

The answer is `{"ok":true,...}`. The push path is outside the access list, so
senders can be anywhere. Uptime Kuma style URLs
(`/api/push/<token>?status=up&msg=OK&ping=`) still work; see
[Push checks](push.md) for sub-checks, TTL and limits. If your sender is in
Uptime Kuma and you want to reuse its push token, pass it as `push_token` when
creating the monitor (10 to 32 random characters).

## Create a monitor with a self-signed certificate

On Docker or Node only, a pull monitor can accept a self-signed or otherwise
unverifiable certificate from its own host by setting `ignore_tls: true`:

```sh
curl -sS -X POST "$CANARY_URL/api/v1/monitors" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Router - Example","type":"pull","interval_seconds":60,"url":"https://router.example.com/","ignore_tls":true}'
```

Replace the URL with your host's. On Cloudflare this request is refused with
400: a Worker always verifies certificates. With `ignore_tls` on, Canary can no
longer tell the real host from someone intercepting the connection, and an
expired or wrongly named certificate goes unnoticed. Use it only for hosts you
control on a network you trust, and read the risks in
[HTTP checks](http-checks.md#self-signed-certificates-docker--node-only).

## Add an alert destination and send a test alert

Alerts go to one channel per monitor: a JSON webhook or Telegram. This adds a
webhook to the web monitor created above:

```sh
curl -sS -X PATCH "$CANARY_URL/api/v1/monitors/$MONITOR_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"notify_type":"webhook","notify_webhook_url":"https://hooks.example.com/canary"}'
```

Replace the webhook URL with yours. On Cloudflare a webhook must be a public
`http` or `https` address; on Docker private addresses are allowed. The answer
says `"notify_webhook_url_set":true` instead of returning the URL: alert
secrets are write-only. To change one, send a new value; `null` clears it, and
`"notify_type":null` turns alerts off and clears the secrets. For Telegram,
use `notify_type`, `notify_telegram_bot_token`, `notify_telegram_chat_id` and
the other fields in [API and public status](api.md#monitor-fields).

Send a test alert through the monitor's channel:

```sh
curl -sS -X POST "$CANARY_URL/api/v1/monitors/$MONITOR_ID/test-alert" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

`{"ok":true}` means the destination accepted it; anything else is reported with
Canary's own error message and never the secret. A test can be sent once every
30 seconds per monitor. See [Test alerts](api.md#test-alerts).

## Check the list

```sh
curl -sS "$CANARY_URL/api/v1/monitors" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

This returns every monitor with its state, settings and `alert_failure` (the
last delivery failure, if any). To pause or delete a monitor, see the endpoints
in [API and public status](api.md#endpoints). There is no dashboard or import
page to do it for you yet.
