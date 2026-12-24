// Home routes: devices the Canary on Cloudflare reaches through Workers VPC
// services. `cloudflare.config.ts` turns the build variable HOME_ROUTES into
// one binding per device, one for the tunnel check, and a plain variable that
// maps each origin to its binding. Without it, and on Docker, there are none.

import type { FetchLike } from "./scheduler/http-check.ts";

/** The binding of the tunnel check. */
const CHECK_BINDING = "HOME_CHECK";

export interface HomeRoutes {
  /** By exact origin; null when the binding is missing. */
  routes: ReadonlyMap<string, FetchLike | null>;
  check: FetchLike | null;
}

/**
 * Parse the build variable. Errors stop the build, whose log other people may
 * read, so they name an entry by its number and never quote it.
 */
export function parseHomeRoutes(raw: string | undefined): { services: Record<string, string>; origins: Record<string, string> } | null {
  if (raw === undefined || raw.trim() === "") return null;
  const fail = (message: string): never => {
    throw new Error(`HOME_ROUTES ${message}. See docs/two-canaries.md.`);
  };
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    // The parser's own message quotes the text.
    return fail("is not valid JSON");
  }
  if (!Array.isArray(list)) return fail("must be a JSON list");
  const services: Record<string, string> = {};
  const origins: Record<string, string> = {};
  for (const [index, entry] of (list as unknown[]).entries()) {
    const where = `entry ${index + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return fail(`${where} must be an object`);
    const { origin, service, check, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length > 0) return fail(`${where} has a field other than origin, service and check`);
    if (typeof service !== "string" || !/^[\w-]+$/.test(service)) return fail(`${where} needs the id of a VPC service in "service"`);
    if (check !== undefined) {
      if (check !== true || origin !== undefined) return fail(`${where} must have either "origin" or "check": true`);
      if (services[CHECK_BINDING] !== undefined) return fail(`${where} is a second tunnel check; only one is allowed`);
      services[CHECK_BINDING] = service;
      continue;
    }
    const url = typeof origin === "string" && URL.canParse(origin) ? new URL(origin) : null;
    if (url === null || !/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`) {
      return fail(`${where} needs an "origin" with http or https, a host and an optional port, and nothing after it`);
    }
    if (Object.hasOwn(origins, url.origin)) return fail(`${where} repeats the origin of an earlier entry`);
    const binding = `HOME_ROUTE_${index + 1}`;
    services[binding] = service;
    origins[url.origin] = binding;
  }
  if (services[CHECK_BINDING] === undefined) return fail('has no tunnel check: add {"check": true, "service": "<id>"}');
  if (Object.keys(origins).length === 0) return fail("lists no device");
  return { services, origins };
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
    return typeof binding?.fetch === "function" ? (input, init) => binding.fetch!(input, init) : null;
  };
  return { routes: new Map(bindings.map(([origin, name]) => [origin, fetcher(name)])), check: fetcher(CHECK_BINDING) };
}
