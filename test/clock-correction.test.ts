import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DbAdapter, DbResult, DbStatement } from "../src/db/types.ts";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { createPushRoutes } from "../src/push/routes.ts";
import { readSchedulerContext } from "../src/scheduler/last-run.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import { startNodeScheduler } from "../src/scheduler/node-timer.ts";
import { runTick, type TickReport } from "../src/scheduler/tick.ts";
import {
  HOUR_MS,
  commitOperations,
  setMonitorPaused,
  type MonitorRecord,
  type SubCheck,
} from "../src/state/engine.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  getEvents,
  getMonitor,
  insertMonitor,
  recordingAdapter,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const SEC = 1000;
const MIN = 60_000;
const DAY = 86_400_000;
/** 2023-11-15T00:00:00Z, aligned to an hour and a day. */
const H = 1_700_006_400_000;
const WEBHOOK = { notify_type: "webhook" as const, notify_webhook_url: "https://example.invalid/hook" };
const TICK = 10 * SEC;

let d1: TestBackend;
let sqlite: TestBackend;
let target: Server;
let targetUrl: string;
let targetStatus = 200;
let targetHits = 0;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  target = createServer((_request, response) => {
    targetHits += 1;
    response.writeHead(targetStatus).end(targetStatus === 200 ? "ok" : "down");
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const { port } = target.address() as AddressInfo;
  targetUrl = `http://127.0.0.1:${port}/health`.replace("127.0.0.1", "127.0.0.1");
});

after(async () => {
  await d1.close();
  await sqlite.close();
  await new Promise<void>((resolve) => target.close(() => resolve()));
});

async function resetSqlite(): Promise<void> {
  targetStatus = 200;
  targetHits = 0;
  await resetBackend(sqlite.adapter);
  await sqlite.adapter
    .prepare(
      "UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1",
    )
    .run();
}

beforeEach(resetSqlite);

function pusher(adapter: TestBackend["adapter"], clock: { now: number }): (token: string, query?: string) => Promise<void> {
  const app = new Hono().route("/api/push", createPushRoutes({ now: () => clock.now }));
  return async (token, query = "") => {
    const response = await app.request(`/api/push/${encodeURIComponent(token)}${query}`, undefined, { DB: adapter });
    assert.equal(response.status, 200, await response.text());
  };
}

async function insertPush(
  adapter: TestBackend["adapter"],
  id: string,
  seed: Partial<MonitorRecord> = {},
): Promise<MonitorRecord> {
  return insertMonitor(adapter, { id, push_token: `tok-${id}`, ...WEBHOOK, ...seed });
}

function parseSubchecks(row: MonitorRecord): SubCheck[] {
  return JSON.parse(row.subchecks) as SubCheck[];
}

interface ScenarioOptions {
  kind: "behind" | "ahead";
  offsetMs: number;
  restart: boolean;
  healthy: number;
}

interface ScenarioResult {
  reports: TickReport[];
  correction: number;
  hitsBeforeCorrection: number;
  healthyIds: string[];
  senderId: string;
  subId: string;
  pullId: string;
}

/**
 * Run a clock fault through runTick and the push endpoint: healthy push
 * monitors push throughout, one sender, one sub-check and one pull target
 * die after the correction. Ticks are every 10 s.
 */
async function runScenario(options: ScenarioOptions): Promise<ScenarioResult> {
  const adapter = sqlite.adapter;
  const clock = { now: H + 10 * MIN };
  const send = pusher(adapter, clock);
  const healthyIds = Array.from({ length: options.healthy }, (_, index) => `healthy-${index}`);
  const senderId = "dying-sender";
  const subId = "dying-sub";
  const pullId = "dying-pull";
  const monitors: MonitorRecord[] = [];
  for (const id of healthyIds) monitors.push(await insertPush(adapter, id, { interval_seconds: 60, grace_seconds: 10 }));
  monitors.push(await insertPush(adapter, senderId, { interval_seconds: 60, grace_seconds: 10 }));
  monitors.push(await insertPush(adapter, subId, { interval_seconds: 600, grace_seconds: 0 }));
  monitors.push(
    await insertMonitor(adapter, {
      id: pullId,
      type: "pull",
      url: targetUrl,
      interval_seconds: 10,
      grace_seconds: 10,
      timeout_ms: 2000,
      ...WEBHOOK,
    }),
  );
  const tokens = new Map(monitors.map((monitor) => [monitor.id, monitor.push_token!]));
  const reports: TickReport[] = [];
  const pushAll = async (ids: string[], msg: string, sub = false): Promise<void> => {
    for (const id of ids) {
      await send(tokens.get(id)!, `?msg=${msg}-${id}`);
      if (sub && id === subId) await send(tokens.get(id)!, `?check=db&ttl=60&msg=${msg}-${id}`);
    }
  };
  const active = [...healthyIds, senderId, subId];

  // Normal start.
  clock.now = H + 10 * MIN;
  await pushAll(active, "start", true);
  reports.push(await runTick(adapter, { limits: NODE_LIMITS, now: clock.now }));
  clock.now += TICK;
  await pushAll(active, "start2", true);
  reports.push(await runTick(adapter, { limits: NODE_LIMITS, now: clock.now }));

  const off = options.restart ? 30 * SEC : 0;
  const faultStart = clock.now + TICK + off;
  let real = faultStart;
  if (options.kind === "behind") {
    const behind = real - options.offsetMs;
    clock.now = behind;
    await pushAll(active, "behind", true);
    reports.push(await runTick(adapter, { limits: NODE_LIMITS, now: clock.now }));
    for (let step = 1; step <= 2; step++) {
      real = faultStart + step * TICK;
      clock.now = real - options.offsetMs;
      if (step === 2) await pushAll(active, "behind2", true);
      reports.push(await runTick(adapter, { limits: NODE_LIMITS, now: clock.now }));
    }
    // Correct forward: the timer reports the wall interval that did not elapse.
    const correction = faultStart + 3 * TICK;
    clock.now = correction;
    const hitsBeforeCorrection = targetHits;
    reports.push(
      await runTick(adapter, {
        limits: NODE_LIMITS,
        now: correction,
        clockStep: { from: correction - options.offsetMs, to: correction },
      }),
    );
    targetStatus = 500;
    await pushAll(healthyIds, "after", false);
    await send(tokens.get(senderId)!, "?msg=last");
    await send(tokens.get(subId)!, "?msg=own");
    await send(tokens.get(subId)!, "?check=db&ttl=60&msg=last");
    for (let step = 1; step <= 15; step++) {
      real = correction + step * TICK;
      clock.now = real;
      if (step % 3 === 0) await pushAll(healthyIds, `after${step}`, false);
      if (step === 6) await send(tokens.get(subId)!, "?msg=own2");
      reports.push(await runTick(adapter, { limits: NODE_LIMITS, now: clock.now }));
    }
    return { reports, correction, hitsBeforeCorrection, healthyIds, senderId, subId, pullId };
  }

  // Ahead: the sender, sub-check and pull target are healthy while ahead.
  const ahead = real + options.offsetMs;
  clock.now = ahead;
  await pushAll(active, "ahead", true);
  reports.push(await runTick(adapter, { limits: NODE_LIMITS, now: clock.now }));
  for (let step = 1; step <= 2; step++) {
    real = faultStart + step * TICK;
    clock.now = real + options.offsetMs;
    if (step === 2) await pushAll(active, "ahead2", true);
    reports.push(await runTick(adapter, { limits: NODE_LIMITS, now: clock.now }));
  }
  const correction = faultStart + 3 * TICK;
  clock.now = correction;
  const hitsBeforeCorrection = targetHits;
  reports.push(await runTick(adapter, { limits: NODE_LIMITS, now: correction }));
  targetStatus = 500;
  await pushAll(healthyIds, "after", false);
  await send(tokens.get(senderId)!, "?msg=last");
  await send(tokens.get(subId)!, "?msg=own");
  await send(tokens.get(subId)!, "?check=db&ttl=60&msg=last");
  for (let step = 1; step <= 15; step++) {
    real = correction + step * TICK;
    clock.now = real;
    if (step % 3 === 0) await pushAll(healthyIds, `after${step}`, false);
    if (step === 6) await send(tokens.get(subId)!, "?msg=own2");
    reports.push(await runTick(adapter, { limits: NODE_LIMITS, now: clock.now }));
  }
  return { reports, correction, hitsBeforeCorrection, healthyIds, senderId, subId, pullId };
}

async function checkScenario(result: ScenarioResult, expectedMonitors: number): Promise<void> {
  const adapter = sqlite.adapter;
  const repairReports = result.reports.filter((report) => report.clockReset > 0);
  assert.equal(repairReports.length, 1, "exactly one repair tick");
  assert.equal(repairReports[0].clockReset, expectedMonitors, "the repair covered every monitor once");
  for (const id of result.healthyIds) {
    assert.equal((await getAlerts(adapter, id)).length, 0, `${id} has no alert`);
    const events = await getEvents(adapter, id);
    assert.deepEqual(events.map((event) => [event.from_state, event.to_state]), [[null, "up"]], id);
  }
  const sender = await getMonitor(adapter, result.senderId);
  assert.equal(sender.state, "down");
  assert.equal(sender.own_message, "missed push");
  const senderAlerts = await getAlerts(adapter, result.senderId);
  assert.equal(senderAlerts.length, 1);
  assert.equal(senderAlerts[0].to_state, "down");
  assert.ok((senderAlerts[0].created_at ?? 0) <= result.correction + 70 * SEC + TICK);
  const sub = await getMonitor(adapter, result.subId);
  assert.equal(sub.state, "degraded");
  const [check] = parseSubchecks(sub);
  assert.deepEqual([check.state, check.message], ["degraded", "expired"]);
  const subAlerts = await getAlerts(adapter, result.subId);
  assert.equal(subAlerts.length, 1);
  assert.equal(subAlerts[0].to_state, "degraded");
  assert.ok((subAlerts[0].created_at ?? 0) <= result.correction + 60 * SEC + TICK);
  const pull = await getMonitor(adapter, result.pullId);
  assert.equal(pull.state, "down");
  const pullAlerts = await getAlerts(adapter, result.pullId);
  assert.equal(pullAlerts.length, 1);
  assert.equal(pullAlerts[0].to_state, "down");
  assert.ok((pullAlerts[0].created_at ?? 0) <= result.correction + 20 * SEC + TICK);
  assert.ok(targetHits - result.hitsBeforeCorrection >= 2, "pull checks continued after the correction");
}

// ------------------------------------------------------------ clock faults

for (const offsetMs of [75 * SEC, 180 * SEC, 230 * SEC, 40 * MIN, 6 * HOUR_MS, 60 * DAY]) {
  test(`behind by ${offsetMs / SEC} s, with and without restart`, async () => {
    for (const restart of [false, true]) {
      await resetSqlite();
      const result = await runScenario({ kind: "behind", offsetMs, restart, healthy: 10 });
      await checkScenario(result, 13);
    }
  });
}

for (const offsetMs of [HOUR_MS, 24 * HOUR_MS, 30 * DAY]) {
  test(`ahead by ${offsetMs / SEC} s, with and without restart`, async () => {
    for (const restart of [false, true]) {
      await resetSqlite();
      const result = await runScenario({ kind: "ahead", offsetMs, restart, healthy: 10 });
      await checkScenario(result, 13);
    }
  });
}

test("a 55 s ahead clock is repaired", async () => {
  const adapter = sqlite.adapter;
  const now = H;
  const monitor = await insertPush(adapter, "ahead-55", { interval_seconds: 10, grace_seconds: 10 });
  await adapter
    .prepare(
      `UPDATE monitors SET own_state = 'up', state = 'up', last_state = 'up', own_at = ?, deadline_at = ?,
         evaluated_at = ?, open_hour = ? WHERE id = ?`,
    )
    .bind(now + 55 * SEC, now + 75 * SEC, now + 55 * SEC, now, monitor.id)
    .run();
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0 WHERE id = 1")
    .bind(now + 55 * SEC)
    .run();
  const repair = await runTick(adapter, { limits: NODE_LIMITS, now });
  assert.equal(repair.clockReset, 1);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.evaluated_at, now);
  assert.equal(row.deadline_at, now + 20 * SEC);
  await runTick(adapter, { limits: NODE_LIMITS, now: now + 10 * SEC });
  await runTick(adapter, { limits: NODE_LIMITS, now: now + 20 * SEC });
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
});

test("the repair clamps sub-check updated_at and resets future hour counters", async () => {
  const adapter = sqlite.adapter;
  const now = H;
  await insertMonitor(adapter, {
    id: "repair-fields",
    own_state: "up",
    state: "up",
    last_state: "up",
    own_at: now + 5 * HOUR_MS,
    deadline_at: now + 5 * HOUR_MS + 70 * SEC,
    evaluated_at: now + 5 * HOUR_MS,
    open_hour: now + 5 * HOUR_MS,
    up_ms: 30 * SEC,
    push_hour_start: now + 5 * HOUR_MS,
    push_hour_count: 7,
    subchecks: JSON.stringify([
      {
        name: "db",
        state: "up",
        message: "",
        updated_at: now + 5 * HOUR_MS,
        ttl_seconds: 60,
        expires_at: now + 5 * HOUR_MS + 60 * SEC,
        rows_hour_start: now + 5 * HOUR_MS,
        rows_hour_count: 4,
      },
    ]),
  });
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0 WHERE id = 1")
    .bind(now + 5 * HOUR_MS)
    .run();
  const report = await runTick(adapter, { limits: NODE_LIMITS, now });
  assert.equal(report.clockReset, 1);
  const row = await getMonitor(adapter, "repair-fields");
  assert.deepEqual([row.open_hour, row.up_ms], [now, 0]);
  assert.deepEqual([row.push_hour_start, row.push_hour_count], [now, 0]);
  const [check] = parseSubchecks(row);
  assert.equal(check.updated_at, now);
  assert.equal(check.expires_at, now + 60 * SEC);
  assert.deepEqual([check.rows_hour_start, check.rows_hour_count], [now, 0]);
});

test("1, 3 and 20 healthy push monitors pushing throughout", async () => {
  for (const healthy of [1, 3, 20]) {
    await resetSqlite();
    const behind = await runScenario({ kind: "behind", offsetMs: 230 * SEC, restart: false, healthy });
    await checkScenario(behind, healthy + 3);
    await resetSqlite();
    const ahead = await runScenario({ kind: "ahead", offsetMs: 24 * HOUR_MS, restart: false, healthy });
    await checkScenario(ahead, healthy + 3);
  }
});

// ------------------------------------------------------- timer and lease

function timerHarness(adapter: TestBackend["adapter"], start: number) {
  const wall = { now: start };
  const mono = { now: 0 };
  const reports: TickReport[] = [];
  const waiters: ((report: TickReport) => void)[] = [];
  const scheduler = startNodeScheduler(adapter, {
    periodMs: 40,
    limits: NODE_LIMITS,
    clock: () => wall.now,
    monotonic: () => mono.now,
    onTick: (report) => {
      reports.push(report);
      waiters.shift()?.(report);
    },
    onError: (error) => assert.fail(String(error)),
  });
  const nextTick = (): Promise<TickReport> =>
    new Promise((resolve) => {
      const index = reports.length;
      waiters.push((report) => resolve(report));
      assert.ok(index >= 0);
    });
  return { wall, mono, reports, scheduler, nextTick };
}

test("the Node timer detects a forward step after behind and reports a dead sender", async () => {
  const adapter = sqlite.adapter;
  const t0 = H + 10 * MIN;
  const healthy = await insertPush(adapter, "timer-healthy", { interval_seconds: 60, grace_seconds: 10 });
  const dying = await insertPush(adapter, "timer-dying", { interval_seconds: 60, grace_seconds: 10 });
  const clock = { now: t0 };
  const send = pusher(adapter, clock);
  await send(healthy.push_token!, "?msg=start");
  await send(dying.push_token!, "?msg=start");

  const harness = timerHarness(adapter, t0);
  try {
    const first = await harness.nextTick();
    assert.equal(first.clockReset, 0);

    // Clock jumps 75 s back; the timer's next tick repairs.
    const behind = t0 - 75 * SEC;
    harness.wall.now = behind;
    harness.mono.now = 1 * SEC;
    const second = await harness.nextTick();
    assert.equal(second.clockReset, 2);
    clock.now = behind;
    await send(healthy.push_token!, "?msg=behind");
    await send(dying.push_token!, "?msg=behind");

    // Corrected forward by 75 s: wall advances 75 s while monotonic advances 1 s.
    harness.wall.now = t0;
    harness.mono.now = 2 * SEC;
    clock.now = t0;
    // Pushes arriving before the next tick also see the step window.
    await send(healthy.push_token!, "?msg=corrected");
    await send(dying.push_token!, "?msg=corrected");
    const third = await harness.nextTick();
    assert.equal((await getAlerts(adapter, healthy.id)).length, 0, "no false alert for the healthy sender");
    assert.equal((await getAlerts(adapter, dying.id)).length, 0, "the step is not a missed push yet");

    let reported: number | null = null;
    for (let elapsed = 10 * SEC; elapsed <= 100 * SEC; elapsed += 10 * SEC) {
      harness.wall.now = t0 + elapsed;
      harness.mono.now = 2 * SEC + elapsed;
      if (elapsed % 20 * SEC === 0) {
        clock.now = t0 + elapsed;
        await send(healthy.push_token!, `?msg=keep-${elapsed}`);
      }
      const report = await harness.nextTick();
      assert.equal(report.clockReset, 0);
      if (reported === null && (await getMonitor(adapter, dying.id)).state === "down") reported = elapsed;
    }
    assert.equal(reported, 70 * SEC, "the dead sender is reported one period after the correction");
    assert.equal((await getAlerts(adapter, dying.id)).length, 1);
    assert.equal((await getAlerts(adapter, healthy.id)).length, 0);
    assert.equal(third.clockReset, 0);
  } finally {
    await harness.scheduler.stop();
  }
});

test("the Node timer limits its wait to one period when the clock steps back during a tick", async () => {
  const adapter = sqlite.adapter;
  const t0 = H + 10 * MIN;
  await insertMonitor(adapter, {
    id: "timer-pull",
    type: "pull",
    url: targetUrl,
    interval_seconds: 10,
    grace_seconds: 10,
    timeout_ms: 2000,
    ...WEBHOOK,
  });
  const wall = { now: t0 };
  const mono = { now: 0 };
  const reports: TickReport[] = [];
  let stepped = false;
  const scheduler = startNodeScheduler(adapter, {
    periodMs: 20,
    limits: NODE_LIMITS,
    clock: () => wall.now,
    monotonic: () => mono.now,
    fetch: async () => {
      if (!stepped) {
        stepped = true;
        wall.now = t0 - HOUR_MS;
        mono.now = 100;
      }
      return new Response("ok");
    },
    onTick: (report) => reports.push(report),
    onError: (error) => assert.fail(String(error)),
  });
  try {
    const deadline = Date.now() + 1000;
    while (reports.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(reports.length >= 2, "the next tick ran within one period, not after the clock error");
    assert.equal(reports[1].clockReset, 1);
    const row = await getMonitor(adapter, "timer-pull");
    assert.equal(row.evaluated_at, t0 - HOUR_MS);
    assert.equal((await getAlerts(adapter, "timer-pull")).length, 0);
  } finally {
    await scheduler.stop();
  }
});

test("a lease left by a killed process under the wrong clock is taken over", async () => {
  const adapter = sqlite.adapter;
  const now = H;
  await insertMonitor(adapter, {
    id: "dead-lease",
    own_state: "up",
    state: "up",
    last_state: "up",
    own_at: now + 6 * HOUR_MS,
    deadline_at: now + 6 * HOUR_MS + 70 * SEC,
    evaluated_at: now + 6 * HOUR_MS,
    open_hour: now + 6 * HOUR_MS,
  });
  await adapter
    .prepare(
      "UPDATE scheduler_state SET last_run_at = ?, lease_id = 'killed', lease_until = ? WHERE id = 1",
    )
    .bind(now + 6 * HOUR_MS, now + 6 * HOUR_MS + NODE_LIMITS.leaseMs)
    .run();
  const report = await runTick(adapter, { limits: NODE_LIMITS, now });
  assert.equal(report.ran, true);
  assert.equal(report.clockReset, 1);
  const row = await getMonitor(adapter, "dead-lease");
  assert.equal(row.evaluated_at, now);
  assert.equal(row.deadline_at, now + 70 * SEC);
});

test("a power cut during a tick then a start 40 min behind takes over the lease and repairs", async () => {
  const adapter = sqlite.adapter;
  const real = H + 10 * MIN;
  const now = real - 40 * MIN;
  await insertMonitor(adapter, {
    id: "power-cut",
    own_state: "up",
    state: "up",
    last_state: "up",
    own_at: real,
    deadline_at: real + 70 * SEC,
    evaluated_at: real,
    open_hour: Math.floor(real / HOUR_MS) * HOUR_MS,
  });
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = 'killed', lease_until = ? WHERE id = 1")
    .bind(real, real + NODE_LIMITS.leaseMs)
    .run();
  const report = await runTick(adapter, { limits: NODE_LIMITS, now });
  assert.equal(report.ran, true);
  assert.equal(report.clockReset, 1);
  const row = await getMonitor(adapter, "power-cut");
  assert.equal(row.evaluated_at, now);
  assert.equal(row.deadline_at, now + 70 * SEC);
});

test("a push racing the repair transaction is kept and the repair retries", async () => {
  const adapter = sqlite.adapter;
  const now = H;
  const racing = await insertPush(adapter, "race-monitor", { interval_seconds: 60, grace_seconds: 10 });
  const quiet = await insertPush(adapter, "race-quiet", { interval_seconds: 60, grace_seconds: 10 });
  for (const monitor of [racing, quiet]) {
    await adapter
      .prepare(
        `UPDATE monitors SET own_state = 'up', state = 'up', last_state = 'up', own_at = ?, deadline_at = ?,
           evaluated_at = ?, open_hour = ? WHERE id = ?`,
      )
      .bind(now + 5 * HOUR_MS, now + 5 * HOUR_MS + 70 * SEC, now + 5 * HOUR_MS, now + 5 * HOUR_MS, monitor.id)
      .run();
  }
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0 WHERE id = 1")
    .bind(now + 5 * HOUR_MS)
    .run();
  const clock = { now };
  const send = pusher(adapter, clock);
  let batches = 0;
  const beforeRepairWrite: DbAdapter = {
    ...(adapter.target === undefined ? {} : { target: adapter.target }),
    prepare: (query: string) => adapter.prepare(query),
    async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
      batches += 1;
      if (batches === 2) await send(racing.push_token!, "?msg=racing");
      return adapter.batch<T>(statements);
    },
  };
  const report = await runTick(beforeRepairWrite, { limits: NODE_LIMITS, now });
  assert.equal(report.clockReset, 2);
  const raced = await getMonitor(adapter, racing.id);
  assert.equal(raced.state, "up");
  assert.equal(raced.own_message, "racing");
  assert.equal(raced.evaluated_at, now);
  assert.equal(raced.deadline_at, now + 70 * SEC);
  const other = await getMonitor(adapter, quiet.id);
  assert.equal(other.evaluated_at, now);
  assert.equal(other.deadline_at, now + 70 * SEC);
});

test("a push after the repair transaction is not touched by it", async () => {
  const adapter = sqlite.adapter;
  const now = H;
  const monitor = await insertPush(adapter, "after-repair", { interval_seconds: 60, grace_seconds: 10 });
  await adapter
    .prepare(
      `UPDATE monitors SET own_state = 'up', state = 'up', last_state = 'up', own_at = ?, deadline_at = ?,
         evaluated_at = ?, open_hour = ? WHERE id = ?`,
    )
    .bind(now + 5 * HOUR_MS, now + 5 * HOUR_MS + 70 * SEC, now + 5 * HOUR_MS, now + 5 * HOUR_MS, monitor.id)
    .run();
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0 WHERE id = 1")
    .bind(now + 5 * HOUR_MS)
    .run();
  const clock = { now };
  const send = pusher(adapter, clock);
  const repair = await runTick(adapter, { limits: NODE_LIMITS, now });
  assert.equal(repair.clockReset, 1);
  clock.now = now + 5 * SEC;
  await send(monitor.push_token!, "?msg=after");
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.own_message, "after");
  assert.equal(row.own_at, now + 5 * SEC);
  assert.equal(row.evaluated_at, now + 5 * SEC);
  assert.equal(row.deadline_at, now + 5 * SEC + 70 * SEC);
});

// ------------------------------------------------------------ Cloudflare

test("a D1 tick never repairs and writes what main writes [d1]", async () => {
  const adapter = d1.adapter;
  await insertMonitor(adapter, {
    id: "d1-no-repair",
    own_state: "up",
    state: "up",
    last_state: "up",
    own_at: H + 24 * HOUR_MS,
    deadline_at: H + 24 * HOUR_MS + 70 * SEC,
    evaluated_at: H + 24 * HOUR_MS,
    open_hour: H + 24 * HOUR_MS,
  });
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0 WHERE id = 1")
    .bind(H + 24 * HOUR_MS)
    .run();
  const recorder = recordingAdapter(adapter);
  const report = await runTick(recorder.adapter, { limits: CLOUDFLARE_LIMITS, now: H });
  assert.equal(report.clockReset, 0);
  assert.equal(recorder.batchCount(), 2);
  assert.equal(recorder.readCount(), 0, "no extra query");
  assert.equal(recorder.rowsWritten(), 2, "the lease and the last-run row only");
  const row = await getMonitor(adapter, "d1-no-repair");
  assert.equal(row.evaluated_at, H + 24 * HOUR_MS);
  assert.equal(row.deadline_at, H + 24 * HOUR_MS + 70 * SEC);
  const state = await adapter
    .prepare("SELECT last_run_at FROM scheduler_state WHERE id = 1")
    .first<{ last_run_at: number }>();
  assert.equal(state?.last_run_at, H + 24 * HOUR_MS);
});

// ------------------------------------------------------------ normal clock

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

test("normal clock seeded random run with pauses, edits and a gap matches main [sqlite]", async () => {
  const adapter = sqlite.adapter;
  const rng = mulberry32(20261223);
  const clock = { now: H + 55 * MIN };
  const send = pusher(adapter, clock);
  const pushMon = await insertPush(adapter, "seed-push", { interval_seconds: 60, grace_seconds: 10 });
  const subMon = await insertPush(adapter, "seed-sub", { interval_seconds: 120, grace_seconds: 10 });
  await insertMonitor(adapter, {
    id: "seed-pull",
    type: "pull",
    url: targetUrl,
    interval_seconds: 60,
    grace_seconds: 10,
    timeout_ms: 2000,
    ...WEBHOOK,
  });

  for (let step = 1; step <= 40; step++) {
    clock.now += 10 * SEC;
    if (step % 7 === 0) targetStatus = rng() < 0.35 ? 500 : 200;
    if (step % 5 === 0) {
      const status = rng() < 0.15 ? "down" : rng() < 0.2 ? "degraded" : "up";
      await send(pushMon.push_token!, `?status=${status}&msg=m${step}`);
    }
    if (step % 4 === 0) {
      const status = rng() < 0.2 ? "down" : "up";
      const ttl = rng() < 0.7 ? "&ttl=35" : "";
      await send(subMon.push_token!, `?check=db&status=${status}${ttl}&msg=s${step}`);
    }
    const context = await readSchedulerContext(adapter);
    if (step === 8) await setMonitorPaused(adapter, pushMon.id, true, clock.now, context);
    if (step === 12) await setMonitorPaused(adapter, pushMon.id, false, clock.now, context);
    if (step === 16) {
      await commitOperations(
        adapter,
        [
          {
            monitorId: subMon.id,
            operation: { kind: "reschedule", at: clock.now, interval_seconds: 90, grace_seconds: 5 },
          },
        ],
        context,
      );
    }
    if (step === 22) clock.now += 5 * MIN;
    const report = await runTick(adapter, { limits: NODE_LIMITS, now: clock.now });
    assert.equal(report.clockReset, 0);
  }

  const monitors = await adapter
    .prepare(
      `SELECT id, state, last_state, own_state, own_message, own_at, fail_count, evaluated_at, deadline_at,
              open_hour, up_ms, degraded_ms, down_ms, push_hour_start, push_hour_count, subchecks, results
       FROM monitors ORDER BY id`,
    )
    .all();
  const events = await adapter
    .prepare("SELECT monitor_id, from_state, to_state, message, created_at FROM events ORDER BY id")
    .all();
  const alerts = await adapter
    .prepare("SELECT monitor_id, from_state, to_state, message, created_at FROM alerts ORDER BY id")
    .all();
  const hourly = await adapter
    .prepare("SELECT monitor_id, hour, up_ms, degraded_ms, down_ms FROM rollup_hourly ORDER BY monitor_id, hour")
    .all();
  const daily = await adapter
    .prepare("SELECT monitor_id, day, up_ms, degraded_ms, down_ms FROM rollup_daily ORDER BY monitor_id, day")
    .all();
  const scheduler = await adapter
    .prepare("SELECT last_run_at, gap_from, gap_to FROM scheduler_state WHERE id = 1")
    .all();
  assert.ok(events.results.length > 0);
  assert.ok(alerts.results.length > 0);
  assert.ok(hourly.results.length > 0);
  const snapshot = {
    monitors: monitors.results.map((row) => {
      const { results: stored, ...rest } = row as Record<string, unknown>;
      const entries = JSON.parse(String(stored)) as { at: number; status: string; message: string }[];
      return { ...rest, results: entries.map(({ at, status, message }) => ({ at, status, message })) };
    }),
    events: events.results,
    alerts: alerts.results,
    hourly: hourly.results,
    daily: daily.results,
    scheduler: scheduler.results,
  };
  const digest = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  assert.equal(digest, "0d97477eb162e044768a4f79b77b534dea1b9197d875aff3a287b315e70d88a0");
});
