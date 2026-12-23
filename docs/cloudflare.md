# Running Canary on Cloudflare

Canary runs on a Cloudflare Free account as one Worker with a D1 database and a
cron trigger. Cloudflare keeps it running; you do not need a machine that stays
on. HTTPS is included. Canary cannot reach private addresses on Cloudflare, and
always verifies certificates.

This guide takes you from an empty Cloudflare account to a working site. The
build and deploy details are in
[Deploying to Cloudflare from GitHub](deploy.md).

## What you need

- A Cloudflare account. The Free plan is enough.
- A GitHub account, with a fork of this repository.

## 1. Connect your fork to a Worker

In the Cloudflare dashboard, go to **Workers & Pages**, create an application
from your fork's repository, and name the Worker `canary` (the name in
`cloudflare.config.ts`). Set the production branch and the build, deploy and
Preview commands as listed in [Connect your fork](deploy.md#connect-your-fork),
and add the D1 permission the build token needs as described in
[Build token permissions](deploy.md#build-token-permissions). Do not deploy
yet: set the secrets first.

## 2. Set the secrets first

Two secrets are required on the Worker. Until both exist, a deploy stops with
"The following required secrets have not been set".

| Secret | Value |
|---|---|
| `ADMIN_TOKEN` | At least 32 random characters with no whitespace. `openssl rand -hex 32` prints one. This is the admin API password; never put it in a URL. |
| `ALLOWED_CLIENTS` | Who may reach Canary, for example your home dynamic-DNS name `home.example.com`, or `*` together with Cloudflare Access. On Cloudflare, unset means nobody gets in. See [Access](access.md). |

Set both under **Settings** > **Variables and secrets** for **Production**. If
you turn on Preview builds, set both under **Previews Base** too, with an
`ADMIN_TOKEN` different from production's.

`HEARTBEAT_URL` is optional. Do not declare it in `cloudflare.config.ts`; set
it as a Worker secret on the dashboard after the first deploy, and Canary sends
one `GET` to it after each tick whose database write succeeded. See
[Configuration](configuration.md).

## 3. Deploy

Push to `main` in your fork, or start the first build in the dashboard.
`npm run deploy:production` creates the D1 database `canary` if it does not
exist yet, applies the files in `migrations/`, and deploys the Worker with its
every-minute cron trigger. If a migration fails, nothing is deployed. See
[What the commands do](deploy.md#what-the-commands-do).

## 4. Check it works

The Worker answers on `https://canary.<your-subdomain>.workers.dev` (unless you
turn `workers.dev` off) and on any custom domain you add to it. Both have
HTTPS from Cloudflare.

From a device that is in `ALLOWED_CLIENTS`, run:

```sh
curl https://canary.example.com/api/health
```

Replace `canary.example.com` with your Worker's address. The answer is
`{"status":"ok"}`. Open the same address in a browser: the page is a
placeholder that shows the health status. There is no dashboard yet.

If you see Canary's 403 page, it shows the address Canary saw and names
`ALLOWED_CLIENTS`: add that address or name to the secret, or connect from a
network you listed. If you see Cloudflare's Access sign-in page, Cloudflare
Access is in front of the Worker.

## HTTPS and custom domains

HTTPS is included: Cloudflare serves a certificate for `workers.dev` and
manages the certificate for a custom domain added as a Custom Domain on the
Worker (see Cloudflare's
[Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
documentation). Canary does not manage its own certificate.

If you put Cloudflare Access in front of the Worker, keep the push paths public
as described in [Access](access.md#for-the-worker). Cloudflare Access can also
protect the Worker's Preview URLs; see the same section.

## Next steps

Create your first monitors through the API: see
[First steps with the API](first-steps.md). On Cloudflare, intervals are at
least 60 seconds, at most 40 pull checks and 50 results run a minute, and D1
has a daily write limit; see [API and public status](api.md#limits) and the
[Cloudflare Free budget](SPEC.md#cloudflare-free-budget).
