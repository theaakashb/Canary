# Deploying to Cloudflare from GitHub

Cloudflare Workers Builds can deploy Canary from your own fork: every push to
`main` deploys production, and every push to another branch can deploy a
[Worker Preview](https://developers.cloudflare.com/workers/previews/) of that
branch. Both apply the database migrations before they deploy.

## Connect your fork

A first deploy needs both required secrets, `ALLOWED_CLIENTS` and
`ADMIN_TOKEN`, and secrets can only be set on a Worker that exists. So create
the Worker first, set the secrets, and only then connect the repository:

1. Fork this repository on GitHub.
2. In the Cloudflare dashboard, go to **Workers & Pages**, select **Create
   application**, start from the **Hello World** template, name the Worker
   `canary` (the name in `cloudflare.config.ts`) and deploy it. This
   placeholder answers "Hello World" to anyone until Canary replaces it; it
   holds no data.
3. In that Worker, under **Settings** > **Variables and secrets**, add two
   secrets for production:
   - `ALLOWED_CLIENTS`: who may reach Canary, as described in
     [Access](access.md). Without it, every deploy stops with "The following
     required secrets have not been set".
   - `ADMIN_TOKEN`: at least 32 random characters, no whitespace. It is
     required too: `cf`'s `bindings.secret()` has no optional form. To run
     without the admin API, still set a long random value and keep it nowhere.
4. Under **Settings** > **Builds**, select **Connect**, choose your fork, and
   set:

   | Setting | Value |
   |---|---|
   | Production branch | `main` |
   | Build command | `npx cf build` |
   | Deploy command | `npm run deploy:production` |
   | Preview command | `npm run deploy:preview` |
   | API token | One with the permissions below |

   Previews need no build command: `npm run deploy:preview` builds by itself.
   Workers Builds installs the dependencies itself. Leave **Enable Preview
   Builds** under **Branch control** off unless you want Previews; read
   [Who can run code with the build token](#who-can-run-code-with-the-build-token)
   first.
5. Add **D1 Edit** to the build token, as described in
   [Build token permissions](#build-token-permissions). A build that runs
   before that stops at the migration step and deploys nothing; the Hello
   World placeholder stays. Retry the build once the permission is there.
6. For Previews only: set `ALLOWED_CLIENTS` and `ADMIN_TOKEN` again under
   **Settings** > **Variables and secrets** > **Previews Base**, with an
   `ADMIN_TOKEN` different from production's. Previews do not inherit
   production secrets, and a Preview upload needs every required secret. A
   change to the Previews Base reaches only Previews created after it.

## What the commands do

- `npm run deploy:production` runs after the build command. It:
  1. checks that the build is a production build;
  2. finds the D1 database the build binds (`canary`), and creates it if it
     does not exist yet;
  3. applies the files in `migrations/` that it has not applied before, and
     checks that all of them are recorded as applied;
  4. writes the database's ID into the build and deploys it with
     `cf deploy --prebuilt`.
- `npm run deploy:preview` builds a Preview itself, then does the same with
  the Preview database, `canary-preview`, and deploys with
  `cf previews deploy --prebuilt`. It refuses to go on if that database turns
  out to be the production one. A Preview needs the ID in the build: without
  it, `cf previews deploy` leaves the database binding out.

If a migration fails, the command stops and nothing is deployed. The failed
file is not recorded, so the next build tries it again; files applied before
it stay applied. Cloudflare records applied files in the `d1_migrations` table
of each database. New files in `migrations/` are picked up without any change
to the commands.

**The version already deployed runs on the new schema.** Migrations are
applied before the deploy, so the old version serves requests on the migrated
database until the deploy finishes, and keeps doing so if the deploy fails.
Rolling the Worker back does not undo a migration either. Every migration
must therefore work with the version that is already deployed: add tables and
columns first, and remove or rename them only in a later release, once no
deployed version uses them.

Before rolling back, check what the older version would read wrongly:

- **Without migration `0015`:** pause or change monitors that use **Down when
  the text appears** or a JSON check. That version reads the first as an
  ordinary keyword, so a healthy page shows as down and a page with the text
  shows as up. It ignores the second, so a wrong value shows as up.
- **Without migration `0019`:** pause the monitors that send a login or request
  headers. That version checks them without, so a page behind a login shows as
  down. If it also copies settings to a backup, the backup gets them too, and
  shows them as down as well. If you change such a monitor's address there,
  Canary does not send the old values to the new server when you return.
- **Without migration `0018`:** delete the maintenance windows you switched
  off. That version ignores the switch and treats every window as on, so it
  pauses their monitors without any error: no checks and no alerts while those
  windows run. Any you keep are off again once you return to a newer version.
- **Without migration `0021`:** nothing stops, but that version makes every web
  and port monitor go down after 2 failed checks. A monitor set to 1 alerts one
  check later. A monitor set to 3 or more goes down and alerts sooner. Your
  numbers stay in the database and apply again on a newer version.
- **Without migration `0022`:** that version shows every monitor on its public
  page, also the ones you hid. Turn the page off before you go back, on the main
  Canary and on the backup, and leave both off until both are on a newer version
  again. Your choices stay in the database and apply again then.
- **Without migration `0023`, or without Discord, Slack, ntfy, Gotify, email or
  reminders:** see
  [Going back to an older version](alerts.md#going-back-to-an-older-version).

If two production builds overlap, the slower one can fail with
`UNIQUE constraint failed: d1_migrations.name`. The data stays correct, but if
the newer commit is the one that fails, production stays on the older version
until you retry that build.

**A setting changed in the dashboard can stop the next deploy, or be undone by
it.** Adding a secret there is fine. For a change that `cloudflare.config.ts`
does not have, such as a plain variable, a different cron or `workers.dev`
turned off, it depends on what Cloudflare reports as the Worker's last deploy:

- If that came from the dashboard, `cf deploy` stops with "Aborting the upload
  operation because of conflicts", and the version already deployed keeps
  running. The exceptions are [`HOME_ROUTES`](two-canaries.md#let-the-backup-see-your-home)
  and [`PLACEMENT_REGION`](cloudflare.md#optional-run-the-checks-near-your-database):
  when only the home routes or the placement differ, `npm run deploy:production`
  deploys the new ones. When other settings differ too, it stops and names them.
- Otherwise `cf deploy` does not compare the settings. It sets the cron and
  `workers.dev` back to what the config says, without a warning, so an address
  you turned off can come back.

To keep such a change, make it in `cloudflare.config.ts` too and push it to
`main`; for `workers.dev` that is `workersDev: false` in `worker`, and
`previewUrls: false` if you turned Preview URLs off as well. To drop it, undo it
in the dashboard, then retry the build if it stopped.

All Previews share `canary-preview`, and Previews get no Cron Trigger, so
nothing runs on a schedule there. A migration from a branch stays in the
Preview database even if the branch is never merged. To start the Preview
database afresh, delete `canary-preview` in the dashboard; the next Preview
build creates it again. Writes to it count against the same account-wide D1
quota as production.

## Build token permissions

According to Cloudflare's documentation, the token that Cloudflare creates for
Workers Builds by default has Account Settings Read, Workers Scripts Edit,
Workers KV Storage Edit, Workers R2 Storage Edit, Workers Routes Edit (zone),
User Details Read and Memberships Read. It has no D1 permission, so the
commands above fail at the migration step until you add:

| Scope | Permission | Used for |
|---|---|---|
| Account | **D1 Edit** | Finding and creating the database, applying migrations |

If you set [`HOME_ROUTES`](two-canaries.md#let-the-backup-see-your-home), add
the account permission **Connectivity Directory Bind** too. Without it the
deploy stops with error 10196.

Edit the token under **My Profile** > **API Tokens**, or create one with these
permissions and select it in the build settings.

## Who can run code with the build token

A Preview build runs the branch's own code with the build token: its package
scripts, build configuration and dependencies. That token can change every
Worker and every D1 database in the account, including Canary's production
Worker and data. With Preview builds on, anyone who can push a branch to the
connected repository can use the token, so treat push access as production
access. Keep push access to people you trust with the account, or leave
Preview builds off.

## Preview URLs

A Preview is public by default, and its URL does not reliably stay off the
pull request: treat it as public.

- When a pull request's branch builds, Workers Builds posts a comment on the
  pull request with the build's status, and Cloudflare's bot can post the
  Preview URL there too. Cloudflare's documentation describes no way to turn
  that comment off while Preview builds are on.
- `npm run deploy:preview` keeps the URL out of the build log and the report
  file: it removes the report file that `cf` writes the URL to, so the URL is
  not handed to Workers Builds, and runs `cf previews deploy --quiet`, which
  leaves the result with the URL out of the build log. Find the URL under
  your Worker's **Previews** in the dashboard.
- On `workers.dev` a Preview URL is
  `<branch>-canary.<your-subdomain>.workers.dev`, which anyone who knows your
  production URL can guess. `ALLOWED_CLIENTS` is what keeps visitors out.

## Home addresses in the build log

With [`HOME_ROUTES`](two-canaries.md#let-the-backup-see-your-home) set,
`npm run deploy:production` leaves the lines of `cf deploy` that contain a
home address or a VPC service id out of the log, for the new routes and for
the ones that are live. It does so without `HOME_ROUTES` too. A plain
`cf deploy` prints them.

## Deploy by hand

The same commands work outside Workers Builds with a token in the
environment:

```sh
export CLOUDFLARE_API_TOKEN=...   # a token with the permissions above
npx cf build && npm run deploy:production
npm run deploy:preview
```
