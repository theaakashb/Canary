// Maintenance windows: occurrences in the reader's own time, the list's
// wording, and the form's checks and request body. Pure, so the time zone
// arithmetic and the refusals are tested without a browser.

import { MONTHS, NBSP, clock, duration, sameDay, two } from "./format.ts";
import { type Amount, type Problems, type Unit, amountSeconds, toAmount } from "./form.ts";
import type { ApiMaintenanceWindow, ApiMonitor } from "./types.ts";

export type { Problems };

// ------------------------------------------------------------ time zones

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall-clock parts of an instant in a time zone. */
export function zoneParts(tz: string, t: number): Parts {
  const out: Parts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const p of formatter(tz).formatToParts(new Date(t))) {
    if (p.type === "year") out.year = Number(p.value);
    else if (p.type === "month") out.month = Number(p.value);
    else if (p.type === "day") out.day = Number(p.value);
    else if (p.type === "hour") out.hour = Number(p.value) % 24;
    else if (p.type === "minute") out.minute = Number(p.value);
    else if (p.type === "second") out.second = Number(p.value);
  }
  return out;
}

function asUtc(p: Parts): number {
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** How far the zone's wall clock is ahead of UTC at an instant, in ms. */
export function zoneOffset(tz: string, t: number): number {
  return asUtc(zoneParts(tz, t)) - Math.floor(t / 1000) * 1000;
}

/**
 * The instant a local wall-clock time happens in a time zone. A time that
 * occurs twice (when clocks fall back) is the earlier instant; one that does
 * not occur (when clocks spring forward) moves forward by the gap, as the
 * API's own schedule does.
 */
export function resolveLocal(tz: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const desired = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set<number>();
  for (const probe of [desired - 86_400_000, desired, desired + 86_400_000]) offsets.add(zoneOffset(tz, probe));
  for (const o of [...offsets]) offsets.add(zoneOffset(tz, desired - o));
  for (const o of [...offsets]) offsets.add(zoneOffset(tz, desired - o));
  const candidates = [...offsets].map((o) => desired - o);
  const matches = candidates.filter((t) => {
    const p = zoneParts(tz, t);
    return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
  });
  if (matches.length) return Math.min(...matches);
  // In a gap: the first instant after the jump, which reads later than the time asked for.
  const shifted = candidates.filter((t) => asUtc(zoneParts(tz, t)) > desired);
  return Math.min(...(shifted.length ? shifted : candidates));
}

/** Whether a string is a time zone the browser knows. */
export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The browser's own time zone, or UTC when it cannot be told. */
export function deviceTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * Time zones to offer: the device's own, UTC, every zone the browser lists,
 * and a stored zone the browser's list leaves out (such as Asia/Kolkata where
 * the list has Asia/Calcutta), so an opened window always shows its zone.
 */
export function timeZoneChoices(device: string, stored?: string | null): { value: string; label: string }[] {
  let supported: string[] = [];
  try {
    const list = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    if (list) supported = list("timeZone");
  } catch {
    supported = [];
  }
  const set = new Set<string>([device, "UTC", ...supported]);
  if (stored && validTimeZone(stored)) set.add(stored);
  return [...set].map((value) => ({ value, label: value === device ? `${value} (this device)` : value }));
}

// ------------------------------------------------------------ occurrences

export interface Occurrence {
  start: number;
  end: number;
}

/** The occurrence of a window that is running or starts next, or null for a once window already over. */
export function nextOccurrence(w: ApiMaintenanceWindow, now: number): Occurrence | null {
  if (w.mode === "once") {
    // A once window already started (and not active now) has ended, also when it was ended early.
    if (w.starts_at === null || w.ends_at === null || w.starts_at <= now) return null;
    return { start: w.starts_at, end: w.ends_at };
  }
  if (w.weekdays === null || w.local_start === null || w.duration_seconds === null || w.timezone === null) return null;
  const [hour, minute] = w.local_start.split(":").map(Number);
  const days = new Set(w.weekdays);
  const p = zoneParts(w.timezone, now);
  // The first occurrence that starts after now: when nothing is active (current is null),
  // an occurrence whose planned end is still ahead may have been ended early, so it is not next.
  for (let offset = 0; offset <= 8; offset++) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + offset));
    const y = d.getUTCFullYear();
    const mo = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const weekday = d.getUTCDay();
    if (!days.has(weekday)) continue;
    const start = resolveLocal(w.timezone, y, mo, day, hour, minute);
    const end = start + w.duration_seconds * 1000;
    if (start > now) return { start, end };
  }
  return null;
}

// ------------------------------------------------------------ wording

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function dateLocal(t: number, now: number): string {
  const d = new Date(t);
  const n = new Date(now);
  const year = d.getFullYear() === n.getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year}`;
}

/** When a start is, in the reader's own time: "today 10:00", "tonight 03:00", "tomorrow 09:00", "Sun 27 Dec 01:00". */
export function startPhrase(t: number, now: number): string {
  const d = new Date(t);
  const n = new Date(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const time = clock(t);
  const h = d.getHours();
  // "Tonight" is this evening (today from 18:00) or the coming night (before 06:00 tomorrow,
  // when the reader is already in the evening or night now). Tomorrow evening is "tomorrow".
  if (sameDay(d, n)) return h >= 18 || h < 6 ? `tonight ${time}` : `today ${time}`;
  if (sameDay(d, tomorrow)) {
    const evening = n.getHours() >= 18;
    return h < 6 && evening ? `tonight ${time}` : `tomorrow ${time}`;
  }
  return `${DAY_NAMES[d.getDay()].slice(0, 3)} ${dateLocal(t, now)} ${time}`;
}

/** "today 01:00 to 03:00", "12 Jan 08:00 to 12:00", "11 Jan 23:00 to 12 Jan 01:00". */
export function rangePhrase(start: number, end: number, now: number): string {
  const s = new Date(start);
  const e = new Date(end);
  const n = new Date(now);
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  const startDay = sameDay(s, n) ? "today" : sameDay(s, y) ? "yesterday" : dateLocal(start, now);
  if (sameDay(s, e)) return `${startDay} ${clock(start)} to ${clock(end)}`;
  const endDay = sameDay(e, n) ? "today" : dateLocal(end, now);
  return `${startDay} ${clock(start)} to ${endDay} ${clock(end)}`;
}

function weekdayList(days: readonly number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  const names = sorted.map((d) => DAY_NAMES[d] ?? "");
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The repeat in words: "Every day", "Every Sunday", "Every Monday and Wednesday". */
export function repeatPhrase(w: ApiMaintenanceWindow): string {
  if (w.mode === "once") return "Once";
  const days = [...new Set(w.weekdays ?? [])].sort((a, b) => a - b);
  if (days.length === 7) return "Every day";
  return `Every ${weekdayList(days)}`;
}

/** Which monitors a window covers: "All monitors" or their names. */
export function monitorsPhrase(w: ApiMaintenanceWindow, monitors: readonly ApiMonitor[]): string {
  if (w.monitor_ids === null) return "All monitors";
  const byId = new Map(monitors.map((m) => [m.id, m.name]));
  const names = w.monitor_ids.map((id) => byId.get(id)).filter((n): n is string => n !== undefined);
  return names.length ? names.join(", ") : "No monitors left";
}

/** A window lasting a day or more states its length exactly: 48 h, 36 h, 7 d, 1 d 1 s. */
export function lengthPhrase(seconds: number): string {
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    if (hours >= 168 && hours % 24 === 0) return `${hours / 24}${NBSP}d`;
    return `${hours}${NBSP}h`;
  }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days}${NBSP}d`);
  if (hours) parts.push(`${hours}${NBSP}h`);
  if (minutes) parts.push(`${minutes}${NBSP}min`);
  if (rest) parts.push(`${rest}${NBSP}s`);
  return parts.join(" ");
}

/** The wall clock of an instant in a time zone: "23:00". */
function zoneClock(tz: string, t: number): string {
  const p = zoneParts(tz, t);
  return `${two(p.hour)}:${two(p.minute)}`;
}

/** Whether two zones agree on the clock now and half a year from now (names like Asia/Calcutta and Asia/Kolkata are one zone). */
export function sameZone(a: string, b: string, now: number): boolean {
  if (a === b) return true;
  if (!validTimeZone(a) || !validTimeZone(b)) return false;
  const other = now + 182 * 86_400_000;
  return zoneOffset(a, now) === zoneOffset(b, now) && zoneOffset(a, other) === zoneOffset(b, other);
}

/** "New York time" for America/New_York, "UTC time" for UTC. */
export function zoneName(tz: string): string {
  const city = (tz.split("/").pop() ?? tz).replace(/_/g, " ");
  return `${city} time`;
}

export interface WindowStatus {
  kind: "running" | "next" | "ended" | "off";
  text: string;
}

/** The status word beside a window: "Running · ends in 22 min", "Next · tonight 03:00", "Off" or "Ended". */
export function describeStatus(w: ApiMaintenanceWindow, now: number): WindowStatus {
  if (w.enabled === false) {
    const over = w.mode === "once" && w.ends_at !== null && w.ends_at <= now;
    return over ? { kind: "ended", text: "Ended" } : { kind: "off", text: "Off" };
  }
  if (w.current && w.current.ends_at > now) return { kind: "running", text: `Running · ends in ${duration(w.current.ends_at - now)}` };
  // A once window ended early has ends_at set to now; so a once window whose time covers now
  // is running, even if the answer was read a moment before its start (a fast device clock).
  // A small margin: a once window ended early has ends_at set to the server's now, which a slightly
  // different client clock could still read as a moment ahead.
  if (!w.current && w.mode === "once" && w.starts_at !== null && w.ends_at !== null && w.starts_at <= now && now + 2000 < w.ends_at) {
    return { kind: "running", text: `Running · ends in ${duration(w.ends_at - now)}` };
  }
  const occ = nextOccurrence(w, now);
  if (occ) return { kind: "next", text: `Next · ${startPhrase(occ.start, now)}` };
  return { kind: "ended", text: "Ended" };
}

/**
 * The plan line: "Every day · 03:00 to 03:15 · API, Sign-in service". For a
 * repeating window the weekdays and the clock belong to the window's own time
 * zone, so they always match each other; when that zone is not the reader's,
 * the line names it ("Every Monday · 23:00 to 01:00 · New York time · API").
 * A once window is shown in the reader's own time.
 */
export function describePlan(w: ApiMaintenanceWindow, monitors: readonly ApiMonitor[], now: number, readerZone: string = deviceTimeZone()): string {
  let when = "";
  let zone = "";
  if (w.mode === "once") {
    when = w.starts_at !== null && w.ends_at !== null ? rangePhrase(w.starts_at, w.ends_at, now) : "";
  } else if (w.timezone) {
    const tz = w.timezone;
    const current: Occurrence | null = w.current && w.current.ends_at > now ? { start: w.current.starts_at, end: w.current.ends_at } : null;
    const occ = current ?? nextOccurrence(w, now);
    const length = w.duration_seconds ?? 0;
    if (occ && length >= 86_400) when = `${zoneClock(tz, occ.start)}, for ${lengthPhrase(length)}`;
    else if (occ) when = `${zoneClock(tz, occ.start)} to ${zoneClock(tz, occ.end)}`;
    else if (w.local_start) when = w.local_start;
    if (!sameZone(tz, readerZone, now)) zone = zoneName(tz);
  }
  return [repeatPhrase(w), when, zone, monitorsPhrase(w, monitors)].filter(Boolean).join(" · ");
}

// ------------------------------------------------------------ the form

export type Repeat = "once" | "daily" | "weekly";
export const LENGTH_UNITS: Unit[] = ["seconds", "minutes", "hours"];

export interface WindowForm {
  name: string;
  repeat: Repeat;
  /** datetime-local values in the reader's own time: "2027-01-12T08:00". */
  starts: string;
  ends: string;
  /** API numbering: 0 = Sunday to 6 = Saturday. */
  weekdays: number[];
  /** "HH:MM" in the window's time zone. */
  at: string;
  length: Amount;
  timezone: string;
  scope: "all" | "some";
  monitorIds: string[];
}

export type WindowField = "name" | "repeat" | "starts" | "ends" | "weekdays" | "at" | "length" | "timezone" | "monitors";
export type WindowProblems = Partial<Record<WindowField, string>>;
export const WINDOW_FIELD_ORDER: WindowField[] = ["name", "repeat", "starts", "ends", "weekdays", "at", "length", "timezone", "monitors"];

export function localInput(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** A new window's form: a daily 15-minute window at 03:00 in the device's time zone, all monitors. */
export function emptyWindowForm(now: number, timezone: string): WindowForm {
  const start = Math.ceil((now + 3_600_000) / 900_000) * 900_000;
  return {
    name: "",
    repeat: "daily",
    starts: localInput(start),
    ends: localInput(start + 3_600_000),
    weekdays: [0],
    at: "03:00",
    length: { n: "15", unit: "minutes" },
    timezone,
    scope: "all",
    monitorIds: [],
  };
}

export function windowFormFrom(w: ApiMaintenanceWindow, timezone: string): WindowForm {
  const repeat: Repeat = w.mode === "once" ? "once" : (w.weekdays?.length ?? 0) === 7 ? "daily" : "weekly";
  return {
    name: w.name,
    repeat,
    starts: w.starts_at !== null ? localInput(w.starts_at) : localInput(Date.now()),
    ends: w.ends_at !== null ? localInput(w.ends_at) : localInput(Date.now() + 3_600_000),
    weekdays: w.weekdays && w.weekdays.length ? w.weekdays : [0],
    at: w.local_start ?? "03:00",
    length: toAmount(w.duration_seconds ?? 900, LENGTH_UNITS),
    timezone: w.timezone ?? timezone,
    scope: w.monitor_ids === null ? "all" : "some",
    monitorIds: w.monitor_ids ?? [],
  };
}

function inputTime(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) return null;
  const t = new Date(text).getTime();
  return Number.isFinite(t) ? t : null;
}

export interface WindowBuildContext {
  /** The values the form opened with. Present for an edit: only fields that differ are sent and checked. */
  initial?: WindowForm;
  /** The stored window being edited: its exact starts_at and ends_at, which the form shows only to the minute. */
  existing?: ApiMaintenanceWindow;
  /** The monitors that still exist: ids of deleted ones are dropped when the monitor choice is saved. */
  knownMonitorIds?: readonly string[];
}

const sortedKey = (list: readonly number[] | readonly string[]): string => [...new Set<string | number>(list)].map(String).sort().join(",");

/** The complete API body a form describes, before any comparison or check. */
interface RawWindowBody {
  name: string;
  monitor_ids: string[] | null;
  mode: "once" | "repeating";
  starts_at: number | null;
  ends_at: number | null;
  weekdays: number[];
  local_start: string;
  duration_seconds: number | null;
  timezone: string;
}

function rawWindowBody(v: WindowForm, known?: readonly string[]): RawWindowBody {
  const repeating = v.repeat !== "once";
  return {
    name: v.name.trim(),
    monitor_ids: v.scope === "all" ? null : known ? v.monitorIds.filter((id) => known.includes(id)) : [...v.monitorIds],
    mode: repeating ? "repeating" : "once",
    starts_at: repeating ? null : inputTime(v.starts),
    ends_at: repeating ? null : inputTime(v.ends),
    weekdays: !repeating ? [] : v.repeat === "daily" ? [0, 1, 2, 3, 4, 5, 6] : [...new Set(v.weekdays)].sort((a, b) => a - b),
    local_start: repeating ? v.at : "",
    duration_seconds: repeating ? amountSeconds(v.length) : null,
    timezone: repeating ? v.timezone : "",
  };
}

function sameMonitorChoice(a: string[] | null, b: string[] | null): boolean {
  if (a === null || b === null) return a === b;
  return sortedKey(a) === sortedKey(b);
}

const ONCE_FIELDS = ["starts_at", "ends_at"] as const;
const REPEATING_FIELDS = ["weekdays", "local_start", "duration_seconds", "timezone"] as const;

/**
 * Check the form and build the request body for a new or changed window.
 *
 * A new window sends every field of its mode. An edit builds the complete
 * body from the form and the same complete body from the form as it was
 * opened, and sends the fields that differ: opening and saving a window
 * without changes sends nothing, switching between once, every day and every
 * week sends what that switch changes, and a stored start or end that the
 * form can only show to the minute is never rewritten unless it was changed.
 * Only the fields being sent are checked.
 */
export function buildWindowBody(v: WindowForm, ctx: WindowBuildContext = {}): { problems: WindowProblems } | { body: Record<string, unknown> } {
  const p: WindowProblems = {};
  const cur = rawWindowBody(v, ctx.knownMonitorIds);
  const initial = ctx.initial;
  const edit = initial !== undefined;
  const send = new Set<keyof RawWindowBody>();

  if (!edit) {
    for (const key of ["name", "monitor_ids", "mode"] as const) send.add(key);
    for (const key of cur.mode === "once" ? ONCE_FIELDS : REPEATING_FIELDS) send.add(key);
  } else {
    const base = rawWindowBody(initial, ctx.knownMonitorIds);
    if (cur.name !== base.name) send.add("name");
    if (!sameMonitorChoice(cur.monitor_ids, base.monitor_ids)) send.add("monitor_ids");
    if (cur.mode !== base.mode) {
      // The server clears the other mode's fields on a switch, so every field of the new mode goes.
      send.add("mode");
      for (const key of cur.mode === "once" ? ONCE_FIELDS : REPEATING_FIELDS) send.add(key);
    } else if (cur.mode === "once") {
      if (cur.starts_at !== base.starts_at) send.add("starts_at");
      if (cur.ends_at !== base.ends_at) send.add("ends_at");
    } else {
      // Daily and weekly are both repeating: compare the weekdays that would be sent, not the choice's name.
      if (sortedKey(cur.weekdays) !== sortedKey(base.weekdays)) send.add("weekdays");
      if (cur.local_start !== base.local_start) send.add("local_start");
      if (cur.duration_seconds !== base.duration_seconds) send.add("duration_seconds");
      if (cur.timezone !== base.timezone) send.add("timezone");
    }
  }

  if (send.has("name")) {
    if (!cur.name) p.name = "Give the window a name.";
    else if (cur.name.length > 200) p.name = "Use 200 characters or fewer.";
  }
  if (send.has("monitor_ids") && v.scope === "some" && (cur.monitor_ids?.length ?? 0) === 0) {
    p.monitors = v.monitorIds.length > 0
      ? "The monitors this window chose were deleted. Choose at least one monitor, or pick All monitors."
      : "Choose at least one monitor, or pick All monitors.";
  }
  if (cur.mode === "once") {
    const checkStarts = send.has("starts_at");
    const checkEnds = send.has("ends_at");
    if (checkStarts && cur.starts_at === null) p.starts = "Choose when the window starts.";
    if (checkEnds && cur.ends_at === null) p.ends = "Choose when it ends.";
    // Only a save that sends a time is checked; an untouched stored pair is never rewritten or refused.
    if (checkStarts || checkEnds) {
      const starts = checkStarts ? cur.starts_at : (ctx.existing?.starts_at ?? inputTime(v.starts));
      const ends = checkEnds ? cur.ends_at : (ctx.existing?.ends_at ?? inputTime(v.ends));
      if (starts !== null && ends !== null) {
        if (ends <= starts) p.ends = "Ends must be after it starts.";
        else if (ends - starts > 31_536_000_000) p.ends = "A one-time window can last at most 1 year.";
      }
    }
  } else {
    if (send.has("weekdays") && v.repeat === "weekly" && cur.weekdays.length === 0) p.weekdays = "Choose at least one day.";
    if (send.has("local_start") && !/^([01]\d|2[0-3]):[0-5]\d$/.test(cur.local_start)) p.at = "Starts at needs a time like 03:00.";
    if (send.has("duration_seconds")) {
      const seconds = cur.duration_seconds;
      if (seconds === null || seconds <= 0) p.length = "Lasts needs a whole number above 0.";
      else if (seconds < 60) p.length = "Lasts 1 minute or more.";
      else if (seconds > 604_800) p.length = "Lasts 7 days or less.";
    }
    if (send.has("timezone") && (!cur.timezone || !validTimeZone(cur.timezone))) p.timezone = "Choose a time zone from the list.";
  }

  if (Object.keys(p).length) return { problems: p };
  const body: Record<string, unknown> = {};
  for (const key of send) body[key] = cur[key];
  return { body };
}

export type WindowSavePlan =
  | { problems: WindowProblems }
  | { request: "none" }
  | { request: "create" | "update"; body: Record<string, unknown>; refreshMonitors: true };

/**
 * What Save does: field problems, nothing to send (the form and the window
 * are truly equal), or a create or update request that is followed by reading
 * the monitors again because the window may have started or ended for them.
 */
export function windowSavePlan(v: WindowForm, ctx: WindowBuildContext = {}): WindowSavePlan {
  const built = buildWindowBody(v, ctx);
  if ("problems" in built) return built;
  if (ctx.initial !== undefined && Object.keys(built.body).length === 0) return { request: "none" };
  return { request: ctx.initial !== undefined ? "update" : "create", body: built.body, refreshMonitors: true };
}

/** The save plan for a form, from its current values, the values it opened with, the stored window and the monitors that exist. */
export function planWindowSave(v: WindowForm, opened: WindowForm | null, existing: ApiMaintenanceWindow | undefined, monitors: readonly ApiMonitor[]): WindowSavePlan {
  return windowSavePlan(v, { initial: opened ?? undefined, existing, knownMonitorIds: monitors.map((m) => m.id) });
}

/**
 * The form after the window was changed elsewhere: the window as it is stored
 * now, with every field the person had changed since opening it.
 */
export function rebaseWindowForm(typed: WindowForm, opened: WindowForm, stored: WindowForm): WindowForm {
  const changed = (key: keyof WindowForm) => JSON.stringify(typed[key]) !== JSON.stringify(opened[key]);
  const edits = Object.fromEntries((Object.keys(typed) as (keyof WindowForm)[]).filter(changed).map((key) => [key, typed[key]]));
  const next: WindowForm = { ...stored, ...edits };
  // The choice and its list belong together.
  return changed("scope") || changed("monitorIds") ? { ...next, scope: typed.scope, monitorIds: typed.monitorIds } : next;
}

/**
 * What an automatic read of the windows does when it fails: an ended session is
 * reported through the quiet refresh (so a cancelled sign-in dialog stays
 * closed), anything else as a load problem.
 */
export function autoReadFailure(error: unknown): "refresh" | "problem" {
  return typeof error === "object" && error !== null && (error as { status?: unknown }).status === 401 ? "refresh" : "problem";
}

/** How long until the list should read the windows again: at the next start or end, or null when nothing is due. */
export function nextRefreshDelay(windows: readonly ApiMaintenanceWindow[], now: number): number | null {
  const at = nextBoundary(windows, now);
  return at === null ? null : Math.max(0, at - now) + 50;
}

/** Send the planned request, then read the monitors again. Throws when the request fails. */
export async function saveWindowRequest(
  deps: { create(body: Record<string, unknown>): Promise<unknown>; update(body: Record<string, unknown>): Promise<unknown>; refresh(): void },
  plan: { request: "create" | "update"; body: Record<string, unknown>; refreshMonitors: boolean },
): Promise<void> {
  if (plan.request === "create") await deps.create(plan.body);
  else await deps.update(plan.body);
  if (plan.refreshMonitors) deps.refresh();
}

const PROBLEM_FIELDS: Partial<Record<keyof WindowForm, WindowField[]>> = {
  name: ["name"],
  // Changing the repeat choice may resolve a schedule problem of either mode.
  repeat: ["repeat", "starts", "ends", "weekdays", "at", "length", "timezone"],
  // Starts and Ends are checked together: correcting either clears both messages.
  starts: ["starts", "ends"],
  ends: ["starts", "ends"],
  weekdays: ["weekdays"],
  at: ["at"],
  length: ["length"],
  timezone: ["timezone"],
  scope: ["monitors"],
  monitorIds: ["monitors"],
};

/** Change one field of the window form; problems of that field (and the ones it decides) go away at once. */
export function changeWindowForm<K extends keyof WindowForm>(form: WindowForm, problems: WindowProblems, key: K, value: WindowForm[K]): { form: WindowForm; problems: WindowProblems } {
  const clear = PROBLEM_FIELDS[key] ?? [];
  let next = problems;
  for (const field of clear) {
    if (next[field] !== undefined) {
      if (next === problems) next = { ...problems };
      delete next[field];
    }
  }
  return { form: { ...form, [key]: value }, problems: next };
}

/**
 * The next moment a window's status changes without any action: a running
 * window's end, or the start of the next occurrence. The list reads the
 * windows again then, so a start or end that passes is shown at once.
 */
export function nextBoundary(windows: readonly ApiMaintenanceWindow[], now: number): number | null {
  let next: number | null = null;
  for (const w of windows) {
    // Off: nothing about it changes by itself.
    if (w.enabled === false) continue;
    let at: number | null = null;
    if (w.current && w.current.ends_at > now) at = w.current.ends_at;
    else {
      const occ = nextOccurrence(w, now);
      if (occ) at = occ.start;
    }
    if (at !== null && (next === null || at < next)) next = at;
  }
  return next;
}

export interface WindowApiProblem {
  field?: WindowField;
  text: string;
}

const WINDOW_FIELDS: Record<string, WindowField> = {
  name: "name",
  monitor_ids: "monitors",
  mode: "repeat",
  starts_at: "starts",
  ends_at: "ends",
  weekdays: "weekdays",
  local_start: "at",
  duration_seconds: "length",
  timezone: "timezone",
};

/** Where a refused save or action belongs, in the page's words. */
export function windowProblem(code: string, message: string): WindowApiProblem {
  if (code === "not_active") return { text: "This window is not running now. It may have just ended." };
  if (code === "not_found") return { text: "This window no longer exists. It may have been deleted by someone else." };
  if (code === "conflict") return { text: "This window was changed elsewhere at the same moment. Reload the page to see the change, then try again." };
  if (/unknown monitor/.test(message)) return { field: "monitors", text: "One of the chosen monitors no longer exists. Choose again." };
  if (/at most \d+ .*maintenance windows/.test(message)) {
    return { text: "You can plan at most 20 windows that have not ended yet. Delete or shorten another window first." };
  }
  const named = message.match(/^([a-z_]+)\b/);
  const field = named ? WINDOW_FIELDS[named[1]] : undefined;
  if (field === undefined) return { text: message ? `Canary answered: ${message}` : "Canary did not save it. Try again." };
  const lower = message.toLowerCase();
  let text: string;
  switch (field) {
    case "name":
      text = /at most/.test(lower) ? "Use 200 characters or fewer." : "Give the window a name.";
      break;
    case "ends":
      if (/after starts_at/.test(lower)) text = "Ends must be after it starts.";
      else if (/can last at most/.test(lower)) text = "A one-time window can last at most 1 year.";
      else text = "Choose when it ends.";
      break;
    case "starts":
      text = "Choose when the window starts.";
      break;
    case "weekdays":
      text = "Choose at least one day.";
      break;
    case "at":
      text = "Starts at needs a time like 03:00.";
      break;
    case "length":
      text = "Lasts 1 minute or more, up to 7 days.";
      break;
    case "timezone":
      text = "Choose a time zone from the list.";
      break;
    case "monitors":
      text = "Choose at least one monitor, or pick All monitors.";
      break;
    case "repeat":
      text = "Choose Once, Every day or Every week.";
      break;
  }
  return { field, text };
}
