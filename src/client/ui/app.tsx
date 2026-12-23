// The admin page: who is signed in, the monitors, refreshing, and which
// screen shows.

import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, problemText } from "../lib/api.ts";
import type { Mood } from "../lib/bird.ts";
import { hero } from "../lib/monitor.ts";
import { href, parseRoute, section, type Route } from "../lib/route.ts";
import {
  INITIAL_MODEL,
  INITIAL_SESSION,
  actionExpired,
  adminDisabled,
  answerAccepted,
  applySessionState,
  dialogCancelled,
  dialogSignedIn,
  refreshSucceeded,
  refreshUnauthorized,
  signOutWith,
  signedOut,
  type SessionModel,
  type SessionState,
} from "../lib/session.ts";
import type { ApiInstallation, ApiMonitor } from "../lib/types.ts";
import { AlertsPage, SettingsPage } from "./pages.tsx";
import { EditPage } from "./edit.tsx";
import { MaintenancePage } from "./maintenance.tsx";
import { MonitorsPage } from "./overview.tsx";
import { Bird, Notice } from "./parts.tsx";
import { SignIn, SignInDialog } from "./signin.tsx";

/** About once a minute while the page is visible: well inside the free database limits. */
const REFRESH_MS = 60_000;

export interface Data {
  monitors?: ApiMonitor[];
  /** When the monitors were last read. */
  updatedAt?: number;
  /** The last read failed: lost contact (status 0) or a server error. */
  error?: ApiError;
  /** Facts and limits; null when this Canary does not report them. */
  installation?: ApiInstallation | null;
  /** Goes up each time someone signs in, so screens can load again what a 401 stopped. */
  signInTick: number;
  now: number;
}

export interface Actions {
  refresh(): Promise<void>;
  navigate(to: string, replace?: boolean): void;
  /** Put a changed monitor into the list at once. */
  put(m: ApiMonitor): void;
  drop(id: string): void;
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
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function App() {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.pathname, location.search));
  const [session, setSession] = useState<SessionState>(INITIAL_SESSION);
  const [data, setData] = useState<Omit<Data, "now" | "signInTick">>({});
  const [signInTick, setSignInTick] = useState(0);
  const [flash, setFlash] = useState<{ text: string; path: string }>();
  const busy = useRef(false);
  const queued = useRef(false);
  const now = useNow();
  const routeRef = useRef(route);
  routeRef.current = route;
  // Session state and the epoch its requests belong to: answers from before a
  // sign-out are dropped, so private data never comes back on screen.
  const modelRef = useRef<SessionModel>(INITIAL_MODEL);

  const applySession = useCallback((next: SessionState) => {
    const { model, cleared } = applySessionState(modelRef.current, next);
    modelRef.current = model;
    if (cleared) setData({});
    setSession(next);
  }, []);

  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const refresh = useCallback(async () => {
    // A refresh asked for while one is running (for example right after signing in again,
    // while a slow answer from before is still on its way) runs as soon as it finishes.
    if (busy.current) {
      queued.current = true;
      return;
    }
    busy.current = true;
    const startedAt = modelRef.current.epoch;
    try {
      const monitors = await api.monitors();
      // A slow answer that arrives after signing out must never bring the list back.
      if (!answerAccepted(modelRef.current, startedAt)) return;
      applySession(refreshSucceeded());
      setData((d) => ({ ...d, monitors, updatedAt: Date.now(), error: undefined }));
    } catch (error) {
      if (!answerAccepted(modelRef.current, startedAt)) return;
      if (error instanceof ApiError && error.status === 401) {
        // A refresh never replaces an open form: sign in again in a dialog over
        // it. On any address opened or reloaded while signed out, show the sign-in page.
        applySession(refreshUnauthorized(modelRef.current.state, routeRef.current));
      } else if (error instanceof ApiError && error.code === "admin_disabled") applySession(adminDisabled());
      else setData((d) => ({ ...d, error: error instanceof ApiError ? error : new ApiError(0, "offline", String(error)) }));
    } finally {
      busy.current = false;
      if (queued.current) {
        queued.current = false;
        void refreshRef.current();
      }
    }
  }, [applySession]);
  refreshRef.current = refresh;

  const loadInstallation = useCallback(() => {
    const startedAt = modelRef.current.epoch;
    api.installation().then(
      (installation) => {
        if (answerAccepted(modelRef.current, startedAt)) setData((d) => ({ ...d, installation }));
      },
      (error: unknown) => {
        // An older Canary has no such route: leave its parts out.
        if (error instanceof ApiError && error.status === 404 && answerAccepted(modelRef.current, startedAt)) setData((d) => ({ ...d, installation: null }));
      },
    );
  }, []);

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
    if (replace) history.replaceState(null, "", to);
    else history.pushState(null, "", to);
    const url = new URL(to, location.href);
    setRoute(parseRoute(url.pathname, url.search));
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(parseRoute(location.pathname, location.search));
    // Links inside the page change the screen without loading it again.
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!(a instanceof HTMLAnchorElement) || a.target || a.hasAttribute("download")) return;
      const url = new URL(a.href);
      if (url.origin !== location.origin || url.pathname.startsWith("/status") || url.pathname.startsWith("/api")) return;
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
    put: (m) => setData((d) => ({ ...d, monitors: d.monitors?.some((x) => x.id === m.id) ? d.monitors.map((x) => (x.id === m.id ? m : x)) : [...(d.monitors ?? []), m] })),
    drop: (id) => setData((d) => ({ ...d, monitors: d.monitors?.filter((x) => x.id !== id) })),
    // Shown on the screen that is open now, and forgotten when it changes.
    say: (text) => setFlash({ text, path: location.pathname }),
    signOut: async () => {
      // A failed sign-out stays signed in and on the page, with the reason.
      const failed = await signOutWith(() => api.signOut(), problemText);
      if (failed) return failed;
      applySession(signedOut());
      navigate("/", true);
      return undefined;
    },
    loadInstallation,
    sessionExpired: () => applySession(actionExpired(modelRef.current.state)),
  };

  useEffect(() => {
    const titles: Record<Route["page"], string> = {
      monitors: "Monitors",
      add: "Add monitor",
      edit: "Edit monitor",
      alerts: "Alerts",
      settings: "Settings",
      maintenance: "Maintenance",
      "maintenance-new": "New window",
      "maintenance-edit": "Edit window",
      missing: "Not found",
    };
    document.title = session.auth === "out" || session.auth === "unset" ? "Sign in · Canary" : `${titles[route.page]} · Canary`;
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

  const full: Data = { ...data, signInTick, now };
  const mood = route.page === "monitors" && data.monitors?.length && !data.error ? hero(data.monitors, now).mood : "healthy";
  const narrow = route.page === "add" || route.page === "edit" || route.page === "settings" || route.page === "maintenance-new" || route.page === "maintenance-edit";
  return (
    <div class={`cn-page${narrow ? " cn-page-narrow" : ""}`}>
      <Header here={section(route)} mood={mood} />
      <main class="cn-stack">
        <div class="cn-live" role="status">{flash && flash.path === location.pathname ? <Notice lead={flash.text} /> : null}</div>
        <Screen route={route} data={full} actions={actions} />
      </main>
      {session.expired && session.auth === "in" ? (
        <SignInDialog
          onClose={() => applySession(dialogCancelled(modelRef.current.state))}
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
      title="Not available"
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
          Add monitor
        </a>
      </nav>
    </header>
  );
}

