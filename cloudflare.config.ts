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
      runWorkerFirst: ["/api/*"],
    },
    env: {
      DB: bindings.d1({ name: "canary" }),
    },
  },
});
