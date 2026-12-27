import type { DbAdapter, DbStatement } from "../db/types.ts";
import {
  DAY_MS,
  RETENTION,
  commitOperations,
  contextOutage,
  hourStart,
  isEvaluationDue,
  isNoResultDue,
  outageWindow,
  pullCheckKey,
  type EngineContext,
  type MonitorRecord,
  type MutationOutcome,
  type OperationRequest,
} from "../state/engine.ts";
import { restartRemindersStatement } from "../alerts/remind.ts";
import { HOME_UNREACHABLE, effectiveTimeoutMs, runHttpCheck, tunnelAlive, type CheckResult, type FetchLike } from "./http-check.ts";
import { runPortCheck, type ConnectLike, type PortCheckOutcome } from "./port-check.ts";
import { isPortUrl } from "./target.ts";
import { hasBodyCheck } from "./keyword.ts";
import { schedulerContext } from "./last-run.ts";
import { checkSubrequestCost, type TickLimits } from "./limits.ts";
import type { HomeRoutes } from "../home-routes.ts";
import { formatHomeRoutesSeen, HOME_ROUTES_SEEN_KEY, parseHomeRoutesSeen, writeSetting } from "../sync/state.ts";
import {
  activeMaintenanceByMonitor,
  maintenanceRequests,
  parseMaintenanceWindow,
  type MaintenanceWindowRecord,
} from "../state/maintenance.ts";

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

/** What a target checks with: its limits and its ways to reach a monitor. */
export interface CheckTools {
  limits: TickLimits;
  fetch?: FetchLike;
  /**
   * Sends the requests of monitors with `ignore_tls`, without certificate
   * verification. Only the Node target has one; without it those monitors
   * are `down`.
   */
  insecureFetch?: FetchLike;
  /** Opens the connections of port checks; without it those monitors are `down`. */
  connect?: ConnectLike;
  /** Routes to devices at home (Cloudflare only); without them nothing changes. */
  homeRoutes?: HomeRoutes;
}

export interface TickOptions extends CheckTools {
  /** The tick's start time: the evaluation time of everything in the tick. */
  now?: number;
  /** Aborting it stops the tick: no new checks start, running ones are dropped, the rest is written. */
  signal?: AbortSignal;
  /** Wall clock for the deadline and latencies. Defaults to `Date.now`. */
  clock?: () => number;
  /** Whether the settings copy is on here, so a copied monitor set to alert raises one. */
  copyOn?: boolean;
  /** Whether a backup may have alerted while this Canary was not running. */
  hasBackup?: boolean;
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
  /** Checks that gave no result because the home, or its route, could not be reached. */
  unclear: number;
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
  /** Monitors paused for maintenance in this tick's write batch. */
  maintenanceStarted: number;
  /** Monitors whose maintenance window ended and resumed in this tick's write batch. */
  maintenanceEnded: number;
  /** Raw `sync_out` setting, read in the tick's read batch so the copy check adds no query. */
  syncOut: string | null;
  /** Whether a monitor with reminders was already down, so `sendReminders` has something to read for. */
  remind: boolean;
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
 * When a keyword monitor's next check was due, in whole minutes: its last
 * result plus its interval, rounded to the nearest minute. A monitor never
 * checked is due at once, ahead of every checked one. Ordering keyword checks
 * by this, with the shorter interval first on a tie, keeps a 1-minute keyword
 * monitor from losing its turns to slower ones that happen to have an older
 * last result inside the keyword cap. A tie at the same due minute goes to
 * the shorter interval, so a 1-minute monitor keeps its rhythm when a group
 * of slower monitors comes due in the same minute.
 */
function keywordDueMinute(row: MonitorRecord): number {
  if (row.own_at === null) return Number.NEGATIVE_INFINITY;
  return Math.round((row.own_at + row.interval_seconds * 1000) / 60_000);
}

/**
 * A monitor showing "no data" because its home route gives no results. It
 * stays due every tick with the oldest result, so it goes last: a dead tunnel
 * must not take the slots of checks that work.
 */
function waitsForHome(row: MonitorRecord): number {
  return row.own_state === null && row.own_message !== null ? 1 : 0;
}

/**
 * Where port checks wait behind web checks (Cloudflare, see `maxSilentPorts`):
 * 0 for a web check, 1 for a port whose last check worked, 2 for a failing
 * one. Always 0 on Docker/Node.
 */
function portTurn(row: MonitorRecord, limits: Pick<TickLimits, "maxSilentPorts">): number {
  if (!isPortUrl(row.url) || limits.maxSilentPorts === Number.POSITIVE_INFINITY) return 0;
  return row.fail_count > 0 ? 2 : 1;
}

/**
 * On Cloudflare home checks on "no data" go before all ports for the first
 * `HOME_FIRST_MINUTES` of every `HOME_FIRST_EVERY` minutes. Web checks and
 * these are then chosen as if there were no ports, so a home check that would
 * always find a place within 5 minutes without ports finds one within
 * `HOME_FIRST_EVERY` with them: in this turn if 5 minutes of it are left, else
 * in the first 5 minutes of the next. A single minute has no such bound: monitors
 * that fall due together can fill it every time. Not the age of the last
 * result: while a tunnel stays down every home check is old, and they would
 * keep ports out for good.
 */
export const HOME_FIRST_MINUTES = 10;
export const HOME_FIRST_EVERY = 29;

/**
 * The home checks on "no data" that follow redirects and have their turn this
 * minute: once every interval, rounded up to whole minutes. They need 4 free
 * subrequests at once, which web checks may never leave together, so in their
 * turn they go before everything else. That is no more than the check budget
 * counts for them, so other checks still fit while home stays unreachable.
 *
 * The minute comes from the place in the list of all monitors that follow
 * redirects, which a result does not change. Consecutive places for the same
 * kind and interval spread the turns, so that they do not share a minute. If
 * more meet than fit, longer intervals go first.
 *
 * A turn in a minute without a completed tick is taken at the next tick, or a
 * minute that is missed every time could keep a check waiting for good. Only
 * the last `TURN_CATCH_UP_MINUTES` count, so that an outage of Canary itself
 * does not bring every turn at once.
 */
const TURN_CATCH_UP_MINUTES = 5;
function homeRedirectTurns(rows: readonly MonitorRecord[], now: number, limits: TickLimits, lastRunAt: number | null): MonitorRecord[] {
  if (limits.subrequests === Number.POSITIVE_INFINITY) return [];
  const minute = Math.floor(now / 60_000);
  // Without a last run, or with one ahead of a clock set back, only this minute counts.
  const last = lastRunAt === null || lastRunAt > now ? minute - 1 : Math.floor(lastRunAt / 60_000);
  const after = Math.max(last, minute - TURN_CATCH_UP_MINUTES);
  const hasTurn = (row: MonitorRecord, place: number): boolean => {
    const every = Math.ceil(row.interval_seconds / 60);
    return Math.floor((minute + place) / every) > Math.floor((after + place) / every);
  };
  return rows
    .filter((row) => row.follow_redirects && row.type === "pull" && !isPortUrl(row.url))
    .sort(
      (a, b) =>
        Number(hasBodyCheck(a)) - Number(hasBodyCheck(b)) || a.interval_seconds - b.interval_seconds || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .filter((row, place) => waitsForHome(row) && isCheckDue(row, now, limits) && hasTurn(row, place))
    .sort((a, b) => b.interval_seconds - a.interval_seconds);
}

function compareKeywordDue(a: MonitorRecord, b: MonitorRecord): number {
  const waits = waitsForHome(a) - waitsForHome(b);
  if (waits !== 0) return waits;
  const dueA = keywordDueMinute(a);
  const dueB = keywordDueMinute(b);
  if (dueA !== dueB) return dueA < dueB ? -1 : 1;
  if (a.interval_seconds !== b.interval_seconds) return a.interval_seconds - b.interval_seconds;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Choose the pull checks for a tick: due monitors, oldest result first (never
 * checked first), up to `maxChecks`, the subrequest budget and
 * `keywordChecksPerTick`. Keyword checks are ordered among their own slots by
 * when they were due and then by shorter interval (see `keywordDueMinute`),
 * leaving the order of monitors without a keyword alone. A keyword check over
 * the cap is left for the next tick without blocking the monitors behind it.
 * For the subrequest budget, selection stops at the first monitor that does
 * not fit, so one that follows redirects is not passed over by cheaper ones
 * and goes first on the next tick. Ports may use the places it leaves empty.
 * A home check on "no data" that does not fit stops nothing: it has its own
 * turn (see `homeRedirectTurns`).
 *
 * On Cloudflare the order is: web checks, ports that worked, the first
 * `maxSilentPorts` failing ports, home checks on "no data", the other failing
 * ports. A tick meets no more silent ports than that, so the others would only
 * hold places a home check needs to recover. In some minutes the home checks
 * go before all ports (see `HOME_FIRST_MINUTES`).
 *
 * `lastRunAt` is the start of the last completed tick.
 */
export function planChecks(rows: readonly MonitorRecord[], now: number, limits: TickLimits, lastRunAt: number | null = null): TickPlan {
  const homeTurn = Math.floor(now / 60_000) % HOME_FIRST_EVERY < HOME_FIRST_MINUTES ? 0.5 : 3;
  const turn = (row: MonitorRecord): number => portTurn(row, limits) || waitsForHome(row) * homeTurn;
  const first = homeRedirectTurns(rows, now, limits, lastRunAt);
  const base = rows
    .filter((row) => isCheckDue(row, now, limits) && !first.includes(row))
    .sort((a, b) => turn(a) - turn(b) || (a.own_at ?? -1) - (b.own_at ?? -1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const later = new Set(base.filter((row) => portTurn(row, limits) === 2).slice(limits.maxSilentPorts));
  base.sort((a, b) => Number(later.has(a)) - Number(later.has(b)));
  // Put the keyword monitors in due order into the keyword positions of the
  // base order; monitors without a keyword stay exactly where they were.
  const keywordRows = base.filter((row) => hasBodyCheck(row)).sort(compareKeywordDue);
  let keywordIndex = 0;
  const due = [...first, ...base.map((row) => (hasBodyCheck(row) ? keywordRows[keywordIndex++]! : row))];
  const checks: MonitorRecord[] = [];
  const deferred: MonitorRecord[] = [];
  let reserved = 0;
  let keywordChecks = 0;
  let webFull = false;
  for (const row of due) {
    if (checks.length >= limits.maxChecks || (webFull && portTurn(row, limits) === 0)) {
      deferred.push(row);
      continue;
    }
    const keyword = hasBodyCheck(row);
    if (keyword && keywordChecks >= limits.keywordChecksPerTick) {
      deferred.push(row);
      continue;
    }
    const cost = checkSubrequestCost(Boolean(row.follow_redirects), limits);
    if (reserved + cost > limits.subrequests) {
      deferred.push(row);
      webFull ||= !waitsForHome(row);
      continue;
    }
    reserved += cost;
    if (keyword) keywordChecks += 1;
    checks.push(row);
  }
  return { checks, deferred, reserved };
}

/**
 * Run `work` on every item, at most `concurrency` at once, in order of the
 * list. An item whose work answers false takes its place in the pool with it.
 * Returns how many items never started.
 */
async function runPool<T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<boolean>): Promise<number> {
  let next = 0;
  const runner = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      if (!(await work(item))) return;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner));
  return items.length - next;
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
    // Once windows a day after they ended; at most 40 are stored.
    adapter.prepare("DELETE FROM maintenance_windows WHERE mode = 'once' AND ends_at < ?").bind(now - DAY_MS),
  ];
}

/**
 * Store the tick's start as the last-run time (never moving it back), record
 * the not-running window still open for some monitors, and release the lease
 * — the last two only if this tick still holds the lease. It runs in the
 * tick's write batch, so it applies only when that batch succeeds. One row
 * written.
 */
function finishStatement(
  adapter: DbAdapter,
  startedAt: number,
  leaseId: string,
  pending: { from: number; to: number } | null,
): DbStatement {
  return adapter
    .prepare(
      `UPDATE scheduler_state SET
         last_run_at = MAX(COALESCE(last_run_at, 0), ?),
         gap_from = CASE WHEN lease_id = ? THEN ? ELSE gap_from END,
         gap_to = CASE WHEN lease_id = ? THEN ? ELSE gap_to END,
         lease_until = CASE WHEN lease_id = ? THEN 0 ELSE lease_until END,
         lease_id = CASE WHEN lease_id = ? THEN NULL ELSE lease_id END
       WHERE id = 1`,
    )
    .bind(startedAt, leaseId, pending?.from ?? null, leaseId, pending?.to ?? null, leaseId, leaseId);
}

/**
 * The origins a copied monitor may no longer be checked at, by monitor id. A
 * new route is remembered here, before its first check, so that a copied
 * monitor is never sent over the public internet once the route is gone.
 */
export async function copiedRoutesGone(
  adapter: DbAdapter,
  homeRoutes: HomeRoutes | undefined,
  seen: string | undefined,
): Promise<(id: string) => ReadonlySet<string>> {
  const routes = homeRoutes?.routes;
  const stored = parseHomeRoutesSeen(seen);
  const added = [...(routes?.keys() ?? [])].filter((origin) => !stored.origins.includes(origin));
  const origins = [...stored.origins, ...added];
  if (added.length > 0) {
    await writeSetting(adapter, HOME_ROUTES_SEEN_KEY, formatHomeRoutesSeen({ origins, held: stored.held }));
  }
  return (id) => {
    const held = stored.held.filter((entry) => entry.only.includes(id)).flatMap((entry) => entry.origins);
    return new Set([...origins, ...held].filter((origin) => !routes?.has(origin)));
  };
}

/** One check of a pull monitor, by its address: a port or a web check. */
export function checkMonitor(
  row: MonitorRecord,
  tools: CheckTools & { signal?: AbortSignal; clock?: () => number },
  goneRoutes: ReadonlySet<string>,
): Promise<PortCheckOutcome> {
  const { limits, connect, insecureFetch, homeRoutes, signal, clock: now } = tools;
  if (isPortUrl(row.url)) return runPortCheck(row, limits, { connect, signal, now });
  const doFetch: FetchLike = tools.fetch ?? ((input, init) => fetch(input, init));
  return runHttpCheck(row, limits, { fetch: doFetch, insecureFetch, homeRoutes, goneRoutes, signal, now });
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
  const leaseId = crypto.randomUUID();
  const report: TickReport = {
    ran: false,
    startedAt,
    lastRunAt: null,
    due: 0,
    checks: 0,
    deferred: 0,
    unclear: 0,
    results: 0,
    evaluations: 0,
    evaluationsDeferred: 0,
    stale: 0,
    subrequests: 0,
    written: 0,
    conflicts: 0,
    retention: false,
    resumed: 0,
    maintenanceStarted: 0,
    maintenanceEnded: 0,
    syncOut: null,
    remind: false,
  };

  const [claim, state, monitors, windowRows, syncOutRow, routesSeenRow] = await adapter.batch<Record<string, unknown>>([
    adapter
      .prepare(
        `INSERT INTO scheduler_state (id, last_run_at, lease_id, lease_until) VALUES (1, NULL, ?, ?)
         ON CONFLICT (id) DO UPDATE SET lease_id = excluded.lease_id, lease_until = excluded.lease_until
         WHERE scheduler_state.lease_until <= ?`,
      )
      .bind(leaseId, startedAt + limits.leaseMs, startedAt),
    adapter.prepare("SELECT last_run_at, gap_from, gap_to FROM scheduler_state WHERE id = 1"),
    // Unpaused monitors, maintenance pauses, and timed pauses that have ended, in one scan.
    adapter
      .prepare(
        `SELECT * FROM monitors
         WHERE paused = 0 OR pause_reason = 'maintenance' OR (paused_until IS NOT NULL AND paused_until <= ?)`,
      )
      .bind(startedAt),
    // Every window, in the same read batch (no extra query; no rows when there are none).
    adapter.prepare("SELECT * FROM maintenance_windows"),
    // The main's copy state, in the same read batch: no query when the copy is off.
    adapter.prepare("SELECT value FROM settings WHERE key = 'sync_out'"),
    adapter.prepare("SELECT value FROM settings WHERE key = ?").bind(HOME_ROUTES_SEEN_KEY),
  ]);
  report.syncOut = (syncOutRow?.results[0] as { value: string } | undefined)?.value ?? null;
  if ((claim?.meta.changes ?? 0) === 0) return report;
  report.ran = true;

  try {
    const context: EngineContext = { ...schedulerContext(state?.results[0]), copyOn: options.copyOn === true };
    const lastRunAt = context.lastRunAt;
    report.lastRunAt = lastRunAt;
    const monitorRows = (monitors?.results ?? []) as unknown as MonitorRecord[];
    report.remind = monitorRows.some((row) => row.remind_hours !== null && row.state === "down");
    const windows = ((windowRows?.results ?? []) as unknown as MaintenanceWindowRecord[]).map((row) =>
      parseMaintenanceWindow({ ...row }),
    );
    const active = activeMaintenanceByMonitor(
      windows,
      monitorRows.map((row) => row.id),
      startedAt,
    );
    // Windows first: monitors they pause or resume are written, not checked.
    const maintenance = maintenanceRequests(monitorRows, active, startedAt);
    const maintenanceOps = maintenance.requests;
    const handled = new Set(maintenanceOps.map((request) => request.monitorId));
    report.maintenanceStarted = maintenance.started;
    report.maintenanceEnded = maintenance.ended;
    const rows = new Map<string, MonitorRecord>();
    const resuming: MonitorRecord[] = [];
    const writeRows = new Map<string, MonitorRecord>();
    for (const raw of monitorRows) {
      const row = { ...raw };
      writeRows.set(row.id, row);
      if (handled.has(row.id)) continue;
      if (row.paused === 0) rows.set(row.id, row);
      else if (row.pause_reason !== "maintenance" && row.paused_until !== null && row.paused_until <= startedAt) {
        resuming.push(row);
      }
    }

    const plan = planChecks([...rows.values()], startedAt, limits, lastRunAt);
    report.due = plan.checks.length + plan.deferred.length;
    report.deferred = plan.deferred.length;

    const goneRoutes = await copiedRoutesGone(
      adapter,
      options.homeRoutes,
      (routesSeenRow?.results[0] as { value: string } | undefined)?.value,
    );

    const results = new Map<string, { result: CheckResult; key: string }>();
    /** Failures that count only if the tunnel works. */
    const doubted = new Map<string, { result: CheckResult; key: string }>();
    const unclear = new Map<string, string>();
    /** False when the check may still hold its connection. */
    const runCheck = async (row: MonitorRecord): Promise<boolean> => {
      const timeoutMs = effectiveTimeoutMs(row, limits);
      if (options.signal?.aborted || clock() - wallStart + timeoutMs > limits.deadlineMs) {
        report.deferred += 1;
        return true;
      }
      report.checks += 1;
      const outcome = await checkMonitor(row, { ...options, clock }, goneRoutes(row.id));
      report.subrequests += outcome.subrequests;
      if (outcome.result) {
        (outcome.needsTunnel ? doubted : results).set(row.id, { result: outcome.result, key: pullCheckKey(row) });
      } else if (outcome.unclear !== undefined) unclear.set(row.id, outcome.unclear);
      else report.deferred += 1;
      return outcome.silent !== true || limits.maxSilentPorts === Number.POSITIVE_INFINITY;
    };
    const last = (row: MonitorRecord): boolean => portTurn(row, limits) > 0;
    await runPool(plan.checks.filter((row) => !last(row)), limits.concurrency, runCheck);
    report.deferred += await runPool(plan.checks.filter(last), limits.maxSilentPorts, runCheck);
    if (doubted.size > 0 && options.signal?.aborted) report.deferred += doubted.size;
    else if (doubted.size > 0) {
      // Once for all of them, and after the last check: a tunnel that went
      // down during the checks is then seen as down.
      const check = options.homeRoutes?.check ?? null;
      if (check !== null) report.subrequests += 1;
      const alive = check !== null && (await tunnelAlive(check));
      for (const [id, checked] of doubted) {
        if (alive) results.set(id, checked);
        else unclear.set(id, HOME_UNREACHABLE);
      }
    }
    report.unclear = unclear.size;

    const requests: OperationRequest[] = [...maintenanceOps];
    const evaluations: MonitorRecord[] = [];
    for (const row of rows.values()) {
      const checked = results.get(row.id);
      const reason = unclear.get(row.id);
      if (checked) {
        const { result, key } = checked;
        requests.push({
          monitorId: row.id,
          operation: {
            kind: "pull",
            input: { status: result.status, message: result.message, at: startedAt, latencyMs: result.latencyMs, checkedKey: key, previousAt: row.own_at },
          },
        });
      } else if (reason !== undefined && isNoResultDue(row, startedAt, reason)) {
        requests.push({
          monitorId: row.id,
          operation: { kind: "no_result", at: startedAt, message: reason, checkedKey: pullCheckKey(row) },
        });
      } else if (isEvaluationDue(row, startedAt, context)) {
        evaluations.push(row);
      }
    }
    // Timed pauses that ended resume in the same write batch; the engine
    // checks the end time again on the row it writes. They are checked from
    // the next tick on.
    for (const row of resuming) {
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
    const outage = contextOutage(context, startedAt);
    const open = outage !== null && waiting.some((row) => row.evaluated_at !== null && row.evaluated_at < outage.to);
    const extraStatements = [finishStatement(adapter, startedAt, leaseId, open ? outage : null)];
    const gap = options.hasBackup ? outageWindow(lastRunAt, startedAt) : null;
    if (gap !== null) extraStatements.push(restartRemindersStatement(adapter, gap));
    if (lastRunAt === null || hourStart(lastRunAt) !== hourStart(startedAt)) {
      extraStatements.push(...retentionStatements(adapter, startedAt, rows.size));
      report.retention = true;
    }
    const outcomes: MutationOutcome[] = await commitOperations(adapter, requests, context, { rows: writeRows, extraStatements });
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
