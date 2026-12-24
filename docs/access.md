# Restricting access by network

Canary can refuse every request that does not come from an address you list.
This is a first layer only. It does not replace the admin token, and it is not
a sign-in: anyone who shares a listed network (your home Wi-Fi, your office)
gets through it.

Two things are outside this gate:

- **Push**, always, because senders can be anywhere. A push is authorised by
  its token alone. Only the exact push paths skip the gate: `/api/push` and
  `/api/push/` (token in a Bearer header), and `/api/push/<token>` with at
  most one trailing slash, where the token uses only letters, digits, `_` and
  `-`.
- **The public status page** and its read-only endpoint, only while public
  visibility is `status` or `details`. See
  [Public status page](#public-status-page).

Everything else stays behind the gate, including the admin UI, sign-in and
every `/api/v1` route.

## Read this first

**An allowlist locks you out on mobile data.** On mobile data your phone gets
an address from the carrier. It is usually shared with other customers
(carrier-grade NAT), it changes often, and it is not your home address. A list
that holds only your home connection refuses you as soon as you leave the
Wi-Fi. Pick a way in before you need it:

- a VPN back home (WireGuard, Tailscale or similar), so your phone arrives
  from a home or VPN address. Tailscale addresses are in `100.64.0.0/10`,
  which is not a private range: add it to `ALLOWED_CLIENTS` if you use it;
- Cloudflare Access with sign-in by email (below), instead of or as well as an
  address list;
- or accept that Canary is only reachable from home.

**A silent proxy on the same host cannot be detected without
`TRUSTED_PROXIES`.** Canary lets a direct request from loopback in, for the
health check. A reverse proxy on the same host, such as nginx with a plain
`proxy_pass`, also connects from loopback. If it sends none of
`X-Forwarded-For`, `Via`, `X-Forwarded-Proto` or `X-Forwarded-Host`, Canary
cannot tell its requests from local ones and lets every visitor through,
whatever `ALLOWED_CLIENTS` says. If you run a local proxy, add its loopback
address to `TRUSTED_PROXIES` (`127.0.0.1, ::1` for one on the host). Canary
then refuses requests from it that lack a valid `X-Forwarded-For`, except
`/api/health`, and checks forwarded visitors against `ALLOWED_CLIENTS`.

**Docker can hide the real client address.** The container may see every
request as coming from Docker's own gateway (for example `172.17.0.1`) instead
of from the visitor. This happens with Docker Desktop on macOS and Windows,
with rootless Docker, and when an IPv6 client reaches a port published only
for IPv4. The gateway is a private address, so the default lets in everyone
who can reach the port, and a list cannot tell visitors apart. To check what
Canary sees:

1. Set `ALLOWED_CLIENTS` to an address that is never used, such as
   `192.0.2.1`, and restart.
2. Open Canary from another device. The 403 page shows the address.

If it shows the gateway for every device, do not rely on the list. Control who
can reach the port instead (see [LAN only](#lan-only)), or on Linux run the
container with `--network host`.

## Settings

| Setting | Targets | Meaning |
|---|---|---|
| `ALLOWED_CLIENTS` | Cloudflare and Node/Docker | Comma-separated IPv4 and IPv6 addresses, CIDR ranges and hostnames, or `*` for everyone |
| `TRUSTED_PROXIES` | Node/Docker only | Comma-separated addresses, ranges and hostnames of proxies allowed to forward requests. `*` is not accepted |

Example: `ALLOWED_CLIENTS=home.example.com, 203.0.113.7, 198.51.100.0/24, 2001:db8:1::/48`

When `ALLOWED_CLIENTS` is unset or empty:

- On Cloudflare nobody gets in.
- On Node and Docker only loopback and private ranges get in: `127.0.0.0/8`,
  `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `::1`,
  `fc00::/7` and `fe80::/10`. A list you set replaces these ranges.

Loopback on Node and Docker:

- A direct request from loopback with no forwarding headers is allowed, so the
  container's own health check keeps working.
- Once `TRUSTED_PROXIES` is set at all, only the exact path `/api/health` is
  exempt. Every other request from loopback without forwarding headers is
  refused, whatever the list holds. Otherwise a local proxy that sends no such
  headers would let everyone in as a local client.
- This holds even when the proxy list names only `127.0.0.1` and the proxy
  connects over `::1`, or names a proxy hostname that fails to resolve.

Invalid entries match nothing. Canary logs them as a warning when it reads the
setting.

The 403 page shows the address Canary refused and the setting to change, and
nothing else, so opening Canary from a device tells you the address it sees.

### Where to set them

- **Cloudflare:** `ALLOWED_CLIENTS` is a Worker secret, so it survives
  deploys: `cf workers secrets update ALLOWED_CLIENTS --text "home.example.com"`.
  A Worker's first deploy needs the value in a secrets file
  (`--secrets-file`). For `npm run dev`, set it in the environment
  (`ALLOWED_CLIENTS=127.0.0.1 npm run dev`) or in an untracked `.dev.vars`
  file.
- **Node:** environment variables, read once at startup:
  `ALLOWED_CLIENTS=192.168.1.0/24 npm start`.
- **Docker:** `docker run -e ALLOWED_CLIENTS=... -e TRUSTED_PROXIES=...`, or
  `environment:` in Compose. Restart the container after a change.

### How hostnames match

Use hostnames for home connections. Canary looks up both A and AAAA records:

- An IPv4 record matches that address only.
- An IPv6 record matches its whole /64, because one AAAA record names one
  device and the other devices at home have different addresses in the same
  /64. A server in a data centre may share its /64 with other customers, so
  list such a server by its address instead.
- An IPv6 address you type in matches exactly; write a range such as
  `2001:db8:1:2::/64` to cover more.

Lookups are cached for 60 seconds:

- A failed or empty lookup lets nobody in through that entry, and is retried
  after 10 seconds.
- A lookup where only one of the two record types succeeded still uses the
  records it got, and is retried after 10 seconds too.
- When lookups overlap, a late one never replaces an unexpired entry that has
  addresses, except that a full answer replaces one that is not a newer full
  answer. A partial answer with addresses does replace a cached failure or
  empty result.
- A kept entry keeps its original expiry, so a late failure does not renew a
  cached failure's 10 seconds.
- On Cloudflare only finished lookups are shared between requests. A pending
  lookup belongs to the request that started it and never settles if that
  request is cancelled, so when the cache is cold each request does its own
  lookup.
- On Node and Docker, concurrent requests share one pending lookup. It settles
  on its own three-second limit whatever happens to the requests, so a burst
  of requests cannot queue lookups behind each other.

## Home IP or dynamic DNS

Use this on Cloudflare to let in only your home connection.

1. Find your home's public address, for example from your router's status
   page. If it changes, set up a dynamic-DNS name for it in your router or
   with a DDNS client, such as `home.example.com`.
2. Set `ALLOWED_CLIENTS` to that name or address. Add more entries for other
   places, separated by commas.
3. Open Canary from home. Then try from mobile data: you should get the 403
   page with your mobile address.

When the address behind the name changes, Canary picks it up within about a
minute, plus however long the old DNS record stays in caches.

On Cloudflare, Canary reads the visitor's address from `CF-Connecting-IP` and
resolves names over Cloudflare's DNS-over-HTTPS service. Leave the zone's
Pseudo IPv4 setting off: set to "Overwrite Headers", it gives IPv6 visitors a
made-up IPv4 address that will not match.

The same setting works on Node and Docker, as long as Canary sees real client
addresses (see [Read this first](#read-this-first)).

## LAN only

On Node and Docker this is the default: leave `ALLOWED_CLIENTS` unset and only
loopback and private addresses get in. To narrow it to one network, set it,
for example `ALLOWED_CLIENTS=192.168.1.0/24`.

The gate cannot help if the port is reachable from places you did not intend,
or if Docker hides addresses. So also publish the port only on the host's LAN
address:

```sh
# 192.168.1.20 is the host's address on the LAN. Use your own.
docker run -d --name canary -p 192.168.1.20:3000:3000 canary
```

With Compose:

```yaml
services:
  canary:
    image: canary
    ports:
      - "192.168.1.20:3000:3000"
```

`-p 3000:3000` publishes on every interface of the host, including a public
one. Docker writes its own firewall rules for published ports, so a host
firewall such as `ufw` does not block them. Do not forward the port on your
router.

## Cloudflare Tunnel to the Docker container

A tunnel lets you reach the container from anywhere without opening a port.
`cloudflared` runs next to Canary, keeps an outbound connection to Cloudflare,
and forwards requests to Canary.

1. In the Cloudflare dashboard, go to **Networking > Tunnels**, select
   **Create a tunnel**, name it, and copy its token. Treat the token as a
   password.
2. On the tunnel's **Routes** tab, select **Add route > Published
   application**. Choose a subdomain and domain, and set **Service URL** to
   `http://canary:3000`.
3. Run both containers on their own network, with no published port for
   Canary:

   ```yaml
   services:
     canary:
       image: canary
       environment:
         TRUSTED_PROXIES: cloudflared
         ALLOWED_CLIENTS: home.example.com
       networks: [tunnel]
     cloudflared:
       image: cloudflare/cloudflared:<pinned version>
       command: tunnel --no-autoupdate run
       env_file: cloudflared.env # TUNNEL_TOKEN=..., not committed
       networks: [tunnel]
   networks:
     tunnel: {}
   ```

4. Set `ALLOWED_CLIENTS` to your home name, or to `*` together with
   Cloudflare Access (below). Tunnel visitors are checked against it by their
   real address. Left unset, it refuses them all, because they are not on a
   private network.

Through a tunnel every request comes from `cloudflared`, with the visitor's
real address in forwarding headers. Canary refuses any request that carries
`CF-Connecting-IP`, `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `Via`,
`X-Forwarded-Proto` or `X-Forwarded-Host` unless it comes from an address in
`TRUSTED_PROXIES`, so a tunnel visitor cannot pass as a LAN client. A 403 page
naming `TRUSTED_PROXIES` comes from this rule.

`TRUSTED_PROXIES: cloudflared` is resolved through Docker's DNS to that
container's address, and only that exact address is trusted. A fixed address
or a small subnet works too. Don't trust a whole network that other containers
share.

How Canary reads the client behind a trusted proxy:

- The client is the **last** address in `X-Forwarded-For`, the one the proxy
  added. Cloudflare always sets that header, and for a request through
  Cloudflare the last entry is the visitor's address, as long as the transform
  below stays off.
- Leave Cloudflare's **Remove visitor IP headers** managed transform off. Per
  Cloudflare's documentation, with it on, Cloudflare keeps only the last
  proxy's address in `X-Forwarded-For` when the request came through another
  CDN or proxy. A visitor who sends their own `X-Forwarded-For` could then
  have that entry trusted as their address instead of the one Cloudflare saw.
- Canary does not read `CF-Connecting-IP` on Node: behind a proxy that is not
  Cloudflare, a visitor could send that header themselves.
- A request from a trusted proxy that carries no valid `X-Forwarded-For` is
  refused, so a proxy that drops the header cannot let everyone in under its
  own address.

**A trusted proxy must set or append `X-Forwarded-For` itself.** A proxy that
passes a visitor's own `X-Forwarded-For` through unchanged lets the visitor
choose the address Canary sees, and Canary cannot detect that. For example,
nginx adds the address it sees when configured with
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`; a plain
`proxy_pass` adds nothing, so Canary refuses those requests. Check your
proxy's documentation for how it appends the header.

If `cloudflared` runs on the host rather than in Docker, point it at
`http://localhost:3000`, publish Canary as `-p 127.0.0.1:3000:3000`, and set
`TRUSTED_PROXIES=127.0.0.1, ::1`. Because `TRUSTED_PROXIES` is set, only
`/api/health` is allowed from loopback without `X-Forwarded-For`; other
requests through cloudflared carry the header and are checked by it. Docker
may still show the request as coming from its gateway: use the 403 page to see
which address to trust.

## Cloudflare Access: sign-in by email

Cloudflare Access puts a sign-in page in front of Canary. It works with any
device and any network, so it fixes the mobile-data problem. Canary does not
check the Access token itself, so make sure Access is the only way in.

**Access IP rules take addresses and ranges, not hostnames.** The "IP ranges"
selector accepts IPv4 and IPv6 addresses and CIDR ranges, so a dynamic-DNS
name cannot go in an Access policy. To combine sign-in with a home address,
use Access for the sign-in and Canary's `ALLOWED_CLIENTS` for the address: a
request must pass both.

### For the Docker container behind a tunnel

Create the Access application before you add the tunnel route. Until it
exists, the route is open to anyone on the internet, and only
`ALLOWED_CLIENTS` stands in the way.

1. In the Cloudflare dashboard, go to **Zero Trust > Access controls >
   Applications** and select **Create new application > Self-hosted and
   private > Add public hostname**. Enter the tunnel's hostname.
2. Add an **Allow** policy that **includes** **Emails** with your address.
   Access is deny-by-default, so nobody else is let in.
3. Keep push open. Under **Destinations > Public path overrides > Manage
   public paths**, add `/api/push` and `/api/push/*` as two separate
   patterns, because a pattern has no implicit wildcard. Select **Apply**,
   then **Save** the application. Requests to those paths skip Access
   entirely, so add nothing else there, except the public status page's paths
   while it is on (see [Public status page](#public-status-page)).
4. Leave **Protect with Access** off for the tunnel route. With it on,
   `cloudflared` rejects every request without an Access token, and pushes
   carry none, so every push monitor would fail. Access still checks the
   hostname at Cloudflare's edge before forwarding to the tunnel. The
   trade-off is that `cloudflared` does not check the token itself: keep
   Canary's port reachable only through the tunnel, because anything that
   reaches the container directly bypasses Access.
5. Set `ALLOWED_CLIENTS=*` if Access alone should decide, or keep an address
   list to require both. Do not publish Canary's port anywhere else: with
   `*`, anyone who reaches the port directly gets past the gate.
6. Check both paths from outside. In a private browser window, `/` should ask
   you to sign in. Then send a real push to a monitor's push URL, for example
   `curl "https://canary.example.com/api/push/<token>?status=up&msg=test"`,
   and check that the monitor's last result shows it. A push that reaches
   Canary gets Canary's own response (200 for a valid token, or 404 for an
   unknown path or token). An Access sign-in page or a 403 from Cloudflare
   means Access or the tunnel route is blocking pushes.

### For the Worker

Add a self-hosted application for the Worker's hostname in the same way, with
the same policy and the same two public path overrides for push. Then set
`ALLOWED_CLIENTS=*`, or keep a list to require both. Check a push the same way
as for the tunnel: it should reach Canary, not an Access sign-in page.

The Worker also answers on its `workers.dev` hostname and on Preview URLs, and
a hostname application protects only the hostname you give it. Either turn
those off for the Worker, or protect them too: **Workers & Pages > your Worker
> Access > Protect this Worker behind Access** covers every hostname the
Worker has, previews included. The most specific Access application wins, so
the hostname application with the push overrides still applies to your
hostname.

## Public status page

Public visibility is `off` by default. Once you set it to `status` or
`details` (see [API and public status](api.md)), anyone with the link can read
the public status page and `GET /api/status`, without being in
`ALLOWED_CLIENTS`. If you use Cloudflare Access, add the public paths to the
Access application's public path overrides as well, or visitors see the
Access sign-in page before Canary's gate runs.

- Only these exact paths, and only for `GET`, pass the gate: `/api/status`,
  `/status`, `/status/app.js`, `/status/shared.js`, `/status/app.css`, the
  three fonts `/status/fonts/Doto.woff2`, `/status/fonts/Geist.woff2` and
  `/status/fonts/GeistMono.woff2`, and a status badge at
  `/api/badge/<id>.svg` (the id 1 to 64 of letters, digits, `_` or `-`;
  lower-case `.svg`; nothing else).
- A trailing slash, a prefix, a different case or percent-encoding is refused.
  A `..` path is resolved first, as browsers do, so `/assets/../status` is
  the same as `/status` and passes, while `/status/../api/v1/monitors` is
  `/api/v1/monitors` and is refused.
- `/status` serves the public page's own built files. A missing file answers
  404 and never falls back to the admin page. The build refuses to give the
  public page any file outside that list. Pages and files with fixed names are
  sent with `Cache-Control: no-cache`, hashed asset files as immutable; a 304
  from the asset store passes through with the same headers.
- Everything else stays gated for outsiders: the admin page and its assets,
  sign-in, every other `/api/v1` route, and the rest of the site.
- While visibility is `off`, an outsider sees the same 403 page as for any
  other path, and nothing reveals that a public page exists.
- Turning visibility `off` closes the exemption for outsiders within 60
  seconds, whatever the page's refresh setting. How old a public answer can be
  is in [Refresh](api.md#refresh).
- If Canary cannot read the visibility setting within 2 seconds, it refuses:
  outsiders get the 403 page and allowed clients get a 503 from the endpoint.
  The gate caches the visibility answer (60 seconds for a success, 10 seconds
  for a failure), so a flood of requests to the public paths cannot cause
  unbounded database reads.
