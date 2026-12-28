# Running Canary with Docker

This guide runs Canary in one container on a machine you control, with its data
in a local folder. You need Docker with Compose, and no Node on the host.

Canary does not manage HTTPS certificates. To reach it from outside your
network, put a reverse proxy in front; see [HTTPS](#https).

**What was tried, and what was not.** Before an image is published, GitHub's
machines start it once on 64-bit Intel/AMD and once on 64-bit ARM. They check
its health and its pages, back up and restore a database, and start it with
the Compose file of this guide. Nobody has run the whole page on a real Docker
host yet, the update steps included, and these checks do not cover a Raspberry
Pi.

## Try it with one command

```sh
docker run -d --name canary --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v canary-data:/data \
  -e ADMIN_TOKEN="$(openssl rand -hex 32)" \
  ghcr.io/theaakashb/canary:0.1.0
```

Open http://127.0.0.1:3000 on the same machine and sign in with the admin
token. The command made a random one; this prints it, so keep a copy in your
password manager:

```sh
docker exec canary printenv ADMIN_TOKEN
```

The data is in the Docker volume `canary-data` and stays there when you remove
the container. The rest of this guide uses Compose and a normal folder instead,
and its backup and update commands are written for that. If you want to keep
Canary, go on with section 1. Remove this container first, because both would
use port 3000. This also deletes everything you set up in it:

```sh
docker rm -f canary && docker volume rm canary-data
```

## 1. Get the Compose file

Make a folder for Canary and download the Compose file into it:

```sh
mkdir canary
cd canary
curl -fsSL -o compose.yaml https://raw.githubusercontent.com/theaakashb/Canary/v0.1.0/compose.example.yml
```

It names the image `ghcr.io/theaakashb/canary` and its version. Docker
downloads the image in the next section, and nothing is built on your machine.
The image exists for 64-bit Intel/AMD (`amd64`) and 64-bit ARM (`arm64`), such
as a Raspberry Pi 4 or 5 with a 64-bit system. 32-bit ARM is not supported.

How much memory Canary needs while it runs is not measured.

| Tag | What you get |
|---|---|
| `0.1.0` | This version |
| `0.1` | The newest 0.1 version |
| `latest` | The newest version |

This guide names the full version, so Canary changes only when you change the
number. All versions are on the
[Releases](https://github.com/theaakashb/Canary/releases) page.

You can also [build the image yourself](#build-the-image-yourself).

### Check where the image came from

The release workflow signs a record for each image: the repository, the commit
and the workflow that made it. To check it you need the
[GitHub CLI](https://cli.github.com/), signed in with `gh auth login`:

```sh
gh attestation verify oci://ghcr.io/theaakashb/canary:0.1.0 --repo theaakashb/Canary
```

It ends with an error if the image does not come from this repository.

## 2. Start Canary

In that folder, create the data folder and a `.env` file that only you can
read, with a new random admin token in it:

```sh
mkdir -p canary-data
touch .env
chmod 600 .env
grep -q '^ADMIN_TOKEN=.' .env || printf 'ADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)" >> .env
```

Running these lines again keeps the token you have. The token is never shown
on screen or saved in your shell history. It is the admin API password: never
put it in a URL, never commit `.env`, and keep a copy in your password
manager.

On Linux, give the data folder to the container's `node` user (uid 1000), and
close it to everyone else: the database holds your alert secrets.

```sh
sudo chown 1000:1000 canary-data
sudo chmod 700 canary-data
```

Start Canary and check that it is running:

```sh
docker compose up -d
docker compose ps
curl http://127.0.0.1:3000/api/health
```

The health answer is `{"status":"ok"}`. It turns to 503
`{"status":"unavailable"}`, and the container to `unhealthy`, when the
scheduler has not completed a tick for over 4 minutes, for example because the
database no longer accepts writes. A board without a clock battery can also
show as unhealthy for a while after a power cut; see
[Health check](configuration.md#health-check).

Open http://127.0.0.1:3000 in a browser and sign in with the admin token to
use the dashboard. To use the API instead, follow
[First steps with the API](first-steps.md).

## Who can reach Canary

Leave `ALLOWED_CLIENTS` out of `.env` unless you need it. Canary then lets in
loopback and private addresses only: your LAN, and the host itself, whose
requests reach the container from Docker's gateway (a private address such as
`172.18.0.1`).

**A list replaces those defaults; it does not add to them.** If you set it,
keep the private ranges in it, or the host and your LAN are refused, including
the health check above. For example, to also let in your home connection by
its dynamic-DNS name, add this line to `.env`:

```sh
ALLOWED_CLIENTS=10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, home.example.com
```

`172.16.0.0/12` holds Docker's gateway. Every visitor whose address Docker
hides behind the gateway gets in through it, so read the Docker warning in
[Access](access.md#read-this-first). The container's own health check keeps
working whatever the list says.

`.env` is read when the container is created. After changing it, run
`docker compose up -d` again.

### Reach it from other devices on your LAN

`compose.example.yml` publishes the port on `127.0.0.1` only. To open Canary
from another device on your LAN, change the port line in `compose.yaml` to your
host's LAN address, for example:

```yaml
ports:
  - "192.168.1.20:3000:3000"
```

Then run `docker compose up -d` again. Canary now answers on
`http://192.168.1.20:3000` and no longer on `http://127.0.0.1:3000`, so use the
new address in the commands of this guide and of
[First steps with the API](first-steps.md).

Without HTTPS, the admin token crosses your LAN unencrypted when you use the
API from another device. Use the API from the host itself, or set up
[HTTPS](#https). Do not forward this port on your router.

## Secrets

- **Admin token** (`ADMIN_TOKEN`): at least 32 characters with no whitespace.
  Send it in the `Authorization: Bearer` header only, never in a URL. See
  [API and public status](api.md).
- **Sync token and address** (`SYNC_TOKEN`, `SYNC_URL`): optional, for
  [Two Canaries](two-canaries.md). In Compose they must be named under
  `environment:` in `compose.yaml`; with `docker run`, pass
  `-e SYNC_TOKEN=...` and, on the main, `-e SYNC_URL=...`.
- **Push tokens:** each push monitor's token is a secret. Anyone with it can
  mark the monitor up, degraded or down, from anywhere: push URLs are outside
  the access list. Prefer sending it in a Bearer header; see
  [Push checks](push.md).
- **Alert secrets:** the Telegram bot token, the ntfy and Gotify tokens, the
  email password, and the webhook, Discord, Slack, ntfy and Gotify addresses
  are write-only. The API returns only whether each is set. It does return the
  Telegram chat ID, and the email server, user name, sender and recipient.
- **Logins and request headers** of web checks are write-only too. The API
  returns only whether a login is set and the names of the headers.
- **`.env`, `canary-data` and backups** hold these secrets. `.env` is readable
  only by you (mode 600), and `canary-data` and its backups only by the
  container's user (mode 700). `.dockerignore` keeps all three out of the
  image build.

## Data folder and backup

Canary keeps everything in `/data` inside the container, which is
`./canary-data` on the host: the database `canary.db` (with `canary.db-wal` and
`canary.db-shm` while it runs) and the `backups` folder. Do not copy the
database files by hand; use the backup tool in the image.

To back up, while Canary runs:

```sh
docker compose exec canary node dist-node/backup.js backup
```

SQLite writes one consistent copy to `canary-data/backups/`, the tool checks
it, and only then gives it its name, such as `canary-20260101-120000.db` (the
time is UTC). If anything fails, for example a full disk, it says so and keeps
no backup. Canary keeps running.

**Backups are on the same disk as Canary** until you copy them elsewhere, for
example to a USB disk mounted at `/media/usb`:

```sh
sudo cp -a canary-data/backups/. /media/usb/canary-backups/
```

### Restore

1. Stop Canary and list your backups:

   ```sh
   docker compose stop canary
   docker compose run --rm canary node dist-node/backup.js restore
   ```

2. Restore the one you want and start Canary again. Replace
   `canary-20260101-120000.db` with a name from the list:

   ```sh
   docker compose run --rm canary node dist-node/backup.js restore canary-20260101-120000.db \
     && docker compose up -d
   ```

3. Once your monitors are there again, you may delete the
   `before-restore-...` folder.

What the tool does:

- It first checks the backup and copies it next to the live database. Only
  then does it move the live database aside into
  `canary-data/before-restore-<time>/` and put the copy in place. Nothing is
  deleted.
- It refuses while Canary is running, and changes nothing if the backup is
  damaged, empty or not a Canary database.
- A damaged live database, for example one that stops Canary from starting
  after a power cut, is set aside like any other.
- If a restore is interrupted, run the same command again.

If the tool says `Could not check whether Canary is running`, it could not
read the live database, for example because of its permissions or because the
SD card or disk gives read errors. It changes nothing then. Make sure Canary is
stopped, move the live database out of the way by hand and run the restore
again:

```sh
docker compose stop canary \
  && sudo mkdir canary-data/moved-by-hand \
  && sudo mv canary-data/canary.db canary-data/canary.db-wal canary-data/canary.db-shm canary-data/moved-by-hand/
docker compose run --rm canary node dist-node/backup.js restore canary-20260101-120000.db \
  && docker compose up -d
```

- `mv` may name a `-wal` or `-shm` file that is not there, and say so; that is
  fine.
- If `mkdir` says `File exists`, a folder of that name is left from an earlier
  time: use another name, such as `moved-by-hand-2`, in all three places.
- If the restore fails, for example because of a wrong name, check that
  `canary.db` is in `canary-data/moved-by-hand/`. If it is, your database is
  safe there and you only need to run the last command again.

Read errors usually mean the card or disk is failing: copy
`canary-data/backups/` elsewhere at once, and move Canary to a new one soon.

## Update

1. Read the notes of the new version on the
   [Releases](https://github.com/theaakashb/Canary/releases) page, and write
   down the version you have now. It is in the `image:` line of `compose.yaml`.
2. Back up. Go on only if this worked:

   ```sh
   docker compose exec canary node dist-node/backup.js backup
   ```

3. In `compose.yaml`, change the version in the `image:` line to the new one.
4. Download it and start it:

   ```sh
   docker compose pull && docker compose up -d
   ```

   If the version does not exist, the download fails and the old container
   keeps running.

Database migrations run by themselves when the new container starts, and an
older version may not work with a migrated database.

### Go back to the version before

This needs the backup from step 2 of the update. What Canary recorded after
that backup is not in it.

1. Stop Canary and restore the backup. Replace `canary-20260101-120000.db` with
   the name of yours:

   ```sh
   docker compose stop canary \
     && docker compose run --rm canary node dist-node/backup.js restore canary-20260101-120000.db
   ```

2. In `compose.yaml`, change the version in the `image:` line back to the old
   one.
3. Start it:

   ```sh
   docker compose up -d
   ```

## HTTPS

Canary does not manage its own certificate. On Docker, put a reverse proxy on
the host in front of the container: it terminates HTTPS and forwards requests to
`http://127.0.0.1:3000`. The proxy must overwrite or append `X-Forwarded-For`,
never pass the visitor's own value on unchanged; in nginx that is
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`.

**Until `TRUSTED_PROXIES` is set, a proxy that sends no `X-Forwarded-For`
lets everyone in**: Canary cannot tell its requests from the host's own, which
the default list allows. So trust the proxy's address first, and start the
proxy only after that:

1. Keep the port line at `127.0.0.1:3000:3000`.
2. Find the address Canary sees for requests from the host, usually Docker's
   gateway rather than `127.0.0.1`:

   ```sh
   curl -s -H 'X-Forwarded-For: 192.0.2.1' http://127.0.0.1:3000/api/health
   ```

   The answer is a 403 page: "This request was forwarded by
   `172.18.0.1`, which is not a trusted proxy".
3. Put exactly that address in `.env`, for example
   `TRUSTED_PROXIES=172.18.0.1`, and run `docker compose up -d`.
4. Check that requests from the host without `X-Forwarded-For` are now
   refused; this prints `403`:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/api/health
   ```

   A proxy that sends no header is now refused instead of let in, unless a
   visitor sends a forged one, so fix such a proxy before leaving it online.
   The container's own health check keeps working.
5. Start the proxy, pointing at `http://127.0.0.1:3000`, and open Canary
   through it. A 403 page that names `X-Forwarded-For` means the proxy does
   not send it: fix the proxy.
6. Visitors are now checked by their own address against `ALLOWED_CLIENTS`.
   Use the proxy's HTTPS address for the API, also as `CANARY_URL` in
   [First steps with the API](first-steps.md).

**Trusting too much lets visitors pick their address.** Any program that
connects from a trusted address can send its own `X-Forwarded-For` and get past
`ALLOWED_CLIENTS`. Trusting the gateway means trusting every program on the
host that can connect to the published port, so keep the port on `127.0.0.1`.
Never trust a whole range such as `172.16.0.0/12`: every container on the host
would be trusted too. If you recreate the Compose network
(`docker compose down`), repeat steps 2 to 4, because the gateway can change.

## Build the image yourself

You need Git, and enough memory for the build; how much is not measured.

1. Get the code. Work in this folder from then on:

   ```sh
   git clone https://github.com/theaakashb/Canary.git
   cd Canary
   cp compose.example.yml compose.yaml
   ```

2. In `compose.yaml`, put these two lines in place of the `image:` line:

   ```yaml
   image: canary
   build: .
   ```

3. Follow [section 2](#2-start-canary) here, but start Canary with
   `docker compose up -d --build`, which builds the image first.

### Update an image you built

Back up first, and keep the current image under a second name so you can go
back. The `&&` stops everything if the backup fails:

```sh
docker compose exec canary node dist-node/backup.js backup \
  && docker tag canary canary:before-update \
  && git pull \
  && docker compose build \
  && docker compose up -d
```

Run it once per update: a second run would give the new image the name
`canary:before-update`. To go back, restore the backup made before the update,
then start the old image:

```sh
docker compose stop canary \
  && docker compose run --rm canary node dist-node/backup.js restore canary-20260101-120000.db \
  && docker tag canary:before-update canary \
  && docker compose up -d --force-recreate
```

### Change to the published image

Your data folder and `.env` stay as they are. Back up, then replace the lines
`image: canary` and `build: .` in `compose.yaml` with this one, and run
`docker compose pull && docker compose up -d`:

```yaml
image: ghcr.io/theaakashb/canary:0.1.0
```

The published version must not be older than the code you built from, because an
older version may not work with your database.

### An image older than the backup tool

If the backup says `Cannot find module`, you built your image before the backup
tool existed, and nothing else ran. Copy the data folder while
Canary is stopped instead, then run the rest of the update:

```sh
test ! -e canary-data-before-update \
  && docker compose stop canary \
  && sudo cp -a canary-data canary-data-before-update \
  && docker tag canary canary:before-update \
  && git pull \
  && docker compose build \
  && docker compose up -d
```

It does nothing if `canary-data-before-update` already exists: move or rename
that folder first. If a later step fails, `docker compose up -d` starts Canary
again.

To go back from that copy, put it in place of the data folder, then start the
old image:

```sh
test -e canary-data-before-update && test ! -e canary-data-after-update \
  && docker compose stop canary \
  && sudo mv canary-data canary-data-after-update \
  && sudo mv canary-data-before-update canary-data \
  && docker tag canary:before-update canary \
  && docker compose up -d --force-recreate \
  || echo "Stopped before the end. Nothing was deleted; see the Docker guide."
```

If it stops after the first `mv`, pasting it again does nothing more, because
`canary-data-after-update` now exists, and Canary stays stopped. Both data
folders are intact: the data from after the update is in
`canary-data-after-update`, and the copy from before it is in
`canary-data-before-update`, or already in `canary-data` if the second `mv`
ran. Run the remaining steps one at a time, from the one that failed.

## Self-signed certificates

On Docker, a pull monitor can set `ignore_tls: true` to accept a self-signed or
otherwise unverifiable certificate from its own host. That turns off
certificate checks for that monitor: Canary can no longer tell the real host
from someone intercepting the connection, and an expired or wrongly named
certificate goes unnoticed. Use it only for hosts you control on a network you
trust. Read the risks in
[HTTP checks](http-checks.md#self-signed-certificates-docker--node-only).

## Next to Uptime Kuma

Run Canary as its own container with its own data folder and its own port.
Uptime Kuma listens on 3001 by default and Canary on 3000, so they do not
clash. Never point Canary at the Uptime Kuma data folder.

To move your monitors, use the import page: see
[Importing from Uptime Kuma](import.md). It can keep each push monitor's
Uptime Kuma token, so your senders only change the host.
