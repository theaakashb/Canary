// The public page: the real dashboard mounted on the stand-in API, with the
// guided tour around it. Every address is relative and the demo's route lives
// in the hash, so the page works at the root of any domain or in a folder.

import { render } from "preact";
import "../src/client/styles/canary.css";
import { draw, type Mood } from "../src/client/lib/bird.ts";
import "./site.css";
import { setRequest } from "../src/client/lib/api.ts";
import { applyTheme, followDevice } from "../src/client/lib/prefs.ts";
import { currentLocation, pushLocation, setRouter, type RouteLocation } from "../src/client/lib/router.ts";
import { App } from "../src/client/ui/app.tsx";
import { boardOnly, fromHashString, hashHref, initialHash } from "./demo-route.ts";
import { createStandin } from "./standin.ts";
import { createTour } from "./tour.ts";

// The theme follows the device, or ?theme=dark|light for pictures and links.
applyTheme();
followDevice();
try {
  const theme = new URLSearchParams(location.search).get("theme");
  if (theme === "dark" || theme === "light") applyTheme(theme);
} catch {
  // No query string is fine.
}

// The demo's router: the dashboard's addresses live in the hash. The page keeps its own tab title.
const PAGE_TITLE = document.title;
const baseDir = location.pathname.endsWith("/") ? location.pathname : location.pathname.replace(/[^/]*$/, "");
const APP_PATH = /^\/(?:monitors\/[^/]+(?:\/edit)?|add|alerts|settings|maintenance(?:\/new|\/[^/]+\/edit)?)?$/;

function parseTarget(to: string): RouteLocation {
  const url = new URL(to, "https://demo.invalid");
  return { pathname: url.pathname, search: url.search };
}

function fromHash(): RouteLocation | null {
  return fromHashString(location.hash);
}

function initialLocation(): RouteLocation {
  const hash = fromHash();
  if (hash) return boardOnly(hash);
  // A reload or shared link at /settings and the like, served the page by the host.
  const relative = `/${location.pathname.slice(baseDir.length)}`;
  if (relative !== "/" && APP_PATH.test(relative)) return boardOnly({ pathname: relative, search: location.search });
  return { pathname: "/", search: "" };
}

let last = initialLocation();
// Give the first screen a hash address, so the first press of Back leaves it.
const firstHash = initialHash(last, location.hash);
if (firstHash !== null) history.replaceState(null, "", firstHash);
setRouter({
  current() {
    const hash = fromHash();
    if (hash) {
      last = boardOnly(hash);
      return last;
    }
    // A plain anchor (#demo, #run) is not a screen: the board shows.
    if (location.hash && location.hash !== "#") {
      last = { pathname: "/", search: "" };
      return last;
    }
    return last;
  },
  push(to, replace) {
    last = boardOnly(parseTarget(to));
    const target = `#${last.pathname}${last.search}`;
    if (replace) history.replaceState(null, "", target);
    else history.pushState(null, "", target);
  },
  owns(url) {
    return url.origin === location.origin && !url.pathname.startsWith("/api");
  },
  title() {
    return PAGE_TITLE;
  },
  notice(surface, detail) {
    if (surface === "side") return `The demo sends nothing. The real Canary would send a test through ${detail.channel} now.`;
    if (surface === "alerts") return `The demo sends nothing. The real Canary would send a test for ${detail.name} now.`;
    return "The demo sends nothing. The real Canary would send a test alert now.";
  },
});

/** Move the dashboard to a screen from outside it (the tour does). */
function go(to: string, replace = false): void {
  pushLocation(to, replace);
  dispatchEvent(new PopStateEvent("popstate"));
}

// The small birds in the page's own words are drawn by the dashboard's own code.
function drawBirds(root: ParentNode): void {
  const NS = "http://www.w3.org/2000/svg";
  for (const host of root.querySelectorAll<HTMLElement>("[data-bird]")) {
    if (host.querySelector("svg")) continue;
    const mood = (host.dataset.bird ?? "healthy") as Mood;
    const d = draw(mood, true, 0);
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", `cn-bird cn-${mood}`);
    svg.setAttribute("viewBox", d.box);
    svg.setAttribute("aria-hidden", "true");
    const path = (cls: string, data: string) => {
      if (!data) return;
      const p = document.createElementNS(NS, "path");
      p.setAttribute("class", cls);
      p.setAttribute("d", data);
      svg.append(p);
    };
    path("cn-perch", d.perch);
    path("cn-body", d.body);
    path("cn-wing", d.wing);
    path("cn-beak", d.beak);
    host.append(svg);
  }
}
drawBirds(document);

/** Links inside the demo carry a hash address, so a new tab or ctrl-click opens the same screen. */
function hashLinks(root: ParentNode): void {
  for (const a of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const next = hashHref(a.getAttribute("href") ?? "", location.origin);
    if (next !== null && a.getAttribute("href") !== next) a.setAttribute("href", next);
  }
}

const app = document.querySelector<HTMLElement>("[data-app]")!;
const guide = document.querySelector<HTMLElement>("[data-guide]")!;
const demo = document.querySelector<HTMLElement>(".st-demo")!;

const standin = createStandin();
setRequest(standin.request);
render(<App />, app);
hashLinks(app);
new MutationObserver(() => hashLinks(app)).observe(app, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["href"],
});
standin.start();

createTour(standin, {
  app,
  guide,
  demo,
  location: currentLocation,
  go,
  refresh() {
    // The dashboard reads the monitors again when the tab becomes visible.
    if (!document.hidden) document.dispatchEvent(new Event("visibilitychange"));
  },
});
