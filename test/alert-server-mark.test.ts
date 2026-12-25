// A token typed in a form that was left open is refused once the alerts go to another server.

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { bindToken } from "../src/alerts/address.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { app } from "../src/app.ts";
import { apiProblem, buildBody, formFrom, type FormValues } from "../src/client/lib/form.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { createD1Backend, createSqliteBackend, getMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const A = "https://a.example";
const B = "https://b.example";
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
  for (const backend of [d1, sqlite]) await resetBackend(backend.adapter);
});

function both(name: string, fn: (env: ApiBindings & { DB: TestBackend["adapter"] }) => Promise<void>): void {
  test(`${name} [d1]`, () => fn({ DB: d1.adapter, ADMIN_TOKEN, TARGET: "cloudflare" }));
  test(`${name} [sqlite]`, () => fn({ DB: sqlite.adapter, ADMIN_TOKEN, TARGET: "node" }));
}

/** Runs `meanwhile` once at the budget read, which is after the row was checked and before it is written. */
function editedMeanwhile(adapter: DbAdapter, meanwhile: () => Promise<void>): { adapter: DbAdapter; triggered(): boolean } {
  let fired = false;
  return {
    triggered: () => fired,
    adapter: {
      batch: (statements) => adapter.batch(statements),
      prepare(query) {
        const statement = adapter.prepare(query);
        if (fired || !query.startsWith("SELECT id, type, interval_seconds, follow_redirects")) return statement;
        return {
          bind: (...values) => statement.bind(...values),
          first: ((column?: string) => (column === undefined ? statement.first() : statement.first(column))) as typeof statement.first,
          run: () => statement.run(),
          async all<T>() {
            fired = true;
            await meanwhile();
            return statement.all<T>();
          },
        };
      },
    },
  };
}

async function call(env: ApiBindings, method: string, path: string, body?: unknown) {
  const response = await app.request(
    `https://canary.example/api/v1/monitors${path}`,
    { method, headers: { Authorization: `Bearer ${ADMIN_TOKEN}` }, body: body === undefined ? undefined : JSON.stringify(body) },
    env,
  );
  return { status: response.status, json: (await response.json()) as ApiMonitor & { message: string } };
}

const SERVICES = [
  { type: "ntfy", path: "/topic", field: "notify_ntfy_token", typed: { ntfyToken: "tk_typed" } },
  { type: "gotify", path: "", field: "notify_gotify_token", typed: { gotifyToken: "tk_typed" } },
] as const;

/** What a form that opened with `opened` sends, even after the page refreshed the monitor to `now`. */
function formBody(opened: ApiMonitor, change: Partial<FormValues>, now = opened): Record<string, unknown> {
  const initial = formFrom(opened);
  const built = buildBody({ ...initial, ...change }, { existing: now, initial, serverMark: opened.notify_server_mark, groups: true });
  assert.ok("body" in built, JSON.stringify(built));
  return built.body;
}

for (const { type, path, field, typed } of SERVICES) {
  const create = async (env: ApiBindings) => {
    const made = await call(env, "POST", "", { name: "N", type: "push", interval_seconds: 3600, notify_type: type, notify_webhook_url: A + path, [field]: "tk_first" });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    return made.json;
  };
  const move = (env: ApiBindings, id: string) => call(env, "PATCH", `/${id}`, { notify_webhook_url: B + path, [field]: "tk_second" });

  both(`${type}: a token from an open form is refused after the address moved to another server`, async (env) => {
    const opened = await create(env);
    const same = await call(env, "PATCH", `/${opened.id}`, formBody(opened, typed));
    assert.equal(same.status, 200, "the server is still the one the form opened with");
    // Another path on the same server is no reason to refuse.
    assert.equal((await call(env, "PATCH", `/${opened.id}`, { notify_webhook_url: `${A}/other` })).status, 200);
    assert.equal((await call(env, "PATCH", `/${opened.id}`, formBody(opened, typed))).status, 200);

    const moved = await move(env, opened.id);
    assert.equal(moved.status, 200);
    const refused = await call(env, "PATCH", `/${opened.id}`, { ...formBody(opened, typed, moved.json), name: "Renamed" });
    assert.equal(refused.status, 400);
    assert.match(apiProblem("invalid_request", refused.json.message, "push").text, /^The alert server was changed.*type both/);
    const row = await getMonitor(env.DB, opened.id);
    assert.deepEqual([row.notify_ntfy_token, row.name], [bindToken(B, "tk_second"), "N"], "nothing changed");

    // With the address typed too, the token has its server, so the form's mark is not needed.
    assert.equal((await call(env, "PATCH", `/${opened.id}`, formBody(opened, { ...typed, hook: A + path }, moved.json))).status, 200);
    assert.equal((await getMonitor(env.DB, opened.id)).notify_ntfy_token, bindToken(A, "tk_typed"));
    // Left out, the API works as before.
    await move(env, opened.id);
    assert.equal((await call(env, "PATCH", `/${opened.id}`, { [field]: "tk_script" })).status, 200);
    assert.equal((await getMonitor(env.DB, opened.id)).notify_ntfy_token, bindToken(B, "tk_script"));
  });

  both(`${type}: a move between the check and the write is caught`, async (env) => {
    const opened = await create(env);
    for (const extra of [{}, { interval_seconds: 7200 }]) {
      const racing = editedMeanwhile(env.DB, async () => {
        assert.equal((await move(env, opened.id)).status, 200);
      });
      const refused = await call({ ...env, DB: racing.adapter }, "PATCH", `/${opened.id}`, { ...formBody(opened, typed), ...extra });
      assert.ok(racing.triggered());
      assert.equal(refused.status, 400);
      assert.equal((await getMonitor(env.DB, opened.id)).notify_ntfy_token, bindToken(B, "tk_second"));
      await call(env, "PATCH", `/${opened.id}`, { notify_webhook_url: A + path, [field]: "tk_first" });
    }
  });

  both(`${type}: a form that opened on another channel cannot give its token to a server set since`, async (env) => {
    const opened = (await call(env, "POST", "", { name: "N", type: "push", interval_seconds: 3600 })).json;
    assert.equal(opened.notify_server_mark, null);
    const moved = await call(env, "PATCH", `/${opened.id}`, { notify_type: type, notify_webhook_url: B + path, [field]: "tk_second" });
    const refused = await call(env, "PATCH", `/${opened.id}`, formBody(opened, { channel: type, ...typed }, moved.json));
    assert.equal(refused.status, 400);
    assert.match(refused.json.message, /^secrets_server_mark/);
  });
}

both("removing the saved token works after the address moved, also between the check and the write", async (env) => {
  const made = await call(env, "POST", "", { name: "N", type: "push", interval_seconds: 3600, notify_type: "ntfy", notify_webhook_url: `${A}/topic`, notify_ntfy_token: "tk_first" });
  const opened = made.json;
  const move = () => call(env, "PATCH", `/${opened.id}`, { notify_webhook_url: `${B}/topic`, notify_ntfy_token: "tk_second" });
  const moved = await move();
  const body = formBody(opened, { dropToken: true }, moved.json);
  assert.deepEqual(body, { notify_ntfy_token: null });
  assert.equal((await call(env, "PATCH", `/${opened.id}`, body)).status, 200);
  const row = await getMonitor(env.DB, opened.id);
  assert.deepEqual([row.notify_ntfy_token, row.notify_webhook_url], [null, `${B}/topic`]);

  const racing = editedMeanwhile(env.DB, async () => void (await move()));
  assert.equal((await call({ ...env, DB: racing.adapter }, "PATCH", `/${opened.id}`, { ...body, interval_seconds: 7200 })).status, 200);
  assert.ok(racing.triggered());
  assert.equal((await getMonitor(env.DB, opened.id)).notify_ntfy_token, null);
});

both("the mark names no server, differs between monitors, and is only for PATCH", async (env) => {
  const body = { name: "N", type: "push", interval_seconds: 3600, notify_type: "ntfy", notify_webhook_url: `${A}/topic` };
  const one = (await call(env, "POST", "", body)).json;
  const two = (await call(env, "POST", "", body)).json;
  assert.match(one.notify_server_mark ?? "", /^[\w-]{43}$/);
  assert.notEqual(one.notify_server_mark, two.notify_server_mark);
  assert.ok(!JSON.stringify(one).includes("a.example"));
  assert.equal((await call(env, "GET", `/${one.id}`)).json.notify_server_mark, one.notify_server_mark, "the same on every read");
  assert.equal((await call(env, "POST", "", { ...body, secrets_server_mark: null })).status, 400);
  const hook = (await call(env, "POST", "", { ...body, notify_type: "webhook" })).json;
  assert.equal(hook.notify_server_mark, null);
});
