// Maintenance window validation, persistence and reconciliation.

import type { DbAdapter } from "../db/types.ts";
import { commitOperations, type EngineContext, type MonitorRecord } from "../state/engine.ts";
import {
  MAX_MAINTENANCE_DURATION_SECONDS,
  MAX_MAINTENANCE_WINDOWS,
  MAX_STORED_MAINTENANCE_WINDOWS,
  MAX_ONCE_MAINTENANCE_MS,
  MIN_MAINTENANCE_DURATION_SECONDS,
  activeMaintenanceByMonitor,
  activeOccurrence,
  maintenanceRequests,
  parseMaintenanceWindow,
  readMaintenanceWindows,
  type MaintenanceMode,
  type MaintenanceWindow,
  type MaintenanceWindowRecord,
} from "../state/maintenance.ts";
import { fail, isRecord, parseName, type ParseResult } from "./monitors.ts";

const TIMEZONE_MAX_LENGTH = 64;
const ALLOWED_FIELDS = new Set([
  "name",
  "monitor_ids",
  "mode",
  "starts_at",
  "ends_at",
  "weekdays",
  "local_start",
  "duration_seconds",
  "timezone",
  "enabled",
]);
/** The columns that together say when a window runs. They are checked against each other, so they are written together. */
const SCHEDULE_COLUMNS = ["mode", "starts_at", "ends_at", "weekdays", "local_start", "duration_seconds", "timezone"] as const;
const LOCAL_START_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

function canonicalTimeZone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > TIMEZONE_MAX_LENGTH) return null;
  if (trimmed.startsWith("+") || trimmed.startsWith("-")) return null;
  try {
    // Validated by Intl, stored as given: Intl may answer an alias (Asia/Calcutta).
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    return null;
  }
}

export interface WindowInput {
  name: string;
  monitorIds: string[] | null;
  mode: MaintenanceMode;
  startsAt: number | null;
  endsAt: number | null;
  weekdays: number[] | null;
  localStart: string | null;
  durationSeconds: number | null;
  timezone: string | null;
  enabled: boolean;
}

/** A checked edit: the fields the request named, and the whole window before and after it. */
export interface WindowEdit {
  sent: string[];
  before: WindowInput;
  after: WindowInput;
}

function parseMonitorIds(value: unknown): ParseResult<string[] | null> {
  if (value === null) return { ok: true, value: null };
  if (!Array.isArray(value)) return fail("monitor_ids must be null (all monitors) or an array of monitor ids");
  if (value.length === 0) return fail("monitor_ids must be null (all monitors) or a non-empty array of monitor ids");
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      return fail("monitor_ids must contain monitor id strings");
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      ids.push(entry);
    }
  }
  return { ok: true, value: ids };
}

function parseMode(value: unknown): ParseResult<MaintenanceMode> {
  if (value !== "once" && value !== "repeating") return fail("mode must be 'once' or 'repeating'");
  return { ok: true, value };
}

function parseWeekdays(value: unknown): ParseResult<number[]> {
  if (!Array.isArray(value) || value.length === 0) {
    return fail("weekdays must be a non-empty array of numbers 0 (Sunday) to 6 (Saturday)");
  }
  const days = new Set<number>();
  for (const entry of value) {
    if (!Number.isSafeInteger(entry) || (entry as number) < 0 || (entry as number) > 6) {
      return fail("weekdays must be a non-empty array of numbers 0 (Sunday) to 6 (Saturday)");
    }
    days.add(entry as number);
  }
  return { ok: true, value: [...days].sort((a, b) => a - b) };
}

function parseLocalStart(value: unknown): ParseResult<string> {
  if (typeof value !== "string" || !LOCAL_START_PATTERN.test(value)) {
    return fail("local_start must be a local time in HH:MM (24-hour) format");
  }
  return { ok: true, value };
}

function parseDuration(value: unknown): ParseResult<number> {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < MIN_MAINTENANCE_DURATION_SECONDS ||
    (value as number) > MAX_MAINTENANCE_DURATION_SECONDS
  ) {
    return fail(
      `duration_seconds must be an integer between ${MIN_MAINTENANCE_DURATION_SECONDS} and ${MAX_MAINTENANCE_DURATION_SECONDS}`,
    );
  }
  return { ok: true, value: value as number };
}

function parseTimeZone(value: unknown): ParseResult<string> {
  const canonical = canonicalTimeZone(value);
  if (canonical === null) return fail("timezone must be an IANA time zone name");
  return { ok: true, value: canonical };
}

function parseEnabled(value: unknown): ParseResult<boolean> {
  if (typeof value !== "boolean") return fail("enabled must be true or false");
  return { ok: true, value };
}

function parseTimestamp(value: unknown, label: string): ParseResult<number> {
  if (!Number.isSafeInteger(value)) return fail(`${label} must be an integer epoch time in milliseconds`);
  return { ok: true, value: value as number };
}

function validateWindow(input: WindowInput): string | null {
  if (input.mode === "once") {
    if (input.startsAt === null) return "starts_at is required for a once window";
    if (input.endsAt === null) return "ends_at is required for a once window";
    if (input.endsAt <= input.startsAt) return "ends_at must be after starts_at";
    if (input.endsAt - input.startsAt > MAX_ONCE_MAINTENANCE_MS) {
      return `a once window can last at most ${MAX_ONCE_MAINTENANCE_MS / 1000} seconds`;
    }
    return null;
  }
  if (input.weekdays === null) return "weekdays is required for a repeating window";
  if (input.localStart === null) return "local_start is required for a repeating window";
  if (input.durationSeconds === null) return "duration_seconds is required for a repeating window";
  if (input.timezone === null) return "timezone is required for a repeating window";
  return null;
}

function applyWindowFields(
  base: WindowInput,
  body: Record<string, unknown>,
): ParseResult<WindowInput> {
  const next: WindowInput = { ...base };
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(body, key);
  const apply = <T>(key: string, parse: (value: unknown) => ParseResult<T>, set: (value: T) => void): string | null => {
    if (!has(key)) return null;
    const result = parse(body[key]);
    if (!result.ok) return result.message;
    set(result.value);
    return null;
  };
  const errors: (string | null)[] = [
    apply("name", parseName, (value) => (next.name = value)),
    apply("monitor_ids", parseMonitorIds, (value) => (next.monitorIds = value)),
    apply("starts_at", (value) => parseTimestamp(value, "starts_at"), (value) => (next.startsAt = value)),
    apply("ends_at", (value) => parseTimestamp(value, "ends_at"), (value) => (next.endsAt = value)),
    apply("weekdays", parseWeekdays, (value) => (next.weekdays = value)),
    apply("local_start", parseLocalStart, (value) => (next.localStart = value)),
    apply("duration_seconds", parseDuration, (value) => (next.durationSeconds = value)),
    apply("timezone", parseTimeZone, (value) => (next.timezone = value)),
    apply("enabled", parseEnabled, (value) => (next.enabled = value)),
  ];
  const firstError = errors.find((error) => error !== null);
  if (firstError !== undefined && firstError !== null) return fail(firstError);
  if (has("mode")) {
    const mode = parseMode(body.mode);
    if (!mode.ok) return mode;
    if (mode.value !== base.mode) {
      // Fields of the other mode do not carry over.
      next.mode = mode.value;
      if (mode.value === "once") {
        next.weekdays = null;
        next.localStart = null;
        next.durationSeconds = null;
        next.timezone = null;
      } else {
        next.startsAt = null;
        next.endsAt = null;
      }
    }
  }
  if (next.mode === "once" && (has("weekdays") || has("local_start") || has("duration_seconds") || has("timezone"))) {
    return fail("weekdays, local_start, duration_seconds and timezone are only allowed for repeating windows");
  }
  if (next.mode === "repeating" && (has("starts_at") || has("ends_at"))) {
    return fail("starts_at and ends_at are only allowed for once windows");
  }
  const error = validateWindow(next);
  if (error !== null) return fail(error);
  return { ok: true, value: next };
}

/** Validate a create body (all fields known up front). */
export function parseCreateWindowBody(body: unknown): ParseResult<WindowInput> {
  if (!isRecord(body)) return fail("request body must be a JSON object");
  for (const key of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(key)) return fail(`unknown field: ${key}`);
  }
  if (!Object.prototype.hasOwnProperty.call(body, "name")) return fail("name is required");
  if (!Object.prototype.hasOwnProperty.call(body, "mode")) return fail("mode is required");
  const mode = parseMode(body.mode);
  if (!mode.ok) return mode;
  const base: WindowInput = {
    name: "",
    monitorIds: null,
    mode: mode.value,
    startsAt: null,
    endsAt: null,
    weekdays: null,
    localStart: null,
    durationSeconds: null,
    timezone: null,
    enabled: true,
  };
  return applyWindowFields(base, body);
}

function windowInputFrom(existing: MaintenanceWindow): WindowInput {
  return {
    name: existing.name,
    monitorIds: existing.monitorIds,
    mode: existing.mode,
    startsAt: existing.startsAt,
    endsAt: existing.endsAt,
    weekdays: existing.weekdays,
    localStart:
      existing.localStart === null
        ? null
        : `${String(existing.localStart.hour).padStart(2, "0")}:${String(existing.localStart.minute).padStart(2, "0")}`,
    durationSeconds: existing.durationSeconds,
    timezone: existing.timezone,
    enabled: existing.enabled,
  };
}

/** The stored value of every field a request can name; the API names them as the columns. */
function windowColumns(input: WindowInput): Record<string, string | number | null> {
  return {
    name: input.name,
    monitor_ids: input.monitorIds === null ? null : JSON.stringify(input.monitorIds),
    mode: input.mode,
    starts_at: input.startsAt,
    ends_at: input.endsAt,
    weekdays: input.weekdays === null ? null : JSON.stringify(input.weekdays),
    local_start: input.localStart,
    duration_seconds: input.durationSeconds,
    timezone: input.timezone,
    enabled: input.enabled ? 1 : 0,
  };
}

/** Validate a PATCH body against the stored window. */
export function parseUpdateWindowBody(existing: MaintenanceWindow, body: unknown): ParseResult<WindowEdit> {
  if (!isRecord(body)) return fail("request body must be a JSON object");
  const sent = Object.keys(body);
  for (const key of sent) {
    if (!ALLOWED_FIELDS.has(key)) return fail(`unknown field: ${key}`);
  }
  if (sent.length === 0) return fail("no fields to update");
  const before = windowInputFrom(existing);
  const after = applyWindowFields(before, body);
  return after.ok ? { ok: true, value: { sent, before, after: after.value } } : after;
}

/** Whether every id in `monitorIds` names an existing monitor. */
export async function missingMonitorIds(db: DbAdapter, monitorIds: readonly string[] | null): Promise<boolean> {
  if (monitorIds === null || monitorIds.length === 0) return false;
  const result = await db
    .prepare("SELECT id FROM monitors WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(monitorIds))
    .all<{ id: string }>();
  return result.results.length !== monitorIds.length;
}

export type InsertWindowResult = { ok: true; window: MaintenanceWindow } | { ok: false; reason: "limit" };

/** Store a new window; refuses when the deployment already holds the maximum. */
export async function insertMaintenanceWindow(
  db: DbAdapter,
  input: WindowInput,
  now: number,
): Promise<InsertWindowResult> {
  const id = crypto.randomUUID();
  const result = await db
    .prepare(
      `INSERT INTO maintenance_windows (
         id, name, monitor_ids, mode, starts_at, ends_at, weekdays, local_start,
         duration_seconds, timezone, early_end_at, created_at, updated_at, enabled
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM maintenance_windows WHERE mode = 'repeating' OR ends_at > ?) < ?
         AND (SELECT COUNT(*) FROM maintenance_windows) < ?`,
    )
    .bind(
      id,
      input.name,
      input.monitorIds === null ? null : JSON.stringify(input.monitorIds),
      input.mode,
      input.startsAt,
      input.endsAt,
      input.weekdays === null ? null : JSON.stringify(input.weekdays),
      input.localStart,
      input.durationSeconds,
      input.timezone,
      now,
      now,
      input.enabled ? 1 : 0,
      now,
      MAX_MAINTENANCE_WINDOWS,
      MAX_STORED_MAINTENANCE_WINDOWS,
    )
    .run();
  if ((result.meta.changes ?? 0) === 0) return { ok: false, reason: "limit" };
  const row = await db
    .prepare("SELECT * FROM maintenance_windows WHERE id = ?")
    .bind(id)
    .first<MaintenanceWindowRecord>();
  return { ok: true, window: parseMaintenanceWindow({ ...row! }) };
}

/** SQL that keeps a write from landing when one of these columns changed since the window was read. */
function unchangedSql(columns: readonly string[]): string {
  return columns.map((column) => ` AND ${column} IS ?`).join("");
}

export type UpdateWindowResult =
  | { ok: true; window: MaintenanceWindow }
  | { ok: false; reason: "not_found" | "limit" | "conflict" };

/**
 * Write the fields an edit named, so that another change saved at the same
 * moment stays. A schedule is written only over the one it was checked
 * against. An early end stays in force: occurrences that started before it
 * stay ended, also when the schedule changes.
 */
export async function updateMaintenanceWindow(
  db: DbAdapter,
  id: string,
  edit: WindowEdit,
  now: number,
): Promise<UpdateWindowResult> {
  const before = windowColumns(edit.before);
  const after = windowColumns(edit.after);
  const others = edit.sent.filter((field) => !SCHEDULE_COLUMNS.some((column) => column === field));
  const schedule = others.length < edit.sent.length ? SCHEDULE_COLUMNS : [];
  const columns = [...others, ...schedule];
  const result = await db
    .prepare(
      `UPDATE maintenance_windows SET ${columns.map((column) => `${column} = ?`).join(", ")}, updated_at = ?
       WHERE id = ?${unchangedSql(schedule)}
         AND (SELECT COUNT(*) FROM maintenance_windows
              WHERE id <> ? AND (mode = 'repeating' OR ends_at > ?)) < ?`,
    )
    .bind(
      ...columns.map((column) => after[column]),
      now,
      id,
      ...schedule.map((column) => before[column]),
      id,
      now,
      MAX_MAINTENANCE_WINDOWS,
    )
    .run();
  const row = await db
    .prepare("SELECT * FROM maintenance_windows WHERE id = ?")
    .bind(id)
    .first<MaintenanceWindowRecord>();
  if (row === null) return { ok: false, reason: "not_found" };
  if ((result.meta.changes ?? 0) === 0) {
    return { ok: false, reason: schedule.some((column) => row[column] !== before[column]) ? "conflict" : "limit" };
  }
  return { ok: true, window: parseMaintenanceWindow({ ...row }) };
}

export async function deleteMaintenanceWindow(db: DbAdapter, id: string): Promise<boolean> {
  const result = await db.prepare("DELETE FROM maintenance_windows WHERE id = ?").bind(id).run();
  return (result.meta.changes ?? 0) > 0;
}

export type EndWindowResult =
  | { ok: true; window: MaintenanceWindow }
  | { ok: false; reason: "not_found" | "not_active" | "conflict" };

/**
 * End the occurrence active at `now` early. A once window's `ends_at` moves
 * to `now`; a repeating window gets `early_end_at`, which ends every
 * occurrence that started before then and leaves future occurrences unchanged.
 * Nothing is written if the schedule or the switch changed after they were read.
 */
export async function endMaintenanceWindowEarly(
  db: DbAdapter,
  id: string,
  now: number,
): Promise<EndWindowResult> {
  const row = await db
    .prepare("SELECT * FROM maintenance_windows WHERE id = ?")
    .bind(id)
    .first<MaintenanceWindowRecord>();
  if (row === null) return { ok: false, reason: "not_found" };
  const window = parseMaintenanceWindow({ ...row });
  const occurrence = activeOccurrence(window, now);
  if (occurrence === null) return { ok: false, reason: "not_active" };
  const [column, endsAt] =
    // Never at its start, so the window stays valid for a later edit.
    window.mode === "once" ? ["ends_at", Math.max(now, occurrence.start + 1)] : ["early_end_at", now];
  const before = windowColumns(windowInputFrom(window));
  const read = [...SCHEDULE_COLUMNS, "enabled"];
  const result = await db
    .prepare(`UPDATE maintenance_windows SET ${column} = ?, updated_at = ? WHERE id = ?${unchangedSql(read)}`)
    .bind(endsAt, now, id, ...read.map((name) => before[name]))
    .run();
  const updated = await db
    .prepare("SELECT * FROM maintenance_windows WHERE id = ?")
    .bind(id)
    .first<MaintenanceWindowRecord>();
  if (updated === null) return { ok: false, reason: "not_found" };
  if ((result.meta.changes ?? 0) === 0) return { ok: false, reason: "conflict" };
  return { ok: true, window: parseMaintenanceWindow({ ...updated }) };
}

/**
 * Bring monitor pause rows in line with the windows active at `now`, after a
 * window was created, changed, deleted or ended early. Conflicts are left for
 * the next tick, which reconciles again.
 */
export async function reconcileMaintenance(
  db: DbAdapter,
  now: number,
  context: EngineContext,
): Promise<number> {
  const windows = await readMaintenanceWindows(db);
  const rows = (await db.prepare("SELECT * FROM monitors").all<MonitorRecord>()).results.map((row) => ({ ...row }));
  const active = activeMaintenanceByMonitor(
    windows,
    rows.map((row) => row.id),
    now,
  );
  const { requests } = maintenanceRequests(rows, active, now);
  if (requests.length === 0) return 0;
  const outcomes = await commitOperations(db, requests, context);
  return outcomes.filter((outcome) => outcome.written).length;
}

/** The admin API's view of a window, with its currently active occurrence. */
export function maintenanceWindowView(window: MaintenanceWindow, now: number, readOnlyCopies = true) {
  const occurrence = activeOccurrence(window, now);
  return {
    id: window.id,
    name: window.name,
    monitor_ids: window.monitorIds,
    mode: window.mode,
    starts_at: window.startsAt,
    ends_at: window.endsAt,
    weekdays: window.weekdays,
    local_start:
      window.localStart === null
        ? null
        : `${String(window.localStart.hour).padStart(2, "0")}:${String(window.localStart.minute).padStart(2, "0")}`,
    duration_seconds: window.durationSeconds,
    timezone: window.timezone,
    enabled: window.enabled,
    current: occurrence === null ? null : { starts_at: occurrence.start, ends_at: occurrence.end },
    copied: window.copiedFrom !== null,
    read_only: window.copiedFrom !== null && readOnlyCopies,
    created_at: window.createdAt,
    updated_at: window.updatedAt,
  };
}
