// The public status page's one request: GET /api/status with a 20-second
// limit that covers the whole answer, body included. A body that stops halfway
// or cannot be read is an error, never an empty answer.

import type { PublicMonitor } from "./types.ts";
import { refreshSecondsOf, type PublicRefreshSeconds } from "../../public-refresh.ts";

export const PUBLIC_STATUS_LIMIT_MS = 20_000;

export type PublicStatusResult =
  | { kind: "no-status" }
  | {
      kind: "ok";
      body: { monitors?: PublicMonitor[]; refresh_seconds?: unknown; updated_at?: unknown };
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
  body: { monitors?: unknown; refresh_seconds?: unknown; updated_at?: unknown },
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
    updatedAt: deviceNow - ageMs,
    ageMs,
    outOfDate: ageMs > refreshSeconds * 1000 + PUBLIC_ANSWER_TOLERANCE_MS,
    waitMs: Math.max(PUBLIC_MIN_WAIT_MS, refreshSeconds * 1000 - ageMs),
  };
}

export interface RefreshLoopDeps {
  /** Ask once and show the result; resolves to how long to wait before the next ask. Never rejects. */
  load(): Promise<number>;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
  now(): number;
  hidden(): boolean;
}

/**
 * The page's one timer. After each load it waits what the load returned; a
 * hidden page asks nothing, and when shown again asks at once if its answer is
 * due, otherwise waits for the rest. Only one load runs at a time.
 */
export function publicRefreshLoop(deps: RefreshLoopDeps): { start(): void; visibilityChanged(): void } {
  let timer: unknown;
  let dueAt: number | undefined;
  let loading = false;
  const clear = (): void => {
    if (timer !== undefined) deps.clearTimer(timer);
    timer = undefined;
  };
  const arm = (): void => {
    clear();
    if (deps.hidden() || dueAt === undefined) return;
    timer = deps.setTimer(run, Math.max(0, dueAt - deps.now()));
  };
  function run(): void {
    clear();
    if (loading) return;
    loading = true;
    void deps.load().then((waitMs) => {
      loading = false;
      dueAt = deps.now() + waitMs;
      arm();
    });
  }
  return {
    start: run,
    visibilityChanged() {
      clear();
      if (deps.hidden() || loading) return;
      if (dueAt === undefined || deps.now() >= dueAt) run();
      else arm();
    },
  };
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
