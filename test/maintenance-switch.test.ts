import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import {
  insertMaintenanceWindow,
  parseCreateWindowBody,
  parseUpdateWindowBody,
  reconcileMaintenance,
  updateMaintenanceWindow,
} from "../src/api/maintenance.ts";
import { NODE_LIMITS } from "../src/scheduler/limits.ts";
import { runTick } from "../src/scheduler/tick.ts";
import { applyPush, setMonitorPaused, type EngineContext } from "../src/state/engine.ts";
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
const H = 1_700_006_400_000;
const RUNNING: EngineContext = { lastRunAt: null };
const WEBHOOK = { notify_type: "webhook", notify_webhook_url: "https://hooks.example.invalid/hook" } as const;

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
      .prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1")
      .run();
  }
});

function both(name: string, fn: (adapter: TestBackend["adapter"]) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter));
}

type Adapter = TestBackend["adapter"];
const tick = (adapter: Adapter, now: number) => runTick(adapter, { limits: NODE_LIMITS, now });

async function addWindow(adapter: Adapter, body: Record<string, unknown>, now: number): Promise<string> {
  const parsed = parseCreateWindowBody(body);
  assert.ok(parsed.ok);
  const inserted = await insertMaintenanceWindow(adapter, parsed.value, now);
  assert.ok(inserted.ok);
  return inserted.window.id;
}

/** What the API's PATCH does. */
async function setEnabled(adapter: Adapter, id: string, enabled: boolean, now: number): Promise<void> {
  const parsed = parseUpdateWindowBody((await getMaintenanceWindow(adapter, id))!, { enabled });
  assert.ok(parsed.ok);
  assert.ok((await updateMaintenanceWindow(adapter, id, parsed.value, now)).ok);
  await reconcileMaintenance(adapter, now, RUNNING);
}

async function pushed(adapter: Adapter, at: number, interval = 60) {
  const monitor = await insertMonitor(adapter, { id: "job", interval_seconds: interval, grace_seconds: 10, ...WEBHOOK });
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at }, RUNNING);
  return monitor.id;
}

async function quiet(adapter: Adapter, id: string, events: number): Promise<void> {
  assert.equal((await getAlerts(adapter, id)).length, 0);
  assert.equal((await getEvents(adapter, id)).length, events);
}

both("once window: off during it resumes at once, on again pauses, and no time is credited twice", async (adapter) => {
  const id = await pushed(adapter, H);
  const events = (await getEvents(adapter, id)).length;
  const window = await addWindow(adapter, { name: "Work", mode: "once", starts_at: H + 30 * SEC, ends_at: H + 300 * SEC }, H);
  await tick(adapter, H + 40 * SEC);
  assert.equal((await getMonitor(adapter, id)).pause_reason, "maintenance");

  await setEnabled(adapter, window, false, H + 100 * SEC);
  let row = await getMonitor(adapter, id);
  assert.equal(row.paused, 0);
  assert.equal(row.state, "up");
  assert.equal(row.deadline_at, H + 140 * SEC, "the 40 s left at the window's start are left now");
  assert.equal(row.up_ms, 30 * SEC);
  await tick(adapter, H + 110 * SEC);
  assert.equal((await getMonitor(adapter, id)).paused, 0, "off stays off");

  await setEnabled(adapter, window, true, H + 120 * SEC);
  row = await getMonitor(adapter, id);
  assert.equal(row.paused_until, H + 300 * SEC);
  // As for a new window: the clock stops at its start, or the last evaluation if later.
  assert.equal(row.up_ms, 30 * SEC);
  await tick(adapter, H + 301 * SEC);
  assert.equal((await getMonitor(adapter, id)).paused, 0);
  await quiet(adapter, id, events);
});

both("once window: off before it never pauses, and switching after it changes nothing", async (adapter) => {
  const id = await pushed(adapter, H, 600);
  const window = await addWindow(adapter, { name: "Work", mode: "once", starts_at: H + 30 * SEC, ends_at: H + 90 * SEC }, H);
  await setEnabled(adapter, window, false, H + 10 * SEC);
  await tick(adapter, H + 40 * SEC);
  assert.equal((await getMonitor(adapter, id)).paused, 0);
  const before = await getMonitor(adapter, id);
  await setEnabled(adapter, window, true, H + 100 * SEC);
  assert.deepEqual(await getMonitor(adapter, id), before);
  await setEnabled(adapter, window, false, H + 110 * SEC);
  assert.deepEqual(await getMonitor(adapter, id), before);
});

for (const [label, until] of [["open-ended", null], ["timed", H + 900 * SEC]] as const) {
  both(`a ${label} manual pause stays through off and on`, async (adapter) => {
    const id = await pushed(adapter, H);
    const window = await addWindow(adapter, { name: "Work", mode: "once", starts_at: H, ends_at: H + 300 * SEC }, H);
    await tick(adapter, H + 10 * SEC);
    await setMonitorPaused(adapter, id, true, H + 20 * SEC, RUNNING, until);
    for (const [enabled, at] of [[false, 30], [true, 40], [false, 50]] as const) {
      await setEnabled(adapter, window, enabled, H + at * SEC);
      const row = await getMonitor(adapter, id);
      assert.deepEqual([row.paused, row.pause_reason, row.paused_until], [1, "manual", until]);
    }
  });
}

both("an edit saved while the window is switched off leaves it off", async (adapter) => {
  const window = await addWindow(adapter, { name: "Work", mode: "once", starts_at: H, ends_at: H + 100 * SEC }, H);
  // Read while on, written after the switch.
  const rename = parseUpdateWindowBody((await getMaintenanceWindow(adapter, window))!, { name: "Renamed" });
  assert.ok(rename.ok);
  await setEnabled(adapter, window, false, H + 10 * SEC);
  assert.ok((await updateMaintenanceWindow(adapter, window, rename.value, H + 20 * SEC)).ok);
  const stored = (await getMaintenanceWindow(adapter, window))!;
  assert.deepEqual([stored.name, stored.enabled], ["Renamed", false]);
});

both("two changes of a window saved at the same moment are both kept, or the second is refused", async (adapter) => {
  const env = { DB: adapter, ADMIN_TOKEN: "unit-test-admin-token-aaaaaaaaaaaaaaaa", TARGET: "node" as const };
  const patch = (id: string, body: object, DB = adapter) =>
    app.fetch(
      new Request(`https://canary.example/api/v1/maintenance-windows/${id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { ...env, DB },
    );
  const start = Date.now() + 1000 * SEC;
  const end = start + 1000 * SEC;
  const weekly = { mode: "repeating", weekdays: [1], local_start: "02:30", duration_seconds: 3600, timezone: "UTC" };
  const cases: [first: object, second: object, status: number][] = [
    [{ ends_at: end + SEC }, { enabled: false }, 200],
    [{ enabled: false }, { ends_at: end + SEC }, 200],
    [{ name: "Renamed" }, { ends_at: end + SEC }, 200],
    [{ ends_at: end + SEC }, { name: "Renamed" }, 200],
    [{ monitor_ids: ["job"] }, { name: "Renamed", enabled: false }, 200],
    // Each fits the stored schedule, but not the other one.
    [{ ends_at: start + 10 * SEC }, { starts_at: start + 20 * SEC }, 503],
    [weekly, { ends_at: end + SEC }, 503],
    [{ ends_at: end + SEC }, { ...weekly, name: "Renamed" }, 503],
  ];
  await insertMonitor(adapter, { id: "job" });
  for (const [first, second, status] of cases) {
    const id = await addWindow(adapter, { name: "Work", mode: "once", starts_at: start, ends_at: end }, start);
    const label = JSON.stringify([first, second]);
    let crossed = 0;
    // The first change lands after the second one was read and checked, right before it is written.
    const crossing: Adapter = {
      batch: (statements) => adapter.batch(statements),
      prepare: (query) => {
        const statement = adapter.prepare(query);
        if (!query.startsWith("UPDATE maintenance_windows")) return statement;
        return {
          ...statement,
          bind: (...values) => {
            const bound = statement.bind(...values);
            return {
              ...bound,
              run: async <T>() => {
                crossed += 1;
                assert.equal((await patch(id, first)).status, 200, label);
                return bound.run<T>();
              },
            };
          },
        };
      },
    };
    const answer = await patch(id, second, crossing);
    assert.equal(crossed, 1);
    assert.equal(answer.status, status, label);
    const body = (await answer.json()) as { error?: string };
    if (status === 503) assert.equal(body.error, "conflict");
    const stored = await adapter.prepare("SELECT * FROM maintenance_windows WHERE id = ?").bind(id).first<Record<string, unknown>>();
    const expected: [string, unknown][] = Object.entries({ ...first, ...(status === 200 ? second : {}) }).map(([key, value]) => [
      key,
      Array.isArray(value) ? JSON.stringify(value) : typeof value === "boolean" ? Number(value) : value,
    ]);
    assert.deepEqual(expected.map(([key]) => [key, stored![key]]), expected, label);
    if (status === 503) assert.equal(stored!.name, "Work", "nothing of a refused change is stored");
    await adapter.prepare("DELETE FROM maintenance_windows").run();
  }
});

both("off leaves an overlapping window in force until its own end", async (adapter) => {
  const id = await pushed(adapter, H);
  await addWindow(adapter, { name: "Short", mode: "once", starts_at: H, ends_at: H + 100 * SEC }, H);
  const long = await addWindow(adapter, { name: "Long", mode: "once", starts_at: H, ends_at: H + 200 * SEC }, H);
  await tick(adapter, H + 10 * SEC);
  await setEnabled(adapter, long, false, H + 20 * SEC);
  assert.equal((await getMonitor(adapter, id)).paused_until, H + 100 * SEC);
});

both("repeating window across the spring-forward change: off and on before, during and after", async (adapter) => {
  // Sundays 01:30 in New York for 2 h. On 14 March 2027 clocks jump 02:00 to
  // 03:00, so the occurrence is 06:30 to 08:30 UTC (01:30 to 04:30 local).
  const start = Date.UTC(2027, 2, 14, 6, 30);
  const end = start + 7_200 * SEC;
  const id = await pushed(adapter, start - 600 * SEC, 86_400);
  const events = (await getEvents(adapter, id)).length;
  const window = await addWindow(
    adapter,
    { name: "Weekly", mode: "repeating", weekdays: [0], local_start: "01:30", duration_seconds: 7200, timezone: "America/New_York" },
    start - 600 * SEC,
  );
  await setEnabled(adapter, window, false, start - 300 * SEC);
  await tick(adapter, start + 60 * SEC);
  assert.equal((await getMonitor(adapter, id)).paused, 0);

  await setEnabled(adapter, window, true, start + 1800 * SEC);
  assert.equal((await getMonitor(adapter, id)).paused_until, end);
  await setEnabled(adapter, window, false, start + 3600 * SEC);
  assert.equal((await getMonitor(adapter, id)).paused, 0);
  await setEnabled(adapter, window, true, end + 60 * SEC);
  assert.equal((await getMonitor(adapter, id)).paused, 0, "after the occurrence there is nothing to take effect");
  await quiet(adapter, id, events);

  // The next Sunday is in summer time (05:30 UTC), and the window is on for it.
  const next = Date.UTC(2027, 2, 21, 5, 30);
  const stored = (await getMaintenanceWindow(adapter, window))!;
  assert.deepEqual(activeOccurrence(stored, next), { start: next, end: next + 7_200 * SEC });
  assert.equal(activeOccurrence({ ...stored, enabled: false }, next), null);
});

test("the API takes enabled on create and change, and an off window cannot be ended", async () => {
  const env = { DB: sqlite.adapter, ADMIN_TOKEN: "unit-test-admin-token-aaaaaaaaaaaaaaaa", TARGET: "node" as const };
  const call = (method: string, path: string, body?: unknown) =>
    app.fetch(
      new Request(`https://canary.example/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  const monitor = await insertMonitor(sqlite.adapter, { id: "api-job" });
  const now = Date.now();
  const created = await call("POST", "/maintenance-windows", { name: "Release", mode: "once", starts_at: now - 1000, ends_at: now + 3_600_000, enabled: false });
  assert.equal(created.status, 201);
  const window = (await created.json()) as { id: string; enabled: boolean; current: unknown };
  assert.deepEqual([window.enabled, window.current], [false, null]);
  assert.equal((await getMonitor(sqlite.adapter, monitor.id)).paused, 0);
  assert.equal((await call("POST", `/maintenance-windows/${window.id}/end`)).status, 409);

  assert.equal((await call("PATCH", `/maintenance-windows/${window.id}`, { enabled: true })).status, 200);
  assert.equal((await getMonitor(sqlite.adapter, monitor.id)).pause_reason, "maintenance");
  // Another change keeps the switch as it is.
  await call("PATCH", `/maintenance-windows/${window.id}`, { enabled: false });
  const renamed = (await (await call("PATCH", `/maintenance-windows/${window.id}`, { name: "Renamed" })).json()) as { enabled: boolean };
  assert.equal(renamed.enabled, false);
  assert.equal((await getMonitor(sqlite.adapter, monitor.id)).paused, 0);
  assert.equal((await call("PATCH", `/maintenance-windows/${window.id}`, { enabled: "no" })).status, 400);
});
