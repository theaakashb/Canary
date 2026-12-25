// The public status endpoint's data: only what visibility allows, never target
// URLs, tokens or notification settings.

import type { DbAdapter } from "../db/types.ts";
import type { MonitorState, SubCheck } from "../state/engine.ts";
import { activeMaintenanceByMonitor, readMaintenanceWindows } from "../state/maintenance.ts";
import type { Visibility } from "./settings.ts";
import type { PublicRefreshSeconds } from "../public-refresh.ts";
import type { PublicNotice } from "../public-notice.ts";
import type { PublicHistoryDays } from "../public-history.ts";
import { dayStart, DAY_MS } from "../state/engine.ts";

/** The default public refresh: how stale a public status answer may be, server and browser cache together, in seconds. */
export const PUBLIC_CACHE_SECONDS = 60;

export interface PublicUptime {
  up: number;
  degraded: number;
  down: number;
}

export interface PublicCheck {
  name: string;
  state: MonitorState;
  message: string;
}

export interface PublicMonitor {
  /** Internal only: the public status answer never includes the id or `paused`. The badge uses them. */
  id: string;
  name: string;
  state: MonitorState | null;
  /** Internal only: paused by hand, for the badge's word. */
  paused: boolean;
  uptime: PublicUptime;
  message: string | null;
  checks: PublicCheck[];
  /** An active maintenance window, without its name, or null. */
  maintenance: { ends_at: number } | null;
  /** Days of the chosen history without any data; absent while the page shows every stored day. */
  no_data_days?: number;
}

interface PublicRow {
  id: string;
  name: string;
  state: MonitorState | null;
  paused: number;
  own_message: string | null;
  subchecks: string;
  open_hour: number;
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
}

export interface RollupTotals {
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
  /** Only for a chosen history length: days with data, and the newest of them. */
  days?: number;
  last_day?: number;
}

function parseSubchecks(raw: string): SubCheck[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SubCheck[]) : [];
  } catch {
    return [];
  }
}

function shares(up: number, degraded: number, down: number): PublicUptime {
  const total = up + degraded + down;
  if (total <= 0) return { up: 0, degraded: 0, down: 0 };
  return { up: up / total, degraded: degraded / total, down: down / total };
}

/**
 * Daily rollup totals per monitor for days before `beforeDay`. This scans
 * every daily rollup, so the public snapshot runs it rarely (see
 * public-cache.ts); the recent days are read per monitor by
 * `loadPublicMonitors`.
 */
export async function loadDailyHistory(
  db: DbAdapter,
  beforeDay: number,
): Promise<Record<string, RollupTotals>> {
  const result = await db
    .prepare(
      `SELECT monitor_id, SUM(up_ms) AS up_ms, SUM(degraded_ms) AS degraded_ms, SUM(down_ms) AS down_ms
       FROM rollup_daily WHERE day < ? GROUP BY monitor_id`,
    )
    .bind(beforeDay)
    .all<{ monitor_id: string } & RollupTotals>();
  const history: Record<string, RollupTotals> = {};
  for (const row of result.results) {
    history[row.monitor_id] = {
      up_ms: Number(row.up_ms ?? 0),
      degraded_ms: Number(row.degraded_ms ?? 0),
      down_ms: Number(row.down_ms ?? 0),
    };
  }
  return history;
}

/**
 * Daily rollup totals per monitor from `fromDay` on, read through the
 * (monitor_id, day) key, so only those rows are read.
 */
export async function loadRecentDaily(db: DbAdapter, fromDay: number): Promise<Record<string, RollupTotals>> {
  const result = await db
    .prepare(
      // Correlated per monitor, so each lookup uses the (monitor_id, day)
      // key; a plain join here is planned as a scan of every rollup.
      `SELECT m.id AS monitor_id,
              (SELECT SUM(d.up_ms) FROM rollup_daily d WHERE d.monitor_id = m.id AND d.day >= ?1) AS up_ms,
              (SELECT SUM(d.degraded_ms) FROM rollup_daily d WHERE d.monitor_id = m.id AND d.day >= ?1) AS degraded_ms,
              (SELECT SUM(d.down_ms) FROM rollup_daily d WHERE d.monitor_id = m.id AND d.day >= ?1) AS down_ms
       FROM monitors m`,
    )
    .bind(fromDay)
    .all<{ monitor_id: string } & RollupTotals>();
  const recent: Record<string, RollupTotals> = {};
  for (const row of result.results) {
    recent[row.monitor_id] = {
      up_ms: Number(row.up_ms ?? 0),
      degraded_ms: Number(row.degraded_ms ?? 0),
      down_ms: Number(row.down_ms ?? 0),
    };
  }
  return recent;
}

/**
 * Totals and days with data per monitor in [fromDay, beforeDay), for a chosen
 * history length. `CROSS JOIN` keeps `monitors` outer, so each monitor's rows
 * are read through the (monitor_id, day) key and only that range is read.
 */
export async function loadWindowDaily(
  db: DbAdapter,
  fromDay: number,
  beforeDay: number = Number.MAX_SAFE_INTEGER,
): Promise<Record<string, RollupTotals>> {
  const result = await db
    .prepare(
      `SELECT m.id AS monitor_id, SUM(d.up_ms) AS up_ms, SUM(d.degraded_ms) AS degraded_ms,
              SUM(d.down_ms) AS down_ms, COUNT(*) AS days, MAX(d.day) AS last_day
       FROM monitors m CROSS JOIN rollup_daily d
       WHERE d.monitor_id = m.id AND d.day >= ? AND d.day < ? AND d.up_ms + d.degraded_ms + d.down_ms > 0
       GROUP BY m.id`,
    )
    .bind(fromDay, beforeDay)
    .all<{ monitor_id: string } & RollupTotals>();
  const totals: Record<string, RollupTotals> = {};
  for (const { monitor_id, ...row } of result.results) totals[monitor_id] = row;
  return totals;
}

/** The first day of a chosen history length: today and the days before it, in UTC. */
export function windowStart(now: number, historyDays: PublicHistoryDays): number {
  return dayStart(now) - (historyDays - 1) * DAY_MS;
}

/**
 * Every monitor's public fields, from the monitor rows only. Uptime adds the
 * open hour's counters in the row to the daily totals passed in.
 */
export async function loadPublicMonitors(
  db: DbAdapter,
  now: number,
  historyDays: PublicHistoryDays | null,
  ...totals: Readonly<Record<string, RollupTotals>>[]
): Promise<PublicMonitor[]> {
  const result = await db
    .prepare(
      `SELECT id, name, state, paused, own_message, subchecks, open_hour, up_ms, degraded_ms, down_ms
       FROM monitors ORDER BY created_at ASC, id ASC`,
    )
    .all<PublicRow>();
  const windows = await readMaintenanceWindows(db);
  const maintenance = activeMaintenanceByMonitor(
    windows,
    result.results.map((row) => row.id),
    now,
  );
  const from = historyDays === null ? -Infinity : windowStart(now, historyDays);
  return result.results.map((row) => {
    // The open hour counts only inside the chosen days: a monitor stopped long ago still holds its old hour.
    const open = row.open_hour >= from || historyDays === null;
    let up = open ? row.up_ms : 0;
    let degraded = open ? row.degraded_ms : 0;
    let down = open ? row.down_ms : 0;
    const openHasData = up + degraded + down > 0;
    let days = 0;
    let lastDay = -Infinity;
    for (const part of totals) {
      const entry = part[row.id];
      if (entry === undefined) continue;
      up += entry.up_ms;
      degraded += entry.degraded_ms;
      down += entry.down_ms;
      days += entry.days ?? 0;
      lastDay = Math.max(lastDay, entry.last_day ?? -Infinity);
    }
    // The open hour's day has no rollup yet when it is newer than every one read.
    if (openHasData && dayStart(row.open_hour) > lastDay) days += 1;
    const checks: PublicCheck[] = parseSubchecks(row.subchecks).map((check) => ({
      name: check.name,
      state: check.state,
      message: check.message,
    }));
    return {
      id: row.id,
      name: row.name,
      state: row.state,
      paused: Number(row.paused) !== 0,
      uptime: shares(up, degraded, down),
      message: row.state === null ? null : row.own_message,
      checks,
      maintenance: maintenance.has(row.id) ? { ends_at: maintenance.get(row.id)!.endsAt } : null,
      ...(historyDays === null ? {} : { no_data_days: Math.max(0, historyDays - days) }),
    };
  });
}

export interface PublicStatusResponse {
  visibility: Exclude<Visibility, "off">;
  /** How often the page asks again, in seconds: 60, 300 or 900. */
  refresh_seconds: PublicRefreshSeconds;
  /** When the stored answer was built (epoch ms), so the page can say when it was last updated. */
  updated_at: number;
  /** Only when a history length is chosen: 7, 30 or 90. */
  history_days?: PublicHistoryDays;
  /** Only while there is an announcement that has not ended. */
  notice?: PublicNotice;
  monitors: unknown[];
}

/** The exact public fields at each visibility level. */
export function publicStatusPayload(
  visibility: Exclude<Visibility, "off">,
  monitors: readonly PublicMonitor[],
  refreshSeconds: PublicRefreshSeconds,
  updatedAt: number,
  historyDays: PublicHistoryDays | null = null,
): PublicStatusResponse {
  const chosen = historyDays === null ? {} : { history_days: historyDays };
  const noData = (monitor: PublicMonitor) => (historyDays === null ? {} : { no_data_days: monitor.no_data_days });
  if (visibility === "status") {
    return {
      visibility,
      refresh_seconds: refreshSeconds,
      updated_at: updatedAt,
      ...chosen,
      monitors: monitors.map((monitor) => ({
        name: monitor.name,
        state: monitor.state,
        uptime: monitor.uptime,
        ...noData(monitor),
        maintenance: monitor.maintenance ?? null,
      })),
    };
  }
  return {
    visibility,
    refresh_seconds: refreshSeconds,
    updated_at: updatedAt,
    ...chosen,
    monitors: monitors.map((monitor) => ({
      name: monitor.name,
      state: monitor.state,
      uptime: monitor.uptime,
      ...noData(monitor),
      message: monitor.message,
      checks: monitor.checks,
      maintenance: monitor.maintenance ?? null,
    })),
  };
}
