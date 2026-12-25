// Node only: never import this from code bundled for Cloudflare.

import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { TLSSocket } from "node:tls";
import type { FetchLike } from "./http-check.ts";
import { BodyNotChecked, COMPRESSED_TOO_LONG, SEVERAL_ENCODINGS, compressedCounter, hasSeveralEncodings } from "./keyword.ts";

/** What a request reports to the check that made it. */
interface Watch {
  onCertificate?: (validTo: number) => void;
  onChunk?: (chunk: Uint8Array) => void;
}

// `fetch` does not show its connection. Its diagnostics channels do: a request
// is created inside the call that made it, and its headers are then sent on a
// known socket, new or kept open from an earlier check. The body's chunks are
// shown as they arrived, before `fetch` unpacks them.
const caller = new AsyncLocalStorage<Watch>();
const waiting = new WeakMap<object, Watch>();
// Before 24.22.0 Node gives a socket's certificate only once, so its end date is kept.
const endDates = new WeakMap<TLSSocket, number>();

subscribe("undici:request:create", (message) => {
  const watch = caller.getStore();
  const { request } = message as { request: { method: string } };
  // CONNECT opens a tunnel through a proxy: that certificate is the proxy's own.
  if (watch && request.method !== "CONNECT") waiting.set(request, watch);
});

subscribe("undici:client:sendHeaders", (message) => {
  const { request, socket } = message as { request: object; socket: unknown };
  const onCertificate = waiting.get(request)?.onCertificate;
  if (!onCertificate || !(socket instanceof TLSSocket)) return;
  const validTo = endDates.get(socket) ?? socket.getPeerX509Certificate()?.validToDate.getTime();
  if (validTo === undefined) return;
  endDates.set(socket, validTo);
  onCertificate(validTo);
});

subscribe("undici:request:bodyChunkReceived", (message) => {
  const { request, chunk } = message as { request: object; chunk: Uint8Array };
  waiting.get(request)?.onChunk?.(chunk);
});

new Headers(); // Node loads fetch, and creates the global dispatcher, on first use.

/**
 * The connections of these requests, apart from the global pool: a full TLS
 * handshake each. On a resumed session Node shows no certificate, and a renewed
 * one would go unseen for as long as the server accepts the session. Node has
 * no public name for the class, so it is taken from its global dispatcher,
 * which also keeps the proxy settings of the environment.
 */
const noSessions = { maxCachedSessions: 0 };
const globalDispatcher = (globalThis as unknown as Record<symbol, { constructor: new (options: object) => object }>)[
  Symbol.for("undici.globalDispatcher.1")
];
const dispatcher = new globalDispatcher.constructor({ connect: noSessions, requestTls: noSessions });

/**
 * `fetch`, which also reports the end date of the certificate on the connection
 * it uses, and ends a compressed body that is too long (`bodyLimitBytes`).
 */
export const nodeFetch: FetchLike = async (input, init, options) => {
  // An http:// hop can go out on the connection to an https:// proxy, whose certificate does not count.
  const onCertificate = input.startsWith("https:") ? options?.onCertificate : undefined;
  const request = onCertificate ? ({ ...init, dispatcher } as RequestInit) : init;
  if (options?.bodyLimitBytes === undefined) {
    return onCertificate ? caller.run({ onCertificate }, () => fetch(input, request)) : fetch(input, request);
  }
  const tooMuch = compressedCounter(options.bodyLimitBytes);
  const controller = new AbortController();
  let compressed = false;
  const onChunk = (chunk: Uint8Array): void => {
    if (tooMuch(chunk) && compressed) controller.abort(new BodyNotChecked(COMPRESSED_TOO_LONG));
  };
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  const response = await caller.run({ onCertificate, onChunk }, () => fetch(input, { ...request, signal }));
  compressed = response.headers.has("content-encoding");
  // Fails the body only: the status is still judged first.
  if (hasSeveralEncodings(response.headers.get("content-encoding"))) controller.abort(new BodyNotChecked(SEVERAL_ENCODINGS));
  return response;
};
