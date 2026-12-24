// The demo's address rules, apart from the browser: where a hash leads and how
// links inside the demo carry their hash address.

import type { RouteLocation } from "../src/client/lib/router.ts";

/** The demo has no import page: its address, with any trailing slashes, leads back to the board. */
export function boardOnly(loc: RouteLocation): RouteLocation {
  return loc.pathname.replace(/\/+$/, "") === "/import" ? { pathname: "/", search: "" } : loc;
}

/** The hash to write when the page opens without a route hash, so the first Back leaves the first screen. */
export function initialHash(loc: RouteLocation, hash: string): string | null {
  return hash.startsWith("#/") ? null : `#${loc.pathname}${loc.search}`;
}

export function fromHashString(hash: string): RouteLocation | null {
  if (!hash.startsWith("#/")) return null;
  const rest = hash.slice(1);
  const q = rest.indexOf("?");
  return q >= 0 ? { pathname: rest.slice(0, q), search: rest.slice(q) } : { pathname: rest, search: "" };
}

/** The hash address for an in-page link, or null when the link is not a screen of the demo. */
export function hashHref(href: string, origin: string): string | null {
  if (!href || href.startsWith("#")) return null;
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  if (url.pathname.startsWith("/api") || url.pathname.startsWith("/status")) return null;
  // The importer stays hidden: its link keeps the address the CSS hides.
  if (url.pathname.replace(/\/+$/, "") === "/import") return null;
  return `#${url.pathname}${url.search}`;
}
