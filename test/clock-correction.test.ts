import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { createPushRoutes } from "../src/push/routes.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import { runTick, type TickReport } from "../src/scheduler/tick.ts";
import type { DbAdapter, DbResult, DbStatement } from "../src/db/types.ts";
import { HOUR_MS, type MonitorRecord, type SubCheck } from "../src/state/engine.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  getEvents,
  getHourlyRollups,
  getMonitor,
  insertMonitor,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const SEC = 1000;
const MIN = 60_000;
const DAY = 86_400_000;
/** 2023-11-15T00:00:00Z, aligned to an hour and a day. */
const H = 1_700_006_400_000;
const WEBHOOK = { notify_type: "webhook" as const, notify_webhook_url: "https://example.invalid/hook" };

let d1: TestBackend;
let sqlite: TestBackend;
let target: Server;
let targetUrl: string;
let targetStatus = 200;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  target = createServer((_request, response) => {
    response.writeHead(targetStatus).end(targetStatus === 200 ? "ok" : "down");
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const { port } = target.address() as AddressInfo;
  targetUrl = `http://127.0.0.1:${port}/health`;
});

after(async () => {
  await d1.close();
  await sqlite.close();
  await new Promise<void>((resolve) => target.close(() => resolve()));
});

beforeEach(async () => {
  targetStatus = 200;
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter
      .prepare(
        "UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL, clock_reset_at = NULL WHERE id = 1",
      )
      .run();
  }
});

function both(name: string, fn: (adapter: TestBackend) => Promise<void>): void {
  test(`${name} [d1]`, async () => {
    await fn(d1);
  });
  test(`${name} [sqlite]`, async () => {
    await fn(sqlite);
  });
}

async function tick(
  adapter: TestBackend["adapter"],
  now: number,
  limits: TickLimits = NODE_LIMITS,
): Promise<TickReport> {
  return runTick(adapter, { limits, now });
}

interface Pusher {
  push(token: string, query?: string): Promise<void>;
}

function pusher(adapter: TestBackend["adapter"], clock: { now: number }): Pusher {
  const app = new Hono().route("/api/push", createPushRoutes({ now: () => clock.now }));
  return {
    async push(token, query = "") {
      const response = await app.request(`/api/push/${encodeURIComponent(token)}${query}`, undefined, {
        DB: adapter,
      });
      assert.equal(response.status, 200, await response.text());
    },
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

// ------------------------------------------------------------ behind clock

for (const scenario of [
  { label: "four minutes, no restart", behind: 4 * MIN, restart: false },
  { label: "minutes, no restart", behind: 10 * MIN, restart: false },
  { label: "minutes, restart", behind: 40 * MIN, restart: true },
  { label: "hours, no restart", behind: 2 * HOUR_MS, restart: false },
  { label: "months, restart", behind: 60 * DAY, restart: true },
]) {
  both(`a healthy sender sends no alert when a clock behind by ${scenario.label} is corrected`, async (backend) => {
    const adapter = backend.adapter;
    const id = `behind-${scenario.behind}-${scenario.restart ? "restart" : "running"}`;
    const monitor = await insertPush(adapter, id, { interval_seconds: 60, grace_seconds: 10 });
    const token = monitor.push_token!;
    const base = H + 20 * MIN;
    const clock = { now: base };
    const send = pusher(adapter, clock);

    await send.push(token, "?msg=start");
    await tick(adapter, base + 10 * SEC);

    const realStart = base + (scenario.restart ? 5 * MIN : 20 * SEC);
    let real = realStart;
    let offset = -scenario.behind;
    let nextPush = realStart;
    const advance = async (until: number): Promise<void> => {
      for (; real <= until; real += 10 * SEC) {
        clock.now = real + offset;
        if (real >= nextPush) {
          await send.push(token, `?msg=${real}`);
          nextPush += MIN;
        }
        await tick(adapter, clock.now);
      }
    };
    await advance(realStart + 120 * SEC);
    // The clock is corrected forward.
    offset = 0;
    real += 10 * SEC;
    await advance(real + 120 * SEC);

    const row = await getMonitor(adapter, id);
    assert.equal(row.state, "up");
    assert.equal(row.own_state, "up");
    assert.equal((await getAlerts(adapter, id)).length, 0);
    const events = await getEvents(adapter, id);
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].from_state, events[0].to_state], [null, "up"]);
  });
}

// ------------------------------------------------------------- ahead clock

for (const ahead of [15 * MIN, 5.5 * HOUR_MS, 24 * HOUR_MS, 30 * DAY]) {
  both(`dead sender, sub-check and pull target go down within one period after a ${ahead / MIN} min ahead clock is corrected`, async (backend) => {
    const adapter = backend.adapter;
    const suffix = String(ahead);
    const sender = await insertPush(adapter, `ahead-sender-${suffix}`, { interval_seconds: 60, grace_seconds: 10 });
    const sub = await insertPush(adapter, `ahead-sub-${suffix}`, { interval_seconds: 600, grace_seconds: 0 });
    const pull = await insertMonitor(adapter, {
      id: `ahead-pull-${suffix}`,
      type: "pull",
      url: targetUrl,
      interval_seconds: 60,
      grace_seconds: 10,
      timeout_ms: 2000,
      ...WEBHOOK,
    });
    const clock = { now: H };
    const send = pusher(adapter, clock);

    await send.push(sender.push_token!, "?msg=start");
    await send.push(sub.push_token!, "?msg=start");
    await send.push(sub.push_token!, "?check=db&ttl=60&msg=start");
    await tick(adapter, clock.now);

    // The clock runs ahead; the healthy sender, sub-check and pull target are
    // seen there, and the tick stores that time as the last run.
    const aheadAt = clock.now + 10 * SEC + ahead;
    clock.now = aheadAt;
    await send.push(sender.push_token!, "?msg=ahead");
    await send.push(sub.push_token!, "?msg=ahead");
    await send.push(sub.push_token!, "?check=db&ttl=60&msg=ahead");
    await tick(adapter, clock.now);
    assert.equal((await getMonitor(adapter, sender.id)).state, "up");
    assert.equal((await getMonitor(adapter, sub.id)).state, "up");
    assert.equal((await getMonitor(adapter, pull.id)).state, "up");

    // Corrected back to real time; the sender and sub-check stop and the pull
    // target fails.
    const corrected = aheadAt - ahead + 30 * SEC;
    clock.now = corrected;
    targetStatus = 500;
    const reset = await tick(adapter, clock.now);
    assert.equal(reset.clockReset, 3);
    assert.equal((await getMonitor(adapter, sender.id)).evaluated_at, corrected);
    assert.equal((await getMonitor(adapter, pull.id)).own_at, corrected);

    for (let elapsed = 10 * SEC; elapsed <= 130 * SEC; elapsed += 10 * SEC) {
      await tick(adapter, corrected + elapsed);
      if (elapsed === 70 * SEC) {
        assert.equal((await getMonitor(adapter, sender.id)).state, "down");
        assert.equal((await getMonitor(adapter, sub.id)).state, "degraded");
      }
    }

    const senderRow = await getMonitor(adapter, sender.id);
    assert.equal(senderRow.own_message, "missed push");
    const subRow = await getMonitor(adapter, sub.id);
    const [check] = parseSubchecks(subRow);
    assert.deepEqual([check.state, check.message], ["degraded", "expired"]);
    assert.equal((await getMonitor(adapter, pull.id)).state, "down");

    const senderAlerts = await getAlerts(adapter, sender.id);
    assert.equal(senderAlerts.length, 1);
    assert.equal(senderAlerts[0].to_state, "down");
    assert.ok((senderAlerts[0].created_at ?? 0) >= corrected + 60 * SEC);
    assert.ok((senderAlerts[0].created_at ?? 0) <= corrected + 80 * SEC);
    const subAlerts = await getAlerts(adapter, sub.id);
    assert.equal(subAlerts.length, 1);
    assert.equal(subAlerts[0].to_state, "degraded");
    const pullAlerts = await getAlerts(adapter, pull.id);
    assert.equal(pullAlerts.length, 1);
    assert.equal(pullAlerts[0].to_state, "down");
  });
}

// --------------------------------------------------------- repeated jumps

both("repeated clock jumps keep a healthy sender up without alerts", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertPush(adapter, "repeated-jumps", { interval_seconds: 60, grace_seconds: 10 });
  const token = monitor.push_token!;
  const clock = { now: H };
  const send = pusher(adapter, clock);
  await send.push(token, "?msg=start");
  await tick(adapter, clock.now);

  // Behind, then corrected.
  clock.now -= 30 * MIN;
  await send.push(token, "?msg=behind");
  await tick(adapter, clock.now);
  await send.push(token, "?msg=behind2");
  await tick(adapter, clock.now + 10 * SEC);
  clock.now += 30 * MIN + 20 * SEC;
  await send.push(token, "?msg=back");
  await tick(adapter, clock.now);
  // Ahead, then corrected.
  clock.now += 3 * HOUR_MS;
  await send.push(token, "?msg=ahead");
  await tick(adapter, clock.now);
  await send.push(token, "?msg=ahead2");
  await tick(adapter, clock.now + 10 * SEC);
  clock.now -= 3 * HOUR_MS + 20 * SEC;
  await send.push(token, "?msg=back2");
  await tick(adapter, clock.now);
  for (let step = 1; step <= 12; step++) {
    clock.now += 10 * SEC;
    if (step % 6 === 0) await send.push(token, `?msg=${step}`);
    await tick(adapter, clock.now);
  }

  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
  const events = await getEvents(adapter, monitor.id);
  assert.deepEqual(events.map((event) => [event.from_state, event.to_state]), [[null, "up"]]);
});

// ------------------------------------------------------------ sub-check budget

both("a clock jump ahead does not leave hour counters in the future", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertPush(adapter, "future-hour-reset");
  const token = monitor.push_token!;
  const clock = { now: H };
  const send = pusher(adapter, clock);
  await send.push(token);
  await send.push(token, "?check=db&ttl=180");
  const ahead = clock.now + 24 * HOUR_MS;
  clock.now = ahead;
  await send.push(token, "?msg=ahead");
  await send.push(token, "?check=db&ttl=180&msg=ahead");
  await tick(adapter, ahead);

  const corrected = H + 10 * MIN;
  clock.now = corrected;
  const reset = await tick(adapter, corrected);
  assert.equal(reset.clockReset, 1);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.push_hour_start, H);
  assert.equal(parseSubchecks(row)[0].rows_hour_start, H);
  await send.push(token, "?msg=corrected");
  await send.push(token, "?check=db&ttl=180&msg=corrected");
  const after = await getMonitor(adapter, monitor.id);
  assert.equal(after.push_hour_start, H);
  assert.equal(after.push_hour_count, 1);
  assert.equal(parseSubchecks(after)[0].rows_hour_start, H);
});

test("healthy sub-checks are not refused after a large clock jump ahead is corrected [sqlite]", async () => {
  const backend = sqlite;
  const adapter = backend.adapter;
  const monitor = await insertPush(adapter, "clock-budget", {
    interval_seconds: 86_400,
    grace_seconds: 10,
  });
  const token = monitor.push_token!;
  const names = ["check 0", "check 1", "check 2", "check 3", "check 4"];
  const clock = { now: H };
  const send = pusher(adapter, clock);
  await send.push(token);
  const ahead = H + 24 * HOUR_MS;
  clock.now = ahead;
  await send.push(token, "?msg=ahead");
  for (const check of names) await send.push(token, `?check=${encodeURIComponent(check)}&ttl=180&msg=ahead`);
  await tick(adapter, ahead);

  const corrected = H + MIN;
  clock.now = corrected;
  await tick(adapter, corrected);
  for (let minute = 1; minute <= 7 * 60; minute++) {
    clock.now = corrected + minute * MIN;
    await send.push(token, `?msg=${minute}`);
    for (const check of names) {
      await send.push(token, `?check=${encodeURIComponent(check)}&ttl=180&msg=${minute}`);
    }
  }
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
  for (const check of parseSubchecks(row)) assert.equal(check.state, "up");
});

// ------------------------------------------- more monitors than one tick writes

both("a clock correction resets more monitors than one tick may write", async (backend) => {
  const adapter = backend.adapter;
  const now = H;
  const statements = [];
  for (let index = 0; index < 62; index++) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO monitors (id, name, type, interval_seconds, grace_seconds, own_state, state, last_state, own_at,
             deadline_at, evaluated_at, open_hour, push_hour_start, push_hour_count, rev, created_at, updated_at)
           VALUES (?, 'Watchdog - Example', 'push', 60, 10, 'up', 'up', 'up', ?, ?, ?, ?, ?, 1, 'r', 0, 0)`,
        )
        .bind(
          `m${String(index).padStart(3, "0")}`,
          now + 5 * HOUR_MS,
          now + 5 * HOUR_MS + 70 * SEC,
          now + 5 * HOUR_MS,
          now + 5 * HOUR_MS,
          now + 5 * HOUR_MS,
        ),
    );
  }
  await adapter.batch(statements);
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0 WHERE id = 1")
    .bind(now + 5 * HOUR_MS)
    .run();

  const first = await tick(adapter, now, CLOUDFLARE_LIMITS);
  assert.equal(first.clockReset, 60);
  const stateRow = await adapter
    .prepare("SELECT last_run_at, clock_reset_at FROM scheduler_state WHERE id = 1")
    .first<{ last_run_at: number; clock_reset_at: number | null }>();
  assert.equal(stateRow?.last_run_at, now);
  assert.equal(stateRow?.clock_reset_at, now);

  const second = await tick(adapter, now + 60 * SEC, CLOUDFLARE_LIMITS);
  assert.equal(second.clockReset, 2);
  const done = await adapter
    .prepare("SELECT last_run_at, clock_reset_at FROM scheduler_state WHERE id = 1")
    .first<{ last_run_at: number; clock_reset_at: number | null }>();
  assert.equal(done?.clock_reset_at, now);
  const rows = await adapter
    .prepare("SELECT evaluated_at, deadline_at, push_hour_start, push_hour_count FROM monitors")
    .all<{ evaluated_at: number; deadline_at: number; push_hour_start: number; push_hour_count: number }>();
  for (const row of rows.results) {
    assert.equal(row.evaluated_at, now);
    assert.equal(row.deadline_at, now + 70 * SEC);
    assert.equal(row.push_hour_start, now);
    assert.equal(row.push_hour_count, 0);
  }

  const cleared = await tick(adapter, now + 65 * SEC, CLOUDFLARE_LIMITS);
  assert.equal(cleared.clockReset, 0);
  const finalState = await adapter
    .prepare("SELECT clock_reset_at FROM scheduler_state WHERE id = 1")
    .first<{ clock_reset_at: number | null }>();
  assert.equal(finalState?.clock_reset_at, null);
});

// ------------------------------------------------------------- paused monitor

both("a clock correction leaves a paused monitor paused with its pause end", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, {
    id: "paused-clock",
    paused: 1,
    paused_until: H + 5 * HOUR_MS,
    own_state: "up",
    state: null,
    last_state: "up",
    own_at: H + 5 * HOUR_MS,
    evaluated_at: H + 5 * HOUR_MS,
    open_hour: H + 5 * HOUR_MS,
  });
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0 WHERE id = 1")
    .bind(H + 5 * HOUR_MS)
    .run();
  const report = await tick(adapter, H + MIN);
  assert.equal(report.clockReset, 1);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, H + 5 * HOUR_MS);
  assert.equal(row.evaluated_at, H + MIN);
  assert.equal(row.own_at, H + MIN);
  assert.equal(row.open_hour, H);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
  assert.equal((await getEvents(adapter, monitor.id)).length, 0);
});

test("hourly rollups are not added by the clock correction step", async () => {
  const adapter = sqlite.adapter;
  await insertMonitor(adapter, {
    id: "rollup-reset",
    own_state: "up",
    state: "up",
    last_state: "up",
    own_at: H + 5 * HOUR_MS,
    deadline_at: H + 5 * HOUR_MS + 70 * SEC,
    evaluated_at: H + 5 * HOUR_MS,
    open_hour: H + 5 * HOUR_MS,
    up_ms: 30 * MIN,
  });
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0 WHERE id = 1")
    .bind(H + 5 * HOUR_MS)
    .run();
  await tick(adapter, H + MIN);
  assert.equal((await getHourlyRollups(adapter, "rollup-reset")).length, 0);
  const row = await getMonitor(adapter, "rollup-reset");
  assert.deepEqual([row.up_ms, row.degraded_ms, row.down_ms], [0, 0, 0]);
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

both("normal clock seeded random run matches the recorded snapshot", async (backend) => {
  const adapter = backend.adapter;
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
      await send.push(pushMon.push_token!, `?status=${status}&msg=m${step}`);
    }
    if (step % 4 === 0) {
      const status = rng() < 0.2 ? "down" : "up";
      const ttl = rng() < 0.7 ? "&ttl=35" : "";
      await send.push(subMon.push_token!, `?check=db&status=${status}${ttl}&msg=s${step}`);
    }
    const report = await tick(adapter, clock.now);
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
  assert.equal(digest, "9c384cdcc0fb57300aff69c6d018fa4127ee3f63550d1818e31b6ecf7f664c0b");
});

test("a reset tick whose write fails is retried on the next tick [sqlite]", async () => {
  const adapter = sqlite.adapter;
  await insertMonitor(adapter, {
    id: "reset-retry",
    own_state: "up",
    state: "up",
    last_state: "up",
    own_at: H + 5 * HOUR_MS,
    deadline_at: H + 5 * HOUR_MS + 70 * SEC,
    evaluated_at: H + 5 * HOUR_MS,
    open_hour: H + 5 * HOUR_MS,
  });
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0 WHERE id = 1")
    .bind(H + 5 * HOUR_MS)
    .run();
  let batches = 0;
  const failing: DbAdapter = {
    prepare: (query: string) => adapter.prepare(query),
    async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
      batches += 1;
      if (batches === 2) throw new Error("write failed");
      return adapter.batch<T>(statements);
    },
  };
  await assert.rejects(runTick(failing, { limits: NODE_LIMITS, now: H + MIN }), /write failed/);
  const afterFailure = await getMonitor(adapter, "reset-retry");
  assert.equal(afterFailure.evaluated_at, H + 5 * HOUR_MS, "nothing was reset");
  const stateAfterFailure = await adapter
    .prepare("SELECT last_run_at, lease_id FROM scheduler_state WHERE id = 1")
    .first<{ last_run_at: number; lease_id: string | null }>();
  assert.equal(stateAfterFailure?.last_run_at, H + 5 * HOUR_MS);
  assert.equal(stateAfterFailure?.lease_id, null);

  const retried = await tick(adapter, H + MIN + 10 * SEC);
  assert.equal(retried.clockReset, 1);
  const row = await getMonitor(adapter, "reset-retry");
  assert.equal(row.evaluated_at, H + MIN + 10 * SEC);
  assert.equal(row.deadline_at, H + MIN + 10 * SEC + 70 * SEC);
});
