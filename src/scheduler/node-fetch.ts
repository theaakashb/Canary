// Node only: never import this from code bundled for Cloudflare.

import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { TLSSocket } from "node:tls";
import type { FetchLike, FetchOptions } from "./http-check.ts";

type OnCertificate = NonNullable<FetchOptions["onCertificate"]>;

// `fetch` does not show its connection. Its diagnostics channels do: a request
// is created inside the call that made it, and its headers are then sent on a
// known socket, new or kept open from an earlier check.
const caller = new AsyncLocalStorage<OnCertificate>();
const waiting = new WeakMap<object, OnCertificate>();

subscribe("undici:request:create", (message) => {
  const onCertificate = caller.getStore();
  if (onCertificate) waiting.set((message as { request: object }).request, onCertificate);
});

subscribe("undici:client:sendHeaders", (message) => {
  const { request, socket } = message as { request: object; socket: unknown };
  const onCertificate = waiting.get(request);
  if (!onCertificate || !(socket instanceof TLSSocket)) return;
  const validTo = socket.getPeerX509Certificate()?.validToDate.getTime();
  if (validTo !== undefined) onCertificate(validTo);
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

/** `fetch`, which also reports the end date of the certificate on the connection it uses. */
export const nodeFetch: FetchLike = (input, init, options) =>
  options?.onCertificate ? caller.run(options.onCertificate, () => fetch(input, { ...init, dispatcher } as RequestInit)) : fetch(input, init);
