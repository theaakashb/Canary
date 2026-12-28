# Checking a change in the running app

For anyone who changes Canary, person or coding agent. `make test` does not open
the dashboard, so a change people can see also needs a look in a browser. This
guide starts a throwaway Canary on your machine, next to a small example site
that you can switch off, and gives five walkthroughs. Do the ones your change
touches.

The dashboard and the API answer only your own machine, and each start makes a new
database and admin token. Never use a real Canary, its database, or real monitor
names, addresses or alert destinations here: screenshots often end up in a public
pull request.

## Start

At the repo root, with `npm ci` done:

```sh
npm run build:node
```

Run it again after every change, then start again: the server serves the built
files. Paste the next block into one shell and keep that shell for the rest of
the guide. If a port is taken, set `CANARY_PORT` and `TARGET_PORT` first.

```sh
export CANARY_PORT="${CANARY_PORT:-3210}" TARGET_PORT="${TARGET_PORT:-3211}"
export CANARY_URL="http://127.0.0.1:$CANARY_PORT" TARGET_URL="http://127.0.0.1:$TARGET_PORT"
export ADMIN_TOKEN="$(openssl rand -hex 32)" CHECK_DIR="$(mktemp -d)"
mkdir "$CHECK_DIR/evidence"

cat > "$CHECK_DIR/target.mjs" <<'EOF'
import { appendFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
const dir = process.env.CHECK_DIR;
createServer((req, res) => {
  if (req.method === "POST") {
    let body = "";
    req.on("data", (part) => (body += part));
    req.on("end", () => {
      appendFileSync(`${dir}/evidence/alerts.log`, `${body}\n`);
      res.end("ok");
    });
    return;
  }
  res.statusCode = existsSync(`${dir}/down`) ? 503 : 200;
  res.end("example");
}).listen(Number(process.env.TARGET_PORT), "127.0.0.1");
EOF

node "$CHECK_DIR/target.mjs" > "$CHECK_DIR/evidence/target.log" 2>&1 &
TARGET_PID=$!
env -u HEARTBEAT_URL -u SYNC_TOKEN -u SYNC_URL -u TRUSTED_PROXIES \
  ALLOWED_CLIENTS=127.0.0.1 PORT="$CANARY_PORT" DATABASE_PATH="$CHECK_DIR/canary.db" \
  node dist-node/node.js > "$CHECK_DIR/evidence/canary.log" 2>&1 &
CANARY_PID=$!
```

The example site answers 200, or 503 while the file `$CHECK_DIR/down` exists. It
is also the webhook: whatever Canary posts to it is added to
`$CHECK_DIR/evidence/alerts.log`.

## Check that it is ready

```sh
kill -0 "$CANARY_PID" && kill -0 "$TARGET_PID" && echo "both running"
curl -sS "$CANARY_URL/api/health"; echo
curl -sS -o /dev/null -w 'API %{http_code}\n' -H "Authorization: Bearer $ADMIN_TOKEN" "$CANARY_URL/api/v1/monitors"
curl -sS -o /dev/null -w 'example site %{http_code}\n' "$TARGET_URL/"
```

Expect this before you open a browser:

```text
both running
{"status":"ok"}
API 200
example site 200
```

If a line differs, read `canary.log` and `target.log` in `$CHECK_DIR/evidence`.
"address already in use" means another program has the port, and a 401 means that
program is answering you. Run the block under [Stop](#stop), pick other ports and
leave that program alone.

## Walkthroughs

Open `$CANARY_URL`. Do each walkthrough at a desktop width and at a phone width,
such as 1440 and 390 pixels. The names in quotes are the visible labels, which
are also what a browser script should look for.

Three things that mislead:

- An open page refreshes itself once a minute, and after a save, a resume or "Check
  now". Reload to see any other new state sooner.
- "Up" and "Down" are also a table heading and a chart legend. Read the state in
  the monitor's side page, on the line under its name. It can hold more than the
  state, such as `Down · 42 s`.
- By default a web monitor goes down after two failed checks in a row, so the first
  failure changes nothing.

### 1. Sign in

1. Enter a wrong "Admin token" and press "Sign in". Expect "That token is not
   right."
2. Sign in with the value of `$ADMIN_TOKEN`. Expect "No monitors yet".
3. Reload. You are still signed in.

The browser console shows 401 errors before you sign in. Those are expected.

### 2. A site goes down and comes back

1. Open `/add`. Set "Name" to `Website - Example`, "Address" to `$TARGET_URL/`
   and "Check every" to 10 seconds. Under alerts choose "Webhook" and set
   "Webhook address" to `$TARGET_URL/`. Press "Save".
2. The side page opens and says "Up" within a second or so, without a reload. Press
   "Check now". Expect "Checked. HTTP 200."
3. Press "Send test alert". Expect "Test sent through Webhook." and a new line in
   `alerts.log`.
4. Run `touch "$CHECK_DIR/down"`. Within about 30 seconds a reload shows "Down",
   and `alerts.log` has exactly one down alert.
5. Run `rm "$CHECK_DIR/down"`. A reload shows "Up" again, and `alerts.log` has one
   recovery alert.
6. Press "Edit". The saved webhook address is not shown.

### 3. A push monitor

1. Open `/add?type=push`. Set "Name" to `Backup - Example`, "Expect a push every"
   to 20 seconds and "Wait this much longer" to 0. Press "Save". Expect "No data".
2. Press "Copy with token". The copied command holds the push token; the page
   does not show it. Put the token in a variable:

   ```sh
   PUSH_TOKEN="<token from the copied command>"
   ```

3. Send a push, then reload. Expect "Degraded" and "Disk nearly full".

   ```sh
   curl -sS -X POST -H "Authorization: Bearer $PUSH_TOKEN" \
     "$CANARY_URL/api/push?status=degraded&msg=Disk%20nearly%20full"
   ```

4. Send nothing more. Within about 40 seconds a reload shows "Down".

### 4. Maintenance

This uses the site from walkthrough 2, in the "Up" state.

1. Open `/maintenance/new`. Set "Name" to `Update - Example`, choose "Once", and
   set "Starts" to a minute ago and "Ends" to 30 minutes from now, in your own
   time zone. Choose "Chosen monitors", tick `Website - Example` and press "Save".
   The list says it is running.
2. Run `touch "$CHECK_DIR/down"` and wait 30 seconds. The side page says
   "Maintenance", and `alerts.log` has no new line.
3. Run `rm "$CHECK_DIR/down"`, then press "End now" in the maintenance list.

### 5. The public status page

1. In a private window open `/status`. Expect "This Canary does not publish a
   status page." The page itself answers 200; `/api/status` answers 404.
2. Signed in, open `/settings`, choose "State and uptime" and press "Save". Expect
   "Saved."
3. Reload the private window. The monitors are listed. The site's address, the
   push message and the push token appear neither there nor in `/api/status`.
4. Edit `Website - Example`, switch off "Show on the public page" and press
   "Save". Reload the private window: that monitor is gone, there and in
   `/api/status`. Settings says how many monitors the page shows. Switch it on
   again.
5. In Settings, type `Example <b>status</b>` as the page title and press "Save".
   After a reload the private window shows that text, tags included, as the
   heading and in the browser tab. Empty the field and save.
6. Choose "Off" and press "Save". The private window is back to step 1 after a
   reload.

## What to put in the pull request

Save screenshots in `$CHECK_DIR/evidence`. In the pull request, say which
walkthroughs you did and at which widths, what you saw, and what you skipped.
Attach a screenshot of each screen you changed. Do not photograph or paste a
token, including the copied push command.

If a step fails because the app changed on purpose, update this guide in the same
pull request.

## Stop

Run this in the same shell. It stops only the two programs you started. Do not
stop them by name, because another Canary may be running on the machine.

```sh
kill "$CANARY_PID" "$TARGET_PID"
rm -f "$CHECK_DIR"/canary.db* "$CHECK_DIR/target.mjs" "$CHECK_DIR/down"
echo "$CHECK_DIR/evidence"
```

The last line prints the evidence folder. Delete it once the pull request has what
it needs.

## Not covered

- The Cloudflare target. `npm run dev` runs it locally; see
  [Contributing](../CONTRIBUTING.md#running-locally).
- The Docker image. CI builds it and runs `scripts/check-image.sh` on it.
- Telegram, Discord, Slack, ntfy, Gotify and email alerts. [Alerts](alerts.md) covers their
  setup; test them with your own account.
- [Port checks](port-checks.md) and the [Uptime Kuma import](import.md).
