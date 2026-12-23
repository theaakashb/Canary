# Importing from Uptime Kuma

Canary can read an Uptime Kuma database (`kuma.db`, v1 or v2) or a v1 JSON backup in the browser, show every monitor in a preview, and create the ones you choose through the normal API. The file is never uploaded to Canary and never stored; only the monitors you tick are sent.

Open **Import from Uptime Kuma** from Settings, or from the empty monitors page.

## Supported files

- `kuma.db` from Uptime Kuma 1.x or 2.x (SQLite). Uptime Kuma 2 can also run on MariaDB; that has no `kuma.db` to import, so use the JSON backup when your version still offers it.
- A v1 JSON backup (`monitorList` and `notificationList`). Uptime Kuma 2 removed this export.
- Limit: a database up to 192 MiB, or a JSON backup up to 32 MiB. A larger file is refused before it is read, with how to shrink a copy (below).

## Export `kuma.db` safely (WAL)

Uptime Kuma runs SQLite in WAL mode (`journal_mode = WAL`). Recent changes can sit in `kuma.db-wal` beside `kuma.db` until SQLite checkpoints them. A plain copy of `kuma.db` while Uptime Kuma is running can therefore miss recent changes, including monitors or notifications you just edited. This was checked with synthetic WAL databases: after a checkpoint, a monitor added while the instance was still running was absent from a plain copy of `kuma.db` and present in a copy made with SQLite's backup API (the same API as `sqlite3 .backup`).

A clean stop checkpoints the WAL into `kuma.db`, so a copy taken after stopping is complete. An unclean stop can leave `kuma.db-wal` behind; SQLite reads it when it opens the database, but the import page takes a single file (the browser's sql.js reads only the bytes you choose) and would miss those changes.

Make a consistent copy from the running instance instead of copying `kuma.db`:

```sh
sqlite3 -readonly /app/data/kuma.db ".backup '/tmp/kuma-copy.db'"
```

Then copy `/tmp/kuma-copy.db` out of the container and import that file. The command reads `kuma.db` and any `kuma.db-wal`, and writes only the copy; Uptime Kuma keeps running. Run it where the data folder is writable (for example inside the container): `-readonly` can still create a `kuma.db-shm` file next to the database, and on a read-only mount the command fails and leaves an empty copy. If Uptime Kuma is stopped, the same command on its `kuma.db` also picks up a leftover `kuma.db-wal`.

If the consistent copy is too large to import, shrink the copy, never the live `kuma.db`:

```sh
sqlite3 /tmp/kuma-copy.db "DELETE FROM heartbeat; VACUUM;"
```

Monitor history is not imported, so emptying `heartbeat` in the copy loses nothing for the import.

## Preview and choices

The preview applies this installation's limits up front, not as errors after the fact:

- shortest interval: 1 minute on Cloudflare, 10 seconds on Docker/Node;
- longest wait for an answer: 8 seconds on Cloudflare, 30 seconds on Docker/Node;
- Cloudflare: at most 40 pull checks a minute and 50 results a minute in total, and private or local addresses cannot be reached;
- unverified certificates: accepted per monitor on Docker/Node only.

Every monitor is listed with what will be created, any changes (interval, timeout, URL query, name), warnings (private addresses, `ignore_tls`, timeouts cut) and what cannot be carried over. Unsupported monitor types are listed with the reason and left out. A monitor whose name or address already exists in Canary is marked and unticked; tick it if you still want a second one.

### Secrets

- **Alert secrets** (Telegram bot tokens and webhook addresses) are left out unless you turn on **Include alert secrets**. Without them, alert channels are not imported; add them later in Canary.
- **Push tokens** are a separate choice, **Keep push tokens**. When kept, senders only need to change the host to Canary, because the push path matches. When left out, Canary issues new tokens and every sender must be updated.
- URL credentials are never imported; query parameter values are treated as secrets and left out unless alert secrets are included. Other secrets in the file (basic auth, custom headers, OAuth client secret, client certificate) are not imported either.

### Watchdog pairs

`Watchdog - X` and `Watchdog - X Health` (matching ignores case) are suggested as one monitor with a `health` sub-check. Nothing is merged unless you tick the suggestion. When joined, only the main monitor is created and the Health sender must push to the main token with `check=health` on every push: `check=health&status=up&ttl=<seconds>` when healthy, and `check=health&status=degraded&ttl=<seconds>` instead of `status=down`. A push without `check=health` reports the main monitor itself, so `status=degraded` alone is cleared by the main sender's next push. The TTL is the longer of twice the Health monitor's interval and its interval plus its retries.

The import result lists each merged pair and its sender change. Switch the main sender before the Health sender: otherwise a Health failure that arrives before the first main push shows as degraded and never sends an alert.

## Import and retry

Monitors are created one at a time through the normal API. Paused monitors are created and paused first. If a request fails, the import stops and says exactly which monitors were created, which failed, and which were not tried. **Retry remaining** retries only what is left: created monitors are skipped, and before retrying a failed create Canary checks the monitor list in case the server created it and only the answer was lost, so retrying never creates a duplicate. If the monitor list cannot be read, the retry refuses rather than risk one.

## Result and what is not imported

The result lists the created monitors, what each push sender must change (with its token), and what was not imported:

- monitor history;
- status-page groups (`monitor_group`);
- Telegram custom templates and other alert settings Canary cannot store;
- maintenance windows, retries, unsupported notifications and other settings listed in the preview;
- monitors you unticked, monitors already in Canary, and unsupported monitor types.

## Privacy and the browser

The file is parsed locally with `sql.js` in a browser WASM module served by Canary itself as `application/wasm`; it is loaded only on the import page. The admin page's Content-Security-Policy allows `'wasm-unsafe-eval'` for this; the public status page does not. Text from the file is shown as text, never as HTML. Outsiders refused by the network gate get none of the import page's files, including the WASM, also while the public status page is on.
