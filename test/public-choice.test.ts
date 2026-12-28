// Which monitors the public page shows, and the page's title. A hidden monitor
// leaves no trace in any answer without a sign-in, also right after it is
// hidden, and a settings copy never makes one public on the backup.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import { PublicStatusCache, SNAPSHOT_KEY, resetPublicStatusCache } from "../src/api/public-cache.ts";
import { setVisibility } from "../src/api/settings.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import { buildBody, emptyForm, formFrom } from "../src/client/lib/form.ts";
import { readPublicAnswer } from "../src/client/lib/public-status.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { DbAdapter, DbStatement } from "../src/db/types.ts";
import { TITLE_MAX_LENGTH } from "../src/public-title.ts";
import { HIDDEN_LEFT_OUT_HEADER, prepareSync, runPreparedSync } from "../src/sync/client.ts";
import { readSyncOut } from "../src/sync/state.ts";
import { adminRequest, envFor, resetBothAndCaches } from "./helpers/api.ts";
import { bothBackends as both, d1, getMonitor, insertMonitor, sqlite, useBackends, type TestBackend } from "./helpers/backends.ts";

useBackends();
beforeEach(resetBothAndCaches);

const SECRET = "Secret - Example";
const HIDDEN = { id: "hidden", name: SECRET, state: "down", own_message: "secret message", created_at: 1, on_public_page: 0,
  subchecks: JSON.stringify([{ name: "secret-disk", state: "down", message: "secret full", updated_at: 1, ttl_seconds: null, expires_at: null }]) } as const;

const anonymous = (backend: TestBackend, path: string, method = "GET") =>
  Promise.resolve(app.fetch(new Request(`https://canary.example${path}`, { method }), envFor(backend)));
const patch = async (backend: TestBackend, path: string, body: unknown, method = "PATCH") => {
  const response = await adminRequest(envFor(backend), method, `/api/v1${path}`, body);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, unknown>;
};
const forget = () => {
  resetPublicStatusCache();
  resetVisibilityCache();
};
const names = async (backend: TestBackend) =>
  ((await (await anonymous(backend, "/api/status")).json()) as { monitors: { name: string }[] }).monitors.map((m) => m.name);

/** Everything a visitor can learn from an answer, without the time it was built. */
async function seen(response: Response) {
  const body = (await response.text()).replace(/"updated_at":\d+/, '"updated_at":0');
  const headers = [...response.headers].map(([name, value]) => [name, value.replace(/max-age=\d+/, "max-age=N")]);
  return { status: response.status, headers, body };
}

both("every answer without a sign-in is the same as if the hidden monitor did not exist", async (backend) => {
  const now = Date.now();
  await insertMonitor(backend.adapter, { id: "shown", name: "Website - Example", state: "up", created_at: 2 });
  const look = async () => {
    const answers: Record<string, unknown> = {};
    for (const level of ["off", "status", "details"] as const) {
      await backend.adapter.prepare("DELETE FROM settings").run();
      await setVisibility(backend.adapter, level);
      forget();
      // Twice: from a new answer, then from the stored one.
      for (const round of ["built", "stored"]) {
        for (const path of ["/api/status", "/api/status?id=hidden", "/api/badge/hidden.svg", "/api/badge/shown.svg", "/api/health", "/api/v1/monitors", "/api/v1/monitors/hidden", "/api/v1/maintenance-windows", "/api/push/hidden"]) {
          answers[`${level} ${round} ${path}`] = await seen(await anonymous(backend, path));
        }
      }
    }
    return answers;
  };
  const without = await look();
  await insertMonitor(backend.adapter, HIDDEN);
  await backend.adapter
    .prepare("INSERT INTO maintenance_windows (id, name, monitor_ids, mode, starts_at, ends_at, created_at, updated_at) VALUES ('w', 'Secret window', '[\"hidden\"]', 'once', ?, ?, 0, 0)")
    .bind(now - 60_000, now + 3_600_000)
    .run();
  const withHidden = await look();
  assert.deepEqual(withHidden, without);
  assert.doesNotMatch(JSON.stringify(withHidden), /secret/i);
  assert.deepEqual(withHidden["status built /api/badge/hidden.svg"], await seen(await anonymous(backend, "/api/badge/no-such-monitor.svg")));
  assert.equal((withHidden["status built /api/badge/shown.svg"] as { status: number }).status, 200);
});

for (const [how, hide] of [
  ["one monitor", (b: TestBackend) => patch(b, "/monitors/hidden", { on_public_page: false })],
  ["one monitor with a new interval", (b: TestBackend) => patch(b, "/monitors/hidden", { on_public_page: false, interval_seconds: 120 })],
  ["several at once", (b: TestBackend) => patch(b, "/monitors/bulk", { action: "public", ids: ["hidden"], on_public_page: false }, "POST")],
] as const) {
  both(`hiding ${how} holds for the next request, also while the stored answer is still served`, async (backend) => {
    const db = backend.adapter;
    await insertMonitor(db, { id: "a", name: "First - Example", state: "up", created_at: 1 });
    await insertMonitor(db, { ...HIDDEN, on_public_page: 1, created_at: 2 });
    await insertMonitor(db, { id: "c", name: "Third - Example", state: "up", created_at: 3 });
    await patch(backend, "/settings", { visibility: "details", public_refresh_seconds: 900 });
    assert.deepEqual(await names(backend), ["First - Example", SECRET, "Third - Example"], "shown unless switched off");
    assert.equal((await anonymous(backend, "/api/badge/hidden.svg")).status, 200);

    await hide(backend);
    // Another request has just claimed the rebuild, so this one gets the stored answer.
    await db.prepare("UPDATE settings SET value = json_set(value, '$.claimed_at', ?, '$.dirty', 0) WHERE key = ?").bind(Date.now(), SNAPSHOT_KEY).run();
    const raw = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(SNAPSHOT_KEY).first<{ value: string }>();
    assert.doesNotMatch(raw!.value, /secret/i);
    assert.deepEqual(await names(backend), ["First - Example", "Third - Example"]);
    const badge = await seen(await anonymous(backend, "/api/badge/hidden.svg"));
    assert.deepEqual(badge, await seen(await anonymous(backend, "/api/badge/no-such-monitor.svg")));
    assert.equal(badge.status, 404);

    await patch(backend, "/monitors/bulk", { action: "public", ids: ["hidden"], on_public_page: true }, "POST");
    await db.prepare("UPDATE settings SET value = json_set(value, '$.claimed_at', 0) WHERE key = ?").bind(SNAPSHOT_KEY).run();
    forget();
    assert.deepEqual(await names(backend), ["First - Example", SECRET, "Third - Example"], "back in its place");
  });
}

both("a monitor hidden while another request rebuilds does not come back with that rebuild", async (backend) => {
  await insertMonitor(backend.adapter, { ...HIDDEN, on_public_page: 1 });
  await setVisibility(backend.adapter, "status");
  let hidden = false;
  const wrap = (statement: DbStatement): DbStatement => ({
    ...statement,
    bind: (...values) => wrap(statement.bind(...values)),
    first: (() => statement.first()) as DbStatement["first"],
    run: (() => statement.run()) as DbStatement["run"],
    all: (async () => {
      const rows = await statement.all();
      if (!hidden) await patch(backend, "/monitors/hidden", { on_public_page: false });
      hidden = true;
      return rows;
    }) as DbStatement["all"],
  });
  const slow: DbAdapter = {
    prepare: (sql) => (sql.includes("own_message, subchecks") ? wrap(backend.adapter.prepare(sql)) : backend.adapter.prepare(sql)),
    batch: (statements) => backend.adapter.batch(statements),
  };
  await new PublicStatusCache().get(slow, { sharePending: false });
  assert.ok(hidden, "hidden after the rebuild read the monitors");
  const other = await new PublicStatusCache().badge(backend.adapter);
  assert.deepEqual(other.kind === "ok" ? other.monitors : other.kind, []);
  assert.deepEqual(await names(backend), []);
});

both("an answer stored by the previous version is cleaned before it is used", async (backend) => {
  const db = backend.adapter;
  await insertMonitor(db, { id: "a", name: "First - Example", state: "up" });
  await insertMonitor(db, { ...HIDDEN, on_public_page: 1 });
  await setVisibility(db, "status");
  await names(backend);
  // What that version leaves: every monitor, no `choice`, and still fresh.
  await db.prepare("UPDATE monitors SET on_public_page = 0 WHERE id = 'hidden'").run();
  await db.prepare("UPDATE settings SET value = json_remove(value, '$.choice') WHERE key = ?").bind(SNAPSHOT_KEY).run();
  forget();
  assert.equal((await anonymous(backend, "/api/badge/hidden.svg")).status, 404);
  forget();
  assert.deepEqual(await names(backend), ["First - Example"]);
});

both("an old version that stores its answer again right after the cleaning cannot bring a monitor back", async (backend) => {
  const db = backend.adapter;
  await insertMonitor(db, { ...HIDDEN, on_public_page: 1 });
  await setVisibility(db, "status");
  await names(backend);
  await db.prepare("UPDATE monitors SET on_public_page = 0").run();
  const storeOld = () => db.prepare("UPDATE settings SET value = json_set(json_remove(value, '$.choice'), '$.monitors', json(?)) WHERE key = ?")
    .bind(JSON.stringify([{ id: "hidden", name: SECRET, state: "up" }]), SNAPSHOT_KEY).run();
  await storeOld();
  const real = new Map<DbStatement, DbStatement>();
  const wrap = (statement: DbStatement): DbStatement => {
    const wrapped: DbStatement = {
      bind: (...values) => wrap(statement.bind(...values)),
      first: (() => statement.first()) as DbStatement["first"],
      all: () => statement.all(),
      run: (async () => {
        const done = await statement.run();
        await storeOld();
        return done;
      }) as DbStatement["run"],
    };
    real.set(wrapped, statement);
    return wrapped;
  };
  const busy: DbAdapter = {
    prepare: (sql) => (sql.includes("'$.choice', 1") ? wrap(db.prepare(sql)) : db.prepare(sql)),
    batch: (statements) => db.batch(statements.map((statement) => real.get(statement) ?? statement)),
  };
  const answer = await new PublicStatusCache().badge(busy);
  assert.ok(real.size > 0, "the stored answer was cleaned");
  assert.deepEqual(answer.kind === "ok" ? answer.monitors : answer.kind, []);
});

both("a damaged stored answer does not stop a monitor from being hidden", async (backend) => {
  await insertMonitor(backend.adapter, { ...HIDDEN, on_public_page: 1 });
  await backend.adapter.prepare("INSERT INTO settings (key, value) VALUES (?, '{')").bind(SNAPSHOT_KEY).run();
  await patch(backend, "/monitors/hidden", { on_public_page: false });
  assert.equal((await getMonitor(backend.adapter, "hidden")).on_public_page, 0);
});

both("the choice is a monitor field: shown by default, refused when it is not true or false", async (backend) => {
  const push = { name: "Job - Example", type: "push", interval_seconds: 3600 };
  const create = (body: object) => adminRequest(envFor(backend), "POST", "/api/v1/monitors", body);
  assert.equal(((await (await create(push)).json()) as ApiMonitor).on_public_page, true);
  assert.equal(((await (await create({ ...push, on_public_page: false })).json()) as ApiMonitor).on_public_page, false);
  assert.equal((await create({ ...push, on_public_page: 0 })).status, 400);
  for (const extra of [{}, { on_public_page: null }, { on_public_page: false, group: "x" }]) {
    assert.equal((await adminRequest(envFor(backend), "POST", "/api/v1/monitors/bulk", { action: "public", ids: ["a"], ...extra })).status, 400);
  }
});

test("the form sends the choice only when it says something", () => {
  const saved = { name: "a", type: "push", method: "GET", interval_seconds: 60, grace_seconds: 0, timeout_ms: 8000, latency_threshold_ms: null, expected_status: null, url: null, notify_type: null } as unknown as ApiMonitor;
  const body = (shown: boolean, existing?: ApiMonitor) => {
    const initial = existing ? formFrom(existing) : undefined;
    const built = buildBody({ ...(initial ?? { ...emptyForm("push"), name: "a" }), shown }, { groups: true, initial, existing });
    return "body" in built ? built.body.on_public_page : built.problems;
  };
  assert.deepEqual([body(true), body(false)], [undefined, false]);
  assert.deepEqual([body(true, saved), body(false, saved)], [undefined, false]);
  assert.deepEqual([body(true, { ...saved, on_public_page: false }), body(false, { ...saved, on_public_page: false })], [true, undefined]);
});

both("the title is tidied, limited, shown while the page is on, and gone when it is cleared", async (backend) => {
  const status = async () => (await (await anonymous(backend, "/api/status")).json()) as Record<string, unknown>;
  assert.equal((await patch(backend, "/settings", { public_title: "  <b>Example</b>\n status " })).public_title, "<b>Example</b> status");
  assert.doesNotMatch(JSON.stringify(await status()), /Example/, "the page is off");
  await patch(backend, "/settings", { visibility: "status" });
  assert.equal((await status()).title, "<b>Example</b> status");
  for (const bad of [5, "a".repeat(TITLE_MAX_LENGTH + 1), "a\u202eb", "a\u0000b", "\ud800"]) {
    assert.equal((await adminRequest(envFor(backend), "PATCH", "/api/v1/settings", { public_title: bad })).status, 400);
  }
  assert.equal((await status()).title, "<b>Example</b> status");
  assert.equal((await patch(backend, "/settings", { public_title: "a".repeat(TITLE_MAX_LENGTH) })).public_title, "a".repeat(TITLE_MAX_LENGTH));
  assert.equal((await patch(backend, "/settings", { public_title: " " })).public_title, null);
  assert.equal("title" in (await status()), false, "as before the setting existed");
});

test("the page takes a title only when it is text", () => {
  assert.equal(readPublicAnswer({ title: "Example" }, null, 0).title, "Example");
  for (const title of ["", null, 5, undefined]) assert.equal("title" in readPublicAnswer({ title }, null, 0), false);
});

// ------------------------------------------------------------ settings copy

/** Copies made in the same millisecond have no fixed order. */
const sorted = async (backend: TestBackend) => (await names(backend)).sort();

const TOKEN = "unit-test-sync-token-bbbbbbbbbbbbbbbbbb";
const T = 1_700_006_400_000;
const MIN = 60_000;

/** Copies from the main Canary until nothing is due. `old` is a backup from before the choice: it refuses the field (or `refuses`) and shows every copy. */
async function copy(backend: TestBackend, from: number, options: { old?: boolean; refuses?: string; resolves?: boolean; strip?: boolean } = {}): Promise<number> {
  const refuses = options.refuses ?? "on_public_page";
  const main = backend.name === "d1" ? sqlite.adapter : d1.adapter;
  let sent = 0;
  for (let minute = 0; minute < 4; minute += 1) {
    const sync = {
      token: TOKEN,
      syncUrl: "https://backup.example",
      now: from + minute * MIN,
      timeoutMs: 5000,
      allowPrivateTargets: true,
      resolveHost: async () => (options.resolves === false ? [] : ["93.184.216.34"]),
      fetch: async (url: unknown, init?: RequestInit) => {
        sent += 1;
        let body = String(init?.body);
        if (options.old && body.includes(refuses)) {
          return Response.json({ ok: false, error: "unsupported_field", message: `This backup does not understand the field: ${refuses} (monitor 0). Update the backup Canary first.`, port_checks: true, reminders: true }, { status: 400 });
        }
        // What a main Canary from before the choice sends.
        if (options.strip) body = body.replace(/"on_public_page":(true|false),/g, "").replace(/,"on_public_page":(true|false)/g, "");
        const headers = new Headers(init?.headers);
        // A backup from before the choice does not look at it.
        if (options.old) headers.delete(HIDDEN_LEFT_OUT_HEADER);
        const response = await app.fetch(new Request(String(url), { method: "POST", headers, body }), envFor(backend, { SYNC_TOKEN: TOKEN }));
        if (!options.old) return response;
        const answer = (await response.json()) as Record<string, unknown>;
        return Response.json({ ...answer, public_choice: undefined }, { status: response.status });
      },
    };
    await runPreparedSync(main, await prepareSync(main, sync), sync);
  }
  return sent;
}

const site = (id: string, name: string, on: number) => ({ id, name, type: "pull", url: `https://${id}.example.com/`, state: "up", on_public_page: on }) as const;
const copies = async (backend: TestBackend) =>
  (await backend.adapter.prepare("SELECT id, copied_from AS main, on_public_page AS shown FROM monitors ORDER BY copied_from").all<{ id: string; main: string; shown: number }>()).results.map((row) => ({ ...row }));

both("the copy hides and shows a monitor on the backup as on the main Canary, and keeps its row", async (backend) => {
  const main = backend.name === "d1" ? sqlite : d1;
  await insertMonitor(main.adapter, site("a", "First - Example", 1));
  await insertMonitor(main.adapter, site("b", SECRET, 1));
  await setVisibility(backend.adapter, "status");
  await copy(backend, T);
  assert.deepEqual(await sorted(backend), ["First - Example", SECRET]);
  const before = await copies(backend);

  await patch(main, "/monitors/b", { on_public_page: false });
  forget();
  assert.deepEqual(await sorted(backend), ["First - Example", SECRET]);
  await copy(backend, T + 10 * MIN);
  assert.deepEqual(await sorted(backend), ["First - Example"], "at once, not when the stored answer gets old");
  assert.deepEqual((await copies(backend)).map((row) => [row.id, row.shown]), [[before[0].id, 1], [before[1].id, 0]]);

  // The main Canary goes back to a version that says nothing: the backup keeps what it knows.
  await patch(main, "/monitors/b", { name: "Secret - Renamed" });
  await copy(backend, T + 20 * MIN, { strip: true });
  assert.equal((await getMonitor(backend.adapter, before[1].id)).name, "Secret - Renamed");
  forget();
  assert.deepEqual(await sorted(backend), ["First - Example"]);

  await patch(main, "/monitors/b", { on_public_page: true });
  await copy(backend, T + 30 * MIN);
  forget();
  assert.deepEqual(await sorted(backend), ["First - Example", "Secret - Renamed"]);
  assert.equal(await copy(backend, T + 40 * MIN), 0, "and then nothing more is due");
});

both("hiding reaches a copy that is kept because its address cannot be looked up", async (backend) => {
  const main = backend.name === "d1" ? sqlite : d1;
  await insertMonitor(main.adapter, site("b", SECRET, 1));
  await copy(backend, T);
  await patch(main, "/monitors/b", { on_public_page: false });
  await copy(backend, T + 10 * MIN, { resolves: false });
  assert.deepEqual((await copies(backend)).map((row) => [row.main, row.shown]), [["b", 0]]);
});

for (const refuses of ["on_public_page", "failures_for_down"]) {
  both(`an updated backup keeps the copy of a monitor hidden later, though it refused ${refuses} before`, async (backend) => {
    const main = backend.name === "d1" ? sqlite : d1;
    await insertMonitor(main.adapter, site("a", "First - Example", 1));
    await insertMonitor(main.adapter, site("b", SECRET, 1));
    // Without a shown one the copy would be empty, which the backup refuses anyway.
    await insertMonitor(main.adapter, site("c", "Third - Example", 1));
    await copy(backend, T, { old: true });
    const before = (await copies(backend))[1];
    await backend.adapter.prepare("INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms) VALUES (?, 0, 1, 0, 0)").bind(before.id).run();
    await patch(main, "/monitors/a", refuses === "on_public_page" ? { on_public_page: false } : { failures_for_down: 3 });
    await copy(backend, T + 10 * MIN, { old: true, refuses });
    // Only a refusal of the choice itself says anything about it.
    assert.equal((await readSyncOut(main.adapter))?.public_choice, refuses === "on_public_page" ? false : undefined);

    // The backup is updated, and the main Canary has not heard of it yet.
    await patch(main, "/monitors/b", { on_public_page: false });
    await copy(backend, T + 20 * MIN);
    const after = await copies(backend);
    assert.deepEqual(after.map((row) => [row.main, row.shown]), [["a", refuses === "on_public_page" ? 0 : 1], ["b", 0], ["c", 1]]);
    assert.equal(after[1].id, before.id);
    const days = await backend.adapter.prepare("SELECT COUNT(*) AS n FROM rollup_daily WHERE monitor_id = ?").bind(before.id).first<{ n: number }>();
    assert.equal(days?.n, 1, "its history is still there");
    assert.equal((await readSyncOut(main.adapter))?.last_error, null);
  });
}

both("an update of both sides never deletes the copy of a monitor hidden first thing", async (backend) => {
  const main = backend.name === "d1" ? sqlite : d1;
  await insertMonitor(main.adapter, site("a", "First - Example", 1));
  await insertMonitor(main.adapter, site("b", SECRET, 1));
  // The last copy was made by the older versions, so neither side knows about the other.
  await copy(backend, T, { old: true });
  const before = await copies(backend);
  assert.equal((await readSyncOut(main.adapter))?.public_choice, undefined);
  await patch(main, "/monitors/b", { on_public_page: false });
  await copy(backend, T + 10 * MIN);
  assert.deepEqual((await copies(backend)).map((row) => [row.id, row.shown]), [[before[0].id, 1], [before[1].id, 0]]);
});

for (const resolves of [true, false]) {
  both(`a backup that does not know the choice loses the hidden monitor${resolves ? "" : ", also one it would keep"}, and gets it back once it is updated`, async (backend) => {
    const main = backend.name === "d1" ? sqlite : d1;
    await insertMonitor(main.adapter, site("a", "First - Example", 1));
    await insertMonitor(main.adapter, { id: "job", name: "Job - Example", push_token: "job-token-0123456789" });
    await insertMonitor(main.adapter, site("b", SECRET, 1));
    await copy(backend, T, { old: true });
    assert.equal((await copies(backend)).length, 3);

    await patch(main, "/monitors/b", { on_public_page: false });
    await copy(backend, T + 10 * MIN, { old: true, resolves });
    assert.deepEqual((await copies(backend)).map((row) => row.main), ["a", "job"], "never shown there");
    const state = await readSyncOut(main.adapter);
    assert.equal(state?.last_error, null);
    assert.deepEqual(state?.last_copy?.skipped, [{ name: SECRET, reason: "hidden" }]);
    // Each later copy goes through at once; the field is not tried again.
    await patch(main, "/monitors/a", { name: "First - Renamed" });
    const sent = await copy(backend, T + 20 * MIN, { old: true });
    assert.equal(sent, 1);

    // Updated: the next daily copy tells the main Canary, and a minute later the monitor is back, hidden.
    await copy(backend, T + 30 * 60 * MIN);
    assert.deepEqual((await copies(backend)).map((row) => [row.main, row.shown]), [["a", 1], ["b", 0], ["job", 1]]);
  });
}
