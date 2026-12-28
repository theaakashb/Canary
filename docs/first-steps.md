# First steps with the API

The quickest start is the dashboard: open Canary's address, sign in with your
admin token and add a monitor, or [import from Uptime Kuma](import.md). This
page does the same first steps with the admin API, for automation or for
scripting your set-up. Every field and endpoint is listed in
[API and public status](api.md).

First set two shell variables: your Canary address and the admin token. The
token is read into the variable, so it is never typed on a command line or
saved in your shell history.

On Docker, in the folder that holds `.env`:

```sh
export CANARY_URL=http://127.0.0.1:3000
export ADMIN_TOKEN="$(sed -n 's/^ADMIN_TOKEN=\(..*\)/\1/p' .env | tail -n 1)"
```

On Cloudflare, use your Worker's address, and paste the token when `read`
waits (nothing is shown while you paste; press Enter after it):

```sh
export CANARY_URL=https://canary.your-subdomain.workers.dev
read -rs ADMIN_TOKEN && export ADMIN_TOKEN
```

Replace `your-subdomain` with yours, or use your custom domain. The token goes
in the `Authorization` header only, never in a URL. While a `curl` command
runs, other users of the same machine can see its header in the process list,
so run these commands on a machine only you use.

Check that the server answers:

```sh
curl "$CANARY_URL/api/health"
```

The answer is `{"status":"ok"}`, or 503 `{"status":"unavailable"}` if the
scheduler has not ticked for over 4 minutes (see
[Health check](configuration.md#health-check)).

The admin requests below also need the network gate to let you in:

- On Docker, the default list lets in the host itself: its requests reach the
  container from Docker's gateway, a private address. If you set
  `ALLOWED_CLIENTS`, keep the private ranges in it (see
  [Who can reach Canary](docker.md#who-can-reach-canary)).
- On Cloudflare, your device must be in `ALLOWED_CLIENTS` (see
  [Access](access.md)).

## Create a web monitor

A web monitor (type `pull`) checks an HTTP or HTTPS address on its interval.
This one checks `https://example.com/` every 60 seconds, and keeps the new
monitor's `id` in a variable for the next commands:

```sh
MONITOR=$(curl -sS -X POST "$CANARY_URL/api/v1/monitors" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Website - Example","type":"pull","interval_seconds":60,"url":"https://example.com/"}')
export MONITOR_ID="$(printf '%s' "$MONITOR" | sed -n 's/^{"id":"\([^"]*\)".*/\1/p')"
echo "$MONITOR_ID"
```

The last line prints the id. If it prints nothing, run `echo "$MONITOR"` to see
Canary's error. Read the monitor back:

```sh
curl -sS "$CANARY_URL/api/v1/monitors/$MONITOR_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

`state` is `null` until the first check runs, then `up`, `degraded` or `down`.
The admin page runs that check as soon as you save. From here, ask for it:

```sh
curl -sS -X POST "$CANARY_URL/api/v1/monitors/$MONITOR_ID/check" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

Two failed scheduled checks in a row make the monitor `down`, unless you
[set another number](http-checks.md#failed-checks-until-down). A check you ask
for can only bring it up.
The scheduler runs once a minute on Cloudflare and every 10 seconds on Docker.
See [HTTP checks](http-checks.md).

## Create a push monitor

A push monitor (type `push`) waits for your script or device to send a
heartbeat. This one expects a heartbeat every 5 minutes and allows 60 seconds
of grace. Its push token is kept in a variable:

```sh
PUSH_MONITOR=$(curl -sS -X POST "$CANARY_URL/api/v1/monitors" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Backup - Example","type":"push","interval_seconds":300,"grace_seconds":60}')
export PUSH_TOKEN="$(printf '%s' "$PUSH_MONITOR" | sed -n 's/.*"push_token":"\([^"]*\)".*/\1/p')"
```

The push token is a secret: anyone with it can mark the monitor up, degraded
or down, from anywhere, because push paths are outside the access list. To
copy it into your sender's settings, show it with `printf '%s\n' "$PUSH_TOKEN"`.

**A new push monitor watches nothing until its first push.** Until then it
shows no data (`state` is `null`) and raises no alert, however long the sender
stays silent. Send the first heartbeat now, with the token in a header so it
stays out of URLs and proxy logs:

```sh
curl -sS -X POST -H "Authorization: Bearer $PUSH_TOKEN" \
  "$CANARY_URL/api/push?status=up&msg=OK&ping=42"
```

The answer is `{"ok":true,"state":"up",...}`. From now on the monitor becomes
`down` if no heartbeat arrives within its interval plus grace. Uptime Kuma
style URLs (`/api/push/<token>?status=up&msg=OK&ping=`) work too. To reuse an
Uptime Kuma push token, pass it as `push_token` when creating the monitor.
Sub-checks, TTL and limits are in [Push checks](push.md).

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

Each monitor alerts through one channel: a JSON webhook, Telegram, Discord, Slack,
ntfy, Gotify or email (see [Alerts](alerts.md)). This adds a webhook to the web monitor created
above:

```sh
curl -sS -X PATCH "$CANARY_URL/api/v1/monitors/$MONITOR_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"notify_type":"webhook","notify_webhook_url":"https://hooks.example.com/canary"}'
```

Replace the webhook URL with yours. On Cloudflare a webhook must be a public
`http` or `https` address; on Docker private addresses are allowed.

Alert secrets are write-only: the answer says `"notify_webhook_url_set":true`
instead of returning the URL. To change a secret, send a new value; `null`
clears it, and `"notify_type":null` turns alerts off and clears the secrets.
For Telegram, use `notify_type`, `notify_telegram_bot_token`,
`notify_telegram_chat_id` and the other fields in
[API and public status](api.md#monitor-fields).

Send a test alert through the monitor's channel:

```sh
curl -sS -X POST "$CANARY_URL/api/v1/monitors/$MONITOR_ID/test-alert" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

`{"ok":true}` means the destination accepted it. Anything else comes with
Canary's own error message, never the secret. You can send one test every 30
seconds per monitor. See [Test alerts](api.md#test-alerts).

## Check the list

```sh
curl -sS "$CANARY_URL/api/v1/monitors" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

This returns every monitor with its state, settings and `alert_failure` (the
last delivery failure, if any).

In the web page, press **Select** above the list to tick several monitors and
pause, resume, group, set alerts for or delete them together. Only ticked
monitors that the search still shows are changed. To pause or delete one monitor, use the
dashboard or the [endpoints](api.md#endpoints).
