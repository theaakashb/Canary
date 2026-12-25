// The number of failed checks in a row that make a web or port monitor down.

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { holdDecision, standbyView, type StandbyMonitor } from "../src/alerts/standby.ts";
import { app } from "../src/app.ts";
import { apiProblem, buildBody, emptyForm, failuresHint, formFrom } from "../src/client/lib/form.ts";
import type { ApiInstallation, ApiMonitor } from "../src/client/lib/types.ts";
import type { DbAdapter } from "../src/db/types.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import { isCheckDue, runTick } from "../src/scheduler/tick.ts";
import { applyPullResult, commitOperations, planOperation, pullCheckKey, setMonitorPaused, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import { applySync } from "../src/sync/apply.ts";
import { buildSnapshot, payloadOf } from "../src/sync/snapshot.ts";
import { createD1Backend, createSqliteBackend, getAlerts, getEvents, getMonitor, insertMonitor, recordingAdapter, resetBackend, type TestBackend } from "./helpers/backends.ts";

const MIN = 60_000;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
const RUNNING = { lastRunAt: null };
const TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const PULL = { type: "pull", url: "https://example.com/", grace_seconds: 0, notify_type: "webhook", notify_webhook_url: "https://example.invalid/hook" } as const;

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

function both(name: string, fn: (adapter: DbAdapter, backend: "d1" | "sqlite") => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter, "d1"));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter, "sqlite"));
}

const result = (adapter: DbAdapter, id: string, minute: number, status: MonitorState) =>
  applyPullResult(adapter, id, { status, message: status === "down" ? "HTTP 503" : "HTTP 200", at: H + minute * MIN }, RUNNING);

for (const n of [1, 3, 10]) {
  both(`${n} failed checks in a row make it down, dated from the last of them`, async (adapter) => {
    await insertMonitor(adapter, { id: "m", ...PULL, failures_for_down: n });
    await result(adapter, "m", 0, "up");
    for (let i = 1; i < n; i++) {
      await result(adapter, "m", i, "down");
      const row = await getMonitor(adapter, "m");
      assert.deepEqual([row.state, row.fail_count], ["up", i]);
      assert.equal((JSON.parse(row.results) as unknown[]).length, i + 1, "the failed check is in the recent results");
    }
    assert.equal((await getAlerts(adapter, "m")).length, 0);
    await result(adapter, "m", n, "down");
    const row = await getMonitor(adapter, "m");
    assert.deepEqual([row.state, row.up_ms], ["down", n * MIN], "the time spent counting is up time");
    assert.deepEqual((await getAlerts(adapter, "m")).map((a) => [a.from_state, a.to_state, a.created_at]), [["up", "down", H + n * MIN]]);
    assert.equal((await getEvents(adapter, "m")).at(-1)?.created_at, H + n * MIN);
  });
}

both("a new monitor has no data while it counts, and slow answers start the count again", async (adapter) => {
  await insertMonitor(adapter, { id: "m", ...PULL, failures_for_down: 3 });
  for (const [minute, status, state] of [
    [0, "down", null], [1, "down", null], [2, "degraded", "degraded"], [3, "down", "degraded"], [4, "down", "degraded"], [5, "up", "up"],
    [6, "down", "up"], [7, "down", "up"], [8, "down", "down"], [9, "down", "down"], [10, "up", "up"],
  ] as [number, MonitorState, MonitorState | null][]) {
    await result(adapter, "m", minute, status);
    assert.equal((await getMonitor(adapter, "m")).state, state, `minute ${minute}`);
  }
});

test("the state follows the last results for every number from 1 to 10", async () => {
  let seed = 67;
  const random = () => ((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647);
  for (let n = 1; n <= 10; n++) {
    let row = await insertMonitor(sqlite.adapter, { ...PULL, failures_for_down: n });
    let state: MonitorState | null = null;
    let failed = 0;
    for (let i = 0; i < 400; i++) {
      const status: MonitorState = random() < 0.8 ? "down" : random() < 0.5 ? "degraded" : "up";
      failed = status === "down" ? failed + 1 : 0;
      const next: MonitorState | null = status !== "down" ? status : failed >= n ? "down" : state;
      const plan = planOperation(row, { kind: "pull", input: { status, at: H + i * MIN } }, RUNNING);
      assert.equal(plan.kind, "write");
      if (plan.kind !== "write") return;
      assert.equal(plan.write.row.state, next, `n ${n}, check ${i}`);
      const alerts: number = next === state || (state === null && next !== "down") ? 0 : 1;
      assert.equal(plan.write.alerts.length, alerts, `n ${n}, check ${i}`);
      row = plan.write.row;
      state = next;
    }
  }
});

both("a late result of an earlier check is not counted", async (adapter) => {
  await insertMonitor(adapter, { id: "m", ...PULL, failures_for_down: 3 });
  await result(adapter, "m", 0, "up");
  await result(adapter, "m", 2, "down");
  assert.equal((await result(adapter, "m", 1, "down")).reason, "stale");
  assert.equal((await getMonitor(adapter, "m")).fail_count, 1);
});

both("ticks count from the stored row, once for each tick, and a second run of the same tick changes nothing", async (adapter, backend) => {
  await insertMonitor(adapter, { id: "m", ...PULL, failures_for_down: 3, state: "up", own_state: "up", own_at: H - MIN, evaluated_at: H - MIN });
  const fetch: FetchLike = async () => new Response(null, { status: 503 });
  const counts: number[] = [];
  for (const minute of [0, 0, 1, 1, 2]) {
    // Nothing is kept between ticks, so every one is like the first after a restart.
    await Promise.all([1, 2].map(() => runTick(adapter, { limits: NODE_LIMITS, now: H + minute * MIN, fetch })));
    counts.push((await getMonitor(adapter, "m")).fail_count);
  }
  assert.deepEqual(counts, [1, 1, 2, 2, 3], backend);
  assert.equal((await getMonitor(adapter, "m")).state, "down");
  assert.equal((await getAlerts(adapter, "m")).length, 1);
});

both("a pause or a maintenance window starts the count again, except at the default", async (adapter) => {
  for (const [n, reason, left] of [[3, "manual", 0], [3, "maintenance", 0], [2, "manual", 1], [2, "maintenance", 1]] as const) {
    const { id } = await insertMonitor(adapter, { ...PULL, failures_for_down: n });
    await result(adapter, id, 0, "up");
    await result(adapter, id, 1, "down");
    const now = H + 1.5 * MIN;
    if (reason === "manual") await setMonitorPaused(adapter, id, true, now, RUNNING);
    else await commitOperations(adapter, [{ monitorId: id, operation: { kind: "set_paused", paused: true, at: now, reason: "maintenance", until: now + 60 * MIN } }], RUNNING);
    assert.equal((await getMonitor(adapter, id)).fail_count, left, `${n} ${reason}`);
  }
});

both("a home check without a result is not a failure", async (adapter) => {
  await insertMonitor(adapter, { id: "m", ...PULL, failures_for_down: 3 });
  await result(adapter, "m", 0, "up");
  await result(adapter, "m", 1, "down");
  for (let minute = 2; minute < 12; minute++) {
    const row = await getMonitor(adapter, "m");
    await commitOperations(adapter, [{ monitorId: "m", operation: { kind: "no_result", at: H + minute * MIN, message: "Tunnel offline", checkedKey: pullCheckKey(row) } }], RUNNING);
    const after = await getMonitor(adapter, "m");
    assert.ok(after.fail_count <= 1 && after.state !== "down");
  }
  assert.equal((await getMonitor(adapter, "m")).state, null, "no data in the end");
  assert.equal((await getAlerts(adapter, "m")).length, 0);
});

both("counting and failing write one row per check; an outage writes its event and alert", async (adapter, backend) => {
  if (backend !== "d1") return;
  await insertMonitor(adapter, { id: "m", ...PULL, failures_for_down: 3 });
  await result(adapter, "m", 1, "up");
  const recorder = recordingAdapter(adapter);
  const rows: number[] = [];
  for (const [i, status] of (["up", "down", "down", "down", "down", "up", "up"] as const).entries()) {
    recorder.reset();
    await result(recorder.adapter, "m", i + 2, status);
    rows.push(recorder.rowsWritten());
  }
  assert.deepEqual(rows, [1, 1, 1, 7, 1, 7, 1]);
});

// ------------------------------------------------------------------ the API

async function api(method: string, path: string, body: unknown) {
  const response = await app.request(
    `/api/v1${path}`,
    { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) },
    { DB: sqlite.adapter, ADMIN_TOKEN: TOKEN },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test("the API takes 1 to 10 for web and port monitors, 2 when it is left out, and refuses it for push", async () => {
  const base = { name: "Site - Example", type: "pull", interval_seconds: 60, url: "https://example.com/" };
  assert.equal((await api("POST", "/monitors", base)).body.failures_for_down, 2);
  assert.equal((await api("POST", "/monitors", { ...base, url: "tcp://db.example.com:5432", failures_for_down: 1 })).body.failures_for_down, 1);
  for (const bad of [0, 11, 1.5, "3", null, true]) {
    const refused = await api("POST", "/monitors", { ...base, failures_for_down: bad });
    assert.equal(refused.status, 400, String(bad));
    assert.match(String(refused.body.message), /^failures_for_down must be an integer between 1 and 10/);
  }
  const push = { name: "Job - Example", type: "push", interval_seconds: 60 };
  assert.match(String((await api("POST", "/monitors", { ...push, failures_for_down: 3 })).body.message), /only allowed for pull/);
  assert.equal((await api("POST", "/monitors", push)).body.failures_for_down, null);
});

test("changing the number while failures are counted keeps the count and alerts only at a failed check", async () => {
  await insertMonitor(sqlite.adapter, { id: "m", ...PULL, failures_for_down: 10 });
  await result(sqlite.adapter, "m", 0, "up");
  for (const minute of [1, 2, 3]) await result(sqlite.adapter, "m", minute, "down");
  const lowered = await api("PATCH", "/monitors/m", { failures_for_down: 2 });
  assert.deepEqual([lowered.body.failures_for_down, lowered.body.fail_count, lowered.body.state], [2, 3, "up"]);
  assert.equal((await getAlerts(sqlite.adapter, "m")).length, 0, "saving sends nothing");
  await result(sqlite.adapter, "m", 4, "down");
  assert.equal((await getMonitor(sqlite.adapter, "m")).state, "down");
  // Raised while down: still down, with no second alert, until a check works.
  await api("PATCH", "/monitors/m", { failures_for_down: 9 });
  await result(sqlite.adapter, "m", 5, "down");
  assert.equal((await getMonitor(sqlite.adapter, "m")).state, "down");
  assert.equal((await getAlerts(sqlite.adapter, "m")).length, 1);
  await result(sqlite.adapter, "m", 6, "up");
  await result(sqlite.adapter, "m", 7, "down");
  assert.equal((await getMonitor(sqlite.adapter, "m")).state, "up");
  // Another address starts from nothing.
  assert.equal((await api("PATCH", "/monitors/m", { url: "https://other.example.com/" })).body.fail_count, 0);
});

// ------------------------------------------------ settings copy and backup

test("the settings copy carries the number only when it is not 2, and a missing one means 2", async () => {
  const main = sqlite.adapter;
  const backup = await createSqliteBackend();
  try {
    await insertMonitor(main, { id: "plain", ...PULL, notify_type: null, notify_webhook_url: null });
    await insertMonitor(main, { id: "five", ...PULL, notify_type: null, notify_webhook_url: null, failures_for_down: 5 });
    const payload = payloadOf(await buildSnapshot(main, "main-1", { resolveHost: async () => ["93.184.215.14"] }));
    assert.deepEqual(payload.monitors.filter((m) => "failures_for_down" in m).map((m) => [m.id, m.failures_for_down]), [["five", 5]]);
    const copy = async () => assert.equal((await applySync(backup.adapter, payload, { target: "cloudflare", now: H })).status, 200);
    const stored = async () =>
      (await backup.adapter.prepare("SELECT failures_for_down AS n FROM monitors ORDER BY copied_from").all<{ n: number }>()).results.map((row) => row.n);
    await copy();
    assert.deepEqual(await stored(), [5, 2]);
    payload.monitors.find((m) => m.id === "plain")!.failures_for_down = 1;
    delete payload.monitors.find((m) => m.id === "five")!.failures_for_down;
    await copy();
    assert.deepEqual(await stored(), [2, 1]);
    payload.monitors.find((m) => m.id === "plain")!.failures_for_down = 11;
    assert.equal((await applySync(backup.adapter, payload, { target: "cloudflare", now: H })).status, 400);
  } finally {
    await backup.close();
  }
});

test("a backup waits for every failed check the main Canary has to count before it drops an alert", () => {
  const main: StandbyMonitor = {
    id: "home", type: "push", paused: 0, state: "up", own_state: "up", own_message: null, own_at: H, interval_seconds: 60, grace_seconds: 240,
    notify_type: "webhook", up_since: H - 600 * MIN, copied_from: null,
  };
  const view = standbyView("home", new Map([["home", main]]), H)!;
  const held = (n: number | undefined, age: number) => {
    const monitor: StandbyMonitor = { ...main, id: "m", type: "pull", state: "down", own_state: "down", interval_seconds: 600, copied_from: "m", failures_for_down: n };
    return holdDecision({ view, hold: "copy", monitor, rows: [{ id: 1, created_at: H - age, to_state: "down" }], open: false, sentState: null, aliveSince: main.up_since, now: H, darkAnnounced: false }).dropIds.length === 0;
  };
  // D is 5 minutes 30 s, the interval 10 minutes.
  for (const [n, intervals] of [[undefined, 1], [1, 1], [2, 1], [3, 2], [10, 9]] as const) {
    const hold = intervals * 10 * MIN + view.holdMs;
    assert.equal(held(n, hold - 1), true, `${n} before`);
    assert.equal(held(n, hold), false, `${n} after`);
  }
});

// ------------------------------------------------------------------ the form

const CLOUDFLARE = { platform: "cloudflare", min_interval_seconds: 60, max_timeout_ms: 8000 } as ApiInstallation;

test("the form sends the number only when it is set or touched, and not for push", () => {
  const v = { ...emptyForm("pull"), name: "Site - Example", url: "https://example.com/" };
  const body = (extra: object, context: object = {}) => {
    const built = buildBody({ ...v, ...extra }, { installation: CLOUDFLARE, groups: false, ...context });
    return "body" in built ? built.body.failures_for_down : built.problems.failures;
  };
  assert.equal(body({}), undefined);
  assert.equal(body({ failures: " 5 " }), 5);
  for (const failures of ["", "0", "11", "2.5", "x"]) assert.equal(body({ failures }), "Use a whole number from 1 to 10.", failures);
  assert.equal(body({ kind: "push", failures: "x" }), undefined);
  assert.equal(apiProblem("invalid_request", "failures_for_down must be an integer between 1 and 10", "pull").field, "failures");
  const stored = { name: "Site - Example", type: "pull", url: "https://example.com/", method: "GET", interval_seconds: 60, grace_seconds: 0, timeout_ms: 8000, latency_threshold_ms: null, expected_status: null, notify_type: null, failures_for_down: 4 } as unknown as ApiMonitor;
  const initial = formFrom(stored);
  assert.equal(initial.failures, "4");
  assert.deepEqual(buildBody({ ...initial, failures: "2" }, { existing: stored, initial, groups: false }), { body: { failures_for_down: 2 } });
});

test("the form says how long an outage takes to show, as the checks really run", () => {
  const hint = (every: number, failures: string, platform?: ApiInstallation["platform"], kind: "pull" | "port" = "pull") =>
    failuresHint({ kind, every: { n: String(every), unit: "seconds" }, timeout: { n: "8", unit: "seconds" }, failures }, platform).replaceAll("\u00a0", " ");
  assert.equal(hint(60, "2", "cloudflare"), "An outage shows about 1 to 2 minutes after it starts, and any alert goes out then.");
  assert.equal(hint(60, "2", "node"), "An outage shows about 1 to 2 minutes after it starts, and any alert goes out then.");
  assert.equal(hint(60, "1", "node"), "An outage shows within about 1 minute, and any alert goes out then. A single failed check is enough, so a short hiccup counts too.");
  // Cloudflare looks once a minute, so 90 seconds is 2 minutes there; Docker looks every 10 seconds.
  assert.match(hint(90, "3", "cloudflare"), /about 4 to 6 minutes/);
  assert.match(hint(90, "3", "node"), /about 3 to 4.5 minutes/);
  assert.match(hint(10, "6", "node"), /about 50 to 60 seconds/);
  assert.match(hint(3600, "10", "node"), /about 9 to 10 hours/);
  assert.match(hint(60, "2", "cloudflare", "port"), /longer while more than three ports are failing\.$/);
  assert.doesNotMatch(hint(60, "2", "node", "port"), /longer/);
  // Due exactly at a look, which can come a moment early: then the check waits for the next one.
  assert.match(hint(70, "3", "cloudflare"), /about 2 to 6 minutes/);
  assert.match(hint(70, "1", "cloudflare"), /within about 2 minutes/);
  assert.equal(hint(60, "0", "node"), "From 1 to 10.");
});

test("the form's time until an outage shows is what the scheduler's due rule gives", () => {
  const SECONDS = { second: 1, minute: 60, hour: 3_600, day: 86_400 };
  /** Seconds between two checks when every look comes `drift` ms later (or earlier) than the one before it should. */
  const gap = (every: number, limits: TickLimits, lookMs: number, drift: number) => {
    let looks = 1;
    while (!isCheckDue({ type: "pull", paused: 0, url: "https://example.com/", own_at: 0, interval_seconds: every } as MonitorRecord, looks * (lookMs + drift), limits)) looks++;
    return (looks * lookMs) / 1000;
  };
  for (const [platform, limits, lookMs, intervals] of [
    ["cloudflare", CLOUDFLARE_LIMITS, 60_000, [60, 65, 69, 70, 71, 90, 120, 130, 131, 190, 250, 300, 310, 600, 610, 3600, 3610, 86_400]],
    // The Docker timer runs from the look before, so a look is never early.
    ["node", NODE_LIMITS, 10_000, [10, 11, 12, 13, 20, 22, 25, 30, 60, 62, 65, 90, 300, 3600]],
  ] as const) {
    for (const every of intervals) {
      const least = gap(every, limits, lookMs, 1);
      const most = platform === "node" ? least : gap(every, limits, lookMs, -1);
      for (let n = 1; n <= 10; n++) {
        const text = failuresHint({ kind: "pull", every: { n: String(every), unit: "seconds" }, timeout: { n: "8", unit: "seconds" }, failures: String(n) }, platform);
        const [, from, to, unit] = text.match(/about (?:([\d.]+) to )?([\d.]+)\u00a0(second|minute|hour|day)/)!;
        const size = SECONDS[unit as keyof typeof SECONDS];
        const shown = (seconds: number) => Math.round((seconds / size) * 10) / 10;
        assert.deepEqual([from === undefined ? 0 : Number(from), Number(to)], [shown((n - 1) * least), shown(n * most)], `${platform}, every ${every}, ${n} failed`);
      }
    }
  }
  // On Docker the look after a check comes when it is done, so one that times out moves the later looks.
  const dueAfter = (every: number, held: number) => {
    let at = Math.max(10, held);
    while (!isCheckDue({ type: "pull", paused: 0, url: "https://example.com/", own_at: 0, interval_seconds: every } as MonitorRecord, at * 1000, NODE_LIMITS)) at += 10;
    return at;
  };
  for (const every of [10, 11, 15, 20, 22, 30, 38, 45, 60, 62, 65, 90, 120, 300, 600, 3600]) {
    for (let timeout = 1; timeout <= 30; timeout++) {
      const gaps = [dueAfter(every, 0), dueAfter(every, timeout)];
      for (let n = 1; n <= 10; n++) {
        const text = failuresHint({ kind: "pull", every: { n: String(every), unit: "seconds" }, timeout: { n: String(timeout), unit: "seconds" }, failures: String(n) }, "node");
        const [, from, to, unit] = text.match(/about (?:([\d.]+) to )?([\d.]+)\u00a0(second|minute|hour|day)/)!;
        const shown = (seconds: number) => Math.round((seconds / SECONDS[unit as keyof typeof SECONDS]) * 10) / 10;
        assert.deepEqual([from === undefined ? 0 : Number(from), Number(to)], [shown((n - 1) * Math.min(...gaps)), shown(n * Math.max(...gaps))], `every ${every}, timeout ${timeout}, ${n} failed`);
      }
    }
  }
  const slow = (timeout: string) => failuresHint({ kind: "pull", every: { n: "10", unit: "seconds" }, timeout: { n: timeout, unit: "seconds" }, failures: "2" }, "node").replaceAll("\u00a0", " ");
  assert.match(slow("25"), /about 10 to 50 seconds/, "a check that fails at once does not wait for the timeout");
});
