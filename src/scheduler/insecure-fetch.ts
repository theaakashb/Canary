// Node only: never import this from code bundled for Cloudflare.

import { request } from "node:https";
import { CONNECT_TIMEOUT_CODE } from "./failure.ts";
import type { FetchLike } from "./http-check.ts";

/** fetch's own limit for opening a connection, TLS handshake included. */
export const CONNECT_TIMEOUT_MS = 10_000;

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * One HTTPS request that does not verify the server's certificate, for a
 * monitor that sets `ignore_tls`. Any certificate is accepted: self-signed,
 * expired, or for another name.
 *
 * It is never pooled: `agent: false` gives every request its own agent, so
 * its own connection and TLS session cache, closed once the headers arrive.
 * A connection or session opened without verification is therefore never
 * reused, neither by this monitor's next check nor by the global `fetch` pool
 * that verified checks use. Nothing here changes process-wide TLS settings.
 *
 * It answers like `fetch` with `redirect: "manual"`: the response's status and
 * headers, with no body (the check never reads it). `init.signal` aborts it.
 */
export const insecureFetch: FetchLike = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(input);
    if (url.protocol !== "https:") {
      reject(new TypeError("insecureFetch only sends https requests"));
      return;
    }
    const signal = init.signal ?? undefined;
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      return;
    }
    // The check stores only a fixed message per error code (see failure.ts).
    const failed = (cause: Error): void => reject(new TypeError("fetch failed", { cause }));
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    // As fetch does for `cache: "no-store"`: no cache on the way may answer.
    headers["cache-control"] ??= "no-cache";
    headers.pragma ??= "no-cache";
    const req = request(
      url.href,
      { method: init.method ?? "GET", headers, agent: false, rejectUnauthorized: false, signal },
      (res) => {
        const responseHeaders = new Headers();
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
          try {
            responseHeaders.append(res.rawHeaders[i] as string, res.rawHeaders[i + 1] as string);
          } catch {
            // A header value fetch would refuse; the check reads only Location.
          }
        }
        const status = res.statusCode ?? 0;
        // Close the connection without reading the body.
        res.destroy();
        // fetch fails on a 407 when no proxy is configured; do the same, so
        // both paths store the same message.
        if (status === 407) {
          // fetch's error for it has no message and no code; failure.ts
          // stores that shape as "HTTP 407".
          failed(new Error(""));
          return;
        }
        // Response refuses statuses outside 200-599, which fetch still reports
        // (Node's parser allows 100-999); keep the real one for the message.
        const inRange = status >= 200 && status <= 599;
        const response = new Response(null, { status: inRange ? status : 200, headers: responseHeaders });
        if (!inRange) Object.defineProperty(response, "status", { value: status });
        resolve(response);
      },
    );
    // Like fetch, give up on a connection not open within 10 s, so a stalled
    // handshake fails the same way on both paths.
    req.on("socket", (socket) => {
      const timer = setTimeout(
        () => req.destroy(coded("connect timeout", CONNECT_TIMEOUT_CODE)),
        CONNECT_TIMEOUT_MS,
      );
      socket.once("secureConnect", () => clearTimeout(timer));
      socket.once("close", () => clearTimeout(timer));
    });
    // A 101 answer: Node would destroy the request without an error.
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      failed(coded("bad upgrade", "UND_ERR_SOCKET"));
    });
    req.on("error", (error) => failed(error));
    // Anything else that ends the request without a response or an error
    // must still settle it; after a response this does nothing.
    req.on("close", () => failed(coded("other side closed", "UND_ERR_SOCKET")));
    req.end();
  });
