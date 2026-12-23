import type { DbAdapter } from "../db/types.ts";

/**
 * The scheduler's last run: the start time of the last tick whose write batch
 * succeeded, from `scheduler_state` (one row, written by the scheduler). Pass
 * it to the engine as `EngineContext.lastRunAt`. Null when no tick has
 * completed yet, or when the table does not exist yet, which the engine treats
 * as "no record of a gap".
 */
export async function readSchedulerLastRunAt(adapter: DbAdapter): Promise<number | null> {
  try {
    const row = await adapter
      .prepare("SELECT last_run_at FROM scheduler_state WHERE id = 1")
      .first<{ last_run_at: number | null }>();
    return row?.last_run_at ?? null;
  } catch (error) {
    if (error instanceof Error && /no such table/i.test(error.message)) return null;
    throw error;
  }
}
