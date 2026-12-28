import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/cloudflare.ts" with { type: "cf-worker" };
import { parseHomeRoutes } from "./src/home-routes-build.ts";

/** A renamed Worker must also call itself by its new name, so there is one place for it. */
const WORKER = { name: "canary" } as const;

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

/**
 * The cloud region the build variable PLACEMENT_REGION names. The Worker then
 * runs near it, and the cron job calls the Worker itself, because Cloudflare
 * places only `fetch()` calls (see src/placed-tick.ts). Previews have no cron
 * job and are never placed.
 */
function placement(isPreview: boolean) {
  const region = isPreview ? "" : (process.env.PLACEMENT_REGION ?? "").trim();
  if (region === "") return null;
  if (!/^(aws|gcp|azure):[a-z0-9-]+$/.test(region)) {
    throw new Error("PLACEMENT_REGION must be a cloud region such as aws:us-east-1. See docs/configuration.md.");
  }
  return {
    config: { placement: { region } },
    // This Worker itself, and its name to sign the calls with.
    env: { SELF: bindings.worker({ worker: WORKER.name }), SELF_NAME: bindings.text(WORKER.name) },
  };
}

export default defineConfig(({ isPreview }) => ({
  worker: {
    ...WORKER,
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
    ...placement(isPreview)?.config,
    env: {
      ASSETS: bindings.assets(),
      // Worker Previews never touch production data. scripts/workers-builds.ts
      // reads this name from the Build Output and migrates that database.
      DB: bindings.d1({ name: isPreview ? "canary-preview" : "canary" }),
      ALLOWED_CLIENTS: bindings.secret(),
      ADMIN_TOKEN: bindings.secret(),
      ...homeRouteBindings(isPreview),
      ...placement(isPreview)?.env,
    },
  },
}));
