// Where the admin page reads and writes its route. The app uses the browser's
// own address and history; the public demo keeps its route in the hash so a
// reload or a shared link works at any path.

export interface RouteLocation {
  pathname: string;
  search: string;
}

export interface Router {
  current(): RouteLocation;
  push(to: string, replace: boolean): void;
  /** Whether a link with this resolved address belongs to the page. */
  owns(url: URL): boolean;
}

const browser: Router = {
  current: () => ({ pathname: location.pathname, search: location.search }),
  push: (to, replace) => {
    if (replace) history.replaceState(null, "", to);
    else history.pushState(null, "", to);
  },
  owns: (url) => !url.pathname.startsWith("/status") && !url.pathname.startsWith("/api"),
};

let router: Router = browser;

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
