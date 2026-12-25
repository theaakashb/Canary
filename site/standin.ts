// The demo's stand-in API: every request the real dashboard makes is answered
// here, in this browser. Nothing is sent anywhere; the state is kept in this
// browser's storage and survives a reload. The monitors, history, checks and
// maintenance windows are invented.

import { isPortUrl } from "../src/scheduler/target.ts";
import type {
  ApiFigure,
  ApiHistory,
  ApiInstallation,
  ApiMaintenanceWindow,
  ApiMonitor,
  ApiResult,
  ApiShares,
  ApiState,
  ApiSubCheck,
  ApiUptime,
  Visibility,
} from "../src/client/lib/types.ts";
import { KEYWORD_MAX_LENGTH } from "../src/scheduler/keyword.ts";
import { DEFAULT_FAILURES_FOR_DOWN, MAX_FAILURES_FOR_DOWN } from "../src/scheduler/limits.ts";
import { isPublicRefreshSeconds, type PublicRefreshSeconds } from "../src/public-refresh.ts";
import { historyDaysOf, isPublicHistoryDays, type PublicHistoryDays } from "../src/public-history.ts";

const STORAGE_KEY = "canary.demo.v1";
const STATE_VERSION = 5;
const FAILURES_REFUSED = `failures_for_down must be an integer between 1 and ${MAX_FAILURES_FOR_DOWN}`;

/** A response shape with every optional field present, as this stand-in always answers. */
type Complete<T> = { [K in keyof T]-?: Exclude<T[K], undefined> };
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const HOURS_SHOWN = 168;
const HISTORY_DAYS = 365;
const DAYS_SHOWN = 30;
/** Upper limits when saved state is read, so a hand-made value cannot hang the page. */
const MAX_SAVED_CHARS = 1_000_000;
const MAX_SAVED_MONITORS = 200;
const MAX_SAVED_WINDOWS = 200;
const MAX_DATE_MS = 8.64e15;

export interface StoredAlert {
  id: number;
  from_state: ApiState | null;
  to_state: ApiState;
  created_at: number;
  spell?: { ms: number; states: ApiState[] } | null;
}

export type MaintenanceWindow = ApiMaintenanceWindow & {
  /** Internal: when a running occurrence was ended early. */
  _ended_at?: number;
};

export type TourStep = "1" | "2" | "2b" | "3" | "4" | "5" | "done";

export interface TourState {
  step: TourStep;
  monitorId?: string;
  /** Set just after the tour saves its monitor, so its side page is closed once. */
  closeSide?: boolean;
}

interface StoredMonitor {
  id: string;
  name: string;
  type: "pull" | "push";
  group: string | null;
  url: string | null;
  method: string;
  expected_status: number | null;
  timeout_ms: number;
  latency_threshold_ms: number | null;
  follow_redirects: boolean;
  ignore_tls: boolean;
  keyword: string | null;
  // Optional: state saved by an older demo lacks them.
  keyword_inverted?: boolean;
  json_path?: string | null;
  json_value?: string | null;
  failures_for_down?: number;
  push_token: string | null;
  notify_type: ApiMonitor["notify_type"];
  notify_webhook_url_set: boolean;
  notify_telegram_bot_token_set: boolean;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: boolean;
  remind_hours?: number | null;
  interval_seconds: number;
  grace_seconds: number;
  push_limit_per_hour: number;
  created_at: number;
  results: ApiResult[];
  hours: (ApiFigure | null)[];
  hours_start: number;
  days: (ApiFigure | null)[];
  days_start: number;
  own_state: ApiState | null;
  own_message: string | null;
  own_at: number | null;
  subchecks: ApiSubCheck[];
  state: ApiState | null;
  alert_failure: null;
  // What the stand-in keeps for itself.
  base_ms: number;
  manual_paused: boolean;
  manual_paused_until: number | null;
  paused_by_window_until: number | null;
  forced_down: boolean;
  scripted: { at: number; status: ApiState }[];
  next_check_at: number | null;
  alerts: StoredAlert[];
  last_credit_at: number | null;
  down_since: number | null;
}

interface DemoState {
  v: number;
  seeded_at: number;
  next_id: number;
  next_alert_id: number;
  monitors: StoredMonitor[];
  windows: MaintenanceWindow[];
  visibility: Visibility;
  public_refresh_seconds: PublicRefreshSeconds;
  /** Absent in state saved before the setting existed. */
  public_history_days?: PublicHistoryDays | null;
  tour: TourState;
  last_created_id: string | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StandinOptions {
  storage?: StorageLike | null;
  now?: () => number;
  /** Start the clock that runs checks and timed pauses. Off in tests. */
  autoTick?: boolean;
  onRequest?: (method: string, path: string) => void;
}

interface SeedMonitor {
  id: string;
  group: string;
  name: string;
  type: "pull" | "push";
  url?: string;
  every: number;
  alert: "telegram" | "webhook" | "none";
  shares: [number, number, number] | null;
  past: number[];
  base_ms?: number;
  keyword?: string;
  state?: "up" | "paused" | "maintenance" | "nodata";
  subchecks?: string[];
}

// Invented monitors, public example.com addresses and nothing faster than a minute.
const SEED: SeedMonitor[] = [
  { id: "shop", group: "Websites", name: "Shop front", type: "pull", url: "https://shop.example.com/", every: 60, alert: "telegram", shares: [99.98, 0.02, 0], past: [], base_ms: 212, keyword: "Add to cart" },
  { id: "docs", group: "Websites", name: "Docs", type: "pull", url: "https://docs.example.com/", every: 300, alert: "webhook", shares: [100, 0, 0], past: [], base_ms: 148 },
  { id: "blog", group: "Websites", name: "Blog", type: "pull", url: "https://blog.example.com/", every: 300, alert: "telegram", shares: [99.71, 0.08, 0.21], past: [6, 19], base_ms: 301 },
  { id: "help", group: "Websites", name: "Help centre", type: "pull", url: "https://help.example.com/", every: 300, alert: "none", shares: [99.99, 0.01, 0], past: [], base_ms: 187 },
  { id: "landing", group: "Websites", name: "Landing page", type: "pull", url: "https://www.example.com/", every: 60, alert: "telegram", shares: [100, 0, 0], past: [], base_ms: 96 },
  { id: "api", group: "APIs", name: "API", type: "pull", url: "https://api.example.com/health", every: 60, alert: "telegram", shares: [99.91, 0.07, 0.02], past: [11], base_ms: 63 },
  { id: "signin", group: "APIs", name: "Sign-in service", type: "pull", url: "https://id.example.com/health", every: 60, alert: "telegram", shares: [99.97, 0.03, 0], past: [], base_ms: 88 },
  { id: "pay", group: "APIs", name: "Payments", type: "pull", url: "https://pay.example.com/health", every: 60, alert: "webhook", shares: [99.99, 0, 0.01], past: [23], base_ms: 120 },
  { id: "search", group: "APIs", name: "Search", type: "pull", url: "https://search.example.com/health", every: 120, alert: "telegram", shares: [99.84, 0.16, 0], past: [], base_ms: 240 },
  { id: "img", group: "APIs", name: "Image resizer", type: "pull", url: "https://img.example.com/health", every: 300, alert: "webhook", shares: [99.95, 0.05, 0], past: [], base_ms: 174, state: "maintenance" },
  { id: "backup", group: "Jobs", name: "Nightly backup", type: "push", every: 86_400, alert: "telegram", shares: [99.6, 0, 0.4], past: [3] },
  { id: "invoice", group: "Jobs", name: "Invoice run", type: "push", every: 3_600, alert: "webhook", shares: [100, 0, 0], past: [] },
  { id: "mailer", group: "Jobs", name: "Report mailer", type: "push", every: 3_600, alert: "telegram", shares: [99.9, 0, 0.1], past: [14], state: "paused" },
  { id: "cache", group: "Jobs", name: "Cache warm-up", type: "push", every: 900, alert: "telegram", shares: [99.93, 0.07, 0], past: [] },
  { id: "cert", group: "Jobs", name: "Certificate renewal", type: "push", every: 86_400, alert: "telegram", shares: null, past: [], state: "nodata" },
  { id: "wd1", group: "Watchdogs", name: "Watchdog - Example", type: "push", every: 60, alert: "telegram", shares: [99.96, 0.02, 0.02], past: [27], subchecks: ["health", "disk", "queue"] },
  { id: "wd2", group: "Watchdogs", name: "Watchdog - Warehouse", type: "push", every: 60, alert: "telegram", shares: [99.95, 0.03, 0.02], past: [27], subchecks: ["health", "disk"] },
  { id: "wd3", group: "Watchdogs", name: "Watchdog - Office", type: "push", every: 60, alert: "webhook", shares: [99.97, 0.01, 0.02], past: [27], subchecks: ["health"] },
];

function dayStart(t: number): number {
  return Math.floor(t / DAY_MS) * DAY_MS;
}

function hourStart(t: number): number {
  return Math.floor(t / HOUR_MS) * HOUR_MS;
}

interface Interval {
  start: number;
  end: number;
}

/** Where a seed day's degraded and down time sits, centred on the monitor's check time of day. */
function dayWindows(dayStartMs: number, figure: ApiFigure, timeOfDay: number): { degraded: Interval | null; down: Interval | null } {
  const dayEnd = dayStartMs + DAY_MS;
  const place = (length: number): Interval => {
    const start = Math.max(dayStartMs, Math.min(dayStartMs + timeOfDay - Math.floor(length / 2), dayEnd - length));
    return { start, end: start + length };
  };
  let down: Interval | null = null;
  let degraded: Interval | null = null;
  if (figure.down_ms > 0 && figure.degraded_ms > 0) {
    // Degraded always comes directly before down; move both later when the day has no room before.
    const total = figure.degraded_ms + figure.down_ms;
    const start = Math.max(dayStartMs, Math.min(dayStartMs + timeOfDay - Math.floor(total / 2), dayEnd - total));
    degraded = { start, end: start + figure.degraded_ms };
    down = { start: degraded.end, end: degraded.end + figure.down_ms };
  } else if (figure.down_ms > 0) down = place(figure.down_ms);
  else if (figure.degraded_ms > 0) degraded = place(figure.degraded_ms);
  return { degraded, down };
}

function overlap(aStart: number, aEnd: number, interval: Interval | null): number {
  if (!interval) return 0;
  return Math.max(0, Math.min(aEnd, interval.end) - Math.max(aStart, interval.start));
}

function addFigure(day: ApiFigure, status: ApiState, ms: number): void {
  if (status === "up") day.up_ms += ms;
  else if (status === "degraded") day.degraded_ms += ms;
  else day.down_ms += ms;
}

function sharesOf(days: readonly (ApiFigure | null)[]): ApiShares | null {
  let up = 0;
  let degraded = 0;
  let down = 0;
  for (const day of days) {
    if (!day) continue;
    up += day.up_ms;
    degraded += day.degraded_ms;
    down += day.down_ms;
  }
  const total = up + degraded + down;
  if (total <= 0) return null;
  return { up: up / total, degraded: degraded / total, down: down / total };
}

/** Small deterministic generator so the invented history is the same on every first visit. */
function seededRandom(text: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}

function seedDays(seed: SeedMonitor, now: number): (ApiFigure | null)[] {
  const daysStart = dayStart(now) - (HISTORY_DAYS - 1) * DAY_MS;
  const days: (ApiFigure | null)[] = Array.from({ length: HISTORY_DAYS }, () => null);
  if (!seed.shares) return days;
  // The older 335 days are up; the last 30 days carry the invented shares, with today elapsed so far.
  for (let i = 0; i < HISTORY_DAYS - DAYS_SHOWN; i++) days[i] = { up_ms: DAY_MS, degraded_ms: 0, down_ms: 0 };
  const elapsed = Math.max(1, now - dayStart(now));
  const total = 29 * DAY_MS + elapsed;
  for (let i = 0; i < 29; i++) days[HISTORY_DAYS - DAYS_SHOWN + i] = { up_ms: DAY_MS, degraded_ms: 0, down_ms: 0 };
  days[HISTORY_DAYS - 1] = { up_ms: elapsed, degraded_ms: 0, down_ms: 0 };
  const [, degradedPct, downPct] = seed.shares;
  let downLeft = Math.round((downPct / 100) * total);
  const downDays = seed.past;
  const base = HISTORY_DAYS - DAYS_SHOWN;
  if (downDays.length && downLeft > 0) {
    for (let k = 0; k < downDays.length; k++) {
      const day = days[base + downDays[k]];
      if (!day) continue;
      const amount = Math.min(day.up_ms, k === downDays.length - 1 ? downLeft : Math.floor(downLeft / (downDays.length - k)));
      downLeft -= amount;
      day.down_ms += amount;
      day.up_ms -= amount;
    }
  }
  const degradedLeft = Math.round((degradedPct / 100) * total);
  if (degradedLeft > 0) {
    const target = downDays.length ? base + downDays[downDays.length - 1] : HISTORY_DAYS - 2;
    const day = days[target];
    if (day) {
      const amount = Math.min(day.up_ms, degradedLeft);
      day.degraded_ms += amount;
      day.up_ms -= amount;
    }
  }
  void daysStart;
  return days;
}

function seedHours(days: readonly (ApiFigure | null)[], daysStart: number, now: number, timeOfDay: number): { hours: (ApiFigure | null)[]; hoursStart: number } {
  const hoursStart = hourStart(now) - (HOURS_SHOWN - 1) * HOUR_MS;
  const hours: (ApiFigure | null)[] = [];
  for (let i = 0; i < HOURS_SHOWN; i++) {
    const hs = hoursStart + i * HOUR_MS;
    const he = Math.min(hs + HOUR_MS, now);
    if (he <= hs) {
      hours.push(null);
      continue;
    }
    const ds = dayStart(hs);
    const day = days[Math.floor((ds - daysStart) / DAY_MS)];
    if (!day) {
      hours.push(null);
      continue;
    }
    const windows = dayWindows(ds, day, timeOfDay);
    const down = overlap(hs, he, windows.down);
    const degraded = overlap(hs, he, windows.degraded);
    const up = Math.max(0, he - hs - down - degraded);
    hours.push({ up_ms: up, degraded_ms: degraded, down_ms: down });
  }
  return { hours, hoursStart };
}

function seedAlerts(days: readonly (ApiFigure | null)[], daysStart: number, now: number, timeOfDay: number): StoredAlert[] {
  const alerts: StoredAlert[] = [];
  const first = Math.max(0, HISTORY_DAYS - 90);
  for (let i = first; i < HISTORY_DAYS; i++) {
    const day = days[i];
    if (!day || (day.down_ms === 0 && day.degraded_ms === 0)) continue;
    const ds = daysStart + i * DAY_MS;
    const windows = dayWindows(ds, day, timeOfDay);
    let current: ApiState = "up";
    const push = (next: ApiState, at: number, spell: StoredAlert["spell"]) => {
      if (next === current) return;
      alerts.push({ id: 0, from_state: current, to_state: next, created_at: at, spell });
      current = next;
    };
    if (windows.degraded) push("degraded", windows.degraded.start, null);
    if (windows.down) {
      push("down", windows.down.start, null);
      push("up", windows.down.end, {
        ms: windows.down.end - Math.min(windows.down.start, windows.degraded?.start ?? Infinity),
        states: windows.degraded ? ["degraded", "down"] : ["down"],
      });
    } else if (windows.degraded) {
      push("up", windows.degraded.end, { ms: windows.degraded.end - windows.degraded.start, states: ["degraded"] });
    }
  }
  void now;
  return alerts;
}

function seedMonitor(seed: SeedMonitor, index: number, now: number): StoredMonitor {
  const random = seededRandom(seed.id);
  const intervalMs = seed.every * 1000;
  const lastAt = now - 40_000 - (index % 7) * 1000;
  const nodata = seed.state === "nodata";
  const created_at = now - (400 + index) * DAY_MS;
  const days = seedDays(seed, now);
  const daysStart = dayStart(now) - (HISTORY_DAYS - 1) * DAY_MS;
  const timeOfDay = lastAt - dayStart(lastAt);
  const { hours, hoursStart } = seedHours(days, daysStart, now, timeOfDay);
  const alerts = seedAlerts(days, daysStart, now, timeOfDay);
  const results: ApiResult[] = [];
  if (!nodata) {
    const base = seed.base_ms ?? 120;
    for (let i = 0; i < 60; i++) {
      const at = lastAt - (60 - 1 - i) * intervalMs;
      const day = days[Math.floor((dayStart(at) - daysStart) / DAY_MS)];
      let status: ApiState = "up";
      if (day) {
        const windows = dayWindows(dayStart(at), day, timeOfDay);
        if (windows.down && at >= windows.down.start && at < windows.down.end) status = "down";
        else if (windows.degraded && at >= windows.degraded.start && at < windows.degraded.end) status = "degraded";
      }
      const latency =
        seed.type === "pull"
          ? status === "down"
            ? null
            : status === "degraded"
              ? 1200
              : Math.max(8, Math.round(base * (0.86 + 0.28 * random())))
          : null;
      const message = status === "down" ? (seed.type === "push" ? "No push arrived" : "HTTP 503") : seed.type === "push" ? "OK" : "";
      results.push({ at, status, message, latency_ms: latency });
    }
  }
  const subchecks: ApiSubCheck[] = (seed.subchecks ?? []).map((name) => ({
    name,
    state: "up",
    message: "ok",
    updated_at: lastAt,
    ttl_seconds: null,
    expires_at: null,
  }));
  return {
    id: seed.id,
    name: seed.name,
    type: seed.type,
    group: seed.group,
    url: seed.type === "pull" ? (seed.url ?? "") : null,
    method: "GET",
    expected_status: null,
    timeout_ms: 8000,
    latency_threshold_ms: seed.type === "pull" ? 800 : null,
    follow_redirects: false,
    ignore_tls: false,
    keyword: seed.keyword ?? null,
    push_token: seed.type === "push" ? `demo-${seed.id}-push` : null,
    notify_type: seed.alert === "none" ? null : seed.alert,
    notify_webhook_url_set: seed.alert === "webhook",
    notify_telegram_bot_token_set: seed.alert === "telegram",
    notify_telegram_chat_id: seed.alert === "telegram" ? `-10000000000${String(index).padStart(2, "0")}` : null,
    notify_telegram_thread_id: null,
    notify_telegram_silent: false,
    interval_seconds: seed.every,
    grace_seconds: seed.type === "push" ? 60 : 0,
    push_limit_per_hour: 120,
    created_at,
    results,
    hours,
    hours_start: hoursStart,
    days,
    days_start: daysStart,
    own_state: nodata ? null : "up",
    own_message: null,
    own_at: nodata ? null : lastAt,
    subchecks,
    state: nodata ? null : "up",
    alert_failure: null,
    base_ms: seed.base_ms ?? 120,
    manual_paused: seed.state === "paused",
    manual_paused_until: seed.state === "paused" ? now + 48 * 60_000 : null,
    paused_by_window_until: null,
    forced_down: false,
    scripted: [],
    next_check_at: nodata ? null : lastAt + intervalMs,
    alerts,
    last_credit_at: nodata ? null : now,
    down_since: null,
  };
}

function seedState(now: number): DemoState {
  const monitors = SEED.map((seed, index) => seedMonitor(seed, index, now));
  let nextAlertId = 1;
  for (const m of monitors) {
    for (const a of m.alerts) a.id = nextAlertId++;
  }
  // One running maintenance window for the monitor shown in maintenance, ending at 03:00.
  const d = new Date(now);
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 3, 0, 0, 0);
  if (end.getTime() <= now) end.setDate(end.getDate() + 1);
  const ends_at = end.getTime();
  const starts_at = now - 30 * 60_000;
  const window: MaintenanceWindow = {
    id: "w-seed",
    name: "Nightly maintenance",
    monitor_ids: ["img"],
    mode: "once",
    starts_at,
    ends_at,
    weekdays: null,
    local_start: null,
    duration_seconds: null,
    timezone: null,
    current: { starts_at, ends_at },
    created_at: starts_at,
    updated_at: starts_at,
  };
  return {
    v: STATE_VERSION,
    seeded_at: now,
    next_id: 19,
    next_alert_id: nextAlertId,
    monitors,
    windows: [window],
    visibility: "off",
    public_refresh_seconds: 60,
    tour: { step: "1" },
    last_created_id: null,
  };
}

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

function zoneParts(tz: string, t: number): Parts {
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

function zoneOffset(tz: string, t: number): number {
  const p = zoneParts(tz, t);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}

function resolveLocal(tz: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const desired = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set<number>();
  for (const probe of [desired - DAY_MS, desired, desired + DAY_MS]) offsets.add(zoneOffset(tz, probe));
  for (const o of [...offsets]) offsets.add(zoneOffset(tz, desired - o));
  for (const o of [...offsets]) offsets.add(zoneOffset(tz, desired - o));
  const candidates = [...offsets].map((o) => desired - o);
  const matches = candidates.filter((t) => {
    const p = zoneParts(tz, t);
    return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
  });
  if (matches.length) return Math.min(...matches);
  const shifted = candidates.filter((t) => {
    const p = zoneParts(tz, t);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) > desired;
  });
  return Math.min(...(shifted.length ? shifted : candidates));
}

function windowCurrent(w: MaintenanceWindow, now: number): { starts_at: number; ends_at: number } | null {
  if (w.enabled === false) return null;
  if (w.mode === "once") {
    if (w.starts_at !== null && w.ends_at !== null && w.starts_at <= now && now < w.ends_at) {
      if (w._ended_at !== undefined && w._ended_at >= w.starts_at && w._ended_at < w.ends_at) return null;
      return { starts_at: w.starts_at, ends_at: w.ends_at };
    }
    return null;
  }
  if (w.weekdays === null || w.local_start === null || w.duration_seconds === null || w.timezone === null) return null;
  const [hour, minute] = w.local_start.split(":").map(Number);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  const days = new Set(w.weekdays);
  let p: Parts;
  try {
    p = zoneParts(w.timezone, now);
  } catch {
    return null;
  }
  for (let offset = -1; offset <= 1; offset++) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + offset));
    if (!days.has(d.getUTCDay())) continue;
    const start = resolveLocal(w.timezone, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute);
    const end = start + w.duration_seconds * 1000;
    if (start <= now && now < end) {
      if (w._ended_at !== undefined && w._ended_at >= start && w._ended_at < end) return null;
      return { starts_at: start, ends_at: end };
    }
  }
  return null;
}

function activeWindow(monitorId: string, windows: readonly MaintenanceWindow[], now: number): { id: string; name: string; starts_at: number; ends_at: number } | null {
  for (const w of windows) {
    const current = windowCurrent(w, now);
    if (!current) continue;
    if (w.monitor_ids === null || w.monitor_ids.includes(monitorId)) {
      return { id: w.id, name: w.name, ...current };
    }
  }
  return null;
}

function publicWindow(w: MaintenanceWindow, now: number): Complete<ApiMaintenanceWindow> {
  const copy: Complete<ApiMaintenanceWindow> = {
    id: w.id,
    name: w.name,
    monitor_ids: w.monitor_ids,
    mode: w.mode,
    starts_at: w.starts_at,
    ends_at: w.ends_at,
    weekdays: w.weekdays,
    local_start: w.local_start,
    duration_seconds: w.duration_seconds,
    timezone: w.timezone,
    enabled: w.enabled !== false,
    current: windowCurrent(w, now),
    created_at: w.created_at,
    updated_at: w.updated_at,
    copied: false,
    read_only: false,
  };
  return copy;
}

// ------------------------------------------------------------ the store

interface Failure {
  status: number;
  error: string;
  message: string;
}

function apiFailure(status: number, error: string, message: string): Failure {
  return { status, error, message };
}

const TOUR_STEPS: readonly TourStep[] = ["1", "2", "2b", "3", "4", "5", "done"];

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && Math.abs(v) <= MAX_DATE_MS;
}
function isNumOrNull(v: unknown): v is number | null {
  return v === null || isNum(v);
}
function isStr(v: unknown): v is string {
  return typeof v === "string";
}
function isStrOrNull(v: unknown): v is string | null {
  return v === null || isStr(v);
}
function isBool(v: unknown): v is boolean {
  return typeof v === "boolean";
}
function isState(v: unknown): v is ApiState {
  return v === "up" || v === "degraded" || v === "down";
}
function isStateOrNull(v: unknown): v is ApiState | null {
  return v === null || isState(v);
}
const isChannel = (v: unknown): v is NonNullable<ApiMonitor["notify_type"]> =>
  v === "telegram" || usesAddress(v);
/** The channels whose address is `notify_webhook_url`. */
const usesAddress = (v: unknown): boolean => v === "webhook" || v === "discord" || v === "ntfy" || v === "gotify";

function isAlert(v: unknown): v is StoredAlert {
  if (!isObj(v)) return false;
  if (!isNum(v.id) || !isStateOrNull(v.from_state) || !isState(v.to_state) || !isNum(v.created_at)) return false;
  if (v.spell === undefined || v.spell === null) return true;
  return isObj(v.spell) && isNum(v.spell.ms) && Array.isArray(v.spell.states) && v.spell.states.every(isState);
}
function isResult(v: unknown): v is ApiResult {
  return isObj(v) && isNum(v.at) && isState(v.status) && isStr(v.message) && isNumOrNull(v.latency_ms);
}
function isFigure(v: unknown): v is ApiFigure {
  return isObj(v) && isNum(v.up_ms) && isNum(v.degraded_ms) && isNum(v.down_ms);
}
function isSubCheck(v: unknown): v is ApiSubCheck {
  return (
    isObj(v) &&
    isStr(v.name) &&
    isState(v.state) &&
    isStr(v.message) &&
    isNum(v.updated_at) &&
    isNumOrNull(v.ttl_seconds) &&
    isNumOrNull(v.expires_at)
  );
}
function isFailures(v: unknown): v is number {
  return isNum(v) && Number.isInteger(v) && v >= 1 && v <= MAX_FAILURES_FOR_DOWN;
}
function failedInARow(m: StoredMonitor): number {
  let run = 0;
  for (let i = m.results.length - 1; i >= 0 && m.results[i].status === "down"; i--) run++;
  return run;
}
function isStoredMonitor(v: unknown): v is StoredMonitor {
  if (!isObj(v)) return false;
  if (!isStr(v.id) || !isStr(v.name) || v.name.length === 0 || Array.from(v.name).length > 200) return false;
  if (v.type !== "pull" && v.type !== "push") return false;
  if (!isStrOrNull(v.group) || !isStrOrNull(v.url) || !isStr(v.method)) return false;
  if ((v.group !== null && Array.from(v.group).length > 64) || (v.url !== null && v.url.length > 2048)) return false;
  if (!isNumOrNull(v.expected_status) || !isNum(v.timeout_ms) || !isNumOrNull(v.latency_threshold_ms)) return false;
  if (!isBool(v.follow_redirects) || !isBool(v.ignore_tls) || !isStrOrNull(v.keyword) || !isStrOrNull(v.push_token)) return false;
  if (v.keyword !== null && Array.from(v.keyword).length > KEYWORD_MAX_LENGTH) return false;
  if (!(v.notify_type === null || isChannel(v.notify_type))) return false;
  if (!isBool(v.notify_webhook_url_set) || !isBool(v.notify_telegram_bot_token_set)) return false;
  if (!isStrOrNull(v.notify_telegram_chat_id) || !isStrOrNull(v.notify_telegram_thread_id) || !isBool(v.notify_telegram_silent)) return false;
  if (v.remind_hours !== undefined && !isNumOrNull(v.remind_hours)) return false;
  if (!isNum(v.interval_seconds) || !isNum(v.grace_seconds) || !isNum(v.push_limit_per_hour) || !isNum(v.created_at)) return false;
  if (!Array.isArray(v.results) || v.results.length > 60 || !v.results.every(isResult)) return false;
  if (!Array.isArray(v.hours) || v.hours.length !== HOURS_SHOWN || !v.hours.every((h) => h === null || isFigure(h))) return false;
  if (!isNum(v.hours_start)) return false;
  if (!Array.isArray(v.days) || v.days.length !== HISTORY_DAYS || !v.days.every((d) => d === null || isFigure(d))) return false;
  if (!isNum(v.days_start) || !isStateOrNull(v.own_state) || !isStrOrNull(v.own_message) || !isNumOrNull(v.own_at)) return false;
  if (!Array.isArray(v.subchecks) || v.subchecks.length > 20 || !v.subchecks.every(isSubCheck)) return false;
  if (!isStateOrNull(v.state) || v.alert_failure !== null) return false;
  if (!isNum(v.base_ms) || !isBool(v.manual_paused) || !isNumOrNull(v.manual_paused_until)) return false;
  if (!isNumOrNull(v.paused_by_window_until) || !isBool(v.forced_down)) return false;
  if (!Array.isArray(v.scripted) || !v.scripted.every((s) => isObj(s) && isNum(s.at) && isState(s.status))) return false;
  if (!isNumOrNull(v.next_check_at) || !Array.isArray(v.alerts) || v.alerts.length > 20 || !v.alerts.every(isAlert)) return false;
  if (v.failures_for_down !== undefined && !isFailures(v.failures_for_down)) return false;
  if (!isNumOrNull(v.last_credit_at) || !isNumOrNull(v.down_since)) return false;
  return true;
}
function isWindow(v: unknown): v is MaintenanceWindow {
  if (!isObj(v)) return false;
  if (!isStr(v.id) || !isStr(v.name) || v.name.length === 0 || Array.from(v.name).length > 200) return false;
  if (!(v.monitor_ids === null || (Array.isArray(v.monitor_ids) && v.monitor_ids.every(isStr)))) return false;
  if (v.mode !== "once" && v.mode !== "repeating") return false;
  if (!isNumOrNull(v.starts_at) || !isNumOrNull(v.ends_at)) return false;
  if (!(v.weekdays === null || (Array.isArray(v.weekdays) && v.weekdays.every(isNum)))) return false;
  if (!isStrOrNull(v.local_start) || !isNumOrNull(v.duration_seconds) || !isStrOrNull(v.timezone)) return false;
  if (!(v.current === null || (isObj(v.current) && isNum(v.current.starts_at) && isNum(v.current.ends_at)))) return false;
  if (!isNum(v.created_at) || !isNum(v.updated_at)) return false;
  if (v._ended_at !== undefined && !isNum(v._ended_at)) return false;
  if (v.enabled !== undefined && !isBool(v.enabled)) return false;
  return true;
}
function isTour(v: unknown): v is TourState {
  if (!isObj(v) || typeof v.step !== "string" || !TOUR_STEPS.includes(v.step as TourStep)) return false;
  if (v.monitorId !== undefined && !isStr(v.monitorId)) return false;
  if (v.closeSide !== undefined && !isBool(v.closeSide)) return false;
  return true;
}
function isDemoState(v: unknown): v is DemoState {
  if (!isObj(v) || v.v !== STATE_VERSION) return false;
  if (!isNum(v.seeded_at) || !isNum(v.next_id) || !isNum(v.next_alert_id)) return false;
  if (!Array.isArray(v.monitors) || v.monitors.length > MAX_SAVED_MONITORS || !v.monitors.every(isStoredMonitor)) return false;
  if (!Array.isArray(v.windows) || v.windows.length > MAX_SAVED_WINDOWS || !v.windows.every(isWindow)) return false;
  if (v.visibility !== "off" && v.visibility !== "status" && v.visibility !== "details") return false;
  if (!isPublicRefreshSeconds(v.public_refresh_seconds)) return false;
  if (!isTour(v.tour) || !isStrOrNull(v.last_created_id)) return false;
  return true;
}

export interface Standin {
  request(url: string, init: RequestInit): Promise<Response>;
  start(): void;
  stop(): void;
  reset(): void;
  tick(now?: number): void;
  subscribe(listener: () => void): () => void;
  getMonitor(id: string): ApiMonitor | undefined;
  getAlerts(id: string): StoredAlert[];
  getTour(): TourState;
  setTour(tour: TourState): void;
  getLastCreated(): string | null;
  clearLastCreated(): void;
  listMonitors(): ApiMonitor[];
  /** The tour's "Take it down": the next checks fail, about a second apart, as many as the monitor needs. */
  takeDown(id: string): void;
  /** The tour's "Bring it back": the next check passes. */
  bringBack(id: string): void;
}

export function createStandin(options: StandinOptions = {}): Standin {
  const nowFn = options.now ?? (() => Date.now());
  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const listeners = new Set<() => void>();
  let state: DemoState;
  let emitScheduled = false;
  let dirtyAt = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  function load(): DemoState | null {
    if (!storage) return null;
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw || raw.length > MAX_SAVED_CHARS) return null;
      const parsed: unknown = JSON.parse(raw);
      return isDemoState(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function save(): void {
    if (!storage) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage is full or blocked: the demo keeps working in memory.
    }
  }

  function emit(): void {
    if (emitScheduled) return;
    emitScheduled = true;
    setTimeout(() => {
      emitScheduled = false;
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // A broken listener must not stop the others or the page.
        }
      }
    }, 0);
  }

  function json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  }

  function fail(status: number, error: string, message: string): Response {
    return json({ error, message }, status);
  }

  // ---------------------------------------------------------- time and uptime

  function rollDays(m: StoredMonitor, now: number): void {
    const start = dayStart(now) - (HISTORY_DAYS - 1) * DAY_MS;
    if (typeof m.days_start !== "number") m.days_start = start;
    if (start > m.days_start) {
      const shift = Math.round((start - m.days_start) / DAY_MS);
      if (shift >= HISTORY_DAYS) m.days = Array.from({ length: HISTORY_DAYS }, () => null);
      else m.days = [...m.days.slice(shift), ...Array.from({ length: shift }, () => null)];
      m.days_start = start;
    }
  }

  function rollHours(m: StoredMonitor, now: number): void {
    const start = hourStart(now) - (HOURS_SHOWN - 1) * HOUR_MS;
    if (typeof m.hours_start !== "number") m.hours_start = start;
    if (start > m.hours_start) {
      const shift = Math.round((start - m.hours_start) / HOUR_MS);
      if (shift >= HOURS_SHOWN) m.hours = Array.from({ length: HOURS_SHOWN }, () => null);
      else m.hours = [...m.hours.slice(shift), ...Array.from({ length: shift }, () => null)];
      m.hours_start = start;
    }
  }

  function addTime(m: StoredMonitor, from: number, to: number, status: ApiState): void {
    let t = from;
    let guard = 0;
    while (t < to && guard++ < 20_000) {
      const hs = hourStart(t);
      const end = Math.min(to, hs + HOUR_MS);
      const ms = end - t;
      const hIndex = Math.round((hs - m.hours_start) / HOUR_MS);
      if (hIndex >= 0 && hIndex < HOURS_SHOWN) {
        let hour = m.hours[hIndex];
        if (!hour) {
          hour = { up_ms: 0, degraded_ms: 0, down_ms: 0 };
          m.hours[hIndex] = hour;
        }
        addFigure(hour, status, ms);
      }
      const ds = dayStart(t);
      const dIndex = Math.round((ds - m.days_start) / DAY_MS);
      if (dIndex >= 0 && dIndex < HISTORY_DAYS) {
        let day = m.days[dIndex];
        if (!day) {
          day = { up_ms: 0, degraded_ms: 0, down_ms: 0 };
          m.days[dIndex] = day;
        }
        addFigure(day, status, ms);
      }
      t = end;
    }
  }

  function credit(m: StoredMonitor, now: number, active: { starts_at: number } | null): boolean {
    if (m.last_credit_at === null) {
      m.last_credit_at = now;
      return false;
    }
    const from = m.last_credit_at;
    if (now <= from) return false;
    let credited = false;
    if (m.state !== null && !m.manual_paused) {
      let end = now;
      if (active) end = Math.min(now, active.starts_at);
      if (end > from) {
        addTime(m, from, end, m.state);
        credited = true;
      }
    }
    m.last_credit_at = now;
    return credited;
  }

  function applyCheck(m: StoredMonitor, at: number, status: ApiState, active: { starts_at: number } | null): void {
    credit(m, at, active);
    const random = seededRandom(`${m.id}:${at}`);
    const latency = m.type === "pull" ? (status === "up" ? Math.max(8, Math.round(m.base_ms * (0.9 + 0.2 * random()))) : status === "degraded" ? Math.max((m.latency_threshold_ms ?? 800) + 50, 1200) : null) : null;
    const message = status === "down" ? (m.type === "push" ? "No push arrived" : isPortUrl(m.url) ? "connection refused" : "HTTP 503") : m.type === "push" ? "OK" : "";
    m.results.push({ at, status, message, latency_ms: latency });
    if (m.results.length > 60) m.results = m.results.slice(-60);
    m.own_state = status;
    m.own_at = at;
    m.own_message = message;

    let next: ApiState | null;
    if (status === "down") {
      next = m.state === "down" || failedInARow(m) >= (m.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN) ? "down" : m.state;
    } else if (status === "degraded") {
      next = "degraded";
    } else {
      next = "up";
    }

    const old = m.state;
    if (next !== old) {
      if (old === null && next !== null) {
        // The first result: count the time since the monitor was added in its new state.
        m.last_credit_at = m.created_at;
      }
      if (next !== null && (old !== null || next === "down")) {
        const spell = old !== null && next === "up" && old !== "up" ? { ms: Math.max(0, at - (m.down_since ?? at)), states: [old] } : null;
        m.alerts.push({ id: state.next_alert_id++, from_state: old, to_state: next, created_at: at, spell });
        if (m.alerts.length > 20) m.alerts = m.alerts.slice(-20);
      }
      if (next === "down") m.down_since = at;
      if (next === "up") m.down_since = null;
      m.state = next;
    }
  }

  function tick(now = nowFn()): void {
    let changed = false;
    let credited = false;
    for (const m of state.monitors) {
      rollDays(m, now);
      rollHours(m, now);
      const active = activeWindow(m.id, state.windows, now);

      // A running maintenance window: remember its end so the time inside it is not counted.
      if (active) {
        if (m.paused_by_window_until !== active.ends_at) {
          m.paused_by_window_until = active.ends_at;
          changed = true;
        }
      } else if (m.paused_by_window_until !== null) {
        const end = Math.min(now, m.paused_by_window_until);
        if (m.last_credit_at === null || end > m.last_credit_at) m.last_credit_at = end;
        m.paused_by_window_until = null;
        m.next_check_at = now + 800;
        changed = true;
      }

      // A timed pause that has run out.
      if (m.manual_paused && m.manual_paused_until !== null && m.manual_paused_until <= now) {
        const end = Math.min(now, m.manual_paused_until);
        if (m.last_credit_at === null || end > m.last_credit_at) m.last_credit_at = end;
        m.manual_paused = false;
        m.manual_paused_until = null;
        m.next_check_at = now + 800;
        changed = true;
      }

      const paused = m.manual_paused || active !== null;

      // Scripted checks (the tour's "Take it down" and "Bring it back").
      while (m.scripted.length && m.scripted[0].at <= now) {
        const item = m.scripted.shift()!;
        applyCheck(m, item.at, item.status, activeWindow(m.id, state.windows, item.at));
        if (m.scripted.length === 0) m.next_check_at = item.at + m.interval_seconds * 1000;
        changed = true;
      }

      // The next scheduled check or push.
      if (!paused && m.scripted.length === 0 && m.next_check_at !== null && m.next_check_at <= now) {
        const at = now;
        const status: ApiState = m.forced_down ? "down" : "up";
        applyCheck(m, at, status, active);
        m.next_check_at = at + m.interval_seconds * 1000;
        changed = true;
      }

      if (credit(m, now, active)) credited = true;
    }
    if (changed) {
      save();
      dirtyAt = 0;
      emit();
    } else if (credited && now - dirtyAt >= 5000) {
      save();
      dirtyAt = now;
    }
  }

  // ---------------------------------------------------------- API shapes

  function toApi(m: StoredMonitor, now: number): Complete<ApiMonitor> {
    const active = activeWindow(m.id, state.windows, now);
    const paused = m.manual_paused || active !== null;
    const days = m.days.slice(-DAYS_SHOWN).map((d) => (d ? { up_ms: d.up_ms, degraded_ms: d.degraded_ms, down_ms: d.down_ms } : null));
    return {
      id: m.id,
      name: m.name,
      type: m.type,
      interval_seconds: m.interval_seconds,
      grace_seconds: m.grace_seconds,
      url: m.url,
      method: m.method,
      expected_status: m.expected_status,
      timeout_ms: m.timeout_ms,
      latency_threshold_ms: m.latency_threshold_ms,
      follow_redirects: m.follow_redirects,
      ignore_tls: m.ignore_tls,
      keyword: m.keyword,
      keyword_inverted: m.keyword_inverted ?? false,
      json_path: m.json_path ?? null,
      json_value: m.json_value ?? null,
      failures_for_down: m.type === "push" ? null : (m.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN),
      fail_count: failedInARow(m),
      push_token: m.push_token,
      notify_type: m.notify_type,
      notify_webhook_url_set: m.notify_webhook_url_set,
      notify_telegram_bot_token_set: m.notify_telegram_bot_token_set,
      notify_telegram_chat_id: m.notify_telegram_chat_id,
      notify_telegram_thread_id: m.notify_telegram_thread_id,
      notify_telegram_silent: m.notify_telegram_silent,
      remind_hours: m.remind_hours ?? null,
      // The demo keeps no secrets, so no token, login or header is ever saved.
      notify_ntfy_token_set: false,
      // Gotify always needs one, and the form checks it.
      notify_gotify_token_set: m.notify_type === "gotify",
      notify_server_mark: null,
      basic_auth_set: false,
      request_header_names: [],
      paused,
      paused_until: active ? active.ends_at : m.manual_paused ? m.manual_paused_until : null,
      push_limit_per_hour: m.push_limit_per_hour,
      state: m.state,
      own_state: m.own_state,
      own_message: m.own_message,
      own_at: m.own_at,
      subchecks: m.subchecks,
      results: m.results,
      deadline_at: m.type === "push" && m.own_at !== null ? m.own_at + (m.interval_seconds + m.grace_seconds) * 1000 : null,
      created_at: m.created_at,
      alert_failure: m.alert_failure,
      group: m.group,
      days_start: dayStart(now) - (DAYS_SHOWN - 1) * DAY_MS,
      days,
      uptime_30d: sharesOf(m.days.slice(-DAYS_SHOWN)),
      pause_reason: active ? "maintenance" : m.manual_paused ? "manual" : null,
      maintenance: active ? { id: active.id, name: active.name, ends_at: active.ends_at } : null,
      copied: false,
      read_only: false,
    };
  }

  function find(id: string): StoredMonitor | undefined {
    return state.monitors.find((m) => m.id === id);
  }

  function canonicalGroup(name: string | null, excludeId?: string): string | null {
    if (!name) return null;
    const key = name.toLowerCase();
    const existing = state.monitors.find((m) => m.id !== excludeId && m.group !== null && m.group.toLowerCase() === key);
    return existing?.group ?? name;
  }

  function budgetRates(monitors: readonly StoredMonitor[], now: number): { pull: number; total: number; keyword: number } {
    const round6 = (value: number): number => Math.round(value * 1e6) / 1e6;
    let pull = 0;
    let total = 0;
    let keyword = 0;
    for (const m of monitors) {
      const win = activeWindow(m.id, state.windows, now);
      const paused = m.manual_paused || win !== null;
      const pausedUntil = win ? win.ends_at : m.manual_paused ? m.manual_paused_until : null;
      // Open-ended pauses free their place; timed pauses still count.
      if (paused && pausedUntil === null) continue;
      const weight = m.type === "pull" && m.follow_redirects ? 4 : 1;
      const rate = (60 * weight) / m.interval_seconds;
      total += rate;
      if (m.type === "pull") {
        pull += rate;
        if (m.keyword || m.json_path) keyword += 60 / m.interval_seconds;
      }
    }
    return { pull: round6(pull), total: round6(total), keyword: round6(keyword) };
  }

  function budgetProblem(monitors: readonly StoredMonitor[], previous?: readonly StoredMonitor[] | null): Failure | null {
    const now = nowFn();
    const rates = budgetRates(monitors, now);
    const before = previous === undefined || previous === null ? null : budgetRates(previous, now);
    const rateText = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(6))));
    const raises = (used: number, limit: number, was: number | null) => used > limit && (was === null || used > was);
    if (raises(rates.pull, 40, before?.pull ?? null)) {
      return apiFailure(
        400,
        "over_budget",
        `Pull configuration is over the Cloudflare budget: at most 40 pull checks per minute are allowed, but this configuration would run ${rateText(rates.pull)} per minute.`,
      );
    }
    if (raises(rates.total, 50, before?.total ?? null)) {
      return apiFailure(
        400,
        "over_budget",
        `Configuration is over the Cloudflare budget: at most 50 results per minute (pull and push) are allowed, but this configuration would need ${rateText(rates.total)} per minute.`,
      );
    }
    if (raises(rates.keyword, 4, before?.keyword ?? null)) {
      return apiFailure(
        400,
        "over_budget",
        `Keyword checks are over Canary's limit on Cloudflare: at most 4 keyword checks per minute are allowed, but this configuration would run ${rateText(rates.keyword)} per minute.`,
      );
    }
    return null;
  }

  function installation(): Complete<ApiInstallation> {
    const used = budgetRates(state.monitors, nowFn());
    return {
      platform: "cloudflare",
      min_interval_seconds: 60,
      max_timeout_ms: 8000,
      max_push_limit_per_hour: 120,
      web_checks_per_minute: { used: used.pull, allowed: 40 },
      results_per_minute: { used: used.total, allowed: 50 },
      keyword_checks_per_minute: { used: used.keyword, allowed: 4 },
      keyword_body_limit_bytes: 64 * 1024,
      unverified_certificates: false,
      heartbeat_configured: false,
      home_routes: [],
    };
  }

  function uptimeFor(m: StoredMonitor): Complete<ApiUptime> {
    const last24 = sharesOf(m.hours.slice(-24));
    const changes = [...m.alerts]
      .reverse()
      .slice(0, 20)
      .map((a) => ({
        at: a.created_at,
        from: a.from_state,
        to: a.to_state,
        message: null,
        since_change_ms: a.spell ? a.spell.ms : null,
      }));
    return {
      uptime: {
        "24h": last24,
        "7d": sharesOf(m.hours),
        "30d": sharesOf(m.days.slice(-DAYS_SHOWN)),
      },
      changes,
    };
  }

  function copyFigures(figures: readonly (ApiFigure | null)[]): (ApiFigure | null)[] {
    return figures.map((f) => (f ? { up_ms: f.up_ms, degraded_ms: f.degraded_ms, down_ms: f.down_ms } : null));
  }

  function historyFor(m: StoredMonitor): Complete<ApiHistory> {
    return {
      hours_start: m.hours_start,
      hours: copyFigures(m.hours),
      days_start: m.days_start,
      days: copyFigures(m.days),
    };
  }

  // ---------------------------------------------------------- requests

  function parseBody(init: RequestInit): Record<string, unknown> | null {
    if (init.body === undefined || init.body === null) return {};
    try {
      const value = JSON.parse(String(init.body)) as unknown;
      return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  function parseKeyword(value: unknown): { ok: true; value: string | null } | { ok: false; message: string } {
    if (value === null) return { ok: true, value: null };
    if (typeof value !== "string") return { ok: false, message: "keyword must be a string or null" };
    if (!value.isWellFormed()) return { ok: false, message: "keyword must be valid Unicode text" };
    if (/\p{Cc}/u.test(value)) return { ok: false, message: "keyword must not contain control characters" };
    if (value.length === 0) return { ok: true, value: null };
    if (Array.from(value).length > KEYWORD_MAX_LENGTH) return { ok: false, message: `keyword must be at most ${KEYWORD_MAX_LENGTH} characters` };
    return { ok: true, value };
  }

  function createMonitor(body: Record<string, unknown>, now: number): StoredMonitor | Failure {
    const type = body.type === "push" ? "push" : body.type === "pull" ? "pull" : null;
    if (!type) return apiFailure(400, "invalid_request", "type must be pull or push");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return apiFailure(400, "invalid_request", "name must not be empty");
    if (name.length > 200) return apiFailure(400, "invalid_request", "name must be at most 200 characters");
    const interval = typeof body.interval_seconds === "number" ? body.interval_seconds : NaN;
    if (!Number.isFinite(interval) || interval < 60) return apiFailure(400, "invalid_request", "interval_seconds must be at least 60");
    if (interval > 31_536_000) return apiFailure(400, "invalid_request", "interval_seconds must be at most 31536000");
    let url: string | null = null;
    if (type === "pull") {
      if (typeof body.url !== "string" || !/^(https?|tcp):\/\//i.test(body.url)) return apiFailure(400, "invalid_request", "url must start with http://, https:// or tcp://");
      if (body.url.trim().length > 2048) return apiFailure(400, "invalid_request", "url must be at most 2048 characters");
      url = body.url.trim();
    }
    if (type === "push" && typeof body.push_token === "string" && body.push_token !== "" && state.monitors.some((m) => m.push_token === body.push_token)) {
      return apiFailure(409, "push_token_in_use", "Another monitor already uses this push token. Type a different one, or leave it empty.");
    }
    const method = typeof body.method === "string" ? body.method : "GET";
    const parsedKeyword = "keyword" in body ? parseKeyword(body.keyword) : { ok: true as const, value: null };
    if (!parsedKeyword.ok) return apiFailure(400, "invalid_request", parsedKeyword.message);
    const keyword = parsedKeyword.value;
    if (type === "push" && keyword !== null) return apiFailure(400, "invalid_request", "keyword is only allowed for pull monitors");
    if (keyword !== null && method === "HEAD") return apiFailure(400, "invalid_request", "keyword cannot be checked with method HEAD; use GET or clear the keyword");
    const jsonPath = typeof body.json_path === "string" && body.json_path ? body.json_path : null;
    const jsonValue = typeof body.json_value === "string" && body.json_value ? body.json_value : null;
    const failures = body.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN;
    if (!isFailures(failures)) return apiFailure(400, "invalid_request", FAILURES_REFUSED);
    const id = `m${state.next_id++}`;
    const rawGroup = typeof body.group === "string" && body.group.trim() ? body.group.trim().slice(0, 64) : null;
    const group = canonicalGroup(rawGroup);
    const notify = isChannel(body.notify_type) ? body.notify_type : null;
    const monitor: StoredMonitor = {
      id,
      name,
      type,
      group,
      url,
      method,
      expected_status: typeof body.expected_status === "number" ? body.expected_status : null,
      timeout_ms: typeof body.timeout_ms === "number" ? body.timeout_ms : 8000,
      latency_threshold_ms: typeof body.latency_threshold_ms === "number" ? body.latency_threshold_ms : null,
      follow_redirects: body.follow_redirects === true,
      ignore_tls: false,
      keyword,
      keyword_inverted: keyword !== null && body.keyword_inverted === true,
      json_path: jsonPath,
      json_value: jsonValue,
      failures_for_down: failures,
      push_token: type === "push" ? (typeof body.push_token === "string" && body.push_token ? body.push_token : `demo-new-${id}-token`) : null,
      notify_type: notify,
      notify_webhook_url_set: usesAddress(notify) && typeof body.notify_webhook_url === "string" && body.notify_webhook_url !== "",
      notify_telegram_bot_token_set: notify === "telegram" && typeof body.notify_telegram_bot_token === "string" && body.notify_telegram_bot_token !== "",
      notify_telegram_chat_id: notify === "telegram" && typeof body.notify_telegram_chat_id === "string" ? body.notify_telegram_chat_id : null,
      notify_telegram_thread_id: notify === "telegram" && typeof body.notify_telegram_thread_id === "string" ? body.notify_telegram_thread_id : null,
      notify_telegram_silent: body.notify_telegram_silent === true,
      remind_hours: notify !== null && typeof body.remind_hours === "number" ? body.remind_hours : null,
      interval_seconds: interval,
      grace_seconds: typeof body.grace_seconds === "number" ? body.grace_seconds : type === "push" ? 60 : 0,
      push_limit_per_hour: 120,
      created_at: now,
      results: [],
      hours: Array.from({ length: HOURS_SHOWN }, () => null),
      hours_start: hourStart(now) - (HOURS_SHOWN - 1) * HOUR_MS,
      days: Array.from({ length: HISTORY_DAYS }, () => null),
      days_start: dayStart(now) - (HISTORY_DAYS - 1) * DAY_MS,
      own_state: null,
      own_message: null,
      own_at: null,
      subchecks: [],
      state: null,
      alert_failure: null,
      base_ms: type === "pull" ? 160 : 0,
      manual_paused: false,
      manual_paused_until: null,
      paused_by_window_until: null,
      forced_down: false,
      scripted: [],
      // The stand-in's first check (or first push) arrives a moment after saving.
      next_check_at: now + 1200,
      alerts: [],
      last_credit_at: null,
      down_since: null,
    };
    const over = budgetProblem([...state.monitors, monitor], null);
    if (over) return over;
    state.monitors.push(monitor);
    state.last_created_id = id;
    return monitor;
  }

  function updateMonitor(m: StoredMonitor, body: Record<string, unknown>, now: number, previous: readonly StoredMonitor[]): Failure | null {
    const text = (key: string, max: number): string | null | undefined => {
      if (!(key in body)) return undefined;
      const value = body[key];
      if (value === null) return null;
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      if (!trimmed) return null;
      return trimmed.slice(0, max);
    };
    const name = text("name", 200);
    if (name === null) return apiFailure(400, "invalid_request", "name must not be empty");
    if (name !== undefined) m.name = name;
    const group = text("group", 64);
    if (group !== undefined) m.group = canonicalGroup(group, m.id);
    if (typeof body.url === "string" && m.type === "pull") {
      if (body.url.trim().length > 2048) return apiFailure(400, "invalid_request", "url must be at most 2048 characters");
      m.url = body.url.trim();
    }
    if (typeof body.interval_seconds === "number" && Number.isFinite(body.interval_seconds)) m.interval_seconds = body.interval_seconds;
    if (typeof body.grace_seconds === "number" && Number.isFinite(body.grace_seconds)) m.grace_seconds = body.grace_seconds;
    if ("latency_threshold_ms" in body) m.latency_threshold_ms = typeof body.latency_threshold_ms === "number" ? body.latency_threshold_ms : null;
    if ("expected_status" in body) m.expected_status = typeof body.expected_status === "number" ? body.expected_status : null;
    const touchesKeyword = "keyword" in body;
    const touchesMethod = typeof body.method === "string";
    if (touchesKeyword) {
      const parsedKeyword = parseKeyword(body.keyword);
      if (!parsedKeyword.ok) return apiFailure(400, "invalid_request", parsedKeyword.message);
      m.keyword = parsedKeyword.value;
    }
    if (touchesMethod) m.method = body.method as string;
    if (typeof body.keyword_inverted === "boolean") m.keyword_inverted = body.keyword_inverted;
    if (m.keyword === null) m.keyword_inverted = false;
    if ("json_path" in body) m.json_path = typeof body.json_path === "string" && body.json_path ? body.json_path : null;
    if ("json_value" in body) m.json_value = typeof body.json_value === "string" && body.json_value ? body.json_value : null;
    if (m.type === "push" && m.keyword !== null) return apiFailure(400, "invalid_request", "keyword is only allowed for pull monitors");
    if (m.keyword !== null && m.method === "HEAD" && (touchesKeyword || touchesMethod)) {
      return apiFailure(400, "invalid_request", "keyword cannot be checked with method HEAD; use GET or clear the keyword");
    }
    if (typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms)) m.timeout_ms = body.timeout_ms;
    if (typeof body.follow_redirects === "boolean") m.follow_redirects = body.follow_redirects;
    if (typeof body.ignore_tls === "boolean") m.ignore_tls = body.ignore_tls;
    if ("notify_type" in body) {
      const next = isChannel(body.notify_type) ? body.notify_type : null;
      if (next !== m.notify_type) {
        m.notify_telegram_bot_token_set = false;
        m.notify_telegram_chat_id = null;
        m.notify_telegram_thread_id = null;
        m.notify_webhook_url_set = false;
      }
      m.notify_type = next;
    }
    if ("remind_hours" in body) m.remind_hours = typeof body.remind_hours === "number" ? body.remind_hours : null;
    if (m.notify_type === null) m.remind_hours = null;
    if (m.notify_type === "telegram") {
      if (typeof body.notify_telegram_bot_token === "string" && body.notify_telegram_bot_token) m.notify_telegram_bot_token_set = true;
      if (typeof body.notify_telegram_chat_id === "string") m.notify_telegram_chat_id = body.notify_telegram_chat_id;
      if ("notify_telegram_thread_id" in body) m.notify_telegram_thread_id = typeof body.notify_telegram_thread_id === "string" ? body.notify_telegram_thread_id : null;
      if (typeof body.notify_telegram_silent === "boolean") m.notify_telegram_silent = body.notify_telegram_silent;
    }
    if (usesAddress(m.notify_type) && typeof body.notify_webhook_url === "string" && body.notify_webhook_url) {
      m.notify_webhook_url_set = true;
    }
    if ("failures_for_down" in body) {
      if (!isFailures(body.failures_for_down)) return apiFailure(400, "invalid_request", FAILURES_REFUSED);
      m.failures_for_down = body.failures_for_down;
    }
    void now;
    const over = budgetProblem(state.monitors, previous);
    if (over) return over;
    return null;
  }

  function createWindow(body: Record<string, unknown>, now: number): MaintenanceWindow | string {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return "name must not be empty";
    const mode = body.mode === "repeating" ? "repeating" : "once";
    const w: MaintenanceWindow = {
      id: `w${state.next_id++}`,
      name: name.slice(0, 200),
      monitor_ids: Array.isArray(body.monitor_ids) ? body.monitor_ids.filter((x): x is string => typeof x === "string") : null,
      mode,
      starts_at: mode === "once" && typeof body.starts_at === "number" ? body.starts_at : null,
      ends_at: mode === "once" && typeof body.ends_at === "number" ? body.ends_at : null,
      weekdays: mode === "repeating" && Array.isArray(body.weekdays) ? body.weekdays.filter((x): x is number => typeof x === "number") : null,
      local_start: mode === "repeating" && typeof body.local_start === "string" ? body.local_start : null,
      duration_seconds: mode === "repeating" && typeof body.duration_seconds === "number" ? body.duration_seconds : null,
      timezone: mode === "repeating" && typeof body.timezone === "string" ? body.timezone : null,
      enabled: body.enabled !== false,
      current: null,
      created_at: now,
      updated_at: now,
    };
    state.windows.push(w);
    return w;
  }

  function updateWindow(w: MaintenanceWindow, body: Record<string, unknown>, now: number): string | null {
    if (typeof body.name === "string") {
      const name = body.name.trim();
      if (!name) return "name must not be empty";
      w.name = name.slice(0, 200);
    }
    if ("monitor_ids" in body) w.monitor_ids = Array.isArray(body.monitor_ids) ? body.monitor_ids.filter((x): x is string => typeof x === "string") : null;
    if (body.mode === "once" || body.mode === "repeating") {
      if (body.mode !== w.mode) {
        if (body.mode === "once") {
          w.weekdays = null;
          w.local_start = null;
          w.duration_seconds = null;
          w.timezone = null;
        } else {
          w.starts_at = null;
          w.ends_at = null;
        }
        w.mode = body.mode;
      }
    }
    if (w.mode === "once") {
      if (typeof body.starts_at === "number") w.starts_at = body.starts_at;
      if (typeof body.ends_at === "number") w.ends_at = body.ends_at;
    } else {
      if (Array.isArray(body.weekdays)) w.weekdays = body.weekdays.filter((x): x is number => typeof x === "number");
      if (typeof body.local_start === "string") w.local_start = body.local_start;
      if (typeof body.duration_seconds === "number") w.duration_seconds = body.duration_seconds;
      if (typeof body.timezone === "string") w.timezone = body.timezone;
    }
    if (typeof body.enabled === "boolean") w.enabled = body.enabled;
    else delete w._ended_at;
    w.updated_at = now;
    return null;
  }

  /** Several monitors: the stand-in runs its own single-monitor route for each. */
  async function bulk(body: Record<string, unknown>): Promise<Response> {
    const refused: { id: string; name: string | null; message: string }[] = [];
    for (const id of body.ids as string[]) {
      const m = find(id);
      const now = nowFn();
      const api = m ? toApi(m, now) : null;
      if (api && body.action === "pause" && body.duration_seconds !== undefined && api.paused && api.paused_until === null && api.pause_reason !== "maintenance") {
        refused.push({ id, name: api.name, message: "Already paused until resumed, and left that way." });
        continue;
      }
      if (api && body.action === "resume" && !api.paused) continue;
      const path = `/api/v1/monitors/${encodeURIComponent(id)}`;
      const post = (suffix: string, sent?: unknown) => request(path + suffix, { method: "POST", body: sent === undefined ? undefined : JSON.stringify(sent) });
      const answer = await (body.action === "delete"
        ? request(path, { method: "DELETE" })
        : body.action === "pause"
          ? post("/pause", { duration_seconds: body.duration_seconds })
          : body.action === "resume"
            ? post("/resume")
            : request(path, { method: "PATCH", body: JSON.stringify(body.action === "group" ? { group: body.group } : body.alerts) }));
      if (!answer.ok) refused.push({ id, name: api?.name ?? null, message: ((await answer.json()) as { message: string }).message });
    }
    const list = await request("/api/v1/monitors", { method: "GET" });
    return json({ ...((await list.json()) as object), refused });
  }

  async function request(url: string, init: RequestInit): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    const path = url.replace(/^\/api\/v1/, "").split("?")[0] || "/";
    options.onRequest?.(method, path);
    const now = nowFn();
    tick(now);

    if (path === "/session") {
      if (method === "POST") return json({ expires_at: now + 7 * DAY_MS });
      if (method === "DELETE") return new Response(null, { status: 204 });
    }
    if (path === "/monitors" && method === "GET") {
      return json({ monitors: state.monitors.map((m) => toApi(m, now)) });
    }
    if (path === "/monitors" && method === "POST") {
      const body = parseBody(init);
      if (!body) return fail(400, "invalid_request", "The request body is not valid JSON.");
      const created = createMonitor(body, now);
      if ("status" in created) return fail(created.status, created.error, created.message);
      save();
      emit();
      return json(toApi(created, now), 201);
    }
    if (path === "/settings") {
      if (method === "GET") {
        return json({ visibility: state.visibility, public_refresh_seconds: state.public_refresh_seconds, public_history_days: state.public_history_days ?? null });
      }
      if (method === "PATCH") {
        const body = parseBody(init);
        const hasVisibility = body !== null && "visibility" in body;
        const hasRefresh = body !== null && "public_refresh_seconds" in body;
        const hasHistory = body !== null && "public_history_days" in body;
        if (!hasVisibility && !hasRefresh && !hasHistory) {
          return fail(400, "invalid_request", "give visibility, public_refresh_seconds or public_history_days");
        }
        const v = body?.visibility;
        if (hasVisibility && v !== "off" && v !== "status" && v !== "details") {
          return fail(400, "invalid_request", "visibility must be 'off', 'status' or 'details'");
        }
        const r = body?.public_refresh_seconds;
        if (hasRefresh && !isPublicRefreshSeconds(r)) {
          return fail(400, "invalid_request", "public_refresh_seconds must be 60, 300 or 900");
        }
        const h = body?.public_history_days;
        if (hasHistory && h !== null && !isPublicHistoryDays(h)) {
          return fail(400, "invalid_request", "public_history_days must be 7, 30, 90 or null");
        }
        if (hasHistory) state.public_history_days = historyDaysOf(h);
        if (hasVisibility) state.visibility = v as Visibility;
        if (hasRefresh) state.public_refresh_seconds = r as PublicRefreshSeconds;
        save();
        emit();
        return json({ visibility: state.visibility, public_refresh_seconds: state.public_refresh_seconds, public_history_days: state.public_history_days ?? null });
      }
    }
    if (path === "/installation" && method === "GET") return json(installation());
    if (path === "/sync" && method === "GET") {
      // The demo has no settings copy, so Settings shows nothing about it.
      return json({
        configured: false,
        token_problem: null,
        url_problem: null,
        show: false,
        has_settings: false,
        role: "backup",
        last_copy_at: null,
        last_attempt_at: null,
        error: null,
        pending_confirm: null,
        skipped: [],
        keep: [],
        unheard_push: [],
        monitors: null,
        windows: null,
        stale: false,
        channel_problem: null,
      });
    }
    if (path === "/maintenance-windows" || path.startsWith("/maintenance-windows/")) {
      const rest = path.slice("/maintenance-windows".length);
      if (rest === "" && method === "GET") return json({ windows: state.windows.map((w) => publicWindow(w, now)) });
      if (rest === "" && method === "POST") {
        const body = parseBody(init);
        if (!body) return fail(400, "invalid_request", "The request body is not valid JSON.");
        const created = createWindow(body, now);
        if (typeof created === "string") return fail(400, "invalid_request", created);
        save();
        emit();
        return json(publicWindow(created, now), 201);
      }
      const parts = rest.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
      const w = state.windows.find((x) => x.id === parts[0]);
      if (!w) return fail(404, "not_found", "This window no longer exists.");
      if (parts.length === 1 && method === "PATCH") {
        const body = parseBody(init);
        if (!body) return fail(400, "invalid_request", "The request body is not valid JSON.");
        const problem = updateWindow(w, body, now);
        if (problem) return fail(400, "invalid_request", problem);
        save();
        emit();
        return json(publicWindow(w, now));
      }
      if (parts.length === 1 && method === "DELETE") {
        state.windows = state.windows.filter((x) => x.id !== w.id);
        save();
        emit();
        return new Response(null, { status: 204 });
      }
      if (parts.length === 2 && parts[1] === "end" && method === "POST") {
        const current = windowCurrent(w, now);
        if (!current) return fail(400, "not_active", "This window is not running now.");
        if (w.mode === "once") {
          w.ends_at = now;
        } else {
          w._ended_at = now;
        }
        w.updated_at = now;
        save();
        emit();
        return json(publicWindow(w, now));
      }
    }
    if (path === "/monitors/bulk" && method === "POST") return bulk(parseBody(init) ?? {});
    if (path.startsWith("/monitors/")) {
      const parts = path.slice("/monitors/".length).split("/").filter(Boolean).map((p) => decodeURIComponent(p));
      const m = find(parts[0]);
      if (!m) return fail(404, "not_found", "This monitor does not exist, or it was deleted.");
      if (parts.length === 1 && method === "GET") return json(toApi(m, now));
      if (parts.length === 1 && method === "PATCH") {
        const body = parseBody(init);
        if (!body) return fail(400, "invalid_request", "The request body is not valid JSON.");
        const snapshot = JSON.parse(JSON.stringify(m)) as StoredMonitor;
        const previous = state.monitors.map((x) => (x.id === m.id ? snapshot : x));
        if (typeof body.paused === "boolean") {
          credit(m, now, activeWindow(m.id, state.windows, now));
          m.manual_paused = body.paused;
          m.manual_paused_until = null;
          if (!body.paused) m.next_check_at = now + 800;
        }
        const problem = updateMonitor(m, body, now, previous);
        if (problem) {
          Object.assign(m, snapshot);
          return fail(problem.status, problem.error, problem.message);
        }
        save();
        emit();
        return json(toApi(m, now));
      }
      if (parts.length === 1 && method === "DELETE") {
        state.monitors = state.monitors.filter((x) => x.id !== m.id);
        for (const w of state.windows) {
          if (w.monitor_ids) w.monitor_ids = w.monitor_ids.filter((id) => id !== m.id);
        }
        save();
        emit();
        return new Response(null, { status: 204 });
      }
      if (parts.length === 2 && parts[1] === "pause" && method === "POST") {
        const body = parseBody(init) ?? {};
        const seconds = typeof body.duration_seconds === "number" && Number.isFinite(body.duration_seconds) && body.duration_seconds > 0 ? body.duration_seconds : null;
        credit(m, now, activeWindow(m.id, state.windows, now));
        m.manual_paused = true;
        m.manual_paused_until = seconds === null ? null : now + seconds * 1000;
        save();
        emit();
        return json(toApi(m, now));
      }
      if (parts.length === 2 && parts[1] === "resume" && method === "POST") {
        const resumed = state.monitors.map((x) => (x.id === m.id ? { ...x, manual_paused: false, manual_paused_until: null } : x));
        const over = budgetProblem(resumed, state.monitors);
        if (over) return fail(over.status, over.error, over.message);
        credit(m, now, activeWindow(m.id, state.windows, now));
        m.manual_paused = false;
        m.manual_paused_until = null;
        m.next_check_at = now + 800;
        save();
        emit();
        return json(toApi(m, now));
      }
      if (parts.length === 2 && parts[1] === "test-alert" && method === "POST") {
        if (m.notify_type === null) return fail(400, "not_configured", "This monitor has no channel. Add one on its edit page.");
        return json({ ok: true });
      }
      if (parts.length === 2 && parts[1] === "uptime" && method === "GET") {
        return json(uptimeFor(m));
      }
      if (parts.length === 2 && parts[1] === "history" && method === "GET") {
        return json(historyFor(m));
      }
    }
    return fail(404, "not_found", `No stand-in route for ${method} ${path}.`);
  }

  function boot(): void {
    const now = nowFn();
    try {
      const loaded = load();
      if (loaded) {
        state = loaded;
        tick(now);
        return;
      }
    } catch {
      // Broken or unexpected saved state: start fresh below.
    }
    state = seedState(now);
    try {
      tick(now);
    } catch {
      state = seedState(now);
    }
    save();
  }
  boot();

  return {
    request,
    start() {
      if (timer || options.autoTick === false) return;
      timer = setInterval(() => tick(), 1000);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    reset() {
      if (storage) {
        try {
          storage.removeItem(STORAGE_KEY);
        } catch {
          // Storage is blocked; the fresh state below is still used.
        }
      }
      state = seedState(nowFn());
      save();
      emit();
    },
    tick,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getMonitor(id) {
      const m = find(id);
      return m ? toApi(m, nowFn()) : undefined;
    },
    getAlerts(id) {
      return find(id)?.alerts ?? [];
    },
    getTour() {
      return state.tour;
    },
    setTour(tour) {
      state.tour = { ...tour };
      save();
    },
    getLastCreated() {
      return state.last_created_id;
    },
    clearLastCreated() {
      state.last_created_id = null;
      save();
    },
    listMonitors() {
      return state.monitors.map((m) => toApi(m, nowFn()));
    },
    takeDown(id) {
      const m = find(id);
      if (!m) return;
      const now = nowFn();
      tick(now);
      if (m.manual_paused) {
        credit(m, now, activeWindow(m.id, state.windows, now));
        m.manual_paused = false;
        m.manual_paused_until = null;
      }
      m.forced_down = true;
      const failures = m.type === "push" ? DEFAULT_FAILURES_FOR_DOWN : (m.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN);
      m.scripted = Array.from({ length: failures }, (_, i) => ({ at: now + 800 + i * 1000, status: "down" as const }));
      m.next_check_at = null;
      save();
      emit();
    },
    bringBack(id) {
      const m = find(id);
      if (!m) return;
      const now = nowFn();
      tick(now);
      if (m.manual_paused) {
        credit(m, now, activeWindow(m.id, state.windows, now));
        m.manual_paused = false;
        m.manual_paused_until = null;
      }
      m.forced_down = false;
      m.scripted = [{ at: now + 800, status: "up" }];
      m.next_check_at = null;
      save();
      emit();
    },
  };
}

function browserStorage(): StorageLike | null {
  try {
    const store = (globalThis as { localStorage?: StorageLike }).localStorage;
    return store ?? null;
  } catch {
    return null;
  }
}
