// Regression tests for the review of maintenance windows: manual pauses that
// race with a tick, the PATCH pause path, the budget on resume, early ends
// after an edit, deleted monitors in a window, and dead senders behind a
// repeating window.

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { app } from "../src/app.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import {
  endMaintenanceWindowEarly,
  insertMaintenanceWindow,
  parseCreateWindowBody,
  parseUpdateWindowBody,
  reconcileMaintenance,
  updateMaintenanceWindow,
} from "../src/api/maintenance.ts";
import { monitorHistory } from "../src/api/history.ts";
import { limitsFor } from "../src/api/limits.ts";
import { parseUpdateBody, updateMonitorRow } from "../src/api/monitors.ts";
import type { DbAdapter, DbStatement } from "../src/db/types.ts";
import { createPushRoutes } from "../src/push/routes.ts";
import { NODE_LIMITS } from "../src/scheduler/limits.ts";
import { runTick } from "../src/scheduler/tick.ts";
import { applyPush, commitOperations, setMonitorPaused, type EngineContext } from "../src/state/engine.ts";
import { activeOccurrence, getMaintenanceWindow } from "../src/state/maintenance.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  getEvents,
  getMonitor,
  insertMonitor,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const SEC = 1000;
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
const RUNNING: EngineContext = { lastRunAt: null };
const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const ORIGIN = "https://canary.example";

let d1: TestBackend;
let sqlite: TestBackend;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
});

after(async () => {
  await d1.close();
  await sqlite.close();
});

beforeEach(async () => {
  resetVisibilityCache();
  resetPublicStatusCache();
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter.prepare("DELETE FROM settings").run();
    await backend.adapter
      .prepare(
        "UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1",
      )
      .run();
  }
});

function both(name: string, fn: (backend: TestBackend) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1));
  test(`${name} [sqlite]`, async () => fn(sqlite));
}

function envFor(backend: TestBackend, target: "cloudflare" | "node" = "node"): ApiBindings {
  return { DB: backend.adapter, ADMIN_TOKEN, TARGET: target };
}

async function call(env: ApiBindings, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${ADMIN_TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
  );
}

async function addWindow(adapter: DbAdapter, body: Record<string, unknown>, now = H): Promise<string> {
  const parsed = parseCreateWindowBody(body);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
  const inserted = await insertMaintenanceWindow(adapter, parsed.value, now);
  assert.ok(inserted.ok);
  return inserted.window.id;
}

/** Runs `fn` just before the `n`-th batch: the tick's write batch is the 2nd. */
function beforeBatch(adapter: DbAdapter, n: number, fn: () => Promise<void>): DbAdapter {
  let count = 0;
  return {
    prepare: (query: string) => adapter.prepare(query),
    async batch<T = unknown>(statements: DbStatement[]) {
      count += 1;
      if (count === n) await fn();
      return adapter.batch<T>(statements);
    },
  };
}

const tick = (adapter: DbAdapter, now: number) => runTick(adapter, { limits: NODE_LIMITS, now });

// ------------------------------------------------- 1. a manual pause wins a race

both("a manual pause made while a tick starts a window wins, and survives the window's end", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "race-start" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H - 10 * SEC }, RUNNING);
  await addWindow(adapter, { name: "W", mode: "once", starts_at: H, ends_at: H + 100 * SEC });
  const racing = beforeBatch(adapter, 2, async () => {
    await setMonitorPaused(adapter, monitor.id, true, H + 5 * SEC, RUNNING);
  });
  await tick(racing, H + 5 * SEC);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.pause_reason, "manual");
  assert.equal(row.paused_until, null);
  await tick(adapter, H + 101 * SEC);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1, "still paused after the window");
  assert.equal(row.pause_reason, "manual");
});

both("a due manual pause made open-ended during the tick that would convert it stays manual", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "race-due" });
  await setMonitorPaused(adapter, monitor.id, true, H - 20 * SEC, RUNNING, H + 3 * SEC);
  await addWindow(adapter, { name: "W", mode: "once", starts_at: H, ends_at: H + 100 * SEC });
  const racing = beforeBatch(adapter, 2, async () => {
    await setMonitorPaused(adapter, monitor.id, true, H + 4 * SEC, RUNNING);
  });
  await tick(racing, H + 5 * SEC);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.pause_reason, "manual");
  assert.equal(row.paused_until, null);
});

both("a manual pause made while a tick ends a window is not resumed", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "race-end" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H - 10 * SEC }, RUNNING);
  await addWindow(adapter, { name: "W", mode: "once", starts_at: H, ends_at: H + 100 * SEC });
  await tick(adapter, H + 5 * SEC);
  const racing = beforeBatch(adapter, 2, async () => {
    await setMonitorPaused(adapter, monitor.id, true, H + 101 * SEC, RUNNING);
  });
  await tick(racing, H + 101 * SEC);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.pause_reason, "manual");
});

both("the automatic resume of a due timed pause never resumes a maintenance pause", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "due-maint" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H - 10 * SEC }, RUNNING);
  await addWindow(adapter, { name: "W", mode: "once", starts_at: H, ends_at: H + 100 * SEC });
  await reconcileMaintenance(adapter, H + 5 * SEC, RUNNING);
  const [outcome] = await commitOperations(
    adapter,
    [{ monitorId: monitor.id, operation: { kind: "set_paused", paused: false, at: H + 200 * SEC, onlyIfDue: true } }],
    RUNNING,
  );
  assert.equal(outcome.written, false);
  assert.equal((await getMonitor(adapter, monitor.id)).pause_reason, "maintenance");
});

// ------------------------------------------ 2. PATCH paused is the pause route

both("PATCH paused true during a window is a manual pause, and false resumes like the route", async (backend) => {
  const env = envFor(backend);
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "patch-pause" });
  const now = Date.now();
  await addWindow(adapter, { name: "W", mode: "once", starts_at: now - MIN, ends_at: now + HOUR }, now);
  await reconcileMaintenance(adapter, now, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).pause_reason, "maintenance");

  const paused = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { paused: true });
  assert.equal(paused.status, 200);
  const body = (await paused.json()) as { pause_reason: string; paused_until: number | null };
  assert.equal(body.pause_reason, "manual");
  assert.equal(body.paused_until, null);

  const resumed = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { paused: false });
  assert.equal(resumed.status, 200);
  const after = (await resumed.json()) as { paused: boolean; pause_reason: string };
  assert.equal(after.paused, true, "the window keeps it paused");
  assert.equal(after.pause_reason, "maintenance");
});

// ------------------------------------------------- 3. the budget on resume

both("resuming inside a window is checked against the pull budget", async (backend) => {
  const env = envFor(backend, "cloudflare");
  const adapter = backend.adapter;
  for (let index = 0; index < 40; index += 1) {
    await insertMonitor(adapter, { id: `pull-${index}`, type: "pull", url: "https://example.com/", interval_seconds: 60 });
  }
  const extra = await insertMonitor(adapter, {
    id: "pull-extra",
    type: "pull",
    url: "https://example.com/",
    interval_seconds: 60,
    paused: 1,
    pause_reason: "manual",
  });
  const now = Date.now();
  await addWindow(adapter, { name: "W", monitor_ids: [extra.id], mode: "once", starts_at: now - MIN, ends_at: now + HOUR }, now);
  const resumed = await call(env, "POST", `/api/v1/monitors/${extra.id}/resume`);
  assert.equal(resumed.status, 400);
  assert.equal(((await resumed.json()) as { error: string }).error, "over_budget");
  const row = await getMonitor(adapter, extra.id);
  assert.equal(row.pause_reason, "manual", "still an open-ended manual pause");
  assert.equal(row.paused_until, null);
});

both("resume-all during a window keeps covered monitors paused for maintenance", async (backend) => {
  const env = envFor(backend);
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "resume-all", paused: 1, pause_reason: "manual" });
  const now = Date.now();
  await addWindow(adapter, { name: "W", mode: "once", starts_at: now - MIN, ends_at: now + HOUR }, now);
  const response = await call(env, "POST", "/api/v1/monitors/resume");
  assert.equal(response.status, 200);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.pause_reason, "maintenance");
});

both("a window change marks the public snapshot for a rebuild", async (backend) => {
  const env = envFor(backend);
  await insertMonitor(backend.adapter, { id: "public-one" });
  await call(env, "PATCH", "/api/v1/settings", { visibility: "status" });
  const first = (await (await app.fetch(new Request(`${ORIGIN}/api/status`), env)).json()) as {
    monitors: { maintenance: unknown }[];
  };
  assert.equal(first.monitors[0].maintenance, null);
  const now = Date.now();
  const created = await call(env, "POST", "/api/v1/maintenance-windows", {
    name: "W",
    mode: "once",
    starts_at: now - MIN,
    ends_at: now + HOUR,
  });
  assert.equal(created.status, 201);
  const second = (await (await app.fetch(new Request(`${ORIGIN}/api/status`), env)).json()) as {
    monitors: { maintenance: { ends_at: number } | null }[];
  };
  assert.equal(second.monitors[0].maintenance?.ends_at, now + HOUR);
});

// ------------------------------------------------- 4. early end and edits

both("an early end stays in force after an edit that keeps the schedule", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "early-edit" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  const id = await addWindow(adapter, {
    name: "Nightly",
    mode: "repeating",
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    local_start: "00:00",
    duration_seconds: 7200,
    timezone: "UTC",
  });
  await reconcileMaintenance(adapter, H + 10 * MIN, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).paused, 1);
  assert.ok((await endMaintenanceWindowEarly(adapter, id, H + 10 * MIN)).ok);
  await reconcileMaintenance(adapter, H + 10 * MIN, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).paused, 0);

  const renamed = parseUpdateWindowBody((await getMaintenanceWindow(adapter, id))!, { name: "Renamed" });
  assert.ok(renamed.ok);
  await updateMaintenanceWindow(adapter, id, renamed.value, H + 20 * MIN);
  await reconcileMaintenance(adapter, H + 20 * MIN, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).paused, 0, "a rename does not start it again");
  assert.equal(activeOccurrence((await getMaintenanceWindow(adapter, id))!, H + 20 * MIN), null);

  // A schedule whose occurrence starts after the early end is active again.
  const moved = parseUpdateWindowBody((await getMaintenanceWindow(adapter, id))!, { local_start: "00:15" });
  assert.ok(moved.ok);
  await updateMaintenanceWindow(adapter, id, moved.value, H + 20 * MIN);
  await reconcileMaintenance(adapter, H + 20 * MIN, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).paused, 1);
});

// ------------------------------------------- 5. a deleted monitor in a window

both("a window naming a deleted monitor can still be edited", async (backend) => {
  const env = envFor(backend);
  const adapter = backend.adapter;
  const kept = await insertMonitor(adapter, { id: "kept" });
  const gone = await insertMonitor(adapter, { id: "gone" });
  const now = Date.now();
  const created = await call(env, "POST", "/api/v1/maintenance-windows", {
    name: "W",
    monitor_ids: [kept.id, gone.id],
    mode: "once",
    starts_at: now + HOUR,
    ends_at: now + 2 * HOUR,
  });
  assert.equal(created.status, 201);
  const id = ((await created.json()) as { id: string }).id;
  assert.equal((await call(env, "DELETE", `/api/v1/monitors/${gone.id}`)).status, 204);
  const patched = await call(env, "PATCH", `/api/v1/maintenance-windows/${id}`, { name: "Renamed" });
  assert.equal(patched.status, 200, await patched.clone().text());
  // Sending an unknown id is still refused.
  const bad = await call(env, "PATCH", `/api/v1/maintenance-windows/${id}`, { monitor_ids: [gone.id] });
  assert.equal(bad.status, 400);
});

// --------------------------------- 6. a dead sender behind a repeating window

interface Sender {
  id: string;
  interval: number;
  grace: number;
  /** Push times, from `H`, as offsets within each period of `every`. */
  every: number;
  offset: number;
  /** Last push before the sender dies, or null when it keeps pushing. */
  deadAfter: number | null;
  /** How long it is simulated. */
  days: number;
  check?: { name: string; ttl: number };
}

const WINDOW_START = 3 * HOUR;
const WINDOW_LENGTH = HOUR;
/** Canary was off across the window's start on day 3, and across its end on day 4. */
const OFF = [
  { from: H + 3 * DAY + 2 * HOUR + 58 * MIN, to: H + 3 * DAY + 3 * HOUR + 25 * MIN },
  { from: H + 4 * DAY + 3 * HOUR + 50 * MIN, to: H + 4 * DAY + 4 * HOUR + 3 * MIN },
];
const TICK = HOUR;

function senders(): Sender[] {
  const daily = (name: string, offset: number): Sender[] =>
    [false, true].map((dead) => ({
      id: `${name}-${dead ? "dead" : "ok"}`,
      interval: DAY,
      grace: HOUR,
      every: DAY,
      offset,
      deadAfter: dead ? H + 2 * DAY + offset : null,
      days: 14,
    }));
  const list: Sender[] = [
    ...daily("daily-before", 2 * HOUR + 55 * MIN),
    ...daily("daily-inside", 3 * HOUR + 30 * MIN),
    ...daily("daily-after", 4 * HOUR + 5 * MIN),
  ];
  for (const dead of [false, true]) {
    list.push({
      id: `hourly-${dead ? "dead" : "ok"}`,
      interval: HOUR,
      grace: 5 * MIN,
      every: HOUR,
      offset: 20 * MIN,
      deadAfter: dead ? H + 2 * DAY + 3 * HOUR + 20 * MIN : null,
      days: 4,
    });
    list.push({
      id: `weekly-${dead ? "dead" : "ok"}`,
      interval: 7 * DAY,
      grace: HOUR,
      every: 7 * DAY,
      offset: 12 * HOUR,
      deadAfter: dead ? H + 12 * HOUR : null,
      days: 14,
    });
    // The monitor itself is healthy every day; its sub-check runs daily inside the window.
    list.push({
      id: `ttl-${dead ? "dead" : "ok"}`,
      interval: DAY,
      grace: HOUR,
      every: DAY,
      offset: 3 * HOUR + 30 * MIN,
      deadAfter: dead ? H + 2 * DAY + 3 * HOUR + 30 * MIN : null,
      days: 14,
      check: { name: "job", ttl: 25 * HOUR },
    });
  }
  return list;
}

// 14 days on node:sqlite; local D1 is slow, so it runs the first 4 days, which
// cover every dead sender but the weekly one and both times Canary was off.
both("a daily window does not hide dead senders, and raises nothing for healthy ones", async (backend) => {
  const adapter = backend.adapter;
  const horizon = backend.name === "d1" ? 4 : 14;
  const list = senders()
    .filter((sender) => sender.every < horizon * DAY)
    .map((sender) => ({ ...sender, days: Math.min(sender.days, horizon) }));
  for (const sender of list) {
    await insertMonitor(adapter, {
      id: sender.id,
      type: "push",
      interval_seconds: sender.interval / 1000,
      grace_seconds: sender.grace / 1000,
      push_token: `token-${sender.id}`.padEnd(12, "x"),
    });
    // Existing monitors: pushed before the simulation starts.
    await applyPush(adapter, sender.id, { status: "up", message: "ok", at: H - MIN }, RUNNING);
    if (sender.check) {
      await applyPush(
        adapter,
        sender.id,
        { status: "up", message: "ok", at: H - MIN, check: sender.check.name, ttlSeconds: sender.check.ttl / 1000 },
        RUNNING,
      );
    }
  }
  await addWindow(adapter, {
    name: "Nightly",
    mode: "repeating",
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    local_start: "03:00",
    duration_seconds: WINDOW_LENGTH / 1000,
    timezone: "UTC",
  });

  type Event = { at: number; push?: { token: string; query: string } };
  const events: Event[] = [];
  const end = H + horizon * DAY;
  for (let at = H; at < end; at += TICK) events.push({ at });
  for (let day = 0; day < horizon; day += 1) {
    events.push({ at: H + day * DAY + WINDOW_START + MIN }, { at: H + day * DAY + WINDOW_START + WINDOW_LENGTH + MIN });
  }
  for (const off of OFF) events.push({ at: off.to });
  for (const sender of list) {
    const token = `token-${sender.id}`.padEnd(12, "x");
    const last = H + sender.days * DAY;
    if (sender.check) {
      for (let at = H + 12 * HOUR; at < last; at += DAY) events.push({ at, push: { token, query: "status=up" } });
    }
    for (let at = H + sender.offset; at < last; at += sender.every) {
      if (sender.deadAfter !== null && at > sender.deadAfter) break;
      const query = sender.check ? `status=up&check=${sender.check.name}&ttl=${sender.check.ttl / 1000}` : "status=up";
      events.push({ at, push: { token, query } });
    }
  }
  events.sort((a, b) => a.at - b.at || (a.push ? -1 : 1));

  let now = H;
  const pushApp = new Hono().route("/api/push", createPushRoutes({ now: () => now }));
  const isOff = (at: number) => OFF.some((off) => at >= off.from && at < off.to);
  let gap = false;
  for (const event of events) {
    if (isOff(event.at)) {
      gap = true;
      continue;
    }
    now = event.at;
    // Ticks between the simulated ones would have run: the scheduler ran a
    // minute ago, except right after Canary was off.
    if (!gap) {
      await adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(now - MIN).run();
    }
    if (event.push) {
      const response = await pushApp.fetch(new Request(`${ORIGIN}/api/push/${event.push.token}?${event.push.query}`), {
        DB: adapter,
        TARGET: "node",
      });
      assert.equal(response.status, 200, await response.clone().text());
    } else {
      await tick(adapter, now);
      gap = false;
    }
  }

  for (const sender of list) {
    // A healthy sender simulated for fewer days stops pushing at the end.
    const until = H + sender.days * DAY;
    const bad = (await getEvents(adapter, sender.id)).filter(
      (event) => event.to_state !== "up" && (sender.deadAfter !== null || event.created_at < until),
    );
    if (sender.deadAfter === null) {
      assert.deepEqual(bad, [], `${sender.id}: a healthy sender raises nothing`);
      continue;
    }
    assert.ok(bad.length > 0, `${sender.id}: a dead sender is reported`);
    const period = sender.check ? sender.check.ttl : sender.interval + sender.grace;
    // The clock stops during each window inside the period, at most one a
    // day, plus up to one tick to notice; Canary off adds its own length.
    const windows = Math.ceil(period / DAY) + 1;
    const bound = sender.deadAfter + period + windows * WINDOW_LENGTH + TICK;
    assert.ok(bad[0].created_at > sender.deadAfter + period - WINDOW_LENGTH, `${sender.id}: not reported early`);
    assert.ok(bad[0].created_at <= bound, `${sender.id}: reported at ${(bad[0].created_at - sender.deadAfter) / HOUR} h`);
  }
});

// ------------------------- second review: a window's end, rule A and rule B

/**
 * Ticks every `step` from `from` to `to` (the scheduler ran a minute
 * earlier, except right after Canary was off), with pushes through the push
 * route. Pushes and ticks while Canary is off are lost.
 */
async function drive(
  adapter: DbAdapter,
  from: number,
  to: number,
  pushes: { at: number; token: string; query?: string }[],
  off: { from: number; to: number }[] = [],
  step = HOUR,
): Promise<void> {
  type Step = { at: number; push?: { token: string; query?: string } };
  const steps: Step[] = pushes.map((push) => ({ at: push.at, push }));
  for (let at = from; at <= to; at += step) steps.push({ at });
  for (const span of off) if (span.to <= to) steps.push({ at: span.to });
  steps.sort((a, b) => a.at - b.at || (a.push ? -1 : 1));
  let now = from;
  let lastAt = from;
  const routes = new Hono().route("/api/push", createPushRoutes({ now: () => now }));
  let gap = false;
  for (const step of steps) {
    if (off.some((span) => step.at >= span.from && step.at < span.to)) {
      gap = true;
      continue;
    }
    // An outage between two steps with no step inside it is still an outage.
    if (off.some((span) => span.to > lastAt && span.from < step.at && span.to <= step.at)) gap = true;
    lastAt = step.at;
    now = step.at;
    if (!gap) await adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(now - MIN).run();
    if (step.push) {
      const response = await routes.fetch(
        new Request(`${ORIGIN}/api/push/${step.push.token}?${step.push.query ?? "status=up"}`),
        { DB: adapter, TARGET: "node" },
      );
      assert.equal(response.status, 200);
    } else {
      await tick(adapter, now);
      gap = false;
    }
  }
}

const NIGHTLY = {
  name: "Nightly",
  mode: "repeating",
  weekdays: [0, 1, 2, 3, 4, 5, 6],
  local_start: "03:00",
  duration_seconds: 3600,
  timezone: "UTC",
};

function daily(at: number, days: number, token: string, until = days, query?: string) {
  return Array.from({ length: Math.min(days, until) }, (_, day) => ({ at: H + day * DAY + at, token, query }));
}

both("a dead sender is reported after Canary was off over its deadline, before a window", async (backend) => {
  const adapter = backend.adapter;
  const token = "token-outage-hourly";
  await insertMonitor(adapter, { id: "outage-hourly", interval_seconds: 3600, grace_seconds: 300, push_token: token });
  await addWindow(adapter, NIGHTLY);
  // Last push 01:20; Canary and the sender lose power from 01:30 to 02:50,
  // and only Canary comes back.
  const pushes = [0, 1].map((hour) => ({ at: H + hour * HOUR + 20 * MIN, token }));
  await drive(adapter, H, H + 6 * HOUR, pushes, [{ from: H + 90 * MIN, to: H + 170 * MIN }], 15 * MIN);
  const down = (await getEvents(adapter, "outage-hourly")).find((event) => event.to_state === "down");
  assert.ok(down, "the dead sender is reported");
  // 65 min from 02:50, with the hour of the window left out: 04:55.
  assert.equal(down.created_at, H + 4 * HOUR + 55 * MIN);
});

both("a job inside the window stays monitored after Canary was off over a night", async (backend) => {
  const adapter = backend.adapter;
  const token = "token-outage-daily";
  await insertMonitor(adapter, { id: "outage-daily", interval_seconds: 86_400, grace_seconds: 1800, push_token: token });
  await addWindow(adapter, NIGHTLY);
  // Every night at 03:30, inside the window; Canary off from 02:00 to 09:00
  // on day 1; the job dies after day 6.
  const pushes = daily(3 * HOUR + 30 * MIN, 9, token, 7);
  await drive(adapter, H, H + 9 * DAY, pushes, [{ from: H + DAY + 2 * HOUR, to: H + DAY + 9 * HOUR }]);
  const downs = (await getEvents(adapter, "outage-daily")).filter((event) => event.to_state === "down");
  assert.equal(downs.length, 1, "reported once, after it died");
  assert.ok(downs[0].created_at > H + 7 * DAY && downs[0].created_at <= H + 7 * DAY + 6 * HOUR);
});

both("a job inside the window recovers at the window's end after one missed run", async (backend) => {
  const adapter = backend.adapter;
  const token = "token-missed-daily";
  await insertMonitor(adapter, {
    id: "missed-daily",
    interval_seconds: 86_400,
    grace_seconds: 1800,
    push_token: token,
    notify_type: "webhook",
    notify_webhook_url: "https://hooks.example.invalid/hook",
  });
  await addWindow(adapter, NIGHTLY);
  const pushes = daily(3 * HOUR + 30 * MIN, 6, token).filter((push) => push.at !== H + 2 * DAY + 3 * HOUR + 30 * MIN);
  await drive(adapter, H, H + 6 * DAY, pushes);
  const history = await getEvents(adapter, "missed-daily");
  assert.deepEqual(
    history.map((event) => event.to_state),
    ["up", "down", "up"],
    "reported once, recovered once",
  );
  assert.equal(history[2].created_at, H + 3 * DAY + 4 * HOUR, "at the end of the window it pushed in");
  const row = await getMonitor(adapter, "missed-daily");
  assert.equal(row.state, "up");
});

both("a sub-check pushed inside the window recovers after one missed run", async (backend) => {
  const adapter = backend.adapter;
  const token = "token-missed-check";
  await insertMonitor(adapter, { id: "missed-check", interval_seconds: 86_400, grace_seconds: 1800, push_token: token });
  await addWindow(adapter, NIGHTLY);
  const main = daily(12 * HOUR, 6, token);
  const checks = daily(3 * HOUR + 30 * MIN, 6, token, 6, "status=up&check=job&ttl=90000").filter(
    (push) => push.at !== H + 2 * DAY + 3 * HOUR + 30 * MIN,
  );
  await drive(adapter, H, H + 6 * DAY, [...main, ...checks]);
  const history = await getEvents(adapter, "missed-check");
  assert.deepEqual(history.map((event) => event.to_state), ["up", "degraded", "up"]);
  assert.equal((await getMonitor(adapter, "missed-check")).state, "up");
});

both("a down pushed inside the window is reported once at its end", async (backend) => {
  const adapter = backend.adapter;
  const token = "token-down-inside";
  await insertMonitor(adapter, { id: "down-inside", interval_seconds: 86_400, grace_seconds: 1800, push_token: token });
  await addWindow(adapter, NIGHTLY);
  const pushes = [
    { at: H + 2 * HOUR, token },
    { at: H + 3 * HOUR + 10 * MIN, token, query: "status=down&msg=failed" },
    { at: H + 3 * HOUR + 20 * MIN, token, query: "status=down&msg=failed" },
  ];
  await drive(adapter, H, H + 5 * HOUR, pushes, [], 10 * MIN);
  const history = await getEvents(adapter, "down-inside");
  assert.deepEqual(history.map((event) => [event.to_state, event.created_at - H]), [
    ["up", 2 * HOUR],
    ["down", 4 * HOUR],
  ]);
});

both("an interval change inside a window starts one new period from the stopped clock", async (backend) => {
  const adapter = backend.adapter;
  const token = "token-resched";
  await insertMonitor(adapter, { id: "resched", interval_seconds: 600, grace_seconds: 60, push_token: token });
  await addWindow(adapter, NIGHTLY);
  await drive(adapter, H + 2 * HOUR, H + 3 * HOUR + 5 * MIN, [{ at: H + 2 * HOUR + 58 * MIN, token }], [], 5 * MIN);
  const row = await getMonitor(adapter, "resched");
  assert.equal(row.pause_reason, "maintenance");
  const parsed = parseUpdateBody({ interval_seconds: 86_400 }, row, limitsFor("node"));
  assert.ok(parsed.ok);
  assert.ok(await updateMonitorRow(adapter, row, parsed.value.config, H + 3 * HOUR + 5 * MIN, RUNNING));
  await drive(adapter, H + 3 * HOUR + 10 * MIN, H + 8 * HOUR, [], [], 10 * MIN);
  assert.deepEqual((await getEvents(adapter, "resched")).map((event) => event.to_state), ["up"]);
  assert.equal((await getMonitor(adapter, "resched")).deadline_at, H + 4 * HOUR + 86_460 * SEC);
});

both("overlapping windows stop the clock at the earliest start", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "overlap-start", interval_seconds: 3600, grace_seconds: 300 });
  // The deadline is at 03:05, between the two starts; no tick runs until 03:20.
  await applyPush(adapter, monitor.id, { status: "up", at: H + 2 * HOUR, message: "ok" }, RUNNING);
  await addWindow(adapter, { name: "A", mode: "once", starts_at: H + 3 * HOUR, ends_at: H + 4 * HOUR });
  await addWindow(adapter, { name: "B", mode: "once", starts_at: H + 3 * HOUR + 10 * MIN, ends_at: H + 5 * HOUR });
  await reconcileMaintenance(adapter, H + 3 * HOUR + 20 * MIN, RUNNING);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.evaluated_at, H + 3 * HOUR);
  assert.deepEqual((await getEvents(adapter, monitor.id)).map((event) => event.to_state), ["up"]);
});

both("ended once windows are deleted a day later, and at most 40 are stored", async (backend) => {
  const adapter = backend.adapter;
  const now = H + 10 * DAY;
  for (let index = 0; index < 21; index += 1) {
    await addWindow(adapter, { name: `Ended ${index}`, mode: "once", starts_at: now - 3 * HOUR, ends_at: now - 2 * HOUR }, now);
  }
  for (let index = 0; index < 19; index += 1) {
    await addWindow(adapter, { name: `Later ${index}`, mode: "once", starts_at: now + HOUR, ends_at: now + 2 * HOUR }, now);
  }
  const parsed = parseCreateWindowBody({ name: "One more", mode: "once", starts_at: now + HOUR, ends_at: now + 2 * HOUR });
  assert.ok(parsed.ok);
  assert.equal((await insertMaintenanceWindow(adapter, parsed.value, now)).ok, false, "40 stored");
  // The first tick of an hour a day later deletes the ended ones.
  await adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(now + DAY - 2 * MIN).run();
  await tick(adapter, now + DAY);
  const left = await adapter.prepare("SELECT COUNT(*) AS n FROM maintenance_windows").first<{ n: number }>();
  assert.equal(left?.n, 19);
  assert.equal((await insertMaintenanceWindow(adapter, parsed.value, now + DAY)).ok, true);
});

both("time in a window is no data in the hourly and daily figures", async (backend) => {
  const adapter = backend.adapter;
  const token = "token-figures";
  await insertMonitor(adapter, { id: "figures", interval_seconds: 3600, grace_seconds: 300, push_token: token });
  await addWindow(adapter, NIGHTLY);
  const pushes = Array.from({ length: 6 }, (_, hour) => ({ at: H + hour * HOUR + 50 * MIN, token }));
  await drive(adapter, H, H + 6 * HOUR, pushes, [], 10 * MIN);
  const history = await monitorHistory(adapter, "figures", H + 6 * HOUR);
  assert.ok(history);
  const hour = (at: number) => history.hours[(at - history.hours_start) / HOUR];
  assert.equal(hour(H + 3 * HOUR), null, "the window's hour has no data");
  assert.equal(hour(H + 2 * HOUR)?.up_ms, HOUR);
  assert.equal(hour(H + 4 * HOUR)?.up_ms, HOUR);
  const day = history.days[(H - history.days_start) / DAY];
  assert.deepEqual(day, { up_ms: 6 * HOUR - 50 * MIN - HOUR, degraded_ms: 0, down_ms: 0 });
});

// ------------------------------------------------------ third review

const WEBHOOK = { notify_type: "webhook", notify_webhook_url: "https://hooks.example.invalid/hook" } as const;

both("a status change in a window survives every way of pausing by hand", async (backend) => {
  const env = envFor(backend);
  const adapter = backend.adapter;
  const cases: { name: string; initial: "up" | "down"; next: "up" | "down" }[] = [
    { name: "failure", initial: "up", next: "down" },
    { name: "recovery", initial: "down", next: "up" },
  ];
  const ways = (id: string) => [
    {
      name: "timed pause and resume",
      pause: () => call(env, "POST", `/api/v1/monitors/${id}/pause`, { duration_seconds: 3600 }),
      resume: () => call(env, "POST", `/api/v1/monitors/${id}/resume`),
    },
    {
      name: "open-ended pause and resume",
      pause: () => call(env, "POST", `/api/v1/monitors/${id}/pause`),
      resume: () => call(env, "POST", `/api/v1/monitors/${id}/resume`),
    },
    {
      name: "pause-all and resume-all",
      pause: () => call(env, "POST", "/api/v1/monitors/pause"),
      resume: () => call(env, "POST", "/api/v1/monitors/resume"),
    },
    {
      name: "timed pause-all and resume-all",
      pause: () => call(env, "POST", "/api/v1/monitors/pause", { duration_seconds: 3600 }),
      resume: () => call(env, "POST", "/api/v1/monitors/resume"),
    },
    {
      name: "PATCH paused true and false",
      pause: () => call(env, "PATCH", `/api/v1/monitors/${id}`, { paused: true }),
      resume: () => call(env, "PATCH", `/api/v1/monitors/${id}`, { paused: false }),
    },
  ];
  for (const testCase of cases) {
    for (const makeWay of [ways]) {
      for (const name of ["timed pause and resume", "open-ended pause and resume", "pause-all and resume-all", "timed pause-all and resume-all", "PATCH paused true and false"]) {
        const id = `manual-${testCase.name}-${name.replace(/[^a-z]+/gi, "-")}`;
        await insertMonitor(adapter, { id, interval_seconds: 3600, grace_seconds: 0, push_token: `tok-${id}`.padEnd(12, "x"), ...WEBHOOK });
        const now = Date.now();
        await applyPush(adapter, id, { status: testCase.initial, at: now - 10 * MIN }, RUNNING);
        const created = await call(env, "POST", "/api/v1/maintenance-windows", {
          name: `Win ${id}`,
          monitor_ids: [id],
          mode: "once",
          starts_at: now - 5000,
          ends_at: now + HOUR,
        });
        assert.equal(created.status, 201, await created.clone().text());
        const windowId = ((await created.json()) as { id: string }).id;
        await applyPush(adapter, id, { status: testCase.next, at: now - 1000 }, RUNNING);
        const way = makeWay(id).find((entry) => entry.name === name);
        assert.ok(way);
        assert.equal((await way.pause()).status, 200);
        // The window ends while the manual pause is still in force; the
        // manual pause ends afterwards.
        const ended = await call(env, "POST", `/api/v1/maintenance-windows/${windowId}/end`);
        assert.equal(ended.status, 200, await ended.clone().text());
        assert.equal((await way.resume()).status, 200);
        const history = await getEvents(adapter, id);
        assert.deepEqual(
          history.map((event) => [event.from_state, event.to_state]),
          [
            [null, testCase.initial],
            [testCase.initial, testCase.next],
          ],
          `${testCase.name}, ${name}`,
        );
        const alerts = await getAlerts(adapter, id);
        if (testCase.next === "down") {
          assert.equal(alerts.filter((alert) => alert.to_state === "down").length, 1, `${testCase.name}, ${name}: one down alert`);
        } else {
          assert.equal(alerts.filter((alert) => alert.to_state === "down").length, 1, `${testCase.name}, ${name}: only the initial down alert`);
        }
      }
    }
  }
});

both("an ordinary manual pause and resume without a window records nothing", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "plain-pause", interval_seconds: 60, grace_seconds: 10, ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", at: H }, RUNNING);
  await setMonitorPaused(adapter, monitor.id, true, H + 20 * SEC, RUNNING);
  await setMonitorPaused(adapter, monitor.id, false, H + 40 * SEC, RUNNING);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(row.deadline_at, H + 110 * SEC);
  assert.equal((await getEvents(adapter, monitor.id)).length, 1);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
});

both("a sub-check failure in a window is logged with the sub-check's message", async (backend) => {
  const adapter = backend.adapter;
  const token = "token-subcheck-msg";
  await insertMonitor(adapter, { id: "subcheck-msg", interval_seconds: 3600, grace_seconds: 0, push_token: token });
  await addWindow(adapter, { name: "W", mode: "once", starts_at: H + 30 * SEC, ends_at: H + 120 * SEC });
  await drive(
    adapter,
    H,
    H + 130 * SEC,
    [
      { at: H, token },
      { at: H + 40 * SEC, token, query: "status=down&check=disk&msg=disk%20full" },
    ],
    [],
    10 * SEC,
  );
  const history = await getEvents(adapter, "subcheck-msg");
  assert.equal(history.at(-1)?.to_state, "down");
  assert.equal(history.at(-1)?.message, "disk full");
});

both("PATCH cannot push the number of windows that have not ended past 20", async (backend) => {
  const env = envFor(backend);
  const adapter = backend.adapter;
  const now = Date.now();
  const ended: string[] = [];
  for (let index = 0; index < 20; index += 1) {
    ended.push(
      await addWindow(adapter, { name: `Ended ${index}`, mode: "once", starts_at: now - 3 * HOUR, ends_at: now - 2 * HOUR }, now),
    );
  }
  for (let index = 0; index < 19; index += 1) {
    await addWindow(adapter, { name: `Later ${index}`, mode: "once", starts_at: now + HOUR, ends_at: now + 2 * HOUR }, now);
  }
  const first = await call(env, "PATCH", `/api/v1/maintenance-windows/${ended[0]}`, {
    starts_at: now + HOUR,
    ends_at: now + 2 * HOUR,
  });
  assert.equal(first.status, 200, await first.clone().text());
  const second = await call(env, "PATCH", `/api/v1/maintenance-windows/${ended[1]}`, {
    starts_at: now + HOUR,
    ends_at: now + 2 * HOUR,
  });
  assert.equal(second.status, 400);
});

both("an outage just before a window and returning inside it raises no false down", async (backend) => {
  const adapter = backend.adapter;
  const token = "token-short-outage";
  await insertMonitor(adapter, { id: "short-outage", interval_seconds: 60, grace_seconds: 0, push_token: token, ...WEBHOOK });
  await addWindow(adapter, { name: "W", mode: "once", starts_at: H + 120 * SEC, ends_at: H + 2400 * SEC });
  await drive(
    adapter,
    H,
    H + 3700 * SEC,
    [
      { at: H, token },
      { at: H + 1810 * SEC, token },
    ],
    [{ from: H + 50 * SEC, to: H + 1800 * SEC }],
    HOUR,
  );
  const history = await getEvents(adapter, "short-outage");
  assert.deepEqual(history.map((event) => [event.to_state, (event.created_at - H) / SEC]), [["up", 0]], "no false down");
  assert.equal((await getAlerts(adapter, "short-outage")).length, 0);
});
