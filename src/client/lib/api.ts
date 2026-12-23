// Calls to Canary's admin API. The session cookie does the signing in; the
// admin token is sent once, to sign in, and never kept.

import type { ApiInstallation, ApiMaintenanceWindow, ApiMonitor, ApiUptime, Visibility } from "./types.ts";

export class ApiError extends Error {
  /** 0 when Canary could not be reached at all. */
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;
  constructor(status: number, code: string, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** The one request function the page uses: fetch in the app, a local stand-in in the demo. */
export type ApiRequest = (url: string, init: RequestInit) => Promise<Response>;

let request: ApiRequest = (url, init) => fetch(url, init);

/** Replace the request function (the demo does). The app never calls this. */
export function setRequest(next: ApiRequest): void {
  request = next;
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  const limit = AbortSignal.timeout(20_000);
  try {
    // Written as an object literal cast so the same file type-checks under the DOM and the Node fetch types.
    const init = {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      signal: signal ? AbortSignal.any([limit, signal]) : limit,
    } as RequestInit;
    response = await request(`/api/v1${path}`, init);
  } catch {
    if (signal?.aborted) throw new ApiError(0, "aborted", "The request was cancelled.");
    throw new ApiError(0, "offline", "Canary could not be reached.");
  }
  if (response.status === 204) return undefined as T;
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    data = undefined;
  }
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
  return data as T;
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
  testAlert: (id: string) => call<{ ok: true }>("POST", `/monitors/${encodeURIComponent(id)}/test-alert`),
  uptime: (id: string) => call<ApiUptime>("GET", `/monitors/${encodeURIComponent(id)}/uptime`),
  settings: () => call<{ visibility: Visibility }>("GET", "/settings"),
  saveSettings: (visibility: Visibility) => call<{ visibility: Visibility }>("PATCH", "/settings", { visibility }),
  installation: () => call<ApiInstallation>("GET", "/installation"),
  windows: () => call<{ windows: ApiMaintenanceWindow[] }>("GET", "/maintenance-windows").then((r) => r.windows),
  createWindow: (body: Record<string, unknown>) => call<ApiMaintenanceWindow>("POST", "/maintenance-windows", body),
  updateWindow: (id: string, body: Record<string, unknown>) => call<ApiMaintenanceWindow>("PATCH", `/maintenance-windows/${encodeURIComponent(id)}`, body),
  removeWindow: (id: string) => call<void>("DELETE", `/maintenance-windows/${encodeURIComponent(id)}`),
  endWindow: (id: string) => call<ApiMaintenanceWindow>("POST", `/maintenance-windows/${encodeURIComponent(id)}/end`),
};

/** A failed call in the page's words: what went wrong, then what to do. */
export function problemText(error: unknown): string {
  if (!(error instanceof ApiError)) return "Something went wrong in this page. Reload it and try again.";
  if (error.status === 0) return "Canary could not be reached. Check the connection and try again.";
  if (error.code === "rate_limited") return `A test was sent less than 30 seconds ago. Try again in ${error.retryAfter ?? 30} s.`;
  if (error.code === "not_configured") return "This monitor has no channel. Add one on its edit page.";
  if (error.code === "delivery_failed" || error.code === "invalid_settings") return error.message;
  if (error.code === "not_found") return "This monitor no longer exists.";
  return `Canary answered ${error.status}: ${error.message}`;
}
