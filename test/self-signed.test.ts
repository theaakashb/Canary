// `ignore_tls`: a pull monitor that accepts a certificate it cannot verify,
// against real local HTTPS servers whose self-signed certificate is made by
// openssl when the suite starts. The key lives only in memory and in a
// temporary directory removed straight away; nothing is committed.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import { runHttpCheck } from "../src/scheduler/http-check.ts";
import { insecureFetch } from "../src/scheduler/insecure-fetch.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import { startNodeScheduler } from "../src/scheduler/node-timer.ts";
import { runTick, type TickReport } from "../src/scheduler/tick.ts";
import type { MonitorRecord, ResultEntry } from "../src/state/engine.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getMonitor,
  insertMonitor,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const H = 1_700_006_400_000;
const NODE: TickLimits = { ...NODE_LIMITS, maxTimeoutMs: 3000, deadlineMs: 10_000 };

interface TlsTarget {
  /** `https://<address>:<port>`. */
  base: string;
  /** TLS handshakes completed. */
  handshakes(): number;
  /** Requests answered on a connection that had already carried one. */
  reusedRequests(): number;
  /** The connections that carried a request, closed or not. */
  openConnections(): number;
  close(): Promise<void>;
}

function makeCertificate(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "canary-tls-"));
  try {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
        "-subj", "/CN=self-signed.example",
        "-addext", "subjectAltName=DNS:self-signed.example,IP:127.0.0.1,IP:127.0.0.2",
        "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "cert.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function startTlsTarget(credentials: { key: string; cert: string }, host: string): Promise<TlsTarget> {
  let handshakes = 0;
  let reused = 0;
  const served = new WeakMap<object, number>();
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer(credentials, (request, response) => {
    const socket = request.socket;
    const count = (served.get(socket) ?? 0) + 1;
    served.set(socket, count);
    if (count > 1) reused += 1;
    const url = new URL(request.url ?? "/", "https://target.example");
    if (url.pathname === "/dead") return;
    if (url.pathname === "/redirect") {
      response.writeHead(302, { location: url.searchParams.get("to") ?? "/ok" }).end();
      return;
    }
    response.writeHead(url.pathname === "/ok" ? 200 : 404, { "keep-alive": "timeout=30" }).end("ok");
  });
  server.keepAliveTimeout = 30_000;
  server.on("secureConnection", (socket) => {
    handshakes += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `https://${host}:${port}`,
    handshakes: () => handshakes,
    reusedRequests: () => reused,
    openConnections: () => sockets.size,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let sqlite: TestBackend;
let d1: TestBackend;
let target: TlsTarget;
let other: TlsTarget;

before(async () => {
  const credentials = makeCertificate();
  sqlite = await createSqliteBackend();
  d1 = await createD1Backend();
  target = await startTlsTarget(credentials, "127.0.0.1");
  // The same certificate on another loopback address: another host to Canary.
  other = await startTlsTarget(credentials, "127.0.0.2");
});

after(async () => {
  await target.close();
  await other.close();
  await sqlite.close();
  await d1.close();
});

beforeEach(async () => {
  resetVisibilityCache();
  resetPublicStatusCache();
  for (const backend of [sqlite, d1]) {
    await resetBackend(backend.adapter);
    await backend.adapter.prepare("DELETE FROM settings").run();
    await backend.adapter
      .prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1")
      .run();
  }
});

function lastResult(row: MonitorRecord): ResultEntry | undefined {
  const results = JSON.parse(row.results) as ResultEntry[];
  return results[results.length - 1];
}

function pullSeed(id: string, url: string, ignoreTls: boolean): Partial<MonitorRecord> & { id: string } {
  return { id, type: "pull", url, interval_seconds: 60, grace_seconds: 0, timeout_ms: 3000, ignore_tls: ignoreTls ? 1 : 0 };
}

// ------------------------------------------------------------------- checks

test("a self-signed target is up with ignore_tls and down without it, in the same tick", async () => {
  const adapter = sqlite.adapter;
  await insertMonitor(adapter, pullSeed("trusting", `${target.base}/ok`, true));
  await insertMonitor(adapter, pullSeed("verifying", `${target.base}/ok`, false));
  const report = await runTick(adapter, { limits: NODE, now: H, insecureFetch });
  assert.equal(report.results, 2);

  const trusting = lastResult(await getMonitor(adapter, "trusting"));
  assert.equal(trusting?.status, "up", trusting?.message);
  assert.equal(trusting?.message, "HTTP 200");
  const verifying = lastResult(await getMonitor(adapter, "verifying"));
  assert.equal(verifying?.status, "down");
  assert.match(verifying?.message ?? "", /network error: .*certificate/i);
});

test("a connection opened without verification is never reused, by any monitor", async () => {
  const handshakesBefore = target.handshakes();
  const reusedBefore = target.reusedRequests();
  const trusting = { ...(await insertMonitor(sqlite.adapter, pullSeed("t", `${target.base}/ok`, true))) };
  const verifying = { ...(await insertMonitor(sqlite.adapter, pullSeed("v", `${target.base}/ok`, false))) };
  for (let round = 0; round < 3; round++) {
    const up = await runHttpCheck(trusting, NODE, { fetch, insecureFetch });
    assert.equal(up.result?.status, "up", up.result?.message);
    // The verified check right after must open its own connection and fail.
    const down = await runHttpCheck(verifying, NODE, { fetch, insecureFetch });
    assert.equal(down.result?.status, "down");
    assert.match(down.result?.message ?? "", /certificate/i);
  }
  // Each unverified request made its own handshake and carried one request.
  assert.equal(target.reusedRequests() - reusedBefore, 0);
  assert.equal(target.handshakes() - handshakesBefore, 3, "a new handshake per unverified check");
  // And it closed its connection once the headers arrived.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(target.openConnections(), 0);
});

test("a redirect on the monitor's own host skips verification; one to another host is verified", async () => {
  const row = { ...(await insertMonitor(sqlite.adapter, pullSeed("r", `${target.base}/redirect?to=/ok`, true))), follow_redirects: 1 };
  const same = await runHttpCheck(row, NODE, { fetch, insecureFetch });
  assert.equal(same.result?.status, "up", same.result?.message);
  assert.equal(same.subrequests, 2);

  const away = { ...row, url: `${target.base}/redirect?to=${encodeURIComponent(`${other.base}/ok`)}` };
  const outcome = await runHttpCheck(away, NODE, { fetch, insecureFetch });
  assert.equal(outcome.result?.status, "down");
  assert.match(outcome.result?.message ?? "", /certificate/i);
  assert.equal(outcome.subrequests, 2);
});

test("without an insecure fetcher (Cloudflare) an ignore_tls monitor is down without a request", async () => {
  let calls = 0;
  const row = { ...(await insertMonitor(sqlite.adapter, pullSeed("cf", `${target.base}/ok`, true))) };
  const outcome = await runHttpCheck(row, { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true }, {
    fetch: (input, init) => {
      calls += 1;
      return fetch(input, init);
    },
  });
  assert.equal(outcome.result?.status, "down");
  assert.match(outcome.result?.message ?? "", /cannot skip certificate verification/);
  assert.equal(calls, 0);
  assert.equal(outcome.subrequests, 0);
});

test("an ignore_tls check keeps the timeout, and the insecure fetcher sends only https", async () => {
  const row = { ...(await insertMonitor(sqlite.adapter, pullSeed("slow", `${target.base}/dead`, true))), timeout_ms: 200 };
  const outcome = await runHttpCheck(row, NODE, { fetch, insecureFetch });
  assert.equal(outcome.result?.status, "down");
  assert.equal(outcome.result?.message, "timeout after 200 ms");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(insecureFetch(`${target.base}/ok`, { method: "GET", signal: controller.signal }));
  await assert.rejects(insecureFetch("http://127.0.0.1:1/", { method: "GET" }), /only sends https/);
});

test("the Node timer uses the insecure fetcher by default", async () => {
  await insertMonitor(sqlite.adapter, pullSeed("timer", `${target.base}/ok`, true));
  let report: TickReport | undefined;
  const scheduler = startNodeScheduler(sqlite.adapter, { limits: NODE, periodMs: 60_000, onTick: (tick) => (report ??= tick) });
  for (let waited = 0; report === undefined && waited < 5000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  await scheduler.stop();
  assert.equal(report?.results, 1);
  const result = lastResult(await getMonitor(sqlite.adapter, "timer"));
  assert.equal(result?.status, "up", result?.message);
});

// ---------------------------------------------------------------------- API

function envFor(backend: TestBackend): ApiBindings {
  return { DB: backend.adapter, ADMIN_TOKEN, TARGET: backend === d1 ? "cloudflare" : "node" };
}

async function call(env: ApiBindings, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${ADMIN_TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.fetch(
    new Request(`https://canary.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
  );
}

const PULL = { name: "Router - Example", type: "pull", interval_seconds: 60, url: "https://192.168.1.1/" };

test("on Docker/Node the API takes ignore_tls on create and update and shows it, off by default", async () => {
  const env = envFor(sqlite);
  const plain = await call(env, "POST", "/api/v1/monitors", PULL);
  assert.equal(plain.status, 201);
  assert.equal(((await plain.json()) as { ignore_tls: boolean }).ignore_tls, false);

  const created = await call(env, "POST", "/api/v1/monitors", { ...PULL, name: "NAS - Example", ignore_tls: true });
  assert.equal(created.status, 201, await created.clone().text());
  const monitor = (await created.json()) as { id: string; ignore_tls: boolean };
  assert.equal(monitor.ignore_tls, true);
  const read = (await (await call(env, "GET", `/api/v1/monitors/${monitor.id}`)).json()) as { ignore_tls: boolean };
  assert.equal(read.ignore_tls, true);

  // A failure counted under verification does not count once it is off, and the reverse.
  await sqlite.adapter.prepare("UPDATE monitors SET fail_count = 1 WHERE id = ?").bind(monitor.id).run();
  const off = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { ignore_tls: false });
  assert.equal(off.status, 200);
  const updated = (await off.json()) as { ignore_tls: boolean; fail_count: number };
  assert.equal(updated.ignore_tls, false);
  assert.equal(updated.fail_count, 0);

  const bad = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { ignore_tls: 1 });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /ignore_tls must be a boolean/);
});

test("ignore_tls is refused on push monitors", async () => {
  for (const backend of [sqlite, d1]) {
    const env = envFor(backend);
    const refused = await call(env, "POST", "/api/v1/monitors", { name: "Job - Example", type: "push", interval_seconds: 60, ignore_tls: true });
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /ignore_tls is only allowed for pull monitors/);
    const push = await call(env, "POST", "/api/v1/monitors", { name: "Job - Example", type: "push", interval_seconds: 60 });
    const { id } = (await push.json()) as { id: string };
    const patched = await call(env, "PATCH", `/api/v1/monitors/${id}`, { ignore_tls: true });
    assert.equal(patched.status, 400);
  }
});

test("on Cloudflare the API refuses ignore_tls with the reason, and false is accepted", async () => {
  const env = envFor(d1);
  const refused = await call(env, "POST", "/api/v1/monitors", { ...PULL, url: "https://self-signed.example/", ignore_tls: true });
  assert.equal(refused.status, 400);
  const body = (await refused.json()) as { error: string; message: string };
  assert.equal(body.error, "invalid_request");
  assert.match(body.message, /not available on Cloudflare: Workers always verify/);

  const created = await call(env, "POST", "/api/v1/monitors", { ...PULL, url: "https://self-signed.example/", ignore_tls: false });
  assert.equal(created.status, 201);
  const { id } = (await created.json()) as { id: string };
  const patched = await call(env, "PATCH", `/api/v1/monitors/${id}`, { ignore_tls: true });
  assert.equal(patched.status, 400);
  assert.match(await patched.text(), /not available on Cloudflare/);
});

test("the public status endpoint does not reveal ignore_tls", async () => {
  const env = envFor(sqlite);
  assert.equal((await call(env, "POST", "/api/v1/monitors", { ...PULL, ignore_tls: true })).status, 201);
  assert.equal((await call(env, "PATCH", "/api/v1/settings", { visibility: "details" })).status, 200);
  const response = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /Router - Example/);
  assert.doesNotMatch(text, /ignore_tls|certificate|tls/i);
});
