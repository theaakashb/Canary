// Calls to Canary's admin API. The session cookie does the signing in; the
// admin token is sent once, to sign in, and never kept.

import type { ApiHistory, ApiInstallation, ApiMaintenanceWindow, ApiMonitor, ApiUptime, Visibility } from "./types.ts";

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

async function callMeta<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Meta<T>> {
  // One controller carries both the time limit and the caller's cancel, so the
  // page needs nothing newer than Safari 16.4 (AbortSignal.timeout is not used).
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", cancel, { once: true });
  }
  const timer = setTimeout(cancel, 20_000);
  // Rejects as soon as the limit or the caller's cancel aborts: it is raced against the fetch and
  // against reading the body, so a response that stops halfway cannot hang the page past 20 s.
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
    response = await Promise.race([fetch(`/api/v1${path}`, init), aborted]);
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

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return (await callMeta<T>(method, path, body, signal)).data;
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
  history: (id: string) => call<ApiHistory>("GET", `/monitors/${encodeURIComponent(id)}/history`),
  settings: () => call<{ visibility: Visibility }>("GET", "/settings"),
  saveSettings: (visibility: Visibility) => call<{ visibility: Visibility }>("PATCH", "/settings", { visibility }),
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

/** A failed call in the page's words: what went wrong, then what to do. */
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

export function problemText(error: unknown): string {
  if (!(error instanceof ApiError)) return "Something went wrong in this page. Reload it and try again.";
  if (error.status === 0) return "Canary could not be reached. Check the connection and try again.";
  if (error.code === "rate_limited") return `A test was sent less than 30 seconds ago. Try again in ${error.retryAfter ?? 30} s.`;
  if (error.code === "not_configured") return "This monitor has no channel. Add one on its edit page.";
  if (error.code === "delivery_failed" || error.code === "invalid_settings") return error.message;
  if (error.code === "not_found") return "This monitor no longer exists.";
  return `Canary answered ${error.status}: ${error.message}`;
}
