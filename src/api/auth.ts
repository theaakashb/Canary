// Admin authentication: Bearer token, signed session cookie, and the Origin
// check for cookie-authenticated requests that change data.

import type { Context, Next } from "hono";
import type { MonitorRecord } from "../state/engine.ts";
import type { ApiEnv } from "./types.ts";

export const ADMIN_TOKEN_MIN_LENGTH = 32;
export const SESSION_COOKIE_NAME = "canary_session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export type AdminTokenCheck =
  | { ok: true; token: string }
  | { ok: false; reason: "missing" | "too_short" | "invalid" };

/**
 * Checks the configured admin token. It must be a string of at least 32
 * characters with no whitespace, so it can be sent as a Bearer token.
 */
export function checkAdminToken(raw: string | undefined): AdminTokenCheck {
  if (raw === undefined || raw.length === 0) return { ok: false, reason: "missing" };
  if (/\s/.test(raw)) return { ok: false, reason: "invalid" };
  if (raw.length < ADMIN_TOKEN_MIN_LENGTH) return { ok: false, reason: "too_short" };
  return { ok: true, token: raw };
}

export function adminTokenProblemMessage(reason: "missing" | "too_short" | "invalid"): string {
  if (reason === "missing") return "ADMIN_TOKEN is not set; the admin API is disabled";
  if (reason === "too_short") {
    return `ADMIN_TOKEN is shorter than ${ADMIN_TOKEN_MIN_LENGTH} characters; the admin API is disabled`;
  }
  return "ADMIN_TOKEN contains whitespace; the admin API is disabled";
}

const encoder = new TextEncoder();

async function sha256(text: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return new Uint8Array(digest);
}

function constantTimeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index];
  return diff === 0;
}

/**
 * Compare two strings without leaking where they differ. Both are hashed to
 * 32 bytes first so the byte loop always runs the same length, even when the
 * submitted value has a different length from the token.
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  return constantTimeBytesEqual(left, right);
}

export function parseBearer(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
  return match === null ? null : match[1];
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

async function signingKey(purpose: "canary-session-v1" | "canary-alert-server-v1" | "canary-tick-v1", token: string) {
  // The signing key is derived from the admin token, so rotating the token
  // invalidates every existing session. The token itself never enters the cookie.
  const material = await sha256(`${purpose}\0${token}`);
  return crypto.subtle.importKey(
    "raw",
    material,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/**
 * What stands for a monitor's ntfy or Gotify server in the admin API, or null
 * without one: it changes when the server does, so a form left open can tell,
 * and being keyed it cannot be used to test guesses of the write-only address.
 */
export async function alertServerMarker(token: string) {
  const key = await signingKey("canary-alert-server-v1", token);
  return async ({ id, notify_service, notify_webhook_url: url }: MonitorRecord): Promise<string | null> => {
    if ((notify_service !== "ntfy" && notify_service !== "gotify") || url === null || !URL.canParse(url)) return null;
    const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${id}\0${new URL(url).origin}`));
    return bytesToBase64Url(new Uint8Array(signature));
  };
}

async function sign(purpose: Parameters<typeof signingKey>[0], payload: string, token: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await signingKey(purpose, token), encoder.encode(payload));
  return bytesToBase64Url(new Uint8Array(signature));
}

const signSession = (payload: string, token: string) => sign("canary-session-v1", payload, token);

/** Proves that a call comes from this Worker itself (see src/placed-tick.ts). */
export const signTickCall = (payload: string, token: string) => sign("canary-tick-v1", payload, token);

/** The cookie value holds only the expiry and a signature, never the token. */
export async function createSessionValue(expiresAt: number, token: string): Promise<string> {
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify({ exp: expiresAt })));
  const signature = await signSession(payload, token);
  return `${payload}.${signature}`;
}

export async function verifySessionValue(
  value: string,
  token: string,
  now: number,
): Promise<boolean> {
  const dot = value.indexOf(".");
  if (dot <= 0 || dot !== value.lastIndexOf(".")) return false;
  const payload = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  const payloadBytes = base64UrlToBytes(payload);
  if (payloadBytes === null) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const { exp } = parsed as { exp?: unknown };
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= now) return false;
  const expected = await signSession(payload, token);
  return constantTimeEqual(signature, expected);
}

export function sessionCookieHeader(value: string, maxAgeSeconds: number, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookieHeader(secure: boolean): string {
  return sessionCookieHeader("", 0, secure);
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (header === undefined) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
  }
  return null;
}

function firstForwarded(header: string | null): string | null {
  if (header === null) return null;
  const first = header.split(",")[0]?.trim();
  return first ? first : null;
}

export function isHttpsRequest(request: Request): boolean {
  if (new URL(request.url).protocol === "https:") return true;
  const forwarded = firstForwarded(request.headers.get("x-forwarded-proto"));
  return forwarded !== null && forwarded.toLowerCase() === "https";
}

/** The origin the browser addressed, honouring a trusted proxy's forwarding headers. */
export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  const protocol = firstForwarded(request.headers.get("x-forwarded-proto")) ?? url.protocol.replace(/:$/, "");
  const host = firstForwarded(request.headers.get("x-forwarded-host")) ?? url.host;
  return `${protocol.toLowerCase()}://${host.toLowerCase()}`;
}

export function originMatches(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null || origin === "null") return false;
  return origin.trim().toLowerCase() === requestOrigin(request);
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isUnsafeMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

/**
 * Authenticates every `/api/v1` route except sign-in. A request with an
 * `Authorization` header is authenticated by that Bearer token only; otherwise
 * a valid session cookie is accepted, and unsafe methods made with the cookie
 * must carry a matching `Origin`.
 */
export async function requireAdmin(c: Context<ApiEnv>, next: Next): Promise<Response | void> {
  c.header("Cache-Control", "no-store");
  const configured = checkAdminToken(c.env.ADMIN_TOKEN);
  if (!configured.ok) {
    return c.json(
      { error: "admin_disabled", message: adminTokenProblemMessage(configured.reason) },
      503,
    );
  }
  const authorization = c.req.header("authorization");
  if (authorization !== undefined) {
    const bearer = parseBearer(authorization);
    if (bearer === null || !(await constantTimeEqual(bearer, configured.token))) {
      return unauthorized(c);
    }
    return next();
  }
  const cookie = readCookie(c.req.header("cookie"), SESSION_COOKIE_NAME);
  if (cookie !== null && (await verifySessionValue(cookie, configured.token, Date.now()))) {
    if (isUnsafeMethod(c.req.method) && !originMatches(c.req.raw)) {
      return c.json(
        {
          error: "forbidden_origin",
          message: "Requests that change data with a session cookie need a matching Origin header",
        },
        403,
      );
    }
    return next();
  }
  return unauthorized(c);
}

function unauthorized(c: Context<ApiEnv>): Response {
  return c.json(
    { error: "unauthorized", message: "A valid admin Bearer token or session cookie is required" },
    401,
    { "WWW-Authenticate": "Bearer" },
  );
}
