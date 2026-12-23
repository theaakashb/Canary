import type { DbAdapter } from "../db/types.ts";

/**
 * The scheduler's last run, as stored by the scheduler (one row written per
 * tick). This module is the single reader of that value for the push endpoint;
 * the scheduler owns writing it.
 *
 * Assumed table: `scheduler_state (id INTEGER PRIMARY KEY CHECK (id = 1),
 * last_run_at INTEGER NOT NULL)`. A missing table means the scheduler has not
 * run yet, which the engine treats as "no record of a gap".
 */
export async function readSchedulerLastRunAt(adapter: DbAdapter): Promise<number | null> {
  try {
    const row = await adapter
      .prepare("SELECT last_run_at FROM scheduler_state WHERE id = 1")
      .first<{ last_run_at: number }>();
    return row?.last_run_at ?? null;
  } catch (error) {
    if (error instanceof Error && /no such table/i.test(error.message)) return null;
    throw error;
  }
}
