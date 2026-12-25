import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { app } from "../src/app.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import { applyPush, type MonitorRecord } from "../src/state/engine.ts";
import { readSchedulerContext } from "../src/scheduler/last-run.ts";
import { NODE_ALERT_LIMITS } from "../src/alerts/limits.ts";
import { runScheduledTick } from "../src/alerts/run.ts";
import { deliverAlerts } from "../src/alerts/deliver.ts";
import { NODE_LIMITS } from "../src/scheduler/limits.ts";
import { createPushRoutes } from "../src/push/routes.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import type { DbAdapter, DbStatement } from "../src/db/types.ts";
import { applySync } from "../src/sync/apply.ts";
import { buildSnapshot, payloadOf, type ResolveHost } from "../src/sync/snapshot.ts";
import { readSyncIn, readSyncOut, syncInStatement } from "../src/sync/state.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import { applyMigrations } from "../src/db/schema.ts";
import { checkSyncToken, SYNC_TOKEN_MIN_LENGTH } from "../src/sync/token.ts";
import { checkSyncUrl } from "../src/sync/url.ts";
import { prepareSync, runPreparedSync, SYNC_DAILY_MS, SYNC_STALE_MS } from "../src/sync/client.ts";
import { SYNC_STALE_MESSAGE } from "../src/alerts/heartbeat.ts";
import { holdDecision, mainNote, standbyView, type StandbyMonitor } from "../src/alerts/standby.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getMonitor,
  insertMonitor,
  recordingAdapter,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";
import { startFakeAlerts, type FakeAlerts } from "./helpers/fake-alerts.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const SYNC_TOKEN = "unit-test-sync-token-bbbbbbbbbbbbbbbbbb";
const MAIN_TOKEN_SECRET = "123456:MAINMAINMAINMAINMAINMAIN";
const BACKUP_TOKEN_SECRET = "654321:BACKUPBACKUPBACKUPBACKUP";
const MIN = 60_000;
const H = 1_700_006_400_000;

let d1: TestBackend;
let sqlite: TestBackend;
let fake: FakeAlerts;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  fake = await startFakeAlerts();
});
after(async () => {
  await d1.close();
  await sqlite.close();
  await fake.close();
});

async function reset(adapter: DbAdapter): Promise<void> {
  await resetBackend(adapter);
  await adapter.batch([
    adapter.prepare("DELETE FROM settings"),
    adapter.prepare(
      "UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1",
    ),
  ]);
}
beforeEach(async () => {
  for (const backend of [d1, sqlite]) await reset(backend.adapter);
  fake.reset();
});

function both(name: string, fn: (backend: TestBackend) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1));
  test(`${name} [sqlite]`, async () => fn(sqlite));
}

function envFor(backend: TestBackend, overrides: Partial<ApiBindings> = {}): ApiBindings {
  return {
    DB: backend.adapter,
    ADMIN_TOKEN,
    TARGET: backend.name === "d1" ? "cloudflare" : "node",
    SYNC_TOKEN,
    ...overrides,
  };
}

function sides(backend: TestBackend): { main: DbAdapter; backup: DbAdapter } {
  return { main: backend.name === "d1" ? sqlite.adapter : d1.adapter, backup: backend.adapter };
}

async function call(env: ApiBindings, method: string, path: string, token: string | null = ADMIN_TOKEN, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.fetch(new Request(`https://canary.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
}

async function setMainId(adapter: DbAdapter, mainId = "main-1"): Promise<void> {
  await adapter
    .prepare("INSERT INTO settings (key, value) VALUES ('sync_out', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify({
      main_id: mainId,
      first_attempt_at: null,
      last_attempt_at: null,
      last_success_at: null,
      last_success_fingerprint: null,
      last_error: null,
      last_copy: null,
    }))
    .run();
}

async function insertWindow(
  adapter: DbAdapter,
  seed: {
    id: string;
    name?: string;
    monitor_ids?: string[] | null;
    mode?: "once" | "repeating";
    starts_at?: number | null;
    ends_at?: number | null;
    weekdays?: number[] | null;
    local_start?: string | null;
    duration_seconds?: number | null;
    timezone?: string | null;
    early_end_at?: number | null;
    copied_from?: string | null;
  },
): Promise<void> {
  await adapter
    .prepare(
      `INSERT INTO maintenance_windows (id, name, monitor_ids, mode, starts_at, ends_at, weekdays, local_start,
         duration_seconds, timezone, early_end_at, created_at, updated_at, copied_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      seed.id,
      seed.name ?? "Window - Example",
      seed.monitor_ids === undefined || seed.monitor_ids === null ? null : JSON.stringify(seed.monitor_ids),
      seed.mode ?? "once",
      seed.starts_at ?? H + 60 * MIN,
      seed.ends_at ?? H + 120 * MIN,
      seed.weekdays === undefined || seed.weekdays === null ? null : JSON.stringify(seed.weekdays),
      seed.local_start ?? null,
      seed.duration_seconds ?? null,
      seed.timezone ?? null,
      seed.early_end_at ?? null,
      H,
      H,
      seed.copied_from ?? null,
    )
    .run();
}

// ---------------------------------------------------------------- token

test("SYNC_TOKEN: unset is off, wrong is refused, and it opens the copy endpoint only", async () => {
  assert.equal(checkSyncToken(undefined).ok, false);
  assert.equal(checkSyncToken("short").ok, false);
  assert.equal(checkSyncToken("a".repeat(SYNC_TOKEN_MIN_LENGTH)).ok, true);
  const backend = sqlite;
  const env = envFor(backend);
  // Admin token does not open the copy endpoint.
  const withAdmin = await call(env, "POST", "/api/v1/sync", ADMIN_TOKEN, {});
  assert.equal(withAdmin.status, 401);
  // The sync token does not open an admin route.
  const adminWithSync = await call(env, "GET", "/api/v1/monitors", SYNC_TOKEN);
  assert.equal(adminWithSync.status, 401);
  // Unset: off, and no settings row written.
  const off = await call(envFor(backend, { SYNC_TOKEN: undefined }), "POST", "/api/v1/sync", SYNC_TOKEN, {});
  assert.equal(off.status, 503);
  assert.match(await off.text(), /sync_disabled/);
  const rows = await backend.adapter.prepare("SELECT COUNT(*) AS n FROM settings").first<{ n: number }>();
  assert.equal(rows?.n, 0);
});

// ---------------------------------------------------------------- copy and marking

both("copy marks monitors, keeps hand-made rows, maps windows and skips unreachable checks", async (backend) => {
  const { main: db, backup } = sides(backend);
  // Main side: a public pull check, a push check, a home check, a name that
  // resolves home, a self-signed check, and an all-monitors window.
  await insertMonitor(db, {
    id: "m-push",
    name: "Backup job - Example",
    type: "push",
    interval_seconds: 10,
    grace_seconds: 30,
    timeout_ms: 30_000,
    push_token: "push-token-main-0001",
    push_limit_per_hour: 300,
    notify_type: "telegram",
    notify_telegram_bot_token: MAIN_TOKEN_SECRET,
    notify_telegram_chat_id: "111",
  });
  await insertMonitor(db, {
    id: "m-public",
    name: "Site - Example",
    type: "pull",
    url: "https://example.com/health",
    interval_seconds: 10,
    timeout_ms: 30_000,
    keyword: "Example page",
    group_name: "😀".repeat(40),
  });
  await insertMonitor(db, { id: "m-local", name: "Home router - Example", type: "pull", url: "http://127.0.0.1:8080/", interval_seconds: 60 });
  await insertMonitor(db, { id: "m-dns", name: "Home box - Example", type: "pull", url: "https://home.example.test/", interval_seconds: 60 });
  await insertMonitor(db, { id: "m-tls", name: "Self signed - Example", type: "pull", url: "https://self.example.test/", interval_seconds: 60, ignore_tls: 1 });
  await insertMonitor(db, { id: "m-flaky", name: "Flaky DNS - Example", type: "pull", url: "https://flaky.example.test/", interval_seconds: 60 });
  await insertWindow(db, { id: "w-all", name: "All - Example", monitor_ids: null });
  await insertWindow(db, { id: "w-one", name: "One - Example", monitor_ids: ["m-public", "m-local"] });
  await insertWindow(db, { id: "w-skipped", name: "Skipped - Example", monitor_ids: ["m-local"] });

  const resolveHost: ResolveHost = async (host) => {
    if (host === "flaky.example.test") throw new Error("DNS timeout");
    return host === "home.example.test" ? ["192.168.1.20"] : ["93.184.216.34"];
  };
  const snapshot = await buildSnapshot(db, "main-1", { resolveHost });
  assert.deepEqual(snapshot.skipped.map((s) => [s.name, s.reason]).sort(), [
    ["Home box - Example", "home"],
    ["Home router - Example", "home"],
    ["Self signed - Example", "self-signed"],
  ]);
  assert.deepEqual(snapshot.keep.map((k) => ({ id: k.id, name: k.name })), [{ id: "m-flaky", name: "Flaky DNS - Example" }]);
  assert.equal(typeof snapshot.keep[0].since, "number");
  const push = snapshot.monitors.find((m) => m.id === "m-push")!;
  assert.equal(push.interval_seconds, 60);
  assert.equal(push.timeout_ms, 8000);
  assert.equal(push.push_limit_per_hour, 120);
  assert.equal(push.alerts, true);
  assert.equal(push.push_token, "push-token-main-0001");
  // Main's Telegram secret is not in the payload at all.
  assert.ok(!JSON.stringify(snapshot).includes(MAIN_TOKEN_SECRET));

  // Turn the same database into the backup side by adding its hand-made rows
  // and clearing main's rows (a fresh backup database in real use).
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "telegram",
    notify_telegram_bot_token: BACKUP_TOKEN_SECRET,
    notify_telegram_chat_id: "222",
  });
  await insertMonitor(backup, { id: "hand-m", name: "Hand made - Example", type: "pull", url: "https://hand.example.com/", interval_seconds: 60 });
  await insertWindow(backup, { id: "hand-w", name: "Hand window - Example", monitor_ids: null });
  await setStandbyForStatement(backup, "home").run();

  const result = await applySync(backup, payloadOf(snapshot), { target: backend.name === "d1" ? "cloudflare" : "node", now: H });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.monitors, 2);
  assert.equal(result.body.windows, 2);
  assert.deepEqual(result.body.unheard_push, ["Backup job - Example"]);
  assert.deepEqual((result.body.keep as { name: string; kept: boolean }[]).map((k) => [k.name, k.kept]), [["Flaky DNS - Example", false]]);
  assert.ok((result.body.skipped as { name: string; reason: string }[]).some(
    (s) => s.name === "Flaky DNS - Example" && s.reason === "unknown",
  ));
  assert.ok(!JSON.stringify(result.body).includes("push-token-main-0001"), "no push token in the answer");

  const rows = (await backup.prepare("SELECT * FROM monitors ORDER BY id").all<MonitorRecord>()).results;
  const byMain = new Map(rows.filter((r) => r.copied_from !== null).map((r) => [r.copied_from, r]));
  assert.equal(byMain.size, 2);
  const copiedPush = byMain.get("m-push")!;
  assert.equal(copiedPush.name, "Backup job - Example");
  assert.equal(copiedPush.interval_seconds, 60);
  assert.equal(copiedPush.timeout_ms, 8000);
  assert.equal(copiedPush.push_limit_per_hour, 120);
  assert.equal(copiedPush.push_token, "push-token-main-0001");
  assert.equal(copiedPush.sync_alerts, 1);
  // The backup's own channel, never the main's secret.
  assert.equal(copiedPush.notify_type, "telegram");
  assert.equal(copiedPush.notify_telegram_bot_token, BACKUP_TOKEN_SECRET);
  assert.equal(copiedPush.notify_telegram_chat_id, "222");
  assert.ok(!JSON.stringify(rows).includes(MAIN_TOKEN_SECRET));
  const copiedPublic = byMain.get("m-public")!;
  assert.equal(copiedPublic.type, "pull");
  assert.equal(copiedPublic.keyword, "Example page");
  assert.equal(copiedPublic.group_name, "😀".repeat(40));
  // Hand-made rows are untouched.
  assert.equal(rows.find((r) => r.id === "hand-m")?.copied_from, null);
  assert.equal(rows.find((r) => r.id === "home")?.copied_from, null);
  // The all-monitors window covers only copied monitors, never the hand-made one.
  const windows = (await backup.prepare("SELECT * FROM maintenance_windows ORDER BY id").all<{ id: string; monitor_ids: string | null; copied_from: string | null }>()).results;
  const copiedAll = windows.find((w) => w.copied_from === "w-all")!;
  assert.deepEqual(JSON.parse(copiedAll.monitor_ids!).sort(), [copiedPush.id, copiedPublic.id].sort());
  const copiedOne = windows.find((w) => w.copied_from === "w-one")!;
  assert.deepEqual(JSON.parse(copiedOne.monitor_ids!), [copiedPublic.id]);
  assert.equal(windows.some((w) => w.copied_from === "w-skipped"), false);
  const hand = windows.find((w) => w.id === "hand-w")!;
  assert.equal(hand.monitor_ids, null);
  assert.equal(hand.copied_from, null);

  // Status answers on both sides.
  const backupStatus = await call(envFor(backend), "GET", "/api/v1/sync");
  assert.equal(backupStatus.status, 200);
  const status = (await backupStatus.json()) as Record<string, unknown>;
  assert.equal(status.role, "backup");
  assert.equal(status.configured, true);
  assert.equal(status.last_copy_at, H);
  assert.deepEqual(status.unheard_push, ["Backup job - Example"]);
  const listed = await call(envFor(backend), "GET", "/api/v1/monitors");
  const monitors = ((await listed.json()) as { monitors: Record<string, unknown>[] }).monitors;
  assert.equal(monitors.find((m) => m.id === copiedPush.id)?.copied, true);
  assert.equal(monitors.find((m) => m.id === "hand-m")?.copied, false);

  // Copied rows are read-only through the admin API; hand-made ones are not.
  for (const [method, path, body] of [
    ["PATCH", `/api/v1/monitors/${copiedPush.id}`, { name: "Changed" }],
    ["DELETE", `/api/v1/monitors/${copiedPush.id}`, undefined],
    ["POST", `/api/v1/monitors/${copiedPush.id}/pause`, undefined],
    ["POST", `/api/v1/monitors/${copiedPush.id}/resume`, undefined],
    ["PATCH", `/api/v1/maintenance-windows/${copiedOne.id}`, { name: "Changed" }],
    ["DELETE", `/api/v1/maintenance-windows/${copiedOne.id}`, undefined],
    ["POST", `/api/v1/maintenance-windows/${copiedOne.id}/end`, undefined],
  ] as const) {
    const response = await call(envFor(backend), method, path, ADMIN_TOKEN, body);
    assert.equal(response.status, 403, `${method} ${path}`);
    assert.equal(((await response.json()) as { error: string }).error, "read_only");
  }
  const handEdit = await call(envFor(backend), "PATCH", "/api/v1/monitors/hand-m", ADMIN_TOKEN, { name: "Hand changed" });
  assert.equal(handEdit.status, 200);
  // Pause-all and resume-all skip copied monitors.
  const pauseAll = await call(envFor(backend), "POST", "/api/v1/monitors/pause", ADMIN_TOKEN);
  assert.equal(pauseAll.status, 200);
  assert.equal((await getMonitor(backup, copiedPush.id)).paused, 0);
  assert.equal((await getMonitor(backup, "hand-m")).paused, 1);
  const resumeAll = await call(envFor(backend), "POST", "/api/v1/monitors/resume", ADMIN_TOKEN);
  assert.equal(resumeAll.status, 200);
  assert.equal((await getMonitor(backup, "hand-m")).paused, 0);
});

// ---------------------------------------------------------------- deletes, updates, pauses, windows

both("renames, pauses, deletes and window changes arrive, and copied state is never reset", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0001",
  });
  await insertMonitor(main, { id: "m2", name: "Site - Example", type: "pull", url: "https://example.com/", interval_seconds: 60 });
  await insertWindow(main, { id: "w1", name: "Window - Example", monitor_ids: ["m1"] });
  await insertMonitor(backup, { id: "main-home", name: "Home Canary - Example", type: "push", push_token: "home-token-00000001" });
  await setStandbyForStatement(backup, "main-home").run();
  await insertMonitor(backup, { id: "hand", name: "Hand - Example", type: "push", push_token: "hand-token-00000001" });

  let snapshot = await buildSnapshot(main, "main-1");
  let result = await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  // Seed state, a delivered failure and a waiting alert on the copied monitor.
  await backup
    .prepare("UPDATE monitors SET state = 'down', last_state = 'down', own_state = 'down', own_at = ?, up_since = ?, evaluated_at = ? WHERE id = ?")
    .bind(H - 2 * MIN, H - MIN, H - MIN, copied.id)
    .run();
  await backup
    .prepare("INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at, skipped, sent_state) VALUES (?, 2, ?, ?, 'digest', ?, 0, 'down')")
    .bind(copied.id, H + MIN, 10, H)
    .run();
  await backup
    .prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, sent_at, attempts, next_attempt_at) VALUES (?, 'up', 'down', 'msg', ?, NULL, 0, ?)")
    .bind(copied.id, H, H)
    .run();
  const beforeState = await getMonitor(backup, copied.id);

  // A rename and a window change arrive without touching state or delivery.
  await main.prepare("UPDATE monitors SET name = 'Job renamed - Example' WHERE id = 'm1'").run();
  await main.prepare("UPDATE maintenance_windows SET name = 'Window renamed', monitor_ids = ? WHERE id = 'w1'").bind(JSON.stringify(["m1", "m2"])).run();
  await main.prepare("DELETE FROM monitors WHERE id = 'm2'").run();
  snapshot = await buildSnapshot(main, "main-1");
  result = await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H + MIN });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const renamed = await getMonitor(backup, copied.id);
  assert.equal(renamed.name, "Job renamed - Example");
  assert.equal(renamed.state, beforeState.state);
  assert.equal(renamed.last_state, beforeState.last_state);
  assert.equal(renamed.up_since, beforeState.up_since);
  assert.equal(renamed.fail_count, beforeState.fail_count);
  const statusRow = await backup.prepare("SELECT attempts, sent_state, next_attempt_at FROM alert_status WHERE monitor_id = ?").bind(copied.id).first<{ attempts: number; sent_state: string; next_attempt_at: number }>();
  assert.equal(statusRow?.attempts, 2);
  assert.equal(statusRow?.sent_state, "down");
  assert.equal(statusRow?.next_attempt_at, H + MIN);
  const waiting = await backup.prepare("SELECT COUNT(*) AS n FROM alerts WHERE monitor_id = ?").bind(copied.id).first<{ n: number }>();
  assert.equal(waiting?.n, 1);

  // A manual pause and a longer interval arrive too.
  await main.prepare("UPDATE monitors SET paused = 1, pause_reason = 'manual', paused_until = ?, interval_seconds = 120 WHERE id = 'm1'").bind(H + 60 * MIN).run();
  snapshot = await buildSnapshot(main, "main-1");
  result = await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H + 2 * MIN });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const after = await getMonitor(backup, copied.id);
  assert.equal(after.interval_seconds, 120);
  assert.equal(after.paused, 1);
  assert.equal(after.pause_reason, "manual");
  assert.equal(after.paused_until, H + 60 * MIN);
  assert.equal(after.state, null, "a paused monitor shows no data");
  assert.equal(after.last_state, beforeState.last_state);
  assert.equal(after.up_since, beforeState.up_since);
  // The deleted monitor's copy is gone; hand-made rows remain.
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from = 'm2'").first<{ n: number }>().then((r) => r?.n), 0);
  assert.ok((await backup.prepare("SELECT id FROM monitors WHERE id = 'hand'").first()) !== null);
  const window = await backup.prepare("SELECT name, monitor_ids FROM maintenance_windows WHERE copied_from = 'w1'").first<{ name: string; monitor_ids: string }>();
  assert.equal(window?.name, "Window renamed");
  assert.equal(JSON.parse(window!.monitor_ids).length, 1);

  // Unpause on main and delete the window: the copy resumes and the window goes.
  await main.prepare("UPDATE monitors SET paused = 0, pause_reason = NULL, paused_until = NULL WHERE id = 'm1'").run();
  await main.prepare("DELETE FROM maintenance_windows WHERE id = 'w1'").run();
  snapshot = await buildSnapshot(main, "main-1");
  result = await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H + 3 * MIN });
  assert.equal(result.status, 200);
  const resumed = await getMonitor(backup, copied.id);
  assert.equal(resumed.paused, 0);
  assert.ok(resumed.deadline_at !== null, "a resumed monitor gets a fresh deadline");
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM maintenance_windows WHERE copied_from = 'w1'").first<{ n: number }>().then((r) => r?.n), 0);
});

// ---------------------------------------------------------------- confirmation

both("a new or empty main needs the owner's confirmation and never erases copies by itself", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  await insertMonitor(backup, { id: "home", name: "Home Canary - Example", type: "push", push_token: "home-token-00000001" });
  await setStandbyForStatement(backup, "home").run();
  let snapshot = await buildSnapshot(main, "main-1");
  assert.equal((await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H })).status, 200);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 1);

  // A different main id: refused, copies kept.
  snapshot = await buildSnapshot(main, "main-2");
  let result = await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H + MIN });
  assert.equal(result.status, 409);
  assert.equal(result.body.error, "confirmation_required");
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 1);
  const status = await readSyncIn(backup);
  assert.deepEqual(status.pending_confirm, { main_id: "main-2", empty: false, at: H + MIN });
  // Confirm with the admin token, then the next copy replaces.
  const confirmed = await call(envFor(backend), "POST", "/api/v1/sync/confirm", ADMIN_TOKEN, { main_id: "main-2", allow_empty: false });
  assert.equal(confirmed.status, 200, await confirmed.clone().text());
  result = await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H + 2 * MIN });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((await readSyncIn(backup)).main_id, "main-2");

  // Add a second copy, then the same main sends an empty copy: refused, copies kept.
  await insertMonitor(main, { id: "m2", name: "Job 2 - Example", type: "push", push_token: "push-token-main-0002" });
  snapshot = await buildSnapshot(main, "main-2");
  await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H + 3 * MIN });
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 2);
  await main.prepare("DELETE FROM monitors").run();
  snapshot = await buildSnapshot(main, "main-2");
  result = await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H + 4 * MIN });
  assert.equal(result.status, 409);
  assert.equal((await readSyncIn(backup)).pending_confirm?.empty, true);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 2);
  const accepted = await call(envFor(backend), "POST", "/api/v1/sync/confirm", ADMIN_TOKEN, { main_id: "main-2", allow_empty: true });
  assert.equal(accepted.status, 200);
  result = await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H + 5 * MIN });
  assert.equal(result.status, 200);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 0);
  // Hand-made rows are still there.
  assert.ok((await backup.prepare("SELECT id FROM monitors WHERE id = 'home'").first()) !== null);
  // Confirming with nothing pending is refused.
  const none = await call(envFor(backend), "POST", "/api/v1/sync/confirm", ADMIN_TOKEN, { main_id: "main-2" });
  assert.equal(none.status, 409);
  // The confirmation was for that empty copy only: a later empty copy is refused again.
  await insertMonitor(main, { id: "m3", name: "Job 3 - Example", type: "push", push_token: "push-token-main-0003" });
  await applySync(backup, payloadOf(await buildSnapshot(main, "main-2")), { target: "cloudflare", now: H + 6 * MIN });
  await main.prepare("DELETE FROM monitors").run();
  const again = await applySync(backup, payloadOf(await buildSnapshot(main, "main-2")), { target: "cloudflare", now: H + 7 * MIN });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, "confirmation_required");
});

// ---------------------------------------------------------------- versions, fields, budget, cuts

both("unknown formats, fields, over-budget copies and token clashes keep the last copy", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  await insertMonitor(backup, { id: "home", name: "Home Canary - Example", type: "push", push_token: "home-token-00000001" });
  await setStandbyForStatement(backup, "home").run();
  const snapshot = await buildSnapshot(main, "main-1");
  const payload = payloadOf(snapshot);
  assert.equal((await applySync(backup, payload, { target: "cloudflare", now: H })).status, 200);
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;

  const before = await readSyncIn(backup);
  const higher = { ...payload, version: 2 };
  const version = await applySync(backup, higher, { target: "cloudflare", now: H + MIN });
  assert.equal(version.status, 400);
  assert.equal(version.body.error, "unsupported_version");
  const extra = { ...payload, monitors: [{ ...payload.monitors[0], extra_field: 1 }] };
  const field = await applySync(backup, extra, { target: "cloudflare", now: H + 2 * MIN });
  assert.equal(field.status, 400);
  assert.equal(field.body.error, "unsupported_field");
  assert.ok(!JSON.stringify(field.body).includes("push-token-main-0001"));
  const tokenClash = {
    ...payload,
    monitors: [{ ...payload.monitors[0], push_token: "home-token-00000001" }],
  };
  const clash = await applySync(backup, tokenClash, { target: "cloudflare", now: H + 3 * MIN });
  assert.equal(clash.status, 400);
  assert.equal(clash.body.error, "push_token_in_use");
  assert.match(String(clash.body.message), /Home Canary - Example/);
  assert.ok(!JSON.stringify(clash.body).includes("home-token-00000001"));
  // Over the backup's Cloudflare budget: 41 pull checks a minute.
  const many = Array.from({ length: 41 }, (_, i) => ({
    ...payload.monitors[0],
    id: `p${i}`,
    name: `Site ${i} - Example`,
    type: "pull" as const,
    url: "https://example.com/",
    push_token: null,
    alerts: false,
  }));
  const budget = await applySync(backup, { ...payload, monitors: many }, { target: "cloudflare", now: H + 4 * MIN });
  assert.equal(budget.status, 400);
  assert.equal(budget.body.error, "over_budget");
  // Keyword checks are bounded too: 5 a minute is over Cloudflare's 4.
  const keywords = Array.from({ length: 5 }, (_, i) => ({
    ...payload.monitors[0],
    id: `k${i}`,
    name: `Keyword ${i} - Example`,
    type: "pull" as const,
    url: "https://example.com/",
    keyword: "ready",
    push_token: null,
    alerts: false,
  }));
  const keywordBudget = await applySync(backup, { ...payload, monitors: keywords }, { target: "cloudflare", now: H + 4 * MIN });
  assert.equal(keywordBudget.status, 400);
  assert.equal(keywordBudget.body.error, "over_budget");
  // Maintenance windows are bounded too: 21 active or upcoming is over 20.
  const windows = Array.from({ length: 21 }, (_, i) => ({
    id: `win${i}`,
    name: `Window ${i} - Example`,
    monitor_ids: [payload.monitors[0].id],
    mode: "once" as const,
    starts_at: H + 1000 * MIN,
    ends_at: H + 1060 * MIN,
    weekdays: null,
    local_start: null,
    duration_seconds: null,
    timezone: null,
    early_end_at: null,
  }));
  const windowLimit = await applySync(backup, { ...payload, windows }, { target: "cloudflare", now: H + 4 * MIN });
  assert.equal(windowLimit.status, 400);
  assert.equal(windowLimit.body.error, "over_window_limit");
  // None of the refusals changed the copy.
  const after = await getMonitor(backup, copied.id);
  assert.equal(after.name, "Job - Example");
  assert.equal(after.rev, copied.rev);
  const state = await readSyncIn(backup);
  assert.equal(state.main_id, before.main_id);
  assert.equal(state.last_success_fingerprint, before.last_success_fingerprint);
  assert.equal(state.last_success_at, before.last_success_at);
});

both("every refusal stores its reason and frees the lock in one batch, and the next copy works", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  const good = payloadOf(await buildSnapshot(main, "main-1"));
  const job = good.monitors[0];
  const site = { ...job, type: "pull" as const, url: "https://example.com/", push_token: null };
  const window = {
    monitor_ids: ["m1"], mode: "once" as const, starts_at: H + 1000 * MIN, ends_at: H + 1060 * MIN,
    weekdays: null, local_start: null, duration_seconds: null, timezone: null, early_end_at: null,
  };
  const cases: { payload: unknown; status: number; code: string; message: string; pending?: object }[] = [
    // The home monitor has no alert channel.
    { payload: { ...good, monitors: [{ ...job, alerts: true }] }, status: 400, code: "no_alert_channel", message: "On the backup, open Settings. Under Backup mode, choose the monitor that watches the main Canary, and give it an alert channel." },
    { payload: { ...good, main_id: "main-2" }, status: 409, code: "confirmation_required", pending: { main_id: "main-2", empty: false, at: H + MIN }, message: "A different main Canary wants to copy its settings. Confirm it on the backup Canary." },
    { payload: { ...good, monitors: [] }, status: 409, code: "confirmation_required", pending: { main_id: "main-1", empty: true, at: H + MIN }, message: "The main Canary sent an empty copy. Confirm it on the backup Canary to remove the copied monitors." },
    { payload: { ...good, monitors: [{ ...job, push_token: "home-token-00000001" }] }, status: 400, code: "push_token_in_use", message: 'A copied push token is already used by the monitor "Home Canary - Example" made on this backup. Delete that monitor first.' },
    { payload: { ...good, monitors: [job, { ...job, id: "m2" }] }, status: 400, code: "push_token_in_use", message: "Two copied push monitors share a push token. Give them different tokens on the main Canary." },
    { payload: { ...good, monitors: Array.from({ length: 41 }, (_, i) => ({ ...site, id: `p${i}` })) }, status: 400, code: "over_budget", message: "Pull configuration is over the Cloudflare budget: at most 40 pull checks per minute are allowed, but this configuration would run 41 per minute." },
    { payload: { ...good, windows: Array.from({ length: 21 }, (_, i) => ({ ...window, id: `w${i}`, name: `Window ${i} - Example` })) }, status: 400, code: "over_window_limit", message: "The backup cannot hold these maintenance windows: at most 20 active or upcoming and 40 stored in all." },
    { payload: { ...good, monitors: [{ ...job, name: "Renamed - Example" }] }, status: 409, code: "conflict", message: "The copy changed while it was being saved. It will be tried again." },
  ];
  const locked = async (): Promise<boolean> =>
    (JSON.parse((await backup.prepare("SELECT value FROM settings WHERE key = 'sync_lock'").first<{ value: string }>())!.value) as { id: string }).id !== "";
  for (const { payload, status, code, message, pending = null } of cases) {
    await reset(backup);
    await insertMonitor(backup, { id: "home", name: "Home Canary - Example", type: "push", push_token: "home-token-00000001" });
    await setStandbyForStatement(backup, "home").run();
    assert.equal((await applySync(backup, good, { target: "cloudflare", now: H })).status, 200);
    const before = await readSyncIn(backup);
    // For the conflict, another writer changes the monitor just before the copy is written.
    const race = (): Promise<unknown> | null =>
      code === "conflict" ? backup.prepare("UPDATE monitors SET rev = ? WHERE copied_from = 'm1'").bind(crypto.randomUUID()).run() : null;

    // Each batch, with what it left behind: the reason and the free lock arrive together.
    const batches: { size: number; error: string | null; locked: boolean }[] = [];
    const watched: DbAdapter = {
      prepare: (query) => backup.prepare(query),
      async batch(statements) {
        if (batches.length === 0) await race();
        const results = await backup.batch<never>(statements);
        batches.push({ size: statements.length, error: (await readSyncIn(backup)).last_error?.code ?? null, locked: await locked() });
        return results;
      },
    };
    const refused = await applySync(watched, payload, { target: "cloudflare", now: H + MIN });
    assert.deepEqual(refused, { status, body: { ok: false, error: code, message } });
    const expected = { ...before, last_attempt_at: H + MIN, last_error: { code, message }, pending_confirm: pending };
    assert.deepEqual(await readSyncIn(backup), expected);
    assert.equal(batches.length, code === "conflict" ? 2 : 1, code);
    assert.deepEqual(batches.at(-1), { size: 2, error: code, locked: false });
    assert.equal((await applySync(backup, good, { target: "cloudflare", now: H + MIN })).status, 200, `${code}: the next copy works`);

    // If that batch cannot be written, the copy answers as failed and the lock is still freed.
    let left = code === "conflict" ? 2 : 1;
    const failing: DbAdapter = {
      prepare: (query) => backup.prepare(query),
      async batch(statements) {
        left -= 1;
        if (left === 0) throw new Error("connection cut");
        if (left > 0) await race();
        return backup.batch(statements);
      },
    };
    const failed = await applySync(failing, payload, { target: "cloudflare", now: H + 2 * MIN });
    assert.equal(failed.status, 500, code);
    assert.equal((await readSyncIn(backup)).last_error?.code, "apply_failed");
    assert.equal(await locked(), false, code);
    assert.equal((await applySync(backup, good, { target: "cloudflare", now: H + 2 * MIN })).status, 200);
  }
});

both("a backup that is too slow, unreachable or late with its answer is told apart", async (backend) => {
  const { main } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  const attempt = async (fetchLike: FetchLike, timeoutMs: number) => {
    await main.prepare("DELETE FROM settings WHERE key = 'sync_out'").run();
    const options = { token: SYNC_TOKEN, syncUrl: "https://backup.example", fetch: fetchLike, now: H, timeoutMs, allowPrivateTargets: false };
    const state = await runPreparedSync(main, await prepareSync(main, options), options);
    assert.deepEqual((await readSyncOut(main))?.last_error, state?.last_error);
    return state?.last_error;
  };
  const onAbort = (signal: AbortSignal | null | undefined, run: () => void): void => signal!.addEventListener("abort", run, { once: true });
  const slow: FetchLike = (_url, init) => new Promise((_, reject) => onAbort(init?.signal, () => reject(new Error("aborted"))));
  assert.deepEqual(await attempt(slow, 20), { code: "backup_unreachable", message: "The backup did not answer in time." });
  const down: FetchLike = () => Promise.reject(new Error("refused"));
  assert.deepEqual(await attempt(down, 60_000), { code: "backup_unreachable", message: "The backup could not be reached." });
  // The answer starts in time, but its body does not end.
  const halfway: FetchLike = async (_url, init) =>
    new Response(new ReadableStream({ start: (body) => onAbort(init?.signal, () => body.error(new Error("aborted"))) }), { status: 200 });
  assert.deepEqual(await attempt(halfway, 20), { code: "bad_response", message: "The backup gave an answer this Canary does not understand." });
});

both("a copy cut off before its write batch leaves the last copy whole", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  await insertMonitor(backup, { id: "home", name: "Home Canary - Example", type: "push", push_token: "home-token-00000001" });
  await setStandbyForStatement(backup, "home").run();
  const first = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, first, { target: "cloudflare", now: H })).status, 200);
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;

  // Fail the first batch (the apply batch), after the lock is taken.
  let batches = 0;
  const failing: DbAdapter = {
    prepare: (query: string) => backup.prepare(query),
    async batch(statements) {
      batches += 1;
      if (batches === 1) throw new Error("connection cut");
      return backup.batch(statements);
    },
  };
  const changed = {
    ...first,
    fingerprint: "changed-fingerprint",
    monitors: [{ ...first.monitors[0], name: "Changed - Example" }],
  };
  const result = await applySync(failing, changed, { target: "cloudflare", now: H + MIN });
  assert.equal(result.status, 500);
  assert.equal(result.body.error, "apply_failed");
  const after = await getMonitor(backup, copied.id);
  assert.equal(after.name, "Job - Example");
  assert.equal(after.rev, copied.rev);
  const state = await readSyncIn(backup);
  assert.equal(state.last_success_at, H);
  assert.equal(state.last_success_fingerprint, first.fingerprint);
  assert.equal(state.last_error?.code, "apply_failed");
});

both("an active maintenance window pauses copied monitors only and resumes them when it ends", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  await insertWindow(main, {
    id: "w-active",
    name: "Active - Example",
    monitor_ids: ["m1"],
    starts_at: H - 10 * MIN,
    ends_at: H + 50 * MIN,
  });
  await insertMonitor(backup, { id: "home", name: "Home Canary - Example", type: "push", push_token: "home-token-00000001" });
  await insertMonitor(backup, { id: "hand", name: "Hand - Example", type: "push", push_token: "hand-token-00000001" });
  await setStandbyForStatement(backup, "home").run();
  // Main's monitor is paused for maintenance in its row, as its own tick sets it.
  await main.prepare("UPDATE monitors SET paused = 1, pause_reason = 'maintenance', paused_until = ? WHERE id = 'm1'").bind(H + 50 * MIN).run();
  const snapshot = await buildSnapshot(main, "main-1");
  const result = await applySync(backup, payloadOf(snapshot), { target: "cloudflare", now: H });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  assert.equal(copied.paused, 1);
  assert.equal(copied.pause_reason, "maintenance");
  assert.equal(copied.paused_until, H + 50 * MIN);
  assert.equal((await getMonitor(backup, "hand")).paused, 0);
  // End the window early on main: the copy resumes.
  await main.prepare("UPDATE maintenance_windows SET ends_at = ? WHERE id = 'w-active'").bind(H + MIN).run();
  await main.prepare("UPDATE monitors SET paused = 0, pause_reason = NULL, paused_until = NULL WHERE id = 'm1'").run();
  const next = await applySync(backup, payloadOf(await buildSnapshot(main, "main-1")), { target: "cloudflare", now: H + 2 * MIN });
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal((await getMonitor(backup, copied.id)).paused, 0);
  const window = await backup.prepare("SELECT ends_at FROM maintenance_windows WHERE copied_from = 'w-active'").first<{ ends_at: number }>();
  assert.equal(window?.ends_at, H + MIN);
});

both("a switched-off window is copied as off, and switching it on pauses the copy", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  await insertWindow(main, { id: "w1", monitor_ids: ["m1"], starts_at: H - 10 * MIN, ends_at: H + 50 * MIN });
  await insertMonitor(backup, { id: "home", name: "Home Canary - Example", type: "push", push_token: "home-token-00000001" });
  await setStandbyForStatement(backup, "home").run();
  // On: the payload has no new field, so an older backup still takes it.
  assert.equal("enabled" in payloadOf(await buildSnapshot(main, "main-1")).windows[0], false);
  await main.prepare("UPDATE maintenance_windows SET enabled = 0 WHERE id = 'w1'").run();
  const off = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal(off.windows[0].enabled, false);
  assert.equal((await applySync(backup, off, { target: "cloudflare", now: H })).status, 200);
  const enabled = async () => (await backup.prepare("SELECT enabled FROM maintenance_windows WHERE copied_from = 'w1'").first<{ enabled: number }>())!.enabled;
  assert.equal(await enabled(), 0);
  await main.prepare("UPDATE maintenance_windows SET enabled = 1 WHERE id = 'w1'").run();
  await main.prepare("UPDATE monitors SET paused = 1, pause_reason = 'maintenance', paused_until = ? WHERE id = 'm1'").bind(H + 50 * MIN).run();
  assert.equal((await applySync(backup, payloadOf(await buildSnapshot(main, "main-1")), { target: "cloudflare", now: H + MIN })).status, 200);
  assert.equal(await enabled(), 1);
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  assert.equal(copied.pause_reason, "maintenance");
});

both("a copy stops a monitor's clock at the start of the window that is on, not an earlier one that is off", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  await insertMonitor(backup, { id: "home", name: "Home Canary - Example", type: "push", push_token: "home-token-00000001" });
  await setStandbyForStatement(backup, "home").run();
  const copy = async () => assert.equal((await applySync(backup, payloadOf(await buildSnapshot(main, "main-1")), { target: "cloudflare", now: H })).status, 200);
  const copied = async () => (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  await copy();
  await backup.prepare("UPDATE monitors SET evaluated_at = ? WHERE copied_from = 'm1'").bind(H - 20 * MIN).run();
  await insertWindow(main, { id: "w-off", monitor_ids: ["m1"], starts_at: H - 10 * MIN, ends_at: H + 90 * MIN });
  await insertWindow(main, { id: "w-on", monitor_ids: ["m1"], starts_at: H - 2 * MIN, ends_at: H + 20 * MIN });
  await main.prepare("UPDATE maintenance_windows SET enabled = 0 WHERE id = 'w-off'").run();
  await main.prepare("UPDATE monitors SET paused = 1, pause_reason = 'maintenance', paused_until = ? WHERE id = 'm1'").bind(H + 20 * MIN).run();
  await copy();
  const row = await copied();
  assert.deepEqual([row.paused_until, row.evaluated_at], [H + 20 * MIN, H - 2 * MIN]);
});

both("a copy waits while another copy holds the backup's lock", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  await insertMonitor(backup, { id: "home", name: "Home Canary - Example", type: "push", push_token: "home-token-00000001" });
  await setStandbyForStatement(backup, "home").run();
  const { acquireSyncLock, releaseSyncLock } = await import("../src/sync/state.ts");
  const lock = await acquireSyncLock(backup, H);
  assert.ok(lock !== null);
  const payload = payloadOf(await buildSnapshot(main, "main-1"));
  const busy = await applySync(backup, payload, { target: "cloudflare", now: H });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.error, "busy");
  await releaseSyncLock(backup, lock!);
  const ok = await applySync(backup, payload, { target: "cloudflare", now: H });
  assert.equal(ok.status, 200);
});

test("the main refuses an answer in a copy format it does not know and logs no secret", async () => {
  const db = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(db);
    await insertMonitor(db, {
      id: "m1",
      name: "Job - Example",
      type: "push",
      push_token: "push-token-main-0001",
      notify_type: "telegram",
      notify_telegram_bot_token: MAIN_TOKEN_SECRET,
      notify_telegram_chat_id: "111",
    });
    const logs: string[] = [];
    const { prepareSync, runPreparedSync } = await import("../src/sync/client.ts");
    const prepared = await prepareSync(db, {
      token: SYNC_TOKEN,
      syncUrl: "https://backup.example",
      heartbeatUrl: "http://backup.example/api/push/tok?status=up",
      fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
      now: H,
      timeoutMs: 500,
      allowPrivateTargets: true,
      log: (message) => logs.push(message),
    });
    assert.equal(prepared.configured, true);
    assert.equal(prepared.due, true);
    let sentBody = "";
    const fetchLike: FetchLike = async (_input, init) => {
      sentBody = typeof init?.body === "string" ? init.body : "";
      return new Response(JSON.stringify({ ok: true, version: 2 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const state = await runPreparedSync(db, prepared, {
      token: SYNC_TOKEN,
      syncUrl: "https://backup.example",
      heartbeatUrl: "http://backup.example/api/push/tok?status=up",
      fetch: fetchLike,
      now: H,
      timeoutMs: 500,
      allowPrivateTargets: true,
      log: (message) => logs.push(message),
    });
    assert.equal(state?.last_error?.code, "unsupported_version");
    assert.ok(sentBody.includes("push-token-main-0001"), "the push token travels in the HTTPS body");
    assert.ok(!sentBody.includes(MAIN_TOKEN_SECRET), "the main alert secret never travels");
    assert.ok(logs.every((line) => !line.includes(SYNC_TOKEN) && !line.includes("push-token-main-0001")));
  } finally {
    db.close();
  }
});


// ---------------------------------------------------------------- review fixes

both("a copy that should alert is refused without a standby channel, and copies keep theirs", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    push_token: "push-token-main-0001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main-job"),
  });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  const first = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, first, { target: "cloudflare", now: H })).status, 200);
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  assert.equal(copied.notify_webhook_url, fake.url("/hook/backup-home"));

  // standby_for unset: the copy is refused and keeps the old channel and name.
  await setStandbyForStatement(backup, null).run();
  await main.prepare("UPDATE monitors SET name = 'Job renamed - Example' WHERE id = 'm1'").run();
  const renamed = payloadOf(await buildSnapshot(main, "main-1"));
  const refused = await applySync(backup, renamed, { target: "cloudflare", now: H + MIN });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, "no_alert_channel");
  assert.equal(refused.body.message, "On the backup, open Settings. Under Backup mode, choose the monitor that watches the main Canary, and give it an alert channel.");
  const kept = await getMonitor(backup, copied.id);
  assert.equal(kept.name, "Job - Example");
  assert.equal(kept.notify_webhook_url, fake.url("/hook/backup-home"));
  // With standby_for unset the copy still alerts at once through the channel it kept.
  const context = await readSchedulerContext(backup);
  await applyPush(backup, copied.id, { status: "up", at: H - 10_000 }, context);
  await applyPush(backup, copied.id, { status: "down", at: H - 5_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    now: H + 1_000,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/backup-home").some((m) =>
    (m.monitor as { id: string }).id === copied.id &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "the copied monitor alerted at once through its kept channel");
  // The backup dashboard says why, and a main copy attempt stores the same reason.
  const backupStatus = (await (await call(envFor(backend), "GET", "/api/v1/sync")).json()) as { channel_problem: string | null; role: string };
  assert.equal(backupStatus.role, "backup");
  assert.equal(backupStatus.channel_problem, "On the backup, open Settings. Under Backup mode, choose the monitor that watches the main Canary, and give it an alert channel.");
  // A backup with standby_for unset still does not send its own settings as a main.
  const backupOutbound = await prepareSync(backup, {
    token: SYNC_TOKEN,
    heartbeatUrl: "http://backup.example/api/push/home-token-00000001?status=up",
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + MIN,
    timeoutMs: 500,
    allowPrivateTargets: true,
  });
  assert.equal(backupOutbound.configured, false);
  const backupEnv = envFor(backend);
  const mainEnv = envFor(backend, { DB: main, SYNC_URL: "https://backup.example" });
  const fetchLike: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "backup.example") return app.fetch(new Request(url, init), backupEnv);
    throw new Error("unexpected request");
  };
  await main
    .prepare("INSERT INTO settings (key, value) VALUES ('sync_out', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify({
      main_id: "main-1",
      first_attempt_at: H,
      last_attempt_at: H,
      last_success_at: H,
      last_success_fingerprint: first.fingerprint,
      last_error: null,
      last_copy: null,
    }))
    .run();
  const prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "http://backup.example/api/push/home-token-00000001?status=up",
    fetch: fetchLike,
    now: H + 2 * MIN,
    timeoutMs: 500,
    allowPrivateTargets: true,
  });
  await runPreparedSync(main, prepared, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "http://backup.example/api/push/home-token-00000001?status=up",
    fetch: fetchLike,
    now: H + 2 * MIN,
    timeoutMs: 500,
    allowPrivateTargets: true,
  });
  const mainStatus = (await (await call(mainEnv, "GET", "/api/v1/sync")).json()) as { error: { message: string } | null };
  assert.equal(mainStatus.error?.message, "On the backup, open Settings. Under Backup mode, choose the monitor that watches the main Canary, and give it an alert channel.");

  // A standby monitor with no channel is refused too; deleting it keeps the channel.
  await backup.prepare("UPDATE monitors SET notify_type = NULL, notify_webhook_url = NULL WHERE id = 'home'").run();
  await setStandbyForStatement(backup, "home").run();
  const noChannel = await applySync(backup, renamed, { target: "cloudflare", now: H + 3 * MIN });
  assert.equal(noChannel.status, 400);
  assert.equal(noChannel.body.error, "no_alert_channel");
  await backup.prepare("UPDATE monitors SET notify_type = 'webhook', notify_webhook_url = ? WHERE id = 'home'").bind(fake.url("/hook/backup-home")).run();
  assert.equal((await applySync(backup, renamed, { target: "cloudflare", now: H + 4 * MIN })).status, 200);
  await backup.prepare("DELETE FROM monitors WHERE id = 'home'").run();
  assert.equal((await getMonitor(backup, copied.id)).notify_webhook_url, fake.url("/hook/backup-home"));
  await setStandbyForStatement(backup, "home").run();
  const deletedStandby = await applySync(backup, { ...renamed, fingerprint: "later" }, { target: "cloudflare", now: H + 5 * MIN });
  assert.equal(deletedStandby.status, 400);
  assert.equal(deletedStandby.body.error, "no_alert_channel");
  assert.equal((await getMonitor(backup, copied.id)).notify_webhook_url, fake.url("/hook/backup-home"));
});

both("the backup's own address is skipped and listed as the backup itself", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "cloud-canary",
    name: "Cloud Canary - Example",
    type: "pull",
    url: "https://backup.example/api/health",
    interval_seconds: 60,
  });
  await insertMonitor(main, {
    id: "ping-check",
    name: "Ping service - Example",
    type: "pull",
    url: "https://ping.example/health",
    interval_seconds: 60,
  });
  await insertMonitor(main, {
    id: "other-host",
    name: "Backup other name - Example",
    type: "pull",
    url: "https://backup-alt.example/api/health",
    interval_seconds: 60,
  });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  const prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://ping.example/api/push/token",
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.ok(prepared.snapshot);
  assert.deepEqual(prepared.snapshot.skipped.map((s) => [s.name, s.reason]).sort(), [
    ["Cloud Canary - Example", "backup"],
    ["Ping service - Example", "backup"],
  ]);
  assert.deepEqual(prepared.snapshot.monitors.map((m) => m.id), ["other-host"]);
  const result = await applySync(backup, payloadOf(prepared.snapshot), { target: "cloudflare", now: H });
  assert.equal(result.status, 200);
  const skipped = (await readSyncIn(backup)).last_copy?.skipped ?? [];
  assert.deepEqual(skipped.map((s) => [s.name, s.reason]).sort(), [
    ["Cloud Canary - Example", "backup"],
    ["Ping service - Example", "backup"],
  ]);
  const status = (await (await call(envFor(backend), "GET", "/api/v1/sync")).json()) as { skipped: { name: string; reason: string }[] };
  assert.deepEqual(status.skipped.map((s) => [s.name, s.reason]).sort(), [
    ["Cloud Canary - Example", "backup"],
    ["Ping service - Example", "backup"],
  ]);
  // The backup-self check is not counted among the unwatched home checks.
  const note = mainNote(
    standbyView("home", new Map([["home", {
      id: "home", type: "push", paused: 0, state: "up", own_state: "down", own_message: "missed push",
      own_at: H, interval_seconds: 60, grace_seconds: 240, notify_type: "webhook", up_since: H, copied_from: null,
    }]]), H + 10 * MIN)!,
    undefined,
    "down",
    0,
    { home: skipped.filter((s) => s.reason === "home").length, selfSigned: skipped.filter((s) => s.reason === "self-signed").length },
  );
  assert.doesNotMatch(note.text, /watched/);
});

both("a lost edit is not recorded as success and is applied on the next copy", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  await insertMonitor(main, { id: "m2", name: "Other job - Example", type: "push", push_token: "push-token-main-0002" });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  const first = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, first, { target: "cloudflare", now: H })).status, 200);
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;

  // A push lands between the read and the write batch: the rev guard loses the edit.
  let raced = false;
  const racing: DbAdapter = {
    prepare: (query: string) => backup.prepare(query),
    async batch(statements) {
      if (!raced) {
        raced = true;
        await backup.prepare("UPDATE monitors SET rev = ? WHERE id = ?").bind("other-writer", copied.id).run();
      }
      return backup.batch(statements);
    },
  };
  const changed = { ...first, fingerprint: "changed", monitors: [{ ...first.monitors[0], name: "Job renamed - Example" }] };
  const lost = await applySync(racing, changed, { target: "cloudflare", now: H + MIN });
  assert.equal(lost.status, 409);
  assert.equal(lost.body.error, "conflict");
  const afterLost = await getMonitor(backup, copied.id);
  assert.equal(afterLost.name, "Job - Example");
  const state = await readSyncIn(backup);
  assert.equal(state.last_success_at, H);
  assert.equal(state.last_success_fingerprint, first.fingerprint);
  assert.equal(state.last_error?.code, "conflict");
  // The next attempt applies it.
  const retried = await applySync(backup, changed, { target: "cloudflare", now: H + 2 * MIN });
  assert.equal(retried.status, 200);
  assert.equal((await getMonitor(backup, copied.id)).name, "Job renamed - Example");
  assert.equal((await readSyncIn(backup)).last_error, null);

  // The read-back also notices a lost pause and a lost deletion.
  await main.prepare("UPDATE monitors SET paused = 1, pause_reason = 'manual' WHERE id = 'm1'").run();
  const pausedPayload = payloadOf(await buildSnapshot(main, "main-1"));
  let pausedRaced = false;
  const pauseRacing: DbAdapter = {
    prepare: (query: string) => backup.prepare(query),
    async batch(statements) {
      if (!pausedRaced) {
        pausedRaced = true;
        await backup.prepare("UPDATE monitors SET rev = ? WHERE id = ?").bind("other-writer-2", copied.id).run();
      }
      return backup.batch(statements);
    },
  };
  const lostPause = await applySync(pauseRacing, pausedPayload, { target: "cloudflare", now: H + 3 * MIN });
  assert.equal(lostPause.status, 409);
  assert.equal((await getMonitor(backup, copied.id)).paused, 0);
  assert.equal((await applySync(backup, pausedPayload, { target: "cloudflare", now: H + 4 * MIN })).status, 200);
  assert.equal((await getMonitor(backup, copied.id)).paused, 1);

  await main.prepare("DELETE FROM monitors WHERE id = 'm1'").run();
  const deletedPayload = payloadOf(await buildSnapshot(main, "main-1"));
  const originals = new WeakMap<DbStatement, DbStatement>();
  const queries = new WeakMap<DbStatement, string>();
  const wrapStatement = (statement: DbStatement, query: string): DbStatement => {
    const wrapped: DbStatement = {
      bind: (...values: unknown[]) => {
        const bound = statement.bind(...values);
        const next = wrapStatement(bound, query);
        originals.set(next, bound);
        return next;
      },
      first: statement.first.bind(statement),
      all: statement.all.bind(statement),
      run: statement.run.bind(statement),
    };
    queries.set(wrapped, query);
    return wrapped;
  };
  const noDelete: DbAdapter = {
    prepare: (query: string) => wrapStatement(backup.prepare(query), query),
    async batch(statements) {
      const kept = statements.filter((statement) => !(queries.get(statement) ?? "").includes("DELETE FROM monitors"));
      return backup.batch(kept.map((statement) => originals.get(statement) ?? statement));
    },
  };
  const lostDelete = await applySync(noDelete, deletedPayload, { target: "cloudflare", now: H + 5 * MIN });
  assert.equal(lostDelete.status, 409);
  assert.ok((await backup.prepare("SELECT 1 FROM monitors WHERE id = ?").bind(copied.id).first()) !== null);
  assert.equal((await applySync(backup, deletedPayload, { target: "cloudflare", now: H + 6 * MIN })).status, 200);
  assert.equal(await backup.prepare("SELECT 1 FROM monitors WHERE id = ?").bind(copied.id).first(), null);
});

both("an interval change moves the copy's pending deadline and a changed channel reaches copies", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main-job"),
  });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/old-channel"),
  });
  await setStandbyForStatement(backup, "home").run();
  const first = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, first, { target: "cloudflare", now: H })).status, 200);
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  await backup
    .prepare("UPDATE monitors SET state = 'up', last_state = 'up', own_state = 'up', own_at = ?, deadline_at = ?, evaluated_at = ? WHERE id = ?")
    .bind(H, H + 2 * MIN, H, copied.id)
    .run();
  await main.prepare("UPDATE monitors SET interval_seconds = 120 WHERE id = 'm1'").run();
  const changed = await applySync(backup, payloadOf(await buildSnapshot(main, "main-1")), { target: "cloudflare", now: H + 30_000 });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const moved = await getMonitor(backup, copied.id);
  assert.equal(moved.interval_seconds, 120);
  assert.equal(moved.state, "up");
  assert.equal(moved.deadline_at, H + 30_000 + (120 + 60) * 1000);

  // Changing the channel on the backup's Home Canary reaches copied monitors on the next backup tick.
  const nodeEnv = envFor(backend, { TARGET: "node" });
  const edited = await call(nodeEnv, "PATCH", "/api/v1/monitors/home", ADMIN_TOKEN, {
    notify_webhook_url: fake.url("/hook/new-channel"),
  });
  assert.equal(edited.status, 200, await edited.clone().text());
  assert.equal((await getMonitor(backup, copied.id)).notify_webhook_url, fake.url("/hook/old-channel"));
  const backupTick = (at: number) =>
    runScheduledTick(backup, {
      limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      syncToken: SYNC_TOKEN,
      now: at,
      log: () => undefined,
    });
  await backupTick(H + MIN);
  assert.equal((await getMonitor(backup, copied.id)).notify_webhook_url, fake.url("/hook/new-channel"));
  // Removing it does not clear the channel the copies already have.
  const removed = await call(nodeEnv, "PATCH", "/api/v1/monitors/home", ADMIN_TOKEN, { notify_type: null });
  assert.equal(removed.status, 200);
  await backupTick(H + 2 * MIN);
  assert.equal((await getMonitor(backup, copied.id)).notify_webhook_url, fake.url("/hook/new-channel"));
});

test("the main redacts secrets from an error message sent by the backup", async () => {
  const db = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(db);
    await insertMonitor(db, {
      id: "m1",
      name: "Job - Example",
      type: "push",
      push_token: "push-token-main-0001",
    });
    const logs: string[] = [];
    const fetchLike: FetchLike = async () => new Response(JSON.stringify({
      ok: false,
      error: "bad",
      message: `refused token ${SYNC_TOKEN} and push-token-main-0001`,
    }), { status: 400, headers: { "content-type": "application/json" } });
    const options = {
      token: SYNC_TOKEN,
      syncUrl: "https://backup.example",
      heartbeatUrl: "http://backup.example/api/push/tok?status=up",
      fetch: fetchLike,
      now: H,
      timeoutMs: 500,
      allowPrivateTargets: true,
      log: (message: string) => logs.push(message),
    };
    const prepared = await prepareSync(db, options);
    const state = await runPreparedSync(db, prepared, options);
    assert.equal(state?.last_error?.code, "bad");
    assert.ok(state?.last_error?.message.includes("[removed]"));
    assert.ok(!state?.last_error?.message.includes(SYNC_TOKEN));
    assert.ok(!state?.last_error?.message.includes("push-token-main-0001"));
    assert.ok(logs.every((line) => !line.includes(SYNC_TOKEN) && !line.includes("push-token-main-0001")));
  } finally {
    db.close();
  }
});


// ---------------------------------------------------------------- SYNC_URL and unknown lookups

both("SYNC_URL says who sends and who accepts, and both sides with the same settings refuse copies", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    push_token: "push-token-main-0001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main-job"),
  });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  const mainEnv = envFor(backend, { DB: main, SYNC_URL: "https://backup.example" });
  const backupEnv = envFor(backend, { DB: backup });
  const mainStatus = (await (await call(mainEnv, "GET", "/api/v1/sync")).json()) as { role: string; configured: boolean; url_problem: string | null };
  assert.equal(mainStatus.role, "main");
  assert.equal(mainStatus.configured, true);
  assert.equal(mainStatus.url_problem, null);
  const backupStatus = (await (await call(backupEnv, "GET", "/api/v1/sync")).json()) as { role: string; configured: boolean };
  assert.equal(backupStatus.role, "backup");
  assert.equal(backupStatus.configured, true);

  // A Canary with SYNC_URL set never accepts a copy, even with the right token.
  const payload = payloadOf(await buildSnapshot(main, "main-1"));
  const refused = await call(mainEnv, "POST", "/api/v1/sync", SYNC_TOKEN, payload);
  assert.equal(refused.status, 409);
  const refusedBody = (await refused.json()) as { error: string; message: string };
  assert.equal(refusedBody.error, "sync_url_set");
  assert.match(refusedBody.message, /SYNC_URL/);
  const accepted = await call(backupEnv, "POST", "/api/v1/sync", SYNC_TOKEN, payload);
  assert.equal(accepted.status, 200);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 1);

  // Both sides with the same settings: neither accepts.
  const sameEnv = envFor(backend, { DB: backup, SYNC_URL: "https://backup.example" });
  const bothRefused = await call(sameEnv, "POST", "/api/v1/sync", SYNC_TOKEN, payload);
  assert.equal(bothRefused.status, 409);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 1);
  assert.equal(((await (await call(sameEnv, "GET", "/api/v1/sync")).json()) as { role: string }).role, "main");

  // URL rules: https, localhost http for tests, no path or query, no credentials.
  assert.equal(checkSyncUrl("https://backup.example").ok, true);
  assert.equal(checkSyncUrl("http://127.0.0.1:8787").ok, true);
  assert.equal(checkSyncUrl("http://localhost:8787").ok, true);
  assert.equal(checkSyncUrl("http://backup.example").ok, false);
  assert.equal(checkSyncUrl("https://backup.example/path").ok, false);
  assert.equal(checkSyncUrl("https://user:pass@backup.example").ok, false);
  const badUrl = envFor(backend, { DB: main, SYNC_URL: "http://backup.example" });
  const badStatus = (await (await call(badUrl, "GET", "/api/v1/sync")).json()) as { configured: boolean; url_problem: string | null; role: string };
  assert.equal(badStatus.role, "main");
  assert.equal(badStatus.configured, false);
  assert.match(String(badStatus.url_problem), /https/);
  // A short token reports its own reason.
  const shortToken = envFor(backend, { DB: main, SYNC_URL: "https://backup.example", SYNC_TOKEN: "short" });
  const shortStatus = (await (await call(shortToken, "GET", "/api/v1/sync")).json()) as { configured: boolean; token_problem: string | null };
  assert.equal(shortStatus.configured, false);
  assert.equal(shortStatus.token_problem, `SYNC_TOKEN is too short (at least ${SYNC_TOKEN_MIN_LENGTH} characters)`);
  const spaceToken = envFor(backend, { DB: main, SYNC_URL: "https://backup.example", SYNC_TOKEN: "has a space in the token value" });
  const spaceStatus = (await (await call(spaceToken, "GET", "/api/v1/sync")).json()) as { token_problem: string | null };
  assert.equal(spaceStatus.token_problem, "SYNC_TOKEN contains whitespace");
  // SYNC_URL set refuses a copy even before any token is configured there.
  const mainNoToken = envFor(backend, { DB: main, SYNC_URL: "https://backup.example", SYNC_TOKEN: undefined });
  const noTokenCopy = await call(mainNoToken, "POST", "/api/v1/sync", SYNC_TOKEN, payload);
  assert.equal(noTokenCopy.status, 409);
});

both("a third-party HEARTBEAT_URL receives no copy, and copies go only to SYNC_URL", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    push_token: "push-token-main-0001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main-job"),
  });
  // A Canary with a heartbeat to an outside service and a token, but no SYNC_URL, sends no copy.
  const requests: string[] = [];
  const fetchLike: FetchLike = async (input) => {
    requests.push(String(input));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  await runScheduledTick(main, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    heartbeatUrl: "https://ping.example/abc",
    syncToken: SYNC_TOKEN,
    fetch: fetchLike,
    now: H,
    log: () => undefined,
  });
  assert.equal(requests.filter((url) => url.includes("/api/v1/sync")).length, 0);
  assert.equal(requests.filter((url) => url.startsWith("https://ping.example/abc")).length, 1);
  assert.equal(await readSyncOut(main), null);

  // With SYNC_URL set, the copy goes to its origin and the heartbeat still goes to the third party.
  requests.length = 0;
  await runScheduledTick(main, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    heartbeatUrl: "https://ping.example/abc",
    syncToken: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    fetch: fetchLike,
    now: H,
    log: () => undefined,
  });
  assert.equal(requests.filter((url) => url.startsWith("https://backup.example/api/v1/sync")).length, 1);
  assert.equal(requests.filter((url) => url.startsWith("https://ping.example/abc")).length, 1);
  assert.equal(requests.filter((url) => url.startsWith("https://ping.example/api/v1/sync")).length, 0);

  // Redirects are not followed.
  const redirects: string[] = [];
  const redirectFetch: FetchLike = async (input) => {
    redirects.push(String(input));
    return new Response("", { status: 302, headers: { location: "https://elsewhere.example/api/v1/sync" } });
  };
  const prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://ping.example/abc",
    fetch: redirectFetch,
    now: H + MIN,
    timeoutMs: 500,
    allowPrivateTargets: true,
  });
  const state = await runPreparedSync(main, prepared, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://ping.example/abc",
    fetch: redirectFetch,
    now: H + MIN,
    timeoutMs: 500,
    allowPrivateTargets: true,
  });
  assert.equal(redirects.length, 1);
  assert.equal(state?.last_error?.code, "http_302");
  void backup;
});

both("a name that cannot be looked up is kept, listed only without a copy, and retried", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m-push",
    name: "Backup job - Example",
    type: "push",
    push_token: "push-token-main-0001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main-job"),
  });
  for (const [id, name] of [["site-a", "Site A - Example"], ["site-b", "Site B - Example"], ["site-c", "Site C - Example"]] as const) {
    await insertMonitor(main, {
      id,
      name,
      type: "pull",
      url: `https://${id}.example.test/`,
      interval_seconds: 60,
      notify_type: "webhook",
      notify_webhook_url: fake.url(`/hook/main-${id}`),
    });
  }
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await insertWindow(main, { id: "w-all", name: "All - Example", monitor_ids: null });
  await setStandbyForStatement(backup, "home").run();
  await setMainId(main, "main-1");

  const publicHost = async (host: string): Promise<string[]> =>
    host === "site-a.example.test" || host === "site-b.example.test" || host === "site-c.example.test"
      ? ["93.184.216.34"]
      : [];
  // One lookup fails at the first copy: it is not created and is listed as unknown.
  let resolver: ResolveHost = async (host) => {
    if (host === "site-a.example.test") throw new Error("DNS timeout");
    return publicHost(host);
  };
  let prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolver,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.deepEqual(prepared.snapshot?.keep, [{ id: "site-a", name: "Site A - Example", since: H }]);
  let result = await applySync(backup, payloadOf(prepared.snapshot!), { target: "cloudflare", now: H });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual((result.body.keep as { name: string; since: number; kept: boolean }[]).map((k) => [k.name, k.since, k.kept]), [["Site A - Example", H, false]]);
  assert.ok((result.body.skipped as { name: string; reason: string }[]).some((s) => s.name === "Site A - Example" && s.reason === "unknown"));
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from = 'site-a'").first<{ n: number }>().then((r) => r?.n), 0);
  const copiedA = await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'site-b'").first<MonitorRecord>();
  assert.ok(copiedA);
  const backupStatusUnknown = (await (await call(envFor(backend), "GET", "/api/v1/sync")).json()) as { keep: { name: string; since: number; kept: boolean }[] };
  assert.deepEqual(backupStatusUnknown.keep, [{ name: "Site A - Example", since: H, kept: false }]);
  // Record the first unknown time on the main, as a real main does after its attempt.
  const outRow = await main.prepare("SELECT value FROM settings WHERE key = 'sync_out'").first<{ value: string }>();
  const outState = JSON.parse(outRow!.value) as Record<string, unknown>;
  outState.unknown = [{ id: "site-a", name: "Site A - Example", since: H }];
  await main.prepare("UPDATE settings SET value = ? WHERE key = 'sync_out'").bind(JSON.stringify(outState)).run();

  // Later, all names resolve: site-a is created, and a failure with a held alert is in progress.
  resolver = publicHost;
  prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolver,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + MIN,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.deepEqual(prepared.snapshot?.keep, []);
  assert.equal((await applySync(backup, payloadOf(prepared.snapshot!), { target: "cloudflare", now: H + MIN })).status, 200);
  const rowA = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'site-a'").first<MonitorRecord>())!;
  const windowAll = await backup.prepare("SELECT monitor_ids FROM maintenance_windows WHERE copied_from = 'w-all'").first<{ monitor_ids: string }>();
  assert.ok((JSON.parse(windowAll!.monitor_ids) as string[]).includes(rowA.id));
  await backup
    .prepare("UPDATE monitors SET state = 'down', last_state = 'down', own_state = 'down', own_at = ?, up_since = ?, evaluated_at = ? WHERE id = ?")
    .bind(H - MIN, H - MIN, H - MIN, rowA.id)
    .run();
  await backup
    .prepare("INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at, skipped, sent_state) VALUES (?, 2, ?, ?, 'digest', ?, 0, 'down')")
    .bind(rowA.id, H + MIN, 10, H)
    .run();
  await backup
    .prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, sent_at, attempts, next_attempt_at) VALUES (?, 'up', 'down', 'msg', ?, NULL, 0, ?)")
    .bind(rowA.id, H, H)
    .run();
  const beforeA = await getMonitor(backup, rowA.id);
  const beforeAlerts = await backup.prepare("SELECT COUNT(*) AS n FROM alerts WHERE monitor_id = ?").bind(rowA.id).first<{ n: number }>();

  // Several lookups fail later: existing copies stay exactly as they are, still watched and holding their alert.
  resolver = async (host) => {
    if (host === "site-a.example.test" || host === "site-b.example.test") throw new Error("DNS timeout");
    return publicHost(host);
  };
  await main.prepare("UPDATE monitors SET name = 'Site C renamed - Example' WHERE id = 'site-c'").run();
  prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolver,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + 2 * MIN,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.deepEqual(prepared.snapshot?.keep.map((k) => k.id), ["site-a", "site-b"]);
  result = await applySync(backup, payloadOf(prepared.snapshot!), { target: "cloudflare", now: H + 2 * MIN });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((result.body.skipped as { reason: string }[]).some((s) => s.reason === "unknown"), false);
  assert.deepEqual(
    (result.body.keep as { name: string; since: number; kept: boolean }[]).map((k) => [k.name, k.since, k.kept]),
    [["Site A - Example", H, true], ["Site B - Example", H + 2 * MIN, true]],
  );
  const keptWindow = await backup.prepare("SELECT monitor_ids FROM maintenance_windows WHERE copied_from = 'w-all'").first<{ monitor_ids: string }>();
  assert.ok((JSON.parse(keptWindow!.monitor_ids) as string[]).includes(rowA.id), "kept monitor stays in the all-monitors window");
  const backupStatusKept = (await (await call(envFor(backend), "GET", "/api/v1/sync")).json()) as { keep: { name: string; since: number; kept: boolean }[] };
  assert.deepEqual(backupStatusKept.keep, [
    { name: "Site A - Example", since: H, kept: true },
    { name: "Site B - Example", since: H + 2 * MIN, kept: true },
  ]);
  assert.deepEqual(await getMonitor(backup, rowA.id), beforeA);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM alerts WHERE monitor_id = ?").bind(rowA.id).first<{ n: number }>().then((r) => r?.n), beforeAlerts?.n);
  assert.equal((await getMonitor(backup, copiedA.id)).name, "Site B - Example");

  // All lookups fail right after a restart (a fresh snapshot, no memory): nothing is deleted.
  resolver = async () => {
    throw new Error("DNS timeout after restart");
  };
  prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolver,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + 3 * MIN,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.equal(prepared.snapshot?.monitors.some((m) => m.type === "pull"), false);
  assert.deepEqual(prepared.snapshot?.keep.map((k) => k.id).sort(), ["site-a", "site-b", "site-c"]);
  result = await applySync(backup, payloadOf(prepared.snapshot!), { target: "cloudflare", now: H + 3 * MIN });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(await getMonitor(backup, rowA.id), beforeA);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM alerts WHERE monitor_id = ?").bind(rowA.id).first<{ n: number }>().then((r) => r?.n), beforeAlerts?.n);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IN ('site-a','site-b','site-c')").first<{ n: number }>().then((r) => r?.n), 3);

  // The held alert is still delivered when the main goes silent.
  await backup
    .prepare("UPDATE monitors SET state = 'up', own_state = 'up', own_message = '', own_at = ?, deadline_at = ? WHERE id = 'home'")
    .bind(H + 3 * MIN, H + 3 * MIN + 300_000)
    .run();
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    now: H + 10 * MIN,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/backup-home").some((m) =>
    (m.monitor as { id: string }).id === rowA.id &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ));

  // When a name resolves home, its copy is deleted as a home check.
  resolver = async (host) => (host === "site-a.example.test" ? ["192.168.1.20"] : publicHost(host));
  prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolver,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + 4 * MIN,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.deepEqual(prepared.snapshot?.keep, []);
  result = await applySync(backup, payloadOf(prepared.snapshot!), { target: "cloudflare", now: H + 4 * MIN });
  assert.equal(result.status, 200);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from = 'site-a'").first<{ n: number }>().then((r) => r?.n), 0);
  // A monitor deleted on the main is still deleted.
  await main.prepare("DELETE FROM monitors WHERE id = 'site-c'").run();
  prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: publicHost,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + 5 * MIN,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.equal((await applySync(backup, payloadOf(prepared.snapshot!), { target: "cloudflare", now: H + 5 * MIN })).status, 200);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from = 'site-c'").first<{ n: number }>().then((r) => r?.n), 0);
});

both("all web lookups failing at the first copy copies nothing and is not refused as empty", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "site-a", name: "Site A - Example", type: "pull", url: "https://a.example.test/", interval_seconds: 60 });
  await insertMonitor(main, { id: "site-b", name: "Site B - Example", type: "pull", url: "https://b.example.test/", interval_seconds: 60 });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  await setMainId(main, "main-1");
  const resolver: ResolveHost = async () => [];
  const prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolver,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.equal(prepared.snapshot?.monitors.length, 0);
  assert.deepEqual(prepared.snapshot?.keep.map((k) => k.id), ["site-a", "site-b"]);
  const result = await applySync(backup, payloadOf(prepared.snapshot!), { target: "cloudflare", now: H });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.monitors, 0);
  assert.deepEqual(
    (result.body.keep as { name: string; since: number; kept: boolean }[]).map((k) => [k.name, k.since, k.kept]),
    [["Site A - Example", H, false], ["Site B - Example", H, false]],
  );
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 0);
  const status = await readSyncIn(backup);
  assert.equal(status.last_copy?.skipped.filter((s) => s.reason === "unknown").length, 2);

  // Once copies exist, an all-unknown copy is not an empty copy: it keeps them.
  const resolved: ResolveHost = async () => ["93.184.216.34"];
  const publicPrepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolved,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + MIN,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.equal((await applySync(backup, payloadOf(publicPrepared.snapshot!), { target: "cloudflare", now: H + MIN })).status, 200);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 2);
  const unknownPrepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolver,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + 2 * MIN,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.equal(unknownPrepared.snapshot?.monitors.length, 0);
  const keptAgain = await applySync(backup, payloadOf(unknownPrepared.snapshot!), { target: "cloudflare", now: H + 2 * MIN });
  assert.equal(keptAgain.status, 200, JSON.stringify(keptAgain.body));
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from IS NOT NULL").first<{ n: number }>().then((r) => r?.n), 2);
});

both("a copy with an unknown lookup is retried once an hour, and on a change", async (backend) => {
  const { main } = sides(backend);
  await insertMonitor(main, { id: "site-a", name: "Site A - Example", type: "pull", url: "https://a.example.test/", interval_seconds: 60 });
  const resolver: ResolveHost = async () => {
    throw new Error("DNS timeout");
  };
  const prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolver,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  const fetchLike: FetchLike = async () => new Response(JSON.stringify({
    ok: true,
    version: 1,
    fingerprint: prepared.snapshot!.fingerprint,
    at: H,
    monitors: 0,
    windows: 0,
    skipped: [{ name: "Site A - Example", reason: "unknown" }],
    unheard_push: [],
    keep: [{ name: "Site A - Example", since: H, kept: true }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  const options = {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: resolver,
    fetch: fetchLike,
    now: H,
    timeoutMs: 500,
    allowPrivateTargets: false,
  };
  const state = await runPreparedSync(main, prepared, options);
  assert.deepEqual(state?.unknown, [{ id: "site-a", name: "Site A - Example", since: H }]);
  assert.deepEqual(state?.last_copy?.keep, [{ name: "Site A - Example", since: H, kept: true }]);
  // The main status reports the kept copy and since when.
  const mainStatus = (await (await call(envFor(backend, { DB: main, SYNC_URL: "https://backup.example" }), "GET", "/api/v1/sync")).json()) as { keep: { name: string; since: number; kept: boolean }[] };
  assert.deepEqual(mainStatus.keep, [{ name: "Site A - Example", since: H, kept: true }]);
  const soon = await prepareSync(main, { ...options, now: H + 10_000 });
  assert.equal(soon.due, false);
  const minuteLater = await prepareSync(main, { ...options, now: H + 60_000 });
  assert.equal(minuteLater.due, false);
  const almostHour = await prepareSync(main, { ...options, now: H + 3_599_000 });
  assert.equal(almostHour.due, false);
  const hourLater = await prepareSync(main, { ...options, now: H + 3_600_000 });
  assert.equal(hourLater.due, true);
  assert.equal(hourLater.snapshot?.keep[0].since, H, "the first unknown time is kept");
  // A change on the main makes a copy due at once.
  await main.prepare("UPDATE monitors SET name = 'Site A renamed - Example' WHERE id = 'site-a'").run();
  const changed = await prepareSync(main, { ...options, now: H + 3_601_000 });
  assert.equal(changed.due, true);
  // A failed hourly retry is followed by a minute retry, not another hour.
  const retryAt = H + 3_700_000;
  const hourRetry = await prepareSync(main, { ...options, now: retryAt });
  const failingFetch: FetchLike = async () => new Response(JSON.stringify({
    ok: false, error: "busy", message: "A copy is already being applied. Try again shortly.",
  }), { status: 409, headers: { "content-type": "application/json" } });
  const failed = await runPreparedSync(main, hourRetry, { ...options, fetch: failingFetch, now: retryAt });
  assert.equal(failed?.last_error?.code, "busy");
  const retrySoon = await prepareSync(main, { ...options, now: retryAt + 10_000 });
  assert.equal(retrySoon.due, false);
  const retryMinute = await prepareSync(main, { ...options, now: retryAt + 60_000 });
  assert.equal(retryMinute.due, true, "a failed hourly retry is retried after a minute");
});


// ---------------------------------------------------------------- final review points

both("Settings copy box appears only when a setting is set or copied monitors exist", async (backend) => {
  const { main, backup } = sides(backend);
  const none = envFor(backend, { DB: main, SYNC_TOKEN: undefined, SYNC_URL: undefined });
  const noneStatus = (await (await call(none, "GET", "/api/v1/sync")).json()) as {
    show: boolean; has_settings: boolean; configured: boolean; token_problem: string | null;
  };
  assert.equal(noneStatus.show, false);
  assert.equal(noneStatus.has_settings, false);
  assert.equal(noneStatus.configured, false);
  assert.equal(noneStatus.token_problem, "SYNC_TOKEN is not set here");

  const withToken = envFor(backend, { DB: main, SYNC_TOKEN: SYNC_TOKEN, SYNC_URL: undefined });
  const tokenStatus = (await (await call(withToken, "GET", "/api/v1/sync")).json()) as { show: boolean; has_settings: boolean; configured: boolean };
  assert.equal(tokenStatus.show, true);
  assert.equal(tokenStatus.has_settings, true);
  assert.equal(tokenStatus.configured, true);

  const withUrl = envFor(backend, { DB: main, SYNC_TOKEN: undefined, SYNC_URL: "https://backup.example" });
  const urlStatus = (await (await call(withUrl, "GET", "/api/v1/sync")).json()) as {
    show: boolean; has_settings: boolean; configured: boolean; token_problem: string | null;
  };
  assert.equal(urlStatus.show, true);
  assert.equal(urlStatus.has_settings, true);
  assert.equal(urlStatus.configured, false);
  assert.equal(urlStatus.token_problem, "SYNC_TOKEN is not set here");

  await insertMonitor(backup, {
    id: "copy-1",
    name: "Copied - Example",
    type: "push",
    push_token: "push-token-main-0001",
    copied_from: "main-1",
    sync_alerts: 1,
  });
  const copiesOnly = envFor(backend, { DB: backup, SYNC_TOKEN: undefined, SYNC_URL: undefined });
  const copiesStatus = (await (await call(copiesOnly, "GET", "/api/v1/sync")).json()) as {
    show: boolean; has_settings: boolean; configured: boolean; role: string;
  };
  assert.equal(copiesStatus.show, true);
  assert.equal(copiesStatus.has_settings, false);
  assert.equal(copiesStatus.configured, false);
  assert.equal(copiesStatus.role, "backup");
});

both("the backup says its token is missing, and the main stores that sentence", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  const backupNoToken = envFor(backend, { DB: backup, SYNC_TOKEN: undefined });
  const payload = payloadOf(await buildSnapshot(main, "main-1"));
  const response = await call(backupNoToken, "POST", "/api/v1/sync", SYNC_TOKEN, payload);
  assert.equal(response.status, 503);
  assert.equal(((await response.json()) as { message: string }).message, "The backup has no SYNC_TOKEN");
  const backupShort = envFor(backend, { DB: backup, SYNC_TOKEN: "short" });
  const shortResponse = await call(backupShort, "POST", "/api/v1/sync", SYNC_TOKEN, payload);
  assert.equal(shortResponse.status, 503);
  assert.equal(
    ((await shortResponse.json()) as { message: string }).message,
    `The backup's SYNC_TOKEN is too short (at least ${SYNC_TOKEN_MIN_LENGTH} characters)`,
  );

  const backupEnv = backupNoToken;
  const fetchLike: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "backup.example") return app.fetch(new Request(url, init), backupEnv);
    throw new Error("unexpected request");
  };
  const options = {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    fetch: fetchLike,
    now: H,
    timeoutMs: 500,
    allowPrivateTargets: true,
  };
  const prepared = await prepareSync(main, options);
  const state = await runPreparedSync(main, prepared, options);
  assert.equal(state?.last_error?.message, "The backup has no SYNC_TOKEN");
  const mainStatus = (await (await call(envFor(backend, { DB: main, SYNC_URL: "https://backup.example" }), "GET", "/api/v1/sync")).json()) as {
    error: { message: string } | null;
  };
  assert.equal(mainStatus.error?.message, "The backup has no SYNC_TOKEN");
});

both("degraded because of the copy follows one rule for SYNC_URL", async (backend) => {
  const { main } = sides(backend);
  const cases = [
    { name: "no SYNC_URL (copy off on purpose)", token: SYNC_TOKEN, url: undefined, lastSuccess: H, expect: false },
    { name: "neither setting", token: undefined, url: undefined, lastSuccess: H, expect: false },
    { name: "no SYNC_TOKEN", token: undefined, url: "https://backup.example", lastSuccess: H, expect: true },
    { name: "bad SYNC_URL set", token: SYNC_TOKEN, url: "http://backup.example", lastSuccess: H, expect: true },
    { name: "short SYNC_TOKEN", token: "short", url: "https://backup.example", lastSuccess: H, expect: true },
    { name: "backup refusing", token: SYNC_TOKEN, url: "https://backup.example", lastSuccess: H, expect: true, error: true },
    { name: "never succeeded", token: undefined, url: "https://backup.example", lastSuccess: null, expect: false },
  ] as const;
  for (const testCase of cases) {
    await main.batch([
      main.prepare("DELETE FROM settings WHERE key = 'sync_out'"),
      main.prepare("DELETE FROM settings WHERE key = 'heartbeat_degraded'"),
      main.prepare("INSERT INTO settings (key, value) VALUES ('sync_out', ?)").bind(JSON.stringify({
        main_id: "main-1",
        first_attempt_at: H,
        last_attempt_at: H,
        last_success_at: testCase.lastSuccess,
        last_success_fingerprint: testCase.lastSuccess === null ? null : "fp",
        last_error: "error" in testCase && testCase.error ? { code: "backup_unreachable", message: "The backup could not be reached." } : null,
        last_copy: null,
        unknown: [],
        needs_copy: false,
      })),
    ]);
    const run = (at: number) =>
      runScheduledTick(main, {
        limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
        alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
        subrequestLimit: Number.POSITIVE_INFINITY,
        heartbeatUrl: "https://beat.example/beat",
        syncToken: testCase.token,
        syncUrl: testCase.url,
        fetch: (() => Promise.resolve(new Response("{}", { status: 200 }))) as FetchLike,
        now: at,
        log: () => undefined,
      });
    assert.equal((await run(H + 2 * 86_400_000 - 60_000)).degraded, false, testCase.name);
    assert.equal((await run(H + 2 * 86_400_000)).degraded, testCase.expect, testCase.name);
    if (!testCase.expect) {
      assert.equal((await run(H + 400 * 86_400_000)).degraded, false, `${testCase.name} stays up`);
    }
  }
});

both("with the copy switched off, copied rows are editable and alert at once", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
    state: "up",
    own_state: "up",
    own_at: H - 20_000,
    deadline_at: H + 280_000,
    up_since: H,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-1",
    name: "Copied - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0001",
    copied_from: "main-1",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await insertWindow(backup, { id: "copy-w", name: "Copied window - Example", monitor_ids: ["copy-1"], copied_from: "main-w" });

  const off = envFor(backend, { SYNC_TOKEN: undefined });
  const list = (await (await call(off, "GET", "/api/v1/monitors")).json()) as { monitors: { id: string; copied: boolean; read_only: boolean }[] };
  const copied = list.monitors.find((m) => m.id === "copy-1")!;
  assert.equal(copied.copied, true);
  assert.equal(copied.read_only, false);
  assert.equal((await call(off, "PATCH", "/api/v1/monitors/copy-1", ADMIN_TOKEN, { name: "Renamed - Example" })).status, 200);
  assert.equal((await call(off, "POST", "/api/v1/monitors/copy-1/pause", ADMIN_TOKEN)).status, 200);
  assert.equal((await call(off, "POST", "/api/v1/monitors/copy-1/resume", ADMIN_TOKEN)).status, 200);
  assert.equal((await call(off, "PATCH", "/api/v1/maintenance-windows/copy-w", ADMIN_TOKEN, { name: "Window renamed" })).status, 200);
  assert.equal((await call(off, "DELETE", "/api/v1/maintenance-windows/copy-w", ADMIN_TOKEN)).status, 204);
  assert.equal((await call(off, "DELETE", "/api/v1/monitors/copy-1", ADMIN_TOKEN)).status, 204);

  // A backup made the new main (SYNC_URL set) can also edit and delete copied rows.
  await insertMonitor(backup, {
    id: "copy-2",
    name: "Copied 2 - Example",
    type: "push",
    push_token: "push-token-main-0002",
    copied_from: "main-2",
    sync_alerts: 1,
  });
  const newMain = envFor(backend, { SYNC_URL: "https://backup.example" });
  assert.equal((await call(newMain, "PATCH", "/api/v1/monitors/copy-2", ADMIN_TOKEN, { name: "Edited - Example" })).status, 200);
  assert.equal((await call(newMain, "DELETE", "/api/v1/monitors/copy-2", ADMIN_TOKEN)).status, 204);

  // With the copy on, a copied monitor alerts at once when the copy is switched off.
  await insertMonitor(backup, {
    id: "copy-3",
    name: "Copied 3 - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0003",
    copied_from: "main-3",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "copy-3", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "copy-3", { status: "down", at: H - 5_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: "",
    now: H,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/backup-home").some((m) =>
    (m.monitor as { id: string }).id === "copy-3" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "copied monitor alerts at once when the copy is off");

  // With the copy off, changing Home Canary's channel or standby_for leaves the copies alone.
  const nodeOff = envFor(backend, { SYNC_TOKEN: undefined, TARGET: "node" });
  assert.equal((await call(nodeOff, "PATCH", "/api/v1/monitors/copy-3", ADMIN_TOKEN, {
    notify_webhook_url: fake.url("/hook/copy-custom"),
  })).status, 200);
  assert.equal((await call(nodeOff, "PATCH", "/api/v1/monitors/home", ADMIN_TOKEN, {
    notify_webhook_url: fake.url("/hook/home-new"),
  })).status, 200);
  assert.equal((await getMonitor(backup, "copy-3")).notify_webhook_url, fake.url("/hook/copy-custom"));
  await insertMonitor(backup, {
    id: "home-2",
    name: "Second Home Canary - Example",
    type: "push",
    push_token: "home-token-00000002",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home-2"),
  });
  assert.equal((await call(nodeOff, "PATCH", "/api/v1/settings", ADMIN_TOKEN, { standby_for: "home-2" })).status, 200);
  assert.equal((await getMonitor(backup, "copy-3")).notify_webhook_url, fake.url("/hook/copy-custom"));

  // A backup made the main alerts at once too, with SYNC_URL set and a valid token.
  await insertMonitor(backup, {
    id: "copy-4",
    name: "Copied 4 - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0004",
    copied_from: "main-4",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  const context4 = await readSchedulerContext(backup);
  await applyPush(backup, "copy-4", { status: "up", at: H - 15_000 }, context4);
  await applyPush(backup, "copy-4", { status: "down", at: H - 5_000 }, context4);
  const routedFetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "backup.example") return new Response("{}", { status: 500 });
    return fetch(input, init);
  };
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    fetch: routedFetch,
    now: H,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/backup-home").some((m) =>
    (m.monitor as { id: string }).id === "copy-4" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "a backup made the main alerts at once");
});

both("a kept copy counts in the backup's keyword budget", async (backend) => {
  const { main, backup } = sides(backend);
  for (let i = 0; i < 4; i += 1) {
    await insertMonitor(main, {
      id: `k${i}`,
      name: `Keyword ${i} - Example`,
      type: "pull",
      url: `https://k${i}.example.test/`,
      interval_seconds: 60,
      keyword: "ready",
    });
  }
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  await setMainId(main, "main-1");
  const allPublic: ResolveHost = async () => ["93.184.216.34"];
  const first = await prepareSync(main, {
    token: SYNC_TOKEN, syncUrl: "https://backup.example", heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: allPublic, fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H, timeoutMs: 500, allowPrivateTargets: false,
  });
  assert.equal((await applySync(backup, payloadOf(first.snapshot!), { target: "cloudflare", now: H })).status, 200);

  // One kept keyword copy plus four new keyword monitors is over the 4-a-minute budget.
  await insertMonitor(main, {
    id: "k4", name: "Keyword 4 - Example", type: "pull", url: "https://k4.example.test/", interval_seconds: 60, keyword: "ready",
  });
  const oneUnknown: ResolveHost = async (host) => {
    if (host === "k0.example.test") throw new Error("DNS timeout");
    return ["93.184.216.34"];
  };
  const over = await prepareSync(main, {
    token: SYNC_TOKEN, syncUrl: "https://backup.example", heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: oneUnknown, fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + MIN, timeoutMs: 500, allowPrivateTargets: false,
  });
  assert.deepEqual(over.snapshot?.keep.map((k) => k.id), ["k0"]);
  const refused = await applySync(backup, payloadOf(over.snapshot!), { target: "cloudflare", now: H + MIN });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, "over_budget");
  // Removing the new monitor leaves four in all: accepted and k0 kept.
  await main.prepare("DELETE FROM monitors WHERE id = 'k4'").run();
  const fits = await prepareSync(main, {
    token: SYNC_TOKEN, syncUrl: "https://backup.example", heartbeatUrl: "https://backup.example/api/push/tok",
    resolveHost: oneUnknown, fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H + 2 * MIN, timeoutMs: 500, allowPrivateTargets: false,
  });
  assert.equal((await applySync(backup, payloadOf(fits.snapshot!), { target: "cloudflare", now: H + 2 * MIN })).status, 200);
});

both("the main does not follow a redirect from the backup", async (backend) => {
  const { main } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  let secondHits = 0;
  let firstHits = 0;
  const listen = (server: ReturnType<typeof createServer>): Promise<number> =>
    new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  const second = createServer((_request, response) => {
    secondHits += 1;
    response.end("{}");
  });
  const secondPort = await listen(second);
  const first = createServer((_request, response) => {
    firstHits += 1;
    response.writeHead(307, { location: `http://127.0.0.1:${secondPort}/api/v1/sync` }).end();
  });
  const firstPort = await listen(first);
  try {
    const options = {
      token: SYNC_TOKEN,
      syncUrl: `http://127.0.0.1:${firstPort}`,
      heartbeatUrl: "http://127.0.0.1:9/beat",
      fetch: fetch as FetchLike,
      now: H,
      timeoutMs: 500,
      allowPrivateTargets: true,
    };
    const prepared = await prepareSync(main, options);
    const state = await runPreparedSync(main, prepared, options);
    assert.equal(firstHits, 1);
    assert.equal(secondHits, 0, "the redirect target received nothing");
    assert.equal(state?.last_error?.code, "http_307");
  } finally {
    await new Promise<void>((resolve) => first.close(() => resolve()));
    await new Promise<void>((resolve) => second.close(() => resolve()));
  }
});

both("the main refuses a backup answer for a different copy", async (backend) => {
  const { main } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  const prepared = await prepareSync(main, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    now: H,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  const fetchLike: FetchLike = async () => new Response(JSON.stringify({
    ok: true, version: 1, fingerprint: "different", at: H, monitors: 1, windows: 0, skipped: [], unheard_push: [], keep: [],
  }), { status: 200, headers: { "content-type": "application/json" } });
  const state = await runPreparedSync(main, prepared, {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    fetch: fetchLike,
    now: H,
    timeoutMs: 500,
    allowPrivateTargets: false,
  });
  assert.equal(state?.last_error?.code, "bad_response");
  assert.equal(state?.last_success_at, null);
});

both("switching the copy on again restores copies deleted on the backup at the first copy", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    push_token: "push-token-main-0001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main-job"),
  });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  const backupEnv = envFor(backend, { DB: backup });
  const fetchLike: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "backup.example") return app.fetch(new Request(url, init), backupEnv);
    throw new Error("unexpected request");
  };
  const base = {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    fetch: fetchLike,
    timeoutMs: 500,
    allowPrivateTargets: true,
  };
  let prepared = await prepareSync(main, { ...base, now: H });
  assert.equal(prepared.due, true);
  await runPreparedSync(main, prepared, { ...base, now: H });
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from = 'm1'").first<{ n: number }>().then((r) => r?.n), 1);
  const firstState = await readSyncOut(main);
  assert.equal(firstState?.needs_copy, false);

  // Copy switched off on the main; a copied monitor is deleted on the backup.
  prepared = await prepareSync(main, { ...base, syncUrl: undefined, now: H + MIN });
  assert.equal(prepared.configured, false);
  assert.equal((await readSyncOut(main))?.needs_copy, true);
  await backup.prepare("DELETE FROM monitors WHERE copied_from = 'm1'").run();
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from = 'm1'").first<{ n: number }>().then((r) => r?.n), 0);

  // Copy on again: the first copy has the same fingerprint as before, and restores it.
  prepared = await prepareSync(main, { ...base, now: H + 2 * MIN });
  assert.equal(prepared.due, true);
  assert.equal(prepared.snapshot?.fingerprint, firstState?.last_success_fingerprint);
  await runPreparedSync(main, prepared, { ...base, now: H + 2 * MIN });
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from = 'm1'").first<{ n: number }>().then((r) => r?.n), 1);
  assert.equal((await readSyncOut(main))?.needs_copy, false);

  // The backup compares the rows it holds even when the fingerprint is unchanged.
  await backup.prepare("DELETE FROM monitors WHERE copied_from = 'm1'").run();
  const payload = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, payload, { target: "cloudflare", now: H + 3 * MIN })).status, 200);
  assert.equal(await backup.prepare("SELECT COUNT(*) AS n FROM monitors WHERE copied_from = 'm1'").first<{ n: number }>().then((r) => r?.n), 1);
});

both("switching the backup's copy off and on updates copied channels before the main dies", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main-job"),
  });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/old-channel"),
    state: "up",
    own_state: "up",
    own_at: H - 20_000,
    deadline_at: H + 280_000,
    up_since: H,
  });
  await setStandbyForStatement(backup, "home").run();
  const first = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, first, { target: "cloudflare", now: H })).status, 200);
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  assert.equal(copied.notify_webhook_url, fake.url("/hook/old-channel"));

  // Copy off on the backup: Home Canary's channel changes, copies keep the old one.
  const nodeOff = envFor(backend, { SYNC_TOKEN: undefined, TARGET: "node" });
  assert.equal((await call(nodeOff, "PATCH", "/api/v1/monitors/home", ADMIN_TOKEN, {
    notify_webhook_url: fake.url("/hook/new-channel"),
  })).status, 200);
  const offTick = (at: number) =>
    runScheduledTick(backup, {
      limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      syncToken: "",
      now: at,
      log: () => undefined,
    });
  await offTick(H + MIN);
  assert.equal((await getMonitor(backup, copied.id)).notify_webhook_url, fake.url("/hook/old-channel"));

  // Copy on again: the next backup tick moves copies to the new channel with no copy from the main.
  const onTick = (at: number) =>
    runScheduledTick(backup, {
      limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      syncToken: SYNC_TOKEN,
      now: at,
      log: () => undefined,
    });
  await onTick(H + 2 * MIN);
  assert.equal((await getMonitor(backup, copied.id)).notify_webhook_url, fake.url("/hook/new-channel"));

  // The main dies and a job fails: the alert arrives on the new channel, not the old.
  fake.reset();
  await backup
    .prepare("UPDATE monitors SET state = 'up', own_state = 'up', own_message = '', own_at = ?, deadline_at = ? WHERE id = 'home'")
    .bind(H + 2 * MIN, H + 2 * MIN + 300_000)
    .run();
  const context = await readSchedulerContext(backup);
  await applyPush(backup, copied.id, { status: "up", at: H + 2 * MIN + 10_000 }, context);
  await applyPush(backup, copied.id, { status: "down", at: H + 2 * MIN + 20_000 }, context);
  await onTick(H + 10 * MIN);
  const newMessages = fake.hooks("/hook/new-channel");
  assert.ok(newMessages.some((m) =>
    (m.monitor as { id: string }).id === copied.id &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "the failed job's alert arrives on the new channel");
  assert.equal(fake.hooks("/hook/old-channel").length, 0, "nothing goes to the old channel");
});

both("the tick channel update writes nothing when every copy already matches", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-1",
    name: "Copied - Example",
    type: "push",
    push_token: "push-token-main-0001",
    copied_from: "main-1",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  const run = (adapter: DbAdapter, syncToken: string) =>
    runScheduledTick(adapter, {
      limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      syncToken,
      now: H,
      log: () => undefined,
    });
  const offRecorder = recordingAdapter(backup);
  await run(offRecorder.adapter, "");
  const baseline = offRecorder.rowsWritten();
  const onRecorder = recordingAdapter(backup);
  await run(onRecorder.adapter, SYNC_TOKEN);
  assert.equal(onRecorder.rowsWritten(), baseline, "no channel write when nothing differs");
});

both("a failed attempt is retried after a minute even with no change, and keeps needs_copy", async (backend) => {
  const { main } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  const snapshot = await buildSnapshot(main, "main-1");
  const seed = async (state: Record<string, unknown>) => {
    await main.batch([
      main.prepare("DELETE FROM settings WHERE key = 'sync_out'"),
      main.prepare("INSERT INTO settings (key, value) VALUES ('sync_out', ?)").bind(JSON.stringify({
        main_id: "main-1", first_attempt_at: H, last_attempt_at: H, last_success_at: H,
        last_success_fingerprint: snapshot.fingerprint, last_error: null, last_copy: null, unknown: [], needs_copy: false,
        ...state,
      })),
    ]);
  };
  const options = {
    token: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    heartbeatUrl: "https://backup.example/api/push/tok",
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    timeoutMs: 500,
    allowPrivateTargets: false,
  };
  // No change, but a failed attempt: due after 60 s, not before.
  await seed({ last_error: { code: "busy", message: "A copy is already being applied. Try again shortly." } });
  assert.equal((await prepareSync(main, { ...options, now: H + 10_000 })).due, false);
  assert.equal((await prepareSync(main, { ...options, now: H + 60_000 })).due, true);
  // Without the error, the same unchanged state is not due.
  await seed({});
  assert.equal((await prepareSync(main, { ...options, now: H + 60_000 })).due, false);

  // A failed attempt does not clear needs_copy; the successful retry does.
  await seed({ needs_copy: true });
  const prepared = await prepareSync(main, { ...options, now: H + MIN });
  assert.equal(prepared.due, true);
  const failingFetch: FetchLike = async () => new Response(JSON.stringify({
    ok: false, error: "busy", message: "A copy is already being applied. Try again shortly.",
  }), { status: 409, headers: { "content-type": "application/json" } });
  const failed = await runPreparedSync(main, prepared, { ...options, fetch: failingFetch, now: H + MIN });
  assert.equal(failed?.last_error?.code, "busy");
  assert.equal(failed?.needs_copy, true);
  const okFetch: FetchLike = async () => new Response(JSON.stringify({
    ok: true, version: 1, fingerprint: prepared.snapshot!.fingerprint, at: H + 2 * MIN,
    monitors: 1, windows: 0, skipped: [], unheard_push: [], keep: [],
  }), { status: 200, headers: { "content-type": "application/json" } });
  const retried = await runPreparedSync(main, await prepareSync(main, { ...options, now: H + 2 * MIN }), {
    ...options, fetch: okFetch, now: H + 2 * MIN,
  });
  assert.equal(retried?.last_error, null);
  assert.equal(retried?.needs_copy, false);
});

both("a copy that is off writes its state at most once and reports stale only with SYNC_URL set", async (backend) => {
  const { main } = sides(backend);
  await insertMonitor(main, { id: "m1", name: "Job - Example", type: "push", push_token: "push-token-main-0001" });
  const snapshot = await buildSnapshot(main, "main-1");
  await main.batch([
    main.prepare("DELETE FROM settings WHERE key = 'sync_out'"),
    main.prepare("INSERT INTO settings (key, value) VALUES ('sync_out', ?)").bind(JSON.stringify({
      main_id: "main-1", first_attempt_at: H, last_attempt_at: H, last_success_at: H,
      last_success_fingerprint: snapshot.fingerprint, last_error: null, last_copy: null, unknown: [], needs_copy: false,
    })),
  ]);
  const offOptions = {
    token: SYNC_TOKEN,
    syncUrl: undefined,
    heartbeatUrl: undefined,
    fetch: (() => Promise.reject(new Error("unused"))) as FetchLike,
    timeoutMs: 500,
    allowPrivateTargets: false,
  };
  // First off tick marks needs_copy once; later off ticks write nothing.
  const recorder = recordingAdapter(main);
  await prepareSync(recorder.adapter, { ...offOptions, now: H + MIN });
  const firstReads = recorder.readCount();
  await prepareSync(recorder.adapter, { ...offOptions, now: H + 2 * MIN });
  const secondReads = recorder.readCount() - firstReads;
  assert.equal(secondReads, 1, "one state read and no write on a later off tick");
  assert.equal((await readSyncOut(main))?.needs_copy, true);

  // GET /api/v1/sync reports stale only when SYNC_URL is set and the last copy is 2 days old.
  const oldState = await readSyncOut(main);
  await main.prepare("UPDATE settings SET value = ? WHERE key = 'sync_out'").bind(JSON.stringify({
    ...oldState, last_success_at: H - 3 * 86_400_000,
  })).run();
  const withUrl = envFor(backend, { DB: main, SYNC_URL: "https://backup.example", SYNC_TOKEN: SYNC_TOKEN });
  const staleStatus = (await (await call(withUrl, "GET", "/api/v1/sync")).json()) as { stale: boolean };
  assert.equal(staleStatus.stale, true);
  const withoutUrl = envFor(backend, { DB: main, SYNC_URL: undefined, SYNC_TOKEN: SYNC_TOKEN });
  const offStatus = (await (await call(withoutUrl, "GET", "/api/v1/sync")).json()) as { stale: boolean };
  assert.equal(offStatus.stale, false);
  // A missing token with SYNC_URL set still reports stale in Settings/status.
  const missingToken = envFor(backend, { DB: main, SYNC_URL: "https://backup.example", SYNC_TOKEN: undefined });
  const missingStatus = (await (await call(missingToken, "GET", "/api/v1/sync")).json()) as { stale: boolean; token_problem: string | null };
  assert.equal(missingStatus.stale, true);
  assert.equal(missingStatus.token_problem, "SYNC_TOKEN is not set here");
});

both("the tick queries alert channels only on a backup with the copy on", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-1",
    name: "Copied - Example",
    type: "push",
    push_token: "push-token-main-0001",
    copied_from: "main-1",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/old-channel"),
  });
  const channelQuery = (query: string) =>
    query.includes("SELECT notify_type, notify_webhook_url") ||
    query.includes("SELECT id, copied_from, sync_alerts FROM monitors WHERE copied_from IS NOT NULL");
  const runWithSpy = async (syncToken: string, syncUrl: string | undefined): Promise<string[]> => {
    const queries: string[] = [];
    const spy: DbAdapter = {
      prepare: (query: string) => {
        queries.push(query);
        return backup.prepare(query);
      },
      batch: (statements) => backup.batch(statements),
    };
    await runScheduledTick(spy, {
      limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      syncToken,
      syncUrl,
      fetch: (() => Promise.resolve(new Response("{}", { status: 500 }))) as FetchLike,
      now: H,
      log: () => undefined,
    });
    return queries.filter(channelQuery);
  };
  // Copy off on the backup: no channel query.
  assert.deepEqual(await runWithSpy("", undefined), []);
  // A main (SYNC_URL set): no channel query.
  assert.deepEqual(await runWithSpy(SYNC_TOKEN, "https://backup.example"), []);
  assert.equal((await getMonitor(backup, "copy-1")).notify_webhook_url, fake.url("/hook/old-channel"));
});

both("copy off on the backup: a copied monitor set not to alert keeps its channel and alerts", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home-channel"),
    state: "up",
    own_state: "up",
    own_at: H - 20_000,
    deadline_at: H + 280_000,
    up_since: H,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-off",
    name: "Copied - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0001",
    copied_from: "main-copy-off",
    sync_alerts: 0,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/copy-custom"),
  });
  // The admin screen and API show the channel the monitor has while the copy is off.
  const off = envFor(backend, { SYNC_TOKEN: undefined });
  const listed = (await (await call(off, "GET", "/api/v1/monitors")).json()) as {
    monitors: { id: string; notify_type: string | null; notify_webhook_url_set: boolean }[];
  };
  const shown = listed.monitors.find((m) => m.id === "copy-off")!;
  assert.equal(shown.notify_type, "webhook");
  assert.equal(shown.notify_webhook_url_set, true);
  // A failed job alerts at once on its own channel; the alert is not deleted unsent.
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "copy-off", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "copy-off", { status: "down", at: H - 5_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: "",
    now: H,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/copy-custom").some((m) =>
    (m.monitor as { id: string }).id === "copy-off" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "the copied monitor alerts on its stored channel while the copy is off");
});

both("a backup made the main: a copied monitor set not to alert keeps its channel and alerts", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home-channel"),
    state: "up",
    own_state: "up",
    own_at: H - 20_000,
    deadline_at: H + 280_000,
    up_since: H,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-main",
    name: "Copied - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0002",
    copied_from: "main-copy-main",
    sync_alerts: 0,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/copy-custom"),
  });
  const newMain = envFor(backend, { SYNC_URL: "https://backup.example", TARGET: "node" });
  const listed = (await (await call(newMain, "GET", "/api/v1/monitors")).json()) as {
    monitors: { id: string; notify_type: string | null; notify_webhook_url_set: boolean }[];
  };
  const shown = listed.monitors.find((m) => m.id === "copy-main")!;
  assert.equal(shown.notify_type, "webhook");
  assert.equal(shown.notify_webhook_url_set, true);
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "copy-main", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "copy-main", { status: "down", at: H - 5_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    fetch: (async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "backup.example") return new Response("{}", { status: 500 });
      return fetch(input, init);
    }) as FetchLike,
    now: H,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/copy-custom").some((m) =>
    (m.monitor as { id: string }).id === "copy-main" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "a backup made the main alerts on the copied monitor's stored channel");
});

both("the channel rule leaves the backup's own monitors alone and gives no channel to copies set not to alert", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home-channel"),
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "own",
    name: "Hand made - Example",
    type: "push",
    push_token: "hand-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/own-channel"),
  });
  await insertMonitor(backup, {
    id: "copy-on",
    name: "Copied on - Example",
    type: "push",
    push_token: "push-token-main-0003",
    copied_from: "main-3",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/old-channel"),
  });
  await insertMonitor(backup, {
    id: "copy-quiet",
    name: "Copied quiet - Example",
    type: "push",
    push_token: "push-token-main-0004",
    copied_from: "main-4",
    sync_alerts: 0,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/old-channel"),
  });
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    now: H,
    log: () => undefined,
  });
  assert.equal((await getMonitor(backup, "own")).notify_webhook_url, fake.url("/hook/own-channel"));
  assert.equal((await getMonitor(backup, "copy-on")).notify_webhook_url, fake.url("/hook/home-channel"));
  assert.equal((await getMonitor(backup, "copy-quiet")).notify_webhook_url, fake.url("/hook/old-channel"));
  // The screen and API show no channel for the quiet copy while the copy is on.
  const listed = (await (await call(envFor(backend), "GET", "/api/v1/monitors")).json()) as {
    monitors: { id: string; notify_type: string | null; notify_webhook_url_set: boolean }[];
  };
  const quiet = listed.monitors.find((m) => m.id === "copy-quiet")!;
  assert.equal(quiet.notify_type, null);
  assert.equal(quiet.notify_webhook_url_set, false);
});

both("a silent-only channel change still reaches copied monitors", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "telegram",
    notify_telegram_bot_token: BACKUP_TOKEN_SECRET,
    notify_telegram_chat_id: "42",
    notify_telegram_silent: 0,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-silent",
    name: "Copied - Example",
    type: "push",
    push_token: "push-token-main-0005",
    copied_from: "main-5",
    sync_alerts: 1,
    notify_type: "telegram",
    notify_telegram_bot_token: BACKUP_TOKEN_SECRET,
    notify_telegram_chat_id: "42",
    notify_telegram_silent: 1,
  });
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    now: H,
    log: () => undefined,
  });
  assert.equal((await getMonitor(backup, "copy-silent")).notify_telegram_silent, 0);
});

both("a channel changed while a tick runs its checks is applied before that tick sends", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/old-channel"),
    state: "down",
    last_state: "down",
    own_state: "down",
    own_at: H - 300_000,
    deadline_at: H - 1,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-fail",
    name: "Copied job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0006",
    copied_from: "main-6",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/old-channel"),
  });
  await insertMonitor(backup, {
    id: "site",
    name: "Site - Example",
    type: "pull",
    url: "https://site.example.test/",
    interval_seconds: 60,
    timeout_ms: 500,
    state: "up",
    last_state: "up",
    own_state: "up",
    own_at: H - 90_000,
    evaluated_at: H - 90_000,
    up_since: H - 120_000,
  });
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "copy-fail", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "copy-fail", { status: "down", at: H - 5_000 }, context);
  let changed = false;
  const routedFetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "site.example.test") {
      changed = true;
      await backup
        .prepare("UPDATE monitors SET notify_webhook_url = ? WHERE id = 'home'")
        .bind(fake.url("/hook/new-channel"))
        .run();
      return new Response("ok", { status: 200 });
    }
    return fetch(input, init);
  };
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    fetch: routedFetch,
    now: H,
    log: () => undefined,
  });
  assert.equal(changed, true);
  assert.equal((await getMonitor(backup, "copy-fail")).notify_webhook_url, fake.url("/hook/new-channel"));
  assert.ok(fake.hooks("/hook/new-channel").some((m) =>
    (m.monitor as { id: string }).id === "copy-fail" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "the alert from the same tick goes to the new channel");
  assert.equal(fake.hooks("/hook/old-channel").length, 0);
});

both("an error in the channel rule does not stop the tick or its alerts", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home-channel"),
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "hand",
    name: "Hand made - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "hand-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/hand-channel"),
  });
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "hand", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "hand", { status: "down", at: H - 5_000 }, context);
  const logs: string[] = [];
  const spy: DbAdapter = {
    prepare: (query: string) => {
      if (query.includes("SELECT id, copied_from, sync_alerts FROM monitors WHERE copied_from IS NOT NULL")) {
        throw new Error("channel query failed");
      }
      return backup.prepare(query);
    },
    batch: (statements) => backup.batch(statements),
  };
  const report = await runScheduledTick(spy, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    now: H,
    log: (message) => logs.push(message),
  });
  assert.equal(report.tick.ran, true);
  assert.ok(logs.some((message) => message.includes("copied alert channels could not be updated")));
  assert.ok(fake.hooks("/hook/hand-channel").some((m) =>
    (m.monitor as { id: string }).id === "hand" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "the alert still went out after the rule failed");
});

// ---------------------------------------------------------------- main side, heartbeat, messages

both("main sends only when changed or daily, stores status, and reports degraded after two days", async (backend) => {
  const mainDb = backend.adapter;
  const backup = backend.name === "d1" ? sqlite.adapter : d1.adapter;
  // Fresh backup database.
  await reset(backup);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/backup-home"),
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(mainDb, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0001",
    notify_type: "telegram",
    notify_telegram_bot_token: MAIN_TOKEN_SECRET,
    notify_telegram_chat_id: "111",
  });
  await insertMonitor(mainDb, { id: "home-pull", name: "Home router - Example", type: "pull", url: "http://127.0.0.1/", interval_seconds: 60, paused: 1 });

  const backupRoutes = new Hono<{ Bindings: ApiBindings }>();
  backupRoutes.route("/api/push", createPushRoutes());
  backupRoutes.route("/", app);
  const env: ApiBindings = { DB: backup, ADMIN_TOKEN, TARGET: "cloudflare", SYNC_TOKEN };
  let backupReachable = true;
  const requests: { url: string; auth: string | null; body: string | null }[] = [];
  const doFetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "backup.example") {
      if (!backupReachable && url.pathname === "/api/v1/sync") throw new Error("network error");
      const body = typeof init?.body === "string" ? init.body : null;
      requests.push({ url: url.pathname + url.search, auth: new Headers(init?.headers).get("authorization"), body });
      const headers = new Headers(init?.headers);
      return backupRoutes.fetch(new Request(url, { ...init, headers }), env);
    }
    throw new Error(`unexpected request to ${url.hostname}`);
  };
  const heartbeatUrl = "http://backup.example/api/push/home-token-00000001?status=up&msg=OK";
  const run = async (at: number) =>
    runScheduledTick(mainDb, {
      limits: NODE_LIMITS,
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl,
      syncToken: SYNC_TOKEN,
      syncUrl: "https://backup.example",
      fetch: doFetch,
      now: at,
      log: () => undefined,
    });

  // First tick: one copy and one heartbeat.
  const first = await run(H);
  assert.equal(first.heartbeat?.ok, true);
  const syncRequests = () => requests.filter((r) => r.url.startsWith("/api/v1/sync"));
  assert.equal(syncRequests().length, 1);
  assert.equal(syncRequests()[0].auth, `Bearer ${SYNC_TOKEN}`);
  const body = JSON.parse(syncRequests()[0].body!) as Record<string, unknown>;
  assert.ok(JSON.stringify(body).includes("push-token-main-0001"));
  assert.ok(!JSON.stringify(body).includes(MAIN_TOKEN_SECRET));
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  assert.equal(copied.notify_telegram_bot_token, null);
  assert.equal(copied.sync_alerts, 1);
  let out = await readSyncOut(mainDb);
  assert.equal(out?.last_success_at, H);
  assert.equal(out?.last_error, null);
  assert.deepEqual(out?.last_copy?.skipped.map((s) => s.reason), ["home"]);
  assert.deepEqual(out?.last_copy?.unheard_push, ["Job - Example"]);

  // A quiet tick sends nothing and writes no settings row.
  const recorder = recordingAdapter(mainDb);
  const quiet = await runScheduledTick(recorder.adapter, {
    limits: NODE_LIMITS,
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    heartbeatUrl,
    syncToken: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    fetch: doFetch,
    now: H + MIN,
    log: () => undefined,
  });
  assert.equal(quiet.heartbeat?.ok, true);
  assert.equal(syncRequests().length, 1);
  assert.ok(recorder.rowsWritten() <= 2, `only the scheduler rows are written on a quiet tick: ${recorder.rowsWritten()}`);

  // A change is copied on the next tick within a minute.
  await mainDb.prepare("UPDATE monitors SET name = 'Job renamed - Example' WHERE id = 'm1'").run();
  await run(H + 2 * MIN);
  assert.equal(syncRequests().length, 2);
  assert.equal((await getMonitor(backup, copied.id)).name, "Job renamed - Example");
  // The daily copy goes even when nothing changed.
  await run(H + 2 * MIN + SYNC_DAILY_MS);
  assert.equal(syncRequests().length, 3);

  // The backup becomes unreachable: the main records the reason, retries no
  // sooner than a minute, and after two days its heartbeat says degraded.
  backupReachable = false;
  await mainDb.prepare("UPDATE monitors SET name = 'Job offline - Example' WHERE id = 'm1'").run();
  const failAt = H + 2 * MIN + SYNC_DAILY_MS + MIN;
  await run(failAt);
  out = await readSyncOut(mainDb);
  assert.equal(out?.last_error?.code, "backup_unreachable");
  assert.equal(out?.last_success_at, H + 2 * MIN + SYNC_DAILY_MS);
  const attemptsBefore = syncRequests().length;
  await run(failAt + 10_000);
  assert.equal(syncRequests().length, attemptsBefore, "no retry before a minute");
  const stale = await run(failAt + SYNC_STALE_MS + 2 * MIN);
  assert.equal(stale.degraded, true);
  const beat = requests.filter((r) => r.url.startsWith("/api/push/")).at(-1)!;
  assert.match(beat.url, new RegExp(`status=degraded&msg=${SYNC_STALE_MESSAGE.replace(/ /g, "\\+")}`));

  // Main status says why it does not work and lists what is not copied.
  const status = await call(envFor(backend, { DB: mainDb, SYNC_URL: "https://backup.example" }), "GET", "/api/v1/sync");
  const statusBody = (await status.json()) as Record<string, unknown>;
  assert.equal(statusBody.role, "main");
  assert.equal((statusBody.error as { code: string }).code, "backup_unreachable");
  assert.deepEqual(statusBody.skipped, [{ name: "Home router - Example", reason: "home" }]);

  // Without SYNC_TOKEN the tick is unchanged: no sync request, no settings row.
  await mainDb.prepare("DELETE FROM settings WHERE key = 'sync_out'").run();
  const before = syncRequests().length;
  await runScheduledTick(mainDb, {
    limits: NODE_LIMITS,
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    heartbeatUrl,
    syncUrl: "https://backup.example",
    fetch: doFetch,
    now: H + 10 * MIN,
    log: () => undefined,
  });
  assert.equal(syncRequests().length, before);
  assert.equal(await readSyncOut(mainDb), null);
});

test("the Home Canary silent message gives the number of home checks not watched", () => {
  const main: StandbyMonitor = {
    id: "main",
    type: "push",
    paused: 0,
    state: "up",
    own_state: "down",
    own_message: "missed push",
    own_at: H,
    interval_seconds: 60,
    grace_seconds: 240,
    notify_type: "webhook",
    up_since: H,
    copied_from: null,
  };
  const view = standbyView("main", new Map([[main.id, main]]), H + 10 * MIN)!;
  const note = mainNote(view, main, "down", 0, { home: 5, selfSigned: 1 });
  assert.match(note.text, /5 checks at home aren't being watched\./);
  assert.match(note.text, /1 check with unverified certificates isn't being watched\./);
  const one = mainNote(view, main, "down", 0, { home: 1, selfSigned: 0 });
  assert.match(one.text, /1 check at home isn't being watched\./);
  const none = mainNote(view, main, "down", 0, { home: 0, selfSigned: 0 });
  assert.doesNotMatch(none.text, /watched/);
});

test("the told-recovery rule: still failing, the up in the queue, and an up_since later than the failure", () => {
  const HOLD = 5 * MIN + 30_000;
  const main: StandbyMonitor = {
    id: "home", type: "push", paused: 0, state: "up", own_state: "up", own_message: null,
    own_at: H + 60 * MIN - 20_000, interval_seconds: 60, grace_seconds: 240, notify_type: "webhook", up_since: H + 10 * MIN, copied_from: null,
  };
  const now = H + 60 * MIN;
  const view = standbyView("home", new Map([["home", main]]), now)!;
  const job = (state: "up" | "down", upSince: number): StandbyMonitor => ({
    id: "job", type: "push", paused: 0, state, own_state: state, own_message: null,
    own_at: now - 30_000, interval_seconds: 60, grace_seconds: 60, notify_type: "webhook", up_since: upSince, copied_from: "main-job",
  });
  const decide = (monitor: StandbyMonitor, rows: { id: number; created_at: number; to_state: "up" | "down" }[], eventUps?: Map<number, number | null>) =>
    holdDecision({ view, hold: "copy", monitor, rows, open: false, sentState: "up", aliveSince: main.up_since, now, darkAnnounced: false, eventUps });

  // Still failing: a failure inside the window from a monitor that is up again is deleted, not sent.
  const recovered = decide(job("up", H + 30 * MIN), [{ id: 1, created_at: H + 12 * MIN, to_state: "down" }], new Map([[1, H + 9 * MIN]]));
  assert.equal(recovered.send, false);
  assert.deepEqual(recovered.dropIds, [1]);
  // The same failure from a monitor still down is sent.
  assert.equal(decide(job("down", H + 9 * MIN), [{ id: 1, created_at: H + 12 * MIN, to_state: "down" }]).send, true);

  // The up in the queue counts, with no read: up 20, down 22, then up 57
  // and down 59, both still held. up_since (57) is later than the failure at 22.
  const queued = decide(job("down", now - 3 * MIN), [
    { id: 1, created_at: H + 20 * MIN, to_state: "up" },
    { id: 2, created_at: H + 22 * MIN, to_state: "down" },
    { id: 3, created_at: now - 3 * MIN, to_state: "up" },
    { id: 4, created_at: now - MIN, to_state: "down" },
  ]);
  assert.equal(queued.lookups, undefined, "no read of events");
  assert.equal(queued.send, true, "22 is less than H after the queued up at 20");

  // An up_since later than the failure is not used: events give the last up.
  const rows = [
    { id: 1, created_at: H + 25 * MIN, to_state: "down" as const },
    { id: 2, created_at: now - MIN, to_state: "up" as const },
  ];
  const first = decide(job("up", now - MIN), rows);
  assert.deepEqual(first.lookups, [{ id: 1, created_at: H + 25 * MIN }], "up_since (59:00) is later than the failure (25:00)");
  assert.deepEqual(first.dropIds, []);
  // The last up was at 15:00, so the failure at 25:00 came H or more after it: deleted, and the told recovery is cleared.
  const second = decide(job("up", now - MIN), rows, new Map([[1, H + 15 * MIN]]));
  assert.deepEqual(second.dropIds, [1]);
  assert.equal(second.clearToldUp, true);
  // A last up at 22:00 is less than H before the failure: deleted, but the told recovery stands.
  const third = decide(job("up", now - MIN), rows, new Map([[1, H + 22 * MIN]]));
  assert.deepEqual(third.dropIds, [1]);
  assert.equal(third.clearToldUp, undefined);
  assert.ok(H + 25 * MIN < H + 22 * MIN + HOLD);
  // 4 x H after the main's return (10:00 + 22:00) the last up no longer counts: no read, and the told recovery is cleared.
  const late = decide(job("up", now - MIN), [
    { id: 1, created_at: H + 10 * MIN + 4 * HOLD, to_state: "down" },
    { id: 2, created_at: now - MIN, to_state: "up" },
  ]);
  assert.equal(late.lookups, undefined);
  assert.deepEqual(late.dropIds, [1]);
  assert.equal(late.clearToldUp, true);
  // An up with nothing newer waiting clears the told recovery even inside the window.
  const lastUp = decide(job("up", H + 20 * MIN), [
    { id: 1, created_at: H + 18 * MIN, to_state: "down" },
    { id: 2, created_at: H + 20 * MIN, to_state: "up" },
  ], new Map([[1, H + 9 * MIN]]));
  assert.deepEqual(lastUp.dropIds, [1, 2]);
  assert.equal(lastUp.clearToldUp, true);
});

test("a failure after a recovery the backup told is sent, whichever side of the main's return it falls", () => {
  const HOLD = 5 * MIN + 30_000;
  const main: StandbyMonitor = {
    id: "home", type: "push", paused: 0, state: "up", own_state: "up", own_message: null,
    own_at: H + 30 * MIN - 20_000, interval_seconds: 60, grace_seconds: 240, notify_type: "webhook", up_since: H + 10 * MIN, copied_from: null,
  };
  const now = H + 30 * MIN;
  const view = standbyView("home", new Map([["home", main]]), now)!;
  assert.equal(view.alive, true);
  // Job recovered at 9:00 while the main one was away; the backup told that recovery.
  const job: StandbyMonitor = {
    id: "job", type: "push", paused: 0, state: "down", own_state: "down", own_message: "missed push",
    own_at: H + 9 * MIN, interval_seconds: 60, grace_seconds: 60, notify_type: "webhook", up_since: H + 9 * MIN, copied_from: "main-job",
  };
  const decide = (createdAt: number, sentState: "up" | null, monitor: StandbyMonitor = job) =>
    holdDecision({
      view, hold: "copy", monitor, rows: [{ id: 1, created_at: createdAt, to_state: "down" }], open: false,
      sentState, aliveSince: main.up_since, now, darkAnnounced: false,
    });
  // Just before the main one returns (9:30, main up since 10:00): sent.
  assert.equal(decide(H + 9 * MIN + 30_000, "up").send, true);
  // Just after it returns (10:30): sent, where it used to be deleted.
  assert.equal(decide(H + 10 * MIN + 30_000, "up").send, true);
  assert.deepEqual(decide(H + 10 * MIN + 30_000, null), { send: false, dropIds: [1], dark: false }, "nothing told before: deleted as before");
  // Long after the main one returned, it saw the recovery: a failure H after
  // the monitor's last up follows the usual rule, so this does not repeat for ever.
  const later = { ...job, up_since: H + 12 * MIN };
  assert.deepEqual(decide(H + 12 * MIN + HOLD + 1, "up", later), { send: false, dropIds: [1], dark: false, clearToldUp: true });
  // A recovery long before the main one returned: still sent until main has been alive H.
  assert.equal(decide(H + 10 * MIN + HOLD - 1, "up").send, true);
});

test("a failure from 3 x H to 4 x H after the main's return, less than H after its last up, is still sent", () => {
  const HOLD = 5 * MIN + 30_000;
  const aliveSince = H + 10 * MIN;
  const main: StandbyMonitor = {
    id: "home", type: "push", paused: 0, state: "up", own_state: "up", own_message: null,
    own_at: H + 60 * MIN - 20_000, interval_seconds: 60, grace_seconds: 240, notify_type: "webhook", up_since: aliveSince, copied_from: null,
  };
  const now = H + 60 * MIN;
  const view = standbyView("home", new Map([["home", main]]), now)!;
  const job: StandbyMonitor = {
    id: "job", type: "push", paused: 0, state: "down", own_state: "down", own_message: "missed push",
    own_at: now - 30_000, interval_seconds: 60, grace_seconds: 60, notify_type: "webhook", up_since: null, copied_from: "main-job",
  };
  // Up at 3.2 x H, down at 3.5 x H: the main one has seen that up only at 4 x H (not 4.2 x H), so the failure is sent.
  const upAt = aliveSince + Math.round(3.2 * HOLD);
  const downAt = aliveSince + Math.round(3.5 * HOLD);
  assert.ok(downAt + HOLD <= now, "no longer held");
  const decide = (monitor: StandbyMonitor) =>
    holdDecision({
      view, hold: "copy", monitor, open: false, sentState: "up", aliveSince, now, darkAnnounced: false,
      rows: [
        { id: 1, created_at: upAt, to_state: "up" },
        { id: 2, created_at: downAt, to_state: "down" },
      ],
    });
  assert.equal(decide(job).send, true);
  // Recovered since: deleted, and the told recovery stands, as the failure came before 4 x H.
  const recovered = decide({ ...job, state: "up", own_state: "up" });
  assert.deepEqual(recovered, { send: false, dropIds: [1, 2], dark: false });
});

/**
 * A backup with the copy on, one tick a minute: `home` hears the main
 * Canary (60 s + 240 s, so H is 5 min 30 s for a push monitor), and `job` is
 * a copied push monitor (60 s + 60 s). Pushes of minute m arrive 20 s (main)
 * and 15 s (job) before its tick.
 */
async function toldRecoveryBackup(backend: TestBackend) {
  const db = backend.adapter;
  await insertMonitor(db, {
    id: "home", name: "Home Canary - Example", type: "push", interval_seconds: 60, grace_seconds: 240,
    push_token: "home-token-00000001", notify_type: "webhook", notify_webhook_url: fake.url("/hook/home"),
  });
  await setStandbyForStatement(db, "home").run();
  await insertMonitor(db, {
    id: "job", name: "Copied job - Example", type: "push", interval_seconds: 60, grace_seconds: 60,
    push_token: "push-token-main-0020", copied_from: "main-job", sync_alerts: 1,
    notify_type: "webhook", notify_webhook_url: fake.url("/hook/home"),
  });
  await syncInStatement(db, {
    main_id: "main-1", allow_empty: false, last_attempt_at: H, last_success_at: H, last_success_fingerprint: "fp",
    last_error: null, last_copy: { monitors: 1, windows: 0, skipped: [], unheard_push: [], keep: [] },
    pending_confirm: null, confirmed_awaiting_copy: null,
  }).run();
  const minute = async (m: number, live: { main: boolean; job: "up" | "down" | null }) => {
    const at = H + m * MIN;
    const context = await readSchedulerContext(db);
    if (live.main) await applyPush(db, "home", { status: "up", at: at - 20_000 }, context);
    if (live.job !== null) await applyPush(db, "job", { status: live.job, at: at - 15_000 }, context);
    await runScheduledTick(db, {
      limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      syncToken: SYNC_TOKEN,
      now: at,
      log: () => undefined,
    });
  };
  /** What the backup told about `job`, with the minute of each message. */
  const told = () =>
    fake.requests
      .filter((request) => request.path === "/hook/home" && (request.json?.monitor as { id?: string } | undefined)?.id === "job")
      .map((request) => (request.json!.alerts as { to: string; at: string }[]).map((alert) => [Math.round((Date.parse(alert.at) - H) / MIN), alert.to]));
  // Main alive at 0 to 3 (missed at 8); job pushes up until 9 (missed at 11,
  // told down: main not alive) and is back at 15, told up. Main back at 20.
  for (let m = 0; m < 20; m++) await minute(m, { main: m <= 3, job: m <= 9 || m >= 15 ? "up" : null });
  assert.deepEqual(told().flat().map(([, to]) => to), ["down", "up"], "the backup told the failure and its recovery");
  return { db, minute, told };
}

both("after a told recovery, short failures with the main Canary back are never sent by the backup", async (backend) => {
  const { db, minute, told } = await toldRecoveryBackup(backend);
  // Main back from 20 for good. From 40, job fails for 2 minutes every 15
  // minutes: each failure recovers inside H, and the main one tells it.
  const down = (m: number) => m >= 40 && (m - 40) % 15 < 2;
  for (let m = 20; m <= 110; m++) await minute(m, { main: true, job: down(m) ? "down" : "up" });
  assert.equal(told().length, 2, `nothing more from the backup: ${JSON.stringify(told())}`);
  const state = await db.prepare("SELECT sent_state FROM alert_status WHERE monitor_id = 'job'").first<{ sent_state: string | null }>();
  assert.equal(state?.sent_state, null, "deleting what the main one told clears the told recovery");
});

both("after a told recovery, a short failure as the main Canary returns keeps the next failure told", async (backend) => {
  const { db, minute, told } = await toldRecoveryBackup(backend);
  // Main back from 20. job fails at 20:45 and is up again at 26:45, too
  // briefly for the main one to see; the failure is deleted at 27, but the
  // told recovery stands. job fails for good at 27:45: sent at 34.
  for (let m = 20; m <= 40; m++) await minute(m, { main: true, job: m <= 20 || m === 27 ? "up" : "down" });
  assert.deepEqual(told().slice(2), [[[28, "down"]]], JSON.stringify(told()));
  const state = await db.prepare("SELECT sent_state FROM alert_status WHERE monitor_id = 'job'").first<{ sent_state: string }>();
  assert.equal(state?.sent_state, "down");
});

both("after a told recovery, the last up before a failure is found in events once it was sent", async (backend) => {
  const { db, minute, told } = await toldRecoveryBackup(backend);
  // Main back from 20. job fails at 20:45 (sent at 27) and recovers at 27:45
  // (sent at 28). Then down at 28:45, up at 30:45, and down for good at
  // 31:45. At 35 the queue is down, up, down: the up before the first
  // failure is the one sent at 28, only in events.
  const job = (m: number): "up" | "down" => (m <= 20 || m === 28 || m === 31 ? "up" : "down");
  for (let m = 20; m <= 45; m++) await minute(m, { main: true, job: job(m) });
  const after = told().slice(2);
  assert.deepEqual(after.slice(0, 2), [[[21, "down"]], [[28, "up"]]], JSON.stringify(told()));
  assert.equal(after.at(-1)?.at(-1)?.[1], "down", `the last word is down: ${JSON.stringify(told())}`);
  const state = await db.prepare("SELECT sent_state FROM alert_status WHERE monitor_id = 'job'").first<{ sent_state: string }>();
  assert.equal(state?.sent_state, "down");
});

both("after a told recovery, a monitor flapping as the main Canary returns stops repeating 4 x H after the return", async (backend) => {
  const { minute, told } = await toldRecoveryBackup(backend);
  // Main back from 20 (alive since 19:40; 4 x H is 22 minutes, so 41:40).
  // From 21, job is down 4 minutes and up 2, for 330 minutes.
  const down = (m: number) => m >= 21 && (m - 21) % 6 < 4;
  for (let m = 20; m <= 350; m++) await minute(m, { main: true, job: down(m) ? "down" : "up" });
  const after = told().slice(2).flat();
  assert.ok(after.length > 0, "failures near the return are still sent");
  const lastFailure = Math.max(...after.filter(([, to]) => to === "down").map(([at]) => Number(at)));
  assert.ok(lastFailure < 42, `no failure from 4 x H after the return: ${JSON.stringify(after)}`);
  assert.ok(Math.max(...after.map(([at]) => Number(at))) < 52, `nothing more than one round later: ${JSON.stringify(after)}`);
});

both("after a told recovery, a long failure with short recoveries stops repeating too", async (backend) => {
  const { minute, told } = await toldRecoveryBackup(backend);
  // Main back from 20; from 21, job is down 8 minutes (longer than H) and up 2.
  const down = (m: number) => m >= 21 && (m - 21) % 10 < 8;
  for (let m = 20; m <= 140; m++) await minute(m, { main: true, job: down(m) ? "down" : "up" });
  const after = told().slice(2).flat();
  assert.ok(after.some(([, to]) => to === "down"), "the failure as the main returns is sent");
  const lastFailure = Math.max(...after.filter(([, to]) => to === "down").map(([at]) => Number(at)));
  assert.ok(lastFailure < 42, `no failure from 4 x H after the return: ${JSON.stringify(after)}`);
  assert.ok(Math.max(...after.map(([at]) => Number(at))) < 60, `ends with the recovery of the last one: ${JSON.stringify(after)}`);
});

both("after a told recovery, the events read takes only an up at or before the failure", async (backend) => {
  const { db, minute, told } = await toldRecoveryBackup(backend);
  // Main back from 20; job up until 29:45 is down, up at 32:45, down again
  // at 34:45. At 36 the queue is down 29:45, up 32:45 and a down still held.
  // The last up before 29:45 is 14:45 in events: the main one saw job up
  // for H, so the failure is deleted and the told recovery cleared. An up
  // after the failure, or the failure's own event, must not count.
  const job = (m: number): "up" | "down" => (m <= 29 || m === 33 || m === 34 ? "up" : "down");
  for (let m = 20; m <= 36; m++) await minute(m, { main: true, job: job(m) });
  assert.equal(told().length, 2, JSON.stringify(told()));
  const state = await db.prepare("SELECT sent_state FROM alert_status WHERE monitor_id = 'job'").first<{ sent_state: string | null }>();
  assert.equal(state?.sent_state, null);
});

both("after a told recovery, an up with nothing newer waiting clears it once deleted", async (backend) => {
  const { db, minute } = await toldRecoveryBackup(backend);
  // Main back from 20; job down at 20:45, up at 22:45 and up since. The
  // failure is deleted at 27 with the told recovery standing; the up is
  // deleted at 29, nothing newer waiting, and clears it.
  for (let m = 20; m <= 27; m++) await minute(m, { main: true, job: m === 21 || m === 22 ? "down" : "up" });
  const state = () => db.prepare("SELECT sent_state FROM alert_status WHERE monitor_id = 'job'").first<{ sent_state: string | null }>();
  assert.equal((await state())?.sent_state, "up");
  for (let m = 28; m <= 30; m++) await minute(m, { main: true, job: "up" });
  assert.equal((await state())?.sent_state, null);
});

both("the events reads for many monitors go in one batch", async (backend) => {
  const db = backend.adapter;
  await insertMonitor(db, {
    id: "home", name: "Home Canary - Example", type: "push", interval_seconds: 60, grace_seconds: 240,
    push_token: "home-token-00000001", notify_type: "webhook", notify_webhook_url: fake.url("/hook/home"),
    state: "up", last_state: "up", own_state: "up", own_at: H - 20_000, deadline_at: H + 280_000, up_since: H - 10 * MIN,
  });
  await setStandbyForStatement(db, "home").run();
  await syncInStatement(db, {
    main_id: "main-1", allow_empty: false, last_attempt_at: H, last_success_at: H, last_success_fingerprint: "fp",
    last_error: null, last_copy: { monitors: 50, windows: 0, skipped: [], unheard_push: [], keep: [] },
    pending_confirm: null, confirmed_awaiting_copy: null,
  }).run();
  // 50 copied monitors, each with a told recovery and a matured failure
  // whose last up is only in events: up again since after the failure.
  for (let i = 0; i < 50; i++) {
    const id = `job-${i}`;
    await insertMonitor(db, {
      id, name: `Copied job ${i} - Example`, type: "push", interval_seconds: 60, grace_seconds: 60,
      push_token: `push-token-many-${String(i).padStart(4, "0")}`, copied_from: `main-${i}`, sync_alerts: 1,
      notify_type: "webhook", notify_webhook_url: fake.url("/hook/home"),
      state: "up", last_state: "up", own_state: "up", own_at: H - 30_000, deadline_at: H + 90_000, up_since: H - MIN,
    });
    await db.batch([
      db.prepare("INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'down', 'up', NULL, ?)").bind(id, H - 20 * MIN),
      db.prepare("INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'up', 'down', NULL, ?)").bind(id, H - 7 * MIN),
      db.prepare("INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'down', 'up', NULL, ?)").bind(id, H - MIN),
      db.prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, sent_at, attempts, next_attempt_at) VALUES (?, 'up', 'down', 'msg', ?, NULL, 0, ?)").bind(id, H - 7 * MIN, H - 7 * MIN),
      db.prepare("INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at, skipped, sent_state) VALUES (?, 0, 0, NULL, NULL, NULL, 0, 'up')").bind(id),
    ]);
  }
  const recorder = recordingAdapter(db);
  const report = await deliverAlerts(recorder.adapter, {
    limits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    now: H,
    copyOn: true,
    log: () => undefined,
  });
  assert.equal(report.heldDropped, 50, "every failure deleted: the main one saw each up for H");
  assert.ok(recorder.batchCount() + recorder.readCount() <= 6, `queries: ${recorder.batchCount()} batches, ${recorder.readCount()} reads`);
});

both("each events read in the batch decides for its own monitor", async (backend) => {
  const db = backend.adapter;
  const now = H + 10 * MIN;
  await insertMonitor(db, {
    id: "home", name: "Home Canary - Example", type: "push", interval_seconds: 60, grace_seconds: 240,
    push_token: "home-token-00000001", notify_type: "webhook", notify_webhook_url: fake.url("/hook/home"),
    state: "up", last_state: "up", own_state: "up", own_at: now - 20_000, deadline_at: now + 280_000, up_since: H - 10 * MIN,
  });
  await setStandbyForStatement(db, "home").run();
  await syncInStatement(db, {
    main_id: "main-1", allow_empty: false, last_attempt_at: now, last_success_at: now, last_success_fingerprint: "fp",
    last_error: null, last_copy: { monitors: 2, windows: 0, skipped: [], unheard_push: [], keep: [] },
    pending_confirm: null, confirmed_awaiting_copy: null,
  }).run();
  // Two copied monitors with a told recovery and a failure at H - 2 min, up again since: their last up
  // before it is only in events. H is 5 min 30 s, and the main one is alive since H - 10 min.
  // early: last up at H - 20 min, so the main one saw it at H - 4.5 min, before the failure: the told recovery is cleared.
  // close: last up at H - 3 min, seen at H + 2.5 min, after the failure: the told recovery stands.
  for (const [id, upAt, token] of [["early", H - 20 * MIN, "push-token-early-001"], ["close", H - 3 * MIN, "push-token-close-001"]] as const) {
    await insertMonitor(db, {
      id, name: `Copied ${id} - Example`, type: "push", interval_seconds: 60, grace_seconds: 60,
      push_token: token, copied_from: `main-${id}`, sync_alerts: 1,
      notify_type: "webhook", notify_webhook_url: fake.url("/hook/home"),
      state: "up", last_state: "up", own_state: "up", own_at: now - 30_000, deadline_at: now + 90_000, up_since: H + 5 * MIN,
    });
    await db.batch([
      db.prepare("INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'down', 'up', NULL, ?)").bind(id, upAt),
      db.prepare("INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'up', 'down', NULL, ?)").bind(id, H - 2 * MIN),
      db.prepare("INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'down', 'up', NULL, ?)").bind(id, H + 5 * MIN),
      db.prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, sent_at, attempts, next_attempt_at) VALUES (?, 'up', 'down', 'msg', ?, NULL, 0, ?)").bind(id, H - 2 * MIN, H - 2 * MIN),
      db.prepare("INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at, skipped, sent_state) VALUES (?, 0, 0, NULL, NULL, NULL, 0, 'up')").bind(id),
    ]);
  }
  const report = await deliverAlerts(db, {
    limits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    now,
    copyOn: true,
    log: () => undefined,
  });
  assert.equal(report.heldDropped, 2, "both failures deleted: each monitor is up again");
  const sentState = async (id: string) =>
    (await db.prepare("SELECT sent_state FROM alert_status WHERE monitor_id = ?").bind(id).first<{ sent_state: string | null }>())?.sent_state;
  assert.equal(await sentState("early"), null, "early: its own last up, 20 min before");
  assert.equal(await sentState("close"), "up", "close: its own last up, 3 min before");
});

both("after a told recovery, a failure as the main Canary returns is still sent", async (backend) => {
  const { db, minute, told } = await toldRecoveryBackup(backend);
  // Main back from 20; job dies at 21 and stays down.
  for (let m = 20; m <= 35; m++) await minute(m, { main: true, job: m <= 20 ? "up" : "down" });
  assert.deepEqual(told().slice(2).flat().map(([, to]) => to), ["down"]);
  const state = await db.prepare("SELECT sent_state FROM alert_status WHERE monitor_id = 'job'").first<{ sent_state: string }>();
  assert.equal(state?.sent_state, "down");
});

// ---------------------------------------------------------------- delivery on the backup

both("the backup holds only copied monitors, and a silent home message counts skipped checks", async (backend) => {
  const db = backend.adapter;
  await insertMonitor(db, {
    id: "main",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main"),
  });
  await setStandbyForStatement(db, "main").run();
  await insertMonitor(db, {
    id: "copied",
    name: "Copied job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0001",
    copied_from: "main-copied",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main"),
  });
  await insertMonitor(db, {
    id: "hand",
    name: "Hand job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "hand-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/hand"),
  });
  // Last copy skipped two home checks, for the silent message.
  await syncInStatement(db, {
    main_id: "main-1",
    allow_empty: false,
    last_attempt_at: H,
    last_success_at: H,
    last_success_fingerprint: "fp",
    last_error: null,
    last_copy: { monitors: 1, windows: 0, skipped: [{ name: "A", reason: "home" }, { name: "B", reason: "home" }], unheard_push: [], keep: [] },
    pending_confirm: null,
    confirmed_awaiting_copy: null,
  }).run();
  // Main is alive and up, and both a copied and a hand-made push fail.
  const context = await readSchedulerContext(db);
  await applyPush(db, "main", { status: "up", at: H - 20_000 }, context);
  await applyPush(db, "copied", { status: "up", at: H - 15_000 }, context);
  await applyPush(db, "copied", { status: "down", at: H - 5_000 }, context);
  await applyPush(db, "hand", { status: "up", at: H - 15_000 }, context);
  await applyPush(db, "hand", { status: "down", at: H - 5_000 }, context);
  const tick = (at: number) =>
    runScheduledTick(db, {
      limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      syncToken: SYNC_TOKEN,
      now: at,
      log: () => undefined,
    });
  const report = await tick(H);
  assert.equal(report.tick.ran, true);
  // While main is alive the copied alert is held; the hand-made one goes at once.
  assert.equal(fake.hooks("/hook/hand").length, 1);
  const copiedSent = () => fake.hooks("/hook/main").filter((m) => (m.monitor as { id: string }).id === "copied");
  assert.equal(copiedSent().length, 0);
  // Tick every minute (a gap of 4 minutes would count as the backup itself not running).
  for (let minute = 1; minute <= 5; minute += 1) await tick(H + minute * MIN);
  const mainMessages = fake.hooks("/hook/main");
  const silent = mainMessages.find(
    (m) => (m.monitor as { id: string }).id === "main" && Array.isArray(m.alerts) && (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  );
  assert.ok(silent, "Home Canary down was told");
  assert.match(String(silent.note), /2 checks at home aren't being watched\./);
  assert.equal(copiedSent().length, 1, "copied failure sent when main went silent");
});

// ---------------------------------------------------------------- backup mode rules

both("backup mode without the copy holds hand-made monitors as main did", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "job",
    name: "Hand job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "job-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/job"),
  });
  // A copy state with no successful copy yet: the upgrade path from before the copy.
  await syncInStatement(backup, {
    main_id: "main-1",
    allow_empty: false,
    last_attempt_at: null,
    last_success_at: null,
    last_success_fingerprint: null,
    last_error: null,
    last_copy: null,
    pending_confirm: null,
    confirmed_awaiting_copy: null,
  }).run();
  const tick = (at: number) =>
    runScheduledTick(backup, {
      limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      syncToken: "",
      now: at,
      log: () => undefined,
    });
  for (let minute = 0; minute <= 8; minute += 1) {
    const at = H + minute * MIN;
    const context = await readSchedulerContext(backup);
    await applyPush(backup, "home", { status: "up", at: at - 20_000 }, context);
    if (minute === 1) {
      await applyPush(backup, "job", { status: "up", at: at - 15_000 }, context);
      await applyPush(backup, "job", { status: "down", at: at - 5_000 }, context);
    }
    if (minute >= 2) await applyPush(backup, "job", { status: "up", at: at - 15_000 }, context);
    await tick(at);
  }
  assert.equal(fake.hooks("/hook/job").length, 0, "held, then dropped, as on main");
  const waiting = await backup.prepare("SELECT COUNT(*) AS n FROM alerts WHERE monitor_id = 'job'").first<{ n: number }>();
  assert.equal(waiting?.n, 0);
});

both("SYNC_URL set holds nothing even with standby_for and no copy received", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
    state: "up",
    last_state: "up",
    own_state: "up",
    own_at: H - 20_000,
    deadline_at: H + 280_000,
    up_since: H,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "job",
    name: "Hand job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "job-token-00000002",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/job"),
  });
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "job", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "job", { status: "down", at: H - 5_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    syncUrl: "https://backup.example",
    fetch: (async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "backup.example") return new Response("{}", { status: 500 });
      return fetch(input, init);
    }) as FetchLike,
    now: H,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/job").some((m) =>
    (m.monitor as { id: string }).id === "job" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "a main holds nothing");
});

both("with a received copy and the copy off, backup mode holds nothing", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
    state: "up",
    last_state: "up",
    own_state: "up",
    own_at: H - 20_000,
    deadline_at: H + 280_000,
    up_since: H,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "job",
    name: "Hand job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "job-token-00000003",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/job"),
  });
  await syncInStatement(backup, {
    main_id: "main-1",
    allow_empty: false,
    last_attempt_at: H,
    last_success_at: H,
    last_success_fingerprint: "fp",
    last_error: null,
    last_copy: { monitors: 0, windows: 0, skipped: [], unheard_push: [], keep: [] },
    pending_confirm: null,
    confirmed_awaiting_copy: null,
  }).run();
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "job", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "job", { status: "down", at: H - 5_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: "",
    now: H,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/job").some((m) =>
    (m.monitor as { id: string }).id === "job" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "nothing is held once a copy was received and the copy is off");
});

both("a copy waiting for confirmation holds nothing and copied monitors alert at once", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
    state: "up",
    last_state: "up",
    own_state: "up",
    own_at: H - 20_000,
    deadline_at: H + 280_000,
    up_since: H,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-1",
    name: "Copied job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0001",
    copied_from: "main-copy-1",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
  });
  await syncInStatement(backup, {
    main_id: "main-1",
    allow_empty: false,
    last_attempt_at: H,
    last_success_at: H,
    last_success_fingerprint: "fp",
    last_error: null,
    last_copy: { monitors: 1, windows: 0, skipped: [], unheard_push: [], keep: [] },
    pending_confirm: { main_id: "main-2", empty: false, at: H },
    confirmed_awaiting_copy: null,
  }).run();
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "copy-1", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "copy-1", { status: "down", at: H - 5_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    now: H,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/home").some((m) =>
    (m.monitor as { id: string }).id === "copy-1" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "the copied monitor alerts at once while confirmation waits");
});

both("the back message says a copy waits for confirmation and the backup keeps alerting", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
    state: "down",
    last_state: "down",
    own_state: "down",
    own_message: "missed push",
    own_at: H - 400_000,
    deadline_at: H - 100_000,
  });
  await setStandbyForStatement(backup, "home").run();
  await syncInStatement(backup, {
    main_id: "main-1",
    allow_empty: false,
    last_attempt_at: H,
    last_success_at: H,
    last_success_fingerprint: "fp",
    last_error: null,
    last_copy: { monitors: 0, windows: 0, skipped: [], unheard_push: [], keep: [] },
    pending_confirm: { main_id: "main-2", empty: false, at: H },
    confirmed_awaiting_copy: null,
  }).run();
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "home", { status: "up", at: H - 20_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    now: H,
    log: () => undefined,
  });
  const [message] = fake.hooks("/hook/home");
  assert.deepEqual((message.alerts as { to: string }[]).map((alert) => alert.to), ["up"]);
  assert.match(String(message.note), /A copy waits for confirmation in Settings; this backup keeps alerting\./);
  assert.doesNotMatch(String(message.note), /holds its alerts again/);
});

both("the back message says the backup is alerting when a confirmation waits for its first copy", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
    state: "down",
    last_state: "down",
    own_state: "down",
    own_message: "missed push",
    own_at: H - 400_000,
    deadline_at: H - 100_000,
  });
  await setStandbyForStatement(backup, "home").run();
  await syncInStatement(backup, {
    main_id: "main-2",
    allow_empty: false,
    last_attempt_at: H,
    last_success_at: H - 60_000,
    last_success_fingerprint: "fp",
    last_error: null,
    last_copy: { monitors: 0, windows: 0, skipped: [], unheard_push: [], keep: [] },
    pending_confirm: null,
    confirmed_awaiting_copy: "main-2",
  }).run();
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "home", { status: "up", at: H - 20_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    now: H,
    log: () => undefined,
  });
  const [message] = fake.hooks("/hook/home");
  assert.deepEqual((message.alerts as { to: string }[]).map((alert) => alert.to), ["up"]);
  assert.equal(message.note, "The main Canary reports again. This backup is alerting.");
});

both("after a confirmation backup mode holds nothing until the first copy from that main succeeds", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main-job"),
  });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
    state: "up",
    last_state: "up",
    own_state: "up",
    own_at: H,
    deadline_at: H + 280_000,
    up_since: H,
  });
  await setStandbyForStatement(backup, "home").run();
  assert.equal((await applySync(backup, payloadOf(await buildSnapshot(main, "main-1")), { target: "cloudflare", now: H })).status, 200);
  const copiedId = (await backup.prepare("SELECT id FROM monitors WHERE copied_from = 'm1'").first<{ id: string }>())!.id;

  // A new main asks to copy; the owner confirms.
  const snapshot2 = await buildSnapshot(main, "main-2");
  assert.equal((await applySync(backup, payloadOf(snapshot2), { target: "cloudflare", now: H + MIN })).status, 409);
  const confirmed = await call(envFor(backend), "POST", "/api/v1/sync/confirm", ADMIN_TOKEN, { main_id: "main-2", allow_empty: false });
  assert.equal(confirmed.status, 200, await confirmed.clone().text());
  assert.equal((await readSyncIn(backup)).confirmed_awaiting_copy, "main-2");

  // Before the new main's first successful copy, the copied monitor alerts at once.
  const tick = (at: number) =>
    runScheduledTick(backup, {
      limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
      alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
      subrequestLimit: Number.POSITIVE_INFINITY,
      syncToken: SYNC_TOKEN,
      now: at,
      log: () => undefined,
    });
  let context = await readSchedulerContext(backup);
  await applyPush(backup, "home", { status: "up", at: H + 2 * MIN - 20_000 }, context);
  await applyPush(backup, copiedId, { status: "up", at: H + 2 * MIN - 15_000 }, context);
  await applyPush(backup, copiedId, { status: "down", at: H + 2 * MIN - 5_000 }, context);
  await tick(H + 2 * MIN);
  const sent = () => fake.hooks("/hook/home").filter((message) => (message.monitor as { id: string }).id === copiedId);
  assert.equal(sent().length, 1, "the copied monitor alerts at once after confirmation");
  assert.equal((sent()[0].alerts as { to: string }[]).at(-1)?.to, "down");

  // A copy from the new main refused for another reason does not end the wait.
  const bad = await applySync(backup, { ...payloadOf(snapshot2), version: 2 }, { target: "cloudflare", now: H + 2 * MIN + 30_000 });
  assert.equal(bad.status, 400);
  assert.equal((await readSyncIn(backup)).confirmed_awaiting_copy, "main-2");
  context = await readSchedulerContext(backup);
  await applyPush(backup, "home", { status: "up", at: H + 3 * MIN - 20_000 }, context);
  await applyPush(backup, copiedId, { status: "up", at: H + 3 * MIN - 15_000 }, context);
  await applyPush(backup, copiedId, { status: "down", at: H + 3 * MIN - 5_000 }, context);
  await tick(H + 3 * MIN);
  assert.equal(sent().length, 2, "still alerting at once after a refused copy");
  assert.equal((sent()[1].alerts as { to: string }[]).at(-1)?.to, "down");

  // The first successful copy from that main ends it: copied monitors are held again.
  assert.equal((await applySync(backup, payloadOf(snapshot2), { target: "cloudflare", now: H + 4 * MIN })).status, 200);
  const after = await readSyncIn(backup);
  assert.equal(after.confirmed_awaiting_copy, null);
  assert.equal(after.main_id, "main-2");
  // The recovery of the failure the backup told is sent, ending that batch.
  context = await readSchedulerContext(backup);
  await applyPush(backup, "home", { status: "up", at: H + 5 * MIN - 20_000 }, context);
  await applyPush(backup, copiedId, { status: "up", at: H + 5 * MIN - 15_000 }, context);
  await tick(H + 5 * MIN);
  assert.equal(sent().length, 3, "the told failure's recovery is still sent");
  assert.equal((sent()[2].alerts as { to: string }[]).at(-1)?.to, "up");

  // A new failure is held again now that the new main's copy has succeeded.
  context = await readSchedulerContext(backup);
  await applyPush(backup, "home", { status: "up", at: H + 6 * MIN - 20_000 }, context);
  await applyPush(backup, copiedId, { status: "down", at: H + 6 * MIN - 5_000 }, context);
  await tick(H + 6 * MIN);
  assert.equal(sent().length, 3, "held again after the first copy from the new main");
  const waiting = await backup.prepare("SELECT COUNT(*) AS n FROM alerts WHERE monitor_id = ?").bind(copiedId).first<{ n: number }>();
  assert.equal(waiting?.n, 1);
});

both("a copied monitor set to alert raises its alert without a stored channel while the copy is on", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
    state: "down",
    last_state: "down",
    own_state: "down",
    own_at: H - 300_000,
    deadline_at: H - 1,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-missed",
    name: "Copied job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0006",
    copied_from: "main-6",
    sync_alerts: 1,
    notify_type: null,
    state: "up",
    last_state: "up",
    own_state: "up",
    own_at: H - 90_000,
    evaluated_at: H - 120_000,
    deadline_at: H - 1,
    up_since: H - 120_000,
  });
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    now: H,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/home").some((m) =>
    (m.monitor as { id: string }).id === "copy-missed" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "the missed push raised and was sent after the channel rule restored the channel");
  assert.equal((await getMonitor(backup, "copy-missed")).notify_webhook_url, fake.url("/hook/home"));

  // A push on the same monitor while the copy is on raises an alert even with no stored channel.
  let clock = H - 20_000;
  const routes = new Hono().route("/api/push", createPushRoutes({ now: () => clock }));
  await insertMonitor(backup, {
    id: "copy-push",
    name: "Copied push - Example",
    type: "push",
    push_token: "push-token-main-0007",
    copied_from: "main-7",
    sync_alerts: 1,
    notify_type: null,
  });
  const up = await routes.fetch(new Request("https://backup.example/api/push/push-token-main-0007?status=up"), {
    DB: backup, TARGET: "node", SYNC_TOKEN,
  });
  assert.equal(up.status, 200);
  clock = H;
  const down = await routes.fetch(new Request("https://backup.example/api/push/push-token-main-0007?status=down"), {
    DB: backup, TARGET: "node", SYNC_TOKEN,
  });
  assert.equal(down.status, 200);
  const queued = await backup.prepare("SELECT COUNT(*) AS n FROM alerts WHERE monitor_id = 'copy-push'").first<{ n: number }>();
  assert.equal(queued?.n, 1, "the push raised its alert while the copy is on");
  // With the copy off, the same push raises none.
  await insertMonitor(backup, {
    id: "copy-off-push",
    name: "Copied push off - Example",
    type: "push",
    push_token: "push-token-main-0008",
    copied_from: "main-8",
    sync_alerts: 1,
    notify_type: null,
  });
  clock = H - 20_000;
  await routes.fetch(new Request("https://backup.example/api/push/push-token-main-0008?status=up"), { DB: backup, TARGET: "node" });
  clock = H;
  await routes.fetch(new Request("https://backup.example/api/push/push-token-main-0008?status=down"), { DB: backup, TARGET: "node" });
  const offQueued = await backup.prepare("SELECT COUNT(*) AS n FROM alerts WHERE monitor_id = 'copy-off-push'").first<{ n: number }>();
  assert.equal(offQueued?.n, 0);
});

both("a copy that turns alerts off clears sent_state", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    push_token: "push-token-main-0009",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/main-job"),
  });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
  });
  await setStandbyForStatement(backup, "home").run();
  const first = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, first, { target: "cloudflare", now: H })).status, 200);
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  await backup
    .prepare("INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at, skipped, sent_state, sent_note) VALUES (?, 2, ?, ?, 'digest', ?, 0, 'down', 'alerting')")
    .bind(copied.id, H + MIN, 10, H)
    .run();
  await main.prepare("UPDATE monitors SET notify_type = NULL, notify_webhook_url = NULL WHERE id = 'm1'").run();
  const second = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, second, { target: "cloudflare", now: H + MIN })).status, 200);
  const status = await backup
    .prepare("SELECT sent_state, sent_note FROM alert_status WHERE monitor_id = ?")
    .bind(copied.id)
    .first<{ sent_state: string | null; sent_note: string | null }>();
  assert.equal(status?.sent_state, null);
  assert.equal(status?.sent_note, null);
  assert.equal((await getMonitor(backup, copied.id)).notify_type, null);
});

both("a copy that turns alerts back on clears sent_state", async (backend) => {
  const { main, backup } = sides(backend);
  await insertMonitor(main, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    push_token: "push-token-main-0012",
  });
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
  });
  await setStandbyForStatement(backup, "home").run();
  const off = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, off, { target: "cloudflare", now: H })).status, 200);
  const copied = (await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'm1'").first<MonitorRecord>())!;
  assert.equal(copied.sync_alerts, 0);
  await backup
    .prepare("INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at, skipped, sent_state, sent_note) VALUES (?, 2, ?, ?, 'digest', ?, 0, 'down', 'alerting')")
    .bind(copied.id, H + MIN, 10, H)
    .run();
  await main.prepare("UPDATE monitors SET notify_type = 'webhook', notify_webhook_url = ? WHERE id = 'm1'").bind(fake.url("/hook/main-job")).run();
  const on = payloadOf(await buildSnapshot(main, "main-1"));
  assert.equal((await applySync(backup, on, { target: "cloudflare", now: H + MIN })).status, 200);
  assert.equal((await getMonitor(backup, copied.id)).sync_alerts, 1);
  const status = await backup
    .prepare("SELECT sent_state, sent_note FROM alert_status WHERE monitor_id = ?")
    .bind(copied.id)
    .first<{ sent_state: string | null; sent_note: string | null }>();
  assert.equal(status?.sent_state, null);
  assert.equal(status?.sent_note, null);
});

both("removing a monitor's channel by hand clears sent_state", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "copy-1",
    name: "Copied job - Example",
    type: "push",
    push_token: "push-token-main-0010",
    copied_from: "main-10",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/custom"),
  });
  await backup
    .prepare("INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at, skipped, sent_state, sent_note) VALUES ('copy-1', 2, ?, ?, 'digest', ?, 0, 'down', 'alerting')")
    .bind(H + MIN, 10, H)
    .run();
  const off = envFor(backend, { SYNC_TOKEN: undefined, TARGET: "node" });
  const response = await call(off, "PATCH", "/api/v1/monitors/copy-1", ADMIN_TOKEN, { notify_type: null });
  assert.equal(response.status, 200, await response.clone().text());
  const status = await backup
    .prepare("SELECT sent_state, sent_note FROM alert_status WHERE monitor_id = 'copy-1'")
    .first<{ sent_state: string | null; sent_note: string | null }>();
  assert.equal(status?.sent_state, null);
  assert.equal(status?.sent_note, null);
  assert.equal((await getMonitor(backup, "copy-1")).notify_type, null);
});

both("a Canary with neither the copy nor backup mode makes the same tick queries as main", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "m1",
    name: "Job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0011",
  });
  const recorder = recordingAdapter(backup);
  await runScheduledTick(recorder.adapter, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    now: H,
    log: () => undefined,
  });
  // One alerts scan outside the batches, as on main; no settings read for the copy.
  assert.equal(recorder.readCount(), 1, "only the alerts scan outside the tick's batches");
  assert.equal(recorder.batchCount(), 2, "one read batch and one write batch, as on main");
});

both("Home Canary without a channel does not clear a copied monitor's stored channel", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    state: "down",
    last_state: "down",
    own_state: "down",
    own_at: H - 300_000,
    deadline_at: H - 1,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-1",
    name: "Copied job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0012",
    copied_from: "main-12",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/copy-own"),
  });
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "copy-1", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "copy-1", { status: "down", at: H - 5_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    now: H,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/copy-own").some((m) =>
    (m.monitor as { id: string }).id === "copy-1" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "the copied monitor keeps its stored channel when Home Canary has none");
  assert.equal((await getMonitor(backup, "copy-1")).notify_webhook_url, fake.url("/hook/copy-own"));
});

both("a copy set not to alert sends through no channel while the copy is on", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/home"),
    state: "down",
    last_state: "down",
    own_state: "down",
    own_at: H - 300_000,
    deadline_at: H - 1,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-quiet",
    name: "Copied quiet - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0013",
    copied_from: "main-13",
    sync_alerts: 0,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/stored"),
  });
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "copy-quiet", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "copy-quiet", { status: "down", at: H - 5_000 }, context);
  await runScheduledTick(backup, {
    limits: { ...NODE_LIMITS, maxTimeoutMs: 500 },
    alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    subrequestLimit: Number.POSITIVE_INFINITY,
    syncToken: SYNC_TOKEN,
    now: H,
    log: () => undefined,
  });
  assert.equal(fake.hooks("/hook/stored").length, 0);
  assert.equal(fake.hooks("/hook/home").length, 0);
});

both("channel_problem is reported only while the copy is on", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-1",
    name: "Copied job - Example",
    type: "push",
    push_token: "push-token-main-0014",
    copied_from: "main-14",
    sync_alerts: 1,
  });
  const off = (await (await call(envFor(backend, { SYNC_TOKEN: undefined }), "GET", "/api/v1/sync")).json()) as { channel_problem: string | null };
  assert.equal(off.channel_problem, null);
  const on = (await (await call(envFor(backend), "GET", "/api/v1/sync")).json()) as { channel_problem: string | null };
  assert.equal(on.channel_problem, "On the backup, open Settings. Under Backup mode, choose the monitor that watches the main Canary, and give it an alert channel.");
});

both("delivery uses the Home Canary channel from its own read batch", async (backend) => {
  const { backup } = sides(backend);
  await insertMonitor(backup, {
    id: "home",
    name: "Home Canary - Example",
    type: "push",
    push_token: "home-token-00000001",
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/new"),
    state: "down",
    last_state: "down",
    own_state: "down",
    own_at: H - 300_000,
    deadline_at: H - 1,
  });
  await setStandbyForStatement(backup, "home").run();
  await insertMonitor(backup, {
    id: "copy-1",
    name: "Copied job - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "push-token-main-0015",
    copied_from: "main-15",
    sync_alerts: 1,
    notify_type: "webhook",
    notify_webhook_url: fake.url("/hook/old"),
  });
  const context = await readSchedulerContext(backup);
  await applyPush(backup, "copy-1", { status: "up", at: H - 15_000 }, context);
  await applyPush(backup, "copy-1", { status: "down", at: H - 5_000 }, context);
  await deliverAlerts(backup, {
    limits: { ...NODE_ALERT_LIMITS, timeoutMs: 500 },
    now: H,
    copyOn: true,
    syncUrlSet: false,
    log: () => undefined,
  });
  assert.ok(fake.hooks("/hook/new").some((m) =>
    (m.monitor as { id: string }).id === "copy-1" &&
    (m.alerts as { to: string }[]).some((a) => a.to === "down"),
  ), "delivery itself uses Home Canary's channel");
  assert.equal(fake.hooks("/hook/old").length, 0);
});
