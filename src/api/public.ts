// The public status endpoint's data: only what visibility allows, never target
// URLs, tokens or notification settings.

import type { DbAdapter } from "../db/types.ts";
import type { MonitorState, SubCheck } from "../state/engine.ts";
import type { Visibility } from "./settings.ts";

/** How long public status responses may be cached, in seconds. */
export const PUBLIC_CACHE_SECONDS = 60;
export const PUBLIC_CACHE_CONTROL = `public, max-age=${PUBLIC_CACHE_SECONDS}`;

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
  name: string;
  state: MonitorState | null;
  uptime: PublicUptime;
  message: string | null;
  checks: PublicCheck[];
}

interface PublicRow {
  id: string;
  name: string;
  state: MonitorState | null;
  own_message: string | null;
  subchecks: string;
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
}

interface RollupTotals {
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
 * Read every monitor's public fields. Uptime comes from the daily rollups and
 * the open hour's counters in the monitor row, which is what the write budget
 * allows the overview to read.
 */
export async function loadPublicMonitors(db: DbAdapter): Promise<PublicMonitor[]> {
  const rowsResult = await db
    .prepare(
      `SELECT id, name, state, own_message, subchecks, up_ms, degraded_ms, down_ms
       FROM monitors ORDER BY created_at ASC, id ASC`,
    )
    .all<PublicRow>();
  const dailyResult = await db
    .prepare(
      `SELECT monitor_id, SUM(up_ms) AS up_ms, SUM(degraded_ms) AS degraded_ms, SUM(down_ms) AS down_ms
       FROM rollup_daily GROUP BY monitor_id`,
    )
    .all<{ monitor_id: string } & RollupTotals>();
  const daily = new Map<string, RollupTotals>();
  for (const row of dailyResult.results) {
    daily.set(row.monitor_id, {
      up_ms: Number(row.up_ms ?? 0),
      degraded_ms: Number(row.degraded_ms ?? 0),
      down_ms: Number(row.down_ms ?? 0),
    });
  }
  return rowsResult.results.map((row) => {
    const past = daily.get(row.id) ?? { up_ms: 0, degraded_ms: 0, down_ms: 0 };
    const checks: PublicCheck[] = parseSubchecks(row.subchecks).map((check) => ({
      name: check.name,
      state: check.state,
      message: check.message,
    }));
    return {
      name: row.name,
      state: row.state,
      uptime: shares(past.up_ms + row.up_ms, past.degraded_ms + row.degraded_ms, past.down_ms + row.down_ms),
      message: row.state === null ? null : row.own_message,
      checks,
    };
  });
}

export interface PublicStatusResponse {
  visibility: Exclude<Visibility, "off">;
  monitors: unknown[];
}

/** The exact public fields at each visibility level. */
export function publicStatusPayload(
  visibility: Exclude<Visibility, "off">,
  monitors: readonly PublicMonitor[],
): PublicStatusResponse {
  if (visibility === "status") {
    return {
      visibility,
      monitors: monitors.map((monitor) => ({
        name: monitor.name,
        state: monitor.state,
        uptime: monitor.uptime,
      })),
    };
  }
  return {
    visibility,
    monitors: monitors.map((monitor) => ({
      name: monitor.name,
      state: monitor.state,
      uptime: monitor.uptime,
      message: monitor.message,
      checks: monitor.checks,
    })),
  };
}
