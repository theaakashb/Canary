// Calls to Canary's admin API. The session cookie does the signing in; the
// admin token is sent once, to sign in, and never kept.

import { ApiError } from "./problem.ts";
import type { ApiInstallation, ApiMonitor, ApiUptime, Visibility } from "./types.ts";

export { ApiError, problemText } from "./problem.ts";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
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
  monitors: () => call<{ monitors: ApiMonitor[] }>("GET", "/monitors").then((r) => r.monitors),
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
};
