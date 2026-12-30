# Alerts

Canary sends a message when a monitor changes state. Each monitor has one alert
channel: Telegram, a webhook, Discord, Slack, ntfy, Gotify or email. You choose
it on the monitor's edit page, under **Alerts**, so two monitors can use
different channels.

- [Set up Telegram](#set-up-telegram)
- [Set up a webhook](#set-up-a-webhook)
- [Set up Discord](#set-up-discord)
- [Set up Slack](#set-up-slack)
- [Set up ntfy](#set-up-ntfy)
- [Set up Gotify](#set-up-gotify)
- [Set up email](#set-up-email)
- [Get an email when a channel fails](#get-an-email-when-a-channel-fails)
- [Set alerts on several monitors](#set-alerts-on-several-monitors)
- [Get a reminder while a monitor is down](#get-a-reminder-while-a-monitor-is-down)
- [Send a test alert](#send-a-test-alert)
- [What sends an alert](#what-sends-an-alert)
- [If nothing arrives](#if-nothing-arrives)
- [Going back to an older version](#going-back-to-an-older-version)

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
`/revoke` to BotFather and choose the bot. Check that the token you get is
different from the old one, then save it in Canary.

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

### 5. Add a button that opens Canary

In **Settings**, under **Link in Telegram alerts**, enter the address you open
Canary at, or press **Use the address of this page**, then **Save**. Telegram
messages then have the button **Open in Canary**, which opens the monitor's page.

- `http` and home addresses such as `http://192.168.1.10:3000` are accepted. The
  button then works only while your phone is on that network.
- `localhost` is refused, because it opens only on the computer Canary runs on.
- Empty means no button. A backup Canary has its own address, so set it there too.

Send a test alert afterwards. If Telegram does not accept the address, the test
says so.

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
- A [reminder](#get-a-reminder-while-a-monitor-is-down) has `"event": "reminder"`
  (see below).
- A test has `"event": "test"`, `"state": null`, an empty `alerts` list and the
  time in `at`.

A reminder is sent only for a monitor that has reminders turned on. Its `event`
is different and its `alerts` list is empty, so a receiver that acts on
`state_change`, or on the entries of `alerts`, does not take it for a new outage:

```json
{
  "event": "reminder",
  "monitor": { "id": "…", "name": "Website" },
  "state": "down",
  "skipped": 0,
  "alerts": [],
  "reminder": {
    "down_since": "2026-12-25T18:00:00.000Z",
    "down_seconds": 10800,
    "every_hours": 3,
    "text": "still down, 3 h after it went down"
  },
  "at": "2026-12-25T21:00:00.000Z"
}
```

A receiver that looks only at `state` cannot tell them apart. Check `event`
before you turn reminders on. `down_since` and `down_seconds` are `null` after
90 days, when Canary has deleted the record of the change.

Answer with any `2xx` status. Canary does not follow redirects.

A webhook gets this JSON only. Canary cannot change the body or add headers, so
a service that expects its own format needs something in between.

## Set up Discord

1. In Discord, open the channel's settings, then **Integrations**, then
   **Webhooks**. Make a webhook and copy its URL.
2. Add a monitor, or open one and press **Edit**.
3. Under **Alerts**, set **Tell me through** to **Discord**.
4. Paste the URL into **Discord webhook address** and press **Save**.

Canary saves only a Discord webhook address: `https`, on Discord's own site,
with a path that starts `/api/webhooks/`. Anyone who has it can post in the
channel, and Canary never shows a saved one again.

The message is the same text Telegram gets. A monitor's name cannot mention
anyone, and formatting marks in it show as typed.

## Set up Slack

Canary uses an [incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/),
which posts to one channel.

1. Open [api.slack.com/apps](https://api.slack.com/apps) and create an app in
   your workspace, or open one you have. On GovSlack, use
   [api.slack-gov.com/apps](https://api.slack-gov.com/apps).
2. Open **Incoming Webhooks** and turn it on.
3. Press **Add New Webhook to Workspace**, choose the channel and allow it. For
   a private channel you must be a member first. Copy the webhook URL.
4. In Canary, add a monitor, or open one and press **Edit**.
5. Under **Alerts**, set **Tell me through** to **Slack**.
6. Paste the URL into **Slack webhook address** and press **Save**. Then
   [send a test alert](#send-a-test-alert).

Canary saves only an address that starts with `https://hooks.slack.com/services/`,
or `https://hooks.slack-gov.com/services/` for GovSlack. The address of a Slack
workflow (`/triggers/`) does not work. Anyone who has the address can post in the
channel, and Canary never shows a saved one again.

The message is the same text Telegram gets. A monitor's name cannot mention
anyone, and formatting marks and web addresses in it are sent as plain text. An
emoji code such as `:fire:` may still show as an emoji. The app's name and icon
are set in Slack.

## Set up ntfy

1. Choose a topic. On the public server `ntfy.sh`, anyone who knows the topic
   can read it, so pick a long name that is hard to guess.
2. Subscribe to it in the ntfy app.
3. Add a monitor, or open one and press **Edit**.
4. Under **Alerts**, set **Tell me through** to **ntfy**.
5. Type the **Topic address**, such as `https://ntfy.sh/your-topic`. If the
   topic needs a login, paste an **Access token**. Press **Save**.

A self-hosted server works the same way. On Docker it can be on your own
network. On Cloudflare it must have a public address. Use `https` with a token,
because `http` sends it unencrypted.

Canary never shows a saved address or token again. **Remove the saved token**
deletes the token. A token is only ever sent to the server it was saved for, so
it is also dropped when the address moves to another server. Changing `http` to
`https`, or the port, counts as another server: type the token again if the
topic needs one.

ntfy limits how often one IP address may publish. Cloudflare Workers share
addresses, so the public server may refuse you because of other people's
traffic.

## Set up Gotify

You need your own [Gotify](https://gotify.net/) server and an app token from it.

1. In Gotify, open **Apps** and add an application, for example `Canary`. Copy
   its token. Gotify 3 shows it only once. A token from the **Clients** page
   does not work.
2. In Canary, add a monitor, or open one and press **Edit**.
3. Under **Alerts**, set **Tell me through** to **Gotify**.
4. Type the **Server address**, such as `https://gotify.example.com`. If Gotify
   runs under a path, include it: `https://example.com/gotify`.
5. Paste the token into **App token** and press **Save**. Then
   [send a test alert](#send-a-test-alert).

On Docker the server can be on your own network. On Cloudflare it must have a
public address. Use `https`, because `http` sends the token unencrypted.

Canary never shows a saved address or token again. The token is only ever sent
to the server it was saved for. If you change the address to another server,
Canary drops the saved token and asks you for one before it saves. Changing
`http` to `https`, or the port, counts as another server.

The monitor's name is the title, and formatting marks in it show as typed. The
priority decides how the Android app tells you:

| Message | Priority | Android |
|---|---|---|
| The monitor went down | 8 | Sound and vibration |
| Recovery, degraded, reminder or test | 5 | Sound |

## Set up email

Canary sends email through a mail server you have an account on, such as your
email provider's. It has no mail service of its own.

1. Look up your provider's settings for sending mail (SMTP): the server's name,
   the port and the user name. Many providers with two-step sign-in want an app
   password here in place of your normal one.
2. In Canary, add a monitor, or open one and press **Edit**.
3. Under **Alerts**, set **Tell me through** to **Email**.
4. Type the **Mail server**, such as `mail.example.com`, and the **Mail port**.
5. Type the **Mail user name** and **Mail password**. Leave both empty if the
   server needs no sign-in.
6. Type the sender's address in **From** and yours in **To**, one address each.
   Most servers accept only your own address as the sender.
7. Press **Save**, then [send a test alert](#send-a-test-alert).

| Port | Encryption |
|---|---|
| 465 | From the start |
| 587, or any other | The connection starts plain and switches to encryption (STARTTLS) before Canary signs in or sends the message |
| 25 | Refused. Mail servers use it between themselves, and Cloudflare blocks it. |

Canary sends nothing to a server that does not encrypt, and it checks the
server's certificate. On Cloudflare the server must have a public address. On
Docker it can be on your own network, but a certificate it signed itself is
refused unless you add it to the ones Node trusts, with
[`NODE_EXTRA_CA_CERTS`](https://nodejs.org/api/cli.html#node_extra_ca_certsfile).

Canary shows the saved settings again, but never the password. The password is
only ever sent to the server and port it was saved for. If you change either,
type it again.

The monitor's name and its newest state are the subject. The message is plain
text, the same as Telegram gets.

## Get an email when a channel fails

If Telegram or another channel does not take an alert, Canary can email it to
you. You set one address for the whole Canary, and it covers every monitor that
has an alert channel. It is off until you save it.

1. Open **Settings** and find **Fallback email**.
2. Fill in the same fields as for [email alerts](#set-up-email).
3. Press **Save fallback email**, then **Send test**.

Canary sends the email about a minute after the first failed try, if the channel
still does not work, or at once when it stops trying. The email says what the alert says and
why the usual channel failed:

```
Watchdog - Example
down (was up), 2026-12-25 18:00 UTC
Reason: Disk full

Canary could not send this alert through Telegram: Telegram answered HTTP 500: Internal Server Error.
It keeps trying Telegram, so the alert may arrive there too.
```

- The usual channel is tried as often as before. When it works again, you get
  the alert there too.
- You get one email for an alert, however often the usual channel fails. If the
  monitor changes again meanwhile, that change can come by email up to about 17
  minutes later.
- When many monitors go down together and use the same broken channel, some of
  these emails come later. On Cloudflare the last one came after 2 minutes with
  10 monitors and after 12 minutes with 20.
- If the email fails too, Canary tries it again for a while and then stops.
- The monitor still shows **Alert failed** when its channel gave up. The text
  then says how many alerts were sent by fallback email.
- A failed [reminder](#get-a-reminder-while-a-monitor-is-down) is not emailed.
- A monitor that already alerts the same address through the same mail server
  gets no second email.
- A [backup Canary](two-canaries.md) needs its own fallback email, because this
  one is not copied to it.

**Switch off and delete** removes the saved settings and the password.

## Set alerts on several monitors

In the list, press **Select**, tick the monitors and press **Set alerts**. What
you enter replaces their alert settings. Choosing **Nothing** turns alerts off
and removes the saved tokens and addresses. If you change from Telegram to
another channel, the old bot token stays stored but unused. So does the old
address if you change from Webhook to Telegram. To remove them, save **Nothing**
first, then set the new channel.

For Discord, Slack, ntfy and Gotify the dialog asks for the address, and for
email it asks for all the settings, with the same rules as for one monitor. The
token or password you type is saved on each monitor. For ntfy you can leave the
token empty to have none.

The dialog also sets the [reminder](#get-a-reminder-while-a-monitor-is-down) for
all of them. It starts at **Leave as it is**, which keeps what each monitor has.
Choosing **Nothing** as the channel turns reminders off too.

## Get a reminder while a monitor is down

Under **Alerts** on the monitor's edit page, **Remind me while it is down** is
**Off** unless you change it. Choose 1, 3, 6, 12 or 24 hours and Canary repeats
the alert that often, through the same channel, until the monitor is up again:

```
Website
still down, 3 h after it went down, 2026-12-25 21:00 UTC
```

In Telegram a reminder looks like [the alert](#what-a-telegram-alert-looks-like)
and says **is still down**.

- The time counts from the last message about the monitor. If Canary runs late
  or was stopped, you get one reminder, never one for each interval it missed.
- A degraded monitor sends no reminders.
- While the monitor is paused or in maintenance there are no reminders. If it is
  still down afterwards and a reminder is overdue, one arrives after Canary has
  checked it again. For a push monitor that is its next push or missed push.
- Canary tries each reminder once. If Telegram does not accept the formatted
  message, the plain text is tried too. If a reminder fails, the monitor shows **Reminder
  failed** and the next reminder comes at its usual time. If the monitor already
  shows an alert that was not sent, that note stays instead.
- If the first alert could not be delivered, no reminder goes out while Canary
  is still trying. After it gives up, the next reminder says that an earlier
  change was not sent.
- If you turn this on for a monitor that has been down longer than the time you
  chose, the first reminder arrives within minutes.
- On Cloudflare Canary sends at most 2 email reminders a minute, so when 50 are
  due at once the last one can come 25 minutes late. While one mail server
  keeps failing, email reminders can be held back for as long as that lasts,
  also those to healthy servers.
- [Your own agent](agents.md) is not asked again by a reminder.

## Send a test alert

A test uses the saved settings, so save first. Press **Send test alert** on the
monitor's edit page or in its side panel, or **Send test** on the **Alerts**
page. A monitor marked **failed** there shows **Fix** instead, which opens its
edit page. You can test each monitor once every 30 seconds.

Discord, Slack, ntfy and email get two lines, and Gotify shows the first as the
title:

```
Website
Test alert from Canary, 2026-12-25 18:00 UTC. Alerts for this monitor arrive here.
```

Telegram says the same with a 🔔, the time in your time zone and the
[button](#5-add-a-button-that-opens-canary) if you set one. The subject of the email is `Website: test alert from Canary`.

Canary tries a test once. If it fails, the page says why. Only real alerts are
[tried again](#delays-and-retries). You can also
[send a test through the API](api.md#test-alerts).

## What sends an alert

| What happens | Alert |
|---|---|
| A web or port check fails once | No, unless you set the monitor to go down after 1 failed check. |
| As many checks fail in a row as the monitor needs, 2 unless you [change it](http-checks.md#failed-checks-until-down) | Yes, down |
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

A Discord, Slack, ntfy, Gotify or email message has the monitor's name and one line
for each change, with the time in UTC:

```
Website
down (was up), 2026-12-25 18:00 UTC
recovered (was down), 4 min after it went down, 2026-12-25 18:04 UTC
```

### What a Telegram alert looks like

```
🔴 Website is down
HTTP 503
Down since 6:05 PM
[ Open in Canary ]
```

- The mark shows the newest state: 🔴 down, 🟡 degraded, 🟢 back up.
- The second line is the reason. For a missed push it says **Missed its
  check-in**, and when Canary last heard from the monitor if that is known. The
  reason of a push is the text your script sent, up to 300 characters, so it
  passes through Telegram and can hold names of your machines. Addresses are
  removed from the reason of a web or port check.
- Times are in your own time zone, with the date once they are 12 hours old. A
  Telegram app that does not know this format shows UTC.
- When the monitor is back up, a new message answers the alert and says how long
  it took. Canary then changes the old alert to 🟢 and says that it is over, why
  it was down, and from when to when. It tries that change once. If it fails, or
  Canary has no request left for it, the old alert stays as it was.
- If Telegram does not accept this form, the next attempt is plain text without
  the button. Every later attempt of an alert is plain text too.

### Pause and maintenance

A paused monitor is not checked, and a maintenance window pauses the monitors
it covers. Alerts for changes that happened before the pause are still sent.
When a window ends, a push monitor keeps what it last reported during the
window: if that differs from its state before, you get an alert. A web monitor
is checked again and alerts on a change. A maintenance window you switch off on
the Maintenance page pauses nothing; switching it off while it runs ends its
pause the same way.

### A quiet backup

In [Two Canaries](two-canaries.md), the backup holds some alerts while the main
Canary is alive, and drops those the main one had the chance to report. Silence
from the backup is then expected. Its messages begin with `Backup Canary:`.

The same goes for reminders: the main Canary sends them while it is alive. When
the backup takes over, its first reminder comes one full interval later.

### Delays and retries

- An alert can arrive a minute or more after the change.
- If a send fails, Canary tries again after 1, 2, 4 and 8 minutes, or later if
  the service asks it to wait. It gives up after 5 attempts.
- It gives up at once when retrying cannot help, such as a wrong token, a
  redirect or most `4xx` answers to a web request. After a `400` from Telegram it
  first tries once more with plain text. A mail server's codes work
  the other way round: Canary tries again after a `4xx` and gives up at once
  after a `5xx`.
- One message can carry up to 10 waiting changes. Older ones are dropped, and
  the next message says how many.
- In rare cases, such as a lost answer, the same alert arrives twice. Both copies
  of an email usually have the same Message-ID, so some mail programs show only one.

To get these alerts by email when a channel fails, set a
[fallback email](#get-an-email-when-a-channel-fails). To hear about it when
Canary itself stops or cannot deliver alerts, set
[`HEARTBEAT_URL`](configuration.md).

## If nothing arrives

1. Open the **Alerts** page. **None** means the monitor has no channel.
   **failed** shows when Canary gave up, why, and how many alerts were not
   sent. If the text says **Reminder failed**, only a reminder was lost, not a
   change. The note stays after you fix the cause, until a later failed alert replaces it,
   so check its time.
2. [Send a test alert](#send-a-test-alert) and read the answer.

| The test says | Check |
|---|---|
| `Telegram answered HTTP 401` or `404` | The token. Copy it again from BotFather. |
| `Telegram answered HTTP 400` | Read the words after the number. `chat not found`: press **Start** in the bot's chat, or add the bot to the group or channel, then check the chat ID and its minus sign. `administrator rights`: let the bot post in the channel. `upgraded to a supergroup`: look up the group's new ID. `thread not found`: check the topic ID. `BUTTON_URL_INVALID` or other words about a button or URL: change or clear [the address in Settings](#5-add-a-button-that-opens-canary). |
| `Telegram answered HTTP 403` | The bot may not write there. For your own chat, press **Start**, and unblock the bot if you blocked it. For a group or channel, add the bot, or add it back if it was removed. |
| `Discord answered HTTP 401` or `404` | The webhook was deleted or the address is wrong. Make or copy it again. |
| `Slack answered HTTP 403` or `404`, often with `no_service` or `invalid_token` | The webhook was removed or the address is wrong. Make a new webhook and save its address. |
| `Slack answered HTTP 403: action_prohibited` | An admin of the workspace has restricted the webhook. Ask them. |
| `Slack answered HTTP 410: channel_is_archived` | The channel is archived. Restore it, or make a webhook for another channel. |
| `Slack answered HTTP 429` | Slack's limit, about one message a second. For a real alert Canary waits as long as Slack asks, at most an hour. A test is tried once: send it again later. |
| `ntfy answered HTTP 401` or `403` | The access token, and that it may publish to the topic. |
| `ntfy answered HTTP 429` | The server's publishing limit. Canary tries a real alert again later. A test is tried once: send it again yourself. |
| `Gotify answered HTTP 401` | The app token is wrong, or its application was deleted. Copy the token again, or make a new application. Gotify 2 also answers this to a client token: use one from **Apps**. |
| `Gotify answered HTTP 400` | In Gotify 3 the token may be a client token: use one from **Apps**. It also answers this to an `http` address when it is set to redirect to `https`: save the `https` address. |
| `Gotify answered HTTP 404` | The server address, and its path if Gotify runs under one. |
| `the mail server answered 535: it refused the user name or password` | Both, and whether your provider wants an app password. |
| `the mail server answered …: it refused the sender` | **From**. Most servers accept only the address you sign in with. |
| `the mail server answered …: it refused the recipient` | **To**. Some servers send to other domains only after a sign-in. |
| `the mail server does not offer STARTTLS on this port` | The port. Try 465 or 587. |
| `could not connect to the mail server` or `certificate was not accepted` | The server's name and port. The name must be the one in the certificate, and the certificate must be valid. |
| `webhook answered HTTP …` | The receiver's logs. `3xx` means it redirects: save the final address. |
| `webhook URL refused`, `ntfy URL refused` or `Gotify URL refused` | On Cloudflare the address must be public. |
| `no answer within …` or `network error` | The service is up and reachable from the machine that runs Canary. Canary waits 5 seconds on Cloudflare and 10 on Docker. |

An email that Canary sent but you cannot find may be in the spam folder.

If the test arrives but an alert did not, look at the monitor's history: did
its state change while it was neither paused nor in maintenance? See
[What sends an alert](#what-sends-an-alert).

## Going back to an older version

A version without migration `0024` sends no fallback email and keeps the
setting, so it works again after you upgrade. An email that Canary still owed
you is lost.

A version without migration `0023` sends Telegram alerts as plain text in UTC,
without the button, and does not change old alerts.

A version from before Discord and ntfy treats these monitors as plain webhooks
and sends them JSON.

- Discord refuses it, and the monitor shows the failed alert.
- An ntfy topic that is open shows the JSON as the message.
- An ntfy topic that needs a token refuses it, because the older version does
  not send the token. Canary gives up on that alert at once, and the monitor
  shows the failure.
- If you change such a monitor's address in the older version, Canary still
  treats it as Discord or ntfy after you upgrade again, and sends that format
  to the new address. Choose its alert channel again after upgrading.

A version from before Gotify sends a Gotify monitor's alerts as webhook JSON to
the server address, without the token.

- Gotify does not accept that. Canary gives up on the alert, and the monitor
  shows the failure.
- The older version's edit page has no Gotify choice, and saving any change to
  such a monitor there removes its app token. The one exception is switching it
  to ntfy with an address on the same server: the token then stays and goes to
  that server as an ntfy token.
- After you upgrade again, open these monitors and send a test alert. If the
  test says the app token is missing, type it again.

A version from before reminders sends none and keeps the setting, so they start
again after you upgrade.

Before going back, move monitors whose alerts you cannot miss to Telegram or a
webhook.

A version that has Gotify but not Slack sends a Slack monitor's alerts as webhook
JSON.

- Slack refuses it, because the JSON has no `text`. Canary gives up on the alert,
  and the monitor shows `undefined answered HTTP 400`.
- That version cannot open the monitor's edit page: it stays empty. To choose
  another channel there, press **Select** in the list, tick the monitor and press
  **Set alerts**.
- The saved address stays, so Slack alerts work again after you upgrade.

A version that has Slack but not email sends nothing for an email monitor. Canary
gives up on the alert, and the monitor shows `undefined URL refused`. As with
Slack, its edit page stays empty there, and **Set alerts** in the list can choose
another channel. The email settings stay for when you upgrade, unless you save a
change to the monitor in the older version: that removes the password.
