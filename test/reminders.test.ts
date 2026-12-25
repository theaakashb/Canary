import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { CLOUDFLARE_ALERT_LIMITS, NODE_ALERT_LIMITS } from "../src/alerts/limits.ts";
import { sendReminders } from "../src/alerts/remind.ts";
import { runScheduledTick, type ScheduledTickReport } from "../src/alerts/run.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import { app } from "../src/app.ts";
import type { ApiBindings } from "../src/api/types.ts";
import type { DbAdapter } from "../src/db/types.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import { readSchedulerContext } from "../src/scheduler/last-run.ts";
import { CLOUDFLARE_LIMITS, CLOUDFLARE_SUBREQUESTS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import { applyPush, commitOperations, type MonitorRecord } from "../src/state/engine.ts";
import { prepareSync, runPreparedSync } from "../src/sync/client.ts";
import { readSyncOut } from "../src/sync/state.ts";
import { createD1Backend, createSqliteBackend, insertMonitor, recordingAdapter, resetBackend, type TestBackend } from "./helpers/backends.ts";

/*
 * Reminders through the real scheduled tick, on D1 and node:sqlite, with
 * Cloudflare's limits. Every request is answered by `net`, so nothing leaves
 * the test, and every time is given, so nothing waits.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** 2023-11-15T00:00:00Z. */
const T0 = 1_700_006_400_000;

interface Sent {
  /** The monitor's path on the alert host. */
  to: string;
  at: number;
  body: { event: string; text?: string } & Record<string, unknown>;
}

let d1: TestBackend;
let sqlite: TestBackend;
let sent: Sent[] = [];
/** Paths on the alert host that answer 500. */
let broken = new Set<string>();
/** Whether the checked site answers. */
let siteUp = false;
let clock = T0;

const net: FetchLike = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname === "site.example.com") return new Response("", { status: siteUp ? 200 : 503 });
  if (url.hostname !== "alerts.example.com") return new Response("{}", { status: 200 });
  const to = url.pathname.slice(1);
  sent.push({ to, at: clock, body: JSON.parse(String(init?.body)) as Sent["body"] });
  return new Response("", { status: broken.has(to) ? 500 : 200 });
};

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
});
after(async () => {
  await d1.close();
  await sqlite.close();
});
beforeEach(async () => {
  for (const { adapter } of [d1, sqlite]) {
    await resetBackend(adapter);
    await adapter.batch([
      adapter.prepare("DELETE FROM settings"),
      adapter.prepare("DELETE FROM maintenance_windows"),
      adapter.prepare(
        "UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1",
      ),
    ]);
  }
  sent = [];
  broken = new Set();
  siteUp = false;
});

function both(name: string, fn: (adapter: DbAdapter) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter));
}

function tick(adapter: DbAdapter, at: number, extra: { heartbeatUrl?: string } = {}): Promise<ScheduledTickReport> {
  clock = at;
  return runScheduledTick(adapter, {
    limits: CLOUDFLARE_LIMITS,
    alertLimits: CLOUDFLARE_ALERT_LIMITS,
    subrequestLimit: CLOUDFLARE_SUBREQUESTS,
    now: at,
    // The wall clock stands still too, so no check runs out of time.
    clock: () => at,
    fetch: net,
    log: () => undefined,
    ...extra,
  });
}

/** One tick every `step` minutes, from `from` to `to` inclusive. */
async function run(adapter: DbAdapter, from: number, to: number, extra: { heartbeatUrl?: string } = {}, step = 1): Promise<void> {
  for (let at = from; at <= to; at += step * MIN) await tick(adapter, at, extra);
}

/** For long quiet stretches: every minute on node:sqlite, and on the slower D1 as far apart as counts as running (4 minutes). */
const stride = (adapter: DbAdapter) => (adapter === d1.adapter ? 4 : 1);

function channel(id: string): Partial<MonitorRecord> {
  return { notify_type: "webhook", notify_webhook_url: `https://alerts.example.com/${id}` };
}

/** A push monitor whose sender stopped: missed at T0. */
async function silent(adapter: DbAdapter, id: string, remind: number | null, extra: Partial<MonitorRecord> = {}): Promise<void> {
  await insertMonitor(adapter, { id, name: `Watchdog - ${id}`, interval_seconds: 60, grace_seconds: 0, remind_hours: remind, ...channel(id), ...extra });
  await push(adapter, id, T0 - MIN);
}

async function site(adapter: DbAdapter, remind: number | null, interval = 60): Promise<void> {
  await insertMonitor(adapter, { id: "site", name: "Site - Example", type: "pull", url: "https://site.example.com/", interval_seconds: interval, remind_hours: remind, ...channel("site") });
}

async function push(adapter: DbAdapter, id: string, at: number, status: "up" | "down" = "up"): Promise<void> {
  const outcome = await applyPush(adapter, id, { status, at }, await readSchedulerContext(adapter));
  assert.equal(outcome.ok, true);
}

async function pause(adapter: DbAdapter, id: string, change: { paused: boolean; at: number; until?: number }): Promise<void> {
  await commitOperations(adapter, [{ monitorId: id, operation: { kind: "set_paused", ...change } }], await readSchedulerContext(adapter));
}

/** Minutes after T0 of the messages with this event, for one monitor. */
function minutes(to: string, event: "reminder" | "state_change" = "reminder"): number[] {
  return sent.filter((message) => message.to === to && message.body.event === event).map((message) => (message.at - T0) / MIN);
}

const status = (adapter: DbAdapter, id: string) =>
  adapter.prepare("SELECT * FROM alert_status WHERE monitor_id = ?").bind(id).first<Record<string, unknown>>();

both("a day down sends exactly the reminders its interval asks for", async (adapter) => {
  for (const hours of [1, 3, 6, 12, 24]) await silent(adapter, `h${hours}`, hours);
  await silent(adapter, "off", null);
  // Minute by minute on node:sqlite; D1 runs the same statements at every half hour.
  await run(adapter, T0, T0 + DAY, {}, adapter === d1.adapter ? 30 : 1);
  for (const hours of [1, 3, 6, 12, 24]) {
    const expected = Array.from({ length: 24 / hours }, (_, i) => (i + 1) * hours * 60);
    assert.deepEqual(minutes(`h${hours}`), expected, `every ${hours} h`);
    assert.deepEqual(minutes(`h${hours}`, "state_change"), [0]);
  }
  assert.deepEqual(minutes("off"), []);
  assert.equal(sent.filter((m) => m.to === "off").length, 1);
});

both("the message says how long, and its payload is not a state change", async (adapter) => {
  await silent(adapter, "a", 3);
  await tick(adapter, T0);
  await run(adapter, T0 + 3 * HOUR - MIN, T0 + 3 * HOUR);
  const message = sent.at(-1)!;
  assert.deepEqual(message.body, {
    event: "reminder",
    monitor: { id: "a", name: "Watchdog - a" },
    state: "down",
    skipped: 0,
    alerts: [],
    reminder: { down_since: new Date(T0).toISOString(), down_seconds: 10_800, every_hours: 3, text: "still down, 3 h after it went down" },
    at: new Date(T0 + 3 * HOUR).toISOString(),
  });
});

both("reminders stop when the monitor recovers", async (adapter) => {
  await silent(adapter, "a", 1);
  await run(adapter, T0, T0 + 90 * MIN);
  await push(adapter, "a", T0 + 90 * MIN + 1);
  await adapter.prepare("UPDATE monitors SET interval_seconds = 86400, deadline_at = ? WHERE id = 'a'").bind(T0 + 2 * DAY).run();
  await run(adapter, T0 + 91 * MIN, T0 + 5 * HOUR, {}, stride(adapter));
  assert.deepEqual(minutes("a"), [60]);
  assert.deepEqual(minutes("a", "state_change"), [0, 91]);
});

both("a late or skipped run sends one reminder, not several", async (adapter) => {
  await silent(adapter, "a", 1);
  await tick(adapter, T0);
  await tick(adapter, T0 + 5 * HOUR + 7 * MIN);
  await tick(adapter, T0 + 5 * HOUR + 8 * MIN);
  assert.deepEqual(minutes("a"), [307]);
  await run(adapter, T0 + 6 * HOUR, T0 + 6 * HOUR + 10 * MIN);
  assert.deepEqual(minutes("a"), [307, 367]);
});

both("two overlapping runs send one reminder, and it costs one row", async (adapter) => {
  await silent(adapter, "a", 1);
  await tick(adapter, T0);
  const at = T0 + HOUR;
  clock = at;
  const options = { limits: CLOUDFLARE_ALERT_LIMITS, maxSends: 9, now: at, fetch: net, log: () => undefined, copyOn: false, syncUrlSet: false };
  const recording = recordingAdapter(adapter);
  const counted = recording.adapter;
  const reports = await Promise.all([sendReminders(counted, options), sendReminders(counted, options)]);
  assert.equal(reports[0].sent + reports[1].sent, 1);
  assert.deepEqual(minutes("a"), [60]);
  assert.equal(recording.rowsWritten(), 1);
  // A restart right after the claim finds the reminder taken.
  await sendReminders(adapter, { ...options, now: at + 1000 });
  assert.deepEqual(minutes("a"), [60]);
});

both("a failed reminder is recorded and not tried again before the next one", async (adapter) => {
  await silent(adapter, "a", 1);
  await tick(adapter, T0);
  broken.add("a");
  await run(adapter, T0 + 59 * MIN, T0 + 100 * MIN);
  assert.deepEqual(minutes("a"), [60]);
  const row = await status(adapter, "a");
  assert.equal(row?.failed_at, T0 + HOUR);
  // 0 alerts: every change was told, only a reminder was lost.
  assert.equal(row?.failed_alerts, 0);
  broken.clear();
  await run(adapter, T0 + 101 * MIN, T0 + 130 * MIN);
  assert.deepEqual(minutes("a"), [60, 120]);
});

both("a first alert that never arrived is told by the reminder, which does not pile up behind it", async (adapter) => {
  await silent(adapter, "a", 1);
  broken.add("a");
  await run(adapter, T0, T0 + 30 * MIN);
  // Five tries, the last at 15 minutes, then given up.
  assert.deepEqual(minutes("a", "state_change"), [0, 1, 3, 7, 15]);
  assert.deepEqual(minutes("a"), []);
  broken.clear();
  await run(adapter, T0 + 31 * MIN, T0 + 80 * MIN);
  assert.deepEqual(minutes("a"), [75]);
  assert.equal(sent.at(-1)!.body.skipped, 1);
  const row = await status(adapter, "a");
  assert.deepEqual([row?.skipped, row?.sent_state], [0, "down"]);
  assert.equal(row?.failed_alerts, 1, "the failure stays on show");
});

both("a failed reminder never replaces an alert that was given up, and is replaced by one", async (adapter) => {
  await silent(adapter, "a", 1);
  await silent(adapter, "b", 1);
  broken.add("a");
  await tick(adapter, T0);
  await run(adapter, T0 + MIN, T0 + 15 * MIN);
  const lost = await status(adapter, "a");
  assert.equal(lost?.failed_alerts, 1);
  broken.add("b");
  await run(adapter, T0 + 60 * MIN, T0 + 76 * MIN);
  assert.deepEqual([minutes("a"), minutes("b")], [[75], [60]], "both reminders were tried");
  assert.deepEqual(await status(adapter, "a"), { ...lost, claimed_at: T0 + 75 * MIN });
  assert.equal((await status(adapter, "b"))?.failed_alerts, 0);
  // The recovery of b is lost too: a change nobody was told.
  await push(adapter, "b", T0 + 77 * MIN);
  await run(adapter, T0 + 77 * MIN, T0 + 77 * MIN + 15 * MIN);
  const row = await status(adapter, "b");
  assert.ok(Number(row?.failed_alerts) >= 1 && Number(row?.failed_at) > T0 + 77 * MIN, JSON.stringify(row));
});

both("nothing is sent while an alert still waits", async (adapter) => {
  await silent(adapter, "a", 1);
  await tick(adapter, T0);
  await adapter.prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, next_attempt_at) VALUES ('a', 'up', 'down', '', ?, 0)").bind(T0 + HOUR).run();
  clock = T0 + HOUR;
  const report = await sendReminders(adapter, { limits: CLOUDFLARE_ALERT_LIMITS, maxSends: 9, now: T0 + HOUR, fetch: net, log: () => undefined, copyOn: false, syncUrlSet: false });
  assert.equal(report.sent, 0);
});

both("a paused monitor has no reminders; after the pause one comes with the next failed check", async (adapter) => {
  await site(adapter, 1);
  await run(adapter, T0, T0 + 5 * MIN);
  assert.deepEqual(minutes("site", "state_change"), [1]);
  // Open-ended.
  await pause(adapter, "site", { paused: true, at: T0 + 6 * MIN });
  await run(adapter, T0 + 6 * MIN, T0 + 3 * HOUR, {}, stride(adapter));
  assert.deepEqual(minutes("site"), []);
  await pause(adapter, "site", { paused: false, at: T0 + 3 * HOUR + 1 });
  await run(adapter, T0 + 3 * HOUR + MIN, T0 + 3 * HOUR + 30 * MIN);
  assert.equal(minutes("site").length, 1);
  const [first] = minutes("site");
  assert.ok(first >= 181 && first <= 182, `one reminder with the first check after the pause, at ${first}`);
  // Timed: it ends by itself.
  const until = T0 + 6 * HOUR;
  await pause(adapter, "site", { paused: true, at: T0 + 3 * HOUR + 31 * MIN, until });
  await run(adapter, T0 + 3 * HOUR + 31 * MIN, until + 10 * MIN, {}, stride(adapter));
  assert.equal(minutes("site").length, 2);
  assert.ok(minutes("site")[1] >= 360);
});

both("after a pause a monitor that works again sends no reminder", async (adapter) => {
  await site(adapter, 1);
  await run(adapter, T0, T0 + 5 * MIN);
  await pause(adapter, "site", { paused: true, at: T0 + 6 * MIN });
  await pause(adapter, "site", { paused: false, at: T0 + 3 * HOUR });
  siteUp = true;
  await run(adapter, T0 + 3 * HOUR, T0 + 5 * HOUR, {}, stride(adapter));
  assert.deepEqual(minutes("site"), []);
});

both("a maintenance window holds reminders; one comes after it", async (adapter) => {
  await silent(adapter, "a", 1);
  await run(adapter, T0, T0 + 10 * MIN);
  await adapter
    .prepare(
      "INSERT INTO maintenance_windows (id, name, monitor_ids, mode, starts_at, ends_at, created_at, updated_at) VALUES ('w', 'Work - Example', NULL, 'once', ?, ?, ?, ?)",
    )
    .bind(T0 + 30 * MIN, T0 + 150 * MIN, T0, T0)
    .run();
  await run(adapter, T0 + 11 * MIN, T0 + 180 * MIN);
  assert.equal(minutes("a").length, 1);
  assert.ok(minutes("a")[0] >= 150 && minutes("a")[0] <= 151, String(minutes("a")));
});

both("a window that is switched off, or off in the middle, does not hold reminders", async (adapter) => {
  await silent(adapter, "a", 1);
  const window = (id: string, enabled: number) =>
    adapter
      .prepare(
        "INSERT INTO maintenance_windows (id, name, monitor_ids, mode, starts_at, ends_at, enabled, created_at, updated_at) VALUES (?, 'Work - Example', NULL, 'once', ?, ?, ?, ?, ?)",
      )
      .bind(id, T0 + 30 * MIN, T0 + 10 * HOUR, enabled, T0, T0)
      .run();
  await window("off", 0);
  await run(adapter, T0, T0 + HOUR);
  assert.deepEqual(minutes("a"), [60]);
  await window("on", 1);
  await run(adapter, T0 + 61 * MIN, T0 + 150 * MIN, {}, stride(adapter));
  assert.deepEqual(minutes("a"), [60]);
  await adapter.prepare("UPDATE maintenance_windows SET enabled = 0 WHERE id = 'on'").run();
  await run(adapter, T0 + 151 * MIN, T0 + 160 * MIN);
  assert.equal(minutes("a").length, 2);
});

both("many monitors down stay inside the alert cap, and none is lost", async (adapter) => {
  for (let i = 0; i < 25; i += 1) await silent(adapter, `m${i}`, 1);
  await run(adapter, T0, T0 + 5 * MIN);
  assert.equal(sent.length, 25);
  let most = 0;
  for (let at = T0 + HOUR; at <= T0 + HOUR + 10 * MIN; at += MIN) most = Math.max(most, (await tick(adapter, at)).subrequests);
  assert.equal(most, CLOUDFLARE_ALERT_LIMITS.maxSends);
  for (let i = 0; i < 25; i += 1) assert.equal(minutes(`m${i}`).length, 1);
});

both("reminders add no query and no row while nothing with reminders is down", async (adapter) => {
  await silent(adapter, "off", null);
  await insertMonitor(adapter, { id: "ok", name: "Watchdog - ok", interval_seconds: 86_400, remind_hours: 1, ...channel("ok") });
  await push(adapter, "ok", T0);
  await tick(adapter, T0);
  const report = await tick(adapter, T0 + MIN);
  assert.equal(report.tick.remind, false);
  assert.equal(report.reminders, undefined);
});

both("the owner's agent is not asked again by a reminder", async (adapter) => {
  await silent(adapter, "a", 1);
  await tick(adapter, T0);
  const report = await tick(adapter, T0 + HOUR);
  assert.equal(report.reminders?.sent, 1);
  assert.deepEqual(report.alerts?.toldDown, []);
  assert.equal(report.agent, undefined);
});

both("a Canary with a backup starts its intervals again after a gap as long as one", async (adapter) => {
  const extra = { heartbeatUrl: "https://heartbeat.example.com/x" };
  await silent(adapter, "short", 1);
  await silent(adapter, "long", 6);
  await run(adapter, T0, T0 + 50 * MIN, extra);
  // Off for 2 hours: the backup may have sent the 1 h reminders, not the 6 h one.
  await run(adapter, T0 + 170 * MIN, T0 + 6 * HOUR + 5 * MIN, extra, adapter === d1.adapter ? 2 : 1);
  assert.deepEqual(minutes("short"), [230, 290, 350]);
  assert.deepEqual(minutes("long"), [360]);
});

both("a quiet backup holds reminders, waits a full interval on duty, and stops when the main one is back", async (adapter) => {
  await insertMonitor(adapter, { id: "main", name: "Home Canary - Example", interval_seconds: 60, grace_seconds: 240, ...channel("main") });
  await setStandbyForStatement(adapter, "main").run();
  await site(adapter, 1);
  const minute = async (m: number, mainAlive: boolean) => {
    if (mainAlive) await push(adapter, "main", T0 + m * MIN - 20_000);
    await tick(adapter, T0 + m * MIN);
  };
  // The main one is there and reports the outage itself.
  const step = stride(adapter);
  for (let m = 0; m <= 152; m += step) await minute(m, true);
  assert.equal(sent.length, 0);
  // It goes silent; the backup is on duty from the missed push.
  for (let m = 152 + step; m <= 296; m += step) await minute(m, false);
  const [duty] = minutes("main", "state_change");
  assert.ok(duty >= 156 && duty <= 160, String(duty));
  assert.deepEqual(minutes("site"), [duty + 60, duty + 120]);
  const reminder = sent.find((m) => m.to === "site")!.body;
  assert.equal(reminder.backup, true);
  // Back again: the main one does the reminding.
  for (let m = 296 + step; m <= 460; m += step) await minute(m, true);
  assert.equal(minutes("site").length, 2);
});

both("Docker/Node ticks every 10 seconds and still sends one an hour", async (adapter) => {
  await silent(adapter, "a", 1);
  for (let at = T0; at <= T0 + 2 * HOUR; at += at % HOUR >= HOUR - MIN || at % HOUR < MIN ? 10_000 : MIN) {
    clock = at;
    await runScheduledTick(adapter, { limits: NODE_LIMITS, alertLimits: NODE_ALERT_LIMITS, subrequestLimit: Number.POSITIVE_INFINITY, now: at, clock: () => at, fetch: net, log: () => undefined });
  }
  assert.equal(minutes("a").length, 2);
});

// ------------------------------------------------------------- the setting

const ADMIN_TOKEN = "admin-token-for-tests-0123456789abcdef";
const SYNC_TOKEN = "sync-token-for-tests-0123456789abcdef";

async function api(adapter: DbAdapter, method: string, path: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await app.request(
    `https://canary.example/api/v1${path}`,
    { method, headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
    { DB: adapter, ADMIN_TOKEN, TARGET: "cloudflare" } as ApiBindings,
  );
  return { status: response.status, data: (await response.json()) as Record<string, unknown> };
}

both("the API takes 1, 3, 6, 12, 24 or null, and off is the default", async (adapter) => {
  const base = { name: "Watchdog - Example", type: "push", interval_seconds: 60 };
  const hook = { notify_type: "webhook", notify_webhook_url: "https://alerts.example.com/a" };
  const plain = await api(adapter, "POST", "/monitors", { ...base, ...hook });
  assert.equal(plain.data.remind_hours, null);
  const id = String(plain.data.id);
  for (const hours of [1, 3, 6, 12, 24, null]) assert.equal((await api(adapter, "PATCH", `/monitors/${id}`, { remind_hours: hours })).data.remind_hours, hours);
  for (const bad of [0, 2, -1, 1.5, "1", true]) assert.equal((await api(adapter, "PATCH", `/monitors/${id}`, { remind_hours: bad })).status, 400);
  assert.equal((await api(adapter, "POST", "/monitors", { ...base, remind_hours: 3 })).status, 400, "needs a channel");
  const made = await api(adapter, "POST", "/monitors", { ...base, ...hook, remind_hours: 3 });
  assert.equal(made.data.remind_hours, 3);
  // A rename keeps it, another channel keeps it, no channel clears it.
  const other = String(made.data.id);
  assert.equal((await api(adapter, "PATCH", `/monitors/${other}`, { name: "New name - Example" })).data.remind_hours, 3);
  assert.equal((await api(adapter, "PATCH", `/monitors/${other}`, { notify_type: null })).data.remind_hours, null);
});

both("the bulk alerts change sets it, leaves it alone when not named, and clears it with the channel", async (adapter) => {
  await insertMonitor(adapter, { id: "a", ...channel("a") });
  await insertMonitor(adapter, { id: "b", remind_hours: 24, ...channel("b") });
  const bulk = async (alerts: Record<string, unknown>) => {
    const { status, data } = await api(adapter, "POST", "/monitors/bulk", { ids: ["a", "b"], action: "alerts", alerts });
    assert.equal(status, 200);
    assert.deepEqual(data.refused, []);
    return (data.monitors as { id: string; remind_hours: number | null }[]).sort((x, y) => (x.id < y.id ? -1 : 1)).map((m) => m.remind_hours);
  };
  assert.deepEqual(await bulk({ notify_type: "webhook" }), [null, 24]);
  assert.deepEqual(await bulk({ notify_type: "webhook", remind_hours: 6 }), [6, 6]);
  assert.deepEqual(await bulk({ notify_type: null }), [null, null]);
});

test("the settings copy carries it, only to a backup that knows it", async () => {
  const main = sqlite.adapter;
  const backup = d1.adapter;
  await insertMonitor(backup, { id: "main", push_token: "push-token-main-0001", ...channel("main") });
  await setStandbyForStatement(backup, "main").run();
  await insertMonitor(main, { id: "site", name: "Site - Example", type: "pull", url: "https://example.com/", remind_hours: 6, ...channel("site") });
  const bodies: string[] = [];
  let old = false;
  const copy = async (minute: number): Promise<void> => {
    const options = {
      token: SYNC_TOKEN,
      syncUrl: "https://backup.example.com",
      timeoutMs: 5000,
      allowPrivateTargets: true,
      now: T0 + minute * MIN,
      fetch: (async (url, init) => {
        const text = String(init?.body);
        bodies.push(text);
        // As a version before reminders answers: it knows neither the field nor the flag.
        if (old && text.includes("remind_hours")) {
          return Response.json({ ok: false, error: "unsupported_field", message: "This backup does not understand the field: remind_hours (monitor 0)." }, { status: 400 });
        }
        const response = await app.fetch(new Request(url, init), { DB: backup, SYNC_TOKEN, ADMIN_TOKEN, TARGET: "cloudflare" } as ApiBindings);
        if (!old) return response;
        const answer = (await response.json()) as Record<string, unknown>;
        delete answer.reminders;
        return Response.json(answer, { status: response.status });
      }) as FetchLike,
    };
    await runPreparedSync(main, await prepareSync(main, options), options);
  };
  const stored = async () =>
    (await backup.prepare("SELECT remind_hours FROM monitors WHERE copied_from = 'site'").first<{ remind_hours: number | null }>())?.remind_hours;

  // The first copy cannot know yet; the next one, a minute later, carries it.
  await copy(0);
  assert.doesNotMatch(bodies[0], /remind_hours/);
  await copy(1);
  assert.equal(await stored(), 6);
  await copy(2);
  assert.equal(bodies.length, 2, "nothing changed, nothing sent");
  await main.prepare("UPDATE monitors SET remind_hours = NULL WHERE id = 'site'").run();
  await copy(3);
  assert.equal(await stored(), null);

  // The backup goes back to an older version: one refused copy, then the rest arrives again.
  old = true;
  await main.prepare("UPDATE monitors SET remind_hours = 3, name = 'Site 2 - Example' WHERE id = 'site'").run();
  await copy(4);
  assert.match(String((await readSyncOut(main))?.last_error?.code), /unsupported_field/);
  await copy(5);
  assert.equal((await readSyncOut(main))?.last_error, null);
  assert.equal((await backup.prepare("SELECT name FROM monitors WHERE copied_from = 'site'").first<{ name: string }>())?.name, "Site 2 - Example");
});

both("a copied monitor reminds from the backup through the backup's channel, a full interval after it goes on duty", async (adapter) => {
  await insertMonitor(adapter, { id: "main", name: "Home Canary - Example", interval_seconds: 60, grace_seconds: 240, ...channel("main") });
  await setStandbyForStatement(adapter, "main").run();
  await site(adapter, 1);
  await adapter.prepare("UPDATE monitors SET copied_from = 'x', sync_alerts = 1, notify_type = NULL, notify_webhook_url = NULL WHERE id = 'site'").run();
  const step = stride(adapter);
  const minute = async (m: number, mainAlive: boolean) => {
    if (mainAlive) await push(adapter, "main", T0 + m * MIN - 20_000);
    clock = T0 + m * MIN;
    await runScheduledTick(adapter, { limits: CLOUDFLARE_LIMITS, alertLimits: CLOUDFLARE_ALERT_LIMITS, subrequestLimit: CLOUDFLARE_SUBREQUESTS, now: clock, clock: () => clock, fetch: net, log: () => undefined, syncToken: SYNC_TOKEN });
  };
  for (let m = 0; m <= 80; m += step) await minute(m, true);
  assert.equal(sent.length, 0);
  for (let m = 80 + step; m <= 160; m += step) await minute(m, false);
  const duty = minutes("main", "state_change")[0];
  assert.deepEqual(minutes("main"), [duty + 60]);
  assert.equal(sent.at(-1)!.body.backup, true);
  assert.match(JSON.stringify(sent.at(-1)!.body.monitor), /Site - Example/);
});
