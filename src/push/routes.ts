// Push heartbeats: GET|POST /api/push/<token> and POST /api/push with a
// Bearer push token. This route sits outside the network gate and is
// authorised by its token alone. Tokens are never logged or echoed.

import { Hono, type Context } from "hono";
import type { DbAdapter } from "../db/types.ts";
import { CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR } from "../api/limits.ts";
import { readSchedulerContext } from "../scheduler/last-run.ts";
import {
  applyPush,
  commitOperations,
  isValidSubCheckName,
  type MonitorState,
  type MutationOutcome,
  type PushInput,
} from "../state/engine.ts";
import { activeMaintenanceFor, maintenancePause, readMaintenanceWindows } from "../state/maintenance.ts";
import { copyIsOn } from "../sync/active.ts";

export interface PushBindings {
  DB: DbAdapter;
  /** Set by the Node entrypoint; absent means Cloudflare. */
  TARGET?: "cloudflare" | "node";
  /** The settings copy settings, so a copied monitor set to alert raises one. */
  SYNC_TOKEN?: string;
  SYNC_URL?: string;
}

export interface PushRouteOptions {
  /** Current time in epoch milliseconds; injectable for tests. */
  now?: () => number;
}

const PUSH_STATES = new Set<MonitorState>(["up", "degraded", "down"]);
const NO_STORE = { "Cache-Control": "no-store" } as const;

type PushContext = Context<{ Bindings: PushBindings }>;

function errorResponse(
  c: PushContext,
  status: 400 | 404 | 429 | 500 | 503,
  error: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return c.json(
    { ok: false, error, ...extra },
    status,
    { ...NO_STORE, ...headers },
  );
}

function bearerToken(header: string | null): string | null {
  if (header === null) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

interface ParsedPush {
  input: Omit<PushInput, "at">;
}

interface ParseFailure {
  error: string;
}

function parsePushQuery(params: URLSearchParams): ParsedPush | ParseFailure {
  const statusRaw = params.get("status");
  let status: MonitorState;
  // Uptime Kuma reads an empty status= as up (`request.query.status || "up"`).
  if (statusRaw === null || statusRaw === "") {
    status = "up";
  } else if (PUSH_STATES.has(statusRaw as MonitorState)) {
    status = statusRaw as MonitorState;
  } else {
    return { error: "unknown status" };
  }

  // Read as Uptime Kuma does (`parseFloat(request.query.ping) || null` in its
  // server/routers/api-router.js): the leading number counts, so `12ms`,
  // `12s` and `12,5` are 12. A ping never refuses the push: one that gives no
  // usable latency (`N/A`, negative, above Uptime Kuma's limit of 1e11) stores none, so a healthy
  // sender cannot go down over it.
  const pingRaw = params.get("ping");
  const ping = pingRaw === null ? Number.NaN : Number.parseFloat(pingRaw);
  const latencyMs = ping >= 0 && ping <= 100_000_000_000 ? ping : null;

  const checkRaw = params.get("check");
  const check = checkRaw === null ? undefined : checkRaw;
  if (check !== undefined && !isValidSubCheckName(check)) {
    return { error: "invalid sub-check name" };
  }

  const ttlRaw = params.get("ttl");
  let ttlSeconds: number | null = null;
  if (ttlRaw !== null && ttlRaw !== "") {
    const value = Number(ttlRaw);
    if (!Number.isInteger(value) || value <= 0) {
      return { error: "ttl must be a positive integer" };
    }
    ttlSeconds = value;
  }

  return {
    input: {
      status,
      message: params.get("msg") ?? "",
      ...(check !== undefined ? { check } : {}),
      ...(ttlSeconds !== null ? { ttlSeconds } : {}),
      latencyMs,
    },
  };
}

function successResponse(c: PushContext, outcome: MutationOutcome): Response {
  const body: Record<string, unknown> = {
    ok: true,
    state: outcome.state,
    written: outcome.written,
    changed: outcome.changed,
    duplicate: outcome.duplicate ?? false,
  };
  if (outcome.awaitingMainPush !== undefined) {
    body.awaitingMainPush = outcome.awaitingMainPush;
  }
  return c.json(body, 200, NO_STORE);
}

/**
 * Create the push sub-app, meant to be mounted at `/api/push`.
 * `GET|POST /:token` reads the token from the path, with one optional trailing
 * slash; `POST /` reads it from `Authorization: Bearer <token>`.
 */
export function createPushRoutes(options: PushRouteOptions = {}): Hono<{ Bindings: PushBindings }> {
  const now = options.now ?? Date.now;
  const routes = new Hono<{ Bindings: PushBindings }>();

  const handle = async (c: PushContext): Promise<Response> => {
    const token = c.req.param("token") ?? bearerToken(c.req.header("authorization") ?? null);
    const adapter = c.env?.DB;
    // Without a database no token can match a monitor, so the push is refused
    // as an unknown token rather than exposing server configuration.
    if (!adapter) return errorResponse(c, 404, "unknown token");
    if (!token) return errorResponse(c, 404, "unknown token");

    const monitor = await adapter
      .prepare("SELECT id FROM monitors WHERE push_token = ? AND type = 'push'")
      .bind(token)
      .first<{ id: string }>();
    if (!monitor) return errorResponse(c, 404, "unknown token");

    const parsed = parsePushQuery(new URL(c.req.url).searchParams);
    if ("error" in parsed) return errorResponse(c, 400, parsed.error);

    const at = now();
    const context = {
      ...(await readSchedulerContext(adapter)),
      // On Cloudflare a push limit stored above today's cap is held to it.
      pushLimitCap: c.env.TARGET === "node" ? undefined : CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR,
      copyOn: copyIsOn(c.env.SYNC_TOKEN, c.env.SYNC_URL),
    };
    // With windows stored, the monitor's pause is brought in line first, also
    // before the next tick does it: under a window the push is only a sign of
    // life, and after one it counts at once. No windows: no extra query.
    const windows = await readMaintenanceWindows(adapter, false);
    if (windows.length > 0) {
      const window = activeMaintenanceFor(windows, monitor.id, at);
      const operation = window !== null
        ? maintenancePause(window, at)
        : { kind: "set_paused" as const, paused: false, at, onlyIfMaintenance: true };
      await commitOperations(adapter, [{ monitorId: monitor.id, operation }], context);
    }
    const outcome = await applyPush(adapter, monitor.id, { ...parsed.input, at }, context);

    if (!outcome.ok) {
      switch (outcome.reason) {
        case "invalid":
          return errorResponse(c, 400, outcome.message ?? "invalid push");
        case "not_found":
          return errorResponse(c, 404, "unknown token");
        case "rate_limited": {
          const retryAfter = outcome.retryAfterSeconds ?? 1;
          return errorResponse(
            c,
            429,
            "rate limited",
            { retryAfterSeconds: retryAfter },
            { "Retry-After": String(retryAfter) },
          );
        }
        case "conflict":
          return errorResponse(c, 503, "write conflict, retry later");
        default:
          return errorResponse(c, 400, outcome.message ?? "push refused");
      }
    }
    return successResponse(c, outcome);
  };

  routes.get("/:token", handle);
  routes.get("/:token/", handle);
  routes.post("/:token", handle);
  routes.post("/:token/", handle);
  routes.post("/", handle);
  return routes;
}
