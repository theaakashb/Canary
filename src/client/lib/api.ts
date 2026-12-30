// Calls to Canary's admin API. The session cookie does the signing in; the
// admin token is sent once, to sign in, and never kept.

import { ApiError, problemText } from "./problem.ts";
import type { ApiAgent, ApiCheck, ApiFallbackEmail, ApiHistory, ApiInstallation, ApiMaintenanceWindow, ApiMonitor, ApiSyncStatus, ApiUptime, Visibility } from "./types.ts";
import type { PublicRefreshSeconds } from "../../public-refresh.ts";
import type { PublicNotice } from "../../public-notice.ts";
import type { PublicHistoryDays } from "../../public-history.ts";

export { ApiError, problemText } from "./problem.ts";

/** The one request function the page uses: fetch in the app, a local stand-in in the demo. */
export type ApiRequest = (url: string, init: RequestInit) => Promise<Response>;

let request: ApiRequest = (url, init) => fetch(url, init);

/** Replace the request function (the demo does). The app never calls this. */
export function setRequest(next: ApiRequest): void {
  request = next;
}

/**
 * How far the Date header may differ from this device's clock and still be trusted: up to 7 minutes covers
 * a device clock that is a few minutes off, while a Date header 10 minutes old (from a caching middlebox)
 * is ignored and the device clock is used.
 */
export const MAX_CLOCK_SKEW_MS = 420_000;

/** How far this device's clock is from the server's: serverNow = clientNow + skew. Missing or wildly different dates count as 0. */
export function serverSkew(serverDate: number | null, clientNow: number): number {
  if (serverDate === null) return 0;
  const skew = serverDate - clientNow;
  return Math.abs(skew) <= MAX_CLOCK_SKEW_MS ? skew : 0;
}

/** The server's clock from this device's clock and the skew from serverSkew. */
export function serverNow(clientNow: number, skew: number): number {
  return clientNow + skew;
}

interface Meta<T> {
  data: T;
  /** The server's clock from the Date header, in epoch ms, or null when the header is missing or unreadable. */
  serverDate: number | null;
}

async function callMeta<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, limitMs = 20_000): Promise<Meta<T>> {
  // One controller carries both the time limit and the caller's cancel, so the
  // page needs nothing newer than Safari 16.4 (AbortSignal.timeout is not used).
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", cancel, { once: true });
  }
  const timer = setTimeout(cancel, limitMs);
  // Rejects as soon as the limit or the caller's cancel aborts: it is raced against the fetch and
  // against reading the body, so a response that stops halfway cannot hang the page past the limit.
  const aborted = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) reject(new Error("aborted"));
    else controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  aborted.catch(() => undefined);
  let response: Response;
  let data: unknown;
  let serverDate: number | null;
  try {
    // Written as an object literal cast so the same file type-checks under the DOM and the Node fetch types.
    const init = {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    } as RequestInit;
    response = await Promise.race([request(`/api/v1${path}`, init), aborted]);
    const header = response.headers.get("Date");
    const parsedDate = header === null ? Number.NaN : Date.parse(header);
    serverDate = Number.isFinite(parsedDate) ? parsedDate : null;
    if (response.status !== 204) {
      // A body that stops halfway or cannot be read is a lost connection, never an empty answer.
      // A refusal (4xx/5xx) still came as an answer, though: its status is reported even if its reason body was lost.
      try {
        data = await Promise.race([response.json(), aborted]);
      } catch (error) {
        if (response.ok) throw error;
        data = undefined;
      }
    }
  } catch {
    if (signal?.aborted) throw new ApiError(0, "aborted", "The request was cancelled.");
    throw new ApiError(0, "offline", "Canary could not be reached.");
  } finally {
    // The timer and the cancel listener stay until the whole body has been read.
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
  if (response.status === 204) return { data: undefined as T, serverDate };
  if (!response.ok) {
    const record = (typeof data === "object" && data !== null ? data : {}) as { error?: unknown; message?: unknown };
    const retry = Number(response.headers.get("Retry-After"));
    throw new ApiError(
      response.status,
      typeof record.error === "string" ? record.error : "http_error",
      typeof record.message === "string" ? record.message : `HTTP ${response.status}`,
      Number.isFinite(retry) && retry > 0 ? retry : undefined,
    );
  }
  return { data: data as T, serverDate };
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, limitMs?: number): Promise<T> {
  return (await callMeta<T>(method, path, body, signal, limitMs)).data;
}

export interface ApiSettings {
  visibility: Visibility;
  public_refresh_seconds: PublicRefreshSeconds;
  /** Absent from a server without it (the demo), and the choice is then not shown. */
  standby_for?: string | null;
  public_history_days?: PublicHistoryDays | null;
  public_title?: string | null;
  public_notice?: PublicNotice | null;
  /** The address people open this Canary at, for the button in Telegram alerts. */
  canary_url?: string | null;
}

export type BulkAction =
  | { action: "pause"; duration_seconds?: number }
  | { action: "resume" }
  | { action: "group"; group: string | null }
  | { action: "public"; on_public_page: boolean }
  | { action: "alerts"; alerts: Record<string, unknown> }
  | { action: "delete" };

/** A monitor a bulk action left as it was. `name` is null when it no longer exists. */
export interface Refusal {
  id: string;
  name: string | null;
  message: string;
}

export const api = {
  signIn: (token: string) => call<{ expires_at: number }>("POST", "/session", { token }),
  signOut: () => call<void>("DELETE", "/session"),
  monitors: (signal?: AbortSignal) => call<{ monitors: ApiMonitor[] }>("GET", "/monitors", undefined, signal).then((r) => r.monitors),
  create: (body: Record<string, unknown>) => call<ApiMonitor>("POST", "/monitors", body),
  update: (id: string, body: Record<string, unknown>) => call<ApiMonitor>("PATCH", `/monitors/${encodeURIComponent(id)}`, body),
  remove: (id: string) => call<void>("DELETE", `/monitors/${encodeURIComponent(id)}`),
  pause: (id: string, seconds?: number) =>
    call<ApiMonitor>("POST", `/monitors/${encodeURIComponent(id)}/pause`, seconds === undefined ? undefined : { duration_seconds: seconds }),
  resume: (id: string) => call<ApiMonitor>("POST", `/monitors/${encodeURIComponent(id)}/resume`),
  /** Waits longer than the slowest check, which may take 30 s on Docker. */
  check: (id: string) => call<ApiCheck>("POST", `/monitors/${encodeURIComponent(id)}/check`, undefined, undefined, 40_000),
  bulk: (ids: string[], action: BulkAction) => call<{ monitors: ApiMonitor[]; refused: Refusal[] }>("POST", "/monitors/bulk", { ids, ...action }),
  testAlert: (id: string) => call<{ ok: true }>("POST", `/monitors/${encodeURIComponent(id)}/test-alert`),
  uptime: (id: string) => call<ApiUptime>("GET", `/monitors/${encodeURIComponent(id)}/uptime`),
  history: (id: string) => call<ApiHistory>("GET", `/monitors/${encodeURIComponent(id)}/history`),
  settings: () => call<ApiSettings>("GET", "/settings"),
  /** A field left out stays as it is; `standby_for: null` turns backup mode off. */
  saveSettings: (fields: Partial<ApiSettings>) => call<ApiSettings>("PATCH", "/settings", fields),
  sync: () => call<ApiSyncStatus>("GET", "/sync"),
  confirmSync: (mainId: string, allowEmpty: boolean) =>
    call<ApiSyncStatus>("POST", "/sync/confirm", { main_id: mainId, allow_empty: allowEmpty }),
  agent: () => call<ApiAgent>("GET", "/agent"),
  saveAgent: (fields: { url?: string; enabled?: boolean }) => call<ApiAgent>("PATCH", "/agent", fields),
  /** The only answer that ever holds the secret. */
  createAgentSecret: () => call<{ secret: string }>("POST", "/agent/secret").then((r) => r.secret),
  agentPreview: (id: string) => call<object>("GET", `/agent/preview?monitor_id=${encodeURIComponent(id)}`),
  testAgent: (id: string) => call<{ ok: true }>("POST", "/agent/test", { monitor_id: id }),
  fallbackEmail: () => call<{ email: ApiFallbackEmail | null }>("GET", "/fallback-email").then((r) => r.email),
  saveFallbackEmail: (fields: object) => call<{ email: ApiFallbackEmail }>("PATCH", "/fallback-email", fields).then((r) => r.email),
  removeFallbackEmail: () => call<void>("DELETE", "/fallback-email"),
  testFallbackEmail: () => call<{ ok: true }>("POST", "/fallback-email/test"),
  installation: () => call<ApiInstallation>("GET", "/installation"),
  windows: () => call<{ windows: ApiMaintenanceWindow[] }>("GET", "/maintenance-windows").then((r) => r.windows),
  /**
   * The windows and how far this device's clock is from the server's, from the
   * Date header: serverNow = Date.now() + skew. A device clock that runs ahead
   * or behind then cannot make a window read Ended before it starts.
   */
  windowsWithClock: () =>
    callMeta<{ windows: ApiMaintenanceWindow[] }>("GET", "/maintenance-windows").then((r) => ({
      windows: r.data.windows,
      skew: serverSkew(r.serverDate, Date.now()),
    })),
  createWindow: (body: Record<string, unknown>) => call<ApiMaintenanceWindow>("POST", "/maintenance-windows", body),
  updateWindow: (id: string, body: Record<string, unknown>) => call<ApiMaintenanceWindow>("PATCH", `/maintenance-windows/${encodeURIComponent(id)}`, body),
  removeWindow: (id: string) => call<void>("DELETE", `/maintenance-windows/${encodeURIComponent(id)}`),
  endWindow: (id: string) => call<ApiMaintenanceWindow>("POST", `/maintenance-windows/${encodeURIComponent(id)}/end`),
};

/**
 * What a failed save says. When no answer came at all (the request timed out, the connection was lost, or the
 * body stopped halfway), the save may still have reached Canary: say so, and ask the person to check the list.
 * A real refusal from Canary is "Not saved." with its reason.
 */
export function saveFailure(error: unknown): { lead: string; text: string } {
  if (error instanceof ApiError && error.status === 0 && error.code === "offline") {
    return { lead: "We couldn't tell if this was saved.", text: "Check the list before you try again." };
  }
  return { lead: "Not saved.", text: problemText(error) };
}
