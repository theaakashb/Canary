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
   container for 8 minutes, then start it again. Expect one "down" 5 to 6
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

On the backup, set `standby_for` to the id of its `Home Canary` monitor:

```sh
curl -X PATCH https://canary.example.com/api/v1/settings \
  -H "Authorization: Bearer $BACKUP_TOKEN" -H "Content-Type: application/json" \
  -d '{"standby_for":"<id of Home Canary>"}'
```

The backup keeps checking every monitor, but holds the alerts of some of them
while the main Canary is alive. Which ones:

- **Copied monitors**, from step 3, are held.
- **A monitor made on the backup by hand** is known to nobody else, so it
  always alerts at once, and a copy never changes or deletes it.
- **Until the backup has received its first copy**, backup mode still holds
  monitors made by hand, as it did before the copy existed. After that, it
  holds only copied monitors, and only while the copy is on.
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

`{"standby_for":null}` turns backup mode off. Copied monitors then keep the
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

   If a value does not reach the container, Settings says so, for example
   "SYNC_TOKEN is not set here" or "SYNC_TOKEN is too short (at least 32
   characters)".

4. **Keep the backup reachable from home.** The copy stays behind the same
   access gate as the rest of the API, so the main's address must be in the
   backup's `ALLOWED_CLIENTS` (the same setting that lets `Cloud Canary` and
   the heartbeat in).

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

   - home addresses, and names that resolve to a home address;
   - checks that accept unverified certificates;
   - checks to the backup itself, listed as "This is the backup itself" and
     not counted among the checks at home.

   When the main Canary goes silent, the backup's message says how many checks
   at home are not being watched.

   A name that cannot be looked up yet is not guessed. If the backup already
   has its copy, that monitor stays as it is, still watched and alerting; if
   it has none, it is listed as "Couldn't look up its address yet". The next
   copy (a change, or the daily one) tries again, and one retry an hour runs
   while names are unknown. Settings names the copies kept this way and since
   when.

## What you get

With all three steps done:

| What happens | What you get |
|---|---|
| The main Canary or its machine dies, home is fine | `Home Canary`: "Silent. Other senders still report, so the main Canary or its machine is down. This backup is alerting." Then normal alerts from the backup |
| Home internet or power is out | One message at first: "Silent, and nothing else at home reports: probably internet or power." It says how many push monitors wait and how many checks at home are not watched. Public sites still alert; missed pushes wait until some sender reports again, or are sent if that message could not go out. When the connection is back there are usually a few more messages, not one: see below |
| A home server dies, the main Canary is fine | The main Canary alerts; the backup stays quiet |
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
  the main one may check up to one interval later.

The backup holds a copied monitor's alert until the main one has been alive
without a break for H. Then:

- If the change came after the main one last became `up`, the main one was
  there the whole time, so the alert is deleted.
- If the change came while the main one was not alive, it may never have been
  able to tell it. The alert is sent if the monitor is still failing, and
  deleted if it has recovered and the backup never told you about it.
- **After a recovery the backup told you about**, a failure is sent, not
  deleted, if the monitor fails again less than 4 × H after the main one
  returned, before the main one has been alive with it up for H, and it is
  still failing. The main one may have missed that recovery and then says
  nothing. You may get that message twice, never none. The backup holds such a
  failure for H like any other, and sends it with any newer changes waiting
  for that monitor, then its recovery. So these repeats can arrive up to
  5 × H after the main one returned.
- A failure that starts once the main one has seen the monitor up for H, or
  at the latest 4 × H after the main one returned, follows the usual rule
  again.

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

**The longest hold** depends on `Home Canary`'s grace. For a web check it is
the check's interval + D after the later of the change and the moment the main
one last became `up`: 24 h 5 min 30 s for a daily check with the values above,
or 24 h 10 min 30 s with a grace of 10 minutes (the API allows intervals up to
a year). Any `degraded` spell, however short, breaks the main one's `up` time:
the backup sends rather than holds while it lasts, and afterwards the main one
has to be `up` without a break for H again.

**Maintenance windows** are copied from the main Canary with the monitors, so
the backup pauses the same copies at the same times. A window made on the
backup by hand is never changed or deleted by a copy.

## What it does not cover

- Checks of hosts inside your home: the backup on Cloudflare cannot reach
  private addresses, names that resolve to one, or self-signed checks. The
  copy skips them and lists them, and the silent message says how many checks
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
- It runs inside the existing scheduler tick, with no new timer: only when the
  settings changed, once a day, or once an hour while a lookup is unknown.
- An unchanged daily copy writes 3 rows on a Cloudflare backup (taking the
  copy lock, storing the status and releasing the lock); changed rows add
  about 2 rows each. A refused copy writes its error state again each minute
  until it is solved. The write budget in [the spec](SPEC.md) includes these
  rows.

## Everything on one device

Running the main Canary and its senders on one device, with the backup
elsewhere, works: the backup holds their alerts while that device is alive,
and alerts when it is not. When the device dies, the backup says that the
home Canary is gone, but it cannot say what else is down: nothing at home
reports, so missed pushes wait and the message reads "probably internet or
power". A home server that dies with the device is not named.

Two Canaries on the same device do not protect you against losing that
device: both stop together, and nobody is left to tell you.
