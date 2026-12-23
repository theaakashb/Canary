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

/** The response with the page headers added. Headers already set are kept. */
export function withPageHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(PAGE_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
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
