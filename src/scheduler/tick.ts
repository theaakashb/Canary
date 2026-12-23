import type { DbAdapter, DbStatement } from "../db/types.ts";
import {
  RETENTION,
  commitOperations,
  hourStart,
  isEvaluationDue,
  type EngineContext,
  type MonitorRecord,
  type MutationOutcome,
  type OperationRequest,
} from "../state/engine.ts";
import { effectiveTimeoutMs, runHttpCheck, type CheckResult, type FetchLike } from "./http-check.ts";
import { checkSubrequestCost, type TickLimits } from "./limits.ts";

/**
 * Rows deleted per table in one retention run, which happens in the first
 * tick of each clock hour. Each is above the steady rate for the supported
 * budget (about 60 hourly rollups an hour, 60 daily rollups a day); a backlog
 * after a gap drains at the difference. Measured on local D1, a deleted row
 * costs 1 row written whatever its indexes, so one run writes at most 140.
 */
export const RETENTION_BATCH = { hourly: 100, daily: 10, events: 30 } as const;

export interface TickOptions {
  limits: TickLimits;
  /** The tick's start time: the evaluation time of everything in the tick. */
  now?: number;
  fetch?: FetchLike;
  /** Aborting it stops the tick: no new checks start, running ones are dropped, the rest is written. */
  signal?: AbortSignal;
  /** Wall clock for the deadline and latencies. Defaults to `Date.now`. */
  clock?: () => number;
}

export interface TickReport {
  /** False when another tick held the lease; then nothing was checked or written. */
  ran: boolean;
  startedAt: number;
  /** The last-run time this tick read, and gave the engine. */
  lastRunAt: number | null;
  /** Pull checks due this tick, in the order they were taken. */
  due: number;
  /** Checks started. */
  checks: number;
  /** Due checks left for a later tick: over the cap, over the subrequest budget, past the deadline, or stopped. */
  deferred: number;
  /** Results recorded. */
  results: number;
  evaluations: number;
  subrequests: number;
  /** Monitors whose row was written. */
  written: number;
  /** Results or evaluations dropped after losing their race on every attempt. */
  conflicts: number;
  /** Whether this tick ran the hourly retention deletes. */
  retention: boolean;
}

export interface TickPlan {
  /** Pull monitors to check this tick, oldest result first. */
  checks: MonitorRecord[];
  /** Pull monitors due but left for a later tick. */
  deferred: MonitorRecord[];
  /** Subrequests reserved by `checks`. */
  reserved: number;
}

/** Whether a pull monitor is due for a check at `now`. */
export function isCheckDue(row: MonitorRecord, now: number, limits: Pick<TickLimits, "dueSlackMs">): boolean {
  if (row.type !== "pull" || row.paused || row.url === null) return false;
  if (row.own_at === null) return true;
  return now - row.own_at >= row.interval_seconds * 1000 - limits.dueSlackMs;
}

/**
 * Choose the pull checks for a tick: due monitors, oldest result first (never
 * checked first), up to `maxChecks` and the subrequest budget. Selection stops
 * at the first monitor that does not fit, so one that follows redirects is not
 * passed over by cheaper ones and goes first on the next tick.
 */
export function planChecks(rows: readonly MonitorRecord[], now: number, limits: TickLimits): TickPlan {
  const due = rows
    .filter((row) => isCheckDue(row, now, limits))
    .sort((a, b) => (a.own_at ?? -1) - (b.own_at ?? -1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const checks: MonitorRecord[] = [];
  let reserved = 0;
  let index = 0;
  for (; index < due.length && checks.length < limits.maxChecks; index++) {
    const cost = checkSubrequestCost(Boolean(due[index].follow_redirects), limits);
    if (reserved + cost > limits.subrequests) break;
    reserved += cost;
    checks.push(due[index]);
  }
  return { checks, deferred: due.slice(index), reserved };
}

/** Run `work` on every item, at most `concurrency` at once, in order of the list. */
async function runPool<T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runner = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner));
}

/** Deletes past retention, bounded per run, through index range scans only. */
export function retentionStatements(adapter: DbAdapter, now: number): DbStatement[] {
  return [
    adapter
      .prepare(
        `DELETE FROM rollup_hourly WHERE rowid IN (
           SELECT r.rowid FROM monitors m JOIN rollup_hourly r ON r.monitor_id = m.id AND r.hour < ? LIMIT ?)`,
      )
      .bind(now - RETENTION.hourlyMs, RETENTION_BATCH.hourly),
    adapter
      .prepare(
        `DELETE FROM rollup_daily WHERE rowid IN (
           SELECT r.rowid FROM monitors m JOIN rollup_daily r ON r.monitor_id = m.id AND r.day < ? LIMIT ?)`,
      )
      .bind(now - RETENTION.dailyMs, RETENTION_BATCH.daily),
    adapter
      .prepare(
        `DELETE FROM events WHERE id IN (
           SELECT id FROM events WHERE created_at < ? ORDER BY created_at LIMIT ?)`,
      )
      .bind(now - RETENTION.eventsMs, RETENTION_BATCH.events),
  ];
}

/**
 * Store the tick's start as the last-run time and release the lease if this
 * tick still holds it. It runs in the tick's write batch, so it applies only
 * when that batch succeeds. One row written.
 */
function finishStatement(adapter: DbAdapter, startedAt: number, leaseId: string): DbStatement {
  return adapter
    .prepare(
      `UPDATE scheduler_state SET
         last_run_at = MAX(COALESCE(last_run_at, 0), ?),
         lease_until = CASE WHEN lease_id = ? THEN 0 ELSE lease_until END,
         lease_id = CASE WHEN lease_id = ? THEN NULL ELSE lease_id END
       WHERE id = 1`,
    )
    .bind(startedAt, leaseId, leaseId);
}

/**
 * One scheduler tick, on either target:
 *
 * 1. One read: a `batch()` that takes the lease (one row written) and reads
 *    the last-run time and every unpaused monitor. If another tick holds the
 *    lease, stop: overlapping ticks never run a check twice.
 * 2. Run the due pull checks, `limits.concurrency` at once, each with its own
 *    timeout from when it starts.
 * 3. One `batch()` with every pull result, every due evaluation (push
 *    deadlines, sub-check expiries, hour ends, and all monitors after a gap),
 *    the new last-run time with the lease release, and once an hour the
 *    retention deletes. All use the tick's start time. Monitors that lost a
 *    race are retried by the engine in further batches.
 */
export async function runTick(adapter: DbAdapter, options: TickOptions): Promise<TickReport> {
  const limits = options.limits;
  const clock = options.clock ?? Date.now;
  const wallStart = clock();
  const startedAt = options.now ?? wallStart;
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const leaseId = crypto.randomUUID();
  const report: TickReport = {
    ran: false,
    startedAt,
    lastRunAt: null,
    due: 0,
    checks: 0,
    deferred: 0,
    results: 0,
    evaluations: 0,
    subrequests: 0,
    written: 0,
    conflicts: 0,
    retention: false,
  };

  const [claim, state, monitors] = await adapter.batch<Record<string, unknown>>([
    adapter
      .prepare(
        `INSERT INTO scheduler_state (id, last_run_at, lease_id, lease_until) VALUES (1, NULL, ?, ?)
         ON CONFLICT (id) DO UPDATE SET lease_id = excluded.lease_id, lease_until = excluded.lease_until
         WHERE scheduler_state.lease_until <= ?`,
      )
      .bind(leaseId, startedAt + limits.leaseMs, startedAt),
    adapter.prepare("SELECT last_run_at FROM scheduler_state WHERE id = 1"),
    adapter.prepare("SELECT * FROM monitors WHERE paused = 0"),
  ]);
  if ((claim?.meta.changes ?? 0) === 0) return report;
  report.ran = true;

  try {
    const lastRunAt = (state?.results[0]?.last_run_at as number | null | undefined) ?? null;
    report.lastRunAt = lastRunAt;
    const context: EngineContext = { lastRunAt };
    const rows = new Map<string, MonitorRecord>();
    for (const row of (monitors?.results ?? []) as unknown as MonitorRecord[]) rows.set(row.id, { ...row });

    const plan = planChecks([...rows.values()], startedAt, limits);
    report.due = plan.checks.length + plan.deferred.length;
    report.deferred = plan.deferred.length;

    const results = new Map<string, CheckResult>();
    await runPool(plan.checks, limits.concurrency, async (row) => {
      const timeoutMs = effectiveTimeoutMs(row, limits);
      if (options.signal?.aborted || clock() - wallStart + timeoutMs > limits.deadlineMs) {
        report.deferred += 1;
        return;
      }
      report.checks += 1;
      const outcome = await runHttpCheck(row, limits, { fetch: doFetch, signal: options.signal, now: clock });
      report.subrequests += outcome.subrequests;
      if (outcome.result) results.set(row.id, outcome.result);
      else report.deferred += 1;
    });

    const requests: OperationRequest[] = [];
    for (const row of rows.values()) {
      const result = results.get(row.id);
      if (result) {
        requests.push({
          monitorId: row.id,
          operation: {
            kind: "pull",
            input: { status: result.status, message: result.message, at: startedAt, latencyMs: result.latencyMs },
          },
        });
      } else if (isEvaluationDue(row, startedAt, context)) {
        requests.push({ monitorId: row.id, operation: { kind: "evaluate", at: startedAt } });
      }
    }
    report.results = results.size;
    report.evaluations = requests.length - results.size;

    const extraStatements = [finishStatement(adapter, startedAt, leaseId)];
    if (lastRunAt === null || hourStart(lastRunAt) !== hourStart(startedAt)) {
      extraStatements.push(...retentionStatements(adapter, startedAt));
      report.retention = true;
    }
    const outcomes: MutationOutcome[] = await commitOperations(adapter, requests, context, { rows, extraStatements });
    for (const outcome of outcomes) {
      if (outcome.written) report.written += 1;
      if (outcome.reason === "conflict") report.conflicts += 1;
    }
    return report;
  } catch (error) {
    // Free the lease for the next tick; the last-run time stays where it was,
    // so the next tick still sees the gap.
    await adapter
      .prepare("UPDATE scheduler_state SET lease_id = NULL, lease_until = 0 WHERE id = 1 AND lease_id = ?")
      .bind(leaseId)
      .run()
      .catch(() => undefined);
    throw error;
  }
}
