# Running Canary with Docker

This guide runs Canary in one container on a machine you control, with its data
in a local folder. You need Docker with Compose. You do not need Node on the
host.

Canary does not manage HTTPS certificates. To reach it from outside your
network, put a reverse proxy in front; see [HTTPS](#https) below.

**Not tested with Docker yet.** The Docker and Compose commands on this page
come from the `Dockerfile` and from the checks that build and start the image;
nobody has run the whole page on a real Docker host. The backup script is
tested with stand-ins for `docker` and `sudo`.

## 1. Get the image

Clone the repository and build the image on the machine that will run it:

```sh
git clone https://github.com/theaakashb/Canary.git
cd Canary
docker build -t canary .
```

How much memory the build needs is not measured.

### A machine with little memory

Build the image on another machine, copy it over, and load it. The base
images exist for 64-bit Intel/AMD (`amd64`) and 64-bit ARM (`arm64`), such as
a Raspberry Pi 4 or 5 running a 64-bit system; 32-bit ARM is not supported.
Only `amd64` has been built and run so far: `arm64` is untested.

On the machine that builds, get the code:

```sh
git clone https://github.com/theaakashb/Canary.git
cd Canary
```

Then run the one block that matches the machine that will run Canary. For a
64-bit ARM board:

```sh
docker buildx build --platform linux/arm64 -t canary --load .
docker save canary | gzip > canary-image.tar.gz
```

For an Intel/AMD machine:

```sh
docker buildx build --platform linux/amd64 -t canary --load .
docker save canary | gzip > canary-image.tar.gz
```

Building for another CPU type runs under emulation and is slower. If the build
says the platform is not supported, set up emulation as described in Docker's
[multi-platform build](https://docs.docker.com/build/building/multi-platform/)
documentation.

Make a new folder on the machine that will run Canary and copy three files
into it: `canary-image.tar.gz`, `compose.example.yml`, and
`scripts/docker-data.sh` into a `scripts` folder inside it. Then, in that
folder:

```sh
gunzip -c canary-image.tar.gz | docker load
```

Then follow section 2 in that folder. Do not run `docker compose build` or
`docker compose up --build` there: Compose uses the loaded `canary` image. How
much memory Canary needs at run time is not measured.

## 2. Start Canary

In the repository folder (or the folder with the copied files), create the
Compose file, the data folder, and a `.env` file that only you can read, with
a new random admin token in it:

```sh
cp compose.example.yml compose.yaml
mkdir -p canary-data
touch .env
chmod 600 .env
grep -q '^ADMIN_TOKEN=.' .env || printf 'ADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)" >> .env
```

Running these lines again keeps the token you have.

The token is never shown on screen or saved in your shell history. It is the
admin API password: never put it in a URL, never commit `.env`, and keep a copy
in your password manager.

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

The health answer is `{"status":"ok"}`. Open http://127.0.0.1:3000 in a browser:
the page is a placeholder that shows the health status. There is no dashboard
yet. Next, create monitors through the API: see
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
- **Push tokens**: each push monitor's token is a secret. Anyone with it can
  mark the monitor up, degraded or down, from anywhere: push URLs are outside
  the access list. Prefer sending it in a Bearer header; see
  [Push checks](push.md).
- **Alert secrets**: the Telegram bot token and the webhook URL are
  write-only. The API never returns them, only whether each is set.
- **`.env`, `canary-data` and backups** hold these secrets. `.env` is readable
  only by you (mode 600), and `canary-data` and its backups only by the
  container's user (mode 700). All three are excluded from the image build by
  `.dockerignore`.

## Data folder and backup

Canary keeps everything in `/data` inside the container, which is
`./canary-data` on the host. The database is `canary.db`, with
`canary.db-wal` and `canary.db-shm` next to it while Canary runs. Never copy
the database while Canary is running.

`scripts/docker-data.sh` backs up and restores this folder. Run it in the
folder that holds `compose.yaml`. It stops Canary while it copies, checks that
the copy is complete, and always starts Canary again or says how to.

To back up:

```sh
sh scripts/docker-data.sh backup
```

It prints `Backup saved in canary-data-backup-` followed by the date and time.
If the copy fails, for example because the disk is full, it prints
`BACKUP FAILED` and keeps no backup.

To restore, run it with no name first to list your backups, then with the one
you want:

```sh
sh scripts/docker-data.sh restore
sh scripts/docker-data.sh restore canary-data-backup-20260101-120000
```

Replace `canary-data-backup-20260101-120000` with a name from the list. The
restore first checks that the backup holds a complete Canary database and
copies it; only then does it stop Canary, move the current data aside to
`canary-data-before-restore-...`, and put the copy in place. If anything goes
wrong, nothing is deleted and it says what to do; you can run it again. Delete
the `canary-data-before-restore-...` folder only once your monitors are there
again.

## Update

Back up first, and keep the current image under a second name so you can go
back. Then rebuild the image from the new code and replace the container:

```sh
sh scripts/docker-data.sh backup
docker tag canary canary:before-update
git pull
docker compose build
docker compose up -d
```

Database migrations run by themselves when the new container starts, and an
older image may not work with a migrated database. To go back, put the old
image back under its name, then restore the backup you made before the update:

```sh
docker tag canary:before-update canary
sh scripts/docker-data.sh restore canary-data-backup-20260101-120000
```

The restore starts a new container from the old image on the old data. On a
machine that loads the image from elsewhere, tag the current image the same
way, load the new image, and run `docker compose up -d` without `build`.

## HTTPS

Canary does not manage its own certificate. On Docker, put a reverse proxy on
the host in front of the container: it terminates HTTPS and forwards requests to
`http://127.0.0.1:3000`. The proxy must set or append `X-Forwarded-For` (see
[Access](access.md#cloudflare-tunnel-to-the-docker-container) for nginx).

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

   A proxy that forgets the header is now refused instead of let in. The
   container's own health check keeps working.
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

## Self-signed certificates

On Docker, a pull monitor can set `ignore_tls: true` to accept a self-signed or
otherwise unverifiable certificate from its own host. That turns off
certificate checks for that monitor: Canary can no longer tell the real host
from someone intercepting the connection, and an expired or wrongly named
certificate goes unnoticed. Use it only for hosts you control on a network you
trust. Read the risks in
[HTTP checks](http-checks.md#self-signed-certificates-docker--node-only).

## Next to Uptime Kuma

Canary does not import `kuma.db` yet: there is no import page. Run Canary as
its own container with its own data folder and its own port. Uptime Kuma
listens on 3001 by default and Canary on 3000, so they do not clash. Never
point Canary at the Uptime Kuma data folder.

To move monitors, create them again through the API; see
[First steps with the API](first-steps.md). For a push monitor, pass the
existing Uptime Kuma push token as `push_token` when you create it, so your
senders only change the host. See [Push checks](push.md).
