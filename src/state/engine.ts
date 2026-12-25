import type { DbAdapter, DbStatement } from "../db/types.ts";
import { DEFAULT_FAILURES_FOR_DOWN } from "../scheduler/limits.ts";

export type MonitorState = "up" | "degraded" | "down";
export type MonitorType = "push" | "pull";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
/**
 * The `settings` row with the admin list's copy of every monitor's settled
 * days (see src/api/history.ts). A write that adds to a day the copy holds
 * marks it stale.
 */
export const DAYS_SNAPSHOT_KEY = "days_snapshot";
export const RESULTS_LIMIT = 60;
/** Messages are cut to this many Unicode characters (code points). */
export const MESSAGE_LIMIT = 512;
export const SUBCHECK_LIMIT = 20;
/**
 * The longest window in which an identical push is dropped. A main push uses
 * the smaller of this and the monitor's grace; a sub-check push with a TTL is
 * never dropped.
 */
export const DEDUPE_WINDOW_MS = 30_000;
/**
 * A scheduler that last ran longer ago than this is taken as "Canary was not
 * running" from its last run until now. On Cloudflare one tick can fail (its
 * write fails, or it is killed while holding its 90 s lease, so the next tick
 * is skipped too): the last run is then 180 s old at the next tick that runs.
 * 240 s covers that plus 60 s of cron jitter. The cost: a real outage shorter
 * than this is not seen, so a deadline that passed in it counts as missed.
 */
export const OUTAGE_GAP_MS = 240_000;
/**
 * How long past its next check a monitor without a result keeps its state:
 * one missed check changes nothing, the next one a minute later does.
 */
export const NO_RESULT_AFTER_MS = 30_000;
/** One initial attempt plus up to three retries after a lost race. */
export const MAX_WRITE_ATTEMPTS = 4;
/**
 * The monitor's own pushes may be written this many times their expected
 * number per clock hour, and never fewer than the monitor's
 * `push_limit_per_hour`. Above that, a push is still written once half an
 * interval has passed since the last written one.
 */
export const PUSH_ALLOWANCE_FACTOR = 2;
/**
 * All sub-checks of one monitor share at least this many D1 rows written per
 * clock hour: their pushes, the state changes those cause, and TTL expiries.
 * See `subcheckRowsPerHour` for monitors pushed more often than every minute.
 */
export const SUBCHECK_ROWS_PER_HOUR = 1500;
/**
 * Rows per expected push in the sub-check budget, so that 20 sub-checks pushed
 * once per interval fit at any interval: 25 × 60 = 1,500 at 1 minute.
 */
export const SUBCHECK_ROWS_PER_PUSH = 25;
/** D1 rows written per statement kind, index entries included. */
export const ROW_COST = {
  /** The monitor row; no index covers a column it changes. */
  monitor: 1,
  /** The row, two indexes and the AUTOINCREMENT sequence. */
  event: 4,
  /**
   * An alert, charged when it is raised: the row and the AUTOINCREMENT
   * sequence (2), and its delete once delivered or given up (1). Sending is
   * charged per monitor and tick instead (`ALERT_SEND_ROWS_PER_TICK`), since
   * one request carries all of a monitor's waiting alerts.
   */
  alert: 3,
  /** The row and its primary-key index when new; 1 when updated. */
  rollup: 2,
} as const;

export const RETENTION = {
  hourlyMs: 7 * DAY_MS,
  dailyMs: 365 * DAY_MS,
  eventsMs: 90 * DAY_MS,
} as const;

export const SUBCHECK_NAME_PATTERN = /^[A-Za-z0-9._ -]{1,64}$/;

export interface SubCheck {
  name: string;
  /** The pushed state, or `degraded` once the TTL has passed. */
  state: MonitorState;
  /** The pushed message, or "expired". */
  message: string;
  /** Time of the last written push for this sub-check. */
  updated_at: number;
  /** The TTL from the last push, or null when the sub-check never expires. */
  ttl_seconds: number | null;
  /**
   * When the TTL runs out (or ran out). Kept after expiry: time after it is
   * inferred, not reported, and is no data while Canary was not running.
   */
  expires_at: number | null;
  /** Start of the clock hour counted by `rows_hour_count`. Missing means 0. */
  rows_hour_start?: number;
  /**
   * Rows charged to this sub-check in that hour, towards the monitor's shared
   * `SUBCHECK_ROWS_PER_HOUR`. Missing means 0.
   */
  rows_hour_count?: number;
}

export interface ResultEntry {
  at: number;
  /** The result itself: a failed pull check is `down` even when the monitor's state is kept. */
  status: MonitorState;
  message: string;
  latency_ms: number | null;
}

/** One row of `monitors`, in the column names used by SQL. */
export interface MonitorRecord {
  id: string;
  name: string;
  type: MonitorType;
  interval_seconds: number;
  grace_seconds: number;
  url: string | null;
  method: string;
  expected_status: number | null;
  timeout_ms: number;
  latency_threshold_ms: number | null;
  follow_redirects: number;
  /** Text that must appear in the response body; null means no keyword check (migration 0010). */
  keyword: string | null;
  /** 1 when the keyword must not appear (migration 0015). */
  keyword_inverted: number;
  /** Dotted path into a JSON body, and the value it must have; both null or both set (0015). */
  json_path: string | null;
  json_value: string | null;
  /** Failed checks in a row that make a pull monitor `down`, 1 to 10 (migration 0021). */
  failures_for_down: number;
  /** 1 when the check skips TLS certificate verification for its own host (Docker/Node only). */
  ignore_tls: number;
  /** The login and the request headers, each stored with its origin (migration 0019). Secrets. */
  basic_auth: string | null;
  request_headers: string | null;
  /** The admin list's group, or null for none (migration 0009). Never public. */
  group_name: string | null;
  /** The main Canary's monitor id this row is a copy of; null for a monitor made here (migration 0011). */
  copied_from: string | null;
  /** 1 when a copied monitor alerts through this Canary's own channel. */
  sync_alerts: number;
  push_token: string | null;
  notify_type: "telegram" | "webhook" | null;
  /** Which webhook-style service; null is a plain webhook (migration 0014). */
  notify_service: "discord" | "ntfy" | "gotify" | null;
  /** The ntfy or Gotify token, bound to its server (`bindToken`). */
  notify_ntfy_token: string | null;
  notify_webhook_url: string | null;
  notify_telegram_bot_token: string | null;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: number;
  /** Hours between reminders while the monitor stays down; null means none (migration 0016). */
  remind_hours: number | null;
  visibility: "off" | "status" | "details";
  paused: number;
  /** When a paused monitor resumes by itself (epoch ms); null means open-ended. */
  paused_until: number | null;
  /**
   * When the monitor's effective state last became `up`, from down, degraded
   * or no data (epoch ms); null if it has not. Backup mode reads it as
   * `aliveSince`; written in the row update of the change itself, so it costs
   * no extra write.
   */
  up_since: number | null;
  /**
   * Why the monitor is paused: `manual` (also NULL, for rows from before
   * maintenance windows) or `maintenance` (set by an active window). NULL
   * while unpaused. A manual pause is never undone by a window ending.
   */
  pause_reason: "manual" | "maintenance" | null;
  state: MonitorState | null;
  /**
   * The last effective state the monitor had, kept while `state` is no data
   * after an outage, so the next change is compared with it and alerts are
   * neither lost nor repeated.
   */
  last_state: MonitorState | null;
  own_state: MonitorState | null;
  own_message: string | null;
  own_at: number | null;
  fail_count: number;
  subchecks: string;
  results: string;
  evaluated_at: number | null;
  deadline_at: number | null;
  open_hour: number;
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
  push_hour_start: number;
  push_hour_count: number;
  push_limit_per_hour: number;
  rev: string;
  created_at: number;
  updated_at: number;
}

export interface MutationOutcome {
  ok: boolean;
  written: boolean;
  state: MonitorState | null;
  previousState: MonitorState | null;
  changed: boolean;
  events: number;
  alerts: number;
  attempts: number;
  duplicate?: boolean;
  /**
   * Set on sub-check pushes: true while the monitor itself has never been
   * pushed. The state is then "no data" whatever the sub-checks say. After an
   * outage the state can also be "no data" with this false: the monitor was
   * pushed before and is waiting for its next push.
   */
  awaitingMainPush?: boolean;
  /** `stale`: a pull result older than the row's last result, or for check settings since changed. */
  reason?: "not_found" | "conflict" | "invalid" | "rate_limited" | "stale";
  message?: string;
  retryAfterSeconds?: number;
}

export interface PushInput {
  status: MonitorState;
  message?: string;
  at: number;
  /** When set, updates only this sub-check. */
  check?: string;
  /** Sub-check TTL in seconds; omitted or null means the sub-check never expires. */
  ttlSeconds?: number | null;
  /** Optional latency (`ping=`) in milliseconds, stored with a main push result. */
  latencyMs?: number | null;
}

export interface PullResultInput {
  status: MonitorState;
  message?: string;
  at: number;
  latencyMs?: number | null;
  /**
   * `pullCheckKey` of the row the check ran for. When set and the row's
   * check settings changed since, the result is dropped: it answers for the
   * old target.
   */
  checkedKey?: string;
}

/** Facts from outside the monitor row that an evaluation needs. */
export interface EngineContext {
  /**
   * The scheduler's last run before this write, or null when there is no
   * record of one. If it is more than `OUTAGE_GAP_MS` ago, Canary was not
   * running from then until now.
   */
  lastRunAt: number | null;
  /**
   * A not-running window the scheduler found but has not yet closed for every
   * monitor, because a tick evaluates a bounded number. Monitors evaluated
   * before its end still get it, also after `lastRunAt` has moved on.
   */
  pendingOutage?: { from: number; to: number } | null;
  /**
   * The highest `push_limit_per_hour` the target allows now. A monitor that
   * stored a higher one (allowed by an earlier version) is held to this.
   */
  pushLimitCap?: number;
  /**
   * Whether the settings copy is on here. A copied monitor set to alert then
   * raises its alert even when it has no stored channel, because delivery
   * chooses the backup's own channel.
   */
  copyOn?: boolean;
}

export type MonitorOperation =
  | { kind: "push"; input: PushInput }
  | { kind: "pull"; input: PullResultInput }
  | { kind: "evaluate"; at: number }
  /** A check ran, but its home route gave no result; `message` says why. */
  | { kind: "no_result"; at: number; message: string; checkedKey: string }
  | {
      kind: "set_paused";
      paused: boolean;
      until?: number | null;
      at: number;
      /** Leave a monitor with an open-ended pause as it is (pause-all with a duration). */
      keepOpenEnded?: boolean;
      /** Resume only if the timed pause has ended at `at` (the automatic resume). */
      onlyIfDue?: boolean;
      /** Resume only if the pause was set by a maintenance window. */
      onlyIfMaintenance?: boolean;
      /** Why this pause is set; defaults to `manual`. */
      reason?: "manual" | "maintenance";
      /** A maintenance pause: when its window began, where the clock stops. */
      from?: number;
      /** A maintenance pause may replace a manual pause that is not due (an explicit resume). */
      overrideManual?: boolean;
    }
  | { kind: "reschedule"; at: number; interval_seconds: number; grace_seconds: number };

export interface OperationRequest {
  monitorId: string;
  operation: MonitorOperation;
}

const STATE_RANK: Record<MonitorState, number> = { up: 0, degraded: 1, down: 2 };

export function hourStart(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

export function dayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/** Cut to `MESSAGE_LIMIT` code points, never through a surrogate pair. */
export function truncateMessage(message: string | undefined | null): string {
  const text = (message ?? "").toWellFormed();
  if (text.length <= MESSAGE_LIMIT) return text;
  let count = 0;
  let index = 0;
  for (const char of text) {
    if (count === MESSAGE_LIMIT) return text.slice(0, index);
    count += 1;
    index += char.length;
  }
  return text;
}

export function isValidSubCheckName(name: string): boolean {
  return SUBCHECK_NAME_PATTERN.test(name);
}

export function worstState(states: readonly MonitorState[]): MonitorState | null {
  let worst: MonitorState | null = null;
  for (const state of states) {
    if (worst === null || STATE_RANK[state] > STATE_RANK[worst]) worst = state;
  }
  return worst;
}

/**
 * Effective state: "no data" until the monitor has a result of its own, even
 * when a sub-check is `down`; otherwise the worst of its own and sub-checks.
 */
export function effectiveState(
  ownState: MonitorState | null,
  subchecks: readonly SubCheck[],
): MonitorState | null {
  if (ownState === null) return null;
  return worstState([ownState, ...subchecks.map((check) => check.state)]);
}

/**
 * The words for the state a monitor now has: the message of the sub-check
 * that is worst, or the monitor's own message.
 */
function effectiveMessage(row: MonitorRecord, subchecks: readonly SubCheck[]): string {
  const state = effectiveState(row.own_state, subchecks);
  const worst = subchecks.find((check) => check.state === state);
  return (worst !== undefined && state !== row.own_state ? worst.message : row.own_message) || state || "";
}

/**
 * The words for a change this result causes. The first state after no data can
 * come from a sub-check that failed before it, so then the result's own text is not the reason.
 */
function changeMessage(draft: MonitorWrite, previous: MonitorState | null, message: string): string {
  return previous === null ? effectiveMessage(draft.row, draft.subchecks) : message;
}

/**
 * A pull failure keeps the current state until `failuresForDown` in a row; any
 * other result is the state.
 */
export function pullOwnState(
  current: MonitorState | null,
  status: MonitorState,
  failCount: number,
  failuresForDown: number,
): MonitorState | null {
  if (status !== "down") return status;
  return failCount >= failuresForDown ? "down" : current;
}

/** Every change between states alerts; a first known state alerts only when it is `down`. */
export function shouldAlert(from: MonitorState | null, to: MonitorState): boolean {
  return from !== null || to === "down";
}

/**
 * The words for a change, naming both states: only a change to `up` is
 * "recovered", and `down` to `degraded` is "partially recovered, still degraded".
 */
export function alertLabel(from: MonitorState | null, to: MonitorState): string {
  if (from === null) return `${to} (no data before)`;
  if (to === "up") return `recovered (was ${from})`;
  if (from === "down" && to === "degraded") return "partially recovered, still degraded (was down)";
  return `${to} (was ${from})`;
}

export function alertMessage(name: string, from: MonitorState | null, to: MonitorState): string {
  return `${name}: ${alertLabel(from, to)}`;
}

/**
 * The monitor's own pushes written in a clock hour before the half-interval
 * rule applies.
 */
export function pushAllowancePerHour(limitPerHour: number, intervalSeconds: number): number {
  return Math.max(limitPerHour, PUSH_ALLOWANCE_FACTOR * Math.ceil(3600 / intervalSeconds));
}

/**
 * The rows all sub-checks of a monitor share per clock hour: never fewer than
 * `SUBCHECK_ROWS_PER_HOUR`, and more when the interval is under a minute.
 */
export function subcheckRowsPerHour(intervalSeconds: number): number {
  return Math.max(SUBCHECK_ROWS_PER_HOUR, SUBCHECK_ROWS_PER_PUSH * Math.ceil(3600 / intervalSeconds));
}

/** Rows charged to a sub-check in the clock hour starting at `windowStart`. */
function subcheckRowsInHour(check: SubCheck, windowStart: number): number {
  return (check.rows_hour_start ?? 0) === windowStart ? (check.rows_hour_count ?? 0) : 0;
}

/** Rows all sub-checks of a monitor were charged in the clock hour starting at `windowStart`. */
export function subcheckRowsUsed(subchecks: readonly SubCheck[], windowStart: number): number {
  let used = 0;
  for (const check of subchecks) used += subcheckRowsInHour(check, windowStart);
  return used;
}

function chargeSubcheck(check: SubCheck, windowStart: number, rows: number): void {
  // A write stamped before a newer hour already counted goes to that hour,
  // so it never resets the newer hour's count.
  const hour = Math.max(windowStart, check.rows_hour_start ?? 0);
  check.rows_hour_count = subcheckRowsInHour(check, hour) + rows;
  check.rows_hour_start = hour;
}

/** The not-running window implied by the scheduler's last run, if any. */
export function outageWindow(lastRunAt: number | null, now: number): { from: number; to: number } | null {
  if (lastRunAt === null || now - lastRunAt <= OUTAGE_GAP_MS) return null;
  return { from: lastRunAt, to: now };
}

/**
 * The not-running window an evaluation at `now` applies: a new gap since the
 * last run, a pending one the scheduler has not closed for every monitor, or
 * both merged.
 */
export function contextOutage(context: EngineContext, now: number): { from: number; to: number } | null {
  const fresh = outageWindow(context.lastRunAt, now);
  const pending = context.pendingOutage ?? null;
  if (pending === null) return fresh;
  if (fresh === null) return { from: pending.from, to: Math.min(pending.to, now) };
  return { from: Math.min(pending.from, fresh.from), to: now };
}

/** The settings a pull check's result depends on; a result is dropped when they changed during the check. */
export function pullCheckKey(row: MonitorRecord): string {
  return JSON.stringify([
    row.type,
    row.url,
    row.method,
    row.expected_status,
    row.timeout_ms,
    row.latency_threshold_ms,
    row.follow_redirects,
    row.ignore_tls,
    row.keyword ?? null,
    row.keyword_inverted ?? 0,
    row.json_path ?? null,
    row.json_value ?? null,
    row.basic_auth ?? null,
    row.request_headers ?? null,
  ]);
}

function parseSubchecks(raw: string): SubCheck[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SubCheck[]) : [];
  } catch {
    return [];
  }
}

function parseResults(raw: string): ResultEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ResultEntry[]) : [];
  } catch {
    return [];
  }
}

function periodMs(row: MonitorRecord): number {
  return (row.interval_seconds + row.grace_seconds) * 1000;
}

/**
 * The earliest time after `evaluated_at` at which the monitor changes without
 * a new result: a push deadline, a sub-check expiry, or the end of the open
 * hour while there is time to close. Null when nothing is pending, including
 * paused monitors and monitors that were never evaluated. A scheduler selects
 * monitors with `isEvaluationDue(row, now, context)`, which also covers a gap
 * in the scheduler's runs.
 */
export function nextEvaluationAt(row: MonitorRecord): number | null {
  if (row.paused || row.evaluated_at === null) return null;
  const from = row.evaluated_at;
  let next: number | null = null;
  const consider = (at: number): void => {
    if (at > from && (next === null || at < next)) next = at;
  };
  if (row.state !== null || row.up_ms > 0 || row.degraded_ms > 0 || row.down_ms > 0) {
    consider(hourStart(from) + HOUR_MS);
  }
  if (row.type === "push" && row.deadline_at !== null && row.own_state !== "down") {
    consider(row.deadline_at);
  }
  for (const check of parseSubchecks(row.subchecks)) {
    if (check.expires_at !== null) consider(check.expires_at);
  }
  return next;
}

/**
 * Whether an evaluation at `now` has anything to do. After a gap in the
 * scheduler's runs every monitor with time to account is due, so the first
 * tick after the gap closes it for all of them before `lastRunAt` moves on.
 */
export function isEvaluationDue(row: MonitorRecord, now: number, context: EngineContext): boolean {
  const next = nextEvaluationAt(row);
  if (next !== null && next <= now) return true;
  if (row.paused || row.evaluated_at === null || row.evaluated_at >= now) return false;
  const hasTime = row.state !== null || row.up_ms > 0 || row.degraded_ms > 0 || row.down_ms > 0;
  const outage = contextOutage(context, now);
  return hasTime && outage !== null && row.evaluated_at < outage.to;
}

interface RollupRow {
  monitor_id: string;
  bucket: number;
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
}

interface EventRow {
  monitor_id: string;
  from_state: MonitorState | null;
  to_state: MonitorState;
  message: string;
  created_at: number;
}

interface AlertRow {
  monitor_id: string;
  from_state: MonitorState | null;
  to_state: MonitorState;
  message: string;
  created_at: number;
  next_attempt_at: number;
}

/** The new row for one monitor and everything its write inserts. */
export interface MonitorWrite {
  /** The row this write was computed from; its `rev` guards the update. */
  previous: MonitorRecord;
  /** The new row, with a fresh `rev`. */
  row: MonitorRecord;
  subchecks: SubCheck[];
  results: ResultEntry[];
  hourly: Map<number, RollupRow>;
  daily: Map<number, RollupRow>;
  events: EventRow[];
  alerts: AlertRow[];
  awaitingMainPush?: boolean;
  /** Rows already charged to sub-checks by TTL expiries in this write. */
  expiryRowsCharged: number;
}

/**
 * The D1 rows a write costs at most, index entries included. A rollup that
 * only adds to an existing row costs 1, so this can count 1 too many.
 */
export function writeRowCost(write: MonitorWrite): number {
  return (
    ROW_COST.monitor +
    ROW_COST.rollup * (write.hourly.size + write.daily.size) +
    ROW_COST.event * write.events.length +
    ROW_COST.alert * write.alerts.length
  );
}

export type MonitorPlan =
  | { kind: "skip"; outcome: MutationOutcome }
  | { kind: "write"; write: MonitorWrite };

function createDraft(row: MonitorRecord): MonitorWrite {
  return {
    previous: row,
    row: { ...row },
    subchecks: parseSubchecks(row.subchecks),
    results: parseResults(row.results),
    hourly: new Map(),
    daily: new Map(),
    events: [],
    alerts: [],
    expiryRowsCharged: 0,
  };
}

function addRollup(map: Map<number, RollupRow>, monitorId: string, bucket: number, row: MonitorRecord): void {
  const existing = map.get(bucket);
  if (existing) {
    existing.up_ms += row.up_ms;
    existing.degraded_ms += row.degraded_ms;
    existing.down_ms += row.down_ms;
  } else {
    map.set(bucket, {
      monitor_id: monitorId,
      bucket,
      up_ms: row.up_ms,
      degraded_ms: row.degraded_ms,
      down_ms: row.down_ms,
    });
  }
}

function flushOpenHour(draft: MonitorWrite, nextHourStart: number): void {
  const row = draft.row;
  if (row.up_ms > 0 || row.degraded_ms > 0 || row.down_ms > 0) {
    addRollup(draft.hourly, row.id, row.open_hour, row);
    addRollup(draft.daily, row.id, dayStart(row.open_hour), row);
  }
  row.up_ms = 0;
  row.degraded_ms = 0;
  row.down_ms = 0;
  row.open_hour = nextHourStart;
}

function ensureOpenHour(draft: MonitorWrite, hour: number): void {
  if (draft.row.open_hour !== hour) flushOpenHour(draft, hour);
}

function addTime(row: MonitorRecord, state: MonitorState, ms: number): void {
  if (state === "up") row.up_ms += ms;
  else if (state === "degraded") row.degraded_ms += ms;
  else row.down_ms += ms;
}

function recordStateChange(
  draft: MonitorWrite,
  previous: MonitorState | null,
  to: MonitorState | null,
  message: string,
  eventAt: number,
  alertAt: number,
  context: EngineContext,
): void {
  if (to === null) return;
  // No data after an outage is not a state: compare with the last known one.
  const from = previous ?? draft.row.last_state;
  draft.row.last_state = to;
  if (from === to) return;
  draft.events.push({
    monitor_id: draft.row.id,
    from_state: from,
    to_state: to,
    message,
    created_at: eventAt,
  });
  const alerts = draft.row.notify_type !== null ||
    (context.copyOn === true && draft.row.copied_from !== null && draft.row.sync_alerts === 1);
  if (alerts && shouldAlert(from, to)) {
    draft.alerts.push({
      monitor_id: draft.row.id,
      from_state: from,
      to_state: to,
      message: alertMessage(draft.row.name, from, to),
      created_at: alertAt,
      next_attempt_at: alertAt,
    });
  }
}

interface Transition {
  kind: "deadline" | "expiry";
  at: number;
  name?: string;
}

/** The time from which the current state is inferred rather than reported by a result. */
function inferredFrom(row: MonitorRecord, subchecks: readonly SubCheck[]): number {
  let at = Number.POSITIVE_INFINITY;
  if (row.own_state !== null && row.deadline_at !== null) at = Math.min(at, row.deadline_at);
  for (const check of subchecks) {
    if (check.expires_at !== null) at = Math.min(at, check.expires_at);
  }
  return at;
}

/**
 * Credit [from, to) to the current state, split and flushed at hour ends.
 * A state is credited until its deadline whatever the gap. After it, pull
 * time is no data, and inferred time is no data where Canary was not running.
 */
function creditSpan(
  draft: MonitorWrite,
  from: number,
  to: number,
  outage: { from: number; to: number } | null,
): void {
  if (to <= from) return;
  const row = draft.row;
  const state = effectiveState(row.own_state, draft.subchecks);
  const inferred = inferredFrom(row, draft.subchecks);
  const pullDeadline = row.type === "pull" ? row.deadline_at : null;
  const breakpoints: (number | null | undefined)[] = [inferred, pullDeadline, outage?.from, outage?.to];
  if (row.own_state !== null) breakpoints.push(row.deadline_at);
  for (const check of draft.subchecks) breakpoints.push(check.expires_at);
  // A `down` still within its own deadline or TTL is reported, and makes the
  // worst-of `down` whatever the inferred parts would have been.
  const reportedDown = (at: number): boolean =>
    (row.own_state === "down" && (row.deadline_at === null || at < row.deadline_at)) ||
    draft.subchecks.some((check) => check.state === "down" && (check.expires_at === null || at < check.expires_at));
  const credited = (at: number): boolean => {
    if (pullDeadline !== null && at >= pullDeadline) return false;
    if (outage !== null && at >= inferred && at >= outage.from && at < outage.to) return reportedDown(at);
    return true;
  };

  let cursor = from;
  while (cursor < to) {
    const hour = hourStart(cursor);
    const hourEnd = hour + HOUR_MS;
    ensureOpenHour(draft, hour);
    let end = Math.min(to, hourEnd);
    for (const point of breakpoints) {
      if (point !== null && point !== undefined && point > cursor && point < end) end = point;
    }
    if (state !== null && credited(cursor)) addTime(row, state, end - cursor);
    cursor = end;
    if (cursor === hourEnd) flushOpenHour(draft, hourEnd);
  }
}

/**
 * A push deadline or sub-check expiry that passed while Canary was running.
 * An expiry is charged to the sub-check's hour of `now`: the monitor row plus
 * the event and alert it causes.
 */
function applyTransition(draft: MonitorWrite, transition: Transition, now: number, context: EngineContext): void {
  const previous = draft.row.state;
  const events = draft.events.length;
  const alerts = draft.alerts.length;
  let message: string;
  let expired: SubCheck | undefined;
  if (transition.kind === "deadline") {
    draft.row.own_state = "down";
    draft.row.own_message = "missed push";
    message = "missed push";
  } else {
    expired = draft.subchecks.find((entry) => entry.name === transition.name);
    if (!expired) return;
    expired.state = "degraded";
    expired.message = "expired";
    message = "expired";
  }
  const next = effectiveState(draft.row.own_state, draft.subchecks);
  draft.row.state = next;
  recordStateChange(draft, previous, next, message, transition.at, now, context);
  if (expired) {
    const rows =
      ROW_COST.monitor +
      ROW_COST.event * (draft.events.length - events) +
      ROW_COST.alert * (draft.alerts.length - alerts);
    chargeSubcheck(expired, hourStart(now), rows);
    draft.expiryRowsCharged += rows;
  }
}

/**
 * A push deadline or sub-check expiry that passed while Canary was not
 * running: the sender may have pushed and been refused, so nothing is marked
 * missed. The monitor goes to no data and gets a full interval + grace from
 * now, also when it was already no data from an earlier outage; a sub-check
 * gets its TTL again from now. No event or alert: `last_state` keeps the
 * state from before, for the next comparison. A monitor pushed as `down` is
 * not handled here and stays `down`.
 */
function applyOverdueAfterOutage(draft: MonitorWrite, transition: Transition, now: number): void {
  if (transition.kind === "deadline") {
    draft.row.own_state = null;
    draft.row.own_message = null;
    draft.row.deadline_at = now + periodMs(draft.row);
    return;
  }
  const check = draft.subchecks.find((entry) => entry.name === transition.name);
  if (check && check.ttl_seconds !== null) check.expires_at = now + check.ttl_seconds * 1000;
}

/**
 * Move `evaluated_at` forward to `now`, crediting elapsed time to the states
 * the monitor was in and applying any push deadline or sub-check expiry.
 */
function advance(draft: MonitorWrite, now: number, context: EngineContext): void {
  const row = draft.row;
  if (row.evaluated_at === null) {
    row.evaluated_at = now;
    row.open_hour = hourStart(now);
    row.up_ms = 0;
    row.degraded_ms = 0;
    row.down_ms = 0;
    row.state = effectiveState(row.own_state, draft.subchecks);
    return;
  }
  const start = row.evaluated_at;
  if (now <= start) return;

  const outage = contextOutage(context, now);
  const duringOutage = (at: number): boolean => outage !== null && at >= outage.from && at <= outage.to;
  const transitions: Transition[] = [];
  const overdue: Transition[] = [];

  if (
    row.type === "push" &&
    row.own_state !== "down" &&
    row.deadline_at !== null &&
    row.deadline_at > start &&
    row.deadline_at <= now
  ) {
    const transition: Transition = { kind: "deadline", at: row.deadline_at };
    if (duringOutage(transition.at)) overdue.push(transition);
    else transitions.push(transition);
  }
  for (const check of draft.subchecks) {
    if (check.expires_at !== null && check.expires_at > start && check.expires_at <= now) {
      const transition: Transition = { kind: "expiry", at: check.expires_at, name: check.name };
      if (duringOutage(transition.at)) overdue.push(transition);
      else transitions.push(transition);
    }
  }
  transitions.sort((a, b) => {
    if (a.at !== b.at) return a.at - b.at;
    if (a.kind === b.kind) return 0;
    return a.kind === "deadline" ? -1 : 1;
  });

  let cursor = start;
  for (const transition of transitions) {
    creditSpan(draft, cursor, transition.at, outage);
    cursor = transition.at;
    applyTransition(draft, transition, now, context);
  }
  creditSpan(draft, cursor, now, outage);
  for (const transition of overdue) applyOverdueAfterOutage(draft, transition, now);

  row.evaluated_at = now;
  row.state = effectiveState(row.own_state, draft.subchecks);
}

function trimResults(results: ResultEntry[]): void {
  if (results.length > RESULTS_LIMIT) results.splice(0, results.length - RESULTS_LIMIT);
}

function isState(value: unknown): value is MonitorState {
  return value === "up" || value === "degraded" || value === "down";
}

function baseOutcome(row: MonitorRecord | null): MutationOutcome {
  return {
    ok: true,
    written: false,
    state: row?.state ?? null,
    previousState: row?.state ?? null,
    changed: false,
    events: 0,
    alerts: 0,
    attempts: 0,
  };
}

function invalidOutcome(message: string): MutationOutcome {
  return { ...baseOutcome(null), ok: false, reason: "invalid", message };
}

function skip(outcome: MutationOutcome): MonitorPlan {
  return { kind: "skip", outcome };
}

/** Validate a push before any read. Returns an error message or null. */
function validatePush(input: PushInput): string | null {
  if (!isState(input.status)) return "unknown status";
  const check = input.check ?? null;
  if (check !== null && !isValidSubCheckName(check)) return "invalid sub-check name";
  const ttl = input.ttlSeconds ?? null;
  if (check !== null && ttl !== null && (!Number.isInteger(ttl) || ttl <= 0)) {
    return "ttl must be a positive integer";
  }
  const latency = input.latencyMs ?? null;
  if (latency !== null && (!Number.isFinite(latency) || latency < 0)) {
    return "ping must be a non-negative number";
  }
  return null;
}

/**
 * An identical push is dropped only if it changes neither the stored state
 * nor a TTL. For a main push the window is the smaller of 30 s and the grace,
 * so the sender's next push on its interval still lands before the deadline
 * set by the last written push. A sub-check push with a TTL is never dropped.
 */
function isDuplicatePush(
  row: MonitorRecord,
  subchecks: readonly SubCheck[],
  input: PushInput,
  message: string,
): boolean {
  const now = input.at;
  const check = input.check ?? null;
  if (check === null) {
    const windowMs = Math.min(DEDUPE_WINDOW_MS, row.grace_seconds * 1000);
    return (
      row.own_at !== null &&
      row.own_state === input.status &&
      row.own_message === message &&
      row.deadline_at !== null &&
      row.deadline_at > now &&
      now >= row.own_at &&
      now - row.own_at < windowMs
    );
  }
  if ((input.ttlSeconds ?? null) !== null) return false;
  const entry = subchecks.find((item) => item.name === check);
  return (
    entry !== undefined &&
    entry.state === input.status &&
    entry.message === message &&
    entry.expires_at === null &&
    now >= entry.updated_at &&
    now - entry.updated_at < DEDUPE_WINDOW_MS
  );
}

function planPush(row: MonitorRecord, input: PushInput, context: EngineContext): MonitorPlan {
  const invalid = validatePush(input);
  if (invalid !== null) return skip(invalidOutcome(invalid));
  if (row.paused) return planPushDuringWindow(row, input, context);

  const now = input.at;
  const message = truncateMessage(input.message);
  const check = input.check ?? null;
  const ttl = input.ttlSeconds ?? null;
  const existing = parseSubchecks(row.subchecks);

  if (isDuplicatePush(row, existing, input, message)) {
    return skip({
      ...baseOutcome(row),
      duplicate: true,
      ...(check !== null ? { awaitingMainPush: row.own_at === null } : {}),
    });
  }

  // The monitor's own pushes are counted in the monitor row; sub-checks share
  // a budget of rows kept in their entries. Neither limits the other, so
  // sub-checks can never cause the monitor's own push to be refused. A push
  // stamped before a newer hour already counted is counted in that hour.
  const windowStart = Math.max(
    hourStart(now),
    row.push_hour_start,
    ...existing.map((entry) => entry.rows_hour_start ?? 0),
  );
  const rateLimited = (acceptedAt = windowStart + HOUR_MS): MonitorPlan =>
    skip({
      ...baseOutcome(row),
      ok: false,
      reason: "rate_limited",
      // Rounded up, so a sender that waits this long is accepted.
      retryAfterSeconds: Math.max(1, Math.ceil((acceptedAt - now) / 1000)),
    });
  const ownCount = row.push_hour_start === windowStart ? row.push_hour_count : 0;
  const limit = Math.min(row.push_limit_per_hour, context.pushLimitCap ?? Number.POSITIVE_INFINITY);
  if (check === null && ownCount >= pushAllowancePerHour(limit, row.interval_seconds)) {
    // Above the allowance, a steady sender still lands one push per half
    // interval, so it never misses its deadline, and is told to retry then.
    const halfInterval = row.own_at === null ? null : row.own_at + row.interval_seconds * 500;
    if (halfInterval === null || now < halfInterval) {
      return rateLimited(Math.min(windowStart + HOUR_MS, halfInterval ?? Number.POSITIVE_INFINITY));
    }
  }

  if (check !== null && !existing.some((entry) => entry.name === check) && existing.length >= SUBCHECK_LIMIT) {
    return skip(invalidOutcome("too many sub-checks"));
  }

  const draft = createDraft(row);
  advance(draft, now, context);

  const previous = draft.row.state;
  if (check === null) {
    draft.row.push_hour_start = windowStart;
    draft.row.push_hour_count = ownCount + 1;
    draft.row.own_state = input.status;
    draft.row.own_message = message;
    draft.row.own_at = now;
    draft.row.fail_count = 0;
    draft.row.deadline_at = now + periodMs(row);
    draft.results.push({ at: now, status: input.status, message, latency_ms: input.latencyMs ?? null });
    trimResults(draft.results);
  } else {
    const index = draft.subchecks.findIndex((item) => item.name === check);
    const entry: SubCheck = {
      name: check,
      state: input.status,
      message,
      updated_at: now,
      ttl_seconds: ttl,
      expires_at: ttl === null ? null : now + ttl * 1000,
      rows_hour_start: windowStart,
      rows_hour_count: index === -1 ? 0 : subcheckRowsInHour(draft.subchecks[index], windowStart),
    };
    if (index === -1) draft.subchecks.push(entry);
    else draft.subchecks[index] = entry;
    draft.awaitingMainPush = draft.row.own_at === null;
  }

  const next = effectiveState(draft.row.own_state, draft.subchecks);
  draft.row.state = next;
  const reason = changeMessage(draft, previous, message || input.status);
  recordStateChange(draft, previous, next, reason, now, now, context);

  if (check !== null) {
    // Charge the whole write, less what expiries in it already charged, and
    // refuse it if the monitor's sub-checks would go over their shared budget.
    const used = subcheckRowsUsed(draft.subchecks, windowStart);
    const rows = Math.max(ROW_COST.monitor, writeRowCost(draft) - draft.expiryRowsCharged);
    if (used + rows > subcheckRowsPerHour(row.interval_seconds)) return rateLimited();
    const entry = draft.subchecks.find((item) => item.name === check);
    if (entry) chargeSubcheck(entry, windowStart, rows);
  }
  return { kind: "write", write: draft };
}

/**
 * A push during a maintenance window is remembered and takes effect when the
 * window ends: it stores what the sender said, as a normal push does, while
 * the monitor stays paused (`state` null), with no event, alert or uptime.
 * Only the first push in a window and any that changes the stored status are
 * written, within the usual hourly limits.
 */
function planPushDuringWindow(row: MonitorRecord, input: PushInput, context: EngineContext): MonitorPlan {
  const stopped = row.evaluated_at;
  if (row.pause_reason !== "maintenance" || stopped === null || input.at < stopped) return skip(baseOutcome(row));
  const draft = createDraft(row);
  const message = truncateMessage(input.message);
  const now = input.at;
  const windowStart = Math.max(hourStart(now), row.push_hour_start);
  if (input.check === undefined) {
    if (row.own_at !== null && row.own_at >= stopped && row.own_state === input.status) return skip(baseOutcome(row));
    const count = row.push_hour_start === windowStart ? row.push_hour_count : 0;
    const limit = Math.min(row.push_limit_per_hour, context.pushLimitCap ?? Number.POSITIVE_INFINITY);
    if (count >= pushAllowancePerHour(limit, row.interval_seconds)) return skip(baseOutcome(row));
    Object.assign(draft.row, { own_state: input.status, own_message: message, own_at: now, fail_count: 0 });
    Object.assign(draft.row, { push_hour_start: windowStart, push_hour_count: count + 1 });
    draft.results.push({ at: now, status: input.status, message, latency_ms: input.latencyMs ?? null });
    trimResults(draft.results);
  } else {
    const index = draft.subchecks.findIndex((item) => item.name === input.check);
    const entry = draft.subchecks[index];
    if (entry !== undefined && entry.updated_at >= stopped && entry.state === input.status) return skip(baseOutcome(row));
    if (entry === undefined && draft.subchecks.length >= SUBCHECK_LIMIT) return skip(invalidOutcome("too many sub-checks"));
    if (subcheckRowsUsed(draft.subchecks, windowStart) + ROW_COST.monitor > subcheckRowsPerHour(row.interval_seconds)) {
      return skip(baseOutcome(row));
    }
    const ttl = input.ttlSeconds ?? null;
    const next: SubCheck = {
      name: input.check,
      state: input.status,
      message,
      updated_at: now,
      ttl_seconds: ttl,
      expires_at: ttl === null ? null : now + ttl * 1000,
      rows_hour_start: entry?.rows_hour_start,
      rows_hour_count: entry?.rows_hour_count,
    };
    chargeSubcheck(next, windowStart, ROW_COST.monitor);
    if (entry === undefined) draft.subchecks.push(next);
    else draft.subchecks[index] = next;
  }
  return { kind: "write", write: draft };
}

function planPullResult(row: MonitorRecord, input: PullResultInput, context: EngineContext): MonitorPlan {
  if (!isState(input.status)) return skip(invalidOutcome("unknown status"));
  if (row.paused) return skip(baseOutcome(row));
  const now = input.at;
  // A result older than the stored one (a tick that outlived its lease), or
  // for a target since edited, says nothing about the monitor as it is now.
  const changed = input.checkedKey !== undefined && input.checkedKey !== pullCheckKey(row);
  if (changed || (row.own_at !== null && now < row.own_at)) {
    return skip({ ...baseOutcome(row), ok: false, reason: "stale" });
  }
  const message = truncateMessage(input.message);

  const draft = createDraft(row);
  advance(draft, now, context);
  const previous = draft.row.state;

  const failCount = input.status === "down" ? row.fail_count + 1 : 0;
  const ownState = pullOwnState(draft.row.own_state, input.status, failCount, row.failures_for_down);
  const kept = input.status === "down" && ownState !== "down";

  draft.row.fail_count = failCount;
  draft.row.own_state = ownState;
  // Also when there is no state yet: the reason for "no data" is over.
  if (!kept) draft.row.own_message = message;
  else if (ownState === null) draft.row.own_message = null;
  draft.row.own_at = now;
  draft.row.deadline_at = now + periodMs(row);
  draft.results.push({ at: now, status: input.status, message, latency_ms: input.latencyMs ?? null });
  trimResults(draft.results);

  const next = effectiveState(draft.row.own_state, draft.subchecks);
  draft.row.state = next;
  const reason = changeMessage(draft, previous, message || input.status);
  recordStateChange(draft, previous, next, reason, now, now, context);
  return { kind: "write", write: draft };
}

/**
 * Whether a monitor whose check gave no result is now shown as "no data":
 * once it had no result for `NO_RESULT_AFTER_MS` past its next check. False
 * when it already says so, so a long outage costs one write.
 */
export function isNoResultDue(row: MonitorRecord, now: number, message: string): boolean {
  if (row.type !== "pull" || row.paused) return false;
  if (row.own_state === null || row.own_at === null) return row.own_message !== message;
  return now - row.own_at >= row.interval_seconds * 1000 + NO_RESULT_AFTER_MS;
}

/**
 * "No data" for a monitor its home route cannot tell about, with the reason
 * as its message. No event and no alert; `last_state` keeps the state from
 * before for the next comparison, as after an outage of Canary itself. A
 * failure from before no longer counts towards `down`.
 */
function planNoResult(row: MonitorRecord, operation: Extract<MonitorOperation, { kind: "no_result" }>, context: EngineContext): MonitorPlan {
  const { at, message, checkedKey } = operation;
  if (checkedKey !== pullCheckKey(row) || !isNoResultDue(row, at, message)) return skip(baseOutcome(row));
  const draft = createDraft(row);
  advance(draft, at, context);
  if (row.own_state !== "down") draft.row.fail_count = 0;
  draft.row.own_state = null;
  draft.row.own_message = message;
  draft.row.deadline_at = null;
  draft.row.state = effectiveState(null, draft.subchecks);
  return { kind: "write", write: draft };
}

function planEvaluation(row: MonitorRecord, now: number, context: EngineContext): MonitorPlan {
  if (!isEvaluationDue(row, now, context)) return skip(baseOutcome(row));
  const draft = createDraft(row);
  advance(draft, now, context);
  return { kind: "write", write: draft };
}

/**
 * Pause or resume a monitor. Pausing credits elapsed time up to `at` without
 * applying push deadlines or sub-check expiries, so it raises no alert, and
 * leaves the open hour's counters in place. While paused the visible state is
 * "no data" (`null`). Resuming starts a fresh push deadline and renews any
 * sub-check TTL that ran out while paused, so nothing is marked missed.
 */
function planSetPaused(
  row: MonitorRecord,
  operation: Extract<MonitorOperation, { kind: "set_paused" }>,
  context: EngineContext,
): MonitorPlan {
  const { paused, at } = operation;
  const until = operation.until ?? null;
  const reason = operation.reason ?? "manual";
  const currentReason = row.pause_reason === "maintenance" ? "maintenance" : "manual";
  if (paused && until !== null && (!Number.isSafeInteger(until) || until <= at)) {
    return skip(invalidOutcome("pause end must be in the future"));
  }
  if (!paused && operation.onlyIfDue) {
    // The row may have changed since the due ids were selected: a pause that
    // was extended, made open-ended or set by a maintenance window is not
    // resumed here.
    if (row.paused === 0 || row.paused_until === null || row.paused_until > at || currentReason === "maintenance") {
      return skip(baseOutcome(row));
    }
  }
  // A maintenance pause never replaces a manual pause that has not ended,
  // also when the owner paused while a tick or reconcile was computing.
  if (
    paused &&
    reason === "maintenance" &&
    row.paused !== 0 &&
    currentReason === "manual" &&
    (row.paused_until === null || row.paused_until > at) &&
    !operation.overrideManual
  ) {
    return skip(baseOutcome(row));
  }
  if (!paused && operation.onlyIfMaintenance) {
    // A manual pause made since the window ended wins.
    if (row.paused === 0 || currentReason !== "maintenance") return skip(baseOutcome(row));
  }
  if ((row.paused !== 0) === paused) {
    if (paused) {
      // A timed pause-all leaves an open-ended manual pause as it is; a
      // maintenance pause is not open-ended, so a manual pause replaces it.
      if (currentReason === "manual" && row.paused_until === null && until !== null && operation.keepOpenEnded) {
        return skip(baseOutcome(row));
      }
      // A pause can change its end time, its reason, or between timed and
      // open-ended. While paused, none of that credits time.
      if ((row.paused_until ?? null) !== until || currentReason !== reason) {
        const draft = createDraft(row);
        draft.row.paused_until = until;
        draft.row.pause_reason = reason;
        return { kind: "write", write: draft };
      }
    }
    return skip(baseOutcome(row));
  }
  const draft = createDraft(row);
  if (paused) {
    // With the default number a failure from before a pause goes on counting,
    // as it did before the number could be chosen.
    if (row.failures_for_down !== DEFAULT_FAILURES_FOR_DOWN && row.own_state !== "down") draft.row.fail_count = 0;
    draft.row.paused_until = until;
    draft.row.pause_reason = reason;
    if (reason === "maintenance" && draft.row.evaluated_at !== null) {
      // A window stops the clock at its start: what happened before it is
      // evaluated as usual, and the deadline and TTLs are kept, so the time
      // they had left is restored when the window ends.
      const stop = Math.max(draft.row.evaluated_at, Math.min(operation.from ?? at, at));
      // A gap shorter than the outage limit at the window's start can still be
      // an outage at `at`: judge it there, limited to the stop.
      const outage = contextOutage(context, at);
      const pending = outage !== null && outage.from < stop ? { from: outage.from, to: Math.min(outage.to, stop) } : null;
      advance(draft, stop, pending !== null ? { ...context, pendingOutage: pending } : context);
      draft.row.evaluated_at = stop;
      draft.row.paused = 1;
      draft.row.state = null;
      return { kind: "write", write: draft };
    }
    if (draft.row.evaluated_at === null) {
      draft.row.evaluated_at = at;
      draft.row.open_hour = hourStart(at);
    } else {
      // Credit up to the first deadline or TTL that would pass between the
      // last evaluation and the pause, and apply no transition, so no
      // missed-push or expiry alert is raised and no time past a pending
      // deadline is credited to the old state. A deadline or TTL already
      // handled (a missed push, an expired sub-check) does not limit the
      // credit: that state is credited up to the pause, less any time Canary
      // was not running.
      const from = draft.row.evaluated_at;
      let creditEnd = at;
      const pendingDeadline =
        draft.row.own_state !== null &&
        draft.row.deadline_at !== null &&
        !(draft.row.type === "push" && draft.row.own_state === "down");
      if (pendingDeadline && draft.row.deadline_at! > from) {
        creditEnd = Math.min(creditEnd, draft.row.deadline_at!);
      }
      for (const check of draft.subchecks) {
        if (check.expires_at !== null && check.expires_at > from) {
          creditEnd = Math.min(creditEnd, check.expires_at);
        }
      }
      if (creditEnd > from) creditSpan(draft, from, creditEnd, contextOutage(context, at));
      draft.row.evaluated_at = at;
    }
    draft.row.paused = 1;
    draft.row.state = null;
    draft.row.deadline_at = null;
  } else {
    const stopped = draft.row.evaluated_at ?? at;
    const window = currentReason === "maintenance";
    const shift = at - stopped;
    draft.row.paused = 0;
    draft.row.paused_until = null;
    draft.row.pause_reason = null;
    draft.row.evaluated_at = at;
    // A push monitor that was ever pushed has a deadline (rule B), decided by
    // `own_at`: after an outage `own_state` is null with a deadline pending.
    // A window stops the clock: a pending deadline moves by the window's
    // length, unless the sender pushed in it, which starts a full period.
    const lived = draft.row.own_at !== null && draft.row.own_at >= stopped;
    const deadline = draft.row.deadline_at;
    if ((draft.row.type === "push" ? draft.row.own_at : draft.row.own_state) === null) draft.row.deadline_at = null;
    else if (!window || lived || deadline === null || draft.row.type === "pull") draft.row.deadline_at = at + periodMs(draft.row);
    else if (deadline > stopped) draft.row.deadline_at = deadline + shift;
    for (const check of draft.subchecks) {
      if (check.ttl_seconds === null || check.expires_at === null) continue;
      if (window && check.updated_at >= stopped) check.expires_at = at + check.ttl_seconds * 1000;
      else if (window && check.expires_at > stopped) check.expires_at += shift;
      else if (!window && check.expires_at <= at) check.expires_at = at + check.ttl_seconds * 1000;
    }
    const next = effectiveState(draft.row.own_state, draft.subchecks);
    // A change remembered while paused (in a window, also one the owner
    // paused by hand in) is recorded now, once; an ordinary pause and resume
    // has nothing to record.
    recordStateChange(draft, null, next, effectiveMessage(draft.row, draft.subchecks), at, at, context);
    draft.row.state = next;
  }
  return { kind: "write", write: draft };
}

/**
 * A changed interval or grace. Time up to `at` is first credited under the
 * old deadline, applying any deadline or expiry that already passed. A
 * deadline still pending then moves to one full new period from `at`, so the
 * edit itself never causes a missed push, and a shorter period takes effect
 * at once instead of after the old deadline. Paused and never-evaluated
 * monitors only take the new values; resuming starts from them.
 */
function planReschedule(
  row: MonitorRecord,
  operation: Extract<MonitorOperation, { kind: "reschedule" }>,
  context: EngineContext,
): MonitorPlan {
  const draft = createDraft(row);
  if (!row.paused && row.evaluated_at !== null) advance(draft, operation.at, context);
  draft.row.interval_seconds = operation.interval_seconds;
  draft.row.grace_seconds = operation.grace_seconds;
  if (!row.paused && draft.row.deadline_at !== null && draft.row.deadline_at > operation.at) {
    draft.row.deadline_at = operation.at + periodMs(draft.row);
  } else if (row.pause_reason === "maintenance" && row.evaluated_at !== null && (row.deadline_at ?? 0) > row.evaluated_at) {
    // In a window the clock stopped at `evaluated_at`: one new period from there.
    draft.row.deadline_at = row.evaluated_at + periodMs(draft.row);
  }
  return { kind: "write", write: draft };
}

function operationTime(operation: MonitorOperation): number {
  if (operation.kind === "evaluate" || operation.kind === "no_result" || operation.kind === "set_paused" || operation.kind === "reschedule") {
    return operation.at;
  }
  return operation.input.at;
}

/**
 * Compute the new row for one monitor from the row as read. Pure: no reads or
 * writes. A `write` plan carries a fresh `rev`; pass it to `writeStatements`.
 */
export function planOperation(
  row: MonitorRecord,
  operation: MonitorOperation,
  context: EngineContext,
): MonitorPlan {
  let plan: MonitorPlan;
  if (operation.kind === "push") plan = planPush(row, operation.input, context);
  else if (operation.kind === "pull") plan = planPullResult(row, operation.input, context);
  else if (operation.kind === "no_result") plan = planNoResult(row, operation, context);
  else if (operation.kind === "set_paused") plan = planSetPaused(row, operation, context);
  else if (operation.kind === "reschedule") plan = planReschedule(row, operation, context);
  else plan = planEvaluation(row, operation.at, context);
  if (plan.kind === "write") {
    plan.write.row.rev = crypto.randomUUID();
    plan.write.row.updated_at = operationTime(operation);
    if (plan.write.row.state === "up" && row.state !== "up") plan.write.row.up_since = operationTime(operation);
  }
  return plan;
}

/**
 * The statements for one monitor's write. The first is the update guarded by
 * the old `rev`; every insert after it applies only if the row now holds this
 * write's new `rev`. Statements for many monitors can share one `batch()`.
 */
export function writeStatements(adapter: DbAdapter, write: MonitorWrite): DbStatement[] {
  const row = write.row;
  const statements: DbStatement[] = [
    adapter
      .prepare(
        `UPDATE monitors SET
           state = ?, last_state = ?, own_state = ?, own_message = ?, own_at = ?, fail_count = ?,
           subchecks = ?, results = ?, evaluated_at = ?, deadline_at = ?,
           open_hour = ?, up_ms = ?, degraded_ms = ?, down_ms = ?,
           push_hour_start = ?, push_hour_count = ?, paused = ?, paused_until = ?, pause_reason = ?,
           interval_seconds = ?, grace_seconds = ?, up_since = ?, rev = ?, updated_at = ?
         WHERE id = ? AND rev = ?`,
      )
      .bind(
        row.state,
        row.last_state,
        row.own_state,
        row.own_message,
        row.own_at,
        row.fail_count,
        JSON.stringify(write.subchecks),
        JSON.stringify(write.results),
        row.evaluated_at,
        row.deadline_at,
        row.open_hour,
        row.up_ms,
        row.degraded_ms,
        row.down_ms,
        row.push_hour_start,
        row.push_hour_count,
        row.paused,
        row.paused_until ?? null,
        row.pause_reason ?? null,
        row.interval_seconds,
        row.grace_seconds,
        row.up_since ?? null,
        row.rev,
        row.updated_at,
        row.id,
        write.previous.rev,
      ),
  ];

  for (const rollup of write.hourly.values()) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO rollup_hourly (monitor_id, hour, up_ms, degraded_ms, down_ms)
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ? AND rev = ?)
           ON CONFLICT (monitor_id, hour) DO UPDATE SET
             up_ms = rollup_hourly.up_ms + excluded.up_ms,
             degraded_ms = rollup_hourly.degraded_ms + excluded.degraded_ms,
             down_ms = rollup_hourly.down_ms + excluded.down_ms`,
        )
        .bind(rollup.monitor_id, rollup.bucket, rollup.up_ms, rollup.degraded_ms, rollup.down_ms, row.id, row.rev),
    );
  }

  for (const rollup of write.daily.values()) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms)
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ? AND rev = ?)
           ON CONFLICT (monitor_id, day) DO UPDATE SET
             up_ms = rollup_daily.up_ms + excluded.up_ms,
             degraded_ms = rollup_daily.degraded_ms + excluded.degraded_ms,
             down_ms = rollup_daily.down_ms + excluded.down_ms`,
        )
        .bind(rollup.monitor_id, rollup.bucket, rollup.up_ms, rollup.degraded_ms, rollup.down_ms, row.id, row.rev),
    );
  }

  // An hour of a day that has already ended, closed late (a pause across
  // midnight, a gap of Canary itself, a late push): the admin list's copy of
  // the settled days may hold that day, so mark it to be read again. Only
  // such writes carry this statement; it reads the one settings row and
  // writes it only when the copy holds the day and is not marked yet.
  let oldestDay: number | null = null;
  for (const rollup of write.daily.values()) {
    if (rollup.bucket < dayStart(row.updated_at) && (oldestDay === null || rollup.bucket < oldestDay)) {
      oldestDay = rollup.bucket;
    }
  }
  if (oldestDay !== null) {
    statements.push(
      adapter
        .prepare(
          `UPDATE settings SET value = json_set(value, '$.stale', 1)
           WHERE key = ? AND json_valid(value) AND json_extract(value, '$.cutoff') > ?
             AND json_extract(value, '$.stale') IS NULL
             AND EXISTS (SELECT 1 FROM monitors WHERE id = ? AND rev = ?)`,
        )
        .bind(DAYS_SNAPSHOT_KEY, oldestDay, row.id, row.rev),
    );
  }

  for (const event of write.events) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO events (monitor_id, from_state, to_state, message, created_at)
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ? AND rev = ?)`,
        )
        .bind(event.monitor_id, event.from_state, event.to_state, event.message, event.created_at, row.id, row.rev),
    );
  }

  for (const alert of write.alerts) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, next_attempt_at)
           SELECT ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ? AND rev = ?)`,
        )
        .bind(
          alert.monitor_id,
          alert.from_state,
          alert.to_state,
          alert.message,
          alert.created_at,
          alert.next_attempt_at,
          row.id,
          row.rev,
        ),
    );
  }

  return statements;
}

/** Read many monitor rows in one query. */
export async function readMonitors(
  adapter: DbAdapter,
  monitorIds: readonly string[],
): Promise<Map<string, MonitorRecord>> {
  const rows = new Map<string, MonitorRecord>();
  if (monitorIds.length === 0) return rows;
  const result = await adapter
    .prepare("SELECT * FROM monitors WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(monitorIds))
    .all<MonitorRecord>();
  for (const row of result.results) rows.set(row.id, { ...row });
  return rows;
}

function writtenOutcome(write: MonitorWrite, attempts: number): MutationOutcome {
  return {
    ok: true,
    written: true,
    state: write.row.state,
    previousState: write.previous.state,
    changed: write.row.state !== write.previous.state,
    events: write.events.length,
    alerts: write.alerts.length,
    attempts,
    ...(write.awaitingMainPush !== undefined ? { awaitingMainPush: write.awaitingMainPush } : {}),
  };
}

/**
 * Apply one operation to each of many monitors: one read and one `batch()`
 * per attempt, with `rev` guarding each monitor separately. Monitors that lose
 * their race are read again and recomputed, up to `MAX_WRITE_ATTEMPTS` in all;
 * the others are not touched again. Pass `rows` already read by the caller to
 * skip the first read. One operation per monitor per call.
 *
 * `extraStatements` run at the end of the first `batch()`, so they apply
 * exactly when that batch succeeds, also when no monitor has anything to write.
 */
export async function commitOperations(
  adapter: DbAdapter,
  requests: readonly OperationRequest[],
  context: EngineContext,
  options: { rows?: ReadonlyMap<string, MonitorRecord>; extraStatements?: readonly DbStatement[] } = {},
): Promise<MutationOutcome[]> {
  const ids = new Set<string>();
  for (const request of requests) {
    if (ids.has(request.monitorId)) {
      throw new Error(`commitOperations: monitor ${request.monitorId} appears more than once`);
    }
    ids.add(request.monitorId);
  }

  const outcomes: (MutationOutcome | undefined)[] = requests.map(() => undefined);
  let pending = requests.map((_, index) => index);
  let known = options.rows;
  let extra = options.extraStatements ?? [];

  for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS && (pending.length > 0 || extra.length > 0); attempt++) {
    const rows = known ?? (await readMonitors(adapter, pending.map((index) => requests[index].monitorId)));
    known = undefined;

    const statements: DbStatement[] = [];
    const slots: { index: number; statement: number; write: MonitorWrite }[] = [];
    for (const index of pending) {
      const request = requests[index];
      const row = rows.get(request.monitorId);
      if (row === undefined) {
        outcomes[index] = { ...baseOutcome(null), ok: false, reason: "not_found", attempts: attempt };
        continue;
      }
      const plan = planOperation({ ...row }, request.operation, context);
      if (plan.kind === "skip") {
        outcomes[index] = { ...plan.outcome, attempts: attempt };
        continue;
      }
      slots.push({ index, statement: statements.length, write: plan.write });
      statements.push(...writeStatements(adapter, plan.write));
    }
    if (statements.length === 0 && extra.length === 0) break;

    const results = await adapter.batch([...statements, ...extra]);
    extra = [];
    const lost: number[] = [];
    for (const slot of slots) {
      if ((results[slot.statement]?.meta.changes ?? 0) > 0) {
        outcomes[slot.index] = writtenOutcome(slot.write, attempt);
      } else {
        lost.push(slot.index);
      }
    }
    pending = lost;
  }

  return outcomes.map(
    (outcome) =>
      outcome ?? { ...baseOutcome(null), ok: false, reason: "conflict", attempts: MAX_WRITE_ATTEMPTS },
  );
}

async function commitOne(
  adapter: DbAdapter,
  monitorId: string,
  operation: MonitorOperation,
  context: EngineContext,
): Promise<MutationOutcome> {
  const [outcome] = await commitOperations(adapter, [{ monitorId, operation }], context);
  return outcome;
}

/**
 * Apply one push: either the monitor itself, or one keyed sub-check. A
 * duplicate push or a push over its hourly limit writes nothing.
 */
export async function applyPush(
  adapter: DbAdapter,
  monitorId: string,
  input: PushInput,
  context: EngineContext,
): Promise<MutationOutcome> {
  const invalid = validatePush(input);
  if (invalid !== null) return invalidOutcome(invalid);
  return commitOne(adapter, monitorId, { kind: "push", input }, context);
}

/** Apply one HTTP pull result. */
export async function applyPullResult(
  adapter: DbAdapter,
  monitorId: string,
  input: PullResultInput,
  context: EngineContext,
): Promise<MutationOutcome> {
  if (!isState(input.status)) return invalidOutcome("unknown status");
  return commitOne(adapter, monitorId, { kind: "pull", input }, context);
}

/**
 * Evaluate a monitor for elapsed time, a push deadline, a sub-check expiry or
 * an hour end. Writes nothing unless `isEvaluationDue(row, now, context)`.
 */
export async function evaluateMonitor(
  adapter: DbAdapter,
  monitorId: string,
  now: number,
  context: EngineContext,
): Promise<MutationOutcome> {
  return commitOne(adapter, monitorId, { kind: "evaluate", at: now }, context);
}

/**
 * Pause or resume a monitor. Pausing keeps the open hour's counters and
 * raises no missed-push alert; resuming starts a fresh deadline. Pass `until`
 * (epoch ms, after `at`) for a timed pause that resumes by itself; omit it or
 * pass null for an open-ended pause.
 */
export async function setMonitorPaused(
  adapter: DbAdapter,
  monitorId: string,
  paused: boolean,
  at: number,
  context: EngineContext,
  until: number | null = null,
): Promise<MutationOutcome> {
  return commitOne(adapter, monitorId, { kind: "set_paused", paused, until, at }, context);
}

/** Monitors whose timed pause has ended at `now`, in id order. */
export async function dueResumeIds(adapter: DbAdapter, now: number): Promise<string[]> {
  const result = await adapter
    .prepare(
      `SELECT id FROM monitors
       WHERE paused = 1 AND paused_until IS NOT NULL AND paused_until <= ?
         AND (pause_reason IS NULL OR pause_reason <> 'maintenance')
       ORDER BY id`,
    )
    .bind(now)
    .all<{ id: string }>();
  return result.results.map((row) => row.id);
}

/**
 * Resume every monitor whose timed pause has ended at `now`. One read and one
 * `batch()` write one monitor row per resumed monitor; resuming raises no
 * missed-push alert. The scheduler calls this once per tick, before its
 * evaluation batch, so a timed pause ends on the first tick at or after its
 * end time.
 */
export async function resumeDueMonitors(
  adapter: DbAdapter,
  now: number,
  context: EngineContext,
): Promise<MutationOutcome[]> {
  const ids = await dueResumeIds(adapter, now);
  if (ids.length === 0) return [];
  return commitOperations(
    adapter,
    ids.map((monitorId) => ({
      monitorId,
      operation: { kind: "set_paused" as const, paused: false, at: now, onlyIfDue: true },
    })),
    context,
  );
}

/** Delete rollups and events past their retention window in one batch. */
export async function pruneRetention(
  adapter: DbAdapter,
  now: number,
): Promise<{ hourly: number; daily: number; events: number }> {
  const results = await adapter.batch([
    adapter.prepare("DELETE FROM rollup_hourly WHERE hour < ?").bind(now - RETENTION.hourlyMs),
    adapter.prepare("DELETE FROM rollup_daily WHERE day < ?").bind(now - RETENTION.dailyMs),
    adapter.prepare("DELETE FROM events WHERE created_at < ?").bind(now - RETENTION.eventsMs),
  ]);
  return {
    hourly: results[0]?.meta.changes ?? 0,
    daily: results[1]?.meta.changes ?? 0,
    events: results[2]?.meta.changes ?? 0,
  };
}
