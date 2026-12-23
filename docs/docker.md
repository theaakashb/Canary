# Running Canary with Docker

This guide runs Canary in one container on a machine you control, with its data
in a local folder. You need Docker and a checkout of this repository to build
the image; you do not need Node on the host.

Canary does not manage HTTPS certificates. To reach it from outside your
network, put a reverse proxy in front; see [HTTPS](#https) below.

## 1. Get the image

Clone the repository and build the image on the machine that will run it:

```sh
git clone https://github.com/theaakashb/Canary.git
cd Canary
docker build -t canary .
```

The build installs the dependencies and builds the page and the server. How
much memory the build needs is not measured.

### A machine with little memory

Build the image on another machine with Docker, copy the image file, and load
it on the machine that will run Canary. On the machine that builds:

```sh
git clone https://github.com/theaakashb/Canary.git
cd Canary
docker build -t canary .
docker save canary | gzip > canary-image.tar.gz
```

Copy `canary-image.tar.gz` and `compose.example.yml` to the other machine, then
load the image there:

```sh
gunzip -c canary-image.tar.gz | docker load
```

Do not run `docker compose build` or `docker compose up --build` on the
low-memory machine: the loaded `canary` image is used as it is. How much memory
Canary needs at run time is not measured.

## 2. Start Canary

In the repository folder:

```sh
cp compose.example.yml compose.yaml
mkdir -p canary-data
openssl rand -hex 32
```

On Linux, make the data folder writable by the container's `node` user (uid
1000):

```sh
sudo chown 1000:1000 canary-data
```

`openssl rand -hex 32` prints a random 64-character token. Use it as the admin
token. Never put the token in a URL, and never commit it.

Create a file named `.env` next to `compose.yaml`, and put the token you just
printed after `ADMIN_TOKEN=`:

```sh
ADMIN_TOKEN=paste-your-token-here
```

Replace `paste-your-token-here` with the printed token.

`ALLOWED_CLIENTS` is optional. Leave it out and Canary lets in only loopback
and private addresses (your LAN). To list other places, add a line such as:

```sh
ALLOWED_CLIENTS=home.example.com
```

Start Canary and check that it is running:

```sh
docker compose up -d
docker compose ps
curl http://127.0.0.1:3000/api/health
```

The health answer is `{"status":"ok"}`. Open http://127.0.0.1:3000 in a browser:
the page is a placeholder that shows the health status. There is no dashboard
yet.

### Reach it from other devices on your LAN

`compose.example.yml` publishes the port on `127.0.0.1` only. To open Canary
from another device on your LAN, change the port line in `compose.yaml` to your
host's LAN address, for example:

```yaml
ports:
  - "192.168.1.20:3000:3000"
```

Then run `docker compose up -d` again. Do not forward this port on your router.
Read [Restricting access by network](access.md) first: Docker can hide the real
client address (for example on Docker Desktop), and then the access list
cannot tell visitors apart.

## Admin token and access list

- The admin token is the password for the admin API. It must be at least 32
  characters with no whitespace. Send it in the `Authorization: Bearer` header,
  never in a URL. See [API and public status](api.md).
- `ALLOWED_CLIENTS` decides which addresses may reach Canary at all. On Docker
  it defaults to loopback and private ranges when unset or empty; setting it
  replaces those ranges. It is not a sign-in: anyone on a listed network gets
  through. See [Access](access.md).
- Push URLs and push tokens are outside the access list. A push token is a
  secret: anyone with it can mark the monitor up, degraded or down. Prefer
  sending it in a Bearer header, as shown in [Push checks](push.md).
- Alert settings are write-only secrets: the API never returns the Telegram bot
  token or the webhook URL, only whether each is set. See
  [API and public status](api.md).
- `ADMIN_TOKEN` and `ALLOWED_CLIENTS` are read when the container starts. After
  changing `.env`, run `docker compose up -d` to recreate the container.

## Data folder and backup

Canary keeps everything in `/data` inside the container, mounted at
`./canary-data` by `compose.example.yml`. The database is `canary.db`, in
SQLite's WAL mode, so the folder can also hold `canary.db-wal` and
`canary.db-shm`. Keep all of them together, and do not copy `canary.db` alone
while Canary is running.

To back up, stop the container, copy the whole folder, then start it again:

```sh
docker compose stop canary
cp -a canary-data "canary-data-backup-$(date +%F)"
docker compose start canary
```

To restore, stop the container, replace the folder with the backup, and start:

```sh
docker compose stop canary
rm -rf canary-data
cp -a canary-data-backup-2026-01-01 canary-data
docker compose start canary
```

A backup holds your monitors, history and alert settings, including the alert
secrets, so keep it private.

## Update

Back up first, then rebuild the image from the new code and replace the
container:

```sh
git pull
docker compose build
docker compose up -d
```

Database migrations run by themselves when the container starts. On a machine
that loads the image from elsewhere, load the new image and run
`docker compose up -d` without `--build`.

## HTTPS

Canary does not manage its own certificate. On Docker, put a reverse proxy in
front of the container, terminate HTTPS there, and forward requests to Canary.
The proxy must set or append `X-Forwarded-For`, and Canary must trust the
proxy's address: set `TRUSTED_PROXIES` in `.env` to that address, for example
`127.0.0.1, ::1` for a proxy on the host that reaches Canary on a published
loopback port. Then set `ALLOWED_CLIENTS` to the visitors you want, or to `*`
together with Cloudflare Access or another sign-in in front of the proxy. Read
[Access](access.md), especially the warning about a proxy that sends no
forwarding headers.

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
listens on 3001 by default and Canary on 3000, so they do not clash. If both
are in one Compose file, give them different service names and different data
folders; never point Canary at the Uptime Kuma data folder.

To move monitors, create them again through the API; see
[First steps with the API](first-steps.md). For a push monitor, pass the
existing Uptime Kuma push token as `push_token` when you create it (10 to 32
characters from letters, digits, `_` and `-`), so your senders only change the
host. See [Push checks](push.md).
