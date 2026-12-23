import type { Context } from "hono";
import type { DbAdapter } from "../db/types.ts";
import { readSchedulerLastRunAt } from "../scheduler/last-run.ts";
import type { ApiEnv } from "./types.ts";

/**
 * Healthy means the scheduler ran recently: its last tick whose write
 * succeeded started at most this long ago. The same 240 s after which Canary
 * counts itself as not running: one tick, one failed tick and a late start.
 */
export const HEALTH_MAX_TICK_AGE_MS = 240_000;

/**
 * A last tick further in the future than this is not healthy: the clock went
 * back, or the stored time cannot be trusted. The scheduler never moves the
 * last-run time back, so the check stays unavailable until real time catches
 * up with it.
 */
export const HEALTH_MAX_FUTURE_MS = 300_000;

/**
 * On Node and Docker, a server that started serving less than this ago is
 * healthy before its first tick completes, if the database answers and no
 * tick has failed since the start. The first tick starts at once; a container
 * that starts and whose ticks fail is therefore unhealthy within seconds of
 * the start, not after four minutes.
 */
export const HEALTH_START_GRACE_MS = 60_000;

/** The one database read may take this long; a slower database is unhealthy. */
export const HEALTH_READ_TIMEOUT_MS = 2_000;

/**
 * Whether Canary is working at `now`: one row read by primary key. `startedAt`
 * is when this Node process started serving; a Worker has none.
 */
export async function isHealthy(
  db: DbAdapter | undefined,
  now: number,
  startedAt?: number,
  tickFailedAt?: number,
): Promise<boolean> {
  if (db === undefined) return false;
  const last = await lastRun(db);
  if (last === undefined) return false;
  if (typeof last === "number" && now - last <= HEALTH_MAX_TICK_AGE_MS && last - now <= HEALTH_MAX_FUTURE_MS) return true;
  // A process that just started, before its first tick completes.
  if (
    startedAt !== undefined &&
    now >= startedAt &&
    now - startedAt <= HEALTH_START_GRACE_MS &&
    !(tickFailedAt !== undefined && tickFailedAt >= startedAt)
  ) {
    return true;
  }
  return false;
}

/** The last-run time; null before the first tick; undefined when the read failed or timed out. */
async function lastRun(db: DbAdapter): Promise<number | null | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), HEALTH_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readSchedulerLastRunAt(db).catch(() => undefined), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET /api/health`: 200 `{"status":"ok"}` or 503 `{"status":"unavailable"}`,
 * and nothing else, so a caller learns only whether Canary is working.
 */
export async function healthRoute(c: Context<ApiEnv>): Promise<Response> {
  const healthy = await isHealthy(c.env?.DB, Date.now(), c.env?.STARTED_AT, c.env?.TICK_FAILED_AT);
  return c.json(
    { status: healthy ? "ok" : "unavailable" },
    healthy ? 200 : 503,
    { "Cache-Control": "no-store" },
  );
}
