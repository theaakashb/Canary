# Running Canary with Docker

This guide runs Canary in one container on a machine you control, with its data
in a local folder. You need Docker with Compose. You do not need Node on the
host.

Canary does not manage HTTPS certificates. To reach it from outside your
network, put a reverse proxy in front; see [HTTPS](#https) below.

## 1. Get the image

Clone the repository and build the image on the machine that will run it:

```sh
git clone https://github.com/theaakashb/Canary.git
cd Canary
docker build -t canary .
```

How much memory the build needs is not measured.

### A machine with little memory

Build the image on another machine, copy it over, and load it. The image runs
on 64-bit Intel/AMD (`amd64`) and 64-bit ARM (`arm64`) machines, such as a
Raspberry Pi 4 or 5 running a 64-bit system. 32-bit ARM is not supported.

On the machine that builds, pick the line for the CPU of the machine that will
run Canary:

```sh
git clone https://github.com/theaakashb/Canary.git
cd Canary
# For a 64-bit ARM board:
docker buildx build --platform linux/arm64 -t canary --load .
# For an Intel/AMD machine:
docker buildx build --platform linux/amd64 -t canary --load .
docker save canary | gzip > canary-image.tar.gz
```

Building for another CPU type needs QEMU emulation: Docker Desktop includes it;
on Docker Engine for Linux, install it as described in Docker's
[multi-platform build](https://docs.docker.com/build/building/multi-platform/)
documentation. The build is slower under emulation.

Copy `canary-image.tar.gz` and `compose.example.yml` into a new folder on the
machine that will run Canary, then, in that folder:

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
printf 'ADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)" >> .env
```

The token is never shown on screen or saved in your shell history. It is the
admin API password: never put it in a URL, never commit `.env`, and keep a copy
in your password manager.

On Linux, make the data folder writable by the container's `node` user (uid
1000):

```sh
sudo chown 1000:1000 canary-data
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
- **`.env` and backups** hold these secrets. Keep them private. They are
  excluded from the image build by `.dockerignore`.

## Data folder and backup

Canary keeps everything in `/data` inside the container, which is
`./canary-data` on the host. The database is `canary.db`, with
`canary.db-wal` and `canary.db-shm` next to it while Canary runs. Never copy
the database while Canary is running.

To back up, stop Canary, copy the folder to a new name with the date and time,
and start Canary again:

```sh
docker compose stop canary
sudo cp -a canary-data "canary-data-backup-$(date +%Y%m%d-%H%M%S)"
docker compose start canary
```

`sudo cp -a` keeps the files owned by the container's user, so a backup can be
restored as it is.

To restore, first list your backups:

```sh
ls -d canary-data-backup-*
```

Set `BACKUP` to the backup you want, then run the restore. It checks that the
backup holds a database before it touches anything, moves the current data
aside to a new name instead of deleting it, and copies the backup in:

```sh
BACKUP=canary-data-backup-20260101-120000
test -f "$BACKUP/canary.db" \
  && docker compose stop canary \
  && mv canary-data "canary-data-before-restore-$(date +%Y%m%d-%H%M%S)" \
  && sudo cp -a "$BACKUP" canary-data \
  && docker compose start canary
```

Replace `canary-data-backup-20260101-120000` with your backup's name. If the
backup name is wrong, nothing happens. Once Canary works again, you can delete
the `canary-data-before-restore-...` folder yourself.

## Update

Back up first. Then rebuild the image from the new code and replace the
container:

```sh
git pull
docker compose build
docker compose up -d
```

Database migrations run by themselves when the new container starts. An
older image may not work with a migrated database, so to go back to an older
version, restore the backup you made before the update. On a machine that loads
the image from elsewhere, load the new image and run `docker compose up -d`
without `build`.

## HTTPS

Canary does not manage its own certificate. On Docker, put a reverse proxy on
the host in front of the container: it terminates HTTPS and forwards requests to
`http://127.0.0.1:3000`. The proxy must set or append `X-Forwarded-For` (see
[Access](access.md#cloudflare-tunnel-to-the-docker-container) for nginx).

Canary must trust the proxy, and only the proxy:

1. Keep the port line at `127.0.0.1:3000:3000`.
2. Open Canary through the proxy. While no proxy is trusted, Canary answers
   with a 403 page: "This request was forwarded by `172.18.0.1`, which is not a
   trusted proxy". That is the address Canary sees for your proxy, usually
   Docker's gateway rather than `127.0.0.1`.
3. Put exactly that address in `.env`, for example
   `TRUSTED_PROXIES=172.18.0.1`, and run `docker compose up -d`.
4. Visitors are now checked by their own address against `ALLOWED_CLIENTS`.
   Direct requests from the host to `http://127.0.0.1:3000` are refused from
   now on, the health request included, because they come from the trusted
   address without `X-Forwarded-For`. Use the proxy's HTTPS address instead,
   also as `CANARY_URL` in [First steps with the API](first-steps.md). The
   container's own health check keeps working.

**Trusting too much lets visitors pick their address.** Any program that
connects from a trusted address can send its own `X-Forwarded-For` and get past
`ALLOWED_CLIENTS`. Trusting the gateway means trusting every program on the
host that can connect to the published port, so keep the port on `127.0.0.1`.
Never trust a whole range such as `172.16.0.0/12`: every container on the host
would be trusted too. If you recreate the Compose network
(`docker compose down`), check step 2 again, because the gateway can change.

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
