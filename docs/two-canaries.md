# Two Canaries

Run two Canaries, for example one at home on Docker and one on Cloudflare, so
that one tells you when the other stops. Then, if you like, make the second one
a quiet backup that alerts only while the first one cannot.

In this guide the home one is the **main** Canary, at
`http://canary.home.example:3000`, and the Cloudflare one is the **backup**, at
`https://canary.example.com`. Use your own addresses. Every request needs your
admin token for that Canary; see [First steps with the API](first-steps.md).

## Step 1: watch each other

No new code, only settings.

1. **On the backup**, create a push monitor for the main one, with alerts:

   ```sh
   curl -X POST https://canary.example.com/api/v1/monitors \
     -H "Authorization: Bearer $BACKUP_TOKEN" -H "Content-Type: application/json" \
     -d '{"name":"Home Canary","type":"push","interval_seconds":60,"grace_seconds":240,
          "notify_type":"telegram","notify_telegram_bot_token":"<bot token>","notify_telegram_chat_id":"<chat id>"}'
   ```

   Keep the `id` and `push_token` from the answer. Send a test alert to it:
   `POST /api/v1/monitors/<id>/test-alert`.

2. **On the main one**, point its self-heartbeat at that monitor. With the
   [Docker](docker.md) setup, add this line to the `.env` file next to
   `compose.yml`:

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

- `Home Canary` goes `down` when the main Canary has been silent for 5 minutes,
  and `degraded` when it reports that it cannot deliver its alerts (for
  example, Telegram is blocked at home).
- `Cloud Canary` goes `down`, after two failed checks, when the backup's last
  scheduler tick is over 4 minutes old: its timer stopped, or its database
  refuses work, as when the daily D1 quota runs out.

What it misses:

- While one Canary is gone, nothing takes over its monitors. Step 2 adds that.
- A message cannot say whether the machine, the internet or the power failed.

A second Telegram bot for the backup, in the same chat, shows who is talking,
and one broken bot token then cannot silence both.

## Step 2: the backup stays quiet while the main one runs

Backup mode is best left off until the backup's monitors are copied from the
main one automatically (not built yet). From the moment you switch it on,
nobody tells you about a monitor that exists only on the backup while the
main Canary is alive: its alerts are held and then deleted as if the main one
had reported them. Until the copy exists, make every monitor on the backup by
hand on both Canaries.

On the backup, set `standby_for` to the id of its `Home Canary` monitor:

```sh
curl -X PATCH https://canary.example.com/api/v1/settings \
  -H "Authorization: Bearer $BACKUP_TOKEN" -H "Content-Type: application/json" \
  -d '{"standby_for":"<id of Home Canary>"}'
```

`{"standby_for":null}` turns it off. Without it, a Canary behaves as before.

Then give the backup the monitors you want covered, made by hand for now:
public sites, and push monitors whose senders report to **both** Canaries
with the same token. The backup checks them all the time, but holds their
alerts.

| What happens | What you get |
|---|---|
| The main Canary or its machine dies, home is fine | `Home Canary`: "Silent. Other senders still report, so the main Canary or its machine is down." Then normal alerts from the backup |
| Home internet or power is out | One message: "Silent, and nothing else at home reports: probably internet or power." It says how many push monitors wait. Public sites still alert; missed pushes wait until some sender reports again, or are sent if that message could not go out. One message when home is back |
| A home server dies, the main Canary is fine | The main Canary alerts; the backup stays quiet |
| A home server dies while home is cut off | The backup reports it when the main Canary is back, if it is still failing |
| The main Canary cannot deliver its alerts | It reports itself `degraded`, and the backup alerts |
| The backup dies, or runs out of quota | The main Canary's `Cloud Canary` alerts, and the main one carries on |
| Both run but cannot see each other | Both alert. You may get a message twice, never none |

How it decides:

- **The main one is alive** while `Home Canary` is `up` and within its
  deadline. The backup holds other monitors' alerts until the main one has
  been alive without a break for 5 minutes (for a push monitor), or its
  interval plus 5 minutes (for a web check, since the main one may check up to
  one interval later). Then:
  - if the change came after the main one last became `up`, the main one was
    there the whole time, so the alert is deleted;
  - if the change came while the main one was not alive, it may never have
    been able to tell it: the alert is sent if the monitor is still failing,
    and deleted if it has recovered and the backup never told you about it.
- **In every other case the backup sends**, with one exception: `Home Canary`
  silent past its deadline, `degraded`, never heard, paused, or deleted all
  mean send now.
- **The dark exception.** When `Home Canary` is silent, nothing else reports,
  and another sender that was due stopped too, the alerts of missed pushes
  wait until a sender reports again. They wait only if the owner was told
  that they wait: `Home Canary`'s own `down` message is still on its way, or
  it was delivered with the "missed pushes wait" text and the number of push
  monitors waiting. If that message said "This backup is alerting", was given
  up, or could not be sent (no channel on `Home Canary`), or home went dark
  after it went out, they are sent. A sender that has been silent since long
  before the main one went quiet is no evidence of a home outage.
- **Recoveries follow failures.** If the backup told you something failed, it
  also tells you when it recovers, even if the main one is back by then.
- **`Home Canary`'s own alerts are never held.**
- Every message from the backup starts with "Backup Canary:"; a webhook gets
  `"backup": true` and `"note"`.
- **One broken alert channel at home keeps the backup alerting.** The main
  Canary reports itself `degraded` while a send is failing and for an hour
  after it gives one up, so the backup treats it as not alive and sends its
  own copy meanwhile. That hour is counted from the first heartbeat that gets
  through after the give-up, so it still reaches the backup after a long
  internet cut.
- **The longest hold** is the monitor's interval plus 5 minutes after the
  later of the change and the moment the main one last became `up`: 24 h 5 min
  for a daily web check (the API allows intervals up to a year). Any
  `degraded` spell, however short, breaks the main one's `up` time: the backup
  sends rather than holds while it lasts, and afterwards the main one has to
  be `up` without a break for that long again.

## Everything on one device

Running the main Canary and its senders on one device, with the backup
elsewhere, works: the backup holds their alerts while that device is alive,
and alerts when it is not. When the device dies, the backup says that the
home Canary is gone, but it cannot say what else is down: nothing at home
reports, so missed pushes wait and the message reads "probably internet or
power". A home server that dies with the device is not named.

Two Canaries on the same device do not protect you against losing that
device: both stop together, and nobody is left to tell you.

What it does not cover:

- Checks of hosts inside your home: the backup on Cloudflare cannot reach
  private addresses.
- Senders that report only to the main Canary: the backup never hears them.
- Monitors that exist only on the backup: while the main one is alive, their
  alerts are held and deleted as well.
- Copying settings: make and change the backup's monitors yourself, on both
  Canaries, until the copy exists.
- Which senders are at home: the backup counts every push monitor as one. A
  sender elsewhere that keeps reporting makes it say the main Canary died,
  even when your home internet is out.
- Both Canaries, or Telegram itself, down at once: you hear nothing. Only a
  third service could cover that. Two alert services that are both down at
  the same time for longer than a few retries lose the alerts raised then.
- After a home outage, the main Canary may still send late alerts for checks
  that failed meanwhile.
