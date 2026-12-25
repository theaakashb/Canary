import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import { createD1Backend, createSqliteBackend, recordingAdapter, resetBackend, type TestBackend } from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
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
  resetPublicStatusCache();
  for (const backend of [d1, sqlite]) await resetBackend(backend.adapter);
});

function both(name: string, fn: (env: ApiBindings) => Promise<void>): void {
  test(`d1: ${name}`, () => fn({ DB: d1.adapter, ADMIN_TOKEN, TARGET: "cloudflare" }));
  test(`sqlite: ${name}`, () => fn({ DB: sqlite.adapter, ADMIN_TOKEN, TARGET: "cloudflare" }));
}

interface Monitor {
  id: string;
  name: string;
  group: string | null;
  paused: boolean;
  paused_until: number | null;
  notify_type: string | null;
  notify_webhook_url_set: boolean;
}

async function call(env: ApiBindings, method: string, path: string, body?: unknown) {
  const response = await app.request(
    `https://canary.example/api/v1${path}`,
    {
      method,
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env,
  );
  const data = response.status === 204 ? null : await response.json();
  return { status: response.status, data: data as { monitors: Monitor[]; refused: { id: string; name: string | null; message: string }[]; id: string; message: string } };
}

async function create(env: ApiBindings, name: string, more: Record<string, unknown> = {}): Promise<string> {
  const made = await call(env, "POST", "/monitors", { name, type: "push", interval_seconds: 3600, ...more });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  return made.data.id;
}

const bulk = (env: ApiBindings, ids: string[], action: Record<string, unknown>) => call(env, "POST", "/monitors/bulk", { ids, ...action });
const byId = (monitors: Monitor[], id: string) => monitors.find((m) => m.id === id)!;

both("every action changes 50 monitors in at most 50 queries", async (env) => {
  const ids: string[] = [];
  for (let i = 0; i < 50; i += 1) ids.push(await create(env, `Watchdog ${i}`));
  const meter = recordingAdapter(env.DB!);
  const counted = { ...env, DB: meter.adapter };
  const actions = [
    { action: "pause", duration_seconds: 3600 },
    { action: "resume" },
    { action: "group", group: "Home" },
    { action: "alerts", alerts: { notify_type: "webhook", notify_webhook_url: "https://hooks.example/canary" } },
    { action: "alerts", alerts: { notify_type: null } },
    { action: "delete" },
  ];
  for (const action of actions) {
    meter.reset();
    const done = await bulk(counted, ids, action);
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.deepEqual(done.data.refused, [], action.action);
    const queries = meter.readCount() + meter.batchCount();
    assert.ok(queries <= 50, `${action.action}: ${queries} queries`);
    if (action.action === "pause") assert.ok(done.data.monitors.every((m) => m.paused && m.paused_until !== null));
    if (action.action === "resume") assert.ok(done.data.monitors.every((m) => !m.paused));
    if (action.action === "group") assert.ok(done.data.monitors.every((m) => m.group === "Home"));
    if (action.action === "delete") assert.deepEqual(done.data.monitors, []);
  }
});

both("only the chosen monitors change, and an unknown id is named", async (env) => {
  const a = await create(env, "A", { group: "Web" });
  const b = await create(env, "B");
  const done = await bulk(env, [b, "nope"], { action: "group", group: "web" });
  assert.equal(byId(done.data.monitors, b).group, "Web", "takes the spelling of a group outside the selection");
  assert.deepEqual(done.data.refused, [{ id: "nope", name: null, message: "This monitor no longer exists." }]);
  const deleted = await bulk(env, [a], { action: "delete" });
  assert.deepEqual(deleted.data.monitors.map((m) => m.id), [b]);
});

both("a timed pause leaves an open-ended pause as it is", async (env) => {
  const a = await create(env, "A");
  const b = await create(env, "B");
  await bulk(env, [a], { action: "pause" });
  const done = await bulk(env, [a, b], { action: "pause", duration_seconds: 60 });
  assert.equal(byId(done.data.monitors, a).paused_until, null);
  assert.notEqual(byId(done.data.monitors, b).paused_until, null);
  assert.deepEqual(done.data.refused.map((r) => r.id), [a]);
});

both("over the budget, resume refuses every monitor that needs a new place and resumes the rest", async (env) => {
  const web = (name: string) => create(env, name, { type: "pull", url: "https://example.com/", interval_seconds: 60 });
  const open: string[] = [];
  for (let i = 0; i < 2; i += 1) open.push(await web(`Open ${i}`));
  const timed = await web("Timed");
  await bulk(env, open, { action: "pause" });
  await bulk(env, [timed], { action: "pause", duration_seconds: 3600 });
  for (let i = 0; i < 38; i += 1) await web(`Busy ${i}`);
  // 39 of the 40 places are taken: one of the two would fit, so both are refused.
  const done = await bulk(env, [...open, timed], { action: "resume" });
  assert.deepEqual(done.data.refused.map((r) => r.name), ["Open 0", "Open 1"]);
  assert.match(done.data.refused[0].message, /at most 40/);
  assert.equal(byId(done.data.monitors, timed).paused, false);
  assert.ok(open.every((id) => byId(done.data.monitors, id).paused));
});

both("alert settings are checked for each monitor", async (env) => {
  const a = await create(env, "A");
  const b = await create(env, "B", { notify_type: "webhook", notify_webhook_url: "https://hooks.example/b" });
  const done = await bulk(env, [a, b], { action: "alerts", alerts: { notify_type: "webhook" } });
  assert.deepEqual(done.data.refused.map((r) => r.name), ["A"]);
  assert.equal(byId(done.data.monitors, a).notify_type, null);
  assert.equal(byId(done.data.monitors, b).notify_webhook_url_set, true);

  const local = await bulk(env, [a, b], { action: "alerts", alerts: { notify_type: "webhook", notify_webhook_url: "http://127.0.0.1/x" } });
  assert.equal(local.data.refused.length, 2);
  assert.equal(byId(local.data.monitors, a).notify_type, null);
});

both("a malformed request changes nothing", async (env) => {
  const a = await create(env, "A");
  const bad = [
    { ids: [], action: "delete" },
    { ids: "all", action: "delete" },
    { ids: [a, 3], action: "delete" },
    { ids: Array.from({ length: 501 }, (_, i) => `m${i}`), action: "delete" },
    { ids: [a], action: "nuke" },
    { ids: [a], action: "constructor" },
    { ids: [a], action: "delete", group: "x" },
    { ids: [a], action: "pause", duration_seconds: -1 },
    { ids: [a], action: "group" },
    { ids: [a], action: "alerts", alerts: { notify_type: null, name: "x" } },
  ];
  for (const body of bad) assert.equal((await call(env, "POST", "/monitors/bulk", body)).status, 400, JSON.stringify(body).slice(0, 80));
  assert.equal((await call(env, "GET", "/monitors")).data.monitors.length, 1);
});

both("copied monitors are refused while the copy is on", async (env) => {
  const a = await create(env, "A");
  await env.DB!.prepare("UPDATE monitors SET copied_from = 'main' WHERE id = ?").bind(a).run();
  const done = await bulk({ ...env, SYNC_TOKEN: "s".repeat(32) }, [a], { action: "delete" });
  assert.equal(done.data.refused.length, 1);
  assert.equal(done.data.monitors.length, 1);
});
