import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { DbAdapter } from "../src/db/types.ts";
import {
  applyPush,
  dueResumeIds,
  evaluateMonitor,
  isEvaluationDue,
  nextEvaluationAt,
  resumeDueMonitors,
  setMonitorPaused,
  type EngineContext,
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
const H = 1_700_006_400_000;
const RUNNING: EngineContext = { lastRunAt: null };
const WEBHOOK = {
  notify_type: "webhook",
  notify_webhook_url: "https://hooks.example.invalid/hook",
} as const;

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
  await resetBackend(d1.adapter);
  await resetBackend(sqlite.adapter);
});

function both(name: string, fn: (adapter: DbAdapter) => Promise<void>): void {
  test(`${name} [d1]`, async () => {
    await fn(d1.adapter);
  });
  test(`${name} [sqlite]`, async () => {
    await fn(sqlite.adapter);
  });
}

function subchecks(row: MonitorRecord): SubCheck[] {
  return JSON.parse(row.subchecks) as SubCheck[];
}

both("pause keeps the open hour counters and raises no missed-push alert", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "pause-alert", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 10 * SEC }, RUNNING);
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 40 * SEC }, RUNNING);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.up_ms, 30 * SEC);
  const eventsBefore = (await getEvents(adapter, monitor.id)).length;
  assert.equal(eventsBefore, 1);

  const paused = await setMonitorPaused(adapter, monitor.id, true, H + 40 * SEC, RUNNING);
  assert.equal(paused.ok, true);
  assert.equal(paused.written, true);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.state, null, "a paused monitor shows no data");
  assert.equal(row.deadline_at, null);
  assert.equal(row.up_ms, 30 * SEC, "the open hour counters are kept");
  assert.equal(row.open_hour, H);
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  // Evaluations are skipped while paused, including well past the old deadline.
  assert.equal(nextEvaluationAt(row), null);
  assert.equal(isEvaluationDue(row, H + 500 * SEC, RUNNING), false);
  const skipped = await evaluateMonitor(adapter, monitor.id, H + 500 * SEC, RUNNING);
  assert.equal(skipped.written, false);
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  // Resuming starts a fresh deadline and restores the last state without an event.
  const resumed = await setMonitorPaused(adapter, monitor.id, false, H + 500 * SEC, RUNNING);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.written, true);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);
  assert.equal(row.state, "up");
  assert.equal(row.evaluated_at, H + 500 * SEC);
  assert.equal(row.deadline_at, H + 570 * SEC);
  assert.equal(row.up_ms, 30 * SEC, "time while paused is not credited");
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  // Time after resume is credited as usual and no missed-push alert appears.
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 530 * SEC }, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.up_ms, 60 * SEC);
  assert.equal(row.state, "up");
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
});

both("pausing after the deadline credits only up to the deadline and alerts nothing", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "pause-late", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 10 * SEC }, RUNNING);
  // Deadline is H + 80 s; pausing at H + 100 s must not record a missed push.
  const paused = await setMonitorPaused(adapter, monitor.id, true, H + 100 * SEC, RUNNING);
  assert.equal(paused.ok, true);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.state, null);
  assert.equal(row.up_ms, 70 * SEC, "only up to the deadline is credited");
  const events = await getEvents(adapter, monitor.id);
  assert.equal(events.length, 1);
  assert.ok(events.every((event) => event.message !== "missed push"));
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
});

both("resume renews sub-check TTLs that ran out while paused", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "pause-ttl", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 10 * SEC }, RUNNING);
  await applyPush(
    adapter,
    monitor.id,
    { status: "up", message: "sub ok", at: H + 10 * SEC, check: "API Health", ttlSeconds: 30 },
    RUNNING,
  );
  const eventsBefore = (await getEvents(adapter, monitor.id)).length;
  assert.equal(eventsBefore, 1);

  await setMonitorPaused(adapter, monitor.id, true, H + 20 * SEC, RUNNING);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, null);
  assert.equal(subchecks(row)[0].expires_at, H + 40 * SEC);
  assert.equal(row.up_ms, 10 * SEC);

  // The TTL runs out while paused: no evaluation, event or alert.
  await evaluateMonitor(adapter, monitor.id, H + 60 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(subchecks(row)[0].state, "up");
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  await setMonitorPaused(adapter, monitor.id, false, H + 100 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(subchecks(row)[0].expires_at, H + 130 * SEC);
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  // After the renewed TTL the expiry still happens as usual.
  await evaluateMonitor(adapter, monitor.id, H + 140 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(subchecks(row)[0].state, "degraded");
  assert.equal(subchecks(row)[0].message, "expired");
  assert.equal(row.state, "degraded");
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore + 1);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
});

both("pause and resume write one row and are idempotent", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "pause-writes" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 10 * SEC }, RUNNING);
  const recorder = recordingAdapter(adapter);

  const paused = await setMonitorPaused(recorder.adapter, monitor.id, true, H + 20 * SEC, RUNNING);
  assert.equal(paused.written, true);
  assert.equal(recorder.batchCount(), 1);
  assert.equal(recorder.rowsWritten(), 1);

  recorder.reset();
  const again = await setMonitorPaused(recorder.adapter, monitor.id, true, H + 30 * SEC, RUNNING);
  assert.equal(again.written, false);
  assert.equal(recorder.batchCount(), 0);
  assert.equal(recorder.rowsWritten(), 0);

  recorder.reset();
  const resumed = await setMonitorPaused(recorder.adapter, monitor.id, false, H + 40 * SEC, RUNNING);
  assert.equal(resumed.written, true);
  assert.equal(recorder.batchCount(), 1);
  assert.equal(recorder.rowsWritten(), 1);

  recorder.reset();
  const againResumed = await setMonitorPaused(recorder.adapter, monitor.id, false, H + 50 * SEC, RUNNING);
  assert.equal(againResumed.written, false);
  assert.equal(recorder.rowsWritten(), 0);
});

both("pause works before the first push and on an unknown monitor", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "pause-never-pushed" });
  const paused = await setMonitorPaused(adapter, monitor.id, true, H + 5 * SEC, RUNNING);
  assert.equal(paused.ok, true);
  assert.equal(paused.written, true);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.state, null);
  assert.equal(row.evaluated_at, H + 5 * SEC);
  assert.equal(row.deadline_at, null);

  await setMonitorPaused(adapter, monitor.id, false, H + 10 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);
  assert.equal(row.state, null);
  assert.equal(row.deadline_at, null);
  assert.equal((await getEvents(adapter, monitor.id)).length, 0);

  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 20 * SEC }, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");

  const missing = await setMonitorPaused(adapter, "no-such-monitor", true, H + 30 * SEC, RUNNING);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "not_found");
});

both("a timed pause resumes by itself without a missed-push alert", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "timed-pause", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 10 * SEC }, RUNNING);
  const eventsBefore = (await getEvents(adapter, monitor.id)).length;

  const paused = await setMonitorPaused(
    adapter,
    monitor.id,
    true,
    H + 20 * SEC,
    RUNNING,
    H + 100 * SEC,
  );
  assert.equal(paused.ok, true);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, H + 100 * SEC);
  assert.equal(row.state, null);
  assert.equal(row.up_ms, 10 * SEC);

  assert.deepEqual(await dueResumeIds(adapter, H + 99 * SEC), []);
  assert.deepEqual(await resumeDueMonitors(adapter, H + 99 * SEC, RUNNING), []);

  assert.deepEqual(await dueResumeIds(adapter, H + 100 * SEC), [monitor.id]);
  const outcomes = await resumeDueMonitors(adapter, H + 100 * SEC, RUNNING);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].ok, true);
  assert.equal(outcomes[0].written, true);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);
  assert.equal(row.paused_until, null);
  assert.equal(row.state, "up");
  assert.equal(row.evaluated_at, H + 100 * SEC);
  assert.equal(row.deadline_at, H + 170 * SEC, "resuming starts a fresh deadline");
  assert.equal(row.up_ms, 10 * SEC, "time while paused is not credited");
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  // A push after the automatic resume is accepted with no missed-push alert.
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 130 * SEC }, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.up_ms, 40 * SEC);
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
});

both("timed pauses validate their end time and can be extended", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "timed-validate" });
  const past = await setMonitorPaused(adapter, monitor.id, true, H + 20 * SEC, RUNNING, H + 20 * SEC);
  assert.equal(past.ok, false);
  assert.equal(past.reason, "invalid");
  const before = await setMonitorPaused(adapter, monitor.id, true, H + 20 * SEC, RUNNING, H + 10 * SEC);
  assert.equal(before.ok, false);
  assert.equal(before.reason, "invalid");

  const open = await setMonitorPaused(adapter, monitor.id, true, H + 20 * SEC, RUNNING);
  assert.equal(open.ok, true);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, null);

  const timed = await setMonitorPaused(adapter, monitor.id, true, H + 30 * SEC, RUNNING, H + 200 * SEC);
  assert.equal(timed.written, true);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused_until, H + 200 * SEC);

  const same = await setMonitorPaused(adapter, monitor.id, true, H + 40 * SEC, RUNNING, H + 200 * SEC);
  assert.equal(same.written, false);

  const openAgain = await setMonitorPaused(adapter, monitor.id, true, H + 50 * SEC, RUNNING);
  assert.equal(openAgain.written, true);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused_until, null);
});

both("scheduled resume writes one row per due monitor and skips open-ended pauses", async (adapter) => {
  const timed = await insertMonitor(adapter, { id: "due-timed" });
  const open = await insertMonitor(adapter, { id: "due-open" });
  const future = await insertMonitor(adapter, { id: "due-future" });
  await setMonitorPaused(adapter, timed.id, true, H + 10 * SEC, RUNNING, H + 100 * SEC);
  await setMonitorPaused(adapter, open.id, true, H + 10 * SEC, RUNNING);
  await setMonitorPaused(adapter, future.id, true, H + 10 * SEC, RUNNING, H + 500 * SEC);

  const recorder = recordingAdapter(adapter);
  const outcomes = await resumeDueMonitors(recorder.adapter, H + 120 * SEC, RUNNING);
  assert.equal(outcomes.length, 1);
  assert.equal(recorder.batchCount(), 1);
  assert.equal(recorder.rowsWritten(), 1);
  assert.equal((await getMonitor(adapter, timed.id)).paused, 0);
  assert.equal((await getMonitor(adapter, open.id)).paused, 1);
  assert.equal((await getMonitor(adapter, future.id)).paused, 1);
});
