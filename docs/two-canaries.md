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
| Home internet or power is out | One message: "Silent, and nothing else at home reports: probably internet or power." Public sites still alert; missed pushes wait until some sender reports again. One message when home is back |
| A home server dies, the main Canary is fine | The main Canary alerts; the backup stays quiet |
| The main Canary cannot deliver its alerts | It reports itself `degraded`, and the backup alerts |
| The backup dies, or runs out of quota | The main Canary's `Cloud Canary` alerts, and the main one carries on |
| Both run but cannot see each other | Both alert. You may get a message twice, never none |

How it decides:

- **The main one is alive** while `Home Canary` is `up` and within its
  deadline. Then the backup holds other monitors' alerts. A held alert is
  deleted once the main one has been heard 5 minutes after the change, because
  it had that long to send it itself. A failure just before the main one dies
  is therefore still sent.
- **In every other case the backup sends**: `Home Canary` silent past its
  deadline, `degraded`, never heard, paused, or deleted.
- **Recoveries follow failures.** If the backup told you something failed, it
  also tells you when it recovers, even if the main one is back by then.
- **`Home Canary`'s own alerts are never held.**
- Every message from the backup starts with "Backup Canary:"; a webhook gets
  `"backup": true`.

What it does not cover:

- Checks of hosts inside your home: the backup on Cloudflare cannot reach
  private addresses.
- Senders that report only to the main Canary: the backup never hears them.
- Monitors that exist only on the backup: while the main one is alive, their
  alerts are held and deleted as well, so keep only monitors there that the
  main one also watches.
- Copying settings: make and change the backup's monitors yourself, on both
  Canaries.
- Which senders are at home: the backup counts every push monitor as one. A
  sender elsewhere that keeps reporting makes it say the main Canary died,
  even when your home internet is out.
- Both Canaries, or Telegram itself, down at once: you hear nothing. Only a
  third service could cover that.
- After a home outage, the main Canary may still send late alerts for checks
  that failed meanwhile.
