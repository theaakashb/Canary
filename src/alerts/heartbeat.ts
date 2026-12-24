import type { DbAdapter, DbStatement } from "../db/types.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import { checkTarget } from "../scheduler/target.ts";
import { DEGRADED_WINDOW_MS } from "./limits.ts";

/** The `msg` of a degraded heartbeat. */
export const DEGRADED_MESSAGE = "alerts cannot be delivered";
/** The `msg` when the only reason is that the settings copy has failed for two days. */
export const SYNC_STALE_MESSAGE = "settings copy failing";

/** `settings` key of the degraded state kept across restarts. */
export const DEGRADED_STATE_KEY = "heartbeat_degraded";

/**
 * What the self-heartbeat must still say about given-up alerts, kept in the
 * `settings` table so a restart of Canary does not lose it:
 * - `pending`: a batch was given up at this time, and no heartbeat has got
 *   through since;
 * - `until`: heartbeats say `degraded` until then (epoch ms).
 */
export interface DegradedState {
  pending: number | null;
  until: number;
}

export const NO_DEGRADED_STATE: DegradedState = { pending: null, until: 0 };

/** The stored state; `NO_DEGRADED_STATE` when there is none or it cannot be read. */
export async function readDegradedState(adapter: DbAdapter): Promise<DegradedState> {
  const row = await adapter
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(DEGRADED_STATE_KEY)
    .first<{ value: string }>();
  if (row === undefined || row === null) return { ...NO_DEGRADED_STATE };
  try {
    const parsed = JSON.parse(row.value) as { pending?: unknown; until?: unknown };
    const pending = typeof parsed.pending === "number" && Number.isFinite(parsed.pending) ? parsed.pending : null;
    const until = typeof parsed.until === "number" && Number.isFinite(parsed.until) ? parsed.until : 0;
    return { pending, until };
  } catch {
    return { ...NO_DEGRADED_STATE };
  }
}

/**
 * The statement that marks a give-up pending, run in the same `batch()` as
 * the give-up itself, so a process stopped between the give-up and the
 * heartbeat cannot lose it. It keeps `until` if an hour is already running.
 */
export function pendingDegradedStatement(adapter: DbAdapter, now: number): DbStatement {
  return adapter
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = json_set(
         CASE WHEN json_valid(settings.value) THEN settings.value ELSE '{}' END, '$.pending', ?)`,
    )
    .bind(DEGRADED_STATE_KEY, JSON.stringify({ pending: now, until: 0 }), now);
}

/** Store the state: one row written, only when it changes. */
export async function writeDegradedState(adapter: DbAdapter, state: DegradedState): Promise<void> {
  await adapter
    .prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    )
    .bind(DEGRADED_STATE_KEY, JSON.stringify(state))
    .run();
}

/**
 * The next degraded state after a tick at `now`: `trouble` means alerts
 * cannot be delivered now (a send failed and its batch waits for a retry, or
 * a batch was given up this tick); `sent` means this tick's heartbeat got a
 * 2xx answer. A give-up has already marked the state pending, in the same
 * `batch()` as the give-up (`pendingDegradedStatement`).
 *
 * The hour of `degraded` starts at the first heartbeat that gets through
 * after the give-up, not at the give-up itself: an internet cut can keep
 * heartbeats from reaching the backup until long after, and the backup must
 * still hear that alerts were lost. While a give-up is pending, or the hour
 * is running, heartbeats say `degraded`.
 */
export function nextDegradedState(
  stored: DegradedState,
  change: { now: number; trouble: boolean; sent: boolean },
): { state: DegradedState; degraded: boolean; changed: boolean } {
  const state: DegradedState = { ...stored };
  const degraded = change.trouble || state.pending !== null || change.now < state.until;
  if (change.sent && state.pending !== null) {
    state.pending = null;
    state.until = change.now + DEGRADED_WINDOW_MS;
  }
  const changed = state.pending !== stored.pending || state.until !== stored.until;
  return { state, degraded, changed };
}

/** `requested` says whether a request was made, which uses a subrequest. */
export type HeartbeatOutcome = { ok: true; requested: true } | { ok: false; requested: boolean; error: string };

/**
 * The outbound self-heartbeat: one `GET` to the configured URL, sent only
 * after a tick's write batch succeeded, so an outside service notices when
 * Canary stops or its database refuses writes. No redirects, its own
 * timeout, the same address rules as checks. The URL often holds a token, so
 * it never appears in the outcome.
 *
 * With `degraded` (this Canary cannot deliver its alerts), the URL's `status`
 * query parameter is set to `degraded` and `msg` to a short reason, as
 * Canary's push route reads them, so a Canary that watches this one, such as
 * a backup, treats it as not fully working.
 */
export async function sendHeartbeat(
  url: string,
  options: {
    fetch: FetchLike;
    timeoutMs: number;
    allowPrivateTargets: boolean;
    signal?: AbortSignal;
    degraded?: boolean;
    /** The reason sent with a degraded heartbeat; defaults to DEGRADED_MESSAGE. */
    degradedMessage?: string;
  },
): Promise<HeartbeatOutcome> {
  const target = checkTarget(url, options.allowPrivateTargets);
  if (!target.ok) return { ok: false, requested: false, error: `heartbeat URL refused: ${target.reason}` };
  if (options.degraded) {
    target.url.searchParams.set("status", "degraded");
    target.url.searchParams.set("msg", options.degradedMessage ?? DEGRADED_MESSAGE);
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  const stop = (): void => controller.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    const response = await options.fetch(target.url.href, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
      headers: { "user-agent": "Canary uptime monitor" },
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status <= 299) return { ok: true, requested: true };
    return { ok: false, requested: true, error: `heartbeat answered HTTP ${response.status}` };
  } catch {
    return { ok: false, requested: true, error: timedOut ? `heartbeat timed out after ${options.timeoutMs} ms` : "heartbeat network error" };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
}
