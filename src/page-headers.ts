// Headers for the page and its files, the same on both targets. Monitor
// names, messages and addresses are untrusted text: the page never inserts
// them as HTML, and this policy also refuses any script, style, font or
// connection that does not come from Canary itself, and framing by others.

export const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": PAGE_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

/**
 * How long a browser may keep a file without asking again. Files whose names
 * contain a content hash never change under that name, so they may be kept
 * for ever. Every file with a fixed name (the pages, the public page's
 * script, shared code, stylesheet and fonts) must be checked with the server
 * on each visit, so an upgrade never leaves an old script beside a new page.
 */
export function pageCacheControl(pathname: string): string {
  return isHashedAssetPath(pathname) ? "public, max-age=31536000, immutable" : "no-cache";
}

/** A built file whose name holds a content hash: it never changes under that name. */
export function isHashedAssetPath(pathname: string): boolean {
  return /^\/assets\/[A-Za-z0-9._-]+$/.test(pathname);
}

/** The answer for a file that does not exist: never cached, never the admin page. */
export function assetNotFound(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

/**
 * The response with the page headers and its cache policy. Other headers
 * already set are kept. Only a successful answer may be kept for ever: a
 * missing file, or an HTML page where a script was asked for, is `no-store`.
 */
export function withPageHeaders(response: Response, pathname: string): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(PAGE_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  const htmlForAsset = isHashedAssetPath(pathname) && /text\/html/i.test(headers.get("Content-Type") ?? "");
  // 304 Not Modified is a successful revalidation, not a missing file.
  const ok = response.ok || response.status === 304;
  if (!ok || htmlForAsset || headers.get("Cache-Control") === "no-store") headers.set("Cache-Control", "no-store");
  else headers.set("Cache-Control", pageCacheControl(pathname));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The built file for a public status page path, and the content type it must
 * have. `/status` is the page itself, `status.html` in the build.
 */
export function publicPageFile(pathname: string): { file: string; type: RegExp } {
  if (pathname === "/status") return { file: "status.html", type: /^text\/html/ };
  const file = pathname.slice(1);
  if (file.endsWith(".js")) return { file, type: /javascript/ };
  if (file.endsWith(".css")) return { file, type: /^text\/css/ };
  return { file, type: /^font\/woff2/ };
}
