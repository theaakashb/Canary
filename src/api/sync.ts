// Routes for the settings copy: the backup's copy endpoint (authorised by
// SYNC_TOKEN alone, behind the network gate), the admin status both sides
// show, and the backup owner's confirmation for a new or empty main.

import type { Context } from "hono";
import type { DbAdapter } from "../db/types.ts";
import { getStandbyFor } from "./settings.ts";
import { resetPublicStatusCache } from "./public-cache.ts";
import { applySync } from "../sync/apply.ts";
import { HIDDEN_LEFT_OUT_HEADER, syncStale } from "../sync/client.ts";
import { authorizeSyncRequest, checkSyncToken, syncTokenProblemMessage } from "../sync/token.ts";
import { checkSyncUrl, hasSyncUrl, syncUrlProblemMessage } from "../sync/url.ts";
import { copyIsOn } from "../sync/active.ts";
import { homeRouteOrigins } from "../home-routes.ts";
import {
  acquireSyncLock,
  readSyncIn,
  readSyncOut,
  releaseSyncLock,
  releaseSyncLockStatement,
  syncInStatement,
  type SkippedMonitor,
} from "../sync/state.ts";
import type { ApiBindings, ApiEnv } from "./types.ts";

const NO_STORE = { "Cache-Control": "no-store" } as const;

function errorResponse(c: Context<ApiEnv>, status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return c.json({ ok: false, error: code, message }, status as 400, { ...NO_STORE, ...headers });
}

/** POST /api/v1/sync: one settings snapshot from the main Canary. */
export async function syncCopyHandler(c: Context<ApiEnv>, now = Date.now()): Promise<Response> {
  if (hasSyncUrl(c.env.SYNC_URL)) {
    return errorResponse(
      c,
      409,
      "sync_url_set",
      "This Canary has SYNC_URL set, so it sends copies and does not accept them. Remove SYNC_URL here if it should be a backup.",
    );
  }
  const configured = checkSyncToken(c.env.SYNC_TOKEN);
  if (!configured.ok) {
    return errorResponse(c, 503, "sync_disabled", syncTokenProblemMessage(configured.reason, "remote"));
  }
  if (!(await authorizeSyncRequest(c.req.header("authorization"), configured.token))) {
    return errorResponse(c, 401, "unauthorized", "A valid sync token is required", { "WWW-Authenticate": "Bearer" });
  }
  if (c.env.DB === undefined) {
    return errorResponse(c, 503, "database_unavailable", "The database binding is not configured");
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  }
  const homeRoutes = homeRouteOrigins(c.env);
  const result =
    c.req.header(HIDDEN_LEFT_OUT_HEADER) === undefined
      ? await applySync(c.env.DB, body, { target: c.env.TARGET ?? "cloudflare", now, homeRoutes })
      : { status: 409, body: { ok: false, error: "hidden_left_out", message: "This backup can hide monitors now. The next copy, in a minute, brings the hidden ones too." } };
  if (result.status === 200) resetPublicStatusCache();
  // In refusals too, so the main Canary learns why a home monitor no longer fits,
  // and that port checks, `remind_hours` and `on_public_page` do.
  return c.json({ ...result.body, port_checks: true, reminders: true, public_choice: true, ...(homeRoutes.length > 0 ? { home_routes: homeRoutes } : {}) }, result.status as 200, NO_STORE);
}

export interface SyncStatus {
  configured: boolean;
  token_problem: string | null;
  url_problem: string | null;
  /** Whether to show the copy box in Settings at all. */
  show: boolean;
  /** Whether SYNC_URL or SYNC_TOKEN is set on this Canary. */
  has_settings: boolean;
  role: "main" | "backup";
  last_copy_at: number | null;
  last_attempt_at: number | null;
  error: { code: string; message: string } | null;
  pending_confirm: { main_id: string; empty: boolean; at: number } | null;
  skipped: SkippedMonitor[];
  keep: { name: string; since: number; kept: boolean }[];
  unheard_push: string[];
  monitors: number | null;
  windows: number | null;
  stale: boolean;
  /** A sentence when copied monitors that should alert have no channel to use. */
  channel_problem: string | null;
}

/** The copy's state as both dashboards show it. Never contains a secret. */
export async function buildSyncStatus(
  db: DbAdapter,
  env: ApiBindings,
  now: number,
): Promise<SyncStatus> {
  const token = checkSyncToken(env.SYNC_TOKEN);
  const url = checkSyncUrl(env.SYNC_URL);
  const role: "main" | "backup" = hasSyncUrl(env.SYNC_URL) ? "main" : "backup";
  const hasSettings = (env.SYNC_TOKEN?.trim() ?? "") !== "" || hasSyncUrl(env.SYNC_URL);
  const tokenProblem = token.ok ? null : syncTokenProblemMessage(token.reason);
  const urlProblem = role === "main" && !url.ok ? syncUrlProblemMessage(url.reason) : null;
  const configured = token.ok && (role === "backup" || url.ok);
  const [standbyFor, out, incoming, copied] = await Promise.all([
    getStandbyFor(db),
    readSyncOut(db),
    readSyncIn(db),
    db.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>(),
  ]);
  const show = hasSettings || (copied?.n ?? 0) > 0;
  if (role === "backup") {
    const copyOn = copyIsOn(env.SYNC_TOKEN, env.SYNC_URL);
    let channelProblem: string | null = null;
    if (copyOn) {
      const [alerting, standbyChannel] = await Promise.all([
        db.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL AND sync_alerts = 1").first<{ n: number }>(),
        standbyFor === null ? Promise.resolve(null) : db.prepare("SELECT notify_type FROM monitors WHERE id = ?").bind(standbyFor).first<{ notify_type: string | null }>(),
      ]);
      if ((alerting?.n ?? 0) > 0 && (standbyChannel === null || standbyChannel.notify_type === null)) {
        channelProblem = "On the backup, open Settings. Under Backup mode, choose the monitor that watches the main Canary, and give it an alert channel.";
      }
    }
    return {
      configured,
      token_problem: tokenProblem,
      url_problem: null,
      show,
      has_settings: hasSettings,
      role,
      last_copy_at: incoming.last_success_at,
      last_attempt_at: incoming.last_attempt_at,
      error: incoming.last_error,
      pending_confirm: incoming.pending_confirm,
      skipped: incoming.last_copy?.skipped ?? [],
      keep: incoming.last_copy?.keep ?? [],
      unheard_push: incoming.last_copy?.unheard_push ?? [],
      monitors: incoming.last_copy?.monitors ?? null,
      windows: incoming.last_copy?.windows ?? null,
      stale: false,
      channel_problem: channelProblem,
    };
  }
  return {
    configured,
    token_problem: tokenProblem,
    url_problem: urlProblem,
    show,
    has_settings: hasSettings,
    role,
    last_copy_at: out?.last_success_at ?? null,
    last_attempt_at: out?.last_attempt_at ?? null,
    error: out?.last_error ?? null,
    pending_confirm: null,
    skipped: out?.last_copy?.skipped ?? [],
    keep: out?.last_copy?.keep ?? [],
    unheard_push: out?.last_copy?.unheard_push ?? [],
    monitors: out?.last_copy?.monitors ?? null,
    windows: out?.last_copy?.windows ?? null,
    stale: syncStale(out, now, env.SYNC_URL),
    channel_problem: null,
  };
}

/** GET /api/v1/sync (admin): the copy's state on this Canary. */
export async function getSyncStatusHandler(c: Context<ApiEnv>, now = Date.now()): Promise<Response> {
  if (c.env.DB === undefined) {
    return errorResponse(c, 503, "database_unavailable", "The database binding is not configured");
  }
  const status = await buildSyncStatus(c.env.DB, c.env, now);
  return c.json(status, 200, NO_STORE);
}

/** POST /api/v1/sync/confirm (admin): the backup owner accepts a new or empty main. */
export async function confirmSyncHandler(c: Context<ApiEnv>, now = Date.now()): Promise<Response> {
  if (c.env.DB === undefined) {
    return errorResponse(c, 503, "database_unavailable", "The database binding is not configured");
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return errorResponse(c, 400, "invalid_request", "Request body must be a JSON object");
  }
  const fields = body as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (key !== "main_id" && key !== "allow_empty") {
      return errorResponse(c, 400, "invalid_request", `unknown field: ${key}`);
    }
  }
  if (typeof fields.main_id !== "string" || fields.main_id.length === 0 || fields.main_id.length > 128) {
    return errorResponse(c, 400, "invalid_request", "main_id must be the id of the main Canary waiting for confirmation");
  }
  if (fields.allow_empty !== undefined && typeof fields.allow_empty !== "boolean") {
    return errorResponse(c, 400, "invalid_request", "allow_empty must be a boolean");
  }
  const lockId = await acquireSyncLock(c.env.DB, now);
  if (lockId === null) {
    return errorResponse(c, 409, "busy", "A copy is already being applied. Try again shortly.");
  }
  try {
    const state = await readSyncIn(c.env.DB);
    const pending = state.pending_confirm;
    if (pending === null || pending.main_id !== fields.main_id) {
      await releaseSyncLock(c.env.DB, lockId);
      return errorResponse(c, 409, "no_pending_copy", "There is no copy from that main Canary waiting for confirmation.");
    }
    const next = {
      ...state,
      main_id: fields.main_id,
      allow_empty: state.allow_empty || fields.allow_empty === true,
      pending_confirm: null,
      confirmed_awaiting_copy: fields.main_id,
      last_error: null,
    };
    await c.env.DB.batch([syncInStatement(c.env.DB, next), releaseSyncLockStatement(c.env.DB, lockId)]);
    return c.json(await buildSyncStatus(c.env.DB, c.env, now), 200, NO_STORE);
  } catch {
    await releaseSyncLock(c.env.DB, lockId);
    return errorResponse(c, 500, "internal_error", "The confirmation could not be saved.");
  }
}
