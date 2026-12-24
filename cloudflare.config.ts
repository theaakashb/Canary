import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/cloudflare.ts" with { type: "cf-worker" };
import { parseHomeRoutes } from "./src/home-routes-build.ts";

/**
 * Bindings for the devices listed in the build variable HOME_ROUTES, and the
 * variable that maps their origins to them. Previews never get any.
 */
function homeRouteBindings(isPreview: boolean) {
  const home = isPreview ? null : parseHomeRoutes(process.env.HOME_ROUTES);
  if (home === null) return {};
  return {
    HOME_ROUTES: bindings.json(home.origins),
    ...Object.fromEntries(Object.entries(home.services).map(([name, id]) => [name, bindings.vpcService({ id })])),
  };
}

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
      ...homeRouteBindings(isPreview),
    },
  },
}));
