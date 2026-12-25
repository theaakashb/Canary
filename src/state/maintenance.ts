// Maintenance windows: stored planned pauses.
//
// A window is one row in `maintenance_windows`. Whether a window is active is
// worked out from that row at the time asked for, not stored per occurrence or
// per monitor. An active window pauses the monitors it covers through the
// existing timed pause: `paused = 1`, `paused_until` = the latest end time of
// any window covering the monitor, `pause_reason = 'maintenance'`. Overlapping
// windows therefore count as one until the last one ends.
//
// Repeating windows use a local wall-clock time in an IANA time zone, resolved
// with the platform's Intl. On a daylight-saving change:
// - a local start time that exists twice (fall back) uses the first (earlier)
//   instant;
// - a local start time that does not exist (spring forward) moves forward by
//   the length of the gap (for example 02:30 becomes 03:30);
// - the duration is real elapsed time from that instant.

import type { DbAdapter } from "../db/types.ts";
import type { MonitorRecord, OperationRequest } from "./engine.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** The most maintenance windows a deployment may store. */
export const MAX_MAINTENANCE_WINDOWS = 20;
/** The most rows `maintenance_windows` holds, ended once windows included (deleted a day after their end). */
export const MAX_STORED_MAINTENANCE_WINDOWS = 40;
/** Longest repeating window length: one week. */
export const MAX_MAINTENANCE_DURATION_SECONDS = 7 * 86_400;
/** Shortest repeating window length. */
export const MIN_MAINTENANCE_DURATION_SECONDS = 60;
/** Longest once window: one year, the same as a timed pause. */
export const MAX_ONCE_MAINTENANCE_MS = 31_536_000 * 1000;

export type MaintenanceMode = "once" | "repeating";

/** One row of `maintenance_windows`, in the column names used by SQL. */
export interface MaintenanceWindowRecord {
  id: string;
  name: string;
  /** JSON array of monitor ids, or NULL for every monitor. */
  monitor_ids: string | null;
  mode: MaintenanceMode;
  starts_at: number | null;
  ends_at: number | null;
  /** JSON array of weekdays, 0 = Sunday to 6 = Saturday. */
  weekdays: string | null;
  /** Local start time `HH:MM`. */
  local_start: string | null;
  duration_seconds: number | null;
  timezone: string | null;
  /** When the current occurrence of a repeating window was ended early. */
  early_end_at: number | null;
  /** 0 when switched off (migration 0018). */
  enabled?: number;
  created_at: number;
  updated_at: number;
  /** The main Canary's window id this row is a copy of; null for a window made here (migration 0011). */
  copied_from?: string | null;
}

/** A stored window with its JSON columns parsed. */
export interface MaintenanceWindow {
  id: string;
  name: string;
  monitorIds: string[] | null;
  mode: MaintenanceMode;
  startsAt: number | null;
  endsAt: number | null;
  weekdays: number[] | null;
  localStart: { hour: number; minute: number } | null;
  durationSeconds: number | null;
  timezone: string | null;
  earlyEndAt: number | null;
  /** False when switched off: the window then has no occurrence. */
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  /** The main Canary's window id this row is a copy of; null for a window made here. */
  copiedFrom: string | null;
}

/** One occurrence of a window: `[start, end)` in epoch ms. */
export interface MaintenanceOccurrence {
  start: number;
  end: number;
}

/** The window covering a monitor now, after overlapping windows are merged. */
export interface ActiveMaintenance {
  windowId: string;
  name: string;
  startsAt: number;
  endsAt: number;
  /** The earliest start of the active windows covering the monitor: where its clock stops. */
  stopsAt?: number;
}

function parseJsonArray(raw: string | null): unknown[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseLocalStart(raw: string | null): { hour: number; minute: number } | null {
  if (raw === null) return null;
  const match = /^(\d{2}):(\d{2})$/.exec(raw);
  if (match === null) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function parseMaintenanceWindow(row: MaintenanceWindowRecord): MaintenanceWindow {
  const ids = parseJsonArray(row.monitor_ids);
  const weekdays = parseJsonArray(row.weekdays);
  return {
    id: row.id,
    name: row.name,
    monitorIds: ids === null ? null : ids.filter((value): value is string => typeof value === "string"),
    mode: row.mode,
    startsAt: row.starts_at ?? null,
    endsAt: row.ends_at ?? null,
    weekdays: weekdays === null ? null : weekdays.filter((value): value is number => typeof value === "number"),
    localStart: parseLocalStart(row.local_start),
    durationSeconds: row.duration_seconds ?? null,
    timezone: row.timezone ?? null,
    earlyEndAt: row.early_end_at ?? null,
    enabled: row.enabled !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    copiedFrom: row.copied_from ?? null,
  };
}

/**
 * Every stored window, oldest first. Pass `ordered` false where the order does
 * not matter (the push route): the sort roughly doubles the rows read on D1.
 */
export async function readMaintenanceWindows(db: DbAdapter, ordered = true): Promise<MaintenanceWindow[]> {
  const result = await db
    .prepare(`SELECT * FROM maintenance_windows${ordered ? " ORDER BY created_at ASC, id ASC" : ""}`)
    .all<MaintenanceWindowRecord>();
  return result.results.map((row) => parseMaintenanceWindow({ ...row }));
}

export async function getMaintenanceWindow(db: DbAdapter, id: string): Promise<MaintenanceWindow | null> {
  const row = await db
    .prepare("SELECT * FROM maintenance_windows WHERE id = ?")
    .bind(id)
    .first<MaintenanceWindowRecord>();
  return row === null ? null : parseMaintenanceWindow({ ...row });
}

// ------------------------------------------------------------- local time

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    if (formatters.size >= 128) formatters.clear();
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** The wall-clock reading in `timeZone` at instant `ms`. */
export function localParts(ms: number, timeZone: string): LocalParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(ms));
  const value = (type: string): number => {
    const part = parts.find((entry) => entry.type === type);
    return part === undefined ? 0 : Number(part.value);
  };
  return {
    year: value("year"),
    month: value("month"),
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
    second: value("second"),
  };
}

/** The time zone's offset from UTC at instant `ms`, in milliseconds. */
function offsetAt(ms: number, timeZone: string): number {
  const parts = localParts(ms, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - ms;
}

export interface ResolvedLocalTime {
  /** The UTC instant chosen for this local wall time. */
  instant: number;
  /** True when the local time exists twice (fall back). */
  ambiguous: boolean;
  /** True when the local time does not exist (spring forward). */
  skipped: boolean;
}

/**
 * Resolve a local wall-clock date and time in `timeZone` to a UTC instant.
 * Ambiguous times choose the earlier instant; skipped times move forward by
 * the length of the gap. Uses only Intl.DateTimeFormat.
 */
export function resolveLocalTime(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): ResolvedLocalTime {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  // Offsets on both sides of any transition near this wall time (offsets are
  // within ±14 h); a normal day gives the same offset twice.
  const before = offsetAt(wall - 14 * HOUR_MS, timeZone);
  const after = offsetAt(wall + 14 * HOUR_MS, timeZone);
  const offsets = before === after ? [before] : [before, after];
  const solutions: number[] = [];
  for (const offset of offsets) {
    const candidate = wall - offset;
    const parts = localParts(candidate, timeZone);
    if (
      parts.year === year &&
      parts.month === month &&
      parts.day === day &&
      parts.hour === hour &&
      parts.minute === minute &&
      parts.second === 0
    ) {
      solutions.push(candidate);
    }
  }
  solutions.sort((a, b) => a - b);
  if (solutions.length > 0) {
    return { instant: solutions[0]!, ambiguous: solutions.length > 1, skipped: false };
  }
  // Skipped: use the offset in force before the transition, which shifts the
  // wall time forward by the gap (02:30 in a 1 h gap becomes 03:30).
  return { instant: wall - before, ambiguous: false, skipped: true };
}

// ------------------------------------------------------------- occurrences

function isRepeatingComplete(window: MaintenanceWindow): boolean {
  return (
    window.weekdays !== null &&
    window.weekdays.length > 0 &&
    window.localStart !== null &&
    window.durationSeconds !== null &&
    window.timezone !== null
  );
}

/**
 * The occurrence of `window` that is active at `now`, or null. For a once
 * window that is `[starts_at, ends_at)`; for a repeating window it is the
 * occurrence of a chosen local weekday whose local start plus duration covers
 * `now`. An occurrence that had started before `early_end_at` (a repeating
 * window ended early) ends at `early_end_at`. A window that is switched off
 * has none: every reader of "is this window in force" comes through here.
 */
export function activeOccurrence(window: MaintenanceWindow, now: number): MaintenanceOccurrence | null {
  if (!window.enabled) return null;
  if (window.mode === "once") {
    if (window.startsAt === null || window.endsAt === null) return null;
    return window.startsAt <= now && now < window.endsAt
      ? { start: window.startsAt, end: window.endsAt }
      : null;
  }
  if (!isRepeatingComplete(window)) return null;
  const timezone = window.timezone!;
  const localStart = window.localStart!;
  const weekdays = new Set(window.weekdays!);
  const durationMs = window.durationSeconds! * 1000;
  // An occurrence active now started within the last duration; its local
  // start date is between the local date of (now - duration) and today, with
  // one day of margin for a daylight-saving change.
  const first = localParts(now - durationMs, timezone);
  const last = localParts(now, timezone);
  const firstDate = Date.UTC(first.year, first.month - 1, first.day) - DAY_MS;
  const lastDate = Date.UTC(last.year, last.month - 1, last.day);
  let best: MaintenanceOccurrence | null = null;
  for (let base = firstDate; base <= lastDate; base += DAY_MS) {
    const date = new Date(base);
    if (!weekdays.has(date.getUTCDay())) continue;
    const start = resolveLocalTime(
      timezone,
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      localStart.hour,
      localStart.minute,
    ).instant;
    let end = start + durationMs;
    if (window.earlyEndAt !== null && start < window.earlyEndAt) {
      end = Math.min(end, window.earlyEndAt);
    }
    if (start <= now && now < end && (best === null || end > best.end)) {
      best = { start, end };
    }
  }
  return best;
}

/** Active occurrence of every window at `now`, keyed by window id. */
export function activeOccurrences(
  windows: readonly MaintenanceWindow[],
  now: number,
): Map<string, MaintenanceOccurrence> {
  const active = new Map<string, MaintenanceOccurrence>();
  for (const window of windows) {
    const occurrence = activeOccurrence(window, now);
    if (occurrence !== null) active.set(window.id, occurrence);
  }
  return active;
}

/**
 * For each monitor, the active window covering it, after overlapping windows
 * are merged: the one that ends last (then starts last, then lowest id).
 */
export function activeMaintenanceByMonitor(
  windows: readonly MaintenanceWindow[],
  monitorIds: readonly string[],
  now: number,
): Map<string, ActiveMaintenance> {
  const occurrences = activeOccurrences(windows, now);
  const active = new Map<string, ActiveMaintenance>();
  if (occurrences.size === 0) return active;
  const candidates: { window: MaintenanceWindow; occurrence: MaintenanceOccurrence }[] = [];
  for (const window of windows) {
    const occurrence = occurrences.get(window.id);
    if (occurrence !== undefined) candidates.push({ window, occurrence });
  }
  for (const monitorId of monitorIds) {
    let best: ActiveMaintenance | null = null;
    let earliest = Number.POSITIVE_INFINITY;
    for (const { window, occurrence } of candidates) {
      if (window.monitorIds !== null && !window.monitorIds.includes(monitorId)) continue;
      earliest = Math.min(earliest, occurrence.start);
      if (
        best === null ||
        occurrence.end > best.endsAt ||
        (occurrence.end === best.endsAt &&
          (occurrence.start > best.startsAt ||
            (occurrence.start === best.startsAt && window.id < best.windowId)))
      ) {
        best = {
          windowId: window.id,
          name: window.name,
          startsAt: occurrence.start,
          endsAt: occurrence.end,
        };
      }
    }
    if (best !== null) active.set(monitorId, { ...best, stopsAt: earliest });
  }
  return active;
}

/** The active window covering one monitor at `now`, or null. */
export function activeMaintenanceFor(
  windows: readonly MaintenanceWindow[],
  monitorId: string,
  now: number,
): ActiveMaintenance | null {
  return activeMaintenanceByMonitor(windows, [monitorId], now).get(monitorId) ?? null;
}

// ---------------------------------------------------------------- reconcile

/** The maintenance pause for a monitor under `window`, stopping the clock at the window's start. */
export function maintenancePause(window: ActiveMaintenance, at: number, overrideManual = false) {
  return {
    kind: "set_paused" as const,
    paused: true,
    until: window.endsAt,
    at,
    reason: "maintenance" as const,
    from: window.stopsAt ?? window.startsAt,
    ...(overrideManual ? { overrideManual } : {}),
  };
}

/**
 * The pause operations that bring monitors in line with the active windows,
 * for the scheduler and after a window change: an unpaused monitor under a
 * window is paused for maintenance until the latest end; a maintenance pause
 * is extended, shortened or resumed when no window covers it any more; a
 * manual timed pause that has ended inside a window becomes a maintenance
 * pause. Any other manual pause is left alone, and the engine re-checks that
 * on the row it writes. `started` and `ended` count the monitors whose window
 * starts or ends.
 */
export function maintenanceRequests(
  rows: readonly MonitorRecord[],
  active: ReadonlyMap<string, ActiveMaintenance>,
  at: number,
): { requests: OperationRequest[]; started: number; ended: number } {
  const requests: OperationRequest[] = [];
  let started = 0;
  let ended = 0;
  for (const row of rows) {
    const window = active.get(row.id) ?? null;
    const maintenance = row.paused !== 0 && row.pause_reason === "maintenance";
    const manualDue = row.paused !== 0 && !maintenance && row.paused_until !== null && row.paused_until <= at;
    if (window !== null && (row.paused === 0 || manualDue || (maintenance && row.paused_until !== window.endsAt))) {
      if (row.paused === 0) started += 1;
      requests.push({ monitorId: row.id, operation: maintenancePause(window, at) });
    } else if (window === null && maintenance) {
      ended += 1;
      requests.push({ monitorId: row.id, operation: { kind: "set_paused", paused: false, at, onlyIfMaintenance: true } });
    }
  }
  return { requests, started, ended };
}
