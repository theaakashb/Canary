// `ignore_tls`: a pull monitor that accepts a certificate it cannot verify,
// against real local HTTPS servers whose self-signed certificate is made by
// openssl when the suite starts. The key lives only in memory and in a
// temporary directory removed straight away; nothing is committed.

import assert from "node:assert/strict";
import { createServer, type Server } from "node:https";
import { createServer as createNetServer, type AddressInfo } from "node:net";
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
import { makeCertificate } from "./helpers/tls.ts";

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
  /** The headers of the last request. */
  lastHeaders(): Record<string, string | string[] | undefined>;
  close(): Promise<void>;
}

async function startTlsTarget(credentials: { key: string; cert: string; ciphers?: string }, host: string): Promise<TlsTarget> {
  let handshakes = 0;
  let reused = 0;
  let lastHeaders: Record<string, string | string[] | undefined> = {};
  const served = new WeakMap<object, number>();
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer(credentials, (request, response) => {
    const socket = request.socket;
    const count = (served.get(socket) ?? 0) + 1;
    served.set(socket, count);
    if (count > 1) reused += 1;
    const url = new URL(request.url ?? "/", "https://target.example");
    lastHeaders = { ...request.headers };
    if (url.pathname === "/dead") return;
    if (url.pathname === "/upgrade") {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      return;
    }
    if (url.pathname === "/close") {
      socket.destroy();
      return;
    }
    if (url.pathname === "/status") {
      response.writeHead(Number(url.searchParams.get("code"))).end();
      return;
    }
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
    lastHeaders: () => lastHeaders,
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
  assert.equal(verifying?.message, "certificate error (DEPTH_ZERO_SELF_SIGNED_CERT)");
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
    assert.equal(down.result?.message, "certificate error (DEPTH_ZERO_SELF_SIGNED_CERT)");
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
  assert.equal(outcome.result?.message, "certificate error (DEPTH_ZERO_SELF_SIGNED_CERT)");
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
  assert.equal(outcome.result?.message, "this check is not supported on this target");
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

test("a 101 answer or a closed connection settles the check, and the scheduler carries on", async () => {
  await insertMonitor(sqlite.adapter, pullSeed("upgrade", `${target.base}/upgrade`, true));
  await insertMonitor(sqlite.adapter, pullSeed("closed", `${target.base}/close`, true));
  await insertMonitor(sqlite.adapter, pullSeed("healthy", `${target.base}/ok`, true));
  const reports: TickReport[] = [];
  // A slack of a whole interval makes every monitor due on every tick.
  const scheduler = startNodeScheduler(sqlite.adapter, {
    limits: { ...NODE, dueSlackMs: 60_000 },
    periodMs: 200,
    onTick: (report) => reports.push(report),
  });
  for (let waited = 0; reports.length < 2 && waited < 8000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  const stopped = await Promise.race([
    scheduler.stop().then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  assert.equal(stopped, true, "stop() resolves");
  assert.ok(reports.length >= 2, `the next tick ran (${reports.length} ticks)`);
  assert.equal(reports[0]?.results, 3);
  const upgrade = lastResult(await getMonitor(sqlite.adapter, "upgrade"));
  assert.equal(upgrade?.status, "down");
  assert.equal(upgrade?.message, "connection closed", "as fetch reports a 101");
  const closed = lastResult(await getMonitor(sqlite.adapter, "closed"));
  assert.equal(closed?.status, "down");
  assert.equal(closed?.message, "connection closed");
  const healthy = lastResult(await getMonitor(sqlite.adapter, "healthy"));
  assert.equal(healthy?.status, "up", healthy?.message);
});

test("unusual statuses and connection errors read as they do on the verified path", async () => {
  const row = { ...(await insertMonitor(sqlite.adapter, pullSeed("odd", `${target.base}/status?code=999`, true))) };
  for (const code of [600, 999, 404]) {
    const outcome = await runHttpCheck({ ...row, url: `${target.base}/status?code=${code}` }, NODE, { fetch, insecureFetch });
    assert.equal(outcome.result?.message, `HTTP ${code}, expected 2xx`);
  }
  // A closed port: the same message from either path.
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const freePort = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const refused = `https://127.0.0.1:${freePort}/`;
  const verified = await runHttpCheck({ ...row, url: refused, ignore_tls: 0 }, NODE, { fetch, insecureFetch });
  const unverified = await runHttpCheck({ ...row, url: refused }, NODE, { fetch, insecureFetch });
  assert.equal(verified.result?.message, "connection refused");
  assert.equal(unverified.result?.message, verified.result?.message);
});

test("an unverified check asks caches not to answer it", async () => {
  const row = { ...(await insertMonitor(sqlite.adapter, pullSeed("nocache", `${target.base}/ok`, true))) };
  assert.equal((await runHttpCheck(row, NODE, { fetch, insecureFetch })).result?.status, "up");
  assert.equal(target.lastHeaders()["cache-control"], "no-cache");
  assert.equal(target.lastHeaders().pragma, "no-cache");
});

test("on Cloudflare a row with ignore_tls stores a message that does not reveal it, even at details", async () => {
  const env = envFor(d1);
  await insertMonitor(d1.adapter, { ...pullSeed("moved", "https://self-signed.example/", true), name: "Moved - Example" });
  const limits: TickLimits = { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true };
  await runTick(d1.adapter, { limits, now: H });
  await runTick(d1.adapter, { limits, now: H + 60_000 });
  const row = await getMonitor(d1.adapter, "moved");
  assert.equal(row.state, "down");
  assert.equal((await call(env, "PATCH", "/api/v1/settings", { visibility: "details" })).status, 200);
  const response = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /Moved - Example/);
  assert.match(text, /this check is not supported on this target/);
  assert.doesNotMatch(text, /ignore_tls|certificate|tls|verif/i);
});

test("on Cloudflare a moved row with ignore_tls can still be renamed, paused and switched off", async () => {
  const env = envFor(d1);
  await insertMonitor(d1.adapter, pullSeed("moved", "https://self-signed.example/", true));
  const renamed = await call(env, "PATCH", "/api/v1/monitors/moved", { name: "Renamed - Example" });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.equal(((await renamed.json()) as { ignore_tls: boolean }).ignore_tls, true);
  assert.equal((await call(env, "PATCH", "/api/v1/monitors/moved", { paused: true })).status, 200);
  const again = await call(env, "PATCH", "/api/v1/monitors/moved", { ignore_tls: true });
  assert.equal(again.status, 400, "a request that sets it is still refused");
  const off = await call(env, "PATCH", "/api/v1/monitors/moved", { ignore_tls: false });
  assert.equal(off.status, 200);
  assert.equal(((await off.json()) as { ignore_tls: boolean }).ignore_tls, false);
});

test("a certificate with a weak key reads as a certificate error, and ignore_tls accepts it", async () => {
  // The server needs security level 0 to load a 1024-bit key at all; the
  // client keeps Node's defaults, which refuse it as too weak.
  const weak = await startTlsTarget({ ...makeCertificate(1024), ciphers: "DEFAULT@SECLEVEL=0" }, "127.0.0.1");
  try {
    const row = { ...(await insertMonitor(sqlite.adapter, pullSeed("weak", `${weak.base}/ok`, false))) };
    const verified = await runHttpCheck(row, NODE, { fetch, insecureFetch });
    assert.equal(verified.result?.message, "certificate error (UNSPECIFIED)");
    const unverified = await runHttpCheck({ ...row, ignore_tls: 1 }, NODE, { fetch, insecureFetch });
    assert.equal(unverified.result?.status, "up", unverified.result?.message);
  } finally {
    await weak.close();
  }
});

test("on Cloudflare (no insecure fetcher) a failure keeps the runtime's own text", async () => {
  // The Workers runtime throws plain errors with no code or cause.
  const row = { ...(await insertMonitor(sqlite.adapter, pullSeed("workers", "https://down.example/", false))) };
  for (const text of [
    "Network connection lost.",
    "Network connection failed: failed to lookup address information: Name or service not known",
    "Network connection failed: TLS handshake failed: invalid peer certificate: UnknownIssuer",
  ]) {
    const outcome = await runHttpCheck(row, { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true }, {
      fetch: () => Promise.reject(new Error(text)),
    });
    assert.equal(outcome.result?.message, `network error: ${text}`);
  }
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

test("through the Node timer, alerts and the heartbeat never use the insecure fetcher", async () => {
  // A pull monitor with ignore_tls on the self-signed host, alerting to a
  // webhook on that same host, and a heartbeat there too.
  await insertMonitor(sqlite.adapter, {
    ...pullSeed("checked", `${target.base}/ok`, true),
    notify_type: "webhook",
    notify_webhook_url: `${target.base}/hook`,
  });
  await sqlite.adapter
    .prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, next_attempt_at) VALUES ('checked', 'up', 'down', 'x', 1, 1)")
    .run();
  const insecureUrls: string[] = [];
  const logs: string[] = [];
  const realWarn = console.warn;
  console.warn = (message: string) => void logs.push(String(message));
  let sent: import("../src/alerts/run.ts").ScheduledTickReport | undefined;
  try {
    const scheduler = startNodeScheduler(sqlite.adapter, {
      limits: NODE,
      periodMs: 60_000,
      heartbeatUrl: `${target.base}/ok?beat=1`,
      insecureFetch: (input, init) => {
        insecureUrls.push(input);
        return insecureFetch(input, init);
      },
      onTick: (_tick, report) => (sent ??= report),
    });
    for (let waited = 0; sent === undefined && waited < 10_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    await scheduler.stop();
  } finally {
    console.warn = realWarn;
  }
  // The check went through the insecure fetcher and is up.
  assert.deepEqual(insecureUrls, [`${target.base}/ok`]);
  assert.equal(lastResult(await getMonitor(sqlite.adapter, "checked"))?.status, "up");
  // The alert and the heartbeat were verified, so the self-signed host was refused.
  assert.equal(sent?.alerts?.sent, 0);
  assert.equal(sent?.alerts?.retrying, 1);
  assert.equal(sent?.heartbeat?.ok, false);
});
