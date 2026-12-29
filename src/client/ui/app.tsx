// The admin page: who is signed in, the monitors, refreshing, and which
// screen shows.

import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { api, problemText } from "../lib/api.ts";
import { AppController, type AppData } from "../lib/app-state.ts";
import type { Mood } from "../lib/bird.ts";
import { hero } from "../lib/monitor.ts";
import { href, parseRoute, section, type Route } from "../lib/route.ts";
import { currentLocation, ownsLocation, pushRoute, routeTitle } from "../lib/router.ts";
import { adminDisabled, dialogCancelled, dialogSignedIn, type SessionState } from "../lib/session.ts";
import type { ApiCheck, ApiMonitor } from "../lib/types.ts";
import { EditPage } from "./edit.tsx";
import { lazyScreen } from "./lazy.tsx";
import { MonitorsPage } from "./overview.tsx";
import { Bird, Notice } from "./parts.tsx";
import { SignIn, SignInDialog } from "./signin.tsx";

// Screens people open now and then: their code is fetched on the first visit.
const AlertsPage = lazyScreen(() => import("./pages.tsx").then((m) => m.AlertsPage));
const SettingsPage = lazyScreen(() => import("./pages.tsx").then((m) => m.SettingsPage));
const ImportPage = lazyScreen(() => import("./import.tsx").then((m) => m.ImportPage));
const MaintenancePage = lazyScreen(() => import("./maintenance.tsx").then((m) => m.MaintenancePage));

/** About once a minute while the page is visible: well inside the free database limits. */
const REFRESH_MS = 60_000;

export interface Data extends AppData {
  /** Goes up each time someone signs in, so screens can load again what a 401 stopped. */
  signInTick: number;
  now: number;
  /** What an open side page says after a save: it covers the page's own notice. */
  flash?: string;
}

export interface Actions {
  refresh(): Promise<void>;
  navigate(to: string, replace?: boolean): void;
  /** Put a changed monitor into the list at once. */
  put(m: ApiMonitor): void;
  drop(id: string): void;
  /** Check a web or port monitor now and put what the check changed into the list. */
  check(id: string): Promise<ApiCheck>;
  /** A short message at the top of the next screen. */
  say(text: string): void;
  /** Signs out. Returns why it failed, or undefined when signed out. */
  signOut(): Promise<string | undefined>;
  loadInstallation(): void;
  /** The session ended: sign in again over the open form, keeping what was typed. */
  sessionExpired(): void;
}

function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const t = setInterval(tick, 15_000);
    const onVisible = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return now;
}

export function App() {
  const [route, setRoute] = useState<Route>(() => {
    const here = currentLocation();
    return parseRoute(here.pathname, here.search);
  });
  const [, setTick] = useState(0);
  const [signInTick, setSignInTick] = useState(0);
  const [flash, setFlash] = useState<{ text: string; path: string }>();
  const now = useNow();
  // Session state, the epoch its requests belong to, and the monitor list live
  // in the controller: answers from before a sign-out are dropped, a sign-out
  // aborts the request in flight, and a refresh asked for while one runs is queued.
  const controllerRef = useRef<AppController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new AppController({
      monitors: (signal) => api.monitors(signal),
      installation: () => api.installation(),
      check: (id) => api.check(id),
      signOut: () => api.signOut(),
      describe: problemText,
    });
  }
  const controller = controllerRef.current;
  controller.onChange = () => setTick((t) => t + 1);
  controller.setRoute(route);
  const session = controller.model.state;
  const data = controller.data;

  const applySession = useCallback((next: SessionState) => controller.applySession(next), [controller]);
  const refresh = useCallback(() => controller.refresh(), [controller]);
  const loadInstallation = useCallback(() => controller.loadInstallation(), [controller]);

  // Read once now, then about every minute while the page is visible.
  useEffect(() => {
    void refresh();
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      clearInterval(timer);
      timer = setInterval(() => void refresh(), REFRESH_MS);
    };
    const onVisible = () => {
      if (document.hidden) {
        clearInterval(timer);
        timer = undefined;
      } else {
        void refresh();
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  useEffect(() => {
    if (session.auth === "in" && data.installation === undefined) loadInstallation();
  }, [session.auth, data.installation, loadInstallation]);

  const lastPage = useRef(route.page);
  const navigate = useCallback((to: string, replace = false) => {
    setRoute(pushRoute(to, replace));
  }, []);

  useEffect(() => {
    const onPop = () => {
      const here = currentLocation();
      setRoute(parseRoute(here.pathname, here.search));
    };
    // Links inside the page change the screen without loading it again.
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!(a instanceof HTMLAnchorElement) || a.target || a.hasAttribute("download")) return;
      // A link inside the page (#run, #demo) is not a screen of the app.
      if (a.getAttribute("href")?.startsWith("#")) return;
      const url = new URL(a.href);
      if (url.origin !== location.origin || !ownsLocation(url)) return;
      e.preventDefault();
      navigate(url.pathname + url.search);
    };
    addEventListener("popstate", onPop);
    document.addEventListener("click", onClick);
    return () => {
      removeEventListener("popstate", onPop);
      document.removeEventListener("click", onClick);
    };
  }, [navigate]);

  // A new screen: say so to screen readers by moving focus to its title.
  useEffect(() => {
    if (lastPage.current !== route.page) {
      lastPage.current = route.page;
      document.getElementById("main-title")?.focus();
      scrollTo(0, 0);
    }
  }, [route]);

  const actions: Actions = {
    refresh,
    navigate,
    put: (m) => controller.put(m),
    drop: (id) => controller.drop(id),
    check: (id) => controller.check(id),
    // Shown on the screen that is open now, and forgotten when it changes.
    say: (text) => setFlash(text ? { text, path: currentLocation().pathname } : undefined),
    signOut: async () => {
      // A failed sign-out stays signed in and on the page, with the reason.
      const failed = await controller.signOut();
      if (failed) return failed;
      navigate("/", true);
      return undefined;
    },
    loadInstallation,
    sessionExpired: () => controller.sessionExpired(),
  };

  useEffect(() => {
    const titles: Record<Route["page"], string> = {
      monitors: "Monitors",
      add: "Add monitor",
      edit: "Edit monitor",
      alerts: "Alerts",
      settings: "Settings",
      import: "Import from Uptime Kuma",
      maintenance: "Maintenance",
      "maintenance-new": "New window",
      "maintenance-edit": "Edit window",
      missing: "Not found",
    };
    const title = session.auth === "out" || session.auth === "unset" ? "Sign in · Canary" : `${titles[route.page]} · Canary`;
    document.title = routeTitle(title);
  }, [route, session.auth]);

  if (session.auth === "out" || session.auth === "unset") {
    return (
      <SignIn
        unset={session.auth === "unset"}
        onIn={() => {
          setSignInTick((t) => t + 1);
          void refresh();
        }}
      />
    );
  }

  const said = flash && flash.path === currentLocation().pathname ? flash.text : undefined;
  const inSide = route.page === "monitors" && route.open !== undefined && !!data.monitors?.length;
  const full: Data = { ...data, signInTick, now, flash: inSide ? said : undefined };
  const mood = route.page === "monitors" && data.monitors?.length && !data.error ? hero(data.monitors, now).mood : "healthy";
  const narrow = route.page === "add" || route.page === "edit" || route.page === "settings" || route.page === "maintenance-new" || route.page === "maintenance-edit";
  return (
    <div class="cn-page">
      <Header here={section(route)} mood={mood} />
      <main class={`cn-stack${narrow ? " cn-narrow" : ""}`}>
        <div class="cn-live" role="status">{said && !inSide ? <Notice lead={said} /> : null}</div>
        <Screen route={route} data={full} actions={actions} />
      </main>
      {session.expired && session.auth === "in" ? (
        <SignInDialog
          onClose={() => applySession(dialogCancelled(controller.model.state))}
          onUnset={() => applySession(adminDisabled())}
          onIn={() => {
            applySession(dialogSignedIn());
            setSignInTick((t) => t + 1);
            void refresh();
          }}
        />
      ) : null}
    </div>
  );
}


function Screen({ route, data, actions }: { route: Route; data: Data; actions: Actions }) {
  if (!data.monitors) return <Waiting data={data} actions={actions} />;
  switch (route.page) {
    case "monitors":
      return <MonitorsPage data={data} actions={actions} open={route.open} />;
    case "add":
      return <EditPage key={`add-${route.kind}`} data={data} actions={actions} kind={route.kind} />;
    case "edit": {
      const m = data.monitors.find((x) => x.id === route.id);
      if (!m) return <Missing what="This monitor does not exist, or it was deleted." />;
      return <EditPage key={`edit-${m.id}`} data={data} actions={actions} existing={m} kind={m.type} />;
    }
    case "alerts":
      return <AlertsPage data={data} actions={actions} />;
    case "settings":
      return <SettingsPage data={data} actions={actions} />;
    case "import":
      return <ImportPage data={data} actions={actions} />;
    // Separate keys, so the list reads the windows again after a save, a delete or End now.
    case "maintenance":
      return <MaintenancePage key="maintenance-list" data={data} actions={actions} />;
    case "maintenance-new":
      return <MaintenancePage key="maintenance-new" data={data} actions={actions} kind="new" />;
    case "maintenance-edit":
      return <MaintenancePage key={`maintenance-edit-${route.id}`} data={data} actions={actions} kind="edit" id={route.id} />;
    case "missing":
      return <Missing what="There is no page at this address." />;
  }
}

/** The top of a page that has no monitors to show yet: loading, lost contact or an error. */
export function Top({ mood, label, title, lead, side }: { mood: Mood; label?: string; title: string; lead: string; side?: ComponentChildren }) {
  return (
    <section class="cn-hero" aria-labelledby="main-title">
      <div class="cn-hero-bird">
        <Bird mood={mood} label={label} />
      </div>
      <div class="cn-hero-text">
        <h1 class="cn-headline" id="main-title" tabIndex={-1}>
          {title}
        </h1>
        <p class="cn-lead">{lead}</p>
      </div>
      {side ? <div class="cn-hero-side">{side}</div> : null}
    </section>
  );
}

function Waiting({ data, actions }: { data: Data; actions: Actions }) {
  const e = data.error;
  const again = (
    <button type="button" class="cn-btn cn-btn-outline" onClick={() => void actions.refresh()}>
      Try again
    </button>
  );
  if (!e) return <Top mood="nodata" label="Grey outline of a canary: loading" title="Loading" lead="Asking Canary for the latest checks." />;
  if (e.status === 0) return <Top mood="nodata" label="Grey outline of a canary: lost contact" title="Lost contact" lead="This page cannot reach Canary. Check the connection, then try again." side={again} />;
  return (
    <Top
      mood="nodata"
      label="Grey outline of a canary: Canary has a problem"
      title="Canary has a problem"
      lead={`Canary answered ${e.status}: ${e.message}. Try again in a minute. If it stays like this, look at the server's log.`}
      side={again}
    />
  );
}

function Missing({ what }: { what: string }) {
  return (
    <div class="cn-pagehead">
      <div>
        <h1 class="cn-title" id="main-title" tabIndex={-1}>
          Not found
        </h1>
        <p class="cn-lead">
          {what} <a href="/">Back to the monitors</a>
        </p>
      </div>
    </div>
  );
}

function Header({ here, mood }: { here?: string; mood: "healthy" | "degraded" | "down" | "nodata" | "resting" }) {
  const links: [string, string][] = [["monitors", "Monitors"], ["maintenance", "Maintenance"], ["alerts", "Alerts"], ["settings", "Settings"]];
  return (
    <header class="cn-head">
      <a class="cn-brand" href="/">
        <Bird mood={mood} mini label={false} />
        Canary
      </a>
      <nav class="cn-nav" aria-label="Main">
        {links.map(([key, word]) => (
          <a key={key} href={key === "monitors" ? "/" : `/${key}`} aria-current={here === key ? "page" : undefined}>
            {word}
          </a>
        ))}
        <a class="cn-btn cn-btn-primary" href={href({ page: "add", kind: "pull" })}>
          <Bird mood="healthy" mini label={false} />
          Add monitor
        </a>
      </nav>
    </header>
  );
}

