// The settings snapshot the main Canary sends to its backup: every monitor it
// can be watched by the backup, and every maintenance window. The Telegram
// bot token and webhook address are never part of it: `alerts` only says
// whether the main monitor has a channel. Nor are the login and headers of a
// web check: without them it would fail on the backup, so it is left out. Push tokens must match on both
// sides, so they travel in the HTTPS body and are never logged or returned.

import type { DbAdapter } from "../db/types.ts";
import { requestSecrets } from "../scheduler/request-headers.ts";
import { checkPortTarget, checkTarget, isCloudflareAddress, isPortUrl, isPrivateHostname, isRefusedAddress } from "../scheduler/target.ts";
import { parseAddress } from "../access/ip.ts";
import { isValidPushToken } from "../push-token.ts";
import { MAX_GRACE_SECONDS, MAX_INTERVAL_SECONDS, type TargetLimits } from "../api/limits.ts";
import { KEYWORD_MAX_LENGTH, jsonPathProblem } from "../scheduler/keyword.ts";
import { DEFAULT_FAILURES_FOR_DOWN, MAX_FAILURES_FOR_DOWN } from "../scheduler/limits.ts";
import { readMaintenanceWindows, type MaintenanceWindow } from "../state/maintenance.ts";
import { REMIND_HOURS, listMonitorRows, webOnlyField } from "../api/monitors.ts";
import type { MonitorRecord } from "../state/engine.ts";
import type { SkippedMonitor } from "./state.ts";

export const SYNC_PROTOCOL_VERSION = 1;
/** Values the backup's Cloudflare target allows; a copy is adjusted to these. */
export const BACKUP_MIN_INTERVAL_SECONDS = 60;
export const BACKUP_MAX_TIMEOUT_MS = 8000;
export const BACKUP_MAX_PUSH_LIMIT_PER_HOUR = 120;
const NAME_MAX = 200;
const GROUP_MAX = 64;

export interface SyncMonitorPayload {
  id: string;
  name: string;
  type: "push" | "pull";
  interval_seconds: number;
  grace_seconds: number;
  url: string | null;
  method: string;
  expected_status: number | null;
  timeout_ms: number;
  latency_threshold_ms: number | null;
  follow_redirects: boolean;
  keyword: string | null;
  /** The three body-check fields are sent only when set, so an older backup still takes the rest. */
  keyword_inverted?: true;
  json_path?: string;
  json_value?: string;
  /** Sent only when it is not the default, for the same reason. */
  failures_for_down?: number;
  /**
   * Whether the public page shows it. Sent for every monitor to a backup that
   * said it knows the field, and before that only for a hidden one. Absent
   * means "not told": the backup keeps what its copy has.
   */
  on_public_page?: boolean;
  group: string | null;
  push_token: string | null;
  push_limit_per_hour: number;
  paused: boolean;
  paused_until: number | null;
  pause_reason: "manual" | "maintenance" | null;
  alerts: boolean;
  /** Sent only when set, and only to a backup that said it knows the field. */
  remind_hours?: number;
}

export interface SyncWindowPayload {
  id: string;
  name: string;
  monitor_ids: string[] | null;
  mode: "once" | "repeating";
  starts_at: number | null;
  ends_at: number | null;
  weekdays: number[] | null;
  local_start: string | null;
  duration_seconds: number | null;
  timezone: string | null;
  early_end_at: number | null;
  /** Sent only for a window that is switched off, so an older backup still takes a copy without one. */
  enabled?: false;
}

export interface SkippedPayload {
  name: string;
  reason: "home" | "self-signed" | "backup" | "unknown";
}

export interface KeepPayload {
  id: string;
  name: string;
  /** When this monitor's address first could not be looked up (epoch ms). */
  since: number;
  /** As on a copied monitor: hiding also reaches a copy that is otherwise kept as it is. */
  on_public_page?: boolean;
}

export interface SyncPayload {
  version: typeof SYNC_PROTOCOL_VERSION;
  main_id: string;
  fingerprint: string;
  monitors: SyncMonitorPayload[];
  windows: SyncWindowPayload[];
  keep: KeepPayload[];
  skipped: SkippedPayload[];
  /**
   * Origins of monitors sent because the backup said it has home routes for
   * them. A backup that lost one refuses the copy. Absent when there are none,
   * so a backup that does not know the field never gets it.
   */
  home_routes?: string[];
}

export type ResolveHost = (hostname: string) => Promise<readonly string[]>;

const MONITOR_FIELDS = new Set([
  "id", "name", "type", "interval_seconds", "grace_seconds", "url", "method", "expected_status",
  "timeout_ms", "latency_threshold_ms", "follow_redirects", "keyword", "keyword_inverted", "json_path", "json_value", "failures_for_down", "on_public_page", "group", "push_token",
  "push_limit_per_hour", "paused", "paused_until", "pause_reason", "alerts", "remind_hours",
]);
const WINDOW_FIELDS = new Set([
  "id", "name", "monitor_ids", "mode", "starts_at", "ends_at", "weekdays", "local_start",
  "duration_seconds", "timezone", "early_end_at", "enabled",
]);
const TOP_FIELDS = new Set(["version", "main_id", "fingerprint", "monitors", "windows", "keep", "skipped", "home_routes"]);
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const LOCAL_START = /^([01]\d|2[0-3]):([0-5]\d)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** How one pull check is classified for the copy. */
export type PullClass = "copy" | "backup" | "home" | "self-signed" | "keep" | "port";

/**
 * Whether a pull check points at the backup's own address (the SYNC_URL
 * origin or the HEARTBEAT_URL origin).
 */
function isBackupSelf(url: string | null, backupOrigins: readonly (string | null | undefined)[]): boolean {
  if (url === null) return false;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return false;
  }
  return backupOrigins.some((candidate) => candidate !== null && candidate !== undefined && origin === candidate);
}

/** Classify a pull check: copied, skipped for a reason, or kept because its name cannot be looked up. */
export async function classifyPull(
  row: Pick<MonitorRecord, "url" | "ignore_tls">,
  resolveHost?: ResolveHost,
  backupOrigins: readonly (string | null | undefined)[] = [],
  homeRoutes: readonly string[] = [],
): Promise<PullClass> {
  if (row.url === null) return "copy";
  if (isPortUrl(row.url)) {
    const port = checkPortTarget(row.url, true);
    if (!port.ok) return "port";
    if (backupOrigins.some((origin) => origin && new URL(origin).hostname === port.hostname)) return "backup";
    if (isPrivateHostname(port.hostname)) return "home";
    if (!checkPortTarget(row.url, false).ok) return "port";
    return classifyHost(port.hostname, resolveHost, true);
  }
  if (isBackupSelf(row.url, backupOrigins)) return "backup";
  // The backup reaches this origin through its own route, where the VPC
  // service decides about certificates: `ignore_tls` does not matter there.
  const any = checkTarget(row.url, true);
  if (any.ok && homeRoutes.includes(any.url.origin)) return "copy";
  const target = checkTarget(row.url, false);
  if (!target.ok) return "home";
  if (row.ignore_tls !== 0) return "self-signed";
  return classifyHost(target.url.hostname, resolveHost, false);
}

/** Where a public-looking host leads: a private address is at home, and a port on Cloudflare's own is out of a Worker's reach. */
async function classifyHost(hostname: string, resolveHost: ResolveHost | undefined, port: boolean): Promise<PullClass> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (parseAddress(host) !== null) return "copy";
  if (resolveHost === undefined) return "copy";
  try {
    const addresses = (await resolveHost(host)).map(parseAddress);
    if (addresses.length === 0) return "keep";
    if (addresses.some((address) => address !== null && isRefusedAddress(address))) return "home";
    return port && addresses.some((address) => address !== null && isCloudflareAddress(address)) ? "port" : "copy";
  } catch {
    return "keep";
  }
}

export interface BuiltSnapshot {
  mainId: string;
  monitors: SyncMonitorPayload[];
  windows: SyncWindowPayload[];
  keep: KeepPayload[];
  skipped: SkippedPayload[];
  home_routes?: string[];
  /**
   * Monitors left out that the backup is not told about, because an older
   * version refuses a reason it does not know. Only this Canary lists them.
   */
  unsent: SkippedMonitor[];
  fingerprint: string;
}

/** Build the copy payload from the main Canary's rows, adjusted to the backup's limits. */
export async function buildSnapshot(
  adapter: DbAdapter,
  mainId: string,
  options: {
    resolveHost?: ResolveHost;
    backupOrigins?: readonly (string | null | undefined)[];
    /** Origins the backup said it has home routes for. */
    homeRoutes?: readonly string[];
    /** Whether the backup said it knows port checks. */
    portChecks?: boolean;
    /** The backup said it understands `remind_hours`. */
    reminders?: boolean;
    /** The backup said it understands `on_public_page` (true), or refused it (false). */
    publicChoice?: boolean;
    unknownSince?: ReadonlyMap<string, number>;
    now?: number;
  } = {},
): Promise<BuiltSnapshot> {
  const rows = await listMonitorRows(adapter);
  const windows = await readMaintenanceWindows(adapter);
  const monitors: SyncMonitorPayload[] = [];
  const keep: KeepPayload[] = [];
  const skipped: SkippedPayload[] = [];
  const unsent: SkippedMonitor[] = [];
  const routed = new Set<string>();
  const origins = options.backupOrigins ?? [];
  // Resolve hostnames together, so a slow DNS answer does not add up per monitor.
  const checks = await Promise.all(
    rows.map(async (row): Promise<PullClass> =>
      row.type === "pull" ? classifyPull(row, options.resolveHost, origins, options.homeRoutes) : "copy",
    ),
  );
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const check = checks[index];
    if (check === "port") {
      unsent.push({ name: row.name, reason: "port" });
      continue;
    }
    if (isPortUrl(row.url) && options.portChecks !== true && (check === "copy" || check === "keep")) {
      unsent.push({ name: row.name, reason: "old-backup" });
      continue;
    }
    if (row.type === "pull" && (check === "copy" || check === "keep") && requestSecrets(row).length > 0) {
      unsent.push({ name: row.name, reason: "login" });
      continue;
    }
    const hidden = row.on_public_page === 0;
    // A backup that refused the field would show the monitor, so it does not get it, and deletes a copy it has.
    if (hidden && options.publicChoice === false && (check === "copy" || check === "keep")) {
      unsent.push({ name: row.name, reason: "hidden" });
      continue;
    }
    const choice = hidden || options.publicChoice === true ? { on_public_page: !hidden } : {};
    if (check === "keep") {
      keep.push({
        id: row.id,
        name: row.name,
        since: options.unknownSince?.get(row.id) ?? options.now ?? Date.now(),
        ...choice,
      });
      continue;
    }
    if (check !== "copy") {
      skipped.push({ name: row.name, reason: check });
      continue;
    }
    const origin = row.type === "pull" && row.url !== null && URL.canParse(row.url) ? new URL(row.url).origin : null;
    if (origin !== null && options.homeRoutes?.includes(origin)) routed.add(origin);
    monitors.push({
      id: row.id,
      name: row.name,
      type: row.type,
      interval_seconds: Math.max(BACKUP_MIN_INTERVAL_SECONDS, row.interval_seconds),
      grace_seconds: row.grace_seconds,
      url: row.type === "pull" ? row.url : null,
      method: row.method,
      expected_status: row.type === "pull" ? row.expected_status : null,
      timeout_ms: Math.min(BACKUP_MAX_TIMEOUT_MS, row.timeout_ms),
      latency_threshold_ms: row.type === "pull" ? row.latency_threshold_ms : null,
      follow_redirects: row.type === "pull" && row.follow_redirects !== 0,
      keyword: row.type === "pull" ? (row.keyword ?? null) : null,
      ...(row.type === "pull" && row.keyword_inverted ? { keyword_inverted: true as const } : {}),
      ...(row.type === "pull" && row.json_path ? { json_path: row.json_path, json_value: row.json_value ?? "" } : {}),
      ...(row.type === "pull" && row.failures_for_down !== DEFAULT_FAILURES_FOR_DOWN ? { failures_for_down: row.failures_for_down } : {}),
      ...choice,
      group: row.group_name ?? null,
      push_token: row.type === "push" ? row.push_token : null,
      push_limit_per_hour: Math.min(BACKUP_MAX_PUSH_LIMIT_PER_HOUR, row.push_limit_per_hour),
      paused: row.paused !== 0,
      paused_until: row.paused !== 0 ? (row.paused_until ?? null) : null,
      pause_reason: row.paused === 0 ? null : row.pause_reason === "maintenance" ? "maintenance" : "manual",
      alerts: row.notify_type !== null,
      ...(options.reminders && row.remind_hours ? { remind_hours: row.remind_hours } : {}),
    });
  }
  monitors.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  keep.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const outWindows = windows
    .map(windowPayload)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const withoutFingerprint: Omit<SyncPayload, "fingerprint"> = {
    version: SYNC_PROTOCOL_VERSION,
    main_id: mainId,
    monitors,
    windows: outWindows,
    keep,
    skipped,
    ...(routed.size > 0 ? { home_routes: [...routed].sort() } : {}),
  };
  // With the unsent ones, so that a change to them is a reason to copy, and this Canary's list stays true.
  const fingerprint = await fingerprintOf(unsent.length > 0 ? { ...withoutFingerprint, unsent } : withoutFingerprint);
  return { mainId, monitors, windows: outWindows, keep, skipped, unsent, home_routes: withoutFingerprint.home_routes, fingerprint };
}

function windowPayload(window: MaintenanceWindow): SyncWindowPayload {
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
    early_end_at: window.earlyEndAt,
    ...(window.enabled ? {} : { enabled: false as const }),
  };
}

/** The snapshot as the payload sent over HTTPS. */
export function payloadOf(snapshot: BuiltSnapshot): SyncPayload {
  return {
    version: SYNC_PROTOCOL_VERSION,
    main_id: snapshot.mainId,
    fingerprint: snapshot.fingerprint,
    monitors: snapshot.monitors,
    windows: snapshot.windows,
    keep: snapshot.keep,
    skipped: snapshot.skipped,
    ...(snapshot.home_routes ? { home_routes: snapshot.home_routes } : {}),
  };
}

/** SHA-256 in hex over the canonical snapshot fields (without the fingerprint itself). */
export async function fingerprintOf(value: Omit<SyncPayload, "fingerprint"> & { unsent?: SkippedMonitor[] }): Promise<string> {
  // A shown monitor counts the same with and without the field: learning that the backup knows it is no change to copy.
  const bytes = new TextEncoder().encode(JSON.stringify(value, (key, field) => (key === "on_public_page" && field === true ? undefined : field)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------ validation

export type SyncParseResult =
  | { ok: true; value: SyncPayload }
  | { ok: false; code: string; message: string };

function fail(code: string, message: string): SyncParseResult {
  return { ok: false, code, message };
}

function unknownField(fields: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(fields)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

function validTimeZone(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  if (trimmed.startsWith("+") || trimmed.startsWith("-")) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

function parseMonitor(raw: unknown, index: number, limits: TargetLimits, homeRoutes: readonly string[]): { ok: true; value: SyncMonitorPayload } | { ok: false; code: string; message: string } {
  const where = `monitor ${index}`;
  if (!isRecord(raw)) return { ok: false, code: "invalid_copy", message: `${where} must be an object` };
  const unknown = unknownField(raw, MONITOR_FIELDS);
  if (unknown !== null) {
    return { ok: false, code: "unsupported_field", message: `This backup does not understand the field: ${unknown} (${where}). Update the backup Canary first.` };
  }
  const bad = (field: string) => ({ ok: false as const, code: "invalid_copy", message: `${where} has an invalid field: ${field}` });
  const { id, name, type, interval_seconds, grace_seconds, url, method, expected_status, timeout_ms,
    latency_threshold_ms, follow_redirects, keyword, group, push_token, push_limit_per_hour, paused, paused_until,
    pause_reason, alerts, keyword_inverted, json_path, json_value, failures_for_down, on_public_page, remind_hours } = raw;
  if (typeof id !== "string" || id.length === 0 || id.length > 128) return bad("id");
  if (typeof name !== "string" || name.trim().length === 0 || name.length > NAME_MAX) return bad("name");
  if (type !== "push" && type !== "pull") return bad("type");
  if (!Number.isSafeInteger(interval_seconds) || (interval_seconds as number) < limits.minIntervalSeconds || (interval_seconds as number) > MAX_INTERVAL_SECONDS) return bad("interval_seconds");
  if (!Number.isSafeInteger(grace_seconds) || (grace_seconds as number) < 0 || (grace_seconds as number) > MAX_GRACE_SECONDS) return bad("grace_seconds");
  if (typeof method !== "string" || !METHODS.has(method)) return bad("method");
  if (!Number.isSafeInteger(timeout_ms) || (timeout_ms as number) < 1 || (timeout_ms as number) > limits.maxTimeoutMs) return bad("timeout_ms");
  if (expected_status !== null && (!Number.isSafeInteger(expected_status) || (expected_status as number) < 100 || (expected_status as number) > 599)) return bad("expected_status");
  if (latency_threshold_ms !== null && (!Number.isSafeInteger(latency_threshold_ms) || (latency_threshold_ms as number) < 0)) return bad("latency_threshold_ms");
  if (typeof follow_redirects !== "boolean") return bad("follow_redirects");
  if (keyword !== null && (typeof keyword !== "string" || keyword.length === 0 || !keyword.isWellFormed() || /\p{Cc}/u.test(keyword) || Array.from(keyword).length > KEYWORD_MAX_LENGTH)) return bad("keyword");
  const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.isWellFormed() && !/\p{Cc}/u.test(value) && Array.from(value).length <= KEYWORD_MAX_LENGTH;
  if (keyword_inverted !== undefined && (keyword_inverted !== true || keyword === null)) return bad("keyword_inverted");
  if (json_path !== undefined && (type !== "pull" || method === "HEAD" || keyword !== null || !text(json_path) || jsonPathProblem(json_path) !== null)) return bad("json_path");
  if ((json_path === undefined) !== (json_value === undefined) || (json_value !== undefined && !text(json_value))) return bad("json_value");
  if (failures_for_down !== undefined && (type !== "pull" || !Number.isSafeInteger(failures_for_down) || (failures_for_down as number) < 1 || (failures_for_down as number) > MAX_FAILURES_FOR_DOWN)) return bad("failures_for_down");
  if (on_public_page !== undefined && typeof on_public_page !== "boolean") return bad("on_public_page");
  if (group !== null && (typeof group !== "string" || !group.isWellFormed() || /\p{Cc}|(?!\u200D)\p{Cf}/u.test(group) || group.replace(/[\s\u200D]/gu, "").length === 0 || Array.from(group).length > GROUP_MAX)) return bad("group");
  if (!Number.isSafeInteger(push_limit_per_hour) || (push_limit_per_hour as number) < 1 || (push_limit_per_hour as number) > limits.maxPushLimitPerHour) return bad("push_limit_per_hour");
  if (typeof paused !== "boolean") return bad("paused");
  if (paused_until !== null && !Number.isSafeInteger(paused_until)) return bad("paused_until");
  if (pause_reason !== null && pause_reason !== "manual" && pause_reason !== "maintenance") return bad("pause_reason");
  if (typeof alerts !== "boolean") return bad("alerts");
  if (remind_hours !== undefined && !REMIND_HOURS.includes(remind_hours)) return bad("remind_hours");
  if (type === "pull") {
    if (typeof url !== "string" || url.length === 0 || url.length > 2048) return bad("url");
    if (isPortUrl(url)) {
      const target = checkPortTarget(url, limits.target === "node");
      if (!target.ok || target.url !== url) return bad("url");
      const unused = webOnlyField({ method, expected_status, follow_redirects, keyword, json_path });
      if (unused !== null) return bad(unused);
    } else {
      const target = checkTarget(url, true);
      if (!target.ok) return bad("url");
      if (!homeRoutes.includes(target.url.origin) && !checkTarget(url, limits.target === "node").ok) return bad("url");
    }
    if (push_token !== null) return bad("push_token");
    if (method !== "GET" && method !== "HEAD") return bad("method");
    if (keyword !== null && method === "HEAD") return bad("keyword");
  } else {
    if (url !== null) return bad("url");
    if (expected_status !== null) return bad("expected_status");
    if (latency_threshold_ms !== null) return bad("latency_threshold_ms");
    if (follow_redirects !== false) return bad("follow_redirects");
    if (keyword !== null) return bad("keyword");
    if (method !== "GET") return bad("method");
    if (typeof push_token !== "string" || !isValidPushToken(push_token)) return bad("push_token");
  }
  if (!paused && (paused_until !== null || pause_reason !== null)) return bad("pause_reason");
  return {
    ok: true,
    value: {
      id, name, type: type as "push" | "pull", interval_seconds: interval_seconds as number,
      grace_seconds: grace_seconds as number, url: url as string | null, method,
      expected_status: expected_status as number | null, timeout_ms: timeout_ms as number,
      latency_threshold_ms: latency_threshold_ms as number | null,
      follow_redirects: follow_redirects as boolean, keyword: keyword as string | null,
      ...(keyword_inverted === true ? { keyword_inverted } : {}),
      ...(json_path === undefined ? {} : { json_path: json_path as string, json_value: json_value as string }),
      ...(failures_for_down === undefined ? {} : { failures_for_down: failures_for_down as number }),
      ...(on_public_page === undefined ? {} : { on_public_page }),
      group: group as string | null,
      push_token: push_token as string | null, push_limit_per_hour: push_limit_per_hour as number,
      paused: paused as boolean, paused_until: paused_until as number | null,
      pause_reason: pause_reason as "manual" | "maintenance" | null, alerts: alerts as boolean,
      ...(remind_hours === undefined ? {} : { remind_hours: remind_hours as number }),
    },
  };
}

function parseWindow(raw: unknown, index: number): { ok: true; value: SyncWindowPayload } | { ok: false; code: string; message: string } {
  const where = `window ${index}`;
  if (!isRecord(raw)) return { ok: false, code: "invalid_copy", message: `${where} must be an object` };
  const unknown = unknownField(raw, WINDOW_FIELDS);
  if (unknown !== null) {
    return { ok: false, code: "unsupported_field", message: `This backup does not understand the field: ${unknown} (${where}). Update the backup Canary first.` };
  }
  const bad = (field: string) => ({ ok: false as const, code: "invalid_copy", message: `${where} has an invalid field: ${field}` });
  const { id, name, monitor_ids, mode, starts_at, ends_at, weekdays, local_start, duration_seconds, timezone, early_end_at, enabled } = raw;
  if (typeof id !== "string" || id.length === 0 || id.length > 128) return bad("id");
  if (typeof name !== "string" || name.trim().length === 0 || name.length > NAME_MAX) return bad("name");
  if (monitor_ids !== null) {
    if (!Array.isArray(monitor_ids) || monitor_ids.length === 0) return bad("monitor_ids");
    if (monitor_ids.some((entry) => typeof entry !== "string" || entry.length === 0 || entry.length > 128)) return bad("monitor_ids");
  }
  if (mode !== "once" && mode !== "repeating") return bad("mode");
  if (early_end_at !== null && !Number.isSafeInteger(early_end_at)) return bad("early_end_at");
  if (enabled !== undefined && enabled !== false) return bad("enabled");
  if (mode === "once") {
    if (!Number.isSafeInteger(starts_at) || !Number.isSafeInteger(ends_at)) return bad("ends_at");
    if ((ends_at as number) <= (starts_at as number)) return bad("ends_at");
    if ((ends_at as number) - (starts_at as number) > 31_536_000 * 1000) return bad("ends_at");
    if (weekdays !== null || local_start !== null || duration_seconds !== null || timezone !== null) return bad("mode");
  } else {
    if (!Array.isArray(weekdays) || weekdays.length === 0 || weekdays.some((d) => !Number.isSafeInteger(d) || (d as number) < 0 || (d as number) > 6)) return bad("weekdays");
    if (typeof local_start !== "string" || !LOCAL_START.test(local_start)) return bad("local_start");
    if (!Number.isSafeInteger(duration_seconds) || (duration_seconds as number) < 60 || (duration_seconds as number) > 604_800) return bad("duration_seconds");
    if (!validTimeZone(timezone)) return bad("timezone");
    if (starts_at !== null || ends_at !== null) return bad("mode");
  }
  return {
    ok: true,
    value: {
      id, name, monitor_ids: monitor_ids as string[] | null, mode: mode as "once" | "repeating",
      starts_at: starts_at as number | null, ends_at: ends_at as number | null,
      weekdays: weekdays as number[] | null, local_start: local_start as string | null,
      duration_seconds: duration_seconds as number | null, timezone: timezone as string | null,
      early_end_at: early_end_at as number | null,
      ...(enabled === false ? { enabled } : {}),
    },
  };
}

/**
 * Strictly validate a copy request. Anything this backup does not know (a
 * newer format, an extra field, a value out of range) is refused without
 * echoing the body: an error never contains a push token or another secret.
 */
export function parseSyncPayload(raw: unknown, limits: TargetLimits, homeRoutes: readonly string[] = []): SyncParseResult {
  if (!isRecord(raw)) return fail("invalid_copy", "The copy must be a JSON object.");
  const unknown = unknownField(raw, TOP_FIELDS);
  if (unknown !== null) return fail("unsupported_field", `This backup does not understand the field: ${unknown}. Update the backup Canary first.`);
  if (!("version" in raw) || !Number.isSafeInteger(raw.version)) return fail("invalid_copy", "version must be an integer.");
  if (raw.version !== SYNC_PROTOCOL_VERSION) {
    return fail(
      "unsupported_version",
      `This backup does not understand copy format version ${String(raw.version)}. Update the backup Canary first.`,
    );
  }
  if (typeof raw.main_id !== "string" || raw.main_id.length === 0 || raw.main_id.length > 128) {
    return fail("invalid_copy", "main_id must be a string.");
  }
  if (typeof raw.fingerprint !== "string" || raw.fingerprint.length === 0 || raw.fingerprint.length > 128) {
    return fail("invalid_copy", "fingerprint must be a string.");
  }
  if (!Array.isArray(raw.monitors)) return fail("invalid_copy", "monitors must be an array.");
  if (!Array.isArray(raw.windows)) return fail("invalid_copy", "windows must be an array.");
  if (!Array.isArray(raw.keep)) return fail("invalid_copy", "keep must be an array.");
  if (!Array.isArray(raw.skipped)) return fail("invalid_copy", "skipped must be an array.");
  if (raw.home_routes !== undefined && !Array.isArray(raw.home_routes)) return fail("invalid_copy", "home_routes must be an array.");
  if (raw.home_routes?.some((origin: unknown) => !homeRoutes.includes(origin as string))) {
    return fail("invalid_copy", "The copy has a home monitor this backup has no route to any more.");
  }
  const monitors: SyncMonitorPayload[] = [];
  const monitorIds = new Set<string>();
  for (let index = 0; index < raw.monitors.length; index += 1) {
    const parsed = parseMonitor(raw.monitors[index], index, limits, homeRoutes);
    if (!parsed.ok) return parsed;
    if (monitorIds.has(parsed.value.id)) return fail("invalid_copy", `monitor ${index} has a duplicate id.`);
    monitorIds.add(parsed.value.id);
    monitors.push(parsed.value);
  }
  const windows: SyncWindowPayload[] = [];
  const windowIds = new Set<string>();
  for (let index = 0; index < raw.windows.length; index += 1) {
    const parsed = parseWindow(raw.windows[index], index);
    if (!parsed.ok) return parsed;
    if (windowIds.has(parsed.value.id)) return fail("invalid_copy", `window ${index} has a duplicate id.`);
    windowIds.add(parsed.value.id);
    windows.push(parsed.value);
  }
  const keep: KeepPayload[] = [];
  const keepIds = new Set<string>();
  for (let index = 0; index < raw.keep.length; index += 1) {
    const entry = raw.keep[index];
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0 || entry.id.length > 128) {
      return fail("invalid_copy", `keep ${index} is not valid.`);
    }
    if (typeof entry.name !== "string" || entry.name.trim().length === 0 || entry.name.length > NAME_MAX) {
      return fail("invalid_copy", `keep ${index} is not valid.`);
    }
    if (!Number.isSafeInteger(entry.since) || (entry.since as number) < 0) {
      return fail("invalid_copy", `keep ${index} is not valid.`);
    }
    if (entry.on_public_page !== undefined && typeof entry.on_public_page !== "boolean") return fail("invalid_copy", `keep ${index} is not valid.`);
    const unknownKeep = unknownField(entry, new Set(["id", "name", "since", "on_public_page"]));
    if (unknownKeep !== null) {
      return fail("unsupported_field", `This backup does not understand the field: ${unknownKeep} (keep ${index}). Update the backup Canary first.`);
    }
    if (monitorIds.has(entry.id)) return fail("invalid_copy", `keep ${index} is also in monitors.`);
    if (keepIds.has(entry.id)) return fail("invalid_copy", `keep ${index} has a duplicate id.`);
    keepIds.add(entry.id);
    keep.push({
      id: entry.id, name: entry.name, since: entry.since as number,
      ...(entry.on_public_page === undefined ? {} : { on_public_page: entry.on_public_page }),
    });
  }
  const skipped: SkippedPayload[] = [];
  for (let index = 0; index < raw.skipped.length; index += 1) {
    const entry = raw.skipped[index];
    if (!isRecord(entry) || typeof entry.name !== "string" || entry.name.length === 0 || entry.name.length > NAME_MAX) {
      return fail("invalid_copy", `skipped ${index} is not valid.`);
    }
    if (entry.reason !== "home" && entry.reason !== "self-signed" && entry.reason !== "backup" && entry.reason !== "unknown") return fail("invalid_copy", `skipped ${index} has an invalid reason.`);
    const unknownSkipped = unknownField(entry, new Set(["name", "reason"]));
    if (unknownSkipped !== null) {
      return fail("unsupported_field", `This backup does not understand the field: ${unknownSkipped} (skipped ${index}). Update the backup Canary first.`);
    }
    skipped.push({ name: entry.name, reason: entry.reason });
  }
  return {
    ok: true,
    value: {
      version: SYNC_PROTOCOL_VERSION,
      main_id: raw.main_id,
      fingerprint: raw.fingerprint,
      monitors,
      windows,
      keep,
      skipped,
    },
  };
}
