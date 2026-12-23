# Configuration

Every setting Canary has today. Settings are few while the project is a
skeleton; each new feature adds its settings here.

| Setting | Where | Default | What it does |
|---|---|---|---|
| `PORT` | Environment variable, Node target and Docker | `3000` | Port the Node server listens on. |
| Worker name | `cloudflare.config.ts`, `worker.name` | `canary` | Name of the Cloudflare Worker. |
| Compatibility date | `cloudflare.config.ts`, `worker.compatibilityDate` | `2026-12-22` | Compatibility date the Worker runs with. |
| Cron trigger | `cloudflare.config.ts`, `worker.triggers` | `* * * * *` | How often the Worker runs its scheduled checks. |
| D1 binding | `cloudflare.config.ts`, `worker.env.DB` | Database `canary`, bound as `DB` | D1 database the Worker uses. |
| Static assets | `cloudflare.config.ts`, `worker.assets` | SPA fallback; `/api/*` runs the Worker first | How the Worker serves the page and the API. |

Not set yet: Canary has no admin token, no monitor options and no notification
settings. Those arrive with their features, and their guides will document
them.
