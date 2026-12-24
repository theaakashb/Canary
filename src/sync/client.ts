// Sending the settings copy from the main Canary, inside the existing
// scheduler tick. A copy is due when the snapshot changed, once a day, or
// after a failed attempt (at most once a minute). The backup's address is
// the origin of HEARTBEAT_URL, so no second address setting is needed. The
// request carries SYNC_TOKEN in its Authorization header and push tokens in
// its body; neither ever appears in a log, an answer or a stored error.

import type { DbAdapter } from "../db/types.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import { getStandbyFor } from "../api/settings.ts";
import { checkTarget } from "../scheduler/target.ts";
import { checkSyncToken } from "./token.ts";
import { buildSnapshot, payloadOf, type BuiltSnapshot, type ResolveHost, type SyncPayload } from "./snapshot.ts";
import {
  emptySyncOut,
  readSyncIn,
  readSyncOut,
  syncOutStatement,
  type SyncError,
  type SyncOutState,
} from "./state.ts";

/** Send within a minute of a change; retry a failed attempt no sooner than this. */
export const SYNC_RETRY_MS = 60_000;
/** A copy with no change still goes once a day, so the backup's last copy stays fresh. */
export const SYNC_DAILY_MS = 24 * 60 * 60 * 1000;
/** No successful copy for this long makes the main Canary's heartbeat say `degraded`. */
export const SYNC_STALE_MS = 2 * 24 * 60 * 60 * 1000;

export interface SyncOptions {
  token?: string;
  heartbeatUrl?: string;
  fetch: FetchLike;
  now: number;
  timeoutMs: number;
  allowPrivateTargets: boolean;
  resolveHost?: ResolveHost;
  log?: (message: string) => void;
}

export interface PreparedSync {
  /** SYNC_TOKEN is valid on this Canary and this is the main side. */
  configured: boolean;
  due: boolean;
  state: SyncOutState | null;
  mainId: string;
  snapshot?: BuiltSnapshot;
  targetUrl?: string;
  targetError?: SyncError;
}

/** Remove any secret value from a message before it is stored, logged or shown. */
export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== null && secret !== undefined && secret.length > 0) out = out.split(secret).join("[removed]");
  }
  return out;
}

/** Whether this Canary has been without a successful copy for two days. */
export function syncStale(state: SyncOutState | null, now: number): boolean {
  if (state === null) return false;
  const since = state.last_success_at ?? state.first_attempt_at;
  return since !== null && now - since >= SYNC_STALE_MS;
}

function targetFrom(heartbeatUrl: string | undefined, allowPrivateTargets: boolean): { url?: string; origin?: string; error?: SyncError } {
  const raw = heartbeatUrl?.trim() ?? "";
  if (raw === "") {
    return { error: { code: "no_backup_address", message: "Set HEARTBEAT_URL to the backup's address so settings can be copied." } };
  }
  let origin: string;
  try {
    origin = new URL(raw).origin;
  } catch {
    return { error: { code: "bad_backup_address", message: "HEARTBEAT_URL is not a valid address, so settings cannot be copied." } };
  }
  if (origin === "null") {
    return { error: { code: "bad_backup_address", message: "HEARTBEAT_URL is not a valid address, so settings cannot be copied." } };
  }
  const target = checkTarget(`${origin}/api/v1/sync`, allowPrivateTargets);
  if (!target.ok) {
    return { error: { code: "bad_backup_address", message: `The backup address cannot be used: ${target.reason}.` } };
  }
  return { url: target.url.href, origin };
}

/**
 * Read the state and build the snapshot, and decide whether a copy is due.
 * No write and no request happen here.
 */
export async function prepareSync(adapter: DbAdapter, options: SyncOptions): Promise<PreparedSync> {
  const token = checkSyncToken(options.token);
  if (!token.ok) return { configured: false, due: false, state: null, mainId: "" };
  // A backup receives copies; only a Canary that is not a backup sends them.
  if ((await getStandbyFor(adapter)) !== null) {
    return { configured: false, due: false, state: null, mainId: "" };
  }
  const incoming = await readSyncIn(adapter);
  if (incoming.main_id !== null || incoming.pending_confirm !== null) {
    return { configured: false, due: false, state: null, mainId: "" };
  }
  const state = await readSyncOut(adapter);
  const mainId = state?.main_id ?? crypto.randomUUID();
  // A failed attempt waits a minute before the next one: no need to build the
  // snapshot or resolve hostnames meanwhile.
  if (state !== null && state.last_error !== null && options.now - (state.last_attempt_at ?? 0) < SYNC_RETRY_MS) {
    return { configured: true, due: false, state, mainId };
  }
  const target = targetFrom(options.heartbeatUrl, options.allowPrivateTargets);
  const snapshot = await buildSnapshot(adapter, mainId, { resolveHost: options.resolveHost, backupOrigin: target.origin });
  const changed = state?.last_success_fingerprint !== snapshot.fingerprint;
  const daily =
    state?.last_success_at === null || state === null
      ? (state?.last_attempt_at ?? null) === null
      : options.now - state.last_success_at >= SYNC_DAILY_MS;
  const due = changed || daily;
  return { configured: true, due, state, mainId, snapshot, targetUrl: target.url, targetError: target.error };
}

function parseSafeError(body: unknown, status: number): SyncError {
  if (typeof body === "object" && body !== null) {
    const record = body as { error?: unknown; message?: unknown };
    if (typeof record.message === "string" && record.message.length > 0) {
      return {
        code: typeof record.error === "string" ? record.error.slice(0, 80) : `http_${status}`,
        message: record.message.slice(0, 500),
      };
    }
  }
  return { code: `http_${status}`, message: `The backup answered HTTP ${status}.` };
}

function copySummaryFrom(response: Record<string, unknown>, payload: SyncPayload) {
  const unheard = Array.isArray(response.unheard_push)
    ? response.unheard_push.filter((name): name is string => typeof name === "string").map((name) => name.slice(0, 200))
    : [];
  return {
    monitors: typeof response.monitors === "number" ? response.monitors : payload.monitors.length,
    windows: typeof response.windows === "number" ? response.windows : payload.windows.length,
    skipped: payload.skipped,
    unheard_push: unheard,
  };
}

/**
 * Send the prepared copy if it is due, and store what happened. Returns the
 * stored state (or the one read when nothing was due).
 */
export async function runPreparedSync(
  adapter: DbAdapter,
  prepared: PreparedSync,
  options: SyncOptions,
): Promise<SyncOutState | null> {
  if (!prepared.configured || !prepared.due || prepared.snapshot === undefined) return prepared.state;
  const now = options.now;
  const base = prepared.state ?? emptySyncOut(prepared.mainId);
  const firstAttempt = base.first_attempt_at ?? now;
  const failed = async (error: SyncError): Promise<SyncOutState> => {
    const secrets = [options.token];
    const safe = { code: error.code.slice(0, 80), message: redactSecrets(error.message, secrets).slice(0, 500) };
    const next: SyncOutState = {
      ...base,
      first_attempt_at: firstAttempt,
      last_attempt_at: now,
      last_error: safe,
    };
    await syncOutStatement(adapter, next).run();
    options.log?.(`settings copy failed: ${safe.message}`);
    return next;
  };
  if (prepared.targetError !== undefined) {
    // A configuration error (no usable backup address) stays as it is until
    // the address changes: do not write the same row every minute.
    const previous = base.last_error;
    if (previous !== null && previous.code === prepared.targetError.code && previous.message === prepared.targetError.message) {
      return base;
    }
    return failed(prepared.targetError);
  }
  const payload = payloadOf(prepared.snapshot);
  const secrets = [options.token, ...payload.monitors.map((monitor) => monitor.push_token)];
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  try {
    const response = await options.fetch(prepared.targetUrl!, {
      method: "POST",
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
        "user-agent": "Canary uptime monitor",
      },
      body: JSON.stringify(payload),
    });
    let parsedBody: unknown;
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = undefined;
    }
    if (!response.ok) {
      const error = parseSafeError(parsedBody, response.status);
      error.message = redactSecrets(error.message, secrets);
      return await failed(error);
    }
    if (typeof parsedBody !== "object" || parsedBody === null || (parsedBody as { ok?: unknown }).ok !== true) {
      return await failed({ code: "bad_response", message: "The backup gave an answer this Canary does not understand." });
    }
    const record = parsedBody as Record<string, unknown>;
    if (record.version !== 1) {
      return await failed({
        code: "unsupported_version",
        message: "The backup uses a copy format this Canary does not understand. Update this Canary.",
      });
    }
    const next: SyncOutState = {
      ...base,
      first_attempt_at: firstAttempt,
      last_attempt_at: now,
      last_success_at: now,
      last_success_fingerprint: prepared.snapshot.fingerprint,
      last_error: null,
      last_copy: copySummaryFrom(record, payload),
    };
    await syncOutStatement(adapter, next).run();
    return next;
  } catch (error) {
    void error;
    return await failed({
      code: "backup_unreachable",
      message: timedOut ? "The backup did not answer in time." : "The backup could not be reached.",
    });
  } finally {
    clearTimeout(timer);
  }
}
