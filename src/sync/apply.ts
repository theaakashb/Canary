// Applying one settings copy on the backup Canary.
//
// The whole snapshot is checked first: format, fields, the owner's
// confirmation for a new or empty main, push-token clashes, the check budget
// and the window limits. Only then is one batch written, so a copy is either
// all there or not there at all, and the backup's last copy stays untouched
// on any refusal. Only rows marked `copied_from` are changed or deleted;
// a monitor or window made on the backup by hand is never touched. State,
// events, alerts, delivery state and history of copied monitors stay as they
// are, so a copy never restarts a hold, resends a told failure or loses a
// recovery. Pause and interval changes go through the state engine so a
// resumed monitor gets a fresh deadline and no false missed push.

import type { DbAdapter, DbStatement } from "../db/types.ts";
import { limitsFor } from "../api/limits.ts";
import { checkCheckBudget, type BudgetMonitor } from "../budget.ts";
import type { ApiTarget } from "../api/types.ts";
import { listMonitorRows } from "../api/monitors.ts";
import { getStandbyFor } from "../api/settings.ts";
import { markPublicSnapshotDirty } from "../api/public-cache.ts";
import { readSchedulerContext } from "../scheduler/last-run.ts";
import {
  planOperation,
  writeStatements,
  type MonitorRecord,
} from "../state/engine.ts";
import {
  MAX_MAINTENANCE_WINDOWS,
  MAX_STORED_MAINTENANCE_WINDOWS,
  activeMaintenanceFor,
  maintenancePause,
  readMaintenanceWindows,
  type MaintenanceWindow,
} from "../state/maintenance.ts";
import { reconcileMaintenance } from "../api/maintenance.ts";
import { parseSyncPayload, type SyncMonitorPayload, type SyncPayload, type SyncWindowPayload } from "./snapshot.ts";
import { hasBodyCheck } from "../scheduler/keyword.ts";
import { DEFAULT_FAILURES_FOR_DOWN } from "../scheduler/limits.ts";
import { safeLine } from "../alerts/format.ts";
import { clearSentStateStatement } from "../alerts/status.ts";
import {
  formatHomeRoutesSeen,
  HOME_ROUTES_SEEN_KEY,
  acquireSyncLock,
  parseHomeRoutesSeen,
  readSettingRaw,
  readSyncIn,
  releaseSyncLock,
  releaseSyncLockStatement,
  syncInStatement,
  writeSetting,
  type SyncError,
  type SyncInState,
} from "./state.ts";

export interface SyncApplyOptions {
  target: ApiTarget;
  now: number;
  /** Origins this backup has home routes for. */
  homeRoutes?: readonly string[];
}

export interface SyncApplyResult {
  status: number;
  body: Record<string, unknown>;
}

function refusal(status: number, code: string, message: string): SyncApplyResult {
  return { status, body: { ok: false, error: code, message } };
}

function errorState(state: SyncInState, now: number, error: SyncError, pending: SyncInState["pending_confirm"] = null): SyncInState {
  return { ...state, last_attempt_at: now, last_error: error, pending_confirm: pending };
}

async function recordRefusal(
  adapter: DbAdapter,
  now: number,
  error: SyncError,
  lockId: string | null,
): Promise<void> {
  try {
    const state = await readSyncIn(adapter);
    const statements = [syncInStatement(adapter, errorState(state, now, error))];
    if (lockId !== null) statements.push(releaseSyncLockStatement(adapter, lockId));
    await adapter.batch(statements);
  } catch {
    if (lockId !== null) await releaseSyncLock(adapter, lockId);
  }
}

async function refuseCopy(
  adapter: DbAdapter,
  state: SyncInState,
  now: number,
  lockId: string,
  status: number,
  code: string,
  message: string,
  pending: SyncInState["pending_confirm"] = null,
): Promise<SyncApplyResult> {
  await adapter.batch([
    syncInStatement(adapter, errorState(state, now, { code, message }, pending)),
    releaseSyncLockStatement(adapter, lockId),
  ]);
  return refusal(status, code, message);
}

function monitorMatches(row: MonitorRecord | undefined, target: MonitorTarget): boolean {
  if (row === undefined || row.copied_from !== target.payload.id) return false;
  const m = target.payload;
  const c = target.channel;
  const configOk =
    row.name === m.name &&
    row.type === m.type &&
    row.interval_seconds === m.interval_seconds &&
    row.grace_seconds === m.grace_seconds &&
    row.url === m.url &&
    row.method === m.method &&
    row.expected_status === m.expected_status &&
    row.timeout_ms === m.timeout_ms &&
    row.latency_threshold_ms === m.latency_threshold_ms &&
    row.follow_redirects === (m.follow_redirects ? 1 : 0) &&
    (row.keyword ?? null) === m.keyword &&
    (row.keyword_inverted ?? 0) === (m.keyword_inverted ? 1 : 0) &&
    (row.json_path ?? null) === (m.json_path ?? null) &&
    (row.json_value ?? null) === (m.json_value ?? null) &&
    row.failures_for_down === (m.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN) &&
    (row.group_name ?? null) === m.group &&
    row.sync_alerts === (m.alerts ? 1 : 0) &&
    (row.remind_hours ?? null) === (m.remind_hours ?? null) &&
    row.push_token === m.push_token &&
    (row.basic_auth ?? null) === null &&
    (row.request_headers ?? null) === null &&
    row.push_limit_per_hour === m.push_limit_per_hour &&
    row.notify_type === c.notify_type &&
    row.notify_service === c.notify_service &&
    row.notify_ntfy_token === c.notify_ntfy_token &&
    row.notify_webhook_url === c.notify_webhook_url &&
    row.notify_telegram_bot_token === c.notify_telegram_bot_token &&
    row.notify_telegram_chat_id === c.notify_telegram_chat_id &&
    row.notify_telegram_thread_id === c.notify_telegram_thread_id &&
    row.notify_telegram_silent === c.notify_telegram_silent;
  const pauseOk = target.desired.paused
    ? row.paused !== 0 &&
      row.pause_reason === target.desired.reason &&
      (row.paused_until ?? null) === target.desired.until
    : row.paused === 0 && row.paused_until === null && row.pause_reason === null;
  return configOk && pauseOk;
}

function sameIds(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function sameNumbers(a: readonly number[] | null, b: readonly number[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function localStartOf(window: MaintenanceWindow): string | null {
  return window.localStart === null
    ? null
    : `${String(window.localStart.hour).padStart(2, "0")}:${String(window.localStart.minute).padStart(2, "0")}`;
}

interface TargetWindow {
  payload: SyncWindowPayload;
  localId: string;
  mappedIds: string[];
  existing: MaintenanceWindow | null;
}

function targetWindowsFor(
  payload: SyncPayload,
  localIdByMain: ReadonlyMap<string, string>,
  existingCopied: readonly MaintenanceWindow[],
  keepLocalIds: readonly string[],
): TargetWindow[] {
  const allCopied = [
    ...payload.monitors.map((monitor) => localIdByMain.get(monitor.id)!),
    ...keepLocalIds,
  ];
  const out: TargetWindow[] = [];
  for (const window of payload.windows) {
    let mapped: string[];
    if (window.monitor_ids === null) {
      mapped = allCopied;
    } else {
      const seen = new Set<string>();
      mapped = [];
      for (const mainId of window.monitor_ids) {
        const localId = localIdByMain.get(mainId);
        if (localId !== undefined && !seen.has(localId)) {
          seen.add(localId);
          mapped.push(localId);
        }
      }
    }
    if (mapped.length === 0) continue;
    const existing = existingCopied.find((row) => row.copiedFrom === window.id) ?? null;
    out.push({ payload: window, localId: existing?.id ?? crypto.randomUUID(), mappedIds: mapped, existing });
  }
  return out;
}

function asMaintenanceWindow(target: TargetWindow, now: number): MaintenanceWindow {
  const p = target.payload;
  return {
    id: target.localId,
    name: p.name,
    monitorIds: target.mappedIds,
    mode: p.mode,
    startsAt: p.starts_at,
    endsAt: p.ends_at,
    weekdays: p.weekdays,
    localStart:
      p.local_start === null
        ? null
        : { hour: Number(p.local_start.slice(0, 2)), minute: Number(p.local_start.slice(3, 5)) },
    durationSeconds: p.duration_seconds,
    timezone: p.timezone,
    earlyEndAt: p.early_end_at,
    enabled: p.enabled !== false,
    createdAt: target.existing?.createdAt ?? now,
    updatedAt: now,
    copiedFrom: p.id,
  };
}

interface DesiredPause {
  paused: boolean;
  until: number | null;
  reason: "manual" | "maintenance" | null;
  window: ReturnType<typeof activeMaintenanceFor>;
}

function desiredPauseFor(
  monitor: SyncMonitorPayload,
  localId: string,
  windows: readonly MaintenanceWindow[],
  now: number,
): DesiredPause {
  if (!monitor.paused) return { paused: false, until: null, reason: null, window: null };
  if (monitor.pause_reason === "maintenance") {
    const window = activeMaintenanceFor(windows, localId, now);
    if (window !== null) {
      return { paused: true, until: window.endsAt, reason: "maintenance", window };
    }
  }
  if (monitor.paused_until !== null && monitor.paused_until <= now) {
    return { paused: false, until: null, reason: null, window: null };
  }
  return { paused: true, until: monitor.paused_until, reason: "manual", window: null };
}

function channelFields(
  alerts: boolean,
  standby: MonitorRecord | undefined,
): {
  notify_type: "telegram" | "webhook" | null;
  notify_service: MonitorRecord["notify_service"];
  notify_ntfy_token: string | null;
  notify_webhook_url: string | null;
  notify_telegram_bot_token: string | null;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: number;
} {
  if (alerts && standby !== undefined && standby.notify_type !== null) {
    return {
      notify_type: standby.notify_type,
      notify_service: standby.notify_service,
      notify_ntfy_token: standby.notify_ntfy_token,
      notify_webhook_url: standby.notify_webhook_url,
      notify_telegram_bot_token: standby.notify_telegram_bot_token,
      notify_telegram_chat_id: standby.notify_telegram_chat_id,
      notify_telegram_thread_id: standby.notify_telegram_thread_id,
      notify_telegram_silent: standby.notify_telegram_silent,
    };
  }
  return {
    notify_type: null,
    notify_service: null,
    notify_ntfy_token: null,
    notify_webhook_url: null,
    notify_telegram_bot_token: null,
    notify_telegram_chat_id: null,
    notify_telegram_thread_id: null,
    notify_telegram_silent: 0,
  };
}

interface MonitorTarget {
  payload: SyncMonitorPayload;
  localId: string;
  existing: MonitorRecord | null;
  channel: ReturnType<typeof channelFields>;
  desired: DesiredPause;
}

function checkConfigChanged(existing: MonitorRecord, payload: SyncMonitorPayload): boolean {
  return (
    existing.type !== payload.type ||
    existing.url !== payload.url ||
    existing.method !== payload.method ||
    existing.expected_status !== payload.expected_status ||
    existing.timeout_ms !== payload.timeout_ms ||
    existing.latency_threshold_ms !== payload.latency_threshold_ms ||
    existing.follow_redirects !== (payload.follow_redirects ? 1 : 0) ||
    (existing.basic_auth ?? null) !== null ||
    (existing.request_headers ?? null) !== null ||
    (existing.keyword ?? null) !== payload.keyword ||
    (existing.keyword_inverted ?? 0) !== (payload.keyword_inverted ? 1 : 0) ||
    (existing.json_path ?? null) !== (payload.json_path ?? null) ||
    (existing.json_value ?? null) !== (payload.json_value ?? null)
  );
}

function insertMonitorStatement(
  adapter: DbAdapter,
  target: MonitorTarget,
  now: number,
): DbStatement {
  const m = target.payload;
  const channel = target.channel;
  const paused = target.desired.paused ? 1 : 0;
  const id = target.localId;
  return adapter
    .prepare(
      `INSERT INTO monitors (
         id, name, type, interval_seconds, grace_seconds,
         url, method, expected_status, timeout_ms, latency_threshold_ms, follow_redirects, ignore_tls,
         keyword, keyword_inverted, json_path, json_value, failures_for_down, group_name, copied_from, sync_alerts, remind_hours, push_token,
         notify_type, notify_service, notify_ntfy_token, notify_webhook_url, notify_telegram_bot_token,
         notify_telegram_chat_id, notify_telegram_thread_id, notify_telegram_silent,
         visibility, paused, paused_until, pause_reason, push_limit_per_hour, rev, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'off', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      m.name,
      m.type,
      m.interval_seconds,
      m.grace_seconds,
      m.url,
      m.method,
      m.expected_status,
      m.timeout_ms,
      m.latency_threshold_ms,
      m.follow_redirects ? 1 : 0,
      m.keyword,
      m.keyword_inverted ? 1 : 0,
      m.json_path ?? null,
      m.json_value ?? null,
      m.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN,
      m.group,
      m.id,
      m.alerts ? 1 : 0,
      m.remind_hours ?? null,
      m.push_token,
      channel.notify_type,
      channel.notify_service,
      channel.notify_ntfy_token,
      channel.notify_webhook_url,
      channel.notify_telegram_bot_token,
      channel.notify_telegram_chat_id,
      channel.notify_telegram_thread_id,
      channel.notify_telegram_silent,
      paused,
      target.desired.until,
      target.desired.reason,
      m.push_limit_per_hour,
      crypto.randomUUID(),
      now,
      now,
    );
}

function configUpdateStatement(
  adapter: DbAdapter,
  target: MonitorTarget,
  existing: MonitorRecord,
  now: number,
  rev: string,
): DbStatement {
  const m = target.payload;
  const channel = target.channel;
  const resetFailures = checkConfigChanged(existing, m) ? 1 : 0;
  return adapter
    .prepare(
      `UPDATE monitors SET
         name = ?, type = ?, interval_seconds = ?, grace_seconds = ?,
         url = ?, method = ?, expected_status = ?, timeout_ms = ?, latency_threshold_ms = ?,
         follow_redirects = ?, basic_auth = NULL, request_headers = NULL, keyword = ?, keyword_inverted = ?, json_path = ?, json_value = ?, failures_for_down = ?, group_name = ?, copied_from = ?, sync_alerts = ?, remind_hours = ?, push_token = ?,
         notify_type = ?, notify_service = ?, notify_ntfy_token = ?, notify_webhook_url = ?, notify_telegram_bot_token = ?,
         notify_telegram_chat_id = ?, notify_telegram_thread_id = ?, notify_telegram_silent = ?,
         push_limit_per_hour = ?, fail_count = CASE WHEN ? THEN 0 ELSE fail_count END,
         rev = ?, updated_at = ?
       WHERE id = ? AND copied_from IS NOT NULL AND rev = ?`,
    )
    .bind(
      m.name,
      m.type,
      m.interval_seconds,
      m.grace_seconds,
      m.url,
      m.method,
      m.expected_status,
      m.timeout_ms,
      m.latency_threshold_ms,
      m.follow_redirects ? 1 : 0,
      m.keyword,
      m.keyword_inverted ? 1 : 0,
      m.json_path ?? null,
      m.json_value ?? null,
      m.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN,
      m.group,
      m.id,
      m.alerts ? 1 : 0,
      m.remind_hours ?? null,
      m.push_token,
      channel.notify_type,
      channel.notify_service,
      channel.notify_ntfy_token,
      channel.notify_webhook_url,
      channel.notify_telegram_bot_token,
      channel.notify_telegram_chat_id,
      channel.notify_telegram_thread_id,
      channel.notify_telegram_silent,
      m.push_limit_per_hour,
      resetFailures,
      rev,
      now,
      existing.id,
      existing.rev,
    );
}

/**
 * Apply a copy request. Returns the HTTP status and JSON body; the caller
 * never adds a secret to either.
 */
export async function applySync(
  adapter: DbAdapter,
  rawBody: unknown,
  options: SyncApplyOptions,
): Promise<SyncApplyResult> {
  const now = options.now;
  const limits = limitsFor(options.target);
  const parsed = parseSyncPayload(rawBody, limits, options.homeRoutes);
  if (!parsed.ok) {
    await recordRefusal(adapter, now, { code: parsed.code, message: parsed.message }, null);
    return refusal(400, parsed.code, parsed.message);
  }
  const payload = parsed.value;
  const lockId = await acquireSyncLock(adapter, now);
  if (lockId === null) {
    return refusal(409, "busy", "A copy is already being applied. Try again shortly.");
  }
  try {
    const state = await readSyncIn(adapter);
    const standbyFor = await getStandbyFor(adapter);
    const rows = await listMonitorRows(adapter);
    const windows = await readMaintenanceWindows(adapter);
    const copied = rows.filter((row) => row.copied_from !== null);
    const handMade = rows.filter((row) => row.copied_from === null);
    const copiedWindows = windows.filter((window) => window.copiedFrom !== null);
    const handWindows = windows.filter((window) => window.copiedFrom === null);
    const standby = standbyFor === null ? undefined : rows.find((row) => row.id === standbyFor);
    const workingStandby = standby !== undefined && standby.notify_type !== null ? standby : undefined;

    // A new main, or an empty copy while copies exist, needs the owner's yes.
    const newMain = state.main_id !== payload.main_id && copied.length > 0;
    const empty = payload.monitors.length === 0 && payload.keep.length === 0 && copied.length > 0 && !state.allow_empty;
    if (newMain || empty) {
      const message = newMain
        ? "A different main Canary wants to copy its settings. Confirm it on the backup Canary."
        : "The main Canary sent an empty copy. Confirm it on the backup Canary to remove the copied monitors.";
      const next = errorState(
        state,
        now,
        { code: "confirmation_required", message },
        { main_id: payload.main_id, empty: payload.monitors.length === 0, at: now },
      );
      await adapter.batch([syncInStatement(adapter, next), releaseSyncLockStatement(adapter, lockId)]);
      return refusal(409, "confirmation_required", message);
    }

    // A copy that should alert needs the backup's own channel: the Home Canary
    // monitor must be set and have alerts. Otherwise nothing is changed, and
    // copies made before keep the channel they already have.
    if (payload.monitors.some((monitor) => monitor.alerts) && workingStandby === undefined) {
      return refuseCopy(
        adapter,
        state,
        now,
        lockId,
        400,
        "no_alert_channel",
        "On the backup, open Settings. Under Backup mode, choose the monitor that watches the main Canary, and give it an alert channel.",
      );
    }

    const existingByMain = new Map<string, MonitorRecord>();
    for (const row of copied) {
      if (row.copied_from !== null) existingByMain.set(row.copied_from, row);
    }
    const localIdByMain = new Map<string, string>();
    for (const monitor of payload.monitors) {
      localIdByMain.set(monitor.id, existingByMain.get(monitor.id)?.id ?? crypto.randomUUID());
    }
    const keepExisting = payload.keep.flatMap((entry) => {
      const row = existingByMain.get(entry.id);
      if (row !== undefined) localIdByMain.set(entry.id, row.id);
      return row === undefined ? [] : [row];
    });
    const keepLocalIds = keepExisting.map((row) => row.id);

    // Push tokens must be unique among hand-made and copied monitors, because
    // senders use the same token on both Canaries.
    const handTokens = new Set<string>();
    for (const row of handMade) if (row.push_token !== null) handTokens.add(row.push_token);
    const copiedTokens = new Set<string>();
    for (const monitor of payload.monitors) {
      if (monitor.type !== "push" || monitor.push_token === null) continue;
      if (handTokens.has(monitor.push_token)) {
        const owner = handMade.find((row) => row.push_token === monitor.push_token);
        const ownerName = owner === undefined ? "a monitor" : `the monitor "${safeLine(owner.name, 128)}"`;
        const message = `A copied push token is already used by ${ownerName} made on this backup. Delete that monitor first.`;
        await adapter.batch([
          syncInStatement(adapter, errorState(state, now, { code: "push_token_in_use", message })),
          releaseSyncLockStatement(adapter, lockId),
        ]);
        return refusal(400, "push_token_in_use", message);
      }
      if (copiedTokens.has(monitor.push_token)) {
        const message = "Two copied push monitors share a push token. Give them different tokens on the main Canary.";
        await adapter.batch([
          syncInStatement(adapter, errorState(state, now, { code: "push_token_in_use", message })),
          releaseSyncLockStatement(adapter, lockId),
        ]);
        return refusal(400, "push_token_in_use", message);
      }
      copiedTokens.add(monitor.push_token);
    }

    // The whole set the backup would run must fit its check budget.
    const budgetMonitors: BudgetMonitor[] = [
      ...handMade.map((row) => ({
        type: row.type,
        interval_seconds: row.interval_seconds,
        follow_redirects: row.follow_redirects !== 0,
        keyword: hasBodyCheck(row),
        paused: row.paused !== 0,
        paused_until: row.paused_until ?? null,
      })),
      ...payload.monitors.map((monitor) => ({
        type: monitor.type,
        interval_seconds: monitor.interval_seconds,
        follow_redirects: monitor.follow_redirects,
        keyword: hasBodyCheck(monitor),
        paused: monitor.paused,
        paused_until: monitor.paused_until,
      })),
      ...keepExisting.map((row) => ({
        type: row.type,
        interval_seconds: row.interval_seconds,
        follow_redirects: row.follow_redirects !== 0,
        keyword: hasBodyCheck(row),
        paused: row.paused !== 0,
        paused_until: row.paused_until ?? null,
      })),
    ];
    const budget = checkCheckBudget(budgetMonitors, limits);
    if (!budget.ok) {
      const message = budget.message;
      await adapter.batch([
        syncInStatement(adapter, errorState(state, now, { code: "over_budget", message })),
        releaseSyncLockStatement(adapter, lockId),
      ]);
      return refusal(400, "over_budget", message);
    }

    const targetWindows = targetWindowsFor(payload, localIdByMain, copiedWindows, keepLocalIds);
    const allWindows = targetWindows.length + handWindows.length;
    const upcoming = targetWindows.filter((w) => w.payload.mode === "repeating" || (w.payload.ends_at ?? 0) > now).length +
      handWindows.filter((w) => w.mode === "repeating" || (w.endsAt ?? 0) > now).length;
    if (allWindows > MAX_STORED_MAINTENANCE_WINDOWS || upcoming > MAX_MAINTENANCE_WINDOWS) {
      const message = `The backup cannot hold these maintenance windows: at most ${MAX_MAINTENANCE_WINDOWS} active or upcoming and ${MAX_STORED_MAINTENANCE_WINDOWS} stored in all.`;
      await adapter.batch([
        syncInStatement(adapter, errorState(state, now, { code: "over_window_limit", message })),
        releaseSyncLockStatement(adapter, lockId),
      ]);
      return refusal(400, "over_window_limit", message);
    }

    const targetMaintenance = targetWindows.map((target) => asMaintenanceWindow(target, now));
    const context = await readSchedulerContext(adapter);

    const targets: MonitorTarget[] = payload.monitors.map((monitor) => {
      const localId = localIdByMain.get(monitor.id)!;
      const existing = existingByMain.get(monitor.id) ?? null;
      return {
        payload: monitor,
        localId,
        existing,
        channel: channelFields(monitor.alerts, workingStandby),
        desired: desiredPauseFor(monitor, localId, targetMaintenance, now),
      };
    });

    const statements: DbStatement[] = [];
    let changed = false;

    // Delete copies the main no longer has. Hand-made rows never match.
    const wanted = new Set([...payload.monitors.map((monitor) => monitor.id), ...payload.keep.map((entry) => entry.id)]);
    for (const row of copied) {
      if (row.copied_from !== null && !wanted.has(row.copied_from)) {
        statements.push(
          adapter.prepare("DELETE FROM monitors WHERE id = ? AND copied_from IS NOT NULL").bind(row.id),
        );
        changed = true;
      }
    }

    for (const target of targets) {
      const m = target.payload;
      if (target.existing === null) {
        statements.push(insertMonitorStatement(adapter, target, now));
        changed = true;
        continue;
      }
      let current: MonitorRecord = target.existing;
      const configChanged =
        current.name !== m.name ||
        current.type !== m.type ||
        current.interval_seconds !== m.interval_seconds ||
        current.grace_seconds !== m.grace_seconds ||
        current.url !== m.url ||
        current.method !== m.method ||
        current.expected_status !== m.expected_status ||
        current.timeout_ms !== m.timeout_ms ||
        current.latency_threshold_ms !== m.latency_threshold_ms ||
        current.follow_redirects !== (m.follow_redirects ? 1 : 0) ||
        (current.keyword ?? null) !== m.keyword ||
        (current.keyword_inverted ?? 0) !== (m.keyword_inverted ? 1 : 0) ||
        (current.json_path ?? null) !== (m.json_path ?? null) ||
        (current.json_value ?? null) !== (m.json_value ?? null) ||
        current.failures_for_down !== (m.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN) ||
        (current.group_name ?? null) !== m.group ||
        current.push_token !== m.push_token ||
        // Typed here while the copy was off: the main never sends a monitor that has them.
        (current.basic_auth ?? null) !== null ||
        (current.request_headers ?? null) !== null ||
        current.push_limit_per_hour !== m.push_limit_per_hour ||
        current.sync_alerts !== (m.alerts ? 1 : 0) ||
        (current.remind_hours ?? null) !== (m.remind_hours ?? null) ||
        current.copied_from !== m.id ||
        current.notify_type !== target.channel.notify_type ||
        current.notify_service !== target.channel.notify_service ||
        current.notify_ntfy_token !== target.channel.notify_ntfy_token ||
        current.notify_webhook_url !== target.channel.notify_webhook_url ||
        current.notify_telegram_bot_token !== target.channel.notify_telegram_bot_token ||
        current.notify_telegram_chat_id !== target.channel.notify_telegram_chat_id ||
        current.notify_telegram_thread_id !== target.channel.notify_telegram_thread_id ||
        current.notify_telegram_silent !== target.channel.notify_telegram_silent;
      const oldInterval = current.interval_seconds;
      const oldGrace = current.grace_seconds;
      if (configChanged) {
        const nextRev = crypto.randomUUID();
        statements.push(configUpdateStatement(adapter, target, current, now, nextRev));
        if (
          (current.notify_type !== null && target.channel.notify_type === null) ||
          (current.sync_alerts === 0 && m.alerts)
        ) {
          statements.push(clearSentStateStatement(adapter, current.id));
        }
        const resetFailures = checkConfigChanged(current, m) ? 0 : current.fail_count;
        current = {
          ...current,
          name: m.name,
          type: m.type,
          interval_seconds: m.interval_seconds,
          grace_seconds: m.grace_seconds,
          url: m.url,
          method: m.method,
          expected_status: m.expected_status,
          timeout_ms: m.timeout_ms,
          latency_threshold_ms: m.latency_threshold_ms,
          follow_redirects: m.follow_redirects ? 1 : 0,
          basic_auth: null,
          request_headers: null,
          keyword: m.keyword,
          keyword_inverted: m.keyword_inverted ? 1 : 0,
          json_path: m.json_path ?? null,
          json_value: m.json_value ?? null,
          failures_for_down: m.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN,
          group_name: m.group,
          copied_from: m.id,
          sync_alerts: m.alerts ? 1 : 0,
          remind_hours: m.remind_hours ?? null,
          push_token: m.push_token,
          notify_type: target.channel.notify_type,
          notify_service: target.channel.notify_service,
          notify_ntfy_token: target.channel.notify_ntfy_token,
          notify_webhook_url: target.channel.notify_webhook_url,
          notify_telegram_bot_token: target.channel.notify_telegram_bot_token,
          notify_telegram_chat_id: target.channel.notify_telegram_chat_id,
          notify_telegram_thread_id: target.channel.notify_telegram_thread_id,
          notify_telegram_silent: target.channel.notify_telegram_silent,
          push_limit_per_hour: m.push_limit_per_hour,
          fail_count: resetFailures,
          rev: nextRev,
          updated_at: now,
        };
        changed = true;
      }
      if (oldInterval !== m.interval_seconds || oldGrace !== m.grace_seconds) {
        const plan = planOperation(
          { ...current },
          { kind: "reschedule", at: now, interval_seconds: m.interval_seconds, grace_seconds: m.grace_seconds },
          context,
        );
        if (plan.kind === "write") {
          statements.push(...writeStatements(adapter, plan.write));
          current = plan.write.row;
          changed = true;
        }
      }
      const pausedNow = current.paused !== 0;
      const reasonNow = current.pause_reason === "maintenance" ? "maintenance" : "manual";
      const untilNow = current.paused_until ?? null;
      const desired = target.desired;
      let operation: Parameters<typeof planOperation>[1] | null = null;
      if (desired.paused) {
        if (desired.reason === "maintenance") {
          if (!(pausedNow && reasonNow === "maintenance" && untilNow === desired.until)) {
            operation = desired.window !== null
              ? maintenancePause(desired.window, now, true)
              : { kind: "set_paused", paused: true, until: desired.until, at: now, reason: "maintenance" };
          }
        } else if (!(pausedNow && reasonNow === "manual" && untilNow === desired.until)) {
          operation = { kind: "set_paused", paused: true, until: desired.until, at: now, reason: "manual" };
        }
      } else if (pausedNow) {
        operation = { kind: "set_paused", paused: false, at: now };
      }
      if (operation !== null) {
        const plan = planOperation({ ...current }, operation, context);
        if (plan.kind === "write") {
          statements.push(...writeStatements(adapter, plan.write));
          current = plan.write.row;
          changed = true;
        }
      }
    }

    // Maintenance windows: replace only copied windows, keep hand-made ones.
    const targetWindowIds = new Set(targetWindows.map((target) => target.localId));
    for (const window of copiedWindows) {
      if (!targetWindowIds.has(window.id)) {
        statements.push(
          adapter.prepare("DELETE FROM maintenance_windows WHERE id = ? AND copied_from IS NOT NULL").bind(window.id),
        );
        changed = true;
      }
    }
    for (const target of targetWindows) {
      const p = target.payload;
      const existing = target.existing;
      const monitorIdsJson = JSON.stringify(target.mappedIds);
      const weekdaysJson = p.weekdays === null ? null : JSON.stringify(p.weekdays);
      const same =
        existing !== null &&
        existing.name === p.name &&
        sameIds(existing.monitorIds, target.mappedIds) &&
        existing.mode === p.mode &&
        existing.startsAt === p.starts_at &&
        existing.endsAt === p.ends_at &&
        sameNumbers(existing.weekdays, p.weekdays) &&
        localStartOf(existing) === p.local_start &&
        existing.durationSeconds === p.duration_seconds &&
        existing.timezone === p.timezone &&
        existing.earlyEndAt === p.early_end_at &&
        existing.enabled === (p.enabled !== false);
      if (existing === null) {
        statements.push(
          adapter
            .prepare(
              `INSERT INTO maintenance_windows (
                 id, name, monitor_ids, mode, starts_at, ends_at, weekdays, local_start,
                 duration_seconds, timezone, early_end_at, created_at, updated_at, copied_from, enabled
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              target.localId, p.name, monitorIdsJson, p.mode, p.starts_at, p.ends_at, weekdaysJson,
              p.local_start, p.duration_seconds, p.timezone, p.early_end_at, now, now, p.id, p.enabled === false ? 0 : 1,
            ),
        );
        changed = true;
      } else if (!same) {
        statements.push(
          adapter
            .prepare(
              `UPDATE maintenance_windows SET
                 name = ?, monitor_ids = ?, mode = ?, starts_at = ?, ends_at = ?, weekdays = ?,
                 local_start = ?, duration_seconds = ?, timezone = ?, early_end_at = ?, enabled = ?, updated_at = ?
               WHERE id = ? AND copied_from IS NOT NULL`,
            )
            .bind(
              p.name, monitorIdsJson, p.mode, p.starts_at, p.ends_at, weekdaysJson,
              p.local_start, p.duration_seconds, p.timezone, p.early_end_at, p.enabled === false ? 0 : 1, now, target.localId,
            ),
        );
        changed = true;
      }
    }

    const unheardPush = payload.monitors
      .filter((monitor) => monitor.type === "push" && (existingByMain.get(monitor.id)?.own_at ?? null) === null)
      .map((monitor) => monitor.name);

    const missingKeep = payload.keep.filter((entry) => !existingByMain.has(entry.id));
    const skippedOut = [
      ...payload.skipped,
      ...missingKeep.map((entry) => ({ name: entry.name, reason: "unknown" as const })),
    ];
    const next: SyncInState = {
      main_id: payload.main_id,
      allow_empty: false,
      last_attempt_at: now,
      last_success_at: now,
      last_success_fingerprint: payload.fingerprint,
      last_error: null,
      last_copy: {
        monitors: payload.monitors.length,
        windows: targetWindows.length,
        skipped: skippedOut,
        unheard_push: unheardPush,
        keep: payload.keep.map((entry) => ({
          name: entry.name,
          since: entry.since,
          kept: existingByMain.has(entry.id),
        })),
      },
      pending_confirm: null,
      confirmed_awaiting_copy: null,
    };
    statements.push(syncInStatement(adapter, next));
    if (changed) statements.push(markPublicSnapshotDirty(adapter));
    await adapter.batch(statements);

    // A guarded write can lose to a push or check result that landed meanwhile.
    // The copy counts as done only if the rows now hold what was sent; otherwise
    // it is reported as failed and the main tries again a minute later.
    const afterRows = new Map((await listMonitorRows(adapter)).map((row) => [row.id, row]));
    const written =
      targets.every((target) => monitorMatches(afterRows.get(target.localId), target)) &&
      copied.every((row) => wanted.has(row.copied_from ?? "") || !afterRows.has(row.id));
    if (!written) {
      const message = "The copy changed while it was being saved. It will be tried again.";
      await adapter.batch([
        syncInStatement(adapter, errorState(state, now, { code: "conflict", message })),
        releaseSyncLockStatement(adapter, lockId),
      ]);
      return refusal(409, "conflict", message);
    }
    // The main has now decided about every monitor without the routes that are
    // gone, except the copies kept because their name could not be looked up:
    // those are still from before. An origin held earlier concerns only the
    // copies kept ever since: the main has decided about the others in between.
    const routes = options.homeRoutes ?? [];
    const seen = parseHomeRoutesSeen(await readSettingRaw(adapter, HOME_ROUTES_SEEN_KEY));
    const gone = seen.origins.filter((origin) => !routes.includes(origin));
    if (gone.length > 0 || seen.held.length > 0) {
      const held = [
        ...seen.held.map((entry) => ({ ...entry, only: entry.only.filter((id) => keepLocalIds.includes(id)) })),
        { origins: gone, only: keepLocalIds },
      ];
      await writeSetting(adapter, HOME_ROUTES_SEEN_KEY, formatHomeRoutesSeen({ origins: [...routes], held }));
    }
    await releaseSyncLock(adapter, lockId);

    try {
      const reconciled = await reconcileMaintenance(adapter, now, context);
      if (reconciled > 0) await markPublicSnapshotDirty(adapter).run();
    } catch {
      console.warn("settings copy: maintenance pause reconciliation failed; the next tick retries it");
    }
    return {
      status: 200,
      body: {
        ok: true,
        version: 1,
        fingerprint: payload.fingerprint,
        at: now,
        monitors: payload.monitors.length,
        windows: targetWindows.length,
        skipped: skippedOut,
        unheard_push: unheardPush,
        keep: payload.keep.map((entry) => ({
          name: entry.name,
          since: entry.since,
          kept: existingByMain.has(entry.id),
        })),
        changed,
      },
    };
  } catch (error) {
    const message = "The copy could not be saved. The backup kept its last copy.";
    try {
      const state = await readSyncIn(adapter);
      await adapter.batch([
        syncInStatement(adapter, errorState(state, now, { code: "apply_failed", message })),
        releaseSyncLockStatement(adapter, lockId),
      ]);
    } catch {
      await releaseSyncLock(adapter, lockId);
    }
    void error;
    return refusal(500, "apply_failed", message);
  }
}
