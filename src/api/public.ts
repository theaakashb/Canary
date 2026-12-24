// The public status endpoint's data: only what visibility allows, never target
// URLs, tokens or notification settings.

import type { DbAdapter } from "../db/types.ts";
import type { MonitorState, SubCheck } from "../state/engine.ts";
import { activeMaintenanceByMonitor, readMaintenanceWindows } from "../state/maintenance.ts";
import type { Visibility } from "./settings.ts";
import type { PublicRefreshSeconds } from "../public-refresh.ts";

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
}

interface PublicRow {
  id: string;
  name: string;
  state: MonitorState | null;
  paused: number;
  own_message: string | null;
  subchecks: string;
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
}

export interface RollupTotals {
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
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
 * Every monitor's public fields, from the monitor rows only. Uptime adds the
 * open hour's counters in the row to the daily totals passed in.
 */
export async function loadPublicMonitors(
  db: DbAdapter,
  now: number,
  ...totals: Readonly<Record<string, RollupTotals>>[]
): Promise<PublicMonitor[]> {
  const result = await db
    .prepare(
      `SELECT id, name, state, paused, own_message, subchecks, up_ms, degraded_ms, down_ms
       FROM monitors ORDER BY created_at ASC, id ASC`,
    )
    .all<PublicRow>();
  const windows = await readMaintenanceWindows(db);
  const maintenance = activeMaintenanceByMonitor(
    windows,
    result.results.map((row) => row.id),
    now,
  );
  return result.results.map((row) => {
    let up = row.up_ms;
    let degraded = row.degraded_ms;
    let down = row.down_ms;
    for (const part of totals) {
      const entry = part[row.id];
      if (entry === undefined) continue;
      up += entry.up_ms;
      degraded += entry.degraded_ms;
      down += entry.down_ms;
    }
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
    };
  });
}

export interface PublicStatusResponse {
  visibility: Exclude<Visibility, "off">;
  /** How often the page asks again, in seconds: 60, 300 or 900. */
  refresh_seconds: PublicRefreshSeconds;
  /** When the stored answer was built (epoch ms), so the page can say when it was last updated. */
  updated_at: number;
  monitors: unknown[];
}

/** The exact public fields at each visibility level. */
export function publicStatusPayload(
  visibility: Exclude<Visibility, "off">,
  monitors: readonly PublicMonitor[],
  refreshSeconds: PublicRefreshSeconds,
  updatedAt: number,
): PublicStatusResponse {
  if (visibility === "status") {
    return {
      visibility,
      refresh_seconds: refreshSeconds,
      updated_at: updatedAt,
      monitors: monitors.map((monitor) => ({
        name: monitor.name,
        state: monitor.state,
        uptime: monitor.uptime,
        maintenance: monitor.maintenance ?? null,
      })),
    };
  }
  return {
    visibility,
    refresh_seconds: refreshSeconds,
    updated_at: updatedAt,
    monitors: monitors.map((monitor) => ({
      name: monitor.name,
      state: monitor.state,
      uptime: monitor.uptime,
      message: monitor.message,
      checks: monitor.checks,
      maintenance: monitor.maintenance ?? null,
    })),
  };
}
