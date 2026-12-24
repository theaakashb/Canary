// The build's side of home routes (see src/home-routes.ts). Kept apart from
// the Worker's: `cf dev` refuses to load a file into the Worker that
// `cloudflare.config.ts` imports too.

/** The binding of the tunnel check, read by src/home-routes.ts. */
const CHECK_BINDING = "HOME_CHECK";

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
