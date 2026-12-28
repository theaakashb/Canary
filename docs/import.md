# Importing from Uptime Kuma

Canary reads an Uptime Kuma database (`kuma.db`, v1 or v2) or a v1 JSON backup in your browser. It shows every monitor before anything is created, and only the monitors you tick are sent to Canary. The file stays in the browser and is not stored.

Open **Import from Uptime Kuma** from Settings, or from the empty monitors page.

## Supported files

- `kuma.db` from Uptime Kuma 1.x or 2.x (SQLite). Uptime Kuma 2 can also use MariaDB; that has no `kuma.db`, so use the JSON backup if your version still offers it.
- A v1 JSON backup (`monitorList` and `notificationList`). Uptime Kuma 2 removed this export.
- A database up to 192 MiB, or a JSON backup up to 32 MiB. A larger file is refused before it is read. To shrink a database copy, see below.

## What is taken over

| In Uptime Kuma | In Canary |
|---|---|
| HTTP(s) monitor | Web monitor |
| HTTP(s) keyword, inverted too | Web monitor with a [keyword](http-checks.md#keyword-checks); inverted becomes **Down when the text appears** |
| HTTP(s) JSON query that checks for an equal value | Web monitor with a [JSON check](http-checks.md#json-checks), if the path is plain |
| TCP port | [Port monitor](port-checks.md) |
| Push | Push monitor |
| Retries | Failed checks in a row until down; the extra wait of a push monitor |
| Resend notification if down | Reminder every 1, 3, 6, 12 or 24 hours |
| Basic login and request headers | [Login and request headers](http-checks.md#pages-behind-a-login), if you include them |
| Telegram, webhook, Discord, Slack, ntfy, Gotify and email (SMTP) notifications | The monitor's alert channel, one per monitor |

Every other monitor type and alert service is left out and listed with the reason.

### Keyword and JSON monitors

- A plain web monitor's leftover keyword column is ignored, as Uptime Kuma ignores it.
- An inverted keyword monitor is also down when the page is longer than Canary reads, because Canary cannot tell that the text is not further down.
- A keyword over Canary's 200-character limit, with control characters, or used with HEAD is left out with the reason.
- Canary reads the first 64 KB of the response on Cloudflare and the first 1 MB on Docker/Node, so a keyword further down the page shows as down.
- Uptime Kuma reads a JSON answer first and searches it without the spaces between its parts and with codes such as `\u00e9` turned into letters. Canary searches the answer as it was sent. A keyword with quotes, colons, slashes, accents or similar can therefore match in one and not in the other, and its row says so. An inverted one also sits under Needs a look, because it could stay up while the text is there. Compare it with the real answer.
- A JSON query comes over when it checks for an equal value (version 1 always does; `==` in version 2). The operators `!=`, `>`, `>=`, `<`, `<=` and `contains` are left out.
- Its path may hold only names and list numbers: `$.data.items[0].state` becomes `data.items.0.state`. Functions, filters and wildcards are left out.
- Uptime Kuma looks inside lists by itself, so `items.state` can work there. In Canary that is down until you add the item's number. The other way round, a number on something that is not a list works in Uptime Kuma and is down in Canary. The row says to check this.
- An expected value of `null`, a number beyond 9007199254740991 or one written like `1.0` is left out, because Canary compares those differently.
- On Cloudflare, keyword checks (JSON checks included) share Canary's limit of 4 a minute, counted in the preview like the web-check limit.

### Port monitors

- The host and port come over. Uptime Kuma waits 5 seconds for a port, and so does the imported monitor.
- On Cloudflare, private and local hosts, port 25 and Cloudflare's own addresses are left out, because a Worker cannot connect to them.
- If Uptime Kuma also checked the port's certificate, only the port is checked in Canary and the row says so. A monitor that expects a certain TLS error is left out.

## Copying `kuma.db` safely

Make a consistent copy from the running instance:

```sh
sqlite3 -readonly /app/data/kuma.db ".backup '/tmp/kuma-copy.db'"
```

Copy `/tmp/kuma-copy.db` out of the container and import that file.

- The command reads `kuma.db` and any `kuma.db-wal`, and writes only the copy, so Uptime Kuma keeps running.
- Run it where the data folder is writable, for example inside the container. `-readonly` can still create a `kuma.db-shm` file next to the database, and on a read-only mount the command fails and leaves an empty copy.
- If Uptime Kuma is stopped, the same command on its `kuma.db` picks up a leftover `kuma.db-wal` too.

Why not copy `kuma.db` itself: Uptime Kuma runs SQLite in WAL mode (`journal_mode = WAL`), so recent changes can sit in `kuma.db-wal` beside `kuma.db` until SQLite checkpoints them. A plain copy taken while Uptime Kuma runs can miss them, including monitors or notifications you just edited. In a test with synthetic databases, a monitor added while Uptime Kuma was still running was absent from a plain copy of `kuma.db` after a checkpoint, and present in a copy made with SQLite's backup API (the same API as `sqlite3 .backup`). A clean stop checkpoints the WAL into `kuma.db`, so a copy taken after stopping is complete. An unclean stop can leave `kuma.db-wal` behind: SQLite reads it when it opens the database, but the import page takes one file (sql.js reads only the bytes you choose) and would miss those changes.

If the consistent copy is too large to import, shrink the copy. Never change the live `kuma.db`:

```sh
sqlite3 /tmp/kuma-copy.db "DELETE FROM heartbeat; VACUUM;"
```

History is not imported, so emptying `heartbeat` in the copy loses nothing for the import.

## Checking the list

The list has three groups: **Needs a look**, **Ready**, and **Can't be imported**.

- A monitor already in Canary is marked and unticked, so reading the same file twice does not create it twice.
- Unsupported monitors are listed with the reason and left out.
- Open **Details** on a row for every difference, including changed intervals or timeouts, redirects, the alert destination, and what was left out.
- A web monitor's retries are taken over: 2 retries in Uptime Kuma become 3 failed checks in a row. Canary counts at most 10, and the row says when a number was cut. Canary has no separate retry interval. It checks again at the monitor's normal interval, so an alert can come later than in Uptime Kuma.
- **Resend notification if down** counts checks in Uptime Kuma and hours in Canary. Canary multiplies the checks by the monitor's Uptime Kuma interval and takes the nearest of 1, 3, 6, 12 and 24 hours, the longer one if two are as near. The row shows both. It needs an imported alert channel.
- Each row shows the address or push rhythm, and at most one short note about a change. Notes that apply to several monitors (such as a push monitor showing no data until its first push) are shown once below the list.

### Alert channels and push tokens

The page offers two choices, and only when the file has something for them.

**Include alert channels** copies Telegram, webhook, Discord, Slack, ntfy, Gotify and email alerts from the file. The preview shows each destination that will be imported: the Telegram chat ID (and topic, if set), the recipient and server of an email, or the server's name and whether a token is set. It never shows a token, a password, a webhook address or an ntfy topic.

- Canary has one alert channel per monitor. When Uptime Kuma has several on one monitor, the first supported one is imported and the row sits under Needs a look with a short note such as "1 of 2 alert channels imported"; Details name the channel that was left out.
- Only channels linked to a monitor count. A notification that is only marked **Default enabled** in Uptime Kuma is for monitors added later, so it adds nothing.
- **Discord:** a channel that posts to a thread or starts forum posts is left out. The bot name, the text before each message, the message format and silent messages are not imported.
- **Slack:** the webhook address comes over if it is one that Slack's [incoming webhooks](alerts.md#set-up-slack) use. The channel name, the bot name, the icon, rich messages, the message template and the @channel mention are not imported, and Details name the ones the channel used. Canary's message does not name the monitor's group. Slack posts to the channel the webhook was made for, so send a test alert if Uptime Kuma named another one.
- **ntfy:** an access token comes over; a channel with a user name and password is left out. Canary sends with ntfy's normal priority, where Uptime Kuma sends a high one, so a phone may stay quieter. The icon, phone calls and templates are not imported.
- **Gotify:** Canary sends priority 8 for down and 5 for the rest. Another priority in Uptime Kuma is not imported.
- **Email:** Canary sends to one address, so only the first recipient comes over, and Details say how many were left out. The sender's name, your own subject, templates, extra headers, DKIM settings and the setting to accept any certificate are not imported. A channel on port 25, one that sends without encryption, and one that is encrypted from the start on a port other than 465 are left out with the reason.
- On Cloudflare, an ntfy, Gotify or mail server on a private address is left out. Canary always checks an alert server's certificate, so a self-signed server refuses alerts; the file cannot show this, so send a test alert after the import.
- An ntfy or Gotify token or a mail password is saved for its own server only, as when you type it in the form.
- An unsupported service, an inactive channel, an incomplete channel, a Telegram template, a changed webhook format, a repeat setting without a channel or a domain-expiry alert also puts the row under Needs a look with its own short sentence, and stays in Details and in What's different.
- Certificate expiry alerts are on by default in Uptime Kuma and the setting is not imported. On Docker, Canary itself warns 14 days before the certificate of an `https` monitor expires, unless the monitor accepts unverified certificates. For the other monitors, and for all of them on Cloudflare, there is no warning. That is said once in a visible line above the list with the number of monitors, and those rows stay Ready.

**Keep push tokens** keeps each push monitor's Uptime Kuma token, so senders only change the host to Canary. Without it, Canary issues new tokens and every sender must be updated.

**Logins and headers** belong to the first choice, which is then called **Include alert channels, logins and headers**. The preview shows only that a login is set and how many headers are.

- A basic login comes over with its user name and password. Either one may be empty, but not both. Uptime Kuma sends it only while **HTTP Basic Auth** is chosen, so a user name left over from another method is not a login. In a backup from before Uptime Kuma had login methods, a user name counts as basic.
- NTLM, OAuth2, bearer tokens and client certificates (mTLS) are not imported. The monitor comes over without a login, sits under Needs a look and usually shows as down until you change it.
- Headers come over all together or not at all, by the same [rules as in the form](http-checks.md#pages-behind-a-login). If Canary refuses one, such as `User-Agent`, or a value is not text, the row names its place in the list and why. A monitor whose headers are not valid JSON is left out.
- With both a login and an `Authorization` header, Uptime Kuma sends the header, so the login is left out. The headers come over by the rules above.
- With a login inside the address, Uptime Kuma sends that one in place of an `Authorization` header, so that header is left out. The other headers come over by the rules above.
- Canary sends them only to the address's own server. After a redirect to another it sends none, while Uptime Kuma can send custom headers on.
- For an `http://` address, the row says that they are not encrypted.
- A [backup Canary](two-canaries.md) does not get these monitors, and each row says so.

URL credentials are never imported. Query values count as secrets: they are left out unless the first choice is on, and they are never shown in the preview. OAuth secrets and client certificates are not imported either.

### Watchdog pairs

`Watchdog - X` and `Watchdog - X Health` (matching ignores case) can become one monitor with a `health` sub-check. The main row asks **Combine with “X Health”?**, and nothing is merged unless you tick it. When joined, only the main monitor is created. The result lists each joined pair and its sender change; see [What senders must change](#what-senders-must-change).

If both halves had an alert channel, the combined monitor keeps the main monitor's channel. The Health channel is not used, and the preview says so on its row, with a button not to combine them. If only the Health half had a channel, the combined monitor uses it.

## What senders must change

After an import, the result gives each push sender a complete shell command to copy, with the address already quoted, and the bare address as a second copy button. You do not need to build the address yourself.

If your script also reports failures, keep its status and msg and change only the address. The copied command without a status counts as up; a script that sends `status=down` or its own `msg` must keep sending them to the new address.

- **An ordinary push monitor** gets one row: use the copied command instead of the old Uptime Kuma address. The command is `curl -sS -X POST 'https://<your-canary>/api/push/<token>'`.
- **A combined pair** gets two rows. First, the main sender uses `curl -sS -X POST 'https://<your-canary>/api/push/<main-token>'`. Second, the Health sender always sends to that same address with `check=health`:
  - when healthy: `curl -sS -X POST 'https://<your-canary>/api/push/<main-token>?check=health&status=up&ttl=<seconds>'`
  - when not healthy: `curl -sS -X POST 'https://<your-canary>/api/push/<main-token>?check=health&status=degraded&ttl=<seconds>'`

For a combined pair:

- **Change the main sender first.** If the Health sender reports before the main monitor has heard from its sender, the monitor shows no data, and a Health failure appears only on the sub-check and sends no alert.
- **Keep the quotes around the Health addresses.** Pasted into a shell without quotes, everything from the first `&` is cut off, so `status=up` is sent with no `ttl` and a failing sender would look healthy for good.
- **The Health sender must include `check=health` on every push.** A push without it reports the main monitor itself, so `status=degraded` alone is cleared by the main sender's next push, and an `up` push alone can hide a dead main sender. A push without `status` counts as up.
- **The `ttl` is required,** because a sub-check without one never expires. The result fills in the suggested number: the longer of twice the Health monitor's interval and its interval plus its retries.

### Cloudflare limits

On Cloudflare, the shortest interval is 1 minute, the longest wait is 8 seconds, private addresses cannot be reached, and certificates are always verified. A web monitor that follows redirects counts as 4 checks a minute; one that does not counts as 1. Cloudflare allows 40 web checks a minute and 50 results a minute in total, including monitors already in Canary.

If your choices would go over, the page says so before importing. You can untick monitors, or stop following redirects for the web monitors in this import. With redirects off, an address that redirects will show as down. Redirects are changed only when you choose it.

## Importing, refusals and retries

Monitors are created one at a time through the normal API. Paused monitors are created and paused first.

**Duplicates.** Canary reads the monitor list again right before the import starts, before every retry and continue, and before each create, and skips a monitor that already exists.

- A row that turns out to exist is unticked and shown as Already in Canary. It is created only if you ticked that row after seeing the mark.
- If the main half of a combined pair is already in Canary, its Health half is unticked too and says so.
- Don't import the same file from two places at once: Canary uses no locks, so two overlapping imports can still create duplicates.
- If you rename a push monitor in Canary after importing it with its token kept, reading the file again with Keep push tokens off shows it as new. Turn Keep push tokens on, or untick the row, to avoid a second copy.

The preview and budget line stay frozen from the first press of Import until you choose another file or press Change my choice. A retry, signing in again, a stop or a lost connection does not change them. While the run goes on, each row shows only its own progress.

**Refusals.** If Canary refuses a monitor (for example because a push token is already in use, a Telegram token is invalid, a webhook is on a private address, or the budget is full), the refusal is recorded and the other monitors still run. At the end, a refused monitor stays in the list with three choices: **Change** and try again (for example, use a new push token, turn off redirects, type another alert address or token, or drop the alert channel), **Retry** it unchanged, or **Skip** it. Already created monitors are never created again.

**Stops.** A lost connection, an ended session or a server error stops the run. If the answer for a monitor was lost, or the server answered with an error, the page says **Unknown** until it has read the monitor list again. Retrying reads the list first: a monitor that exists is marked created, and one that does not is tried again.

## Result and what is not imported

The result starts with what to do next: any refused monitors, then the sender changes for each created push monitor (with its token and copy button), then the monitors that were created. **Not imported** lists the rest, with the monitor name on each line:

- monitor history;
- status-page groups (`monitor_group`); Canary's monitor groups are set on each monitor's edit page;
- message templates, ntfy priorities and other alert settings Canary cannot store;
- maintenance windows, unsupported notifications and other settings listed on the monitor's row;
- monitors you unticked, monitors already in Canary, and unsupported monitor types.

## Privacy and the browser

The file is parsed locally with `sql.js`, a browser WASM module served by Canary itself as `application/wasm`. It is loaded only on the import page. The admin page's Content-Security-Policy allows `'wasm-unsafe-eval'` for it; the public status page does not. Text from the file is shown as text, never as HTML. Outsiders refused by the network gate get none of the import page's files, including the WASM, also while the public status page is on.
