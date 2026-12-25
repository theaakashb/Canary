// Node only: never import this from code bundled for Cloudflare.

import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { Readable, Transform, pipeline } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { CONNECT_TIMEOUT_CODE } from "./failure.ts";
import type { FetchLike } from "./http-check.ts";
import { BodyNotChecked, COMPRESSED_TOO_LONG, SEVERAL_ENCODINGS, compressedCounter, hasSeveralEncodings } from "./keyword.ts";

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
 * headers, with no body unless `options.readBody` is true (a keyword check).
 * Then the body streams through `fetch`-like decoding for gzip, deflate and
 * brotli, since `node:https` does not decode content encodings itself; any
 * other encoding is passed through as it came, and a body with several
 * encodings fails when read. `init.signal` aborts it.
 */
function decodersFor(header: string | null): Transform[] {
  if (header === null) return [];
  const encodings = header
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== "identity");
  const decoders: Transform[] = [];
  for (const encoding of encodings) {
    if (encoding === "gzip" || encoding === "x-gzip") decoders.push(createGunzip());
    else if (encoding === "deflate") decoders.push(createInflate());
    else if (encoding === "br") decoders.push(createBrotliDecompress());
  }
  return decoders;
}

/** Passes compressed data on until there is too much of it. */
function limitCompressed(limitBytes: number): Transform {
  const tooMuch = compressedCounter(limitBytes);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (tooMuch(chunk)) done(new BodyNotChecked(COMPRESSED_TOO_LONG));
      else done(null, chunk);
    },
  });
}

function streamingBody(res: IncomingMessage, headers: Headers, limitBytes: number | undefined): ReadableStream<Uint8Array> {
  const encoding = headers.get("content-encoding");
  if (hasSeveralEncodings(encoding)) {
    const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
    res.destroy(new BodyNotChecked(SEVERAL_ENCODINGS));
    return body;
  }
  const decoders = decodersFor(encoding);
  if (decoders.length > 0 && limitBytes !== undefined) decoders.unshift(limitCompressed(limitBytes));
  const stages: Readable[] = [res, ...decoders];
  if (decoders.length > 0) pipeline(stages, () => undefined);
  return Readable.toWeb(stages[stages.length - 1] as Readable) as unknown as ReadableStream<Uint8Array>;
}

export const insecureFetch: FetchLike = (input, init, options) =>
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
        // Without a keyword the body is never read: close the connection now.
        // HEAD answers and 204, 205 and 304 have no body either, and Response
        // refuses a body stream for those statuses.
        const method = (init.method ?? "GET").toUpperCase();
        const nullBodyStatus = status === 204 || status === 205 || status === 304;
        const wantsBody = options?.readBody === true && method !== "HEAD" && !nullBodyStatus;
        if (!wantsBody) res.destroy();
        // fetch fails on a 407 when no proxy is configured; do the same, so
        // both paths store the same message.
        if (status === 407) {
          res.destroy();
          // fetch's error for it has no message and no code; failure.ts
          // stores that shape as "HTTP 407".
          failed(new Error(""));
          return;
        }
        // Response refuses statuses outside 200-599, which fetch still reports
        // (Node's parser allows 100-999); keep the real one for the message.
        const inRange = status >= 200 && status <= 599;
        const body = wantsBody ? streamingBody(res, responseHeaders, options.bodyLimitBytes) : null;
        const response = new Response(body, { status: inRange ? status : 200, headers: responseHeaders });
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
