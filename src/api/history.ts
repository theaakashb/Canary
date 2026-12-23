// Uptime figures for the admin UI: 30 days per monitor for the list, uptime
// over 24 hours, 7 and 30 days and the latest state changes for one monitor,
// and its hourly and daily bars. All from what Canary already stores: the
// open hour's counters in the monitor row, `rollup_hourly` (7 days),
// `rollup_daily` (1 year) and `events` (90 days). Time without data is never
// counted: a day or hour with none is `null`, and shares are of the time with
// data, `null` when there is none.

import type { DbAdapter } from "../db/types.ts";
import {
  DAYS_SNAPSHOT_KEY,
  DAY_MS,
  HOUR_MS,
  dayStart,
  hourStart,
  type MonitorRecord,
  type MonitorState,
} from "../state/engine.ts";
import type { PublicUptime } from "./public.ts";

/** Time credited to each state in one day or hour, in ms. Never all zero. */
export interface Figure {
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
}

export type Shares = PublicUptime;

/** The 30 days a monitor answer carries. */
export interface MonitorDays {
  days_start: number;
  days: (Figure | null)[];
  uptime_30d: Shares | null;
}

export const DAYS_SHOWN = 30;
export const HOURS_SHOWN = 168;
export const HISTORY_DAYS = 365;
/** State changes in the uptime answer, newest first. */
export const CHANGES_SHOWN = 20;
/** Events read to find when a recovery's spell started. */
const CHANGES_READ = 40;

/** The `settings` row holding the settled days of every monitor. */
export { DAYS_SNAPSHOT_KEY };
/**
 * A day counts as settled once it ended this long ago. Its last hour is
 * written to the rollups by the first evaluation after midnight, so a day
 * read straight after midnight could still miss it; until then the list
 * reads yesterday live too.
 */
export const DAYS_SETTLE_MS = HOUR_MS;
/**
 * The copy is rebuilt at least this often, as well as when the day changes
 * and when the state engine marks it stale. A safety net only: every write
 * of a settled day's rollup marks it.
 */
export const DAYS_SNAPSHOT_MAX_AGE_MS = 6 * HOUR_MS;
/** A copy built up to this far ahead of the clock counts as just built. */
const CLOCK_SKEW_MS = 5_000;

interface RollupRow {
  monitor_id: string;
  bucket: number;
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
}

type OpenHour = Pick<MonitorRecord, "id" | "open_hour" | "up_ms" | "degraded_ms" | "down_ms">;

function emptyFigures(length: number): (Figure | null)[] {
  return Array.from({ length }, () => null);
}

/** Add time to a bucket; zero time leaves "no data" as it is. */
function addTo(figures: (Figure | null)[], index: number, up: number, degraded: number, down: number): void {
  if (index < 0 || index >= figures.length) return;
  if (up + degraded + down <= 0) return;
  const current = figures[index] ?? { up_ms: 0, degraded_ms: 0, down_ms: 0 };
  figures[index] = {
    up_ms: current.up_ms + up,
    degraded_ms: current.degraded_ms + degraded,
    down_ms: current.down_ms + down,
  };
}

/** Shares of the time with data in these buckets, or null when there is none. */
export function sharesOf(figures: readonly (Figure | null)[]): Shares | null {
  let up = 0;
  let degraded = 0;
  let down = 0;
  for (const figure of figures) {
    if (figure === null) continue;
    up += figure.up_ms;
    degraded += figure.degraded_ms;
    down += figure.down_ms;
  }
  const total = up + degraded + down;
  if (total <= 0) return null;
  return { up: up / total, degraded: degraded / total, down: down / total };
}

/**
 * Buckets of `size` ms from `start`, from rollup rows plus the open hour's
 * counters, which the rollups do not hold until the hour is closed.
 */
function buckets(
  start: number,
  size: number,
  length: number,
  rows: readonly Omit<RollupRow, "monitor_id">[],
  open: OpenHour | null,
): (Figure | null)[] {
  const figures = emptyFigures(length);
  for (const row of rows) {
    addTo(figures, Math.floor((row.bucket - start) / size), Number(row.up_ms), Number(row.degraded_ms), Number(row.down_ms));
  }
  if (open !== null && open.open_hour >= start) {
    addTo(figures, Math.floor((open.open_hour - start) / size), open.up_ms, open.degraded_ms, open.down_ms);
  }
  return figures;
}

function daysWindow(now: number): { start: number; cutoff: number } {
  return { start: dayStart(now) - (DAYS_SHOWN - 1) * DAY_MS, cutoff: dayStart(now - DAYS_SETTLE_MS) };
}

function monitorDays(start: number, rows: readonly Omit<RollupRow, "monitor_id">[], open: OpenHour): MonitorDays {
  const days = buckets(start, DAY_MS, DAYS_SHOWN, rows, open);
  return { days_start: start, days, uptime_30d: sharesOf(days) };
}

// Every monitor's daily rollups in a range, when the copy cannot be stored. `CROSS JOIN` keeps `monitors` as
// the outer loop, so each monitor's rows are read through the
// (monitor_id, day) key; a plain join may be planned as a scan of every
// daily rollup.
const DAILY_RANGE_SQL = `SELECT d.monitor_id AS monitor_id, d.day AS bucket, d.up_ms AS up_ms,
         d.degraded_ms AS degraded_ms, d.down_ms AS down_ms
  FROM monitors m CROSS JOIN rollup_daily d
  WHERE d.monitor_id = m.id AND d.day >= ? AND d.day < ?`;

interface DaysSnapshot {
  v: 1;
  /** Days before this one are in the copy, from 29 days before it. */
  cutoff: number;
  built_at: number;
  /**
   * Set by the state engine when it writes a rollup for a day the copy
   * already holds (an hour closed late: a pause across midnight, a gap of
   * Canary itself), so the next list reads the settled days again.
   */
  stale?: 1;
  /** Per monitor: [day, up_ms, degraded_ms, down_ms]. */
  monitors: Record<string, [number, number, number, number][]>;
}

function isDayEntry(entry: unknown): entry is [number, number, number, number] {
  return Array.isArray(entry) && entry.length === 4 && entry.every((part) => typeof part === "number");
}

function parseSnapshot(raw: string | undefined | null): DaysSnapshot | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<DaysSnapshot> | null;
    if (value === null || typeof value !== "object") return null;
    if (value.v !== 1 || typeof value.cutoff !== "number" || typeof value.built_at !== "number") return null;
    if (typeof value.monitors !== "object" || value.monitors === null || Array.isArray(value.monitors)) return null;
    for (const entries of Object.values(value.monitors)) {
      if (!Array.isArray(entries) || !entries.every(isDayEntry)) return null;
    }
    return value as DaysSnapshot;
  } catch {
    return null;
  }
}

function snapshotUsable(snapshot: DaysSnapshot | null, cutoff: number, now: number): snapshot is DaysSnapshot {
  return (
    snapshot !== null &&
    snapshot.stale === undefined &&
    snapshot.cutoff === cutoff &&
    snapshot.built_at <= now + CLOCK_SKEW_MS &&
    now - snapshot.built_at < DAYS_SNAPSHOT_MAX_AGE_MS
  );
}

// Rebuild the stored copy from the daily rollups inside the database, so the
// read and the write are one statement in the same batch as the monitor rows:
// no rollup can be written between them and be lost. 1 row written (2 the
// first time); the read is every monitor's rollups of up to 29 days, grouped
// in the order of the monitors' key, so without a sort.
const BUILD_SNAPSHOT_SQL = `INSERT INTO settings (key, value)
  SELECT ?1, json_object('v', 1, 'cutoff', ?2, 'built_at', ?3, 'monitors', json(
    (SELECT COALESCE(json_group_object(monitor_id, json(days)), '{}') FROM (
      SELECT m.id AS monitor_id,
             json_group_array(json_array(d.day, d.up_ms, d.degraded_ms, d.down_ms)) AS days
      FROM monitors m CROSS JOIN rollup_daily d
      WHERE d.monitor_id = m.id AND d.day >= ?4 AND d.day < ?2
      GROUP BY m.id))))
  WHERE true
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

function snapshotFromRows(cutoff: number, now: number, rollups: readonly RollupRow[]): DaysSnapshot {
  const monitors: DaysSnapshot["monitors"] = {};
  for (const rollup of rollups) {
    (monitors[rollup.monitor_id] ??= []).push([
      Number(rollup.bucket),
      Number(rollup.up_ms),
      Number(rollup.degraded_ms),
      Number(rollup.down_ms),
    ]);
  }
  return { v: 1, cutoff, built_at: now, monitors };
}

// The monitor rows with today's daily rollup, and yesterday's while it is not
// settled yet, joined through the (monitor_id, day) key. `LEFT JOIN` keeps
// `monitors` as the outer loop, so this reads the monitors once plus one
// rollup each a day, never a scan of the rollups.
const MONITORS_WITH_RECENT_SQL = `SELECT m.*,
         t.up_ms AS recent0_up_ms, t.degraded_ms AS recent0_degraded_ms, t.down_ms AS recent0_down_ms,
         y.up_ms AS recent1_up_ms, y.degraded_ms AS recent1_degraded_ms, y.down_ms AS recent1_down_ms
  FROM monitors m
  LEFT JOIN rollup_daily t ON t.monitor_id = m.id AND t.day = ?
  LEFT JOIN rollup_daily y ON y.monitor_id = m.id AND y.day = ?
  ORDER BY m.created_at ASC, m.id ASC`;

type RecentColumns = `recent${0 | 1}_${"up_ms" | "degraded_ms" | "down_ms"}`;
type MonitorWithRecent = MonitorRecord & Record<RecentColumns, number | null>;

/**
 * Every monitor, as `listMonitorRows` orders them, with its 30 days. Days
 * that are settled come from one stored row; the rest (today, and yesterday
 * during the first hour after midnight) are read with the monitor rows in
 * one query. The copy is rebuilt when the day changes, when the state engine
 * marks it stale (it wrote a rollup for a day the copy holds), and at least
 * every 6 hours. A rebuild builds and stores the copy in one statement, in
 * the same batch as a new read of the monitor rows, so the open hour's
 * counters, the recent rollups and the copy are always read at one moment,
 * no hour is counted twice or missed, and no late write is lost.
 */
export async function listMonitorsWithDays(
  db: DbAdapter,
  now: number,
): Promise<{ rows: MonitorRecord[]; days: Map<string, MonitorDays> }> {
  const { start, cutoff } = daysWindow(now);
  const today = dayStart(now);
  const monitorsStatement = () =>
    // No day is -1, so yesterday is not looked up once it is settled.
    db.prepare(MONITORS_WITH_RECENT_SQL).bind(today, cutoff < today ? cutoff : -1);
  const settledFrom = cutoff - (DAYS_SHOWN - 1) * DAY_MS;
  let [monitorsResult, snapshotResult] = await db.batch<unknown>([
    monitorsStatement(),
    db.prepare("SELECT value FROM settings WHERE key = ?").bind(DAYS_SNAPSHOT_KEY),
  ]);
  let snapshot = parseSnapshot((snapshotResult.results[0] as { value?: string } | undefined)?.value);
  if (!snapshotUsable(snapshot, cutoff, now)) {
    try {
      [monitorsResult, , snapshotResult] = await db.batch<unknown>([
        monitorsStatement(),
        db.prepare(BUILD_SNAPSHOT_SQL).bind(DAYS_SNAPSHOT_KEY, cutoff, now, settledFrom),
        db.prepare("SELECT value FROM settings WHERE key = ?").bind(DAYS_SNAPSHOT_KEY),
      ]);
      snapshot = parseSnapshot((snapshotResult.results[0] as { value?: string } | undefined)?.value);
      if (snapshot === null) throw new Error("the rebuilt copy could not be read back");
    } catch (error) {
      // The copy cannot be stored (a read-only or full database): answer from
      // the rollups read here, which is right, and try again next time.
      console.error("Canary: could not store the 30-day copy", error instanceof Error ? error.message : error);
      const results = await db.batch<unknown>([
        monitorsStatement(),
        db.prepare(DAILY_RANGE_SQL).bind(settledFrom, cutoff),
      ]);
      monitorsResult = results[0];
      snapshot = snapshotFromRows(cutoff, now, results[1].results as RollupRow[]);
    }
  }
  const rows: MonitorRecord[] = [];
  const days = new Map<string, MonitorDays>();
  for (const joined of monitorsResult.results as MonitorWithRecent[]) {
    const {
      recent0_up_ms, recent0_degraded_ms, recent0_down_ms,
      recent1_up_ms, recent1_degraded_ms, recent1_down_ms,
      ...row
    } = joined;
    rows.push(row);
    const rollups: Omit<RollupRow, "monitor_id">[] = (
      Object.hasOwn(snapshot.monitors, row.id) ? snapshot.monitors[row.id] : []
    ).map(([bucket, up_ms, degraded_ms, down_ms]) => ({ bucket, up_ms, degraded_ms, down_ms }));
    rollups.push({
      bucket: today,
      up_ms: Number(recent0_up_ms ?? 0),
      degraded_ms: Number(recent0_degraded_ms ?? 0),
      down_ms: Number(recent0_down_ms ?? 0),
    });
    if (cutoff < today) {
      rollups.push({
        bucket: cutoff,
        up_ms: Number(recent1_up_ms ?? 0),
        degraded_ms: Number(recent1_degraded_ms ?? 0),
        down_ms: Number(recent1_down_ms ?? 0),
      });
    }
    days.set(row.id, monitorDays(start, rollups, row));
  }
  return { rows, days };
}

/** One monitor with its 30 days, read in one batch (at most 31 rows). */
export async function getMonitorWithDays(
  db: DbAdapter,
  id: string,
  now: number,
): Promise<{ row: MonitorRecord; days: MonitorDays } | null> {
  const { start } = daysWindow(now);
  const [monitorResult, dailyResult] = await db.batch<unknown>([
    db.prepare("SELECT * FROM monitors WHERE id = ?").bind(id),
    db
      .prepare(
        "SELECT day AS bucket, up_ms, degraded_ms, down_ms FROM rollup_daily WHERE monitor_id = ? AND day >= ?",
      )
      .bind(id, start),
  ]);
  const row = monitorResult.results[0] as MonitorRecord | undefined;
  if (row === undefined) return null;
  return { row: { ...row }, days: monitorDays(start, dailyResult.results as RollupRow[], row) };
}

export interface StateChange {
  at: number;
  from: MonitorState | null;
  to: MonitorState;
  message: string | null;
  /** On a change to up: time since the monitor stopped being up, when stored. */
  since_change_ms: number | null;
}

interface EventRow {
  from_state: MonitorState | null;
  to_state: MonitorState;
  message: string | null;
  created_at: number;
}

/**
 * The newest changes, newest first. A recovery's `since_change_ms` is
 * measured as the alerts measure it: from the last change away from `up`, or
 * the first known state, before it.
 */
function changesOf(events: readonly EventRow[]): StateChange[] {
  return events.slice(0, CHANGES_SHOWN).map((event, index) => {
    let since: number | null = null;
    if (event.to_state === "up" && event.from_state !== null) {
      for (const earlier of events.slice(index + 1)) {
        if (earlier.to_state === "up") break;
        if (earlier.from_state === null || earlier.from_state === "up") {
          since = Number(event.created_at) - Number(earlier.created_at);
          break;
        }
      }
    }
    return {
      at: Number(event.created_at),
      from: event.from_state,
      to: event.to_state,
      message: event.message,
      since_change_ms: since,
    };
  });
}

const OPEN_HOUR_SQL = "SELECT id, open_hour, up_ms, degraded_ms, down_ms FROM monitors WHERE id = ?";
const HOURLY_SQL =
  "SELECT hour AS bucket, up_ms, degraded_ms, down_ms FROM rollup_hourly WHERE monitor_id = ? AND hour >= ?";
const DAILY_SQL =
  "SELECT day AS bucket, up_ms, degraded_ms, down_ms FROM rollup_daily WHERE monitor_id = ? AND day >= ?";

export interface MonitorUptime {
  uptime: { "24h": Shares | null; "7d": Shares | null; "30d": Shares | null };
  changes: StateChange[];
}

/**
 * Uptime over the last 24 and 168 clock hours (the open hour included) and
 * the 30 days of the list, and the latest state changes. One batch: about
 * 168 hourly rollups, 30 daily rollups and 40 events at most.
 */
export async function monitorUptime(db: DbAdapter, id: string, now: number): Promise<MonitorUptime | null> {
  const hoursStart = hourStart(now) - (HOURS_SHOWN - 1) * HOUR_MS;
  const { start } = daysWindow(now);
  const [monitorResult, hourlyResult, dailyResult, eventsResult] = await db.batch<unknown>([
    db.prepare(OPEN_HOUR_SQL).bind(id),
    db.prepare(HOURLY_SQL).bind(id, hoursStart),
    db.prepare(DAILY_SQL).bind(id, start),
    db
      .prepare(
        `SELECT from_state, to_state, message, created_at FROM events
         WHERE monitor_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .bind(id, CHANGES_READ),
  ]);
  const open = monitorResult.results[0] as OpenHour | undefined;
  if (open === undefined) return null;
  const hours = buckets(hoursStart, HOUR_MS, HOURS_SHOWN, hourlyResult.results as RollupRow[], open);
  const days = buckets(start, DAY_MS, DAYS_SHOWN, dailyResult.results as RollupRow[], open);
  return {
    uptime: { "24h": sharesOf(hours.slice(-24)), "7d": sharesOf(hours), "30d": sharesOf(days) },
    changes: changesOf(eventsResult.results as EventRow[]),
  };
}

export interface MonitorHistory {
  hours_start: number;
  hours: (Figure | null)[];
  days_start: number;
  days: (Figure | null)[];
}

/**
 * Hourly bars for the last 168 clock hours and daily bars for the last 365
 * days, the open hour included. One batch: about 168 + 365 rows.
 */
export async function monitorHistory(db: DbAdapter, id: string, now: number): Promise<MonitorHistory | null> {
  const hoursStart = hourStart(now) - (HOURS_SHOWN - 1) * HOUR_MS;
  const daysStart = dayStart(now) - (HISTORY_DAYS - 1) * DAY_MS;
  const [monitorResult, hourlyResult, dailyResult] = await db.batch<unknown>([
    db.prepare(OPEN_HOUR_SQL).bind(id),
    db.prepare(HOURLY_SQL).bind(id, hoursStart),
    db.prepare(DAILY_SQL).bind(id, daysStart),
  ]);
  const open = monitorResult.results[0] as OpenHour | undefined;
  if (open === undefined) return null;
  return {
    hours_start: hoursStart,
    hours: buckets(hoursStart, HOUR_MS, HOURS_SHOWN, hourlyResult.results as RollupRow[], open),
    days_start: daysStart,
    days: buckets(daysStart, DAY_MS, HISTORY_DAYS, dailyResult.results as RollupRow[], open),
  };
}
