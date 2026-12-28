// A check on request: the same check as the scheduler's, without the wait for its next tick.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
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
  const { monitor, result, error } = (await response.json()) as { monitor?: Record<string, unknown>; result?: { status: string; message: string } | null; error?: string };
  return { status: response.status, error, result: result && [result.status, result.message], monitor };
}
const answer = (status: number): FetchLike => async () => new Response(null, { status });
const never: FetchLike = async () => assert.fail("no request may be made");

both("a new monitor has its first result in the answer, and is next due one interval later", async (backend) => {
  await insertMonitor(backend.adapter, PULL);
  const { status, result, monitor } = await check(backend, answer(200));
  assert.deepEqual([status, result?.[0], monitor?.state, (monitor?.results as unknown[]).length], [200, "up", "up", 1]);
  const row = await getMonitor(backend.adapter, "m");
  assert.equal(monitor?.rev, row.rev, "the page compares it");
  assert.equal(isCheckDue(row, row.own_at! + 40_000, NODE_LIMITS), false);
  assert.equal(isCheckDue(row, row.own_at! + 60_000, NODE_LIMITS), true);
  await runTick(backend.adapter, { limits: NODE_LIMITS, fetch: answer(503) });
  assert.equal((await getMonitor(backend.adapter, "m")).fail_count, 0, "a tick right after it checks nothing");
});

both("a failure is said and stored nowhere, so only the scheduler can make a monitor down", async (backend) => {
  const limits = backend.name === "d1" ? CLOUDFLARE_LIMITS : NODE_LIMITS;
  await insertMonitor(backend.adapter, { ...PULL, failures_for_down: 1 });
  const before = await getMonitor(backend.adapter, "m");
  for (let i = 0; i < 3; i++) assert.deepEqual((await check(backend, answer(503))).result, ["down", "HTTP 503, expected 2xx"]);
  assert.deepEqual(await getMonitor(backend.adapter, "m"), before);
  assert.equal(isCheckDue(before, Date.now(), limits), true, "the scheduled check is still due");
  await runTick(backend.adapter, { limits, fetch: answer(503) });
  assert.equal((await getMonitor(backend.adapter, "m")).state, "down");
});

both("an answer brings a monitor back up, clears its failures and stores the alert for the next tick", async (backend) => {
  const at = Date.now() - 600_000;
  await insertMonitor(backend.adapter, { ...PULL, state: "down", own_state: "down", last_state: "down", own_at: at, evaluated_at: at, fail_count: 4 });
  const { monitor } = await check(backend, answer(200));
  assert.deepEqual([monitor?.state, monitor?.fail_count], ["up", 0]);
  assert.deepEqual((await getAlerts(backend.adapter, "m")).map((a) => a.to_state), ["up"]);
});

both("only an unpaused web or port monitor can be checked, by an admin, where checks can run", async (backend) => {
  assert.equal((await check(backend, never)).status, 404);
  await insertMonitor(backend.adapter, { ...PULL, paused: 1 });
  assert.deepEqual([(await check(backend, never)).status, (await check(backend, never)).error], [409, "paused"]);
  await backend.adapter.prepare("UPDATE monitors SET paused = 0 WHERE id = 'm'").run();
  assert.equal((await check(backend, never, {}, { CHECK_TOOLS: undefined })).status, 503);
  const anonymous = new Request("https://canary.example/api/v1/monitors/m/check", { method: "POST" });
  assert.equal((await app.fetch(anonymous, envFor(backend, { ADMIN_TOKEN }))).status, 401);
  await backend.adapter.prepare("DELETE FROM monitors").run();
  await insertMonitor(backend.adapter, { id: "m", type: "push" });
  assert.equal((await check(backend, never)).status, 400);
});

/** A held request: the check waits until `release` gives its status. */
function held(): { fetch: FetchLike; asked: Promise<void>; release: (status: number) => void } {
  let release!: (status: number) => void;
  let ask!: () => void;
  const asked = new Promise<void>((resolve) => (ask = resolve));
  const status = new Promise<number>((resolve) => (release = resolve));
  return { fetch: async () => (ask(), new Response(null, { status: await status })), asked, release };
}

const wait = () => new Promise((resolve) => setTimeout(resolve, 3));

both("whatever changes the monitor during the check wins: an edit, a pause, a scheduled result", async (backend) => {
  const changes = {
    edit: () => adminRequest(envFor(backend), "PATCH", "/api/v1/monitors/m", { url: "https://example.org/" }),
    pause: () => adminRequest(envFor(backend), "POST", "/api/v1/monitors/m/pause"),
    tick: () => runTick(backend.adapter, { limits: NODE_LIMITS, fetch: answer(503) }),
  };
  for (const [name, change] of Object.entries(changes)) for (const status of [200, 503]) {
    await backend.adapter.prepare("DELETE FROM monitors").run();
    await backend.adapter.prepare("DELETE FROM scheduler_state").run();
    await insertMonitor(backend.adapter, { ...PULL, failures_for_down: 1 });
    let changed: unknown;
    const { result, monitor } = await check(backend, async () => {
      await wait();
      await change();
      changed = await getMonitor(backend.adapter, "m");
      return new Response(null, { status });
    });
    assert.equal(result, null, `${name}: the result is not about the monitor in the answer`);
    assert.deepEqual(await getMonitor(backend.adapter, "m"), changed, name);
    assert.equal(monitor?.state, name === "tick" ? "down" : null, name);
  }
});

both("a scheduled check that started before an answer on request does not undo it, one that started after it counts", async (backend) => {
  for (const tickFirst of [true, false]) {
    await backend.adapter.prepare("DELETE FROM monitors").run();
    await backend.adapter.prepare("DELETE FROM scheduler_state").run();
    await insertMonitor(backend.adapter, { ...PULL, failures_for_down: 1 });
    const [ticks, asks] = [held(), held()];
    const running: Promise<unknown>[] = [];
    for (const step of tickFirst ? ["tick", "ask"] : ["ask", "tick"]) {
      if (step === "tick") running[0] = runTick(backend.adapter, { limits: NODE_LIMITS, fetch: ticks.fetch });
      else running[1] = check(backend, asks.fetch);
      await (step === "tick" ? ticks : asks).asked;
      await wait();
    }
    asks.release(200);
    await running[1];
    assert.equal((await getMonitor(backend.adapter, "m")).state, "up");
    ticks.release(503);
    await running[0];
    assert.equal((await getMonitor(backend.adapter, "m")).state, tickFirst ? "up" : "down");
  }
});

both("no check during a maintenance window, also before a tick has paused the monitor", async (backend) => {
  await insertMonitor(backend.adapter, PULL);
  const window = await adminRequest(envFor(backend), "POST", "/api/v1/maintenance-windows", { name: "Works", monitor_ids: ["m"], mode: "once", starts_at: Date.now() - 60_000, ends_at: Date.now() + 3_600_000 });
  assert.equal(window.status, 201, await window.clone().text());
  await backend.adapter.prepare("UPDATE monitors SET paused = 0, pause_reason = NULL").run();
  assert.deepEqual([(await check(backend, never)).status, (await check(backend, never)).error], [409, "paused"]);
});

test("on D1 a check writes the monitor's row and nothing more", async () => {
  await insertMonitor(d1.adapter, PULL);
  await check(d1, answer(200));
  const recorder = recordingAdapter(d1.adapter);
  const { monitor } = await check({ ...d1, adapter: recorder.adapter }, answer(200));
  assert.equal((monitor?.results as unknown[]).length, 2);
  assert.equal(recorder.rowsWritten(), 1);
  await check({ ...d1, adapter: recorder.adapter }, answer(503));
  assert.equal(recorder.rowsWritten(), 1, "a failure writes nothing");
});

test("private addresses stay refused on Cloudflare", async () => {
  await insertMonitor(d1.adapter, { ...PULL, url: "http://10.0.0.9/" });
  const { result } = await check(d1, never);
  assert.match(result?.[1] ?? "", /^target refused/);
});

test("home routes: a dead tunnel gives no verdict, and a copied monitor whose route is gone makes no request", async () => {
  const unreachable: FetchLike = async () => {
    throw new Error("ProxyError: destination_unavailable");
  };
  await insertMonitor(d1.adapter, { ...PULL, url: `${HOME}/`, copied_from: "main", failures_for_down: 1 });
  const env = { SYNC_TOKEN };
  const down = await check(d1, never, { homeRoutes: { routes: new Map([[HOME, unreachable]]), check: unreachable } }, env);
  assert.deepEqual([down.status, down.result, down.monitor?.state], [200, null, null]);
  // The check above remembered the route, though no tick has run.
  const gone = await check(d1, never, { limits: { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true } }, env);
  assert.equal(gone.result, null);
});
