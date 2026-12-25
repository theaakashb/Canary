// The public status page's one request: GET /api/status with a 20-second
// limit that covers the whole answer, body included. A body that stops halfway
// or cannot be read is an error, never an empty answer.

import type { PublicMonitor } from "./types.ts";
import { refreshSecondsOf, type PublicRefreshSeconds } from "../../public-refresh.ts";
import { historyDaysOf, type PublicHistoryDays } from "../../public-history.ts";

export const PUBLIC_STATUS_LIMIT_MS = 20_000;

export type PublicStatusResult =
  | { kind: "no-status" }
  | {
      kind: "ok";
      body: { monitors?: PublicMonitor[]; refresh_seconds?: unknown; updated_at?: unknown; history_days?: unknown };
      /** The server's clock from the Date header, or null; the request is never answered from a cache. */
      serverDate: number | null;
    };

/** Up to 5 s of clock tolerance, as the server allows: an answer this close to the setting is not too old yet. */
export const PUBLIC_ANSWER_TOLERANCE_MS = 5_000;
/** The page never asks more often than this, and waits this long after a failed load. */
export const PUBLIC_MIN_WAIT_MS = 60_000;

/** One answer as the page shows it: its age is measured on the server's clock, its time given in the device's. */
export interface ReadAnswer {
  monitors: PublicMonitor[];
  refreshSeconds: PublicRefreshSeconds;
  /** The chosen history length, or null for every stored day. */
  historyDays: PublicHistoryDays | null;
  /** When the answer was built, on this device's clock. */
  updatedAt: number;
  ageMs: number;
  /** Older than the setting plus the tolerance: never shown as live. */
  outOfDate: boolean;
  /** How long to wait before asking again: the rest of the setting, at least a minute. */
  waitMs: number;
}

/**
 * Read an answer. `serverDate` is the server's clock from the Date header (the
 * request is never answered from a cache), or null; `deviceNow` is this
 * device's clock when the answer arrived. A device clock that is off changes
 * neither the age nor the wait.
 */
export function readPublicAnswer(
  body: { monitors?: unknown; refresh_seconds?: unknown; updated_at?: unknown; history_days?: unknown },
  serverDate: number | null,
  deviceNow: number,
): ReadAnswer {
  const refreshSeconds = refreshSecondsOf(body.refresh_seconds);
  const serverNow = serverDate ?? deviceNow;
  const builtAt = typeof body.updated_at === "number" && Number.isFinite(body.updated_at) ? body.updated_at : serverNow;
  const ageMs = Math.max(0, serverNow - builtAt);
  return {
    monitors: Array.isArray(body.monitors) ? (body.monitors as PublicMonitor[]) : [],
    refreshSeconds,
    historyDays: historyDaysOf(body.history_days),
    updatedAt: deviceNow - ageMs,
    ageMs,
    outOfDate: ageMs > refreshSeconds * 1000 + PUBLIC_ANSWER_TOLERANCE_MS,
    waitMs: Math.max(PUBLIC_MIN_WAIT_MS, refreshSeconds * 1000 - ageMs),
  };
}

/** What the page shows. `outOfDate` may turn true later, at a look, without a new answer. */
export type PublicPageView =
  | { kind: "no-status" }
  | { kind: "answer"; answer: ReadAnswer; outOfDate: boolean }
  | { kind: "failed"; last: ReadAnswer | undefined };

export interface PublicPageDeps {
  /** One request for GET /api/status (the page passes `fetch`). */
  fetch: Fetcher;
  show(view: PublicPageView): void;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
  /** The device's wall clock, `Date.now()`. */
  now(): number;
  /** A clock that only moves forward, `performance.now()`. */
  mono(): number;
  doc: { readonly hidden: boolean; addEventListener(type: "visibilitychange", listener: () => void): void };
}

/**
 * The public page's loading and its one timer. After an answer it waits
 * the rest of the setting (at least a minute); after a failed load or "no
 * status", a minute. While visible it looks at least every minute, and
 * whenever it is shown, whether that wait has passed on either the wall clock
 * or the monotonic clock: a clock set back or forward, or a sleep that pauses
 * timers, cannot hold the page on an old answer. A look costs no request and
 * also marks the shown answer out of date when it is older than the setting
 * or the wait chosen for it, whichever ends later, plus 5 s. The first load
 * runs even in a background tab; after that a hidden page asks nothing. One
 * timer and one request at a time.
 */
export function startPublicPage(deps: PublicPageDeps): void {
  let timer: unknown;
  let loading = false;
  let loadSeq = 0;
  // When the last load ended, on both clocks, and how long to wait from then.
  let since: { wall: number; mono: number; waitMs: number } | undefined;
  let shown: { answer: ReadAnswer; outOfDate: boolean } | undefined;
  let last: ReadAnswer | undefined;

  const clear = (): void => {
    if (timer !== undefined) deps.clearTimer(timer);
    timer = undefined;
  };
  // The longer of the two clocks' elapsed time: a clock set back or a paused clock cannot shorten it.
  const elapsed = (): number => (since === undefined ? 0 : Math.max(deps.now() - since.wall, deps.mono() - since.mono));
  const arm = (): void => {
    clear();
    if (deps.doc.hidden || loading || since === undefined) return;
    const left = since.waitMs - elapsed();
    timer = deps.setTimer(look, Math.min(PUBLIC_MIN_WAIT_MS, Math.max(0, left)));
  };

  // Past this the shown answer reads as out of date: the setting, or the wait chosen for it if that ends
  // later, plus the tolerance. A normal refresh therefore never marks it; a sleep, a clock set forward,
  // or a due request that takes longer than the tolerance does.
  const markAfterMs = (answer: ReadAnswer): number =>
    Math.max(answer.refreshSeconds * 1000, answer.ageMs + answer.waitMs) + PUBLIC_ANSWER_TOLERANCE_MS;
  const draw = (view: PublicPageView): void => {
    try {
      deps.show(view);
    } catch {
      // A drawing error must not change when the page asks; the next normal wait still applies.
    }
  };
  /** Mark the shown answer out of date if it has grown too old; returns how long until it would. */
  const checkMark = (): number => {
    if (!shown || shown.outOfDate) return Infinity;
    const left = markAfterMs(shown.answer) - (shown.answer.ageMs + elapsed());
    if (left >= 0) return left;
    shown = { ...shown, outOfDate: true };
    draw({ kind: "answer", answer: shown.answer, outOfDate: true });
    return Infinity;
  };

  async function load(): Promise<void> {
    // A newer load replaces an older one: a slow answer that arrives later is ignored.
    const mine = ++loadSeq;
    let waitMs = PUBLIC_MIN_WAIT_MS;
    try {
      const result = await loadPublicStatus(deps.fetch);
      if (mine !== loadSeq) return;
      if (result.kind === "no-status") {
        last = undefined;
        shown = undefined;
        deps.show({ kind: "no-status" });
      } else {
        const answer = readPublicAnswer(result.body, result.serverDate, deps.now());
        waitMs = answer.waitMs;
        deps.show({ kind: "answer", answer, outOfDate: answer.outOfDate });
        // Kept only once drawn: an answer that cannot be drawn is a failed load, never the last good one.
        last = answer;
        shown = { answer, outOfDate: answer.outOfDate };
      }
    } catch {
      // A failed request, or an error while drawing its answer: show the failure, wait a minute.
      waitMs = PUBLIC_MIN_WAIT_MS;
      shown = undefined;
      if (mine === loadSeq) draw({ kind: "failed", last });
    } finally {
      since = { wall: deps.now(), mono: deps.mono(), waitMs };
    }
  }

  // The one timer, while a request runs: mark the shown answer if the request takes too long.
  const armMark = (): void => {
    const markIn = checkMark();
    if (Number.isFinite(markIn)) timer = deps.setTimer(() => {
      timer = undefined;
      if (loading) checkMark();
    }, markIn + 1);
  };

  function ask(): void {
    clear();
    if (loading) return;
    loading = true;
    armMark();
    void load().finally(() => {
      loading = false;
      arm();
    });
  }

  function look(): void {
    timer = undefined;
    if (deps.doc.hidden || loading) return;
    if (since === undefined) return ask();
    const gone = elapsed();
    checkMark();
    if (gone >= since.waitMs) ask();
    else arm();
  }

  deps.doc.addEventListener("visibilitychange", () => {
    clear();
    // Shown while a request runs: the mark is checked at once, and its timer set again if not due yet.
    if (loading) {
      if (!deps.doc.hidden) armMark();
      return;
    }
    look();
  });
  // The first load runs even in a background tab, so the page is not empty when shown; after that a hidden page asks nothing.
  ask();
}

type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export async function loadPublicStatus(fetcher: Fetcher, limitMs: number = PUBLIC_STATUS_LIMIT_MS): Promise<PublicStatusResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitMs);
  // Raced against the fetch and against reading the body, so neither can outlive the limit.
  const aborted = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) reject(new Error("aborted"));
    else controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  aborted.catch(() => undefined);
  try {
    const response = await Promise.race([fetcher("/api/status", { cache: "no-store", signal: controller.signal }), aborted]);
    if (response.status === 404) return { kind: "no-status" };
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await Promise.race([response.json(), aborted])) as { monitors?: PublicMonitor[] };
    const date = Date.parse(response.headers.get("date") ?? "");
    return { kind: "ok", body, serverDate: Number.isFinite(date) ? date : null };
  } finally {
    clearTimeout(timer);
  }
}
