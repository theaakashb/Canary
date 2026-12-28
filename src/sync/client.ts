// Sending the settings copy from the main Canary, inside the existing
// scheduler tick. A copy is due when the snapshot changed, once a day, or
// after a failed attempt (at most once a minute). The backup's address is
// the origin of HEARTBEAT_URL, so no second address setting is needed. The
// request carries SYNC_TOKEN in its Authorization header and push tokens in
// its body; neither ever appears in a log, an answer or a stored error.

import type { DbAdapter } from "../db/types.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import { withTimeout } from "../alerts/channels.ts";
import { checkSyncToken } from "./token.ts";
import { checkSyncUrl, hasSyncUrl, originOf } from "./url.ts";
import { buildSnapshot, payloadOf, type BuiltSnapshot, type ResolveHost, type SyncPayload } from "./snapshot.ts";
import {
  emptySyncOut,
  parseHomeOrigins,
  parseSyncOut,
  readSyncOut,
  syncOutStatement,
  type SkippedMonitor,
  type SyncError,
  type SyncOutState,
} from "./state.ts";

/** Send within a minute of a change; retry a failed attempt no sooner than this. */
export const SYNC_RETRY_MS = 60_000;
/** Retry a copy whose name lookups are still unknown once an hour. */
export const SYNC_KEEP_RETRY_MS = 3_600_000;
/** A copy with no change still goes once a day, so the backup's last copy stays fresh. */
export const SYNC_DAILY_MS = 24 * 60 * 60 * 1000;
/** No successful copy for this long makes the main Canary's heartbeat say `degraded`. */
export const SYNC_STALE_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Sent with a copy that leaves hidden monitors out for a backup that once
 * refused `on_public_page`. A backup that has been updated since refuses such a
 * copy, which would delete theirs. An older one does not look at headers.
 */
export const HIDDEN_LEFT_OUT_HEADER = "canary-hidden-left-out";

export interface SyncOptions {
  token?: string;
  /** The backup's address on the main Canary; unset means this Canary never sends. */
  syncUrl?: string;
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
}

/** Remove any secret value from a message before it is stored, logged or shown. */
export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== null && secret !== undefined && secret.length > 0) out = out.split(secret).join("[removed]");
  }
  return out;
}

/**
 * Whether this Canary should report `degraded` because of the copy: SYNC_URL
 * is set (even if invalid), a copy has succeeded before, and none has
 * succeeded for 2 days. Without SYNC_URL the copy is off on purpose.
 */
export function syncStale(state: SyncOutState | null, now: number, syncUrl: string | undefined): boolean {
  if (!hasSyncUrl(syncUrl) || state === null || state.last_success_at === null) return false;
  return now - state.last_success_at >= SYNC_STALE_MS;
}

/**
 * Read the state and build the snapshot, and decide whether a copy is due.
 * A Canary sends only when both SYNC_URL and SYNC_TOKEN are set. No request
 * happens here; the only write marks needs_copy while the copy is off or
 * misconfigured.
 */
export async function prepareSync(
  adapter: DbAdapter,
  options: SyncOptions,
  preloadedSyncOut?: string | null,
): Promise<PreparedSync> {
  const state = preloadedSyncOut === undefined ? await readSyncOut(adapter) : parseSyncOut(preloadedSyncOut);
  const mainId = state?.main_id ?? crypto.randomUUID();
  const token = checkSyncToken(options.token);
  const url = checkSyncUrl(options.syncUrl);
  if (!hasSyncUrl(options.syncUrl) || !token.ok || !url.ok) {
    // Copy off or misconfigured: mark that the first copy after it works again
    // must send everything, not trust the last fingerprint. No write while
    // there is no copy state (the feature was never used).
    if (state !== null && !state.needs_copy) {
      const marked = { ...state, needs_copy: true };
      await syncOutStatement(adapter, marked).run();
      return { configured: false, due: false, state: marked, mainId };
    }
    return { configured: false, due: false, state, mainId };
  }
  // A failed attempt waits a minute before the next one: no need to build the
  // snapshot or resolve hostnames meanwhile.
  if (state !== null && state.last_error !== null && options.now - (state.last_attempt_at ?? 0) < SYNC_RETRY_MS) {
    return { configured: true, due: false, state, mainId };
  }
  const heartbeatOrigin = originOf(options.heartbeatUrl);
  const unknownSince = new Map((state?.unknown ?? []).map((entry) => [entry.id, entry.since]));
  const snapshot = await buildSnapshot(adapter, mainId, {
    resolveHost: options.resolveHost,
    backupOrigins: [url.origin, heartbeatOrigin],
    homeRoutes: state?.home_routes,
    portChecks: state?.port_checks,
    reminders: state?.reminders,
    publicChoice: state?.public_choice,
    unknownSince,
    now: options.now,
  });
  const changed = state?.last_success_fingerprint !== snapshot.fingerprint;
  const daily =
    state?.last_success_at === null || state === null
      ? (state?.last_attempt_at ?? null) === null
      : options.now - state.last_success_at >= SYNC_DAILY_MS;
  const failed = state !== null && state.last_error !== null;
  const keepRetry =
    !failed &&
    state !== null &&
    (state.last_copy?.keep.length ?? 0) > 0 &&
    options.now - (state.last_attempt_at ?? 0) >= SYNC_KEEP_RETRY_MS;
  // After any failure (including a failed hourly retry) the next try is a
  // minute later, handled above; hourly only while the sole reason is unknown.
  const due = state?.needs_copy === true || changed || daily || keepRetry || failed;
  return { configured: true, due, state, mainId, snapshot, targetUrl: `${url.origin}/api/v1/sync` };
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

function summarySkipped(value: unknown, fallback: SkippedMonitor[]): SkippedMonitor[] {
  if (!Array.isArray(value)) return fallback;
  const out: SkippedMonitor[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as { name?: unknown; reason?: unknown };
    if (typeof record.name !== "string") continue;
    if (record.reason !== "home" && record.reason !== "self-signed" && record.reason !== "backup" && record.reason !== "unknown") continue;
    out.push({ name: record.name.slice(0, 200), reason: record.reason });
  }
  return out;
}

function copySummaryFrom(response: Record<string, unknown>, payload: SyncPayload, unsent: readonly SkippedMonitor[]) {
  const unheard = Array.isArray(response.unheard_push)
    ? response.unheard_push.filter((name): name is string => typeof name === "string").map((name) => name.slice(0, 200))
    : [];
  const keep: { name: string; since: number; kept: boolean }[] = [];
  if (Array.isArray(response.keep)) {
    for (const entry of response.keep) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as { name?: unknown; since?: unknown; kept?: unknown };
      if (typeof record.name !== "string" || typeof record.since !== "number" || !Number.isFinite(record.since)) continue;
      keep.push({ name: record.name.slice(0, 200), since: record.since, kept: record.kept === true });
    }
  } else {
    for (const entry of payload.keep) keep.push({ name: entry.name, since: entry.since, kept: true });
  }
  return {
    monitors: typeof response.monitors === "number" ? response.monitors : payload.monitors.length,
    windows: typeof response.windows === "number" ? response.windows : payload.windows.length,
    skipped: [...summarySkipped(response.skipped, payload.skipped), ...unsent],
    unheard_push: unheard,
    keep,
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
  const { snapshot } = prepared;
  const now = options.now;
  const base = prepared.state ?? emptySyncOut(prepared.mainId);
  const firstAttempt = base.first_attempt_at ?? now;
  const unknown = snapshot.keep.map((entry) => ({ id: entry.id, name: entry.name, since: entry.since }));
  const failed = async (error: SyncError, known: Pick<SyncOutState, "home_routes" | "port_checks" | "reminders" | "public_choice"> = {}): Promise<SyncOutState> => {
    const secrets = [options.token];
    const safe = { code: error.code.slice(0, 80), message: redactSecrets(error.message, secrets).slice(0, 500) };
    const next: SyncOutState = {
      ...base,
      unknown,
      first_attempt_at: firstAttempt,
      last_attempt_at: now,
      last_error: safe,
      ...known,
    };
    await syncOutStatement(adapter, next).run();
    options.log?.(`settings copy failed: ${safe.message}`);
    return next;
  };
  const payload = payloadOf(snapshot);
  const secrets = [options.token, ...payload.monitors.map((monitor) => monitor.push_token)];
  const answer = await withTimeout({ timeoutMs: options.timeoutMs }, async (signal) => {
    const response = await options.fetch(prepared.targetUrl!, {
      method: "POST",
      redirect: "manual",
      cache: "no-store",
      signal,
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
        "user-agent": "Canary uptime monitor",
        ...(snapshot.unsent.some((entry) => entry.reason === "hidden") ? { [HIDDEN_LEFT_OUT_HEADER]: "1" } : {}),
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
      // A backup that refuses what it was sent and lists no routes has none
      // (any more), also one put back to a version that does not know the
      // field; any other failure says nothing about them. The same goes for
      // port checks and reminders.
      const answer = (parsedBody ?? {}) as { home_routes?: unknown; port_checks?: unknown; reminders?: unknown; public_choice?: unknown };
      const told = answer.home_routes !== undefined || error.code === "invalid_copy" || error.code === "unsupported_field";
      // Only a refusal of this field shows that the backup does not know the choice: a hidden monitor is
      // then left out, which deletes its copy there, so nothing less may lead to that.
      const refused = error.code === "unsupported_field" && /field: on_public_page\b/.test(error.message);
      const publicChoice = answer.public_choice === true ? true : refused ? false : base.public_choice;
      return await failed(error, {
        ...(told ? { home_routes: parseHomeOrigins(answer.home_routes), port_checks: answer.port_checks === true, reminders: answer.reminders === true } : {}),
        public_choice: publicChoice,
      });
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
    if (record.fingerprint !== snapshot.fingerprint) {
      return await failed({ code: "bad_response", message: "The backup gave an answer for a different copy. Try again." });
    }
    const next: SyncOutState = {
      ...base,
      unknown,
      first_attempt_at: firstAttempt,
      last_attempt_at: now,
      last_success_at: now,
      last_success_fingerprint: snapshot.fingerprint,
      last_error: null,
      last_copy: copySummaryFrom(record, payload, snapshot.unsent),
      home_routes: parseHomeOrigins(record.home_routes),
      port_checks: record.port_checks === true,
      reminders: record.reminders === true,
      // An older backup takes a copy without the field and says nothing: a refusal it gave before still counts.
      public_choice: record.public_choice === true ? true : base.public_choice === false ? false : undefined,
      needs_copy: false,
    };
    await syncOutStatement(adapter, next).run();
    return next;
  });
  if ("value" in answer) return answer.value;
  return failed({
    code: "backup_unreachable",
    message: answer.timedOut ? "The backup did not answer in time." : "The backup could not be reached.",
  });
}
