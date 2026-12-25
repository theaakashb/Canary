// Home routes: devices the Canary on Cloudflare reaches through Workers VPC
// services. `cloudflare.config.ts` turns the build variable HOME_ROUTES into
// one binding per device, one for the tunnel check, and a plain variable that
// maps each origin to its binding. Without it, and on Docker, there are none.

import type { FetchLike } from "./scheduler/http-check.ts";
import { countingFetch } from "./scheduler/worker-fetch.ts";

/** The binding of the tunnel check, named in src/home-routes-build.ts. */
const CHECK_BINDING = "HOME_CHECK";

export interface HomeRoutes {
  /** By exact origin; null when the binding is missing. */
  routes: ReadonlyMap<string, FetchLike | null>;
  check: FetchLike | null;
}

/** The origins the deployed variable maps to bindings; empty when there is none or it is not usable. */
function routeBindings(env: { HOME_ROUTES?: unknown }): [string, unknown][] {
  const map = env.HOME_ROUTES;
  return typeof map === "object" && map !== null ? Object.entries(map) : [];
}

export function homeRouteOrigins(env: { HOME_ROUTES?: unknown }): string[] {
  return routeBindings(env).map(([origin]) => origin);
}

/** The routes this Worker is bound to, or undefined when it has none. */
export function homeRoutes(env: object): HomeRoutes | undefined {
  const bindings = routeBindings(env);
  if (bindings.length === 0) return undefined;
  const fetcher = (name: unknown): FetchLike | null => {
    const binding = (env as Record<string, unknown>)[String(name)] as { fetch?: FetchLike } | undefined;
    return typeof binding?.fetch === "function" ? countingFetch((input, init) => binding.fetch!(input, init)) : null;
  };
  return { routes: new Map(bindings.map(([origin, name]) => [origin, fetcher(name)])), check: fetcher(CHECK_BINDING) };
}
