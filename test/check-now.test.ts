// A check on request: the same check as the scheduler's, without the wait for its next tick.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import { commitOperations, planOperation, pullCheckKey, type MonitorOperation, type MonitorState, type PullResultInput } from "../src/state/engine.ts";
import { checkNow } from "../src/scheduler/check-now.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import { isCheckDue, runTick, type CheckTools } from "../src/scheduler/tick.ts";
import { ADMIN_TOKEN, adminRequest, envFor, resetBothAndCaches } from "./helpers/api.ts";
import { d1, getAlerts, getMonitor, insertMonitor, recordingAdapter, sqlite, useBackends, type TestBackend } from "./helpers/backends.ts";
import { app } from "../src/app.ts";

const PULL = { id: "m", type: "pull", url: "https://example.com/", grace_seconds: 0, notify_type: "webhook", notify_webhook_url: "https://example.invalid/hook" } as const;
const SYNC_TOKEN = "unit-test-sync-token-bbbbbbbbbbbbbbbbbb";
const HOME = "http://10.0.0.5:8080";

useBackends();
beforeEach(resetBothAndCaches);

function both(name: string, fn: (backend: TestBackend) => Promise<void>): void {
  test(`${name} [d1]`, () => fn(d1));
  test(`${name} [sqlite]`, () => fn(sqlite));
}

/** Asks for a check of "m"; `fetch` stands for the internet. */
async function check(backend: TestBackend, fetch: FetchLike, tools: Partial<CheckTools> = {}, env: object = {}) {
  const limits = backend.name === "d1" ? CLOUDFLARE_LIMITS : NODE_LIMITS;
  const response = await adminRequest(envFor(backend, { CHECK_TOOLS: () => ({ limits, fetch, ...tools }), ...env }), "POST", "/api/v1/monitors/m/check");
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
const answer = (status: number): FetchLike => async () => new Response(null, { status });
const never: FetchLike = async () => assert.fail("no request may be made");

both("a new monitor has its first result in the answer, and is next due one interval later", async (backend) => {
  await insertMonitor(backend.adapter, PULL);
  const { status, body } = await check(backend, answer(200));
  assert.deepEqual([status, body.state, (body.results as unknown[]).length], [200, "up", 1]);
  const row = await getMonitor(backend.adapter, "m");
  assert.equal(isCheckDue(row, row.own_at! + 40_000, NODE_LIMITS), false);
  assert.equal(isCheckDue(row, row.own_at! + 60_000, NODE_LIMITS), true);
  await runTick(backend.adapter, { limits: NODE_LIMITS, fetch: answer(503) });
  assert.equal((await getMonitor(backend.adapter, "m")).fail_count, 0, "a tick right after it checks nothing");
});

both("failed checks count like the scheduler's, and the alert is stored for the next tick", async (backend) => {
  await insertMonitor(backend.adapter, PULL);
  const first = await check(backend, answer(503));
  assert.deepEqual([first.body.state, first.body.fail_count], [null, 1]);
  assert.equal((await getAlerts(backend.adapter, "m")).length, 0);
  assert.equal((await check(backend, answer(503))).body.state, "down");
  assert.deepEqual((await getAlerts(backend.adapter, "m")).map((a) => a.to_state), ["down"]);
});

both("only an unpaused web or port monitor can be checked, by an admin, where checks can run", async (backend) => {
  assert.equal((await check(backend, never)).status, 404);
  await insertMonitor(backend.adapter, { ...PULL, paused: 1 });
  assert.deepEqual([(await check(backend, never)).status, (await check(backend, never)).body.error], [409, "paused"]);
  await backend.adapter.prepare("UPDATE monitors SET paused = 0 WHERE id = 'm'").run();
  assert.equal((await check(backend, never, {}, { CHECK_TOOLS: undefined })).status, 503);
  const anonymous = new Request("https://canary.example/api/v1/monitors/m/check", { method: "POST" });
  assert.equal((await app.fetch(anonymous, envFor(backend, { ADMIN_TOKEN }))).status, 401);
  await backend.adapter.prepare("DELETE FROM monitors").run();
  await insertMonitor(backend.adapter, { id: "m", type: "push" });
  assert.equal((await check(backend, never)).status, 400);
});

both("a result for an address changed during the check is dropped", async (backend) => {
  await insertMonitor(backend.adapter, { ...PULL, failures_for_down: 1 });
  const { status, body } = await check(backend, async () => {
    const changed = await adminRequest(envFor(backend), "PATCH", "/api/v1/monitors/m", { url: "https://example.org/" });
    assert.equal(changed.status, 200);
    return new Response(null, { status: 503 });
  });
  assert.deepEqual([status, body.url, body.state, body.fail_count, body.results], [200, "https://example.org/", null, 0, []]);
});

/** A held request: the check waits until `release` gives its status. */
function held(): { fetch: FetchLike; asked: Promise<void>; release: (status: number) => void } {
  let release!: (status: number) => void;
  let ask!: () => void;
  const asked = new Promise<void>((resolve) => (ask = resolve));
  const status = new Promise<number>((resolve) => (release = resolve));
  return { fetch: async () => (ask(), new Response(null, { status: await status })), asked, release };
}

both("a scheduler's check and a requested one at the same time count as one, whichever starts or ends first", async (backend) => {
  for (const tickStartsFirst of [true, false]) {
    for (const tickEndsFirst of [true, false]) {
      await backend.adapter.prepare("DELETE FROM monitors").run();
      await backend.adapter.prepare("DELETE FROM scheduler_state").run();
      await insertMonitor(backend.adapter, PULL);
      const [ticks, asks] = [held(), held()];
      const starts = [() => runTick(backend.adapter, { limits: NODE_LIMITS, fetch: ticks.fetch }), () => check(backend, asks.fetch)];
      const order = tickStartsFirst ? [0, 1] : [1, 0];
      const running: Promise<unknown>[] = [];
      for (const i of order) {
        running[i] = starts[i]();
        await [ticks, asks][i].asked;
        await new Promise((resolve) => setTimeout(resolve, 3));
      }
      for (const i of tickEndsFirst ? [0, 1] : [1, 0]) {
        [ticks, asks][i].release(503);
        await running[i];
      }
      const row = await getMonitor(backend.adapter, "m");
      const label = `tick starts first ${tickStartsFirst}, ends first ${tickEndsFirst}`;
      assert.deepEqual([row.fail_count, row.state, JSON.parse(row.results).length], [1, null, tickStartsFirst === tickEndsFirst ? 2 : 1], label);
      assert.equal((await getAlerts(backend.adapter, "m")).length, 0, label);
    }
  }
});

both("of two checks at the same time the one that started later decides", async (backend) => {
  for (const laterEndsFirst of [true, false]) {
    await backend.adapter.prepare("DELETE FROM monitors").run();
    await insertMonitor(backend.adapter, { ...PULL, failures_for_down: 1 });
    const [earlier, later] = [held(), held()];
    const first = check(backend, earlier.fetch);
    await earlier.asked;
    await new Promise((resolve) => setTimeout(resolve, 3));
    const second = check(backend, later.fetch);
    await later.asked;
    if (laterEndsFirst) {
      later.release(200);
      await second;
    }
    earlier.release(503);
    await first;
    later.release(200);
    await second;
    const row = await getMonitor(backend.adapter, "m");
    assert.deepEqual([row.state, row.fail_count, JSON.parse(row.results).length], ["up", 0, laterEndsFirst ? 1 : 2]);
  }
});

both("a pause and resume does not make two overlapping failures count twice, and the check after it decides", async (backend) => {
  await insertMonitor(backend.adapter, PULL);
  const [asks, ticks, resumes] = [held(), held(), held()];
  const requested = check(backend, asks.fetch);
  await asks.asked;
  await new Promise((resolve) => setTimeout(resolve, 3));
  const tick = runTick(backend.adapter, { limits: NODE_LIMITS, fetch: ticks.fetch });
  await ticks.asked;
  asks.release(503);
  assert.equal((await requested).body.fail_count, 1);
  for (const action of ["pause", "resume"]) assert.equal((await adminRequest(envFor(backend), "POST", `/api/v1/monitors/m/${action}`)).status, 200);
  const resumed = check(backend, resumes.fetch);
  await resumes.asked;
  ticks.release(503);
  await tick;
  assert.equal((await getMonitor(backend.adapter, "m")).fail_count, 1);
  resumes.release(200);
  assert.deepEqual([(await resumed).body.state, (await getAlerts(backend.adapter, "m")).length], ["up", 0]);
});

/** Every order of these steps in which a step comes after the one it needs. */
function* orders(left: readonly string[], done: readonly string[] = []): Generator<readonly string[]> {
  if (left.length === 0) yield done;
  const needs: Record<string, string> = { start1: "start0", start2: "start1", end0: "start0", end1: "start1", end2: "start2", resume: "pause" };
  for (const step of left) if (!left.includes(needs[step])) yield* orders(left.filter((x) => x !== step), [...done, step]);
}

test("in every order of three checks and what can happen meanwhile, the last to start decides and no failure counts twice", async () => {
  const fresh = await insertMonitor(sqlite.adapter, PULL);
  const HOUR = 1_800_000_000_000;
  const outcomes = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => [n & 1, n & 2, n & 4].map((bit): MonitorState => (bit ? "down" : "up")));
  for (const meanwhile of [[], ["pause", "resume"], ["interval"], ["hour"], ["cannot tell"]]) {
    for (const order of orders(["start0", "end0", "start1", "end1", "start2", "end2", ...meanwhile])) {
      for (const failuresBefore of [0, 1, 2]) for (const outcome of outcomes) {
        let row = fresh;
        const run = (operation: MonitorOperation) => {
          const plan = planOperation(row, operation, { lastRunAt: HOUR });
          if (plan.kind === "write") row = { ...plan.write.row, results: JSON.stringify(plan.write.results) };
        };
        for (let i = 0; i < failuresBefore; i++) run({ kind: "pull", input: { status: "down", at: HOUR - 60_000 + i } });
        let at = HOUR - 10;
        const checks: PullResultInput[] = [];
        const counted: (PullResultInput & { end: number; stored: boolean })[] = [];
        for (const step of order) {
          at += 3;
          const n = Number(step.at(-1));
          if (step.startsWith("start")) checks[n] = { status: outcome[n], at, checkedKey: pullCheckKey(row), before: row };
          else if (step.startsWith("end")) {
            const [paused, rev] = [row.paused, row.rev];
            run({ kind: "pull", input: checks[n] });
            if (!paused) counted.push({ ...checks[n], end: at, stored: row.rev !== rev });
          } else if (step === "interval") run({ kind: "reschedule", interval_seconds: 86_400, grace_seconds: 0, at });
          else if (step === "hour") run({ kind: "evaluate", at });
          else if (step === "cannot tell") run({ kind: "no_result", at, message: "cannot tell", checkedKey: pullCheckKey(row) });
          else run({ kind: "set_paused", paused: step === "pause", at });
        }
        if (counted.length === 0) continue;
        const label = `${order.join(" ")}: ${outcome.join(" ")} after ${failuresBefore} failures`;
        const last = counted.reduce((a, b) => (b.at > a.at ? b : a));
        // "No data" clears the failures of a monitor that is not down.
        if (last.status === "up" || !meanwhile.includes("cannot tell")) assert.equal(row.fail_count > 0, last.status === "down", label);
        if (last.status === "up") assert.equal(row.state, "up", label);
        // One after the other counts each, overlapping counts once, since the last success that was stored.
        const success = Math.max(0, ...counted.filter((x) => x.stored && x.status === "up").map((x) => x.at));
        const failures = (stored: boolean) => {
          let [n, busyUntil] = [success > 0 ? 0 : failuresBefore, 0];
          for (const x of counted) if (x.status === "down" && x.at > success && x.at > busyUntil && (x.stored || !stored)) [n, busyUntil] = [n + 1, x.end];
          return n;
        };
        assert.ok(row.fail_count <= failures(false), `${label}: counted ${row.fail_count} failures`);
        if (last.status === "down" && !meanwhile.includes("cannot tell")) assert.ok(row.fail_count >= failures(true), `${label}: counted only ${row.fail_count} failures`);
      }
    }
  }
});

both("a scheduled failure written late does not hide the second of two failures one after the other", async (backend) => {
  await insertMonitor(backend.adapter, { ...PULL, interval_seconds: 86_400 });
  await insertMonitor(backend.adapter, { ...PULL, id: "slow", url: "https://slow.example.com/" });
  const [first, second, slow] = [held(), held(), held()];
  const requested = check(backend, first.fetch);
  await first.asked;
  await new Promise((resolve) => setTimeout(resolve, 3));
  const tick = runTick(backend.adapter, { limits: NODE_LIMITS, fetch: (input, init) => (String(input).includes("slow") ? slow.fetch : answer(503))(input, init) });
  await slow.asked;
  first.release(503);
  assert.equal((await requested).body.fail_count, 1);
  const again = check(backend, second.fetch);
  await second.asked;
  slow.release(200);
  await tick;
  second.release(503);
  assert.deepEqual([(await again).body.state, (await getAlerts(backend.adapter, "m")).map((x) => x.to_state)], ["down", ["down"]]);
});

both("an interval changed during a check does not cost it its result", async (backend) => {
  await insertMonitor(backend.adapter, { ...PULL, failures_for_down: 1 });
  assert.equal((await check(backend, answer(503))).body.state, "down");
  const { body } = await check(backend, async () => {
    assert.equal((await adminRequest(envFor(backend), "PATCH", "/api/v1/monitors/m", { interval_seconds: 86_400 })).status, 200);
    return new Response(null, { status: 200 });
  });
  assert.deepEqual([body.state, body.interval_seconds], ["up", 86_400]);
});

both("an hour closed during a check: the closed hour stays as it was, and the new state counts from then on", async (backend) => {
  const real = Date.now;
  const hour = (Math.floor(real() / 3_600_000) + 1) * 3_600_000;
  let now = hour - 24_000;
  Date.now = () => now;
  try {
    await insertMonitor(backend.adapter, { ...PULL, interval_seconds: 86_400, failures_for_down: 1 });
    assert.equal((await check(backend, answer(503))).body.state, "down");
    now = hour - 4000;
    const { body } = await check(backend, async () => {
      now = hour + 1000;
      await runTick(backend.adapter, { limits: NODE_LIMITS, fetch: never });
      now = hour + 2000;
      return new Response(null, { status: 200 });
    });
    assert.deepEqual([body.state, (body.results as { at: number }[]).map((r) => r.at)], ["up", [hour - 24_000, hour - 4000]]);
    const { up_since, own_at } = await getMonitor(backend.adapter, "m");
    const event = await backend.adapter.prepare("SELECT created_at FROM events WHERE monitor_id = 'm' AND to_state = 'up'").first<{ created_at: number }>();
    assert.deepEqual([own_at, up_since, event?.created_at], [hour - 4000, hour + 1000, hour + 1000]);
    await commitOperations(backend.adapter, [{ monitorId: "m", operation: { kind: "evaluate", at: hour + 3_600_000 } }], { lastRunAt: hour + 3_590_000 });
    const hours = await backend.adapter.prepare("SELECT up_ms, down_ms FROM rollup_hourly WHERE monitor_id = 'm' ORDER BY hour").all();
    assert.deepEqual(hours.results.map((r) => ({ ...r })), [{ up_ms: 0, down_ms: 24_000 }, { up_ms: 3_599_000, down_ms: 1000 }]);
  } finally {
    Date.now = real;
  }
});

both("no check during a maintenance window, also before a tick has paused the monitor", async (backend) => {
  await insertMonitor(backend.adapter, PULL);
  const window = await adminRequest(envFor(backend), "POST", "/api/v1/maintenance-windows", { name: "Works", monitor_ids: ["m"], mode: "once", starts_at: Date.now() - 60_000, ends_at: Date.now() + 3_600_000 });
  assert.equal(window.status, 201, await window.clone().text());
  await backend.adapter.prepare("UPDATE monitors SET paused = 0, pause_reason = NULL").run();
  assert.deepEqual([(await check(backend, never)).status, (await check(backend, never)).body.error], [409, "paused"]);
});

test("home routes: a check that cannot tell does not cost another one its result, whichever of the two was requested", async () => {
  const unreachable: FetchLike = async () => {
    throw new Error("ProxyError: destination_unavailable");
  };
  const routes = (fetch: FetchLike) => ({ homeRoutes: { routes: new Map([[HOME, fetch]]), check: unreachable } });
  const at = Date.now() - 600_000;
  for (const requested of ["cannot tell", "answers"]) {
    await d1.adapter.prepare("DELETE FROM monitors").run();
    await insertMonitor(d1.adapter, { ...PULL, url: `${HOME}/`, copied_from: "main", failures_for_down: 1, state: "down", own_state: "down", last_state: "down", own_at: at, evaluated_at: at, fail_count: 1 });
    const slow = held();
    const tick = (fetch: FetchLike) => runTick(d1.adapter, { limits: CLOUDFLARE_LIMITS, ...routes(fetch) });
    const ask = (fetch: FetchLike) => check(d1, never, routes(fetch), { SYNC_TOKEN });
    const answering = requested === "answers" ? ask(slow.fetch) : tick(slow.fetch);
    await slow.asked;
    await (requested === "answers" ? tick(unreachable) : ask(unreachable));
    slow.release(200);
    await answering;
    const { state, last_state } = await getMonitor(d1.adapter, "m");
    assert.deepEqual([state, last_state], ["up", "up"], `the requested check ${requested}`);
    assert.equal((await d1.adapter.prepare("SELECT to_state FROM events ORDER BY id DESC LIMIT 1").first<{ to_state: string }>())?.to_state, "up");
  }
});

test("home routes: a scheduled check that cannot tell does not erase a failure from a check that started later", async () => {
  await insertMonitor(d1.adapter, { ...PULL, url: `${HOME}/`, copied_from: "main" });
  const slow = held();
  const unreachable: FetchLike = async (...request) => {
    await slow.fetch(...request);
    throw new Error("ProxyError: destination_unavailable");
  };
  const tick = runTick(d1.adapter, { limits: CLOUDFLARE_LIMITS, homeRoutes: { routes: new Map([[HOME, unreachable]]), check: unreachable } });
  await slow.asked;
  await new Promise((resolve) => setTimeout(resolve, 3));
  await check(d1, never, { homeRoutes: { routes: new Map([[HOME, answer(503)]]), check: unreachable } }, { SYNC_TOKEN });
  slow.release(200);
  assert.equal((await tick).unclear, 1);
  const row = await getMonitor(d1.adapter, "m");
  assert.deepEqual([row.fail_count, row.own_message], [1, null]);
});

test("on D1 a check writes the monitor's row and nothing more", async () => {
  await insertMonitor(d1.adapter, PULL);
  await check(d1, answer(200));
  const recorder = recordingAdapter(d1.adapter);
  const { body } = await check({ ...d1, adapter: recorder.adapter }, answer(200));
  assert.equal((body.results as unknown[]).length, 2);
  assert.equal(recorder.rowsWritten(), 1);
});

test("private addresses stay refused on Cloudflare", async () => {
  await insertMonitor(d1.adapter, { ...PULL, url: "http://10.0.0.9/" });
  const { body } = await check(d1, never);
  assert.match((body.results as { message: string }[])[0].message, /^target refused/);
});

test("home routes: a dead tunnel gives no verdict, and a copied monitor whose route is gone makes no request", async () => {
  const unreachable: FetchLike = async () => {
    throw new Error("ProxyError: destination_unavailable");
  };
  await insertMonitor(d1.adapter, { ...PULL, url: `${HOME}/`, copied_from: "main", failures_for_down: 1 });
  const env = { SYNC_TOKEN };
  const down = await check(d1, never, { homeRoutes: { routes: new Map([[HOME, unreachable]]), check: unreachable } }, env);
  assert.deepEqual([down.status, down.body.state, down.body.own_message, down.body.results], [200, null, null, []]);
  const controller = new AbortController();
  const aborting: FetchLike = async () => {
    controller.abort();
    throw new Error("ProxyError: connection_refused"); // What a tunnel that works answers.
  };
  const row = await getMonitor(d1.adapter, "m");
  await checkNow(d1.adapter, row, { limits: CLOUDFLARE_LIMITS, homeRoutes: { routes: new Map([[HOME, unreachable]]), check: aborting }, signal: controller.signal, copyOn: true });
  assert.equal((await getMonitor(d1.adapter, "m")).rev, row.rev, "nothing is stored once the request was given up");
  // The check above remembered the route, though no tick has run.
  const gone = await check(d1, never, { limits: { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true } }, env);
  assert.deepEqual([gone.body.state, gone.body.results], [null, []]);
});
