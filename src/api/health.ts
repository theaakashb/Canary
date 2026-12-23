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

/** The one database read may take this long; a slower database is unhealthy. */
export const HEALTH_READ_TIMEOUT_MS = 2_000;

/**
 * Whether Canary is working at `now`: one row read by primary key. A process
 * that started serving less than `HEALTH_MAX_TICK_AGE_MS` ago (`startedAt`,
 * Node only) is healthy before its first tick, so a container that has just
 * started, or a database whose last tick is old, is not reported unhealthy
 * at once. A Worker has no such start: without a recent tick it is unhealthy.
 */
export async function isHealthy(db: DbAdapter | undefined, now: number, startedAt?: number): Promise<boolean> {
  if (startedAt !== undefined && now - startedAt <= HEALTH_MAX_TICK_AGE_MS) {
    // Still check that the database answers.
    return db !== undefined && (await lastRun(db)) !== undefined;
  }
  if (db === undefined) return false;
  const last = await lastRun(db);
  return typeof last === "number" && now - last <= HEALTH_MAX_TICK_AGE_MS;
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
  const healthy = await isHealthy(c.env?.DB, Date.now(), c.env?.STARTED_AT);
  return c.json(
    { status: healthy ? "ok" : "unavailable" },
    healthy ? 200 : 503,
    { "Cache-Control": "no-store" },
  );
}
