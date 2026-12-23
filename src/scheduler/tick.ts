import type { DbAdapter, DbStatement } from "../db/types.ts";
import {
  RETENTION,
  commitOperations,
  contextOutage,
  hourStart,
  isEvaluationDue,
  pullCheckKey,
  type EngineContext,
  type MonitorRecord,
  type MutationOutcome,
  type OperationRequest,
} from "../state/engine.ts";
import { effectiveTimeoutMs, runHttpCheck, type CheckResult, type FetchLike } from "./http-check.ts";
import { schedulerContext } from "./last-run.ts";
import { checkSubrequestCost, type TickLimits } from "./limits.ts";

/**
 * Rows deleted per table in one retention run, which happens in the first
 * tick of each clock hour, for `monitors` monitors. Every monitor with data
 * closes one hourly rollup an hour and one daily rollup a day, whatever its
 * interval, so the limits grow with the monitors: twice the steady rate plus
 * a margin, and a backlog after a gap drains at the difference. Events have
 * no steady rate per monitor; 30 an hour is far above normal state changes.
 * Measured on local D1, a deleted row costs 1 row written whatever its
 * indexes: a run writes at most 2N + 20 + ⌈N / 12⌉ + 5 + 30 rows.
 */
export function retentionBatch(monitors: number): { hourly: number; daily: number; events: number } {
  return { hourly: 2 * monitors + 20, daily: Math.ceil(monitors / 12) + 5, events: 30 };
}

/**
 * A stored last run this far ahead of the current tick's start means the host
 * clock was set back. Ordinary skew between overlapping ticks is far smaller.
 */
export const CLOCK_BACK_THRESHOLD_MS = 60_000;

export interface TickOptions {
  limits: TickLimits;
  /** The tick's start time: the evaluation time of everything in the tick. */
  now?: number;
  fetch?: FetchLike;
  /**
   * Sends the requests of monitors with `ignore_tls`, without certificate
   * verification. Only the Node target has one; without it those monitors
   * are `down`.
   */
  insecureFetch?: FetchLike;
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
  /** Evaluations due but left for a later tick by `limits.maxEvaluations`. */
  evaluationsDeferred: number;
  /** Pull results dropped as stale: the monitor was edited during its check, or has a newer result. */
  stale: number;
  subrequests: number;
  /** Monitors whose row was written. */
  written: number;
  /** Results or evaluations dropped after losing their race on every attempt. */
  conflicts: number;
  /** Whether this tick ran the hourly retention deletes. */
  retention: boolean;
  /** Monitors whose timed pause had ended, resumed in this tick's write batch. */
  resumed: number;
  /** Monitors repaired after the host clock was set back, in this tick's write batch. */
  clockReset: number;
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

/**
 * Deletes past retention, oldest first and bounded per run. The rollups are
 * found through each monitor's primary-key range, so a run reads about one
 * row per monitor plus the expired rows.
 */
export function retentionStatements(adapter: DbAdapter, now: number, monitors: number): DbStatement[] {
  const batch = retentionBatch(monitors);
  return [
    adapter
      .prepare(
        `DELETE FROM rollup_hourly WHERE rowid IN (
           SELECT r.rowid FROM monitors m JOIN rollup_hourly r ON r.monitor_id = m.id AND r.hour < ?
           ORDER BY r.hour LIMIT ?)`,
      )
      .bind(now - RETENTION.hourlyMs, batch.hourly),
    adapter
      .prepare(
        `DELETE FROM rollup_daily WHERE rowid IN (
           SELECT r.rowid FROM monitors m JOIN rollup_daily r ON r.monitor_id = m.id AND r.day < ?
           ORDER BY r.day LIMIT ?)`,
      )
      .bind(now - RETENTION.dailyMs, batch.daily),
    adapter
      .prepare(
        `DELETE FROM events WHERE id IN (
           SELECT id FROM events WHERE created_at < ? ORDER BY created_at LIMIT ?)`,
      )
      .bind(now - RETENTION.eventsMs, batch.events),
  ];
}

/**
 * Store the tick's start as the last-run time (normally never moving it back,
 * except when the clock was set back), record the not-running window still
 * open for some monitors, record or clear the pending clock correction, and
 * release the lease — all but the last-run time only if this tick still holds
 * the lease. It runs in the tick's write batch, so it applies only when that
 * batch succeeds. One row written.
 */
function finishStatement(
  adapter: DbAdapter,
  startedAt: number,
  leaseId: string,
  pending: { from: number; to: number } | null,
  clock: { resetLastRun?: boolean; clockResetAt?: number | null } = {},
): DbStatement {
  return adapter
    .prepare(
      `UPDATE scheduler_state SET
         last_run_at = CASE WHEN ? THEN ? ELSE MAX(COALESCE(last_run_at, 0), ?) END,
         gap_from = CASE WHEN lease_id = ? THEN ? ELSE gap_from END,
         gap_to = CASE WHEN lease_id = ? THEN ? ELSE gap_to END,
         clock_reset_at = CASE WHEN lease_id = ? THEN ? ELSE clock_reset_at END,
         lease_until = CASE WHEN lease_id = ? THEN 0 ELSE lease_until END,
         lease_id = CASE WHEN lease_id = ? THEN NULL ELSE lease_id END
       WHERE id = 1`,
    )
    .bind(
      clock.resetLastRun ? 1 : 0,
      startedAt,
      startedAt,
      leaseId,
      pending?.from ?? null,
      leaseId,
      pending?.to ?? null,
      leaseId,
      clock.clockResetAt ?? null,
      leaseId,
      leaseId,
    );
}

/** A not-running window cut off at `now`: nothing after it can be a gap. */
function clampGap(
  gap: { from: number; to: number } | null | undefined,
  now: number,
): { from: number; to: number } | null {
  if (gap === null || gap === undefined) return null;
  const from = Math.min(gap.from, now);
  const to = Math.min(gap.to, now);
  return from < to ? { from, to } : null;
}

/** Order for evaluations: the oldest `evaluated_at` first, so none starves under the cap. */
function byEvaluatedAt(a: MonitorRecord, b: MonitorRecord): number {
  return (a.evaluated_at ?? 0) - (b.evaluated_at ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * One scheduler tick, on either target:
 *
 * 1. One read: a `batch()` that takes the lease (one row written) and reads
 *    the last-run time, every unpaused monitor and every monitor whose timed
 *    pause has ended (one scan of `monitors`). If another tick holds the
 *    lease, stop: overlapping ticks never run a check twice.
 * 2. Run the due pull checks, `limits.concurrency` at once, each with its own
 *    timeout from when it starts.
 * 3. One `batch()` with every pull result, every due evaluation (push
 *    deadlines, sub-check expiries, hour ends, and all monitors after a gap),
 *    the resume of every timed pause that ended (one monitor row each, no
 *    alert),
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
    evaluationsDeferred: 0,
    stale: 0,
    subrequests: 0,
    written: 0,
    conflicts: 0,
    retention: false,
    resumed: 0,
    clockReset: 0,
  };

  const [claim, state, monitors] = await adapter.batch<Record<string, unknown>>([
    adapter
      .prepare(
        `INSERT INTO scheduler_state (id, last_run_at, lease_id, lease_until) VALUES (1, NULL, ?, ?)
         ON CONFLICT (id) DO UPDATE SET lease_id = excluded.lease_id, lease_until = excluded.lease_until
         WHERE scheduler_state.lease_until <= ?`,
      )
      .bind(leaseId, startedAt + limits.leaseMs, startedAt),
    adapter.prepare("SELECT last_run_at, gap_from, gap_to, clock_reset_at FROM scheduler_state WHERE id = 1"),
    // Unpaused monitors and timed pauses that have ended, in one scan.
    adapter
      .prepare("SELECT * FROM monitors WHERE paused = 0 OR (paused_until IS NOT NULL AND paused_until <= ?)")
      .bind(startedAt),
  ]);
  if ((claim?.meta.changes ?? 0) === 0) return report;
  report.ran = true;

  try {
    const stateRow = state?.results[0] as
      | { last_run_at?: number | null; gap_from?: number | null; gap_to?: number | null; clock_reset_at?: number | null }
      | undefined;
    const context: EngineContext = schedulerContext(stateRow);
    const lastRunAt = context.lastRunAt;
    report.lastRunAt = lastRunAt;
    const rows = new Map<string, MonitorRecord>();
    const resuming: MonitorRecord[] = [];
    for (const row of (monitors?.results ?? []) as unknown as MonitorRecord[]) {
      if (row.paused) resuming.push({ ...row });
      else rows.set(row.id, { ...row });
    }

    // A stored last run ahead of now means the host clock was set back. The
    // last run follows the clock back, and every monitor with stored times in
    // the future is repaired once, in batches, before normal operation.
    const clockBack = lastRunAt !== null && lastRunAt > startedAt + CLOCK_BACK_THRESHOLD_MS;
    const storedResetAt = stateRow?.clock_reset_at ?? null;
    const resetAt = clockBack ? startedAt : storedResetAt;
    const pendingGap = clockBack ? clampGap(context.pendingOutage, startedAt) : (context.pendingOutage ?? null);
    if (resetAt !== null) {
      const resetHour = hourStart(resetAt);
      const future = await adapter
        .prepare(
          `SELECT * FROM monitors
           WHERE evaluated_at > ? OR own_at > ? OR open_hour > ? OR push_hour_start > ?
           ORDER BY id LIMIT ?`,
        )
        .bind(resetAt, resetAt, resetHour, resetHour, limits.maxEvaluations)
        .all<MonitorRecord>();
      if (future.results.length > 0) {
        const resetRows = future.results.map((row) => ({ ...row }));
        const resetMap = new Map(resetRows.map((row) => [row.id, row]));
        const resetRequests: OperationRequest[] = resetRows.map((row) => ({
          monitorId: row.id,
          operation: { kind: "clock_reset" as const, at: resetAt },
        }));
        const resetStatements = [
          finishStatement(adapter, startedAt, leaseId, pendingGap, {
            resetLastRun: clockBack,
            clockResetAt: resetAt,
          }),
        ];
        if (lastRunAt === null || hourStart(lastRunAt) !== hourStart(startedAt)) {
          resetStatements.push(...retentionStatements(adapter, startedAt, rows.size));
          report.retention = true;
        }
        const outcomes = await commitOperations(adapter, resetRequests, context, {
          rows: resetMap,
          extraStatements: resetStatements,
        });
        for (const outcome of outcomes) {
          if (outcome.written) {
            report.written += 1;
            report.clockReset += 1;
          }
          if (outcome.reason === "conflict") report.conflicts += 1;
        }
        return report;
      }
    }
    const engineContext: EngineContext = clockBack ? { ...context, pendingOutage: pendingGap } : context;

    const plan = planChecks([...rows.values()], startedAt, limits);
    report.due = plan.checks.length + plan.deferred.length;
    report.deferred = plan.deferred.length;

    const results = new Map<string, { result: CheckResult; key: string }>();
    await runPool(plan.checks, limits.concurrency, async (row) => {
      const timeoutMs = effectiveTimeoutMs(row, limits);
      if (options.signal?.aborted || clock() - wallStart + timeoutMs > limits.deadlineMs) {
        report.deferred += 1;
        return;
      }
      report.checks += 1;
      const outcome = await runHttpCheck(row, limits, {
        fetch: doFetch,
        insecureFetch: options.insecureFetch,
        signal: options.signal,
        now: clock,
      });
      report.subrequests += outcome.subrequests;
      if (outcome.result) results.set(row.id, { result: outcome.result, key: pullCheckKey(row) });
      else report.deferred += 1;
    });

    const requests: OperationRequest[] = [];
    const evaluations: MonitorRecord[] = [];
    for (const row of rows.values()) {
      const checked = results.get(row.id);
      if (checked) {
        const { result, key } = checked;
        requests.push({
          monitorId: row.id,
          operation: {
            kind: "pull",
            input: { status: result.status, message: result.message, at: startedAt, latencyMs: result.latencyMs, checkedKey: key },
          },
        });
      } else if (isEvaluationDue(row, startedAt, engineContext)) {
        evaluations.push(row);
      }
    }
    // Timed pauses that ended resume in the same write batch; the engine
    // checks the end time again on the row it writes. They are checked from
    // the next tick on.
    const writeRows = new Map(rows);
    for (const row of resuming) {
      writeRows.set(row.id, row);
      requests.push({
        monitorId: row.id,
        operation: { kind: "set_paused", paused: false, at: startedAt, onlyIfDue: true },
      });
    }
    report.resumed = resuming.length;
    evaluations.sort(byEvaluatedAt);
    const evaluated = evaluations.slice(0, limits.maxEvaluations);
    const waiting = evaluations.slice(limits.maxEvaluations);
    for (const row of evaluated) requests.push({ monitorId: row.id, operation: { kind: "evaluate", at: startedAt } });
    report.results = results.size;
    report.evaluations = evaluated.length;
    report.evaluationsDeferred = waiting.length;

    // A gap that some monitors still have to close stays recorded, so they
    // get it on later ticks after the last-run time has moved on.
    const outage = contextOutage(engineContext, startedAt);
    const open = outage !== null && waiting.some((row) => row.evaluated_at !== null && row.evaluated_at < outage.to);
    const extraStatements = [
      finishStatement(adapter, startedAt, leaseId, open ? outage : null, {
        resetLastRun: clockBack,
        clockResetAt: null,
      }),
    ];
    if (lastRunAt === null || hourStart(lastRunAt) !== hourStart(startedAt)) {
      extraStatements.push(...retentionStatements(adapter, startedAt, rows.size));
      report.retention = true;
    }
    const outcomes: MutationOutcome[] = await commitOperations(adapter, requests, engineContext, {
      rows: writeRows,
      extraStatements,
    });
    for (const outcome of outcomes) {
      if (outcome.written) report.written += 1;
      if (outcome.reason === "conflict") report.conflicts += 1;
      if (outcome.reason === "stale") report.stale += 1;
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
