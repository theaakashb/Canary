// Where the admin page reads and writes its route. The app uses the browser's
// own address and history; the public demo keeps its route in the hash so a
// reload or a shared link works at any path.

import { parseRoute, type Route } from "./route.ts";

export interface RouteLocation {
  pathname: string;
  search: string;
}

export interface Router {
  current(): RouteLocation;
  push(to: string, replace: boolean): void;
  /** Whether a link with this resolved address belongs to the page. */
  owns(url: URL): boolean;
  /** The tab title for a screen; absent keeps the page's own title. */
  title?(defaultTitle: string): string;
  /** A test-alert notice; absent keeps the app's own words. */
  notice?(surface: "side" | "alerts" | "edit", detail: { channel?: string; name?: string }, fallback: string): string;
}

interface BrowserGlobals {
  location: { pathname: string; search: string };
  history: {
    pushState(data: unknown, unused: string, url?: string | URL | null): void;
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  };
}

function browserGlobals(): BrowserGlobals {
  return globalThis as unknown as BrowserGlobals;
}

export const browserRouter: Router = {
  current: () => {
    const here = browserGlobals().location;
    return { pathname: here.pathname, search: here.search };
  },
  push: (to, replace) => {
    const history = browserGlobals().history;
    if (replace) history.replaceState(null, "", to);
    else history.pushState(null, "", to);
  },
  owns: (url) => !url.pathname.startsWith("/status") && !url.pathname.startsWith("/api"),
};

let router: Router = browserRouter;

/** Use another router (the demo does). The app never calls this. */
export function setRouter(next: Router): void {
  router = next;
}

export function currentLocation(): RouteLocation {
  return router.current();
}

export function pushLocation(to: string, replace = false): void {
  router.push(to, replace);
}

export function ownsLocation(url: URL): boolean {
  return router.owns(url);
}

export function routeTitle(defaultTitle: string): string {
  return router.title ? router.title(defaultTitle) : defaultTitle;
}

export function routeNotice(
  surface: "side" | "alerts" | "edit",
  detail: { channel?: string; name?: string },
  fallback: string,
): string {
  return router.notice ? router.notice(surface, detail, fallback) : fallback;
}

/** Move to a screen and read the route the router kept for it. */
export function pushRoute(to: string, replace = false): Route {
  pushLocation(to, replace);
  const here = currentLocation();
  return parseRoute(here.pathname, here.search);
}
