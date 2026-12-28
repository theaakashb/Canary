// The verified (fetch) and unverified (insecureFetch) paths store the same
// fixed message for the same failure, so a public message never shows which
// path ran, and never the library's raw text.
//
// This file runs in its own process and trusts the test certificate for
// fetch (tls.setDefaultCACertificates), so both paths reach the same servers
// and fail for the server's reason, not the certificate's.

import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createNetServer, type AddressInfo, type Server, type Socket } from "node:net";
import { after, before, test } from "node:test";
import tls from "node:tls";
import { FAILURE, failureMessage } from "../src/scheduler/failure.ts";
import { runHttpCheck } from "../src/scheduler/http-check.ts";
import { insecureFetch } from "../src/scheduler/insecure-fetch.ts";
import { NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import type { MonitorRecord } from "../src/state/engine.ts";
import { makeCertificate } from "./helpers/tls.ts";

const NODE: TickLimits = { ...NODE_LIMITS, maxTimeoutMs: 30_000 };
const servers: Server[] = [];
const openSockets = new Set<Socket>();
let credentials: { key: string; cert: string };

before(() => {
  credentials = makeCertificate();
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), credentials.cert]);
});

after(async () => {
  for (const socket of openSockets) socket.destroy();
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function track(server: Server): Server {
  server.on("connection", (socket: Socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
  });
  servers.push(server);
  return server;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

/** A TLS server that answers the first request bytes with `onRequest`. */
function tlsServer(onRequest: (socket: tls.TLSSocket) => void): Promise<string> {
  const server = tls.createServer(credentials, (socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => onRequest(socket));
  });
  return listen(track(server));
}

function row(url: string, ignoreTls: boolean, timeoutMs: number): MonitorRecord {
  return {
    id: "m",
    name: "Example",
    type: "pull",
    interval_seconds: 60,
    grace_seconds: 0,
    url,
    method: "GET",
    expected_status: null,
    timeout_ms: timeoutMs,
    latency_threshold_ms: null,
    follow_redirects: 0,
    ignore_tls: ignoreTls ? 1 : 0,
    basic_auth: null,
    request_headers: null,
    keyword: null,
    keyword_inverted: 0,
    json_path: null,
    json_value: null,
    failures_for_down: 2,
    on_public_page: 1,
    group_name: null,
    copied_from: null,
    sync_alerts: 0,
    push_token: null,
    notify_type: null,
    notify_service: null,
    notify_ntfy_token: null,
    notify_webhook_url: null,
    notify_telegram_bot_token: null,
    notify_telegram_chat_id: null,
    notify_telegram_thread_id: null,
    notify_telegram_silent: 0,
    remind_hours: null,
    visibility: "off",
    paused: 0,
    paused_until: null,
    up_since: null,
    pause_reason: null,
    state: null,
    last_state: null,
    own_state: null,
    own_message: null,
    own_at: null,
    fail_count: 0,
    subchecks: "[]",
    results: "[]",
    evaluated_at: null,
    deadline_at: null,
    open_hour: 0,
    up_ms: 0,
    degraded_ms: 0,
    down_ms: 0,
    push_hour_start: 0,
    push_hour_count: 0,
    push_limit_per_hour: 120,
    rev: "r",
    created_at: 0,
    updated_at: 0,
  };
}

/** The message each path stores for `url`. */
async function bothPaths(url: string, timeoutMs = 3000): Promise<{ verified: string; unverified: string }> {
  const [verified, unverified] = await Promise.all(
    [false, true].map(async (ignoreTls) => {
      const outcome = await runHttpCheck(row(url, ignoreTls, timeoutMs), NODE, { fetch, insecureFetch });
      assert.equal(outcome.result?.status, "down");
      return outcome.result?.message ?? "";
    }),
  );
  return { verified: verified as string, unverified: unverified as string };
}

const CASES: { name: string; expected: string; timeoutMs?: number; url: () => Promise<string> }[] = [
  { name: "closed without an answer", expected: FAILURE.closed, url: () => tlsServer((socket) => socket.end()) },
  {
    name: "reset",
    expected: FAILURE.closed,
    // The TCP socket under the TLS one, reset with an RST.
    url: () => tlsServer((socket) => (socket as unknown as { _parent: Socket })._parent.resetAndDestroy()),
  },
  {
    name: "malformed response",
    expected: FAILURE.invalidResponse,
    url: () => tlsServer((socket) => socket.end("garbage nonsense\r\n\r\n")),
  },
  {
    name: "oversized headers",
    expected: FAILURE.invalidResponse,
    url: () => tlsServer((socket) => socket.end(`HTTP/1.1 200 OK\r\nX-Big: ${"a".repeat(200_000)}\r\n\r\n`)),
  },
  {
    name: "407",
    expected: FAILURE.proxyAuth,
    url: () => tlsServer((socket) => socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n")),
  },
  {
    name: "plain HTTP on the TLS port",
    expected: FAILURE.tls,
    url: () => listen(track(createHttpServer((_request, response) => response.end("plain")) as unknown as Server)),
  },
  {
    name: "refused",
    expected: FAILURE.refused,
    url: async () => {
      const probe = createNetServer();
      const url = await listen(probe);
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      return url;
    },
  },
  {
    name: "stalled handshake, under the check's timeout",
    expected: "timeout after 500 ms",
    timeoutMs: 500,
    url: () => listen(track(createNetServer(() => undefined))),
  },
  {
    // fetch gives up connecting after 10 s; the unverified path does the same.
    name: "stalled handshake, past fetch's 10 s connect timeout",
    expected: FAILURE.connectTimeout,
    timeoutMs: 14_000,
    url: () => listen(track(createNetServer(() => undefined))),
  },
];

for (const failure of CASES) {
  test(`both paths store the same message: ${failure.name}`, { timeout: 20_000 }, async () => {
    const url = await failure.url();
    const { verified, unverified } = await bothPaths(url, failure.timeoutMs);
    assert.equal(verified, failure.expected);
    assert.equal(unverified, failure.expected);
  });
}

test("a good answer is up on both paths", async () => {
  const url = await tlsServer((socket) => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"));
  for (const ignoreTls of [false, true]) {
    const outcome = await runHttpCheck(row(url, ignoreTls, 3000), NODE, { fetch, insecureFetch });
    assert.equal(outcome.result?.message, "HTTP 200");
  }
});

test("a certificate failure names which one: a trusted certificate for another name is not 'self-signed'", async () => {
  // The test certificate is trusted here, and names 127.0.0.1 and 127.0.0.2 only.
  const server = track(tls.createServer(credentials, (socket) => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.3", resolve));
  const url = `https://127.0.0.3:${(server.address() as AddressInfo).port}/`;
  const verified = await runHttpCheck(row(url, false, 3000), NODE, { fetch, insecureFetch });
  assert.equal(verified.result?.message, `${FAILURE.certificate} (ERR_TLS_CERT_ALTNAME_INVALID)`);
  const unverified = await runHttpCheck(row(url, true, 3000), NODE, { fetch, insecureFetch });
  assert.equal(unverified.result?.message, "HTTP 200");
});

test("of several addresses tried for one name, a real error keeps the most useful failure", async () => {
  // A name that resolves to an IPv6 address without a route, then to an IPv4
  // port that refuses: Node's AggregateError carries the first one's code.
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const error = await new Promise<Error>((resolve) => {
    const socket = connect({
      host: "two-addresses.example.test",
      port,
      autoSelectFamily: true,
      lookup: (_name, _options, callback) =>
        (callback as (error: null, addresses: { address: string; family: number }[]) => void)(null, [
          { address: "100::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ]),
    });
    socket.once("error", resolve);
  });
  assert.ok(error instanceof AggregateError, String(error));
  const codes = error.errors.map((item: { code?: string }) => item.code);
  assert.equal(codes.at(-1), "ECONNREFUSED");
  assert.notEqual((error as { code?: string }).code, "ECONNREFUSED", `codes ${codes.join(",")}`);
  assert.equal(failureMessage(new TypeError("fetch failed", { cause: error })), FAILURE.refused);
});

test("failures map by code or class to fixed messages, never the raw text", () => {
  const wrapped = (cause: unknown) => new TypeError("fetch failed", { cause });
  const coded = (code: string) => Object.assign(new Error(`${code} 10.0.0.5:443 secret detail`), { code });
  assert.equal(failureMessage(wrapped(coded("ENOTFOUND"))), FAILURE.dns);
  assert.equal(failureMessage(wrapped(coded("EAI_AGAIN"))), FAILURE.dns);
  assert.equal(failureMessage(wrapped(coded("EHOSTUNREACH"))), FAILURE.unreachable);
  assert.equal(failureMessage(wrapped(coded("ENETUNREACH"))), FAILURE.unreachable);
  // Node gives an AggregateError the code of its first failure, as here.
  const aggregate = (codes: string[]) => Object.assign(new AggregateError(codes.map(coded)), { code: codes[0] });
  assert.equal(failureMessage(wrapped(aggregate(["ECONNREFUSED", "ECONNREFUSED"]))), FAILURE.refused);
  // An unreachable IPv6 address and an IPv4 address that refuses: the refusal says more.
  assert.equal(failureMessage(wrapped(aggregate(["ENETUNREACH", "ECONNREFUSED"]))), FAILURE.refused);
  assert.equal(failureMessage(wrapped(aggregate(["ETIMEDOUT", "CERT_HAS_EXPIRED"]))), `${FAILURE.certificate} (CERT_HAS_EXPIRED)`);
  assert.equal(failureMessage(wrapped(aggregate(["ENETUNREACH", "EUNKNOWN_NEW"]))), FAILURE.unreachable);
  // A certificate failure names which one, so an expired certificate does not read as self-signed.
  for (const code of ["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNSPECIFIED", "CRL_HAS_EXPIRED", "ERROR_IN_CERT_NOT_AFTER_FIELD"]) {
    assert.equal(failureMessage(wrapped(coded(code))), `${FAILURE.certificate} (${code})`, code);
  }
  // Only fetch's bare 407 error reads as a 407.
  assert.equal(failureMessage(wrapped(new Error(""))), FAILURE.proxyAuth);
  assert.equal(failureMessage(new TypeError("fetch failed", { cause: new TypeError("") })), "network error (TypeError)");
  assert.equal(failureMessage(wrapped(wrapped(new Error("")))), "network error (Error)");
  assert.equal(failureMessage(new TypeError("other", { cause: new Error("") })), "network error (Error)");
  assert.equal(failureMessage(wrapped(coded("ERR_SSL_WRONG_VERSION_NUMBER"))), FAILURE.tls);
  assert.equal(failureMessage(wrapped(coded("HPE_INVALID_CONSTANT"))), FAILURE.invalidResponse);
  assert.equal(failureMessage(wrapped(coded("UND_ERR_RES_CONTENT_LENGTH_MISMATCH"))), FAILURE.invalidResponse);
  // Unknown failures keep their code, or a short cause, never an address.
  assert.equal(failureMessage(wrapped(coded("ERR_SOMETHING_NEW"))), "network error (ERR_SOMETHING_NEW)");
  assert.equal(failureMessage(wrapped(coded("toString"))), "network error (Error)", "no inherited keys, no address");
  assert.equal(failureMessage(wrapped(new Error("bad port"))), "network error (bad port)");
  assert.equal(failureMessage(wrapped(new Error("connect to 10.0.0.5 failed"))), "network error (Error)");
  assert.equal(failureMessage("plain text"), "network error (string)");
});
