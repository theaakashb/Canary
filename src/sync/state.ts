// Stored state of the settings copy, in the `settings` key-value table.
// The main Canary keeps `sync_out` (what it last sent and whether it worked);
// the backup keeps `sync_in` (the main it accepts, the last copy, and any
// confirmation it waits for). Only written when a copy is attempted or
// answered, never per check.

import type { DbAdapter, DbStatement } from "../db/types.ts";

export const SYNC_OUT_KEY = "sync_out";
export const SYNC_IN_KEY = "sync_in";
export const SYNC_LOCK_KEY = "sync_lock";
/**
 * On a backup: every origin that had a home route since the last copy was
 * applied, as a JSON list. Written by the tick when a route is new, and cut
 * back to the present routes by a copy. A copy that had to keep monitors as
 * they were leaves the gone origins in the list and adds `{origins, only}`: the
 * gone ones, and the ids of the kept monitors they still concern.
 */
export const HOME_ROUTES_SEEN_KEY = "home_routes_seen";

export interface SyncError {
  code: string;
  message: string;
}

export interface SkippedMonitor {
  name: string;
  /** The last four are never sent: `port` is a port check a Worker may not make, `old-backup` one the backup's version does not know, `login` a web check with a login or request headers, `hidden` one hidden from the public page that the backup's version would show. */
  reason: "home" | "self-signed" | "backup" | "unknown" | "port" | "old-backup" | "login" | "hidden";
}

const SKIP_REASONS: ReadonlySet<unknown> = new Set<SkippedMonitor["reason"]>(["home", "self-signed", "backup", "unknown", "port", "old-backup", "login", "hidden"]);

export interface KeptCopy {
  name: string;
  since: number;
  kept: boolean;
}

export interface SyncCopySummary {
  monitors: number;
  windows: number;
  skipped: SkippedMonitor[];
  /** Names of copied push monitors the backup has never received a push for. */
  unheard_push: string[];
  /** Monitors whose address lookup failed: kept in place, or not created. */
  keep: KeptCopy[];
}

export interface UnknownLookup {
  id: string;
  name: string;
  since: number;
}

export interface SyncOutState {
  main_id: string;
  first_attempt_at: number | null;
  last_attempt_at: number | null;
  last_success_at: number | null;
  last_success_fingerprint: string | null;
  last_error: SyncError | null;
  last_copy: SyncCopySummary | null;
  /** Monitors whose name could not be looked up at the last attempt, with when first seen. */
  unknown: UnknownLookup[];
  /** Home origins the backup has routes for, from its last answer. Never shown or logged. */
  home_routes?: string[];
  /** Whether the backup said, in its last answer, that it knows port checks. */
  port_checks?: boolean;
  /** The backup's last answer said it understands reminders. */
  reminders?: boolean;
  /**
   * Whether the backup understands `on_public_page`: true from any answer that
   * says so, false once it refused the field. Absent while it is not known.
   */
  public_choice?: boolean;
  /** Set while the copy is off or misconfigured, so the first copy after it works again sends all. */
  needs_copy: boolean;
}

export interface PendingConfirm {
  main_id: string;
  empty: boolean;
  at: number;
}

export interface SyncInState {
  main_id: string | null;
  allow_empty: boolean;
  last_attempt_at: number | null;
  last_success_at: number | null;
  last_success_fingerprint: string | null;
  last_error: SyncError | null;
  last_copy: SyncCopySummary | null;
  pending_confirm: PendingConfirm | null;
  /**
   * The main id the owner confirmed after a new or empty copy, until the
   * first copy from it succeeds. Backup mode holds nothing meanwhile.
   */
  confirmed_awaiting_copy: string | null;
}

export function emptySyncOut(mainId: string): SyncOutState {
  return {
    main_id: mainId,
    first_attempt_at: null,
    last_attempt_at: null,
    last_success_at: null,
    last_success_fingerprint: null,
    last_error: null,
    last_copy: null,
    unknown: [],
    needs_copy: false,
  };
}

export function emptySyncIn(): SyncInState {
  return {
    main_id: null,
    allow_empty: false,
    last_attempt_at: null,
    last_success_at: null,
    last_success_fingerprint: null,
    last_error: null,
    last_copy: null,
    pending_confirm: null,
    confirmed_awaiting_copy: null,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseError(value: unknown): SyncError | null {
  if (!isObject(value)) return null;
  if (typeof value.code !== "string" || typeof value.message !== "string") return null;
  return { code: value.code.slice(0, 80), message: value.message.slice(0, 500) };
}

function parseSkipped(value: unknown): SkippedMonitor[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!isObject(entry)) return [];
    if (typeof entry.name !== "string") return [];
    if (!SKIP_REASONS.has(entry.reason)) return [];
    return [{ name: entry.name.slice(0, 200), reason: entry.reason as SkippedMonitor["reason"] }];
  });
}

function parseCopySummary(value: unknown): SyncCopySummary | null {
  if (!isObject(value)) return null;
  if (typeof value.monitors !== "number" || typeof value.windows !== "number") return null;
  const unheard = Array.isArray(value.unheard_push)
    ? value.unheard_push.filter((name): name is string => typeof name === "string").map((name) => name.slice(0, 200))
    : [];
  const keep: KeptCopy[] = [];
  if (Array.isArray(value.keep)) {
    for (const entry of value.keep) {
      if (!isObject(entry) || typeof entry.name !== "string") continue;
      const since = parseNumber(entry.since);
      if (since === null) continue;
      keep.push({ name: entry.name.slice(0, 200), since, kept: entry.kept === true });
    }
  }
  return {
    monitors: value.monitors,
    windows: value.windows,
    skipped: parseSkipped(value.skipped),
    unheard_push: unheard,
    keep,
  };
}

function parseNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** How many home origins the main Canary keeps from the backup's answer. */
const MAX_HOME_ORIGINS = 100;
/** `https://`, a 253-character host name and a port. */
const MAX_ORIGIN_LENGTH = 267;

const isOrigin = (entry: unknown): entry is string =>
  typeof entry === "string" &&
  entry.length <= MAX_ORIGIN_LENGTH &&
  /^https?:/.test(entry) &&
  URL.canParse(entry) &&
  new URL(entry).origin === entry;

/** The list another Canary sent, or one stored from it. */
export function parseHomeOrigins(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isOrigin).slice(0, MAX_HOME_ORIGINS) : [];
}

export interface HomeRoutesSeen {
  /** Concern every copied monitor. */
  origins: string[];
  /** Gone before a copy that kept the monitors in `only`: concern just those. */
  held: { origins: string[]; only: string[] }[];
}

export function parseHomeRoutesSeen(raw: string | null | undefined): HomeRoutesSeen {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    const held = (Array.isArray(value) ? value : [])
      .filter(isObject)
      .map((entry) => ({ origins: strings(entry.origins), only: strings(entry.only) }));
    const heldOrigins = new Set(held.flatMap((entry) => entry.origins));
    return { origins: strings(value).filter((origin) => !heldOrigins.has(origin)), held };
  } catch {
    return { origins: [], held: [] };
  }
}

/**
 * An older version reads only the strings of this list, so every held origin is
 * among them: after a rollback it holds back more monitors, never fewer.
 */
export function formatHomeRoutesSeen({ origins, held }: HomeRoutesSeen): string {
  const all = new Set(origins);
  const rest = held
    .map((entry) => ({ ...entry, origins: entry.origins.filter((origin) => !all.has(origin)) }))
    .filter((entry) => entry.origins.length > 0 && entry.only.length > 0);
  return JSON.stringify([...origins, ...rest.flatMap((entry) => entry.origins), ...rest]);
}

function parseUnknown(value: unknown): UnknownLookup[] {
  if (!Array.isArray(value)) return [];
  const out: UnknownLookup[] = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    if (typeof entry.id !== "string" || typeof entry.name !== "string") continue;
    const since = parseNumber(entry.since);
    if (since === null) continue;
    out.push({ id: entry.id, name: entry.name.slice(0, 200), since });
  }
  return out;
}

export function parseSyncOut(raw: string | null | undefined): SyncOutState | null {
  if (raw === null || raw === undefined) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isObject(value) || typeof value.main_id !== "string") return null;
    return {
      main_id: value.main_id,
      first_attempt_at: parseNumber(value.first_attempt_at),
      last_attempt_at: parseNumber(value.last_attempt_at),
      last_success_at: parseNumber(value.last_success_at),
      last_success_fingerprint:
        typeof value.last_success_fingerprint === "string" ? value.last_success_fingerprint : null,
      last_error: parseError(value.last_error),
      last_copy: parseCopySummary(value.last_copy),
      unknown: parseUnknown(value.unknown),
      home_routes: parseHomeOrigins(value.home_routes),
      port_checks: value.port_checks === true,
      reminders: value.reminders === true,
      public_choice: typeof value.public_choice === "boolean" ? value.public_choice : undefined,
      needs_copy: value.needs_copy === true,
    };
  } catch {
    return null;
  }
}

export function parseSyncIn(raw: string | null | undefined): SyncInState {
  if (raw === null || raw === undefined) return emptySyncIn();
  try {
    const value: unknown = JSON.parse(raw);
    if (!isObject(value)) return emptySyncIn();
    const pending = isObject(value.pending_confirm) && typeof value.pending_confirm.main_id === "string"
      ? {
          main_id: value.pending_confirm.main_id,
          empty: value.pending_confirm.empty === true,
          at: parseNumber(value.pending_confirm.at) ?? 0,
        }
      : null;
    return {
      main_id: typeof value.main_id === "string" ? value.main_id : null,
      allow_empty: value.allow_empty === true,
      last_attempt_at: parseNumber(value.last_attempt_at),
      last_success_at: parseNumber(value.last_success_at),
      last_success_fingerprint:
        typeof value.last_success_fingerprint === "string" ? value.last_success_fingerprint : null,
      last_error: parseError(value.last_error),
      last_copy: parseCopySummary(value.last_copy),
      pending_confirm: pending,
      confirmed_awaiting_copy: typeof value.confirmed_awaiting_copy === "string" ? value.confirmed_awaiting_copy : null,
    };
  } catch {
    return emptySyncIn();
  }
}

export async function readSettingRaw(adapter: DbAdapter, key: string): Promise<string | null> {
  const row = await adapter.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export function setSettingStatement(adapter: DbAdapter, key: string, value: string): DbStatement {
  return adapter
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(key, value);
}

export async function writeSetting(adapter: DbAdapter, key: string, value: string): Promise<void> {
  await setSettingStatement(adapter, key, value).run();
}

export async function readSyncOut(adapter: DbAdapter): Promise<SyncOutState | null> {
  return parseSyncOut(await readSettingRaw(adapter, SYNC_OUT_KEY));
}

export async function readSyncIn(adapter: DbAdapter): Promise<SyncInState> {
  return parseSyncIn(await readSettingRaw(adapter, SYNC_IN_KEY));
}

export function syncOutStatement(adapter: DbAdapter, state: SyncOutState): DbStatement {
  return setSettingStatement(adapter, SYNC_OUT_KEY, JSON.stringify(state));
}

export function syncInStatement(adapter: DbAdapter, state: SyncInState): DbStatement {
  return setSettingStatement(adapter, SYNC_IN_KEY, JSON.stringify(state));
}

/** How long a copy holds the backup's copy lock: longer than one request may take. */
export const SYNC_LOCK_MS = 30_000;

/**
 * Take the backup's copy lock in one guarded write. Returns the lock id when
 * won, or null while another copy is still applying (or its process died and
 * the lease has not run out). The lock is one settings row, released in the
 * same batch that finishes a copy.
 */
export async function acquireSyncLock(adapter: DbAdapter, now: number): Promise<string | null> {
  const id = crypto.randomUUID();
  const value = JSON.stringify({ id, until: now + SYNC_LOCK_MS });
  const result = await adapter
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value
       WHERE json_extract(CASE WHEN json_valid(settings.value) THEN settings.value ELSE '{}' END, '$.until') <= ?`,
    )
    .bind(SYNC_LOCK_KEY, value, now)
    .run();
  return (result.meta.changes ?? 0) === 1 ? id : null;
}

/** The statement that releases a lock this request still holds; never another's. */
export function releaseSyncLockStatement(adapter: DbAdapter, lockId: string): DbStatement {
  return adapter
    .prepare(
      `UPDATE settings SET value = ?
       WHERE key = ? AND json_extract(CASE WHEN json_valid(settings.value) THEN settings.value ELSE '{}' END, '$.id') = ?`,
    )
    .bind(JSON.stringify({ id: "", until: 0 }), SYNC_LOCK_KEY, lockId);
}

export async function releaseSyncLock(adapter: DbAdapter, lockId: string): Promise<void> {
  await releaseSyncLockStatement(adapter, lockId).run().catch(() => undefined);
}
