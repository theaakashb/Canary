// HTTP routes: the admin API under /api/v1 and the public status endpoint.

import { Hono, type Context, type Next } from "hono";
import type { DbAdapter } from "../db/types.ts";
import { readSchedulerContext } from "../scheduler/last-run.ts";
import {
  commitOperations,
  setMonitorPaused,
  type EngineContext,
  type MonitorRecord,
  type MutationOutcome,
} from "../state/engine.ts";
import {
  SESSION_TTL_SECONDS,
  adminTokenProblemMessage,
  alertServerMarker,
  checkAdminToken,
  clearSessionCookieHeader,
  constantTimeEqual,
  createSessionValue,
  isHttpsRequest,
  parseBearer,
  requireAdmin,
  sessionCookieHeader,
} from "./auth.ts";
import { homeRouteOrigins } from "../home-routes.ts";
import { budgetUsage, checkCheckBudget, limitsFor } from "./limits.ts";
import {
  adminMonitor,
  NO_MAIL,
  budgetMonitors,
  canonicalGroupName,
  checkMonitorBudget,
  deleteMonitorRows,
  getMonitorRow,
  insertMonitorRow,
  isPushTokenInUse,
  listMonitorRows,
  parseCreateBody,
  parseFallbackBody,
  parseGroup,
  parseUpdateBody,
  shownMail,
  storedBudgetMonitor,
  updateMonitorRow,
} from "./monitors.ts";
import { applyBulk, isPauseDuration, MAX_PAUSE_SECONDS, parseBulkBody, resumeOperations } from "./bulk.ts";
import {
  PublicUnavailable,
  markPublicSnapshotDirty,
  publicStatusCache,
  resetPublicStatusCache,
} from "./public-cache.ts";
import {
  getPublicRefreshSeconds,
  getPublicHistoryDays,
  getPublicNotice,
  getPublicTitle,
  setPublicNoticeStatement,
  setPublicTitleStatement,
  setPublicHistoryDaysStatement,
  getStandbyFor,
  getVisibility,
  isVisibility,
  setPublicRefreshSecondsStatement,
  setStandbyForStatement,
  setVisibilityStatement,
  getCanaryUrl,
  setCanaryUrlStatement,
} from "./settings.ts";
import { isPublicRefreshSeconds, type PublicRefreshSeconds } from "../public-refresh.ts";
import { TITLE_MAX_LENGTH } from "../public-title.ts";
import { parseCanaryUrl } from "../canary-url.ts";
import { parseNotice, type PublicNotice } from "../public-notice.ts";
import { historyDaysOf, isPublicHistoryDays } from "../public-history.ts";
import { resetVisibilityCache } from "./visibility.ts";
import {
  deleteMaintenanceWindow,
  endMaintenanceWindowEarly,
  insertMaintenanceWindow,
  maintenanceWindowView,
  missingMonitorIds,
  parseCreateWindowBody,
  parseUpdateWindowBody,
  reconcileMaintenance,
  updateMaintenanceWindow,
} from "./maintenance.ts";
import {
  MAX_MAINTENANCE_WINDOWS,
  MAX_STORED_MAINTENANCE_WINDOWS,
  activeMaintenanceByMonitor,
  activeMaintenanceFor,
  getMaintenanceWindow,
  maintenancePause,
  readMaintenanceWindows,
} from "../state/maintenance.ts";
import type { ApiBindings, ApiEnv } from "./types.ts";
import {
  getMonitorWithDays,
  listMonitorsWithDays,
  monitorHistory,
  monitorUptime,
  type MonitorDays,
} from "./history.ts";
import { AGENT_MAX_PER_DAY, CLOUDFLARE_ALERT_LIMITS, NODE_ALERT_LIMITS } from "../alerts/limits.ts";
import { badgeHeaders, badgeNotFound, badgeSvg, badgeUnknownSvg } from "./badge.ts";
import { changeAgentConfig, newAgentSecret, previewAgentMessage, readAgent, testAgent } from "../alerts/agent.ts";
import { checkTarget } from "../scheduler/target.ts";
import { checkNow } from "../scheduler/check-now.ts";
import { hasBodyCheck } from "../scheduler/keyword.ts";
import { FALLBACK_KEY, parseFallback } from "../alerts/fallback.ts";
import { readSettingRaw, writeSetting } from "../sync/state.ts";
import { readAlertFailures, sendFallbackTest, sendTestAlert, type AlertFailure, type TestAlertResult } from "../alerts/test-alert.ts";
import { confirmSyncHandler, getSyncStatusHandler, syncCopyHandler } from "./sync.ts";
import { copiedAlertsEnabled, copyIsOn } from "../sync/active.ts";

function errorResponse(
  c: Context<ApiEnv>,
  status: number,
  code: string,
  message: string,
): Response {
  return c.json({ error: code, message }, status as 400, { "Cache-Control": "no-store" });
}

/** Copied monitors and windows are read-only only on a backup with the copy on. */
const READ_ONLY_MESSAGE = "Copied from the main Canary. Change it there.";

function copyReadOnly(c: Context<ApiEnv>): boolean {
  return copyIsOn(c.env.SYNC_TOKEN, c.env.SYNC_URL);
}

function readOnly(c: Context<ApiEnv>): Response {
  return errorResponse(c, 403, "read_only", READ_ONLY_MESSAGE);
}

function databaseUnavailable(c: Context<ApiEnv>): Response | null {
  return c.env.DB === undefined
    ? errorResponse(c, 503, "database_unavailable", "The database binding is not configured")
    : null;
}

/** Named on each route, not for every path, so an unknown path stays 404 without a database. */
async function needsDatabase(c: Context<ApiEnv>, next: Next): Promise<Response | void> {
  return databaseUnavailable(c) ?? next();
}

/**
 * Monitors as the admin API shows them, each with its last given-up alert
 * delivery (`alert_failure`, or null): one more read. `days` holds each
 * monitor's 30 days (see history.ts).
 */
async function present(
  c: Context<ApiEnv>,
  rows: readonly MonitorRecord[],
  days: ReadonlyMap<string, MonitorDays>,
): Promise<
  (ReturnType<typeof adminMonitor> &
    MonitorDays & {
      notify_server_mark: string | null;
      alert_failure: AlertFailure | null;
      maintenance: { id: string; name: string; ends_at: number } | null;
    })[]
> {
  const db = c.env.DB!;
  const readOnlyCopies = copyReadOnly(c);
  const now = Date.now();
  const [serverMark, failures, windows] = await Promise.all([
    alertServerMarker(c.env.ADMIN_TOKEN!),
    readAlertFailures(db, rows.map((row) => row.id)),
    readMaintenanceWindows(db),
  ]);
  const active = activeMaintenanceByMonitor(
    windows,
    rows.map((row) => row.id),
    now,
  );
  return Promise.all(rows.map(async (row) => {
    const window = active.get(row.id);
    const monitor = adminMonitor(row);
    // While the copy is on, a copied monitor with sync_alerts 0 has no channel,
    // as delivery treats it; with the copy off its stored channel is used.
    if (!copiedAlertsEnabled(row, readOnlyCopies)) {
      monitor.notify_type = null;
      monitor.notify_webhook_url_set = false;
      monitor.notify_ntfy_token_set = false;
      monitor.notify_gotify_token_set = false;
      Object.assign(monitor, NO_MAIL);
      monitor.notify_telegram_bot_token_set = false;
      monitor.notify_telegram_chat_id = null;
      monitor.notify_telegram_thread_id = null;
      monitor.notify_telegram_silent = false;
    }
    return {
      ...monitor,
      notify_server_mark: monitor.notify_type === null ? null : await serverMark(row),
      read_only: row.copied_from !== null && readOnlyCopies,
      ...(days.get(row.id) ?? { days_start: 0, days: [], uptime_30d: null }),
      alert_failure: failures.get(row.id) ?? null,
      maintenance: window === undefined ? null : { id: window.windowId, name: window.name, ends_at: window.endsAt },
    };
  }));
}

/** Every monitor as the admin API shows it. */
async function presentAll(c: Context<ApiEnv>) {
  const { rows, days } = await listMonitorsWithDays(c.env.DB!, Date.now());
  return present(c, rows, days);
}

/** One monitor as the admin API shows it, read again; null when it is gone. */
async function presentOne(c: Context<ApiEnv>, id: string) {
  const found = await getMonitorWithDays(c.env.DB!, id, Date.now());
  if (found === null) return null;
  return (await present(c, [found.row], new Map([[id, found.days]])))[0];
}

async function readJsonBody(c: Context<ApiEnv>): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

/**
 * Pause or resume through the engine, but a monitor under an active
 * maintenance window stays paused for maintenance instead of resuming: a
 * manual resume clears a manual pause and takes effect when the window ends.
 */
async function setPausedRespectingMaintenance(
  db: NonNullable<ApiBindings["DB"]>,
  monitorId: string,
  paused: boolean,
  now: number,
  context: EngineContext,
): Promise<MutationOutcome> {
  if (paused) return setMonitorPaused(db, monitorId, true, now, context);
  const active = activeMaintenanceFor(await readMaintenanceWindows(db), monitorId, now);
  if (active !== null) {
    // An explicit resume replaces a manual pause with the window's pause.
    const [outcome] = await commitOperations(
      db,
      [{ monitorId, operation: maintenancePause(active, now, true) }],
      context,
    );
    return outcome;
  }
  return setMonitorPaused(db, monitorId, false, now, context);
}

type PauseChange = { ok: true } | { ok: false; status: number; code: string; message: string };

/**
 * The one path for pausing and resuming one monitor, from the pause and
 * resume routes and from `PATCH {"paused": ...}`: the budget check, then the
 * engine. A monitor under maintenance counts towards the budget, because it
 * comes back by itself, so a resume inside a window is checked like any other.
 */
async function changePause(
  db: NonNullable<ApiBindings["DB"]>,
  limits: ReturnType<typeof limitsFor>,
  row: MonitorRecord,
  paused: boolean,
  until: number | null,
  now: number,
  context: EngineContext,
): Promise<PauseChange> {
  const needsBudget = paused ? row.paused !== 0 && row.paused_until === null && until !== null : row.paused !== 0;
  if (needsBudget) {
    const budgetError = await checkMonitorBudget(
      db,
      limits,
      row.id,
      {
        type: row.type,
        interval_seconds: row.interval_seconds,
        follow_redirects: row.follow_redirects,
        keyword: hasBodyCheck(row),
        paused,
        paused_until: paused ? until : null,
      },
      storedBudgetMonitor(row),
    );
    if (budgetError !== null) return { ok: false, status: 400, code: "over_budget", message: budgetError };
  }
  const outcome = paused
    ? await setMonitorPaused(db, row.id, true, now, context, until)
    : await setPausedRespectingMaintenance(db, row.id, false, now, context);
  if (outcome.ok) return { ok: true };
  if (outcome.reason === "not_found") return { ok: false, status: 404, code: "not_found", message: "monitor not found" };
  if (outcome.reason === "conflict") {
    return { ok: false, status: 503, code: "conflict", message: "monitor was changed concurrently; try again" };
  }
  return { ok: false, status: 400, code: "invalid_request", message: outcome.message ?? "invalid request" };
}

// ------------------------------------------------------------------ session

async function signIn(c: Context<ApiEnv>): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const configured = checkAdminToken(c.env.ADMIN_TOKEN);
  if (!configured.ok) {
    return errorResponse(c, 503, "admin_disabled", adminTokenProblemMessage(configured.reason));
  }
  let submitted = parseBearer(c.req.header("authorization"));
  if (submitted === null) {
    const body = await readJsonBody(c);
    if (body.ok && typeof body.value === "object" && body.value !== null) {
      const token = (body.value as Record<string, unknown>).token;
      if (typeof token === "string") submitted = token;
    }
  }
  if (submitted === null || !(await constantTimeEqual(submitted, configured.token))) {
    return c.json(
      { error: "unauthorized", message: "A valid admin token is required" },
      401,
      { "Cache-Control": "no-store", "WWW-Authenticate": "Bearer" },
    );
  }
  const expiresAt = Date.now() + SESSION_TTL_SECONDS * 1000;
  const value = await createSessionValue(expiresAt, configured.token);
  return c.json(
    { expires_at: expiresAt },
    200,
    {
      "Cache-Control": "no-store",
      "Set-Cookie": sessionCookieHeader(value, SESSION_TTL_SECONDS, isHttpsRequest(c.req.raw)),
    },
  );
}

function signOut(c: Context<ApiEnv>): Response {
  return c.body(null, 204, {
    "Cache-Control": "no-store",
    "Set-Cookie": clearSessionCookieHeader(isHttpsRequest(c.req.raw)),
  });
}

// ----------------------------------------------------------------- settings

async function getSettings(c: Context<ApiEnv>): Promise<Response> {
  return settingsAnswer(c, c.env.DB!);
}

async function patchSettings(c: Context<ApiEnv>): Promise<Response> {
  const body = await readJsonBody(c);
  if (!body.ok) return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
    return errorResponse(c, 400, "invalid_request", "Request body must be a JSON object");
  }
  const fields = body.value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (key !== "visibility" && key !== "standby_for" && key !== "public_refresh_seconds" && key !== "public_history_days" && key !== "public_title" && key !== "public_notice" && key !== "canary_url") {
      return errorResponse(c, 400, "invalid_request", `unknown field: ${key}`);
    }
  }
  if (Object.keys(fields).length === 0) {
    return errorResponse(c, 400, "invalid_request", "give visibility, standby_for, public_refresh_seconds, public_history_days, public_title, public_notice or canary_url");
  }
  if ("visibility" in fields && !isVisibility(fields.visibility)) {
    return errorResponse(c, 400, "invalid_request", "visibility must be 'off', 'status' or 'details'");
  }
  if ("public_refresh_seconds" in fields && !isPublicRefreshSeconds(fields.public_refresh_seconds)) {
    return errorResponse(c, 400, "invalid_request", "public_refresh_seconds must be 60, 300 or 900");
  }
  if ("public_history_days" in fields && fields.public_history_days !== null && !isPublicHistoryDays(fields.public_history_days)) {
    return errorResponse(c, 400, "invalid_request", "public_history_days must be 7, 30, 90 or null");
  }
  const title = parseGroup(fields.public_title ?? null, "public_title", TITLE_MAX_LENGTH);
  if (!title.ok) return errorResponse(c, 400, "invalid_request", title.message);
  let notice: PublicNotice | null = null;
  if ("public_notice" in fields && fields.public_notice !== null) {
    const parsed = parseNotice(fields.public_notice);
    if (typeof parsed === "string") return errorResponse(c, 400, "invalid_request", parsed);
    if (parsed.ends_at !== null && parsed.ends_at <= Date.now()) {
      return errorResponse(c, 400, "invalid_request", "public_notice.ends_at must be in the future");
    }
    notice = parsed;
  }
  let canaryUrl: string | null = null;
  if ("canary_url" in fields && fields.canary_url !== null && fields.canary_url !== "") {
    const parsed = typeof fields.canary_url === "string" ? parseCanaryUrl(fields.canary_url) : { problem: "must be text or null" };
    if ("problem" in parsed) return errorResponse(c, 400, "invalid_request", `canary_url ${parsed.problem}`);
    canaryUrl = parsed.url;
  }
  const db = c.env.DB!;
  const statements = [];
  if ("standby_for" in fields) {
    const id = fields.standby_for;
    if (id !== null) {
      // Checked now; at sending time a monitor that is gone, paused or no
      // longer a push monitor makes this Canary send everything.
      const monitor = typeof id === "string" ? await getMonitorRow(db, id) : null;
      if (monitor === null || monitor.type !== "push") {
        return errorResponse(c, 400, "invalid_request", "standby_for must be the id of a push monitor, or null");
      }
    }
    statements.push(setStandbyForStatement(db, id as string | null));
  }
  const nextVisibility = isVisibility(fields.visibility) ? fields.visibility : undefined;
  const nextRefresh: PublicRefreshSeconds | undefined = isPublicRefreshSeconds(fields.public_refresh_seconds)
    ? fields.public_refresh_seconds
    : undefined;
  if (nextVisibility !== undefined) {
    statements.push(setVisibilityStatement(db, nextVisibility));
  }
  if (nextRefresh !== undefined) {
    statements.push(setPublicRefreshSecondsStatement(db, nextRefresh));
  }
  const historyGiven = "public_history_days" in fields;
  if (historyGiven) statements.push(setPublicHistoryDaysStatement(db, historyDaysOf(fields.public_history_days)));
  const titleGiven = "public_title" in fields;
  if (titleGiven) statements.push(setPublicTitleStatement(db, title.value));
  const noticeGiven = "public_notice" in fields;
  if (noticeGiven) statements.push(setPublicNoticeStatement(db, notice));
  if ("canary_url" in fields) statements.push(setCanaryUrlStatement(db, canaryUrl));
  const publicChanged = nextVisibility !== undefined || nextRefresh !== undefined || historyGiven || titleGiven || noticeGiven;
  if (publicChanged) {
    // The visibility and refresh setting and the stored public snapshot's copies
    // change together, so a new level or timing applies to the next public request.
    statements.push(markPublicSnapshotDirty(db, nextVisibility, nextRefresh));
  }
  await db.batch(statements);
  if (nextVisibility !== undefined) resetVisibilityCache();
  if (publicChanged) resetPublicStatusCache();
  return settingsAnswer(c, db);
}

async function settingsAnswer(c: Context<ApiEnv>, db: DbAdapter): Promise<Response> {
  const [visibility, standbyFor, refreshSeconds, historyDays, title, notice, canaryUrl] = await Promise.all([
    getVisibility(db),
    getStandbyFor(db),
    getPublicRefreshSeconds(db),
    getPublicHistoryDays(db),
    getPublicTitle(db),
    getPublicNotice(db),
    getCanaryUrl(db),
  ]);
  return c.json(
    { visibility, standby_for: standbyFor, public_refresh_seconds: refreshSeconds, public_history_days: historyDays, public_title: title, public_notice: notice, canary_url: canaryUrl },
    200,
    { "Cache-Control": "no-store" },
  );
}

// -------------------------------------------------------------------- agent

/** The agent's settings and its last answer. Never the secret, and of the address only its origin. */
async function getAgent(c: Context<ApiEnv>): Promise<Response> {
  const { config, last } = await readAgent(c.env.DB!);
  return c.json(
    {
      enabled: config.enabled,
      url_origin: config.url === null ? null : new URL(config.url).origin,
      secret_set: config.secret !== null,
      daily_limit: config.daily_limit,
      last,
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

async function patchAgent(c: Context<ApiEnv>): Promise<Response> {
  const body = await readJsonBody(c);
  if (!body.ok) return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
    return errorResponse(c, 400, "invalid_request", "Request body must be a JSON object");
  }
  const fields = body.value as Record<string, unknown>;
  const unknown = Object.keys(fields).find((key) => key !== "url" && key !== "enabled" && key !== "daily_limit");
  if (unknown !== undefined) return errorResponse(c, 400, "invalid_request", `unknown field: ${unknown}`);
  const { url, enabled, daily_limit: dailyLimit } = fields;
  if (url === undefined && enabled === undefined && dailyLimit === undefined) {
    return errorResponse(c, 400, "invalid_request", "give url, enabled or daily_limit");
  }
  let address: string | null | undefined;
  if (typeof url === "string" && url.length <= 2048) {
    const target = checkTarget(url, c.env.TARGET === "node");
    if (!target.ok) return errorResponse(c, 400, "invalid_request", `url is refused: ${target.reason}`);
    address = target.url.href;
  } else if (url === null || url === undefined) address = url;
  else return errorResponse(c, 400, "invalid_request", "url must be a string of at most 2048 characters, or null");
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return errorResponse(c, 400, "invalid_request", "enabled must be true or false");
  }
  if (
    dailyLimit !== undefined &&
    (typeof dailyLimit !== "number" || !Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > AGENT_MAX_PER_DAY)
  ) {
    return errorResponse(c, 400, "invalid_request", `daily_limit must be an integer between 1 and ${AGENT_MAX_PER_DAY}`);
  }
  const outcome = await changeAgentConfig(c.env.DB!, (config) => {
    // Without an address there is nothing to share the secret with: forget both.
    const base = address === null ? { ...config, url: null, secret: null, enabled: false } : config;
    const next = {
      ...base,
      url: address === undefined ? base.url : address,
      enabled: enabled ?? base.enabled,
      daily_limit: dailyLimit ?? base.daily_limit,
    };
    return next.enabled && (next.url === null || next.secret === null) ? null : next;
  });
  if (outcome === "refused") {
    return errorResponse(c, 400, "invalid_request", "set the agent's address and create a secret before switching it on");
  }
  if (outcome === "conflict") return errorResponse(c, 503, "conflict", "the agent settings were changed concurrently; try again");
  return getAgent(c);
}

/** Make a new shared secret and return it, this once. It replaces the old one at once. */
async function createAgentSecret(c: Context<ApiEnv>): Promise<Response> {
  const secret = newAgentSecret();
  const outcome = await changeAgentConfig(c.env.DB!, (config) => ({ ...config, secret }));
  if (outcome !== "ok") return errorResponse(c, 503, "conflict", "the agent settings were changed concurrently; try again");
  return c.json({ secret }, 201, { "Cache-Control": "no-store" });
}

/** The message for one monitor, as the agent would get it. */
async function previewAgent(c: Context<ApiEnv>): Promise<Response> {
  const message = await previewAgentMessage(c.env.DB!, c.req.query("monitor_id") ?? "", Date.now());
  if (message === null) return errorResponse(c, 404, "not_found", "monitor not found");
  return c.json(message, 200, { "Cache-Control": "no-store" });
}

async function sendAgentTest(c: Context<ApiEnv>): Promise<Response> {
  const body = await readJsonBody(c);
  if (!body.ok) return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  const id = (body.value as Record<string, unknown> | null)?.monitor_id;
  if (typeof id !== "string") return errorResponse(c, 400, "invalid_request", "give monitor_id");
  const limits = c.env.TARGET === "node" ? NODE_ALERT_LIMITS : CLOUDFLARE_ALERT_LIMITS;
  const result = await testAgent(c.env.DB!, id, {
    fetch: (input, init) => fetch(input, init),
    now: Date.now(),
    timeoutMs: limits.timeoutMs,
    allowPrivateTargets: limits.allowPrivateTargets,
    signal: c.req.raw.signal,
  });
  if (result.ok) return c.json({ ok: true }, 200, { "Cache-Control": "no-store" });
  if ("retryAfterSeconds" in result) {
    return c.json({ error: result.reason, message: result.error }, 429, {
      "Cache-Control": "no-store",
      "Retry-After": String(result.retryAfterSeconds),
    });
  }
  if (result.reason === "not_found") return errorResponse(c, 404, "not_found", result.error);
  if (result.reason === "failed") return errorResponse(c, 502, "delivery_failed", result.error);
  if (result.reason === "conflict") return errorResponse(c, 503, "conflict", result.error);
  return errorResponse(c, 409, "not_configured", result.error);
}

// ----------------------------------------------------------- fallback email

/** Null when it is off. Never the password. */
async function getFallback(c: Context<ApiEnv>): Promise<Response> {
  const stored = parseFallback(await readSettingRaw(c.env.DB!, FALLBACK_KEY));
  return c.json({ email: stored === null ? null : shownMail(stored.url, stored.token) }, 200, { "Cache-Control": "no-store" });
}

async function patchFallback(c: Context<ApiEnv>): Promise<Response> {
  const body = await readJsonBody(c);
  if (!body.ok) return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  const db = c.env.DB!;
  const parsed = parseFallbackBody(body.value, parseFallback(await readSettingRaw(db, FALLBACK_KEY)), limitsFor(c.env.TARGET ?? "cloudflare"));
  if (!parsed.ok) return errorResponse(c, 400, "invalid_request", parsed.message);
  await writeSetting(db, FALLBACK_KEY, JSON.stringify(parsed.value));
  return getFallback(c);
}

/** Switch it off and forget its settings, the password included. */
async function deleteFallback(c: Context<ApiEnv>): Promise<Response> {
  await c.env.DB!.prepare("DELETE FROM settings WHERE key = ?").bind(FALLBACK_KEY).run();
  return c.body(null, 204, { "Cache-Control": "no-store" });
}

async function testFallback(c: Context<ApiEnv>): Promise<Response> {
  const limits = c.env.TARGET === "node" ? NODE_ALERT_LIMITS : CLOUDFLARE_ALERT_LIMITS;
  return testAnswer(c, await sendFallbackTest(c.env.DB!, { limits, connectMail: c.env.CONNECT_MAIL, signal: c.req.raw.signal }));
}

// ----------------------------------------------------------------- monitors

async function listMonitors(c: Context<ApiEnv>): Promise<Response> {
  return c.json({ monitors: await presentAll(c) }, 200, { "Cache-Control": "no-store" });
}

async function getMonitor(c: Context<ApiEnv>): Promise<Response> {
  const monitor = await presentOne(c, c.req.param("id") ?? "");
  if (monitor === null) return errorResponse(c, 404, "not_found", "monitor not found");
  return c.json(monitor, 200, { "Cache-Control": "no-store" });
}

/** Uptime over 24 hours, 7 and 30 days, and the latest state changes. */
async function getMonitorUptime(c: Context<ApiEnv>): Promise<Response> {
  const answer = await monitorUptime(c.env.DB!, c.req.param("id") ?? "", Date.now());
  if (answer === null) return errorResponse(c, 404, "not_found", "monitor not found");
  return c.json(answer, 200, { "Cache-Control": "no-store" });
}

/** Hourly bars for 7 days and daily bars for a year. */
async function getMonitorHistory(c: Context<ApiEnv>): Promise<Response> {
  const answer = await monitorHistory(c.env.DB!, c.req.param("id") ?? "", Date.now());
  if (answer === null) return errorResponse(c, 404, "not_found", "monitor not found");
  return c.json(answer, 200, { "Cache-Control": "no-store" });
}

/**
 * The installation's facts and limits, for Settings and the form hints. Says
 * whether the self-heartbeat is configured, never its URL.
 */
async function getInstallation(c: Context<ApiEnv>): Promise<Response> {
  const limits = limitsFor(c.env.TARGET ?? "cloudflare");
  const used = budgetUsage(await budgetMonitors(c.env.DB!, null));
  const homeOrigins = homeRouteOrigins(c.env);
  return c.json(
    {
      platform: limits.target,
      min_interval_seconds: limits.minIntervalSeconds,
      max_timeout_ms: limits.maxTimeoutMs,
      max_push_limit_per_hour: limits.maxPushLimitPerHour,
      web_checks_per_minute: { used: used.pull, allowed: limits.maxPullPerMinute },
      results_per_minute: { used: used.total, allowed: limits.maxTotalPerMinute },
      keyword_checks_per_minute: { used: used.keyword, allowed: limits.maxKeywordPerMinute },
      keyword_body_limit_bytes: limits.keywordBodyLimitBytes,
      unverified_certificates: limits.target === "node",
      ...(homeOrigins.length > 0 ? { home_routes: homeOrigins } : {}),
      heartbeat_configured: typeof c.env.HEARTBEAT_URL === "string" && c.env.HEARTBEAT_URL.trim() !== "",
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

async function createMonitor(c: Context<ApiEnv>): Promise<Response> {
  const db = c.env.DB!;
  const limits = limitsFor(c.env.TARGET ?? "cloudflare");
  const body = await readJsonBody(c);
  if (!body.ok) return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  const parsed = parseCreateBody(body.value, limits);
  if (!parsed.ok) return errorResponse(c, 400, "invalid_request", parsed.message);
  const pushToken = parsed.value.push_token;
  if (pushToken !== null && (await isPushTokenInUse(db, pushToken))) {
    return errorResponse(c, 409, "push_token_in_use", "push_token is already in use");
  }
  const budgetError = await checkMonitorBudget(
    db,
    limits,
    null,
    {
      type: parsed.value.type,
      interval_seconds: parsed.value.interval_seconds,
      follow_redirects: parsed.value.follow_redirects,
      keyword: hasBodyCheck(parsed.value),
      paused: false,
    },
    null,
  );
  if (budgetError !== null) return errorResponse(c, 400, "over_budget", budgetError);
  const config = { ...parsed.value, group_name: await canonicalGroupName(db, parsed.value.group_name, []) };
  let id: string;
  try {
    id = await insertMonitorRow(db, config, Date.now());
  } catch (error) {
    // Two creates with the same token can both pass the check above; the
    // UNIQUE constraint on push_token decides, and the loser gets the same
    // answer without learning which monitor holds it.
    if (pushToken !== null && isUniquePushTokenError(error)) {
      return errorResponse(c, 409, "push_token_in_use", "push_token is already in use");
    }
    throw error;
  }
  const created = await presentOne(c, id);
  if (created === null) return errorResponse(c, 500, "internal_error", "monitor was not created");
  return c.json(created, 201, { "Cache-Control": "no-store" });
}

function isUniquePushTokenError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique/i.test(message) && /push_token/i.test(message);
}

async function updateMonitor(c: Context<ApiEnv>): Promise<Response> {
  const db = c.env.DB!;
  const id = c.req.param("id") ?? "";
  const limits = limitsFor(c.env.TARGET ?? "cloudflare");
  const body = await readJsonBody(c);
  if (!body.ok) return errorResponse(c, 400, "invalid_json", "Request body must be JSON");

  const context = await readSchedulerContext(db);
  const typedFor = (body.value as { secrets_server_mark?: unknown } | null)?.secrets_server_mark;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await getMonitorRow(db, id);
    if (row === null) return errorResponse(c, 404, "not_found", "monitor not found");
    if (row.copied_from !== null && copyReadOnly(c)) return readOnly(c);
    // The write below is guarded by this row's rev, so a later move is checked again.
    if (typedFor !== undefined && typedFor !== (await (await alertServerMarker(c.env.ADMIN_TOKEN!))(row))) {
      return errorResponse(c, 400, "invalid_request", "secrets_server_mark is not the mark of the monitor's alert server, so the token was not saved");
    }
    const parsed = parseUpdateBody(body.value, row, limits);
    if (!parsed.ok) return errorResponse(c, 400, "invalid_request", parsed.message);
    const { config, changed, paused } = parsed.value;
    if (Object.prototype.hasOwnProperty.call(body.value, "group")) {
      config.group_name = await canonicalGroupName(db, config.group_name, [id]);
    }
    const effectivePaused = paused ?? row.paused !== 0;
    // An existing timed pause keeps counting towards the budget; a new pause
    // from this request is open-ended unless the pause route set an end time.
    const pausedUntil =
      paused === undefined || paused === (row.paused !== 0) ? (row.paused_until ?? null) : null;
    const budgetError = await checkMonitorBudget(
      db,
      limits,
      id,
      {
        type: row.type,
        interval_seconds: config.interval_seconds,
        follow_redirects: config.follow_redirects,
        keyword: hasBodyCheck(config),
        paused: effectivePaused,
        paused_until: effectivePaused ? pausedUntil : null,
      },
      storedBudgetMonitor(row),
    );
    if (budgetError !== null) return errorResponse(c, 400, "over_budget", budgetError);

    let current = row;
    if (changed) {
      const written = await updateMonitorRow(db, row, config, Date.now(), context);
      if (!written) continue;
      const reread = await getMonitorRow(db, id);
      if (reread === null) return errorResponse(c, 404, "not_found", "monitor not found");
      current = reread;
    }
    // `paused: true` is a manual pause, also over a window's pause; `false`
    // resumes as the resume route does.
    const manuallyPaused = current.paused !== 0 && current.pause_reason !== "maintenance";
    if (paused !== undefined && (paused ? !manuallyPaused : current.paused !== 0)) {
      const change = await changePause(db, limits, current, paused, null, Date.now(), context);
      if (!change.ok) {
        if (change.code === "conflict") continue;
        return errorResponse(c, change.status, change.code, change.message);
      }
    }
    const final = await presentOne(c, id);
    if (final === null) return errorResponse(c, 404, "not_found", "monitor not found");
    return c.json(final, 200, { "Cache-Control": "no-store" });
  }
  return errorResponse(c, 503, "conflict", "monitor was changed concurrently; try again");
}

async function removeMonitor(c: Context<ApiEnv>): Promise<Response> {
  const id = c.req.param("id") ?? "";
  const row = await getMonitorRow(c.env.DB!, id);
  if (row === null) return errorResponse(c, 404, "not_found", "monitor not found");
  if (row.copied_from !== null && copyReadOnly(c)) return readOnly(c);
  const deleted = await deleteMonitorRows(c.env.DB!, [id]);
  if (!deleted) return errorResponse(c, 404, "not_found", "monitor not found");
  return c.body(null, 204, { "Cache-Control": "no-store" });
}

/**
 * Send a test alert through the monitor's stored channel. Rate limited per
 * monitor; one subrequest of this request at most; the answer names the
 * error, never the bot token or the webhook URL.
 */
async function testAlert(c: Context<ApiEnv>): Promise<Response> {
  const limits = c.env.TARGET === "node" ? NODE_ALERT_LIMITS : CLOUDFLARE_ALERT_LIMITS;
  return testAnswer(c, await sendTestAlert(c.env.DB!, c.req.param("id") ?? "", { limits, connectMail: c.env.CONNECT_MAIL, signal: c.req.raw.signal }));
}

function testAnswer(c: Context<ApiEnv>, result: TestAlertResult): Response {
  if (result.ok) return c.json({ ok: true }, 200, { "Cache-Control": "no-store" });
  if (result.reason === "not_found") return errorResponse(c, 404, "not_found", "monitor not found");
  if (result.reason === "rate_limited") {
    return c.json({ error: "rate_limited", message: result.error }, 429, {
      "Cache-Control": "no-store",
      "Retry-After": String(result.retryAfterSeconds),
    });
  }
  if (result.reason === "failed") return errorResponse(c, 502, "delivery_failed", result.error);
  return errorResponse(c, 409, result.reason, result.error);
}

/** Check one pull monitor now; answers what came back and the monitor as the check left it. */
async function checkMonitorNow(c: Context<ApiEnv>): Promise<Response> {
  const id = c.req.param("id") ?? "";
  const row = await getMonitorRow(c.env.DB!, id);
  if (row === null) return errorResponse(c, 404, "not_found", "monitor not found");
  if (row.type !== "pull") return errorResponse(c, 400, "invalid_request", "a push monitor has no check to run");
  // A window that has begun counts from now, also before a tick has paused its monitors.
  if (row.paused !== 0 || activeMaintenanceFor(await readMaintenanceWindows(c.env.DB!), id, Date.now()) !== null) {
    return errorResponse(c, 409, "paused", "the monitor is paused");
  }
  const tools = await c.env.CHECK_TOOLS?.();
  if (tools === undefined) return errorResponse(c, 503, "unavailable", "this server cannot run checks");
  const at = Date.now();
  const checked = await checkNow(c.env.DB!, row, { ...tools, signal: c.req.raw.signal, copyOn: copyReadOnly(c) });
  const found = await getMonitorWithDays(c.env.DB!, id, Date.now());
  if (found === null) return errorResponse(c, 404, "not_found", "monitor not found");
  const [monitor] = await present(c, [found.row], new Map([[id, found.days]]));
  // Changed meanwhile, for example its address: the result says nothing about the monitor in this answer.
  const { status, message, latencyMs } = (checked?.rev === found.row.rev ? checked?.result : null) ?? {};
  const result = status === undefined ? null : { at, status, message, latency_ms: latencyMs };
  return c.json({ result, monitor }, 200, { "Cache-Control": "no-store" });
}

type PauseRequest = { ok: true; durationSeconds: number | null } | { ok: false; response: Response };

/** An optional JSON body `{ "duration_seconds": n }`; no body means open-ended. */
async function parsePauseRequest(c: Context<ApiEnv>): Promise<PauseRequest> {
  const text = await c.req.text();
  if (text.trim() === "") return { ok: true, durationSeconds: null };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, response: errorResponse(c, 400, "invalid_json", "Request body must be JSON") };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      ok: false,
      response: errorResponse(c, 400, "invalid_request", "Request body must be a JSON object"),
    };
  }
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (key !== "duration_seconds") {
      return { ok: false, response: errorResponse(c, 400, "invalid_request", `unknown field: ${key}`) };
    }
  }
  const duration = fields.duration_seconds;
  if (duration === undefined || duration === null) return { ok: true, durationSeconds: null };
  if (!isPauseDuration(duration)) {
    return {
      ok: false,
      response: errorResponse(
        c,
        400,
        "invalid_request",
        `duration_seconds must be an integer between 1 and ${MAX_PAUSE_SECONDS}`,
      ),
    };
  }
  return { ok: true, durationSeconds: duration };
}

async function setPaused(c: Context<ApiEnv>, paused: boolean): Promise<Response> {
  const db = c.env.DB!;
  const id = c.req.param("id") ?? "";
  const row = await getMonitorRow(db, id);
  if (row === null) return errorResponse(c, 404, "not_found", "monitor not found");
  if (row.copied_from !== null && copyReadOnly(c)) return readOnly(c);
  let until: number | null = null;
  const now = Date.now();
  if (paused) {
    const parsed = await parsePauseRequest(c);
    if (!parsed.ok) return parsed.response;
    until = parsed.durationSeconds === null ? null : now + parsed.durationSeconds * 1000;
  }
  const limits = limitsFor(c.env.TARGET ?? "cloudflare");
  const change = await changePause(db, limits, row, paused, until, now, await readSchedulerContext(db));
  if (!change.ok) return errorResponse(c, change.status, change.code, change.message);
  const updated = await presentOne(c, id);
  if (updated === null) return errorResponse(c, 404, "not_found", "monitor not found");
  return c.json(updated, 200, { "Cache-Control": "no-store" });
}

async function pauseAllMonitors(c: Context<ApiEnv>): Promise<Response> {
  const db = c.env.DB!;
  const parsed = await parsePauseRequest(c);
  if (!parsed.ok) return parsed.response;
  const now = Date.now();
  const until = parsed.durationSeconds === null ? null : now + parsed.durationSeconds * 1000;
  const rows = await listMonitorRows(db);
  const readOnlyCopies = copyReadOnly(c);
  const outcomes = await commitOperations(
    db,
    rows
      .filter((row) => !readOnlyCopies || row.copied_from === null)
      .map((row) => ({
        monitorId: row.id,
        // A timed pause-all leaves open-ended pauses as they are: they stay off
        // until resumed, and are not put back into the budget.
        operation: { kind: "set_paused" as const, paused: true, until, at: now, keepOpenEnded: true },
      })),
    await readSchedulerContext(db),
  );
  if (outcomes.some((outcome) => !outcome.ok && outcome.reason === "conflict")) {
    return errorResponse(c, 503, "conflict", "a monitor was changed concurrently; try again");
  }
  return c.json({ monitors: await presentAll(c) }, 200, { "Cache-Control": "no-store" });
}

async function resumeAllMonitors(c: Context<ApiEnv>): Promise<Response> {
  const db = c.env.DB!;
  const rows = await listMonitorRows(db);
  const limits = limitsFor(c.env.TARGET ?? "cloudflare");
  const budget = checkCheckBudget(
    rows.map((row) => ({
      type: row.type,
      interval_seconds: row.interval_seconds,
      follow_redirects: row.follow_redirects,
      keyword: hasBodyCheck(row),
      paused: false,
      paused_until: null,
    })),
    limits,
    rows.map(storedBudgetMonitor),
  );
  if (!budget.ok) return errorResponse(c, 400, "over_budget", budget.message);
  const now = Date.now();
  const readOnlyCopies = copyReadOnly(c);
  const pausedRows = rows.filter((row) => row.paused !== 0 && (!readOnlyCopies || row.copied_from === null));
  const outcomes = await commitOperations(db, await resumeOperations(db, pausedRows, now), await readSchedulerContext(db));
  if (outcomes.some((outcome) => !outcome.ok && outcome.reason === "conflict")) {
    return errorResponse(c, 503, "conflict", "a monitor was changed concurrently; try again");
  }
  return c.json({ monitors: await presentAll(c) }, 200, { "Cache-Control": "no-store" });
}

/** One action on the chosen monitors; see bulk.ts. */
async function bulkMonitors(c: Context<ApiEnv>): Promise<Response> {
  const db = c.env.DB!;
  const body = await readJsonBody(c);
  if (!body.ok) return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  const limits = limitsFor(c.env.TARGET ?? "cloudflare");
  const parsed = parseBulkBody(body.value, limits.target);
  if (!parsed.ok) return errorResponse(c, 400, "invalid_request", parsed.message);
  const refused = await applyBulk(db, parsed.value, {
    rows: await listMonitorRows(db),
    limits,
    readOnlyCopies: copyReadOnly(c),
    readOnlyMessage: READ_ONLY_MESSAGE,
    context: await readSchedulerContext(db),
    now: Date.now(),
  });
  return c.json({ monitors: await presentAll(c), refused }, 200, { "Cache-Control": "no-store" });
}

// -------------------------------------------------------- maintenance windows

async function listMaintenanceWindows(c: Context<ApiEnv>): Promise<Response> {
  const now = Date.now();
  const windows = await readMaintenanceWindows(c.env.DB!);
  return c.json(
    { windows: windows.map((window) => maintenanceWindowView(window, now, copyReadOnly(c))) },
    200,
    { "Cache-Control": "no-store" },
  );
}

async function getMaintenanceWindowRoute(c: Context<ApiEnv>): Promise<Response> {
  const window = await getMaintenanceWindow(c.env.DB!, c.req.param("id") ?? "");
  if (window === null) return errorResponse(c, 404, "not_found", "maintenance window not found");
  return c.json(maintenanceWindowView(window, Date.now(), copyReadOnly(c)), 200, { "Cache-Control": "no-store" });
}

async function createMaintenanceWindow(c: Context<ApiEnv>): Promise<Response> {
  const db = c.env.DB!;
  const body = await readJsonBody(c);
  if (!body.ok) return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  const parsed = parseCreateWindowBody(body.value);
  if (!parsed.ok) return errorResponse(c, 400, "invalid_request", parsed.message);
  if (await missingMonitorIds(db, parsed.value.monitorIds)) {
    return errorResponse(c, 400, "invalid_request", "monitor_ids contains an unknown monitor");
  }
  const now = Date.now();
  const inserted = await insertMaintenanceWindow(db, parsed.value, now);
  if (!inserted.ok) {
    return errorResponse(c, 400, "invalid_request", `at most ${MAX_MAINTENANCE_WINDOWS} active or upcoming maintenance windows, and ${MAX_STORED_MAINTENANCE_WINDOWS} stored in all (ended once windows are deleted a day after they end)`);
  }
  await reconcileMaintenance(db, now, await readSchedulerContext(db));
  return c.json(maintenanceWindowView(inserted.window, now, copyReadOnly(c)), 201, { "Cache-Control": "no-store" });
}

async function updateMaintenanceWindowRoute(c: Context<ApiEnv>): Promise<Response> {
  const db = c.env.DB!;
  const id = c.req.param("id") ?? "";
  const existing = await getMaintenanceWindow(db, id);
  if (existing === null) return errorResponse(c, 404, "not_found", "maintenance window not found");
  if (existing.copiedFrom !== null && copyReadOnly(c)) return readOnly(c);
  const body = await readJsonBody(c);
  if (!body.ok) return errorResponse(c, 400, "invalid_json", "Request body must be JSON");
  const parsed = parseUpdateWindowBody(existing, body.value);
  if (!parsed.ok) return errorResponse(c, 400, "invalid_request", parsed.message);
  // Only ids sent now are checked: a stored id of a deleted monitor is ignored.
  const sent = (body.value as Record<string, unknown>).monitor_ids;
  if (sent !== undefined && (await missingMonitorIds(db, parsed.value.after.monitorIds))) {
    return errorResponse(c, 400, "invalid_request", "monitor_ids contains an unknown monitor");
  }
  const now = Date.now();
  const updated = await updateMaintenanceWindow(db, id, parsed.value, now);
  if (!updated.ok) {
    if (updated.reason === "not_found") return errorResponse(c, 404, "not_found", "maintenance window not found");
    if (updated.reason === "conflict") return errorResponse(c, 503, "conflict", "maintenance window was changed concurrently; try again");
    return errorResponse(c, 400, "invalid_request", `at most ${MAX_MAINTENANCE_WINDOWS} maintenance windows that have not ended`);
  }
  await reconcileMaintenance(db, now, await readSchedulerContext(db));
  return c.json(maintenanceWindowView(updated.window, now, copyReadOnly(c)), 200, { "Cache-Control": "no-store" });
}

async function removeMaintenanceWindow(c: Context<ApiEnv>): Promise<Response> {
  const db = c.env.DB!;
  const id = c.req.param("id") ?? "";
  const existing = await getMaintenanceWindow(db, id);
  if (existing === null) return errorResponse(c, 404, "not_found", "maintenance window not found");
  if (existing.copiedFrom !== null && copyReadOnly(c)) return readOnly(c);
  const deleted = await deleteMaintenanceWindow(db, id);
  if (!deleted) return errorResponse(c, 404, "not_found", "maintenance window not found");
  await reconcileMaintenance(db, Date.now(), await readSchedulerContext(db));
  return c.body(null, 204, { "Cache-Control": "no-store" });
}

async function endMaintenanceWindowRoute(c: Context<ApiEnv>): Promise<Response> {
  const db = c.env.DB!;
  const now = Date.now();
  const id = c.req.param("id") ?? "";
  const existing = await getMaintenanceWindow(db, id);
  if (existing === null) return errorResponse(c, 404, "not_found", "maintenance window not found");
  if (existing.copiedFrom !== null && copyReadOnly(c)) return readOnly(c);
  const ended = await endMaintenanceWindowEarly(db, id, now);
  if (!ended.ok) {
    if (ended.reason === "not_found") return errorResponse(c, 404, "not_found", "maintenance window not found");
    if (ended.reason === "conflict") return errorResponse(c, 503, "conflict", "maintenance window was changed concurrently; try again");
    return errorResponse(c, 409, "not_active", "maintenance window is not active now");
  }
  await reconcileMaintenance(db, now, await readSchedulerContext(db));
  return c.json(maintenanceWindowView(ended.window, now, copyReadOnly(c)), 200, { "Cache-Control": "no-store" });
}

// ------------------------------------------------------------------- public

/** The Workers execution context's waitUntil(), or undefined on Node. */
function workersWaitUntil(c: Context<ApiEnv>): ((promise: Promise<unknown>) => void) | undefined {
  let ctx: { waitUntil(promise: Promise<unknown>): void } | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    return undefined; // Hono throws when there is no execution context (Node).
  }
  if (typeof ctx?.waitUntil !== "function") return undefined;
  return (promise) => ctx!.waitUntil(promise);
}

async function publicStatus(c: Context<ApiEnv>): Promise<Response> {
  const unavailable = databaseUnavailable(c);
  if (unavailable) return unavailable;
  try {
    // One stored snapshot for the whole deployment, read through a short
    // per-isolate copy; the query string is ignored. See public-cache.ts.
    const answer = await publicStatusCache.get(c.env.DB!, {
      sharePending: c.env.TARGET === "node",
      waitUntil: workersWaitUntil(c),
    });
    const cacheControl = publicStatusCache.cacheControl(answer);
    if (answer.kind === "off") {
      return c.json({ error: "not_found" }, 404, { "Cache-Control": cacheControl });
    }
    return c.json(answer.payload, 200, { "Cache-Control": cacheControl });
  } catch (error) {
    // A failed or busy read is refused, never treated as visible, and not cached.
    const retryAfter = error instanceof PublicUnavailable ? error.retryAfterSeconds : 5;
    return c.json(
      { error: "unavailable", message: "Public status is temporarily unavailable" },
      503,
      { "Cache-Control": "no-store", "Retry-After": String(retryAfter) },
    );
  }
}

const BADGE_PATH = /^\/api\/badge\/([A-Za-z0-9_-]{1,64})\.svg$/;

/**
 * GET /api/badge/<id>.svg: the monitor's status badge, from the same stored
 * public snapshot and cache as /api/status. Public visibility off answers the
 * same 404 as an unknown id.
 */
async function publicBadge(c: Context<ApiEnv>): Promise<Response> {
  const unavailable = databaseUnavailable(c);
  if (unavailable) return unavailable;
  // The exact shape on the raw path: no percent-encoding, trailing slash or other spelling.
  const match = BADGE_PATH.exec(new URL(c.req.url).pathname);
  if (!match) return badgeNotFound();
  try {
    const answer = await publicStatusCache.badge(c.env.DB!, { waitUntil: workersWaitUntil(c) });
    // The grey badge, 200 with no name, when the state cannot be known: never a broken image, never an old state.
    if (answer.kind === "unknown") return new Response(badgeUnknownSvg(), { status: 200, headers: badgeHeaders("no-store") });
    if (answer.kind === "off") return badgeNotFound();
    const monitor = answer.monitors.find((entry) => entry.id === match[1]);
    if (monitor === undefined) return badgeNotFound();
    return new Response(badgeSvg(monitor), { status: 200, headers: badgeHeaders(publicStatusCache.cacheControl(answer)) });
  } catch (error) {
    const retryAfter = error instanceof PublicUnavailable ? error.retryAfterSeconds : 5;
    return c.json(
      { error: "unavailable", message: "Public status is temporarily unavailable" },
      503,
      { "Cache-Control": "no-store", "Retry-After": String(retryAfter) },
    );
  }
}

/** Mount the API routes on the shared app. */
export function registerApiRoutes(app: Hono<ApiEnv>, options: { now?: () => number } = {}): void {
  const now = options.now ?? Date.now;
  app.get("/api/status", publicStatus);
  app.get("/api/badge/:file", publicBadge);

  const v1 = new Hono<ApiEnv>();
  // Sign-in validates the token itself, so it is registered before the
  // middleware that guards every other /api/v1 route.
  v1.post("/session", signIn);
  // The copy endpoint is authorised by SYNC_TOKEN alone, before the admin middleware.
  v1.post("/sync", (c) => syncCopyHandler(c, now()));
  v1.use("*", requireAdmin);
  // A change made through the admin API shows on the public endpoint at the
  // next request: this isolate forgets its copy, and a monitor change marks
  // the stored snapshot for a rebuild (one row written per change).
  v1.use("*", async (c, next) => {
    await next();
    if (c.req.method === "GET") return;
    resetPublicStatusCache();
    // A test alert changes no monitor, and a check's result waits for the next rebuild as a tick's does.
    if (c.req.path.endsWith("/test-alert") || c.req.path.endsWith("/check")) return;
    if (
      c.res.status < 400 &&
      (c.req.path.startsWith("/api/v1/monitors") || c.req.path.startsWith("/api/v1/maintenance-windows")) &&
      c.env.DB !== undefined
    ) {
      try {
        await markPublicSnapshotDirty(c.env.DB).run();
      } catch (error) {
        console.error("Canary: could not mark the public snapshot for a rebuild", error instanceof Error ? error.message : error);
      }
    }
  });
  v1.delete("/session", signOut);
  v1.get("/monitors", needsDatabase, listMonitors);
  v1.post("/monitors", needsDatabase, createMonitor);
  v1.post("/monitors/pause", needsDatabase, pauseAllMonitors);
  v1.post("/monitors/resume", needsDatabase, resumeAllMonitors);
  v1.post("/monitors/bulk", needsDatabase, bulkMonitors);
  v1.get("/monitors/:id", needsDatabase, getMonitor);
  v1.patch("/monitors/:id", needsDatabase, updateMonitor);
  v1.delete("/monitors/:id", needsDatabase, removeMonitor);
  v1.post("/monitors/:id/pause", needsDatabase, (c) => setPaused(c, true));
  v1.post("/monitors/:id/resume", needsDatabase, (c) => setPaused(c, false));
  v1.post("/monitors/:id/check", needsDatabase, checkMonitorNow);
  v1.post("/monitors/:id/test-alert", needsDatabase, testAlert);
  v1.get("/maintenance-windows", needsDatabase, listMaintenanceWindows);
  v1.post("/maintenance-windows", needsDatabase, createMaintenanceWindow);
  v1.get("/maintenance-windows/:id", needsDatabase, getMaintenanceWindowRoute);
  v1.patch("/maintenance-windows/:id", needsDatabase, updateMaintenanceWindowRoute);
  v1.delete("/maintenance-windows/:id", needsDatabase, removeMaintenanceWindow);
  v1.post("/maintenance-windows/:id/end", needsDatabase, endMaintenanceWindowRoute);
  v1.get("/monitors/:id/uptime", needsDatabase, getMonitorUptime);
  v1.get("/monitors/:id/history", needsDatabase, getMonitorHistory);
  v1.get("/installation", needsDatabase, getInstallation);
  v1.get("/settings", needsDatabase, getSettings);
  v1.patch("/settings", needsDatabase, patchSettings);
  v1.get("/agent", needsDatabase, getAgent);
  v1.patch("/agent", needsDatabase, patchAgent);
  v1.post("/agent/secret", needsDatabase, createAgentSecret);
  v1.get("/agent/preview", needsDatabase, previewAgent);
  v1.post("/agent/test", needsDatabase, sendAgentTest);
  v1.get("/fallback-email", needsDatabase, getFallback);
  v1.patch("/fallback-email", needsDatabase, patchFallback);
  v1.delete("/fallback-email", needsDatabase, deleteFallback);
  v1.post("/fallback-email/test", needsDatabase, testFallback);
  v1.get("/sync", (c) => getSyncStatusHandler(c, now()));
  v1.post("/sync/confirm", (c) => confirmSyncHandler(c, now()));

  app.route("/api/v1", v1);
}
