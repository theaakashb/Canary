# Alerts

Canary sends a message when a monitor changes state. Each monitor has one alert
channel: a Telegram chat or a webhook. You choose it on the monitor's edit
page, under **Alerts**, so two monitors can use different channels.

- [Set up Telegram](#set-up-telegram)
- [Set up a webhook](#set-up-a-webhook)
- [Send a test alert](#send-a-test-alert)
- [What sends an alert](#what-sends-an-alert)
- [If nothing arrives](#if-nothing-arrives)

## Set up Telegram

You need a bot (the account that sends the messages), its token, and the ID of
the chat it should write to.

### 1. Make a bot

1. In Telegram, open [@BotFather](https://t.me/BotFather), Telegram's own bot
   for making bots.
2. Send `/newbot`.
3. Give the bot a name, then a username. The username is 5 to 32 letters,
   digits or underscores and ends in `bot`.
4. BotFather replies with the token: digits, a colon and a long string.

Anyone who has the token can control the bot. Paste it into Canary and nowhere
else: not into a chat, a web address or another website. If it leaks, send
`/revoke` to BotFather to cancel it, then save the new token in Canary.

### 2. Let the bot write to you

A bot cannot start a conversation.

- **Your own chat:** open your bot (BotFather's reply links to it) and press
  **Start**.
- **A group:** add the bot to the group.
- **A channel:** add the bot as an administrator that may post messages.

### 3. Find the chat ID

Canary does not look it up for you. In a browser, sign in to
[Telegram Web](https://web.telegram.org/a/) and open one of these. The chat ID
is the number after `#` in the address bar, with its minus sign if it has one.
If there is an underscore, stop before it: in `#-1001234567890_5` the chat ID
is `-1001234567890`.

| Alerts should go to | Open | The ID looks like |
|---|---|---|
| You | **Saved Messages** (this gives your own ID, which is also the ID of your chat with the bot) | `123456789` |
| A group or channel | That group or channel. If the group has topics, open one of them. | `-1001234567890`, or `-4012345678` for a small group. Copy it as it is. |

For a public group or channel you can use its `@name` as the chat ID.

A small group gets a new ID when Telegram upgrades it, for example when you
turn on topics. Look the ID up again and save it in Canary.

**Topics.** To post in one topic of a group, copy the link of a message in that
topic. In a link such as `https://t.me/c/1234567890/5/42`, the topic ID is the
middle number, `5`. For the **General** topic, leave **Topic ID** empty.

### 4. Save it in Canary

1. Add a monitor, or open one and press **Edit**.
2. Under **Alerts**, set **Tell me through** to **Telegram**.
3. Paste the token into **Bot token** and type the **Chat ID**. **Topic ID** is
   optional. **Send silently** delivers the message without a sound.
4. Press **Save**, then [send a test alert](#send-a-test-alert).

Canary never shows a saved token again. On a later edit, leave **Bot token**
empty to keep it.

## Set up a webhook

1. Add a monitor, or open one and press **Edit**.
2. Under **Alerts**, set **Tell me through** to **Webhook**.
3. Type the **Webhook address** and press **Save**.

The address starts with `http://` or `https://` and has no user name or
password in it. On Cloudflare it must be public. Canary on Docker can also
reach addresses on your own network. The address often holds a secret, so
Canary never shows a saved one again.

Canary sends a `POST` with `Content-Type: application/json`:

```json
{
  "event": "state_change",
  "monitor": { "id": "…", "name": "Website" },
  "state": "up",
  "skipped": 0,
  "alerts": [
    {
      "id": 12,
      "from": "down",
      "to": "up",
      "at": "2026-12-25T18:04:00.000Z",
      "text": "recovered (was down), 4 min after it went down",
      "since_change_seconds": 240
    }
  ]
}
```

- `alerts` is oldest first and `state` is the newest one's `to`. `from` is
  `null` when the monitor had no state before.
- `since_change_seconds` is set on a recovery and `null` otherwise.
- `skipped` counts earlier changes that were dropped without being delivered.
- A [backup Canary](two-canaries.md) adds `backup` and `note`.
- A test has `"event": "test"`, `"state": null`, an empty `alerts` list and the
  time in `at`.

Answer with any `2xx` status. Canary does not follow redirects.

A webhook gets this JSON only. Canary cannot change the body or add headers, so
a service that expects its own format needs something in between.

## Set alerts on several monitors

In the list, press **Select**, tick the monitors and press **Set alerts**. What
you enter replaces their alert settings. Choosing **Nothing** turns alerts off
and removes the saved token or address.

## Send a test alert

A test uses the saved settings, so save first. Press **Send test alert** on the
monitor's edit page or in its side panel, or **Send test** on the **Alerts**
page. A monitor marked **failed** there shows **Fix** instead, which opens its
edit page. You can test each monitor once every 30 seconds.

In Telegram the message reads:

```
Website
Test alert from Canary, 2026-12-25 18:00 UTC. Alerts for this monitor arrive here.
```

If the test fails, the page says why. You can also
[send a test through the API](api.md#test-alerts).

## What sends an alert

| What happens | Alert |
|---|---|
| A web check fails once | No. It takes 2 failures in a row to go down. |
| A web check fails twice in a row | Yes, down |
| No push arrives within the interval plus the extra wait, counted from the last push | Yes, down |
| A push monitor has never had a push | No. Its first push starts the clock. |
| A push reports `down` or `degraded` | Yes |
| A monitor becomes degraded, for example by answering slower than **Slow after** | Yes |
| A down or degraded monitor comes back up | Yes, with how long since it stopped being up |
| A new monitor's first result is up or degraded | No |
| A new monitor's first result is down | Yes |
| A monitor shows no data, for example after Canary was stopped | No. The next state is compared with the last known one. |
| You pause or resume a monitor | No |
| A monitor is paused or in [maintenance](#pause-and-maintenance) | No |

A Telegram message has the monitor's name and one line for each change, with
the time in UTC:

```
Website
down (was up), 2026-12-25 18:00 UTC
recovered (was down), 4 min after it went down, 2026-12-25 18:04 UTC
```

### Pause and maintenance

A paused monitor is not checked, and a maintenance window pauses the monitors
it covers. Alerts for changes that happened before the pause are still sent.
When a window ends, a push monitor keeps what it last reported during the
window: if that differs from its state before, you get an alert. A web monitor
is checked again and alerts on a change.

### A quiet backup

In [Two Canaries](two-canaries.md), the backup holds some alerts while the main
Canary is alive, and drops those the main one had the chance to report. Silence
from the backup is then expected. Its messages begin with `Backup Canary:`.

### Delays and retries

- An alert can arrive a minute or more after the change.
- If a send fails, Canary tries again after 1, 2, 4 and 8 minutes, or later if
  the service asks it to wait. It gives up after 5 attempts.
- It gives up at once when retrying cannot help, such as a wrong token, a
  redirect or most `4xx` answers.
- One message can carry up to 10 waiting changes. Older ones are dropped, and
  the next message says how many.
- In rare cases, such as a lost answer, the same alert arrives twice.

To hear about it when Canary itself stops or cannot deliver alerts, set
[`HEARTBEAT_URL`](configuration.md).

## If nothing arrives

1. Open the **Alerts** page. **None** means the monitor has no channel.
   **failed** shows when Canary gave up, why, and how many alerts were not
   sent. The note stays after you fix the cause, until a later failure replaces
   it, so check its time.
2. [Send a test alert](#send-a-test-alert) and read the answer.

| The test says | Check |
|---|---|
| `Telegram answered HTTP 401` or `404` | The token. Copy it again from BotFather. |
| `Telegram answered HTTP 400` | Read the words after the number. `chat not found`: press **Start** in the bot's chat, or add the bot to the group or channel, then check the chat ID and its minus sign. `administrator rights`: let the bot post in the channel. `upgraded to a supergroup`: look up the group's new ID. `thread not found`: check the topic ID. |
| `Telegram answered HTTP 403` | You blocked the bot, or it was removed from the group or channel. Unblock it or add it back. |
| `webhook answered HTTP …` | The receiver's logs. `3xx` means it redirects: save the final address. |
| `webhook URL refused` | On Cloudflare the address must be public. |
| `no answer within …` or `network error` | The service is up and reachable from the machine that runs Canary. Canary waits 5 seconds on Cloudflare and 10 on Docker. |

If the test arrives but an alert did not, look at the monitor's history: did
its state change while it was neither paused nor in maintenance? See
[What sends an alert](#what-sends-an-alert).
