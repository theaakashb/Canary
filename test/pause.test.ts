import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { DbAdapter } from "../src/db/types.ts";
import { limitsFor } from "../src/api/limits.ts";
import { parseUpdateBody, updateMonitorRow } from "../src/api/monitors.ts";
import {
  applyPush,
  commitOperations,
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
  getHourlyRollups,
  getMonitor,
  insertMonitor,
  racingAdapter,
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

// ------------------------------------------------- downtime before a pause

both("pausing a monitor already down after a missed push credits the downtime up to the pause", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "pause-down", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  // Interval 60 s, grace 10 s: the missed push is recorded at 70 s.
  await evaluateMonitor(adapter, monitor.id, H + 71 * SEC, RUNNING);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);

  await setMonitorPaused(adapter, monitor.id, true, H + 59 * 60 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.up_ms, 70 * SEC);
  assert.equal(row.down_ms, (59 * 60 - 70) * SEC, "down from the missed push until the pause");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1, "the pause raises no alert");
});

both("pausing after an outage leaves out the time Canary was not running", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "pause-down-outage" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  await evaluateMonitor(adapter, monitor.id, H + 71 * SEC, RUNNING);
  // The scheduler last ran at 30 min, so Canary was not running from then
  // until the pause at 59 min.
  await setMonitorPaused(adapter, monitor.id, true, H + 59 * 60 * SEC, { lastRunAt: H + 30 * 60 * SEC });
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.down_ms, (30 * 60 - 70) * SEC);
});

both("pausing with an already expired sub-check credits its degraded time up to the pause", async (adapter) => {
  // A long interval keeps the monitor's own deadline after the pause.
  const monitor = await insertMonitor(adapter, { id: "pause-expired", interval_seconds: 3600 });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  await applyPush(
    adapter,
    monitor.id,
    { status: "up", message: "ok", check: "disk", ttlSeconds: 60, at: H },
    RUNNING,
  );
  await evaluateMonitor(adapter, monitor.id, H + 61 * SEC, RUNNING);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "degraded");
  await setMonitorPaused(adapter, monitor.id, true, H + 50 * 60 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.up_ms, 60 * SEC);
  assert.equal(row.degraded_ms, (50 * 60 - 60) * SEC);
});

// ------------------------------------------------------- open-ended pauses

both("a timed pause-all operation leaves open-ended pauses open-ended", async (adapter) => {
  const open = await insertMonitor(adapter, { id: "keep-open" });
  const running = await insertMonitor(adapter, { id: "keep-running" });
  await setMonitorPaused(adapter, open.id, true, H + 10 * SEC, RUNNING);
  const until = H + 600 * SEC;
  const outcomes = await commitOperations(
    adapter,
    [open.id, running.id].map((monitorId) => ({
      monitorId,
      operation: { kind: "set_paused" as const, paused: true, until, at: H + 20 * SEC, keepOpenEnded: true },
    })),
    RUNNING,
  );
  assert.equal(outcomes[0].written, false);
  assert.equal((await getMonitor(adapter, open.id)).paused_until, null);
  assert.equal((await getMonitor(adapter, running.id)).paused_until, until);
  // Without keepOpenEnded (pausing one monitor) the end time is set.
  await setMonitorPaused(adapter, open.id, true, H + 30 * SEC, RUNNING, until);
  assert.equal((await getMonitor(adapter, open.id)).paused_until, until);
});

both("the automatic resume skips a pause extended after the due ids were read", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "resume-race" });
  await setMonitorPaused(adapter, monitor.id, true, H + 10 * SEC, RUNNING, H + 100 * SEC);
  for (const until of [H + 1000 * SEC, null]) {
    await setMonitorPaused(adapter, monitor.id, true, H + 20 * SEC, RUNNING, H + 100 * SEC);
    // Another request extends the pause (or makes it open-ended) between the
    // resume's read and its write.
    const racing = racingAdapter(adapter, async () => {
      await setMonitorPaused(adapter, monitor.id, true, H + 110 * SEC, RUNNING, until);
    });
    const outcomes = await resumeDueMonitors(racing.adapter, H + 120 * SEC, RUNNING);
    assert.equal(racing.triggered(), true);
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].written, false);
    const row = await getMonitor(adapter, monitor.id);
    assert.equal(row.paused, 1, `still paused (until ${String(until)})`);
    assert.equal(row.paused_until, until);
  }
});

// ------------------------------------------------- interval and grace edits

async function reschedule(
  adapter: DbAdapter,
  id: string,
  body: Record<string, unknown>,
  at: number,
): Promise<boolean> {
  const row = await getMonitor(adapter, id);
  const parsed = parseUpdateBody(body, row, limitsFor("node"));
  assert.ok(parsed.ok);
  return updateMonitorRow(adapter, row, parsed.value.config, at, RUNNING);
}

both("a longer interval moves the pending deadline to one new period from the change", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "longer", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  assert.equal(await reschedule(adapter, monitor.id, { interval_seconds: 3600 }, H + 30 * SEC), true);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.interval_seconds, 3600);
  assert.equal(row.deadline_at, H + (30 + 3610) * SEC);
  assert.equal(row.up_ms, 30 * SEC, "time under the old deadline is credited first");
  assert.equal(row.evaluated_at, H + 30 * SEC);

  // 75 s after the push, past the old deadline: still up, nothing alerted.
  await evaluateMonitor(adapter, monitor.id, H + 75 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
});

both("a shorter interval takes effect from the change, not the old deadline", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "shorter", interval_seconds: 86_400, ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  assert.equal(await reschedule(adapter, monitor.id, { interval_seconds: 60 }, H + 7000 * SEC), true);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.deadline_at, H + 7070 * SEC, "at least one new period from the change");
  assert.equal(row.state, "up");

  await evaluateMonitor(adapter, monitor.id, H + 7071 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
  const hourly = await getHourlyRollups(adapter, monitor.id);
  const up = hourly.reduce((sum, entry) => sum + entry.up_ms, 0) + row.up_ms;
  assert.equal(up, 7070 * SEC, "up until the new deadline, across the hour end");
});

both("a deadline that already passed under the old interval is applied before the change", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "passed", grace_seconds: 10, ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  assert.equal(await reschedule(adapter, monitor.id, { grace_seconds: 600 }, H + 100 * SEC), true);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.grace_seconds, 600);
  assert.equal(row.state, "down", "the push was missed at 70 s under the old grace");
  assert.equal(row.up_ms, 70 * SEC);
  assert.equal(row.down_ms, 30 * SEC);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
});

both("an interval change loses its race as a whole", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "resched-race" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  const row = await getMonitor(adapter, monitor.id);
  const parsed = parseUpdateBody({ interval_seconds: 600, name: "Renamed - Example" }, row, limitsFor("node"));
  assert.ok(parsed.ok);
  const racing = racingAdapter(adapter, async () => {
    await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 20 * SEC }, RUNNING);
  });
  assert.equal(await updateMonitorRow(racing.adapter, row, parsed.value.config, H + 30 * SEC, RUNNING), false);
  const after = await getMonitor(adapter, monitor.id);
  assert.equal(after.interval_seconds, 60);
  assert.equal(after.name, row.name);
  assert.equal(after.deadline_at, H + 90 * SEC, "only the racing push was written");
});

both("pausing uses a gap the scheduler has not closed yet, after its last run moved on", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "pause-pending-gap" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  await evaluateMonitor(adapter, monitor.id, H + 71 * SEC, RUNNING);
  // The scheduler ran a minute ago, but Canary was not running from 30 to
  // 58 min and this monitor was not evaluated through that gap.
  await setMonitorPaused(adapter, monitor.id, true, H + 59 * 60 * SEC, {
    lastRunAt: H + 58 * 60 * SEC,
    pendingOutage: { from: H + 30 * 60 * SEC, to: H + 58 * 60 * SEC },
  });
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.down_ms, (30 * 60 - 70 + 60) * SEC);
});

both("a manual pause after an outage keeps the pending deadline, so a dead sender is still reported", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "pause-after-gap", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  // Canary was off from 30 s to 10 min, over the deadline at 70 s: no data,
  // and a fresh deadline from 10 min.
  await evaluateMonitor(adapter, monitor.id, H + 600 * SEC, { lastRunAt: H + 30 * SEC });
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.own_state, null);
  assert.equal(row.deadline_at, H + 670 * SEC);
  await setMonitorPaused(adapter, monitor.id, true, H + 610 * SEC, RUNNING);
  await setMonitorPaused(adapter, monitor.id, false, H + 620 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.deadline_at, H + 690 * SEC, "a pushed monitor resumes with a deadline");
  await evaluateMonitor(adapter, monitor.id, H + 700 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1, "up to down");
});
