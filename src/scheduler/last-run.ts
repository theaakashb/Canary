import type { DbAdapter } from "../db/types.ts";
import type { EngineContext } from "../state/engine.ts";

interface SchedulerRow {
  last_run_at: number | null;
  gap_from: number | null;
  gap_to: number | null;
}

async function readRow(adapter: DbAdapter): Promise<SchedulerRow | null> {
  try {
    return await adapter
      .prepare("SELECT last_run_at, gap_from, gap_to FROM scheduler_state WHERE id = 1")
      .first<SchedulerRow>();
  } catch (error) {
    if (error instanceof Error && /no such table/i.test(error.message)) return null;
    throw error;
  }
}

/** The engine context from a `scheduler_state` row, as read. */
export function schedulerContext(row: Partial<SchedulerRow> | null | undefined): EngineContext {
  const from = row?.gap_from ?? null;
  const to = row?.gap_to ?? null;
  return {
    lastRunAt: row?.last_run_at ?? null,
    pendingOutage: from !== null && to !== null ? { from, to } : null,
  };
}

/**
 * The context every write outside the scheduler passes to the engine: the
 * scheduler's last run (the start of the last tick whose write batch
 * succeeded) and any not-running window it has not yet closed for every
 * monitor. With no record, or no table yet, there is no gap.
 */
export async function readSchedulerContext(adapter: DbAdapter): Promise<EngineContext> {
  return schedulerContext(await readRow(adapter));
}

/** The scheduler's last run alone; null before the first tick or without the table. */
export async function readSchedulerLastRunAt(adapter: DbAdapter): Promise<number | null> {
  return (await readRow(adapter))?.last_run_at ?? null;
}
