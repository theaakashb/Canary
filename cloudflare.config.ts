import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/cloudflare.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "canary",
    compatibilityDate: "2026-12-22",
    entrypoint,
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
    assets: {
      notFoundHandling: "single-page-application",
      // Every request, assets included, passes the network gate first.
      runWorkerFirst: true,
    },
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({ name: "canary" }),
      ALLOWED_CLIENTS: bindings.secret(),
      ADMIN_TOKEN: bindings.secret(),
    },
  },
});
