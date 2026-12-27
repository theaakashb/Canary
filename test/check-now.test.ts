// A check on request: the same check as the scheduler's, without the wait for its next tick.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import { commitOperations } from "../src/state/engine.ts";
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
      assert.deepEqual([row.fail_count, row.state, JSON.parse(row.results).length], [1, null, 1], label);
      assert.equal((await getAlerts(backend.adapter, "m")).length, 0, label);
    }
  }
});

both("a check from before a pause is dropped, also when nothing was checked since", async (backend) => {
  await insertMonitor(backend.adapter, { ...PULL, failures_for_down: 1 });
  await check(backend, answer(200));
  const old = held();
  const running = check(backend, old.fetch);
  await old.asked;
  await new Promise((resolve) => setTimeout(resolve, 3));
  for (const action of ["pause", "resume"]) assert.equal((await adminRequest(envFor(backend), "POST", `/api/v1/monitors/m/${action}`)).status, 200);
  old.release(503);
  const { body } = await running;
  assert.deepEqual([body.state, body.fail_count, (body.results as unknown[]).length], ["up", 0, 1]);
  assert.equal((await getAlerts(backend.adapter, "m")).filter((a) => a.to_state === "down").length, 0);
});

both("an hour closed during a check: the result counts from then on, and the closed hour stays as it was", async (backend) => {
  const real = Date.now;
  const hour = (Math.floor(real() / 3_600_000) + 1) * 3_600_000;
  let now = hour - 24_000;
  Date.now = () => now;
  try {
    await insertMonitor(backend.adapter, { ...PULL, interval_seconds: 86_400, failures_for_down: 1 });
    assert.equal((await check(backend, answer(200))).body.state, "up");
    now = hour - 4000;
    assert.equal((await adminRequest(envFor(backend), "PATCH", "/api/v1/monitors/m", { url: "https://example.org/" })).status, 200);
    now += 5;
    const { body } = await check(backend, async () => {
      now = hour + 1000;
      await runTick(backend.adapter, { limits: NODE_LIMITS, fetch: never });
      now = hour + 2000;
      return new Response(null, { status: 503 });
    });
    assert.deepEqual([body.state, (body.results as { at: number }[]).map((r) => r.at)], ["down", [hour - 24_000, hour + 1000]]);
    now = hour + 11_000;
    await commitOperations(backend.adapter, [{ monitorId: "m", operation: { kind: "evaluate", at: hour + 3_600_000 } }], { lastRunAt: hour + 3_590_000 });
    const hours = await backend.adapter.prepare("SELECT up_ms, down_ms FROM rollup_hourly WHERE monitor_id = 'm' ORDER BY hour").all();
    assert.deepEqual(hours.results.map((r) => ({ ...r })), [{ up_ms: 24_000, down_ms: 0 }, { up_ms: 1000, down_ms: 3_599_000 }]);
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

test("a requested check that cannot tell does not cost a scheduled one its result", async () => {
  const at = Date.now() - 120_000;
  await insertMonitor(d1.adapter, { ...PULL, url: `${HOME}/`, copied_from: "main", failures_for_down: 1, state: "down", own_state: "down", own_at: at, evaluated_at: at, fail_count: 1 });
  const ticks = held();
  const unreachable: FetchLike = async () => {
    throw new Error("ProxyError: destination_unavailable");
  };
  const tick = runTick(d1.adapter, { limits: CLOUDFLARE_LIMITS, homeRoutes: { routes: new Map([[HOME, ticks.fetch]]), check: unreachable } });
  await ticks.asked;
  await check(d1, never, { homeRoutes: { routes: new Map([[HOME, unreachable]]), check: unreachable } }, { SYNC_TOKEN });
  ticks.release(200);
  await tick;
  assert.equal((await getMonitor(d1.adapter, "m")).state, "up");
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
