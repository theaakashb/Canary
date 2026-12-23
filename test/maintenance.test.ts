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
import { createPushRoutes } from "../src/push/routes.ts";
import { NODE_LIMITS } from "../src/scheduler/limits.ts";
import { runTick } from "../src/scheduler/tick.ts";
import {
  applyPush,
  evaluateMonitor,
  setMonitorPaused,
  type EngineContext,
} from "../src/state/engine.ts";
import {
  activeMaintenanceFor,
  activeOccurrence,
  getMaintenanceWindow,
  readMaintenanceWindows,
  resolveLocalTime,
} from "../src/state/maintenance.ts";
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
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** 2023-11-15T00:00:00Z, a Wednesday. */
const H = 1_700_006_400_000;
const RUNNING: EngineContext = { lastRunAt: null };
const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const ORIGIN = "https://canary.example";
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
  test(`${name} [d1]`, async () => {
    await fn(d1);
  });
  test(`${name} [sqlite]`, async () => {
    await fn(sqlite);
  });
}

function envFor(backend: TestBackend): ApiBindings {
  return {
    DB: backend.adapter,
    ADMIN_TOKEN,
    TARGET: backend.name === "d1" ? "cloudflare" : "node",
  };
}

async function call(
  env: ApiBindings,
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  return app.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body }), env);
}

async function addWindow(
  adapter: TestBackend["adapter"],
  body: Record<string, unknown>,
  now: number,
): Promise<string> {
  const parsed = parseCreateWindowBody(body);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
  const inserted = await insertMaintenanceWindow(adapter, parsed.value, now);
  assert.ok(inserted.ok);
  return inserted.window.id;
}

async function tick(adapter: TestBackend["adapter"], now: number) {
  return runTick(adapter, { limits: NODE_LIMITS, now });
}

async function setLastRun(adapter: TestBackend["adapter"], at: number): Promise<void> {
  await adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(at).run();
}

// ------------------------------------------------------------ once windows

both("a once window pauses through the timed pause and resumes with a fresh deadline", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "once-monitor", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  const eventsBefore = (await getEvents(adapter, monitor.id)).length;
  await addWindow(
    adapter,
    { name: "Planned work", mode: "once", starts_at: H + 30 * SEC, ends_at: H + 120 * SEC },
    H,
  );

  // Before the window: nothing changes.
  let report = await tick(adapter, H + 10 * SEC);
  assert.equal(report.maintenanceStarted, 0);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);

  // Inside the window: paused for maintenance, state null, no check, no alert.
  report = await tick(adapter, H + 35 * SEC);
  assert.equal(report.maintenanceStarted, 1);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, H + 120 * SEC);
  assert.equal(row.pause_reason, "maintenance");
  assert.equal(row.state, null);
  assert.equal(row.deadline_at, H + 70 * SEC, "the deadline is kept: the window stops the clock");
  assert.equal(row.evaluated_at, H + 30 * SEC, "the clock stops at the window's start");
  assert.equal(row.up_ms, 30 * SEC);
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  // A push in the window is remembered for its end: no state, no alert yet.
  const push = await applyPush(adapter, monitor.id, { status: "down", message: "boom", at: H + 40 * SEC }, RUNNING);
  assert.equal(push.written, true);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, null);
  assert.equal(row.own_state, "down");
  assert.equal(row.own_at, H + 40 * SEC);
  const again = await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 45 * SEC }, RUNNING);
  assert.equal(again.written, true, "a changed status is written");
  const same = await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 50 * SEC }, RUNNING);
  assert.equal(same.written, false, "the same status again is not");
  assert.equal((await getMonitor(adapter, monitor.id)).own_state, "up");

  // Evaluations do nothing while paused, even past the old deadline.
  await evaluateMonitor(adapter, monitor.id, H + 80 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.up_ms, 30 * SEC);
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);

  // Still paused in a later tick inside the window: no monitor write.
  const recorder = recordingAdapter(adapter);
  report = await tick(recorder.adapter, H + 60 * SEC);
  assert.equal(report.maintenanceStarted, 0);
  assert.equal(report.maintenanceEnded, 0);
  assert.equal(report.written, 0);
  assert.equal(recorder.rowsWritten(), 2, "only the scheduler lease and last-run rows");

  // After the window: resumes with a fresh deadline and no missed-push alert.
  report = await tick(adapter, H + 125 * SEC);
  assert.equal(report.maintenanceEnded, 1);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);
  assert.equal(row.paused_until, null);
  assert.equal(row.pause_reason, null);
  assert.equal(row.state, "up");
  assert.equal(row.evaluated_at, H + 125 * SEC);
  assert.equal(row.deadline_at, H + 195 * SEC, "a full period from the end, after the sign of life");
  assert.equal(row.up_ms, 30 * SEC, "time in the window is not credited");
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  // Time after the resume is credited as usual.
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 130 * SEC }, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.up_ms, 35 * SEC);
});

both("a once window can cover only chosen monitors", async (backend) => {
  const adapter = backend.adapter;
  const covered = await insertMonitor(adapter, { id: "covered" });
  const other = await insertMonitor(adapter, { id: "other" });
  await applyPush(adapter, covered.id, { status: "up", message: "ok", at: H }, RUNNING);
  await applyPush(adapter, other.id, { status: "up", message: "ok", at: H }, RUNNING);
  await addWindow(
    adapter,
    {
      name: "One monitor",
      monitor_ids: [covered.id],
      mode: "once",
      starts_at: H,
      ends_at: H + 100 * SEC,
    },
    H,
  );
  await tick(adapter, H + 10 * SEC);
  assert.equal((await getMonitor(adapter, covered.id)).paused, 1);
  assert.equal((await getMonitor(adapter, other.id)).paused, 0);
});

// -------------------------------------------------------- overlapping windows

both("overlapping windows count as one until the last one ends", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "overlap" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  await addWindow(adapter, { name: "First", mode: "once", starts_at: H, ends_at: H + 100 * SEC }, H);
  await addWindow(adapter, { name: "Second", mode: "once", starts_at: H + 50 * SEC, ends_at: H + 200 * SEC }, H);

  await tick(adapter, H + 10 * SEC);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, H + 100 * SEC, "paused until the first window ends");

  // When the second window starts, the pause extends to its end.
  await tick(adapter, H + 60 * SEC);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, H + 200 * SEC, "paused until the last window ends");

  // The window that controls the end time is the one reported as active.
  const active = activeMaintenanceFor(await readMaintenanceWindows(adapter), monitor.id, H + 60 * SEC);
  assert.equal(active?.name, "Second");
  assert.equal(active?.endsAt, H + 200 * SEC);

  // The end of the first window does not resume the monitor.
  const report = await tick(adapter, H + 150 * SEC);
  assert.equal(report.maintenanceEnded, 0);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, H + 200 * SEC);

  const ended = await tick(adapter, H + 201 * SEC);
  assert.equal(ended.maintenanceEnded, 1);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);
});

// --------------------------------------------------------- repeating windows

both("a repeating window across midnight is active on both local days", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "midnight" });
  // Wednesday 23:00 UTC for 2 hours: 23:00 to 01:00 the next day.
  await addWindow(
    adapter,
    {
      name: "Nightly",
      mode: "repeating",
      weekdays: [3],
      local_start: "23:00",
      duration_seconds: 7200,
      timezone: "UTC",
    },
    H,
  );
  const start = H + 23 * HOUR;
  const end = start + 2 * HOUR;
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: start - 30 * SEC }, RUNNING);
  let report = await tick(adapter, start - 10 * SEC);
  assert.equal(report.maintenanceStarted, 0);
  assert.equal((await getMonitor(adapter, monitor.id)).paused, 0);

  report = await tick(adapter, start + MIN);
  assert.equal(report.maintenanceStarted, 1);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, end);

  // After local midnight, still the same occurrence.
  const windows = await readMaintenanceWindows(adapter);
  const occurrence = activeOccurrence(windows[0], start + HOUR + 30 * MIN);
  assert.deepEqual(occurrence, { start, end });
  report = await tick(adapter, start + HOUR + 30 * MIN);
  assert.equal(report.maintenanceEnded, 0);
  assert.equal((await getMonitor(adapter, monitor.id)).paused, 1);

  report = await tick(adapter, end + MIN);
  assert.equal(report.maintenanceEnded, 1);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);
});

both("daylight-saving changes: skipped and repeated local start times", async (backend) => {
  // 2026-03-08 is a Sunday: America/New_York springs forward 02:00 -> 03:00.
  const skipped = resolveLocalTime("America/New_York", 2026, 3, 8, 2, 30);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.ambiguous, false);
  assert.equal(skipped.instant, Date.UTC(2026, 2, 8, 7, 30), "02:30 becomes 03:30 EDT");
  // 2026-11-01 is a Sunday: 01:30 occurs twice; the first (EDT) is chosen.
  const ambiguous = resolveLocalTime("America/New_York", 2026, 11, 1, 1, 30);
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.skipped, false);
  assert.equal(ambiguous.instant, Date.UTC(2026, 10, 1, 5, 30), "first 01:30 EDT");

  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "dst" });

  // Spring forward: a 01:30 window lasting 2 h starts 06:30Z and ends 08:30Z,
  // two real hours across the gap.
  const springStart = Date.UTC(2026, 2, 8, 6, 30);
  const springEnd = Date.UTC(2026, 2, 8, 8, 30);
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: springStart - 30 * SEC }, RUNNING);
  await addWindow(
    adapter,
    {
      name: "Spring",
      mode: "repeating",
      weekdays: [0],
      local_start: "01:30",
      duration_seconds: 7200,
      timezone: "America/New_York",
    },
    Date.UTC(2026, 2, 1),
  );
  let report = await tick(adapter, springStart - 10 * SEC);
  assert.equal(report.maintenanceStarted, 0);
  report = await tick(adapter, springStart + MIN);
  assert.equal(report.maintenanceStarted, 1);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused_until, springEnd);
  report = await tick(adapter, springEnd + MIN);
  assert.equal(report.maintenanceEnded, 1);

  // Fall back: a 00:30 window lasting 3 h is 3 real hours (04:30Z to 07:30Z)
  // and the 01:30 ambiguous start begins at 05:30Z.
  await addWindow(
    adapter,
    {
      name: "Fall",
      mode: "repeating",
      weekdays: [0],
      local_start: "00:30",
      duration_seconds: 3 * 3600,
      timezone: "America/New_York",
    },
    Date.UTC(2026, 10, 1),
  );
  await addWindow(
    adapter,
    {
      name: "Fall ambiguous",
      mode: "repeating",
      weekdays: [0],
      local_start: "01:30",
      duration_seconds: 1800,
      timezone: "America/New_York",
    },
    Date.UTC(2026, 10, 1),
  );
  const fallStart = Date.UTC(2026, 10, 1, 4, 30);
  const fallEnd = Date.UTC(2026, 10, 1, 7, 30);
  report = await tick(adapter, fallStart + MIN);
  assert.equal(report.maintenanceStarted, 1);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused_until, fallEnd);
  // At 06:15Z (01:15 EST, after the first 01:30 window ended at 06:00Z) only
  // the longer window keeps it paused.
  report = await tick(adapter, Date.UTC(2026, 10, 1, 6, 15));
  assert.equal(report.maintenanceEnded, 0);
  assert.equal((await getMonitor(adapter, monitor.id)).paused_until, fallEnd);
  report = await tick(adapter, fallEnd + MIN);
  assert.equal(report.maintenanceEnded, 1);
});

// ------------------------------------------------------------ Canary was off

both("a window that began while Canary was off pauses at the next tick", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "off-begin", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  const eventsBefore = (await getEvents(adapter, monitor.id)).length;
  await setLastRun(adapter, H);
  await addWindow(adapter, { name: "Off", mode: "once", starts_at: H + 10 * SEC, ends_at: H + 400 * SEC }, H);

  // Canary was off from H to H+300 s; the window began at H+10 s.
  const report = await tick(adapter, H + 300 * SEC);
  assert.equal(report.maintenanceStarted, 1);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, H + 400 * SEC);
  assert.equal(row.pause_reason, "maintenance");
  assert.equal(row.state, null);
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore, "no missed-push event");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0, "no missed-push alert");
});

both("a window that ended while Canary was off resumes at the next tick", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "off-end", ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  const eventsBefore = (await getEvents(adapter, monitor.id)).length;
  await addWindow(adapter, { name: "Off", mode: "once", starts_at: H, ends_at: H + 100 * SEC }, H);
  await tick(adapter, H + 10 * SEC);
  assert.equal((await getMonitor(adapter, monitor.id)).paused, 1);

  // Canary was off from H+10 s until H+500 s; the window ended at H+100 s.
  await setLastRun(adapter, H + 10 * SEC);
  const report = await tick(adapter, H + 500 * SEC);
  assert.equal(report.maintenanceEnded, 1);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);
  assert.equal(row.pause_reason, null);
  assert.equal(row.state, "up");
  assert.equal(row.deadline_at, H + 570 * SEC, "a fresh deadline from the resume");
  assert.equal((await getEvents(adapter, monitor.id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
});

// -------------------------------------------------------------- manual pause

both("a manual pause before or during a window is never undone when the window ends", async (backend) => {
  const adapter = backend.adapter;
  // Open-ended manual pause before the window.
  const open = await insertMonitor(adapter, { id: "manual-open" });
  await setMonitorPaused(adapter, open.id, true, H + 10 * SEC, RUNNING);
  await addWindow(adapter, { name: "Window", mode: "once", starts_at: H + 20 * SEC, ends_at: H + 100 * SEC }, H);
  await tick(adapter, H + 30 * SEC);
  let row = await getMonitor(adapter, open.id);
  assert.equal(row.paused, 1);
  assert.equal(row.pause_reason, "manual");
  assert.equal(row.paused_until, null);
  await tick(adapter, H + 110 * SEC);
  row = await getMonitor(adapter, open.id);
  assert.equal(row.paused, 1, "still paused after the window");
  assert.equal(row.pause_reason, "manual");
  assert.equal(row.paused_until, null);

  // Timed manual pause before the window, ending after it.
  const timed = await insertMonitor(adapter, { id: "manual-timed" });
  await setMonitorPaused(adapter, timed.id, true, H + 10 * SEC, RUNNING, H + 200 * SEC);
  await tick(adapter, H + 30 * SEC);
  await tick(adapter, H + 110 * SEC);
  row = await getMonitor(adapter, timed.id);
  assert.equal(row.paused, 1);
  assert.equal(row.pause_reason, "manual");
  assert.equal(row.paused_until, H + 200 * SEC);
  await tick(adapter, H + 201 * SEC);
  row = await getMonitor(adapter, timed.id);
  assert.equal(row.paused, 0, "resumes at its own end time");
  assert.equal(row.pause_reason, null);
});

both("a manual pause during a window wins over the window ending", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "manual-during" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  await addWindow(adapter, { name: "Window", mode: "once", starts_at: H, ends_at: H + 100 * SEC }, H);
  await tick(adapter, H + 10 * SEC);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.pause_reason, "maintenance");

  // Manual pause during the window: open-ended.
  await setMonitorPaused(adapter, monitor.id, true, H + 20 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.pause_reason, "manual");
  assert.equal(row.paused_until, null);
  await tick(adapter, H + 110 * SEC);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.pause_reason, "manual");

  // A timed manual pause ending inside a window becomes a maintenance pause
  // and resumes when the window ends.
  const other = await insertMonitor(adapter, { id: "manual-short" });
  await addWindow(adapter, { name: "Window 2", mode: "once", starts_at: H, ends_at: H + 300 * SEC }, H);
  await tick(adapter, H + 20 * SEC);
  await setMonitorPaused(adapter, other.id, true, H + 30 * SEC, RUNNING, H + 50 * SEC);
  row = await getMonitor(adapter, other.id);
  assert.equal(row.pause_reason, "manual");
  await tick(adapter, H + 60 * SEC);
  row = await getMonitor(adapter, other.id);
  assert.equal(row.paused, 1);
  assert.equal(row.pause_reason, "maintenance");
  assert.equal(row.paused_until, H + 300 * SEC);
  await tick(adapter, H + 301 * SEC);
  row = await getMonitor(adapter, other.id);
  assert.equal(row.paused, 0);
});

// --------------------------------------------------- edit, delete, end early

both("editing a window during its occurrence extends, shortens or clears the pause", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "edit-window" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  const id = await addWindow(
    adapter,
    { name: "Window", mode: "once", starts_at: H, ends_at: H + 200 * SEC },
    H,
  );
  await tick(adapter, H + 10 * SEC);
  assert.equal((await getMonitor(adapter, monitor.id)).paused_until, H + 200 * SEC);

  // Extend the window.
  const existing = await getMaintenanceWindow(adapter, id);
  assert.ok(existing);
  const extended = parseUpdateWindowBody(existing, { ends_at: H + 300 * SEC });
  assert.ok(extended.ok);
  const updated = await updateMaintenanceWindow(adapter, id, extended.value, H + 20 * SEC);
  assert.ok(updated.ok);
  await reconcileMaintenance(adapter, H + 20 * SEC, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).paused_until, H + 300 * SEC);

  // Shorten it.
  const shortened = parseUpdateWindowBody(updated.window, { ends_at: H + 100 * SEC });
  assert.ok(shortened.ok);
  await updateMaintenanceWindow(adapter, id, shortened.value, H + 30 * SEC);
  await reconcileMaintenance(adapter, H + 30 * SEC, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).paused_until, H + 100 * SEC);

  // Move the end before now: resumes at once.
  const over = parseUpdateWindowBody((await getMaintenanceWindow(adapter, id))!, { ends_at: H + 40 * SEC });
  assert.ok(over.ok);
  await updateMaintenanceWindow(adapter, id, over.value, H + 50 * SEC);
  await reconcileMaintenance(adapter, H + 50 * SEC, RUNNING);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);
  assert.equal(row.pause_reason, null);
});

both("deleting a window during its occurrence resumes its monitors", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "delete-window" });
  const manual = await insertMonitor(adapter, { id: "delete-manual" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  await setMonitorPaused(adapter, manual.id, true, H + 5 * SEC, RUNNING);
  const id = await addWindow(
    adapter,
    { name: "Window", mode: "once", starts_at: H, ends_at: H + 200 * SEC },
    H,
  );
  await reconcileMaintenance(adapter, H + 10 * SEC, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).paused, 1);
  assert.equal((await getMonitor(adapter, manual.id)).pause_reason, "manual");

  const env = envFor(backend);
  const deleted = await call(env, "DELETE", `/api/v1/maintenance-windows/${id}`, { token: ADMIN_TOKEN });
  assert.equal(deleted.status, 204);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);
  assert.equal(row.pause_reason, null);
  row = await getMonitor(adapter, manual.id);
  assert.equal(row.paused, 1, "the manual pause is untouched");
  assert.equal(row.pause_reason, "manual");
});

both("ending the current occurrence early keeps future occurrences", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "end-early" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  // Every day at 23:00 UTC for 2 hours.
  const id = await addWindow(
    adapter,
    {
      name: "Nightly",
      mode: "repeating",
      weekdays: [0, 1, 2, 3, 4, 5, 6],
      local_start: "23:00",
      duration_seconds: 7200,
      timezone: "UTC",
    },
    H,
  );
  const firstStart = H + 23 * HOUR;
  await reconcileMaintenance(adapter, firstStart + 30 * MIN, RUNNING);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.paused_until, firstStart + 2 * HOUR);

  const ended = await endMaintenanceWindowEarly(adapter, id, firstStart + 30 * MIN);
  assert.ok(ended.ok);
  await reconcileMaintenance(adapter, firstStart + 30 * MIN, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 0);

  const window = await getMaintenanceWindow(adapter, id);
  assert.ok(window);
  assert.equal(activeOccurrence(window, firstStart + 31 * MIN), null);
  // The next day's occurrence is still active at 23:30.
  const next = activeOccurrence(window, firstStart + DAY + 30 * MIN);
  assert.ok(next);
  assert.equal(next.end, firstStart + DAY + 2 * HOUR);

  // Ending when nothing is active is refused.
  const inactive = await endMaintenanceWindowEarly(adapter, id, firstStart + 5 * HOUR);
  assert.equal(inactive.ok, false);
  if (!inactive.ok) assert.equal(inactive.reason, "not_active");

  // A once window's ends_at moves to now.
  const onceId = await addWindow(
    adapter,
    { name: "Once", mode: "once", starts_at: H, ends_at: H + 500 * SEC },
    H,
  );
  const onceEnded = await endMaintenanceWindowEarly(adapter, onceId, H + 100 * SEC);
  assert.ok(onceEnded.ok);
  if (onceEnded.ok) assert.equal(onceEnded.window.endsAt, H + 100 * SEC);
});

// -------------------------------------------------------------- push route

both("a push during a window before the next tick is accepted as paused", async (backend) => {
  const adapter = backend.adapter;
  const token = "maintenance-push-token-0001";
  const monitor = await insertMonitor(adapter, {
    id: "push-window",
    type: "push",
    push_token: token,
  });
  await addWindow(adapter, { name: "Window", mode: "once", starts_at: H, ends_at: H + 200 * SEC }, H);

  const at = H + 10 * SEC;
  const pushApp = new Hono();
  pushApp.route("/api/push", createPushRoutes({ now: () => at }));
  const response = await pushApp.fetch(
    new Request(`${ORIGIN}/api/push/${token}?status=up&msg=hello`),
    { DB: adapter, TARGET: "node" },
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.written, true, "the first push ever is remembered for the window's end");
  assert.equal(body.state, null);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.paused, 1);
  assert.equal(row.pause_reason, "maintenance");
  assert.equal(row.own_state, "up");
  assert.equal(row.own_at, at);

  // Outside the window the same push is accepted normally.
  const later = H + 300 * SEC;
  const laterApp = new Hono();
  laterApp.route("/api/push", createPushRoutes({ now: () => later }));
  const accepted = await laterApp.fetch(
    new Request(`${ORIGIN}/api/push/${token}?status=up&msg=hello`),
    { DB: adapter, TARGET: "node" },
  );
  assert.equal(accepted.status, 200);
  assert.equal(((await accepted.json()) as Record<string, unknown>).written, true);
});

// ------------------------------------------------------------------ API

both("the API creates, lists, changes, ends and deletes windows", async (backend) => {
  const env = envFor(backend);
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "api-monitor", name: "Watchdog - API" });
  const now = Date.now();
  const startsAt = now - 1000;
  const endsAt = now + HOUR;

  const created = await call(env, "POST", "/api/v1/maintenance-windows", {
    token: ADMIN_TOKEN,
    body: {
      name: "Release - Example",
      monitor_ids: [monitor.id],
      mode: "once",
      starts_at: startsAt,
      ends_at: endsAt,
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const window = (await created.json()) as Record<string, unknown>;
  assert.equal(window.name, "Release - Example");
  assert.deepEqual(window.monitor_ids, [monitor.id]);
  assert.deepEqual(window.current, { starts_at: startsAt, ends_at: endsAt });
  assert.equal(typeof window.id, "string");

  const listed = (await (await call(env, "GET", "/api/v1/maintenance-windows", { token: ADMIN_TOKEN })).json()) as {
    windows: unknown[];
  };
  assert.equal(listed.windows.length, 1);

  // The monitor was paused at once, and the admin answer names the window.
  const monitorBody = (await (
    await call(env, "GET", `/api/v1/monitors/${monitor.id}`, { token: ADMIN_TOKEN })
  ).json()) as {
    paused: boolean;
    paused_until: number | null;
    pause_reason: string | null;
    maintenance: { id: string; name: string; ends_at: number } | null;
  };
  assert.equal(monitorBody.paused, true);
  assert.equal(monitorBody.paused_until, endsAt);
  assert.equal(monitorBody.pause_reason, "maintenance");
  assert.deepEqual(monitorBody.maintenance, { id: window.id, name: "Release - Example", ends_at: endsAt });

  // Public status shows the end time at both levels, never the window name.
  for (const visibility of ["status", "details"]) {
    const patched = await call(env, "PATCH", "/api/v1/settings", {
      token: ADMIN_TOKEN,
      body: { visibility },
    });
    assert.equal(patched.status, 200);
    const status = await call(env, "GET", "/api/status");
    assert.equal(status.status, 200);
    const text = await status.clone().text();
    const body = JSON.parse(text) as { monitors: { maintenance: unknown; state: unknown }[] };
    assert.equal(body.monitors[0].state, null);
    assert.deepEqual(body.monitors[0].maintenance, { ends_at: endsAt });
    assert.ok(!text.includes("Release - Example"), "the window name is never public");
  }

  // A manual resume during the window keeps it paused for maintenance.
  const resumed = await call(env, "POST", `/api/v1/monitors/${monitor.id}/resume`, { token: ADMIN_TOKEN });
  assert.equal(resumed.status, 200);
  const afterResume = (await resumed.json()) as { paused: boolean; pause_reason: string | null };
  assert.equal(afterResume.paused, true);
  assert.equal(afterResume.pause_reason, "maintenance");

  // A manual pause during the window wins over the window ending.
  const paused = await call(env, "POST", `/api/v1/monitors/${monitor.id}/pause`, { token: ADMIN_TOKEN });
  assert.equal(paused.status, 200);
  const afterPause = (await paused.json()) as { paused: boolean; pause_reason: string | null; paused_until: number | null };
  assert.equal(afterPause.paused, true);
  assert.equal(afterPause.pause_reason, "manual");
  assert.equal(afterPause.paused_until, null);

  // End the window early: the manually paused monitor stays paused.
  const ended = await call(env, "POST", `/api/v1/maintenance-windows/${window.id as string}/end`, {
    token: ADMIN_TOKEN,
  });
  assert.equal(ended.status, 200);
  const endedBody = (await ended.json()) as { current: unknown };
  assert.equal(endedBody.current, null);
  const stillPaused = (await (
    await call(env, "GET", `/api/v1/monitors/${monitor.id}`, { token: ADMIN_TOKEN })
  ).json()) as { paused: boolean; pause_reason: string | null; maintenance: unknown };
  assert.equal(stillPaused.paused, true);
  assert.equal(stillPaused.pause_reason, "manual");
  assert.equal(stillPaused.maintenance, null);

  const endedAgain = await call(env, "POST", `/api/v1/maintenance-windows/${window.id as string}/end`, {
    token: ADMIN_TOKEN,
  });
  assert.equal(endedAgain.status, 409);
  assert.equal(((await endedAgain.json()) as { error: string }).error, "not_active");

  // PATCH changes it; DELETE removes it.
  const patched = await call(env, "PATCH", `/api/v1/maintenance-windows/${window.id as string}`, {
    token: ADMIN_TOKEN,
    body: { name: "Release - Renamed" },
  });
  assert.equal(patched.status, 200);
  assert.equal(((await patched.json()) as { name: string }).name, "Release - Renamed");
  const deleted = await call(env, "DELETE", `/api/v1/maintenance-windows/${window.id as string}`, {
    token: ADMIN_TOKEN,
  });
  assert.equal(deleted.status, 204);
  assert.equal(
    (await call(env, "GET", `/api/v1/maintenance-windows/${window.id as string}`, { token: ADMIN_TOKEN })).status,
    404,
  );
});

both("window validation refuses bad fields and unknown monitors", async (backend) => {
  const env = envFor(backend);
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "validation-monitor" });
  const now = Date.now();
  const bad: Record<string, unknown>[] = [
    { mode: "once", starts_at: now, ends_at: now + 1000 },
    { name: "x", mode: "hourly" },
    { name: "x", mode: "once", starts_at: now, ends_at: now },
    { name: "x", mode: "once", starts_at: now, ends_at: now + 1000, weekdays: [1] },
    { name: "x", mode: "once", starts_at: now, ends_at: now + 1000, monitor_ids: [] },
    { name: "x", mode: "once", starts_at: now, ends_at: now + 1000, monitor_ids: ["missing"] },
    {
      name: "x",
      mode: "repeating",
      weekdays: [],
      local_start: "02:00",
      duration_seconds: 3600,
      timezone: "UTC",
    },
    {
      name: "x",
      mode: "repeating",
      weekdays: [7],
      local_start: "02:00",
      duration_seconds: 3600,
      timezone: "UTC",
    },
    {
      name: "x",
      mode: "repeating",
      weekdays: [1],
      local_start: "25:00",
      duration_seconds: 3600,
      timezone: "UTC",
    },
    {
      name: "x",
      mode: "repeating",
      weekdays: [1],
      local_start: "02:00",
      duration_seconds: 30,
      timezone: "UTC",
    },
    {
      name: "x",
      mode: "repeating",
      weekdays: [1],
      local_start: "02:00",
      duration_seconds: 3600,
      timezone: "Mars/Base",
    },
    {
      name: "x",
      mode: "repeating",
      weekdays: [1],
      local_start: "02:00",
      duration_seconds: 3600,
      timezone: "+05:00",
    },
    {
      name: "x",
      mode: "repeating",
      weekdays: [1],
      local_start: "02:00",
      duration_seconds: 3600,
      timezone: "UTC",
      starts_at: now,
    },
    { name: "x", mode: "once", starts_at: now, ends_at: now + 1000, extra: true },
  ];
  for (const body of bad) {
    const response = await call(env, "POST", "/api/v1/maintenance-windows", { token: ADMIN_TOKEN, body });
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  const good = await call(env, "POST", "/api/v1/maintenance-windows", {
    token: ADMIN_TOKEN,
    body: { name: "Good", monitor_ids: [monitor.id], mode: "once", starts_at: now, ends_at: now + 1000 },
  });
  assert.equal(good.status, 201);
  // Changing mode needs the new mode's fields.
  const id = ((await good.json()) as { id: string }).id;
  const modeOnly = await call(env, "PATCH", `/api/v1/maintenance-windows/${id}`, {
    token: ADMIN_TOKEN,
    body: { mode: "repeating" },
  });
  assert.equal(modeOnly.status, 400);
  const changedMode = await call(env, "PATCH", `/api/v1/maintenance-windows/${id}`, {
    token: ADMIN_TOKEN,
    body: {
      mode: "repeating",
      weekdays: [1],
      local_start: "02:00",
      duration_seconds: 3600,
      timezone: "UTC",
    },
  });
  assert.equal(changedMode.status, 200, await changedMode.clone().text());
  const changed = (await changedMode.json()) as { mode: string; starts_at: unknown };
  assert.equal(changed.mode, "repeating");
  assert.equal(changed.starts_at, null);
});

both("at most 20 maintenance windows can be stored", async (backend) => {
  const env = envFor(backend);
  const adapter = backend.adapter;
  const now = Date.now();
  for (let index = 0; index < 20; index += 1) {
    await addWindow(
      adapter,
      { name: `Window ${index}`, mode: "once", starts_at: now + index * HOUR, ends_at: now + (index + 1) * HOUR },
      now,
    );
  }
  const response = await call(env, "POST", "/api/v1/maintenance-windows", {
    token: ADMIN_TOKEN,
    body: { name: "One too many", mode: "once", starts_at: now, ends_at: now + 1000 },
  });
  assert.equal(response.status, 400);
});

both("a tick reads no extra rows without windows and writes nothing for unchanged windows", async (backend) => {
  const adapter = backend.adapter;
  const monitor = await insertMonitor(adapter, { id: "cost-monitor" });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H }, RUNNING);
  await setLastRun(adapter, H);

  // No windows: the tick is still two batches and writes only the lease/last-run row.
  const recorder = recordingAdapter(adapter);
  const first = await tick(recorder.adapter, H + 10 * SEC);
  assert.equal(first.ran, true);
  assert.equal(recorder.batchCount(), 2);
  assert.equal(recorder.rowsWritten(), 2, "lease and last-run rows only");

  // With active windows: the first tick pauses once; the next tick writes nothing
  // for the unchanged window.
  await addWindow(
    adapter,
    {
      name: "Daily",
      mode: "repeating",
      weekdays: [3],
      local_start: "00:00",
      duration_seconds: 3600,
      timezone: "UTC",
    },
    H,
  );
  recorder.reset();
  const start = await tick(recorder.adapter, H + 20 * SEC);
  assert.equal(start.maintenanceStarted, 1);
  assert.equal(recorder.batchCount(), 2);
  assert.equal(recorder.rowsWritten(), 3, "lease, last-run and one monitor row");

  recorder.reset();
  const steady = await tick(recorder.adapter, H + 30 * SEC);
  assert.equal(steady.maintenanceStarted, 0);
  assert.equal(steady.maintenanceEnded, 0);
  assert.equal(recorder.batchCount(), 2);
  assert.equal(recorder.rowsWritten(), 2, "no monitor writes while the window is unchanged");
});

// A quick check that the active map merges overlapping windows by latest end.
test("activeMaintenanceFor picks the latest ending window", async () => {
  const backend = await createSqliteBackend();
  const adapter = backend.adapter;
  try {
    await addWindow(
      adapter,
      { name: "A", mode: "once", starts_at: H, ends_at: H + 100 * SEC },
      H,
    );
    await addWindow(
      adapter,
      { name: "B", mode: "once", starts_at: H + 50 * SEC, ends_at: H + 300 * SEC },
      H,
    );
    const windows = await readMaintenanceWindows(adapter);
    const active = activeMaintenanceFor(windows, "any-monitor", H + 60 * SEC);
    assert.equal(active?.name, "B");
    assert.equal(active?.endsAt, H + 300 * SEC);
  } finally {
    await backend.close();
  }
});

