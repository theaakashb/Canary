// The warning before a certificate expires, against real local HTTPS servers
// whose certificates are made by openssl when the suite starts.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer, type Server } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import tls from "node:tls";
import { promisify } from "node:util";
import { certificateWarning } from "../src/scheduler/certificate.ts";
import { runHttpCheck, type CheckResult } from "../src/scheduler/http-check.ts";
import { insecureFetch } from "../src/scheduler/insecure-fetch.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import { nodeFetch } from "../src/scheduler/node-fetch.ts";
import { startNodeScheduler } from "../src/scheduler/node-timer.ts";
import { runTick } from "../src/scheduler/tick.ts";
import { DAY_MS, type MonitorRecord } from "../src/state/engine.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  getMonitor,
  insertMonitor,
  recordingAdapter,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";
import { makeCertificate } from "./helpers/tls.ts";

const H = 1_700_006_400_000;
const MIN = 60_000;
const NODE: TickLimits = { ...NODE_LIMITS, maxTimeoutMs: 3000, deadlineMs: 10_000 };

const certificates = {
  days90: makeCertificate(2048, 90),
  days15: makeCertificate(2048, 15),
  days14: makeCertificate(2048, 14),
  days9: makeCertificate(2048, 9),
  expired: makeCertificate(2048, -1),
};
type Name = keyof typeof certificates;

interface Target {
  server: Server;
  base: string;
  requests: number;
  use(name: Name): Promise<void>;
}

const targets: Target[] = [];
let sqlite: TestBackend;
let d1: TestBackend;

async function startTarget(name: Name): Promise<Target> {
  const server = createServer(certificates[name], (request, response) => {
    target.requests += 1;
    const url = new URL(request.url ?? "/", "https://target.example");
    const to = url.searchParams.get("to");
    if (to !== null) response.writeHead(302, { location: to }).end();
    else response.writeHead(Number(url.searchParams.get("code") ?? 200)).end("ok");
  });
  const target: Target = {
    server,
    base: "",
    requests: 0,
    async use(next) {
      server.setSecureContext(certificates[next]);
      server.closeAllConnections();
      // Let the client see its kept connection close.
      await new Promise((resolve) => setTimeout(resolve, 50));
    },
  };
  await new Promise<void>((resolve) => server.listen(0, resolve));
  target.base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  targets.push(target);
  return target;
}

before(async () => {
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), ...Object.values(certificates).map((c) => c.cert)]);
  sqlite = await createSqliteBackend();
  d1 = await createD1Backend();
});

after(async () => {
  for (const { server } of targets) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await sqlite.close();
  await d1.close();
});

beforeEach(async () => {
  for (const { adapter } of [sqlite, d1]) {
    await resetBackend(adapter);
    await adapter
      .prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1")
      .run();
  }
});

function seed(url: string, more: Partial<MonitorRecord> = {}): Partial<MonitorRecord> & { id: string } {
  return { id: "site", type: "pull", url, interval_seconds: 60, grace_seconds: 0, timeout_ms: 3000, ...more };
}

async function check(url: string, more: Partial<MonitorRecord> = {}): Promise<CheckResult> {
  await resetBackend(sqlite.adapter);
  const row = await insertMonitor(sqlite.adapter, seed(url, more));
  const { result } = await runHttpCheck(row, NODE, { fetch: nodeFetch, insecureFetch });
  assert.ok(result);
  return result;
}

test("the words: nothing above 14 days, then the days left", () => {
  const at = (left: number) => certificateWarning(H + left, H);
  assert.equal(at(15 * DAY_MS), null);
  assert.equal(at(14 * DAY_MS + 1), null);
  assert.equal(at(14 * DAY_MS), "certificate expires in 14 days");
  assert.equal(at(1.2 * DAY_MS), "certificate expires in 1 day");
  assert.equal(at(DAY_MS - 1), "certificate expires in less than 1 day");
  assert.equal(at(0), "certificate has expired");
});

test("15 days left is up, 14 days left is degraded, expired is down", async () => {
  const far = await check((await startTarget("days15")).base);
  assert.deepEqual([far.status, far.message], ["up", "HTTP 200"]);
  const near = await check((await startTarget("days14")).base);
  assert.deepEqual([near.status, near.message], ["degraded", "HTTP 200, certificate expires in 14 days"]);
  const expired = await check((await startTarget("expired")).base);
  assert.deepEqual([expired.status, expired.message], ["down", "certificate error (CERT_HAS_EXPIRED)"]);
});

test("a failure stays down, a slow answer says both", async () => {
  const { base } = await startTarget("days9");
  const failed = await check(`${base}/?code=500`);
  assert.deepEqual([failed.status, failed.message], ["down", "HTTP 500, expected 2xx"]);
  const slow = await check(base, { latency_threshold_ms: -1 });
  assert.equal(slow.status, "degraded");
  assert.match(slow.message, /^HTTP 200 in \d+ ms, over -1 ms, certificate expires in 9 days$/);
});

test("no warning with ignore_tls or for plain http, wherever they redirect", async () => {
  const { base } = await startTarget("days9");
  assert.equal((await check(base, { ignore_tls: 1 })).status, "up");
  // The same address by another name: that hop is verified, and still not warned about.
  const away = base.replace("127.0.0.1", "127.0.0.2");
  const redirected = await check(`${base}/?to=${encodeURIComponent(away)}`, { ignore_tls: 1, follow_redirects: 1 });
  assert.deepEqual([redirected.status, redirected.message], ["up", "HTTP 200"]);
  const plain = createHttp((request, response) => {
    if (request.url === "/to") response.writeHead(302, { location: base }).end();
    else response.end("ok");
  });
  await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
    assert.equal((await check(url)).status, "up");
    assert.equal((await check(`${url}/to`, { follow_redirects: 1 })).status, "up");
  } finally {
    plain.closeAllConnections();
    plain.close();
  }
});

test("with redirects, the certificate that ends first counts, in either order", async () => {
  const near = await startTarget("days9");
  const far = await startTarget("days90");
  for (const [from, to] of [[near, far], [far, near]] as const) {
    const result = await check(`${from.base}/?to=${encodeURIComponent(to.base)}`, { follow_redirects: 1 });
    assert.equal(result.message, "HTTP 200, certificate expires in 9 days");
  }
});

test("checks at the same time each read their own connection, new or kept open", async () => {
  const near = await startTarget("days9");
  const far = await startTarget("days90");
  const row = await insertMonitor(sqlite.adapter, seed(near.base));
  for (let round = 0; round < 3; round++) {
    const outcomes = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        runHttpCheck({ ...row, url: i % 2 ? near.base : far.base }, NODE, { fetch: nodeFetch, insecureFetch }),
      ),
    );
    assert.deepEqual(outcomes.map((o) => o.result?.status), Array.from({ length: 12 }, (_, i) => (i % 2 ? "degraded" : "up")));
  }
});

test("a kept connection still gives its end date where Node shows its certificate only once", async (t) => {
  // As Node does before 24.22.0.
  const given = new WeakSet<tls.TLSSocket>();
  const real = tls.TLSSocket.prototype.getPeerX509Certificate;
  t.mock.method(tls.TLSSocket.prototype, "getPeerX509Certificate", function (this: tls.TLSSocket) {
    if (given.has(this)) return undefined;
    given.add(this);
    return real.call(this);
  });
  const target = await startTarget("days9");
  let connections = 0;
  target.server.on("secureConnection", () => (connections += 1));
  const ends: number[] = [];
  // The body is read to its end: dropping it, as a check does, can close the connection.
  for (let i = 0; i < 6; i++) await (await nodeFetch(target.base, {}, { onCertificate: (end) => ends.push(end) })).text();
  assert.equal(ends.length, 6);
  assert.equal(new Set(ends).size, 1);
  assert.ok(connections < 6, "a connection was used again");
});

test("the certificate of an https:// proxy does not count", async () => {
  const far = await startTarget("days90");
  const near = await startTarget("days9");
  const plain = createHttp((_, response) => response.end("ok"));
  await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve));
  let tunnels = 0;
  const proxy = createServer(certificates.days9, (_, response) => response.end("ok"));
  proxy.on("connect", (request, socket) => {
    tunnels += 1;
    const upstream = connect(Number(request.url!.split(":")[1]), "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "canary-ca-"));
  try {
    const ca = join(dir, "ca.pem");
    writeFileSync(ca, certificates.days9.cert + certificates.days90.cert);
    const address = `https://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const urls = [far.base, near.base, `http://127.0.0.1:${(plain.address() as AddressInfo).port}`];
    // Node reads proxy settings only when it starts.
    const script = `
      const { nodeFetch } = await import(${JSON.stringify(new URL("../src/scheduler/node-fetch.ts", import.meta.url).href)});
      const counts = [];
      for (const url of ${JSON.stringify(urls)}) {
        const days = [];
        const response = await nodeFetch(url, {}, { onCertificate: (end) => days.push(Math.round((end - Date.now()) / 86400000)) });
        await response.text();
        counts.push(days);
      }
      console.log(JSON.stringify(counts));
      process.exit();`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
      env: { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: address, HTTP_PROXY: address, NODE_EXTRA_CA_CERTS: ca },
      timeout: 20_000,
    });
    assert.deepEqual(JSON.parse(stdout), [[90], [9], []]);
    assert.ok(tunnels >= 2, "the requests went through the proxy");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    proxy.closeAllConnections();
    proxy.close();
    plain.closeAllConnections();
    plain.close();
  }
});

test("one alert when it starts and one when renewed, with no extra request or row", async () => {
  const target = await startTarget("days90");
  const recorded = recordingAdapter(sqlite.adapter);
  await insertMonitor(sqlite.adapter, seed(target.base, { notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" }));
  const rows: number[] = [];
  const states: (string | null)[] = [];
  for (let minute = 0; minute < 9; minute++) {
    if (minute === 3) await target.use("days9");
    if (minute === 6) await target.use("days90");
    recorded.reset();
    await runTick(recorded.adapter, { limits: NODE, now: H + minute * MIN, fetch: nodeFetch, insecureFetch });
    rows.push(recorded.rowsWritten());
    states.push((await getMonitor(sqlite.adapter, "site")).state);
  }
  assert.deepEqual(states, ["up", "up", "up", "degraded", "degraded", "degraded", "up", "up", "up"]);
  assert.equal(target.requests, 9);
  assert.equal(rows[4], rows[1], "a check that repeats the warning writes what a healthy one writes");
  const alerts = await getAlerts(sqlite.adapter, "site");
  assert.deepEqual(alerts.map((a) => `${a.from_state}>${a.to_state}`), ["up>degraded", "degraded>up"]);
});

test("the Node scheduler reads the certificate by default", async () => {
  const target = await startTarget("days9");
  await insertMonitor(sqlite.adapter, seed(target.base));
  await new Promise<void>((resolve, reject) => {
    const scheduler = startNodeScheduler(sqlite.adapter, {
      onTick: () => void scheduler.stop().then(resolve),
      onError: reject,
    });
  });
  assert.equal((await getMonitor(sqlite.adapter, "site")).own_message, "HTTP 200, certificate expires in 9 days");
});

test("a copied monitor on a Cloudflare backup neither raises nor clears the warning", async () => {
  const target = await startTarget("days90");
  await insertMonitor(d1.adapter, seed(target.base, { copied_from: "site", notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" }));
  const limits = { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true };
  for (const [minute, name] of (["days90", "days9", "days9", "days90"] as const).entries()) {
    await target.use(name);
    await runTick(d1.adapter, { limits, now: H + minute * MIN, copyOn: true });
    const row = await getMonitor(d1.adapter, "site");
    assert.deepEqual([row.state, row.own_message], ["up", "HTTP 200"]);
  }
  assert.equal((await getAlerts(d1.adapter, "site")).length, 0);
});
