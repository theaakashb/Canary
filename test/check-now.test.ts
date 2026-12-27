// A check on request: the same check as the scheduler's, without the wait for its next tick.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import { HOME_UNREACHABLE, ROUTE_GONE, type FetchLike } from "../src/scheduler/http-check.ts";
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
  await runTick(backend.adapter, { limits: NODE_LIMITS, fetch: never });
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
  await insertMonitor(backend.adapter, PULL);
  const { status, body } = await check(backend, async () => {
    const changed = await adminRequest(envFor(backend), "PATCH", "/api/v1/monitors/m", { url: "https://example.org/" });
    assert.equal(changed.status, 200);
    return new Response(null, { status: 503 });
  });
  assert.deepEqual([status, body.url, body.state, body.fail_count, body.results], [200, "https://example.org/", null, 0, []]);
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
  assert.deepEqual([down.status, down.body.state, down.body.own_message], [200, null, HOME_UNREACHABLE]);
  // The check above remembered the route, though no tick has run.
  const gone = await check(d1, never, { limits: { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true } }, env);
  assert.deepEqual([gone.body.state, gone.body.own_message], [null, ROUTE_GONE]);
});
