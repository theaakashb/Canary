// Shared parts of the network gate: which paths skip it and the 403 page.

const PUSH_TOKEN_SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * Push senders can be anywhere, so the push endpoint is outside the gate and
 * relies on its token alone. Only the exact shapes the push routes serve skip
 * it: `/api/push` and `/api/push/` for a Bearer token, and `/api/push/<token>`
 * with at most one trailing slash, where the token uses only push-token
 * characters (`A-Z`, `a-z`, `0-9`, `_`, `-`). Deeper paths, double slashes,
 * percent-encoding and other spellings stay inside the gate.
 */
export function isPushPath(pathname: string): boolean {
  if (pathname === "/api/push" || pathname === "/api/push/") return true;
  const prefix = "/api/push/";
  if (!pathname.startsWith(prefix)) return false;
  const rest = pathname.slice(prefix.length);
  const segment = rest.endsWith("/") ? rest.slice(0, -1) : rest;
  return PUSH_TOKEN_SEGMENT.test(segment);
}

/**
 * The exact read-only paths of the public status page and its endpoint. They
 * pass the gate only for GET requests and only while public visibility is not
 * `off`; any other path, method, trailing slash, prefix or percent-encoding
 * stays behind the gate.
 *
 * The public page is served at `/status`, separate from the admin page, with
 * its script, the code it shares with the admin page, its stylesheet and its
 * three fonts. The build refuses to give the public page any other file (see
 * `vite.client.ts`). Any further asset path must be added here as an exact
 * path, never as a prefix.
 */
export const PUBLIC_STATUS_PATHS: readonly string[] = [
  "/api/status",
  "/status",
  "/status/app.js",
  "/status/shared.js",
  "/status/app.css",
  "/status/fonts/Doto.woff2",
  "/status/fonts/Geist.woff2",
  "/status/fonts/GeistMono.woff2",
];

export function isPublicStatusPath(pathname: string): boolean {
  return PUBLIC_STATUS_PATHS.includes(pathname);
}

/**
 * The status badge: one exact shape, `/api/badge/<id>.svg`, where the id is
 * letters, digits, `_` or `-` (1 to 64) and the extension is lower-case `.svg`.
 * It passes the gate only for GET and only while public visibility is not
 * `off`; any other spelling, method, extension or deeper path stays behind it.
 */
export const PUBLIC_BADGE_PATH = /^\/api\/badge\/[A-Za-z0-9_-]{1,64}\.svg$/;

export function isPublicBadgePath(pathname: string): boolean {
  return PUBLIC_BADGE_PATH.test(pathname);
}

/**
 * The public page's own paths. They are served only from the public page's
 * own built files, and answer 404 when a file is missing, so the admin page is
 * never served at a path that passes the gate.
 */
export function isPublicStatusPagePath(pathname: string): boolean {
  return pathname !== "/api/status" && isPublicStatusPath(pathname);
}

export function publicStatusPageNotFound(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Whether a request is eligible for the public-status gate exemption (the status endpoint, the page and its files, or a badge). */
export function isPublicStatusRequest(request: Request): boolean {
  if (request.method !== "GET") return false;
  const pathname = new URL(request.url).pathname;
  return isPublicStatusPath(pathname) || isPublicBadgePath(pathname);
}

export type Refusal =
  /** The client's address is not in `ALLOWED_CLIENTS`. */
  | { kind: "not-allowed"; address: string }
  /** The request carries forwarding headers but its sender is not in `TRUSTED_PROXIES`. */
  | { kind: "untrusted-proxy"; address: string }
  /** A trusted proxy sent no usable `X-Forwarded-For`. */
  | { kind: "no-forwarded-address"; address: string }
  /** The platform gave no client address. */
  | { kind: "unknown-address" };

/**
 * The 403 page names the refused address and the setting to change, and
 * nothing else: no list contents, no version, no other configuration.
 */
export function refusalResponse(refusal: Refusal): Response {
  const body = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Access denied</title></head>
<body>
<h1>Access denied</h1>
<p>${refusalMessage(refusal)}</p>
</body>
</html>
`;
  return new Response(body, {
    status: 403,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function refusalMessage(refusal: Refusal): string {
  switch (refusal.kind) {
    case "not-allowed":
      return `Your address <code>${escapeHtml(refusal.address)}</code> is not allowed. To let it in, add it to <code>ALLOWED_CLIENTS</code>.`;
    case "untrusted-proxy":
      return `This request was forwarded by <code>${escapeHtml(refusal.address)}</code>, which is not a trusted proxy. To accept requests it forwards, add it to <code>TRUSTED_PROXIES</code>.`;
    case "no-forwarded-address":
      return `The trusted proxy <code>${escapeHtml(refusal.address)}</code> did not send a valid <code>X-Forwarded-For</code> address. Make the proxy send it, or remove the proxy from <code>TRUSTED_PROXIES</code>.`;
    case "unknown-address":
      return "Canary could not tell which address this request came from. Access is set by <code>ALLOWED_CLIENTS</code>.";
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
