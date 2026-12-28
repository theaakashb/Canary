# Two Canaries

Run two Canaries, for example one at home on Docker and one on Cloudflare, so
that each tells you when the other stops. Then, if you like, make the second
one a quiet backup that alerts only while the first one cannot.

In this guide the home one is the **main** Canary, at
`http://canary.home.example:3000`, and the Cloudflare one is the **backup**, at
`https://canary.example.com`. Use your own addresses. Every request needs the
admin token of the Canary it goes to (`$MAIN_TOKEN` or `$BACKUP_TOKEN` below);
see [First steps with the API](first-steps.md).

There are three steps, and you can stop after any of them:
[watch each other](#step-1-watch-each-other),
[keep the backup quiet](#step-2-the-backup-stays-quiet-while-the-main-one-runs),
and [copy the settings](#step-3-copy-the-settings-from-the-main-canary).
After step 3 you can also
[let the backup see your home](#let-the-backup-see-your-home).

## Step 1: watch each other

1. **On the backup**, create a push monitor for the main one, with alerts:

   ```sh
   curl -X POST https://canary.example.com/api/v1/monitors \
     -H "Authorization: Bearer $BACKUP_TOKEN" -H "Content-Type: application/json" \
     -d '{"name":"Home Canary","type":"push","interval_seconds":60,"grace_seconds":240,
          "notify_type":"telegram","notify_telegram_bot_token":"<bot token>","notify_telegram_chat_id":"<chat id>"}'
   ```

   Keep the `id` and `push_token` from the answer. Send a test alert to it:
   `POST /api/v1/monitors/<id>/test-alert`.

   Use a second Telegram bot for the backup, in the same chat: it shows who is
   talking, and one broken bot token then cannot silence both.

2. **On the main one**, point its self-heartbeat at that monitor. With the
   [Docker](docker.md) setup, add this line to the `.env` file next to
   `compose.yaml`:

   ```sh
   HEARTBEAT_URL='https://canary.example.com/api/push/<push_token>?status=up&msg=OK'
   ```

   Then recreate the container with `docker compose up -d --force-recreate`:
   a plain restart keeps the old environment.

3. **On the main one**, create a pull monitor for the backup's health check,
   with the same alert settings, and send it a test alert:

   ```sh
   curl -X POST http://canary.home.example:3000/api/v1/monitors \
     -H "Authorization: Bearer $MAIN_TOKEN" -H "Content-Type: application/json" \
     -d '{"name":"Cloud Canary","type":"pull","interval_seconds":60,"url":"https://canary.example.com/api/health",
          "notify_type":"telegram","notify_telegram_bot_token":"<bot token>","notify_telegram_chat_id":"<chat id>"}'
   ```

   Your home address must be in the backup's `ALLOWED_CLIENTS`, or the check
   gets the 403 page and goes `down`. See [Access](access.md).

4. **Try it.** Check that `Home Canary` is `up` on the backup, stop the main
   container for 8 minutes, then start it again. Expect one "down" 4½ to 6
   minutes after the stop, and one "recovered" after the start.

What you get:

- `Home Canary` goes `down` when the main Canary has been silent for 5
  minutes, and `degraded` when the main one reports that it cannot deliver its
  alerts (for example, Telegram is blocked at home).
- `Cloud Canary` goes `down`, after two failed checks, when the backup's last
  scheduler tick is over 4 minutes old: its timer stopped, or its database
  refuses work, as when the daily D1 quota runs out.

What it misses:

- While one Canary is gone, nothing takes over its monitors. Steps 2 and 3
  add that.
- A message cannot say whether the machine, the internet or the power failed.

## Step 2: the backup stays quiet while the main one runs

On the backup, open **Settings** and choose `Home Canary` under **Backup
mode**. Or set `standby_for` to that monitor's id through the API:

```sh
curl -X PATCH https://canary.example.com/api/v1/settings \
  -H "Authorization: Bearer $BACKUP_TOKEN" -H "Content-Type: application/json" \
  -d '{"standby_for":"<id of Home Canary>"}'
```

The backup keeps checking every monitor, but holds the alerts of some of them
while the main Canary is alive. Which ones:

- **Copied monitors**, from step 3, are held.
- **Monitors made on the backup by hand** are held only until you switch the
  copy on in step 3. If you stop after this step, they stay held.
- **From step 3 on**, monitors made by hand always alert at once, because the
  main Canary may not know them. A copy never changes or deletes them. If you
  switch the copy off again after it has worked, nothing is held.
- `Home Canary`'s own alerts are never held.

Copied monitors send through the backup's own alert settings: the channel on
its `Home Canary` monitor. The main Canary's bot token and webhook address are
never copied.

- A change to that channel reaches copied monitors on the next tick, before
  that tick sends its alerts.
- A copy that should alert is refused until `standby_for` names a monitor with
  an alert channel, and Settings says why.
- If `Home Canary` is deleted later, copied monitors keep the channel they had
  and alert at once.

**Off** in Settings, or `{"standby_for":null}`, turns backup mode off. Copied monitors then keep the
alert channel they already have and alert at once. If you set `standby_for`
again, give that monitor alerts first.

## Step 3: copy the settings from the main Canary

The main Canary sends its monitors and maintenance windows to the backup over
HTTPS, within a minute of a change and once a day. The copy goes only from the
main to the backup.

| Setting | Main Canary | Backup Canary |
|---|---|---|
| `SYNC_URL` | The backup's address, for example `https://canary.example.com` (`https` only; `http` only for localhost tests) | Not set |
| `SYNC_TOKEN` | The same 32+ character token as on the backup | The same token |
| `HEARTBEAT_URL` | The backup's push URL from step 1 | Not needed |
| `standby_for` and its alert channel | Not used | `Home Canary`'s id, with alerts on that monitor (step 2) |

The main sends only when both `SYNC_URL` and `SYNC_TOKEN` are set, only to
`SYNC_URL`'s origin, and without following redirects. The backup accepts
copies only when `SYNC_TOKEN` is set and `SYNC_URL` is not: a Canary with
`SYNC_URL` set refuses a copy sent to it with 409.

1. **Update both Canaries first, the backup (Cloudflare) before the main
   one.** A backup that does not know a newer copy format, or a field, refuses
   it and keeps its last copy, and the main's Settings screen says why. After
   2 days without a successful copy, the main's heartbeat says `degraded`, so
   `Home Canary` turns degraded and alerts you.

2. **Delete duplicates on the backup.** If the backup already has the same
   monitors made by hand, delete them before setting `SYNC_TOKEN`. Do not
   delete monitors on the main Canary: it keeps watching them, so nothing is
   unwatched meanwhile.

   - **Push monitors:** delete **all** hand-made push monitors on the backup
     that the main will copy. One clashing push monitor refuses the whole
     copy, and the refusal names the monitor. Wait until every duplicate is
     gone, then let the copy create them and point each sender at both
     Canaries with the same token (point 7).
   - **Web checks:** delete the hand-made copies on the backup. The copied
     checks appear within a minute.
   - **Maintenance windows:** delete hand-made windows on the backup that
     duplicate one on the main Canary. Copied windows cover copied monitors
     only.

   Hand-made monitors with different names or tokens can stay.

3. **Set `SYNC_URL` on the main Canary and `SYNC_TOKEN` on both.** Use at
   least 32 characters with no spaces for the token, for example
   `openssl rand -hex 24`. Set `SYNC_URL` to the backup's address only, with
   no path or query. The token opens only the copy endpoint; it is not the
   admin token.

   On Cloudflare, set `SYNC_TOKEN` as a Worker secret on both Canaries and
   `SYNC_URL` as a Worker secret on the main Canary only. Do not declare
   either in `cloudflare.config.ts`.

   On Docker, the values must reach the container in two places. In the
   `.env` file next to `compose.yaml`, add the values for that Canary:

   ```sh
   SYNC_TOKEN=<the same token on both Canaries>
   # Main Canary only:
   SYNC_URL=https://canary.example.com
   ```

   In `compose.yaml`, under `environment:`, the lines for that Canary must be
   there too. A `compose.yaml` copied from an older `compose.example.yml` does
   not have them, and `.env` alone does not pass the values in, so add them:

   ```yaml
   environment:
     SYNC_TOKEN: ${SYNC_TOKEN}
     # Main Canary only:
     SYNC_URL: ${SYNC_URL}
   ```

   Then recreate the container with `docker compose up -d --force-recreate`;
   a plain restart keeps the old environment. With `docker run`, pass
   `-e SYNC_TOKEN=<token>` on both Canaries and
   `-e SYNC_URL=https://canary.example.com` on the main one (or
   `--env-file .env`).

   If the **Settings copy** section is missing in Settings, neither value
   reached the container. If only one is missing or wrong, the section says so,
   for example "SYNC_TOKEN is not set here" or "SYNC_TOKEN is too short (at
   least 32 characters)". If the main Canary's section says that it receives
   its settings, `SYNC_URL` did not reach it.

4. **Keep the backup reachable from home.** The copy stays behind the same
   access gate as the rest of the API, so the main's address must be in the
   backup's `ALLOWED_CLIENTS`, as it already must be for `Cloud Canary`. The
   heartbeat is a push and does not need it.

   The backup never checks itself: a web check with the same origin as
   `SYNC_URL` or `HEARTBEAT_URL` is not copied. If the backup has a second
   address (for example both a `workers.dev` name and a custom domain), keep
   `SYNC_URL`, `HEARTBEAT_URL` and the `Cloud Canary` check on the same
   address, and pause or delete a check to the other address; otherwise it is
   copied and the backup checks itself.

5. **Check that step 2 is done:** `standby_for` names `Home Canary`, which
   keeps its own alert channel from step 1. Until `standby_for` names an
   existing monitor with an alert channel, a copy that should alert is
   refused, and earlier copies keep the channel they have.

6. **Wait for the first copy, then look at Settings** on both Canaries. The
   **Settings copy** section shows the last copy time, or why it does not
   work: a missing or invalid `SYNC_URL`, a token problem, the backup
   unreachable, a refused format, over the backup's budget, a push token
   clash, a missing alert channel, or a copy waiting for confirmation.

   On the backup, copied monitors show a **Copied** chip in the list and are
   read-only, with "Copied from the main Canary. Change it there." in their
   side page. Copied maintenance windows are read-only there too. Change
   monitors, pauses and maintenance windows on the main Canary; deletes and
   renames arrive too.

7. **Point every push sender at both Canaries.** A copied push monitor keeps
   the same push token as on the main Canary, so a sender reaches the backup
   with the same token. Settings on the main lists push senders the backup has
   never heard from yet. Until a sender reports to both, the backup cannot
   alert for that monitor.

8. **Check what was skipped.** These are not copied, and Settings lists them on
   both sides:

   - home addresses, and names that resolve to a home address, unless the
     backup [has a route to them](#let-the-backup-see-your-home);
   - checks that accept unverified certificates, with the same exception;
   - checks to the backup itself, listed as "this is the backup itself" and
     not counted among the checks at home;
   - [port checks](port-checks.md) that Cloudflare does not allow, and all port
     checks while the backup runs a version without them. Only the main one
     lists these;
   - web checks with a [login or request
     headers](http-checks.md#pages-behind-a-login). These are secrets, so they
     are never sent, and without them the backup would report the page as down.
     This holds for devices with a home route too. Only the main one lists them.
     A copy the backup already has is removed when you add a login.

   A backup on Cloudflare also does not warn
   [before a certificate expires](http-checks.md#certificate-expiry-docker--node-only).

   When the main Canary goes silent, the backup's message says how many checks
   at home are not being watched.

   A name that cannot be looked up yet is not guessed. If the backup already
   has its copy, that monitor stays as it is, still watched and alerting; if
   it has none, it is listed as "couldn't look up its address yet". The next
   copy (a change, or the daily one) tries again, and one retry an hour runs
   while names are unknown. Settings names the copies kept this way and since
   when.

## Let the backup see your home

This part is optional. The backup on Cloudflare can check devices in your home
that you choose, through a Cloudflare Tunnel and
[Workers VPC](https://developers.cloudflare.com/workers-vpc/). It then still
sees them when the main Canary is dead.

Workers VPC is a beta. Today it is free on the Free and Paid plans; Cloudflare
can change that, and how it works. You need step 3 and a backup deployed with
[Workers Builds](deploy.md).

The tunnel is a small program, `cloudflared`, that runs at home and connects
out to Cloudflare. **Run it on a different device from the main Canary if you
can.** On the same device it works too, but it dies with that device, and the
backup then sees nothing at home.

1. **Update both Canaries**, the backup first.

2. **Create the tunnel.** In the Cloudflare dashboard open **Workers VPC** >
   **Tunnels**, select **Create**, name the tunnel and select **Save tunnel**.
   Run the install command it shows on the device you chose. `cloudflared`
   must be version 2025.7.0 or newer, and your router must let it send UDP to
   port 7844. Leave its protocol on `auto` or `quic`; `http2` does not work
   here.

3. **Create one VPC service for each device address.** Under **Workers VPC** >
   **VPC Services**, select **Create**. Choose the tunnel, enter the device's
   address, for example `10.0.0.5`, and set the port the device answers on.
   Keep the Service ID it shows at the end.

   - Canary's monitor and the service must agree. For a monitor of
     `http://10.0.0.5:8080/`, the service needs HTTP port 8080. Workers VPC
     uses the service's port and ignores the one in the monitor's address, so
     a wrong port here checks the wrong program.
   - For an `https` device with a certificate it signed itself, set the
     service's certificate verification to **Disabled**. The monitor's own
     setting for unverified certificates does not matter on this route.
   - A device that sends `http` visitors on to `https` needs a route for its
     `https` address too, or the check fails at the redirect. If both use the
     same port, Cloudflare does not accept `http` and `https` together (error
     5101). Give the service HTTPS only, and use the `https` address in the
     monitor.

4. **Create one more service for the tunnel check**, on the same tunnel: host
   `127.0.0.1`, with an HTTP port where nothing listens on the tunnel's
   device, for example `9`. When a device does not answer, the backup tries
   this port. A refused connection proves that the tunnel works, so the
   device is the problem. If a program does listen there, the backup can
   never tell, and a device that is switched off shows no data instead of
   `down`.

5. **Let the build use the services.** Add the account permission
   **Connectivity Directory Bind** to the
   [build token](deploy.md#build-token-permissions). Without it the deploy
   stops with error 10196.

6. **Set `HOME_ROUTES`.** In the backup's Worker, open **Settings** >
   **Builds** and add a build variable `HOME_ROUTES`, as a secret so that the
   dashboard hides it. Do not also add a Worker secret with that name: the
   deploy then stops. It is a JSON list with one entry for each device and
   one for the tunnel check:

   ```json
   [
     {"origin": "http://10.0.0.5:8080", "service": "<Service ID>"},
     {"origin": "https://10.0.0.6", "service": "<Service ID>"},
     {"check": true, "service": "<Service ID of the tunnel check>"}
   ]
   ```

   `origin` is the start of the monitor's address: `http` or `https`, the
   host, and the port if the address has one. If one device has monitors on
   two ports, give it two services and two entries. Keep the list out of your
   repository.

7. **Deploy the backup again.** Retry its last build on `main`. A mistake in
   the list stops the build with a message that names the entry by its number.

8. **Wait for two copies.** The main Canary learns the routes from the
   backup's answer to a copy, and the next copy, a minute later, brings the
   monitors. A copy runs when something changes, or once a day. To start one
   now, rename a monitor on the main Canary.

9. **Try it.** On the backup, the home monitors show a **Copied** chip and are
   `up`. Switch one device off: it goes `down` there after two failed checks.
   Then stop `cloudflared`: after about two minutes the home monitors show no
   data and "Home can't be reached right now", with the time of the last
   result, and send no alert.

To remove a route, take its entry out of `HOME_ROUTES` and deploy again. The
backup stops checking that monitor and shows no data for it until the main
Canary's next copies remove it, also when the device's address is a name.
Without `HOME_ROUTES` nothing at home is checked.

What it cannot do:

- With the tunnel down, or home cut off, the backup knows nothing about your
  devices. They show no data, and that time does not count as up or down. The
  message about `Home Canary` still comes, as in step 2. It counts the devices
  that already show no data at that moment. A device that is checked less often
  may not have missed a check yet, and is then not counted.
- Near the limit of 40 checks a minute, a device can stay on no data for a
  while after home is back, until a minute has room for its check. If its
  monitor follows redirects, which counts as 4 checks, Canary tries it at least
  once every interval. A 5-minute monitor is then tried within 5 minutes, or a
  minute later if Cloudflare skips a run. This holds while home monitors that
  follow redirects take no more than half of the 40 checks, and at most 4 of
  them have a keyword or JSON check. For each try, up to 4 other checks may run
  later, usually by one minute. If home monitors take more than half of the 40,
  other checks can wait much longer while home is away: 39 minutes in one
  plausible setup, and almost two hours in the worst one tried. With 38 web
  monitors checked every minute and one 5-minute device that stays away, the
  same two web monitors skip one minute in five until it is back.
- A monitor uses a route only when its scheme, host and port are exactly those
  of an `origin`. The backup refuses every other home address, also when a
  device redirects to it.
- If the tunnel comes back in the seconds between a failed check and the
  tunnel check, that one failure counts. A monitor goes `down` only after two
  in a row.
- Worker Previews get no routes, and a Canary on Docker ignores
  `HOME_ROUTES`: it reaches your home by itself.
- Only the addresses in `HOME_ROUTES` leave your home with the copy. The other
  home monitors are skipped and listed, by name, as before.
- A build with `npm run deploy:production` keeps the addresses and Service IDs
  out of its log. A plain `cf deploy` prints them.

## What you get

With all three steps done:

| What happens | What you get |
|---|---|
| The main Canary or its machine dies, home is fine | `Home Canary`: "Silent. Other senders still report, so the main Canary or its machine is down. This backup is alerting." Then normal alerts from the backup |
| Home internet or power is out | One message at first: "Silent, and nothing else at home reports: probably internet or power." It says how many push monitors wait and how many checks at home are not watched. Public sites still alert; missed pushes wait until some sender reports again, or are sent if that message could not go out. When the connection is back there are usually a few more messages, not one: see below |
| A home server dies, the main Canary is fine | The main Canary alerts; the backup stays quiet |
| The main Canary's machine and a home server die, and the backup [sees your home](#let-the-backup-see-your-home) through another device | `Home Canary` goes `down`, and the backup alerts for the server too |
| A home server dies while home is cut off | The backup reports it when the main Canary is back, if it is still failing |
| The main Canary cannot deliver its alerts, or has not copied for 2 days | It reports itself `degraded`, and the backup alerts |
| The backup dies, or runs out of quota | The main Canary's `Cloud Canary` alerts, and the main one carries on |
| Both run but cannot see each other | Both alert. You may get a message twice, never none |

Every message from the backup starts with "Backup Canary:"; a webhook gets
`"backup": true` and `"note"`.

**A long internet cut brings more than one message from the backup.** The cut
fails the main Canary's own web checks too, including `Cloud Canary`, and the
main one gives its alerts up during the cut. When the connection returns, it
reports itself `degraded` for an hour (counted from the first heartbeat that
gets through), so the backup sends what was waiting. During that hour both
Canaries alert.

- With four senders and one web check, a cut of 10 to 180 minutes brings about
  7 to 9 messages from the backup: `Home Canary` down, then `degraded`, then
  up; each sender down and later recovered. Nothing repeats.
- A sender that is slow but fine can be reported down when the internet is
  already back, and recovered a few minutes later.

## How the backup decides

**The main one is alive** while `Home Canary` is `up` and within its deadline.
In every other case the backup sends: `Home Canary` silent past its deadline,
`degraded`, never heard, paused, or deleted all mean send now. The one
exception is the dark rule below.

Two times decide how long the backup holds:

- **D** is how long the main one can be gone without the backup knowing: the
  larger of 5 minutes and `Home Canary`'s own interval + grace, plus 30
  seconds. (A repeated push is not stored, so the last stored push can be 30 s
  older than the last real one.) With the values above (60 s + 240 s), D is 5
  minutes 30 seconds; with a grace of 7 minutes, D is 8 minutes 30 seconds.
- **H** is D for a push monitor, and its interval + D for a web check, because
  the main one may check up to one interval later. A monitor that goes down
  after more than 2 failed checks adds its interval once more for each of them:
  2 intervals + D at 3, 9 intervals + D at 10.

The backup holds a copied monitor's alert until the main one has been alive
without a break for H. Then:

- If the change came after the main one last became `up`, the main one was
  there the whole time, so the alert is deleted.
- If the change came while the main one was not alive, it may never have been
  able to tell it. The alert is sent if the monitor is still failing, and
  deleted if it has recovered and the backup never told you about it.
- **If the backup already told you a monitor recovered** and it fails again soon
  after the main one returns, the backup holds that failure for H and sends it
  if the monitor is still failing then, because the main one may have missed
  the recovery. You may hear of it twice. If the monitor has recovered by then,
  the backup deletes the alert. This applies to failures that start less than
  4 × H after the return and before the main one has seen the monitor up for H,
  so the last can arrive 5 × H after the return.

**Recoveries follow failures.** If the backup told you something failed, it
also tells you when it recovers, even if the main one is back by then.

**The dark rule.** When `Home Canary` is silent, nothing else reports, and
another sender that was due stopped too, the alerts of missed pushes wait
until a sender reports again.

- They wait only if you were told that they wait: `Home Canary`'s own `down`
  message is still on its way, or it was delivered with the "missed pushes
  wait" text and the number of push monitors waiting.
- They are sent if that message said "This backup is alerting", was given up,
  or could not be sent (no channel on `Home Canary`), or if home went dark
  after it went out.
- A sender that has been silent since long before the main one went quiet is
  no evidence of a home outage.

**One broken alert channel at home keeps the backup alerting.** The main
Canary reports itself `degraded` while a send is failing, for an hour after it
gives one up, and after 2 days without a successful settings copy. The backup
treats it as not alive and sends its own alerts meanwhile. That hour is
counted from the first heartbeat that gets through after the give-up, so it
still reaches the backup after a long internet cut.

**Reminders.** A copied monitor keeps the reminder interval it has on the main
Canary. The backup sends none while the main one is alive, even about an outage
the backup reported. When the main one stops being alive, the backup waits one
full interval before its first reminder. When the main one comes back after a
gap longer than the interval, it counts from its return. After a shorter gap an
overdue reminder goes out at once, which is safe because the backup has not
sent one yet. While the main one is `degraded` both may remind you, as with
alerts.

**The longest wait** for a web check that goes down after 2 failed checks is
its interval + D. A daily check can wait
24 h 5 min 30 s with the values above, or 24 h 11 min 30 s with a grace of 10
minutes (intervals can be up to a year). It counts from the change or from the
main one's return, whichever is later, and starts again after any `degraded`
spell. While the main one is `degraded`, the backup sends at once.

**Maintenance windows** are copied from the main Canary with the monitors, so
the backup pauses the same copies at the same times. A window made on the
backup by hand is never changed or deleted by a copy.

A window switched off on the main is copied as off. A backup on an older
version does not know the switch, so while any window is off it refuses the
whole copy, and the main shows why. Update the backup first.

The same goes for a monitor that is not set to 2 failed checks until down: a
backup that does not know the number refuses the whole copy until you update
it, and keeps the copy it has. Monitors left at 2 are copied as before.

## What the backup shows in public

The backup has its own public page, with its own setting for on or off and its
own title. The copy carries which monitors are hidden, so a monitor you hide on
the main Canary is hidden on the backup after the next copy. That usually takes
a minute.

A backup on an older version cannot hide a monitor. The main Canary then stops
copying the hidden ones, and lists them in Settings. The backup deletes the
copies it had, together with their history, and does not watch those monitors.
After you update the backup, they come back hidden within a day. Settings may
say for a minute that a copy failed, because the updated backup asks for the
hidden monitors first. Update the backup before you hide a monitor, and nothing
is deleted.

If you hide every monitor and the backup is on an older version, the copy is
empty. The backup asks you to confirm an empty copy and shows its old copies
until you do. Confirm it, update the backup, or turn off its public page.

## What it does not cover

- Checks of hosts inside your home, unless you
  [give the backup a route](#let-the-backup-see-your-home): without one, the
  backup on Cloudflare cannot reach private addresses, names that resolve to
  one, or self-signed checks. The copy skips them and lists them, and the silent message says how many checks
  at home are not watched.
- Senders that report only to the main Canary: the backup never hears them.
  Every copied push monitor keeps the main's push token, so its sender must
  report to both Canaries with that token.
- Which senders are at home: the backup counts every push monitor as one. A
  sender elsewhere that keeps reporting makes it say the main Canary died,
  even when your home internet is out.
- Both Canaries, or Telegram itself, down at once: you hear nothing; only a
  third service could cover that. Two alert services that are both down at
  the same time for longer than a few retries lose the alerts raised then.
- After a home outage, the main Canary may still send late alerts for checks
  that failed meanwhile.
- A monitor that keeps flapping as the main Canary returns, after the backup
  told its recovery: both Canaries can alert for failures that start less
  than 4 × H after the return, and the backup's last such message can come up
  to 5 × H after it (see [How the backup decides](#how-the-backup-decides)).
  After that, only the main one alerts.
- A web check that dies for good inside a maintenance window on both
  Canaries, after a long internet cut ended inside that window: the main
  Canary still has it `down` from the cut, so it sees no change and says
  nothing, and the backup's alert is deleted. Very rare.

## Changing or ending the setup

**Switching the copy off on the backup** (removing `SYNC_TOKEN`), or making
that Canary the main (setting `SYNC_URL`):

- its copied monitors and windows can be edited and deleted there like any
  other, and always alert at once;
- a copied monitor set not to alert follows that setting only while the copy
  is on there; with the copy off, or on a main, its own channel is used.

To switch the copy off on the main, remove both `SYNC_URL` and `SYNC_TOKEN`
there. A Canary without `SYNC_URL` never sends and never reports `degraded`
because of the copy.

The main's settings win. A copied monitor or window edited or deleted on the
backup while only the backup was switched off can take up to a day to come
back; any change on the main brings it back at once.

**If the main Canary is replaced or emptied**, for example after a dead SD
card, the backup sees a different main id or an empty copy and refuses it. Its
Settings screen shows **Copy waiting for confirmation** with a button.

- Press it only when you mean to replace or remove the copied monitors.
  Monitors made by hand on the backup are never removed.
- The confirmation applies to that copy only; a later empty copy asks again.
- While a copy waits for confirmation, backup mode holds nothing: copied
  monitors alert at once, so a monitor that exists on both Canaries can alert
  twice until you press the button. That is the safe side.
- After you press the button, backup mode still holds nothing until the first
  copy from that main succeeds, so a monitor on both Canaries can still alert
  twice. From that first copy on, copied monitors are held as usual.
- If the new main's copy is off or misconfigured, the backup gets no sign that
  the main changed and keeps holding; only a copy that reaches the backup
  tells it.

## Limits and cost of the copy

- The copy is adjusted to the backup's limits: checks at least every 60
  seconds, timeouts at most 8 seconds, push limits at most 120 an hour.
- Keyword checks are copied too and count against the backup's keyword limit.
- The whole copy must fit the backup's check budget together with its
  hand-made monitors, or it is refused whole and the last copy stays.
- It runs in the normal scheduler tick: after a change, once a day, and once an
  hour while a name cannot be looked up.
- On Cloudflare an unchanged daily copy writes 3 rows and each changed row
  about 2 more. A refused copy writes its error again each minute until you fix
  it.

## Everything on one device

Running the main Canary and its senders on one device, with the backup
elsewhere, works: the backup holds their alerts while that device is alive,
and alerts when it is not. When the device dies, the backup says that the
home Canary is gone, but it cannot say what else is down: nothing at home
reports, so missed pushes wait and the message reads "probably internet or
power". A home server that dies with the device is not named.

Two Canaries on the same device do not protect you against losing that
device: both stop together, and nobody is left to tell you.
