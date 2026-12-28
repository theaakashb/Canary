# Running Canary on Cloudflare

Canary runs on a Cloudflare Free account as one Worker with a D1 database and a
cron trigger. Cloudflare keeps it running, so you need no machine that stays
on, and HTTPS is included. On Cloudflare, Canary cannot reach private
addresses and always verifies certificates.

You need a Cloudflare account (the Free plan is enough) and a GitHub account
with a fork of this repository.

**Not tested on Cloudflare yet.** The steps come from Cloudflare's
documentation, the `cf` command-line tool and the deploy script; nobody has
followed them on a new account.

## 1. Make an admin token

On your computer, print a random token:

```sh
openssl rand -hex 32
```

Save it in your password manager. It is the admin API password: never put it
in a URL. You set it on Cloudflare in the next step, and Cloudflare never shows
it again.

## 2. Create the Worker, set the secrets, connect the fork

Follow [Connect your fork](deploy.md#connect-your-fork). In short: create a
Hello World Worker named `canary`, add the secrets `ALLOWED_CLIENTS` and
`ADMIN_TOKEN`, connect your fork under **Settings** > **Builds**, and give the
build token D1 Edit. Keep this order: the first deploy of Canary stops unless
both secrets already exist on the Worker.

`ALLOWED_CLIENTS` decides who may reach Canary at all; on Cloudflare, unset
means nobody. Use your home dynamic-DNS name, such as `home.example.com`, or
`*` together with Cloudflare Access. See [Access](access.md).

## 3. Deploy

Connecting the fork may not start a build. To start one, retry the build in
the dashboard, or push a commit to `main` of your fork. In a clone of a fresh
fork with nothing to change, an empty commit does it:

```sh
git commit --allow-empty -m "Deploy Canary"
git push
```

`npm run deploy:production` creates the D1 database `canary` if it does not
exist yet, applies the files in `migrations/`, and deploys the Worker with its
every-minute cron trigger. If a migration fails, nothing is deployed. See
[What the commands do](deploy.md#what-the-commands-do).

## 4. Check it works

The Worker answers on `https://canary.<your-subdomain>.workers.dev` (unless you
turn `workers.dev` off, which needs
[a line in the config](deploy.md#what-the-commands-do) to last) and on any custom domain you add to it. From a device
that is in `ALLOWED_CLIENTS`, run:

```sh
curl https://canary.example.com/api/health
```

Replace `canary.example.com` with your Worker's address. The answer is
`{"status":"ok"}` once the cron trigger has run, within a minute of the
deploy. Before that, and whenever the last tick is over 4 minutes old, it is
503 `{"status":"unavailable"}`.

- If it still says "Hello World", the Canary build has not deployed yet:
  check the build log under **Settings** > **Builds**.
- If you see Canary's 403 page, it shows the address Canary saw. Add that
  address or name to `ALLOWED_CLIENTS`, or connect from a network you listed.

Open the Worker's address in a browser and sign in with the admin token: the
page is Canary's dashboard for monitors, maintenance windows, alerts and
settings. The public status page is at `/status` once its visibility is turned
on in Settings.

## HTTPS and custom domains

Cloudflare serves the certificate for `workers.dev`, and manages the
certificate for a custom domain added to the Worker as a
[Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
Canary does not manage its own certificate.

If you put Cloudflare Access in front of the Worker, keep the push paths
public, as described in [Access](access.md#for-the-worker).

## Optional: self-heartbeat and settings copy

`HEARTBEAT_URL`, `SYNC_TOKEN` and `SYNC_URL` are optional. Set them as Worker
secrets (`HEARTBEAT_URL` after the first deploy), and do not declare them in
`cloudflare.config.ts`.

- With `HEARTBEAT_URL`, Canary sends one `GET` to it after each tick whose
  database write succeeded. See
  [Self-heartbeat](configuration.md#self-heartbeat).
- `SYNC_TOKEN` and `SYNC_URL` let a main Canary copy its settings to this one,
  as a backup. Set the same 32+ character `SYNC_TOKEN` on both Canaries, and
  `SYNC_URL` to this backup's address on the main Canary only. A Canary with
  `SYNC_URL` set never accepts copies. The main's address must be in
  `ALLOWED_CLIENTS`.

To have another Canary watch this one and take over its alerts, see
[Two Canaries](two-canaries.md).

## Optional: run the checks near your database

Cloudflare starts the every-minute job on any quiet machine in the world. Far
from your database, every database call makes a long trip. So does every check
of a device at home through a tunnel, and its response time then shows the trip
as well. You can give Cloudflare a region to run Canary in.

1. In the dashboard, open your D1 database `canary` and look up where it is.
   Pick a region close to it from the list of
   [AWS](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-regions-availability-zones.html),
   [Google Cloud](https://cloud.google.com/compute/docs/regions-zones) or
   [Azure](https://learn.microsoft.com/en-us/azure/reliability/regions-list).
   You need no account there.
2. In the Worker, under **Settings** > **Builds**, add the build variable
   `PLACEMENT_REGION`, for example `aws:us-east-1`.
3. Retry the last build on `main`.
4. Check the answer's headers from an allowed network:

   ```sh
   curl -sI https://canary.example.com/api/health | grep -i cf-placement
   ```

   `remote-` or `local-` and an airport code name the place that answered. The
   build checks only the form of the region, not whether it exists. If the
   header is missing, or the airport is not near your region, check the
   spelling.
   Then compare the response times of your monitors with those of the day
   before.

Things to know:

- The whole Worker moves, because Cloudflare has no setting for the job alone.
  Visitors far from the region wait for the trip there on every request, files
  of the page included. Pages that read the database save its trips in return.
- Cloudflare puts the `cf-placement` header on every answer, so anyone who can
  open your public status page can see the region.
- Response times of public sites change too, because they are now measured from
  the region.
- Before each tick Canary calls itself once to see whether it answers. It cannot
  tell from which place. If that first call fails, the tick runs where
  Cloudflare started it, and the Worker's log says so. If the second call, which starts the tick, fails, Canary cannot tell
  whether the tick ran. It does not try again, so that minute's checks can be
  lost. The next minute runs as usual.

To switch it off, delete the build variable and retry the build.

## Next steps

Create your first monitors: see [First steps with the API](first-steps.md).
On Cloudflare, intervals are at least 60 seconds, at most 40 pull checks and
50 results run a minute, and D1 has daily row limits; see
[API and public status](api.md#limits) and the
[Cloudflare Free budget](SPEC.md#cloudflare-free-budget).
