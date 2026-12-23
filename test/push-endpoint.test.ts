import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";
import worker from "../src/cloudflare.ts";
import { app } from "../src/app.ts";
import { MIGRATIONS, SCHEDULER_SCHEMA_SQL, applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import type { DbAdapter, DbStatement } from "../src/db/types.ts";
import { createNodeApp, startServer } from "../src/node.ts";
import { createPushRoutes } from "../src/push/routes.ts";
import { readSchedulerContext, readSchedulerLastRunAt } from "../src/scheduler/last-run.ts";
import type { MonitorRecord, SubCheck } from "../src/state/engine.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  getEvents,
  getMonitor,
  insertMonitor,
  losingAdapter,
  recordingAdapter,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const SEC = 1000;
/** 2023-11-15T00:00:00Z: aligned to both an hour and a day boundary. */
const H = 1_700_006_400_000;
const TOKEN = "push-token-example";
const WEBHOOK = { notify_type: "webhook", notify_webhook_url: "https://example.invalid/hook" } as const;

let d1: TestBackend;
let sqlite: TestBackend;
let staticRoot: string;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  staticRoot = await mkdtemp(join(tmpdir(), "canary-push-static-"));
  await writeFile(join(staticRoot, "index.html"), "<h1>Canary</h1>");
});

after(async () => {
  await d1.close();
  await sqlite.close();
  await rm(staticRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter.prepare("DROP TABLE IF EXISTS scheduler_state").run();
  }
});

function both(name: string, fn: (adapter: DbAdapter, backendName: TestBackend["name"]) => Promise<void>): void {
  test(`${name} [d1]`, async () => {
    await fn(d1.adapter, "d1");
  });
  test(`${name} [sqlite]`, async () => {
    await fn(sqlite.adapter, "sqlite");
  });
}

function clockedApp(now: () => number): Hono {
  return new Hono().route("/api/push", createPushRoutes({ now }));
}

async function call(
  target: { request: (input: string, init?: RequestInit, env?: Record<string, unknown>) => Response | Promise<Response> },
  adapter: DbAdapter,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return target.request(path, init, { DB: adapter });
}

function pathFor(token: string, query = ""): string {
  return `/api/push/${encodeURIComponent(token)}${query}`;
}

/** The scheduler's table from its migration, with a stored last run. */
async function createSchedulerState(adapter: DbAdapter, lastRunAt: number): Promise<void> {
  await applyMigrations(adapter, SCHEDULER_SCHEMA_SQL);
  await adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(lastRunAt).run();
}

function parseSubchecks(row: MonitorRecord): SubCheck[] {
  return JSON.parse(row.subchecks) as SubCheck[];
}

// ------------------------------------------------------- Uptime Kuma and input

both("an Uptime Kuma push URL works with only the host changed", async (adapter) => {
  await insertMonitor(adapter, { push_token: TOKEN });
  // Uptime Kuma's default push sends status=up&msg=OK&ping= with an empty ping.
  const response = await call(
    app,
    adapter,
    pathFor(TOKEN, "?status=up&msg=OK&ping="),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.state, "up");
  assert.equal(body.written, true);
  const monitor = await getMonitor(adapter, (await adapter.prepare("SELECT id FROM monitors").first<{ id: string }>())!.id);
  assert.equal(monitor.own_state, "up");
  assert.equal(monitor.own_message, "OK");
  const results = JSON.parse(monitor.results) as { status: string; message: string; latency_ms: number | null }[];
  assert.equal(results.length, 1);
  assert.equal(results[0]?.status, "up");
  assert.equal(results[0]?.message, "OK");
  assert.equal(results[0]?.latency_ms, null);
});

both("a missing status means up and ping is stored as latency", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN });
  const response = await call(app, adapter, pathFor(TOKEN, "?msg=hello&ping=12.5"));
  assert.equal(response.status, 200);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.own_state, "up");
  const results = JSON.parse(row.results) as { latency_ms: number | null }[];
  assert.equal(results[0]?.latency_ms, 12.5);

  await call(app, adapter, pathFor(TOKEN, "?status=degraded&msg=slow&ping=0"));
  const second = await getMonitor(adapter, monitor.id);
  assert.equal(second.own_state, "degraded");
  const results2 = JSON.parse(second.results) as { latency_ms: number | null }[];
  assert.equal(results2.at(-1)?.latency_ms, 0);
});

both("an empty status counts as up, as in Uptime Kuma", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN });
  const response = await call(app, adapter, pathFor(TOKEN, "?status=&msg=OK&ping="));
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.state, "up");
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.own_state, "up");
  assert.equal(row.own_message, "OK");
});

both("ping is read as Uptime Kuma's parseFloat reads it, and never refuses the push", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN });
  for (const [query, expected] of [
    ["?status=up&msg=a&ping=12ms", 12],
    ["?status=up&msg=b&ping=12.5MS", 12.5],
    ["?status=up&msg=c&ping=7%20ms", 7],
    ["?status=up&msg=d&ping=12s", 12],
    ["?status=up&msg=e&ping=12,5", 12],
    ["?status=up&msg=f&ping=0.123%20s", 0.123],
    ["?status=up&msg=g&ping=%2042", 42],
    ["?status=up&msg=h&ping=1e3", 1000],
    // No usable latency: the push is still written, with none.
    ["?status=up&msg=i&ping=N/A", null],
    ["?status=up&msg=j&ping=null", null],
    ["?status=up&msg=k&ping=abc", null],
    ["?status=up&msg=l&ping=ms", null],
    ["?status=up&msg=m&ping=%20", null],
    ["?status=up&msg=n&ping=-1", null],
    ["?status=up&msg=o&ping=-1ms", null],
    ["?status=up&msg=p&ping=Infinity", null],
    ["?status=up&msg=r&ping=100000000000", 100_000_000_000],
    ["?status=up&msg=s&ping=100000000001", null],
    ["?status=up&msg=q&ping=1e400", null],
  ] as [string, number | null][]) {
    const response = await call(app, adapter, pathFor(TOKEN, query));
    assert.equal(response.status, 200, query);
    const row = await getMonitor(adapter, monitor.id);
    assert.equal(row.own_state, "up", query);
    const results = JSON.parse(row.results) as { latency_ms: number | null; message: string }[];
    assert.equal(results.at(-1)?.message, new URLSearchParams(query).get("msg"), query);
    assert.equal(results.at(-1)?.latency_ms, expected, query);
  }
});

both("an unknown token gives 404 and writes nothing", async (adapter) => {
  await insertMonitor(adapter, { push_token: TOKEN });
  const recorder = recordingAdapter(adapter);
  const response = await call(app, recorder.adapter, pathFor("no-such-token", "?status=up"));
  assert.equal(response.status, 404);
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.ok, false);
  assert.equal(JSON.stringify(body).includes("no-such-token"), false);
});

both("bad input gives 400 and writes nothing", async (adapter) => {
  await insertMonitor(adapter, { push_token: TOKEN });
  const cases: [string, string][] = [
    ["unknown status", "?status=weird"],
    ["empty check name", "?check="],
    ["check name with slash", "?check=bad%2Fname"],
    ["check name too long", `?check=${"a".repeat(65)}`],
    ["zero ttl", "?check=db&ttl=0"],
    ["non-integer ttl", "?check=db&ttl=1.5"],
    ["non-numeric ttl", "?check=db&ttl=abc"],
  ];
  for (const [label, query] of cases) {
    const recorder = recordingAdapter(adapter);
    const response = await call(app, recorder.adapter, pathFor(TOKEN, query));
    assert.equal(response.status, 400, label);
    assert.equal(recorder.rowsWritten(), 0, label);
    assert.equal(recorder.batchCount(), 0, label);
  }
});

both("a monitor accepts at most 20 sub-checks", async (adapter) => {
  const subchecks = Array.from({ length: 20 }, (_, index) => ({
    name: `check-${index}`,
    state: "up",
    message: "",
    updated_at: H,
    ttl_seconds: null,
    expires_at: null,
  }));
  await insertMonitor(adapter, { push_token: TOKEN, subchecks: JSON.stringify(subchecks) });
  const recorder = recordingAdapter(adapter);
  const refused = await call(app, recorder.adapter, pathFor(TOKEN, "?check=check-20&status=up"));
  assert.equal(refused.status, 400);
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);

  const existing = await call(app, adapter, pathFor(TOKEN, "?check=check-0&status=up&msg=still-here"));
  assert.equal(existing.status, 200);
});

both("long messages are cut to 512 Unicode characters", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN });
  const long = "😀".repeat(600);
  const response = await call(app, adapter, pathFor(TOKEN, `?status=up&msg=${encodeURIComponent(long)}`));
  assert.equal(response.status, 200);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.own_message, "😀".repeat(512));
  const results = JSON.parse(row.results) as { message: string }[];
  assert.equal(results[0]?.message, "😀".repeat(512));
});

// ---------------------------------------------------------- token in the header

both("POST /api/push accepts the push token as a Bearer token", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN });
  const response = await call(app, adapter, "/api/push?status=degraded&msg=slow&ping=250", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(response.status, 200);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.own_state, "degraded");
  assert.equal(row.own_message, "slow");
  const results = JSON.parse(row.results) as { latency_ms: number | null }[];
  assert.equal(results[0]?.latency_ms, 250);
});

both("POST /api/push without a valid Bearer token gives 404 and writes nothing", async (adapter) => {
  await insertMonitor(adapter, { push_token: TOKEN });
  const recorder = recordingAdapter(adapter);
  const headerCases: Record<string, string>[] = [
    {},
    { Authorization: "Basic abc" },
    { Authorization: "Bearer wrong" },
  ];
  for (const headers of headerCases) {
    const response = await call(app, recorder.adapter, "/api/push?status=up", { method: "POST", headers });
    assert.equal(response.status, 404);
  }
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);
});

both("a POST to the path token form works too", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN });
  const response = await call(app, adapter, pathFor(TOKEN, "?status=down&msg=gone"), { method: "POST" });
  assert.equal(response.status, 200);
  assert.equal((await getMonitor(adapter, monitor.id)).own_state, "down");
});

both("one trailing slash after the token is accepted", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN });
  const get = await call(app, adapter, `/api/push/${TOKEN}/?status=degraded&msg=slow`);
  assert.equal(get.status, 200);
  assert.equal((await getMonitor(adapter, monitor.id)).own_state, "degraded");
  const post = await call(app, adapter, `/api/push/${TOKEN}/?status=down&msg=gone`, { method: "POST" });
  assert.equal(post.status, 200);
  assert.equal((await getMonitor(adapter, monitor.id)).own_state, "down");
  // POST /api/push/ with a Bearer token works too.
  const bearer = await call(app, adapter, "/api/push/?status=up&msg=OK", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(bearer.status, 200);
  assert.equal((await getMonitor(adapter, monitor.id)).own_state, "up");
});

both("only one trailing slash is accepted, and no deeper path is routed", async (adapter) => {
  await insertMonitor(adapter, { push_token: TOKEN });
  const recorder = recordingAdapter(adapter);
  for (const [method, path] of [
    ["GET", `/api/push/${TOKEN}//?status=up`],
    ["GET", `/api/push/${TOKEN}/extra?status=up`],
    ["GET", `/api/push/${TOKEN}/extra/?status=up`],
    ["POST", `/api/push/${TOKEN}//?status=up`],
    ["POST", `/api/push/${TOKEN}/extra?status=up`],
    ["POST", "/api/push//?status=up"],
  ] as [string, string][]) {
    const response = await call(app, recorder.adapter, path, { method });
    assert.equal(response.status, 404, `${method} ${path}`);
  }
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);
});

both("a pull monitor's token cannot authorise a push", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    type: "pull",
    url: "https://example.invalid/health",
    push_token: TOKEN,
  });
  const recorder = recordingAdapter(adapter);
  const response = await call(app, recorder.adapter, pathFor(TOKEN, "?status=up&msg=OK"));
  assert.equal(response.status, 404);
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);
  assert.equal((await getMonitor(adapter, monitor.id)).state, null);
});

both("GET /api/push does not accept a Bearer token", async (adapter) => {
  await insertMonitor(adapter, { push_token: TOKEN });
  const recorder = recordingAdapter(adapter);
  const headerCases: Record<string, string>[] = [{ Authorization: `Bearer ${TOKEN}` }, {}];
  for (const headers of headerCases) {
    const response = await call(app, recorder.adapter, "/api/push?status=up", { method: "GET", headers });
    assert.equal(response.status, 404);
  }
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);
});

both("every push response is no-store", async (adapter) => {
  await insertMonitor(adapter, { push_token: TOKEN, interval_seconds: 3600, push_limit_per_hour: 1 });
  const ok = await call(app, adapter, pathFor(TOKEN, "?status=up&msg=one"));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  const bad = await call(app, adapter, pathFor(TOKEN, "?status=weird"));
  assert.equal(bad.status, 400);
  assert.equal(bad.headers.get("cache-control"), "no-store");
  const unknown = await call(app, adapter, pathFor("no-such-token", "?status=up"));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get("cache-control"), "no-store");
  const second = await call(app, adapter, pathFor(TOKEN, "?status=up&msg=two"));
  assert.equal(second.status, 200);
  // A third own push is over the hourly allowance of 2 (half an interval has
  // not passed): 429.
  const limited = await call(app, adapter, pathFor(TOKEN, "?status=up&msg=three"));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("cache-control"), "no-store");
  await insertMonitor(adapter, { push_token: "push-token-conflict" });
  const { adapter: losing } = losingAdapter(adapter, 4);
  const conflict = await call(app, losing, pathFor("push-token-conflict", "?status=down&msg=lost"));
  assert.equal(conflict.status, 503);
  assert.equal(conflict.headers.get("cache-control"), "no-store");
});

// ------------------------------------------------------- duplicates and limits

both("repeats within the duplicate window write nothing", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN, grace_seconds: 10 });
  let clock = H + 1000;
  const routes = clockedApp(() => clock);
  assert.equal((await call(routes, adapter, pathFor(TOKEN, "?status=up&msg=OK"))).status, 200);

  const recorder = recordingAdapter(adapter);
  clock = H + 5000;
  const duplicate = await call(routes, recorder.adapter, pathFor(TOKEN, "?status=up&msg=OK"));
  assert.equal(duplicate.status, 200);
  const body = (await duplicate.json()) as Record<string, unknown>;
  assert.equal(body.duplicate, true);
  assert.equal(body.written, false);
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);

  // Past the window (the smaller of 30 s and grace) the same push is written.
  clock = H + 11_000;
  const later = await call(routes, adapter, pathFor(TOKEN, "?status=up&msg=OK"));
  assert.equal(later.status, 200);
  assert.equal(((await later.json()) as Record<string, unknown>).written, true);

  // A sub-check without a TTL repeats within 30 s and writes nothing.
  await call(routes, adapter, pathFor(TOKEN, "?check=db&status=up&msg=ok"));
  const subRecorder = recordingAdapter(adapter);
  clock = H + 15_000;
  const subDuplicate = await call(routes, subRecorder.adapter, pathFor(TOKEN, "?check=db&status=up&msg=ok"));
  assert.equal(subDuplicate.status, 200);
  assert.equal(((await subDuplicate.json()) as Record<string, unknown>).duplicate, true);
  assert.equal(subRecorder.rowsWritten(), 0);

  // A sub-check with a TTL is never dropped as a duplicate.
  await call(routes, adapter, pathFor(TOKEN, "?check=ttl-check&status=up&msg=ok&ttl=60"));
  clock = H + 16_000;
  const ttlRecorder = recordingAdapter(adapter);
  const ttlRepeat = await call(routes, ttlRecorder.adapter, pathFor(TOKEN, "?check=ttl-check&status=up&msg=ok&ttl=60"));
  assert.equal(ttlRepeat.status, 200);
  assert.equal(((await ttlRepeat.json()) as Record<string, unknown>).written, true);
  assert.equal(ttlRecorder.rowsWritten(), 1);
  assert.equal((await getMonitor(adapter, monitor.id)).id, monitor.id);
});

both("pushes over the monitor's hourly allowance get 429 and write nothing", async (adapter) => {
  await insertMonitor(adapter, {
    push_token: TOKEN,
    interval_seconds: 3600,
    grace_seconds: 10,
    push_limit_per_hour: 1,
  });
  let clock = H + 1000;
  const routes = clockedApp(() => clock);
  assert.equal((await call(routes, adapter, pathFor(TOKEN, "?status=up&msg=a"))).status, 200);
  clock = H + 2000;
  assert.equal((await call(routes, adapter, pathFor(TOKEN, "?status=up&msg=b"))).status, 200);

  const recorder = recordingAdapter(adapter);
  clock = H + 3000;
  const limited = await call(routes, recorder.adapter, pathFor(TOKEN, "?status=up&msg=c"));
  assert.equal(limited.status, 429);
  const retryAfter = Number(limited.headers.get("retry-after"));
  // Half an interval after the last written push at H + 2000.
  assert.equal(retryAfter, 1799);
  const body = (await limited.json()) as Record<string, unknown>;
  assert.equal(body.retryAfterSeconds, 1799);
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);

  // Waiting as Retry-After says is accepted.
  clock = H + 2000 + 1800 * SEC;
  const accepted = await call(routes, adapter, pathFor(TOKEN, "?status=up&msg=d"));
  assert.equal(accepted.status, 200);
});

both("pushes over the sub-check row budget get 429 and write nothing", async (adapter) => {
  const subchecks = [
    {
      name: "existing",
      state: "up",
      message: "",
      updated_at: H,
      ttl_seconds: null,
      expires_at: null,
      rows_hour_start: H,
      rows_hour_count: 1500,
    },
  ];
  await insertMonitor(adapter, {
    push_token: TOKEN,
    interval_seconds: 3600,
    subchecks: JSON.stringify(subchecks),
  });
  const clock = H + 10_000;
  const routes = clockedApp(() => clock);
  const recorder = recordingAdapter(adapter);
  const limited = await call(routes, recorder.adapter, pathFor(TOKEN, "?check=another&status=up"));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "3590");
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);
});

both("a lost race after three retries gives 503", async (adapter) => {
  await insertMonitor(adapter, { push_token: TOKEN });
  const { adapter: losing, batchCount } = losingAdapter(adapter, 4);
  const response = await call(app, losing, pathFor(TOKEN, "?status=up&msg=conflict"));
  assert.equal(response.status, 503);
  assert.equal(batchCount(), 4);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.ok, false);

  const { adapter: recovers, batchCount: recoverCount } = losingAdapter(adapter, 3);
  const ok = await call(app, recovers, pathFor(TOKEN, "?status=up&msg=retry"));
  assert.equal(ok.status, 200);
  assert.equal(recoverCount(), 4);
});

// ------------------------------------------------------------ sub-check states

both("an expired sub-check becomes degraded with message expired", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN, ...WEBHOOK });
  let clock = H;
  const routes = clockedApp(() => clock);
  assert.equal((await call(routes, adapter, pathFor(TOKEN, "?status=up"))).status, 200);
  clock = H + SEC;
  assert.equal((await call(routes, adapter, pathFor(TOKEN, "?check=db&status=up&msg=ok&ttl=5"))).status, 200);

  clock = H + 7 * SEC;
  const response = await call(routes, adapter, pathFor(TOKEN, "?status=up&msg=still"));
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.state, "degraded");
  assert.equal(body.changed, true);

  const row = await getMonitor(adapter, monitor.id);
  const subchecks = parseSubchecks(row);
  assert.equal(subchecks[0]?.state, "degraded");
  assert.equal(subchecks[0]?.message, "expired");
  const events = await getEvents(adapter, monitor.id);
  assert.deepEqual(
    events.map((event) => [event.from_state, event.to_state, event.message]),
    [
      [null, "up", "up"],
      ["up", "degraded", "expired"],
    ],
  );
  const alerts = await getAlerts(adapter, monitor.id);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.to_state, "degraded");
});

both("a sub-check without a TTL never expires", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN });
  let clock = H;
  const routes = clockedApp(() => clock);
  await call(routes, adapter, pathFor(TOKEN, "?status=up"));
  clock = H + SEC;
  await call(routes, adapter, pathFor(TOKEN, "?check=db&status=up&msg=ok"));
  const afterPush = parseSubchecks(await getMonitor(adapter, monitor.id));
  assert.equal(afterPush[0]?.ttl_seconds, null);
  assert.equal(afterPush[0]?.expires_at, null);

  clock = H + 1000 * SEC;
  await call(routes, adapter, pathFor(TOKEN, "?status=up&msg=later"));
  const row = await getMonitor(adapter, monitor.id);
  const subchecks = parseSubchecks(row);
  assert.equal(subchecks[0]?.state, "up");
  assert.equal(subchecks[0]?.message, "ok");
});

both("a sub-check push alone does not keep the monitor up", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN, ...WEBHOOK });
  let clock = H;
  const routes = clockedApp(() => clock);
  await call(routes, adapter, pathFor(TOKEN, "?status=up"));
  const afterMain = await getMonitor(adapter, monitor.id);
  assert.equal(afterMain.deadline_at, H + 70 * SEC);

  clock = H + 60 * SEC;
  assert.equal((await call(routes, adapter, pathFor(TOKEN, "?check=db&status=up&msg=ok"))).status, 200);
  const afterSubcheck = await getMonitor(adapter, monitor.id);
  assert.equal(afterSubcheck.deadline_at, H + 70 * SEC);

  clock = H + 71 * SEC;
  const response = await call(routes, adapter, pathFor(TOKEN, "?check=db&status=degraded&msg=bad"));
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.state, "down");
  assert.equal(body.changed, true);
  const events = await getEvents(adapter, monitor.id);
  assert.equal(events.at(-1)?.to_state, "down");
  assert.equal(events.at(-1)?.message, "missed push");
});

both("before the first main push a sub-check raises no event and the response says so", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN, ...WEBHOOK });
  const first = await call(app, adapter, pathFor(TOKEN, "?check=db&status=down&msg=fail"));
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as Record<string, unknown>;
  assert.equal(firstBody.state, null);
  assert.equal(firstBody.awaitingMainPush, true);
  assert.equal((await getEvents(adapter, monitor.id)).length, 0);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  const main = await call(app, adapter, pathFor(TOKEN, "?status=up&msg=OK"));
  assert.equal(main.status, 200);
  const mainBody = (await main.json()) as Record<string, unknown>;
  assert.equal(mainBody.state, "down");
  assert.equal("awaitingMainPush" in mainBody, false);
});

// -------------------------------------------------------- scheduler last-run

both("readSchedulerLastRunAt reads the scheduler's stored last run", async (adapter) => {
  assert.equal(await readSchedulerLastRunAt(adapter), null);
  await createSchedulerState(adapter, H + 5000);
  assert.equal(await readSchedulerLastRunAt(adapter), H + 5000);
});

both("the scheduler reader only treats a missing table as no record", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN });
  const failed = (): DbStatement => {
    const statement: DbStatement = {
      bind: () => statement,
      first: () => Promise.reject(new Error("database is locked")),
      all: () => Promise.reject(new Error("database is locked")),
      run: () => Promise.reject(new Error("database is locked")),
    };
    return statement;
  };
  const schedulerFails: DbAdapter = {
    prepare(query: string) {
      return query.includes("scheduler_state") ? failed() : adapter.prepare(query);
    },
    batch: (statements) => adapter.batch(statements),
  };
  await assert.rejects(readSchedulerLastRunAt(schedulerFails), /database is locked/);
  await assert.rejects(readSchedulerContext(schedulerFails), /database is locked/);
  const recorder = recordingAdapter(schedulerFails);
  const originalError = console.error;
  console.error = () => {};
  let response: Response;
  try {
    response = await call(app, recorder.adapter, pathFor(TOKEN, "?status=up&msg=OK"));
  } finally {
    console.error = originalError;
  }
  assert.equal(response.status, 500);
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);
  assert.equal((await getMonitor(adapter, monitor.id)).state, null);
});

both("a push to a paused monitor returns 200 and writes nothing", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN, paused: 1 });
  const recorder = recordingAdapter(adapter);
  const response = await call(app, recorder.adapter, pathFor(TOKEN, "?status=up&msg=OK"));
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.written, false);
  assert.equal(body.changed, false);
  assert.equal(body.state, null);
  assert.equal(recorder.rowsWritten(), 0);
  assert.equal(recorder.batchCount(), 0);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, null);
  assert.equal(row.own_state, null);
  assert.equal(row.deadline_at, null);
});

both("a push deadline missed while Canary was not running goes to no data", async (adapter) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN, ...WEBHOOK });
  await createSchedulerState(adapter, H);
  let clock = H;
  const routes = clockedApp(() => clock);
  await call(routes, adapter, pathFor(TOKEN, "?status=up"));
  assert.equal((await getMonitor(adapter, monitor.id)).deadline_at, H + 70 * SEC);

  // The scheduler last ran at H; now is far past the deadline, so it fell in a gap.
  clock = H + 1000 * SEC;
  const response = await call(routes, adapter, pathFor(TOKEN, "?check=db&status=up&msg=ok"));
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.state, null);
  assert.equal(body.awaitingMainPush, false);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.own_state, null);
  assert.equal(row.deadline_at, clock + 70 * SEC);
  const events = await getEvents(adapter, monitor.id);
  assert.equal(events.some((event) => event.to_state === "down"), false);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
});

// ------------------------------------------------------------ entrypoints

both("the Cloudflare entrypoint serves push outside the network gate", async (adapter) => {
  await insertMonitor(adapter, { push_token: TOKEN });
  const env = { DB: adapter, ALLOWED_CLIENTS: "192.0.2.1" } as unknown as Env;
  const response = await worker.fetch(
    new Request(`https://canary.example.com/api/push/${TOKEN}?status=up&msg=OK&ping=`),
    env,
    {} as ExecutionContext,
  );
  assert.equal(response.status, 200);
});

test("the Node entrypoint serves push with an injected database", async () => {
  const monitor = await insertMonitor(sqlite.adapter, { push_token: TOKEN });
  const nodeApp = createNodeApp(staticRoot);
  const response = await call(nodeApp, sqlite.adapter, pathFor(TOKEN, "?status=up&msg=OK"));
  assert.equal(response.status, 200);
  assert.equal((await getMonitor(sqlite.adapter, monitor.id)).own_state, "up");
});

async function listening(server: ReturnType<typeof startServer>): Promise<number> {
  await new Promise<void>((resolve) => {
    if (server.listening) resolve();
    else server.once("listening", () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

test("the real Node server opens and migrates its one database at startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-node-push-"));
  const databasePath = join(dir, "canary.db");
  // A fresh file: the server itself creates the schema before serving.
  const server = startServer({ port: 0, staticRoot, databasePath });
  try {
    const port = await listening(server);
    const health = await globalThis.fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);
    const setup = createSqliteAdapter(databasePath);
    try {
      const applied = await setup.prepare("SELECT id FROM schema_migrations").all<{ id: string }>();
      assert.deepEqual(
        applied.results.map((row) => row.id),
        MIGRATIONS.map((migration) => migration.id),
        "the server ran every migration at startup",
      );
      await insertMonitor(setup, { push_token: TOKEN });
    } finally {
      setup.close();
    }
    const response = await globalThis.fetch(
      `http://127.0.0.1:${port}/api/push/${TOKEN}?status=up&msg=OK&ping=`,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.state, "up");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("the real Node server logs an unusable database and answers 500", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-node-bad-"));
  const databasePath = join(dir, "missing-directory", "canary.db");
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  const server = startServer({ port: 0, staticRoot, databasePath });
  try {
    const port = await listening(server);
    const push = await globalThis.fetch(`http://127.0.0.1:${port}/api/push/${TOKEN}?status=up`);
    assert.equal(push.status, 500);
    assert.equal(((await push.json()) as { error: string }).error, "database_unavailable");
    assert.ok(
      logged.some((line) => line.includes("unusable") && line.includes(databasePath)),
      logged.join("\n"),
    );
    assert.ok(logged.every((line) => !line.includes(TOKEN)), "the token is not logged");
  } finally {
    console.error = original;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

// ----------------------------------------------------------- logs and writes

test("a token never appears in logs, including error paths", async () => {
  const token = "push-token-log-check";
  await insertMonitor(sqlite.adapter, { push_token: token });
  const captured: string[] = [];
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info,
  };
  const capture = (...args: unknown[]) => {
    captured.push(args.map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg))).join(" "));
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  console.info = capture;
  try {
    const unknown = await call(app, sqlite.adapter, pathFor(`${token}-wrong`, "?status=up"));
    assert.equal(unknown.status, 404);
    const bad = await call(app, sqlite.adapter, pathFor(token, "?status=weird"));
    assert.equal(bad.status, 400);
    const broken: DbAdapter = {
      prepare() {
        throw new Error("database exploded");
      },
      batch() {
        throw new Error("database exploded");
      },
    };
    const failed = await call(app, broken, pathFor(token, "?status=up"));
    assert.equal(failed.status, 500);
    const bodies = await Promise.all([unknown.text(), bad.text(), failed.text()]);
    for (const body of bodies) assert.equal(body.includes(token), false);
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
    console.info = original.info;
  }
  for (const line of captured) assert.equal(line.includes(token), false, line);
});

both("a written push writes the monitor row, and a repeat writes one row", async (adapter, backend) => {
  const monitor = await insertMonitor(adapter, { push_token: TOKEN, grace_seconds: 10 });
  let clock = H + 1000;
  const routes = clockedApp(() => clock);
  const recorder = recordingAdapter(adapter);
  const first = await call(routes, recorder.adapter, pathFor(TOKEN, "?status=up&msg=OK"));
  assert.equal(first.status, 200);
  // First push: the monitor row plus one event (4 rows with its indexes on D1).
  assert.equal(recorder.rowsWritten(), backend === "d1" ? 5 : 2);

  recorder.reset();
  clock = H + 20 * SEC;
  const steady = await call(routes, recorder.adapter, pathFor(TOKEN, "?status=up&msg=OK"));
  assert.equal(steady.status, 200);
  assert.equal(recorder.rowsWritten(), 1);
  assert.equal((await getMonitor(adapter, monitor.id)).own_state, "up");
});

// ------------------------------------------------------- push limit cap

both("on Cloudflare a stored push limit above today's cap is held to the cap; on Docker it is kept", async (adapter) => {
  // An earlier version allowed 138; today's Cloudflare cap is 120.
  await insertMonitor(adapter, { push_token: TOKEN, interval_seconds: 60, grace_seconds: 10, push_limit_per_hour: 138 });
  let at = 1_700_006_400_000;
  const clocked = clockedApp(() => at);
  const pushAll = async (target: Record<string, unknown>): Promise<number[]> => {
    const statuses: number[] = [];
    for (let n = 0; n < 125; n++) {
      at += 1000;
      const response = await clocked.request(pathFor(TOKEN, `?msg=${n}`), undefined, { DB: adapter, ...target });
      statuses.push(response.status);
    }
    return statuses;
  };
  const cloudflare = await pushAll({});
  // 120 written, then refused until half an interval has passed.
  assert.equal(cloudflare.indexOf(429), 120);
  at += 3_600_000;
  const node = await pushAll({ TARGET: "node" });
  assert.equal(node.indexOf(429), -1);
});
