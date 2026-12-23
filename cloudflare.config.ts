import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/cloudflare.ts" with { type: "cf-worker" };

export default defineConfig(({ isPreview }) => ({
  worker: {
    name: "canary",
    compatibilityDate: "2026-12-22",
    entrypoint,
    // Previews get no Cron Trigger (cf previews deploy refuses one), so a
    // Preview never runs scheduled checks.
    triggers: isPreview ? [] : [triggers.scheduled({ schedule: "* * * * *" })],
    assets: {
      notFoundHandling: "single-page-application",
      // Every request, assets included, passes the network gate first.
      runWorkerFirst: true,
    },
    env: {
      ASSETS: bindings.assets(),
      // Worker Previews never touch production data. scripts/workers-builds.ts
      // reads this name from the Build Output and migrates that database.
      DB: bindings.d1({ name: isPreview ? "canary-preview" : "canary" }),
      ALLOWED_CLIENTS: bindings.secret(),
      ADMIN_TOKEN: bindings.secret(),
    },
  },
}));
