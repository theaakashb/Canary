# Deploying to Cloudflare from GitHub

Cloudflare Workers Builds can deploy Canary from your own fork: every push to
`main` deploys production, and every push to another branch can deploy a
[Worker Preview](https://developers.cloudflare.com/workers/previews/) of that
branch. Both apply the database migrations before they deploy.

## Connect your fork

1. Fork this repository on GitHub.
2. In the Cloudflare dashboard, go to **Workers & Pages**, create an
   application and import your fork's repository. The Worker name must be
   `canary`, the name in `cloudflare.config.ts`.
3. Under **Settings** > **Build**, set:

   | Setting | Value |
   |---|---|
   | Production branch | `main` |
   | Build command | `npx cf build` |
   | Deploy command | `npm run deploy:production` |
   | Preview command | `npm run deploy:preview` |
   | API token | One with the permissions below |

   Previews need no build command: `npm run deploy:preview` builds by itself.
   Workers Builds installs the dependencies itself. Turn on **Enable Preview
   Builds** under **Branch control** only if you want Previews; read
   [Who can run code with the build token](#who-can-run-code-with-the-build-token)
   first.
4. Set `ALLOWED_CLIENTS` for production under **Settings** > **Variables and
   secrets** before the first production build, as described in
   [Access](access.md). It is a required secret: while the Worker does not
   have it, the deploy stops with "The following required secrets have not
   been set".
5. Set `ADMIN_TOKEN` for production the same way, before the first production
   build that includes the admin API: at least 32 characters, no whitespace.
   It is also a required secret: `cf`'s `bindings.secret()` has no optional
   form, so while the Worker does not have it every production deploy stops
   with the same "required secrets have not been set" error, even though
   Canary itself only disables the admin API without it. To run without the
   admin API you must still set a value; a long random token you keep nowhere
   leaves the API unusable.
6. For Previews, set `ALLOWED_CLIENTS` again under **Settings** > **Variables
   and secrets** > **Previews Base**. Previews do not inherit production
   secrets: without it, a Preview refuses every visitor, as production does.
   A change to the Previews Base reaches only Previews created after it.
   Set `ADMIN_TOKEN` there too, with a value different from production's: a
   Preview upload needs every required secret.

## What the commands do

- `npm run deploy:production` runs after the build command. It checks that the
  build is a production build, finds the D1 database the build binds
  (`canary`), creates it if it does not exist yet, applies the files in
  `migrations/` that it has not applied before, checks that all of them are
  recorded as applied, writes the database's ID into the build and deploys
  it with `cf deploy --prebuilt`.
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

If two production builds overlap, the slower one can fail with
`UNIQUE constraint failed: d1_migrations.name`. The data stays correct, but if
the newer commit is the one that fails, production stays on the older version
until you retry that build.

All Previews share `canary-preview`, and Previews get no Cron Trigger, so
nothing runs on a schedule there. A migration from a branch stays in the
Preview database even if the branch is never merged. To start the Preview
database afresh, delete `canary-preview` in the dashboard; the next Preview
build creates it again. Writes to it count against the same account-wide D1
quota as production.

## Build token permissions

The token that Cloudflare creates for Workers Builds by default has, according
to Cloudflare's documentation, Account Settings Read, Workers Scripts Edit,
Workers KV Storage Edit, Workers R2 Storage Edit, Workers Routes Edit (zone),
User Details Read and Memberships Read. It has no D1 permission, so the
commands above fail at the migration step until you add:

| Scope | Permission | Used for |
|---|---|---|
| Account | **D1 Edit** | Finding and creating the database, applying migrations |

Edit the token under **My Profile** > **API Tokens**, or create one with these
permissions and select it in the build settings.

## Who can run code with the build token

A Preview build runs the branch's own code: its package scripts, build
configuration and dependencies, with the build token. That token can change
every Worker and every D1 database in the account, including Canary's
production Worker and data. With Preview builds on, anyone who can push a
branch to the connected repository can use the token, so treat push access as
production access. Keep push access to people you trust with the account, or
leave Preview builds off.

## Preview URLs

A Preview is public by default. When a pull request's branch builds, Workers
Builds posts a comment on the pull request with the build's status, and
Cloudflare's bot can post the Preview URL there too. The URL does not reliably
stay off the pull request: treat it as public.

`npm run deploy:preview` does not hand the Preview URL to Workers Builds (it
removes the report file that `cf` writes it to), and runs
`cf previews deploy --quiet`, which leaves the result with the URL out of the
build log. That keeps the URL out of the build log and the report file, but not
off the pull request. Find the URL under your Worker's **Previews** in the
dashboard.

Cloudflare's documentation describes no way to turn the comment off while
Preview builds are on. On `workers.dev` a Preview URL is
`<branch>-canary.<your-subdomain>.workers.dev`, which anyone who knows your
production URL can guess. `ALLOWED_CLIENTS` is what keeps visitors out.

## Deploy by hand

The same commands work outside Workers Builds with a token in the
environment:

```sh
export CLOUDFLARE_API_TOKEN=...   # a token with the permissions above
npx cf build && npm run deploy:production
npm run deploy:preview
```
