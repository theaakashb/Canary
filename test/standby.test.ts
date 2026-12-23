import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { alertContent } from "../src/alerts/format.ts";
import { DEGRADED_MESSAGE } from "../src/alerts/heartbeat.ts";
import { CLOUDFLARE_ALERT_LIMITS, DELIVERY_TROUBLE_MS, NODE_ALERT_LIMITS, type AlertLimits } from "../src/alerts/limits.ts";
import { runScheduledTick, type ScheduledTickReport } from "../src/alerts/run.ts";
import { HOLD_MS, STILL_REPORTING_MARGIN_MS as STILL_MARGIN, standbyView, type StandbyMonitor } from "../src/alerts/standby.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import { applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { createPushRoutes } from "../src/push/routes.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import { readSchedulerContext } from "../src/scheduler/last-run.ts";
import { CLOUDFLARE_LIMITS, CLOUDFLARE_SUBREQUESTS, NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import { applyPush, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import { createD1Backend, createSqliteBackend, insertMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";
import { startFakeAlerts, type FakeAlerts } from "./helpers/fake-alerts.ts";
import { startTargets, type FakeTargets } from "./helpers/targets.ts";

/*
 * Backup mode through the real scheduled tick, on D1 and node:sqlite. The
 * backup runs with Cloudflare's limits, one tick a minute. Its monitors:
 *
 * - `main`: the push monitor the main Canary's heartbeat reaches (interval
 *   60 s, grace 240 s: silent past 5 minutes), named by `standby_for`;
 * - `x`, `y`: push monitors whose senders report to both Canaries (deadline
 *   2 minutes);
 * - `site`: a pull check of a public site.
 *
 * Each has its own webhook, so the messages of each are counted apart.
 */

const SEC = 1000;
const MIN = 60_000;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
const SHORT = 300;
const MAIN = "main";

const CF_ALERTS: AlertLimits = { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: SHORT, allowPrivateTargets: true };
const NODE_ALERTS: AlertLimits = { ...NODE_ALERT_LIMITS, timeoutMs: SHORT };
const CF_TICK: TickLimits = { ...CLOUDFLARE_LIMITS, maxTimeoutMs: SHORT, deadlineMs: 7 * SHORT + 1000, allowPrivateTargets: true };
const NODE_TICK: TickLimits = { ...NODE_LIMITS, maxTimeoutMs: SHORT };

let d1: TestBackend;
let sqlite: TestBackend;
let fake: FakeAlerts;
let targets: FakeTargets;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  fake = await startFakeAlerts();
  targets = await startTargets();
});

after(async () => {
  await d1.close();
  await sqlite.close();
  await fake.close();
  await targets.close();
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
  targets.reset();
});

function both(name: string, fn: (adapter: DbAdapter) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter));
}

function webhook(name: string): Partial<MonitorRecord> {
  return { notify_type: "webhook", notify_webhook_url: fake.url(`/hook/${name}`) };
}

/** Messages each monitor's webhook received. */
function messages(name: string): Record<string, unknown>[] {
  return fake.hooks(`/hook/${name}`);
}

function states(message: Record<string, unknown>): string[] {
  return (message.alerts as { from: string | null; to: string }[]).map((alert) => `${alert.from}>${alert.to}`);
}

async function setup(adapter: DbAdapter, options: { standby?: boolean } = {}): Promise<void> {
  await insertMonitor(adapter, {
    id: MAIN,
    name: "Home Canary - Example",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-canary-token-01",
    ...webhook("main"),
  });
  for (const id of ["x", "y"]) {
    await insertMonitor(adapter, { id, name: `Watchdog - ${id.toUpperCase()}`, interval_seconds: 60, grace_seconds: 60, ...webhook(id) });
  }
  await insertMonitor(adapter, {
    id: "site",
    name: "Site - Example",
    type: "pull",
    url: targets.url("/ok?m=site"),
    interval_seconds: 60,
    timeout_ms: SHORT,
    ...webhook("site"),
  });
  if (options.standby !== false) await setStandbyForStatement(adapter, MAIN).run();
}

async function siteFails(adapter: DbAdapter, fails: boolean): Promise<void> {
  const url = targets.url(fails ? "/status?code=503&m=site" : "/ok?m=site");
  await adapter.prepare("UPDATE monitors SET url = ? WHERE id = 'site'").bind(url).run();
}

async function push(adapter: DbAdapter, id: string, at: number, status: MonitorState = "up"): Promise<void> {
  const outcome = await applyPush(adapter, id, { status, at }, await readSchedulerContext(adapter));
  assert.equal(outcome.ok, true, `push ${id}: ${outcome.reason ?? ""}`);
}

function tick(adapter: DbAdapter, at: number, extra: { heartbeatUrl?: string; fetch?: FetchLike } = {}): Promise<ScheduledTickReport> {
  return runScheduledTick(adapter, {
    limits: CF_TICK,
    alertLimits: CF_ALERTS,
    subrequestLimit: CLOUDFLARE_SUBREQUESTS,
    now: at,
    log: () => undefined,
    ...extra,
  });
}

interface Live {
  /** The main Canary's heartbeat reaches the backup (`degraded`: it says it cannot deliver). */
  main?: boolean | "degraded";
  /** Senders that push this minute. */
  senders?: readonly string[];
}

/** One minute of the backup: the pushes that arrive, then its tick at minute `m`. */
async function minute(adapter: DbAdapter, m: number, live: Live): Promise<ScheduledTickReport> {
  const at = H + m * MIN;
  if (live.main) await push(adapter, MAIN, at - 20 * SEC, live.main === "degraded" ? "degraded" : "up");
  for (const id of live.senders ?? []) await push(adapter, id, at - 15 * SEC);
  return tick(adapter, at);
}

/** Minutes `from` to `to` inclusive, with the pushes `live(m)` says. */
async function minutes(adapter: DbAdapter, from: number, to: number, live: (m: number) => Live): Promise<void> {
  for (let m = from; m <= to; m++) await minute(adapter, m, live(m));
}

const ALL = { main: true, senders: ["x", "y"] } as const;

async function waiting(adapter: DbAdapter, id: string): Promise<number> {
  const row = await adapter.prepare("SELECT COUNT(*) AS n FROM alerts WHERE monitor_id = ?").bind(id).first<{ n: number }>();
  return row?.n ?? 0;
}

async function deliveryState(adapter: DbAdapter, id: string) {
  return adapter
    .prepare("SELECT attempts, tried_upto, skipped, sent_state, failed_at FROM alert_status WHERE monitor_id = ?")
    .bind(id)
    .first<{ attempts: number; tried_upto: number | null; skipped: number; sent_state: string | null; failed_at: number | null }>();
}

// ------------------------------------------------------------ unset, and setup

both("without standby_for nothing is held and messages are unchanged", async (adapter) => {
  await setup(adapter, { standby: false });
  await minutes(adapter, 0, 2, () => ALL);
  // x stops while the main Canary is alive: sent at once, as always.
  await minutes(adapter, 3, 5, () => ({ main: true, senders: ["y"] }));
  const [message] = messages("x");
  assert.deepEqual(states(message), ["up>down"]);
  assert.equal("backup" in message, false);
  assert.equal("note" in message, false);
  assert.equal(await waiting(adapter, "x"), 0);
});

// ------------------------------------------------------------ the plan's table

both("a home server down while the main Canary is fine: the backup stays quiet", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // x stops after minute 2 (missed at minute 4), and the public site fails at
  // minutes 3 and 4 (down at 4): the main Canary reports both.
  await siteFails(adapter, true);
  await minutes(adapter, 3, 4, () => ({ main: true, senders: ["y"] }));
  assert.equal(await waiting(adapter, "x"), 1);
  assert.equal(await waiting(adapter, "site"), 1);
  // Held: no claim, no attempt, no delivery row.
  assert.equal(await deliveryState(adapter, "x"), null);
  // Dropped once the main Canary is heard 5 minutes after the change, not before.
  await minutes(adapter, 5, 9, () => ({ main: true, senders: ["y"] }));
  assert.equal(await waiting(adapter, "x"), 1, "main heard at 8:40, under 5 minutes after 4:00");
  const report = await minute(adapter, 10, { main: true, senders: ["y"] });
  assert.equal(report.alerts?.heldDropped, 2);
  assert.equal(await waiting(adapter, "x"), 0);
  assert.equal(await waiting(adapter, "site"), 0);
  // Recoveries are held and dropped the same way.
  await siteFails(adapter, false);
  await minutes(adapter, 11, 20, () => ALL);
  assert.equal(fake.requests.length, 0, "the backup sent nothing");
  assert.equal(await waiting(adapter, "x") + (await waiting(adapter, "site")), 0);
  assert.equal(await deliveryState(adapter, "x"), null);
});

both("the main Canary down, the rest of home fine: one message, then normal alerts", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // The board dies after minute 2; the senders keep reporting.
  await minutes(adapter, 3, 9, () => ({ senders: ["x", "y"] }));
  const [silent] = messages("main");
  assert.deepEqual(states(silent), ["up>down"]);
  assert.equal(silent.backup, true);
  assert.match(String(silent.note), /Other senders still report, so the main Canary or its machine is down/);
  // Then the backup alerts as usual: the public site, and a sender that stops.
  await siteFails(adapter, true);
  await minutes(adapter, 10, 11, () => ({ senders: ["x", "y"] }));
  await minutes(adapter, 12, 15, () => ({ senders: ["y"] }));
  assert.deepEqual(messages("site").map(states), [["up>down"]]);
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.equal(messages("x")[0].backup, true);
  assert.equal(messages("main").length, 1);
});

both("home internet or power out: one message, missed pushes wait, one message when back", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // Nothing at home reports for 40 minutes; the public site stays up.
  await minutes(adapter, 3, 42, () => ({}));
  const [silent] = messages("main");
  assert.deepEqual(states(silent), ["up>down"]);
  assert.match(String(silent.note), /nothing else at home reports: probably internet or power/);
  assert.equal(messages("x").length + messages("y").length, 0, "missed pushes wait");
  assert.equal(await waiting(adapter, "x"), 1);
  // Everything is back.
  await minutes(adapter, 43, 50, () => ALL);
  assert.equal(messages("main").length, 2);
  assert.deepEqual(states(messages("main")[1]), ["down>up"]);
  assert.match(String(messages("main")[1].note), /reports again/);
  assert.equal(fake.requests.length, 2, "two messages from the backup in all");
  assert.equal(await waiting(adapter, "x") + (await waiting(adapter, "y")), 0);
});

both("home dark: a public site that fails still alerts, and missed pushes go once a sender reports", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  await siteFails(adapter, true);
  await minutes(adapter, 3, 10, () => ({}));
  assert.deepEqual(messages("site").map(states), [["up>down"]]);
  assert.equal(messages("x").length + messages("y").length, 0);
  // The connection is back but the board is still dead: y reports again,
  // so x's missed push is sent, and y's own down and recovery with it.
  await minutes(adapter, 11, 12, () => ({ senders: ["y"] }));
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.deepEqual(messages("y").map(states), [["up>down", "down>up"]]);
});

both("both run but cannot see each other: the backup alerts, doubles allowed", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // The main Canary's heartbeat no longer reaches the backup, though it runs.
  await minutes(adapter, 3, 8, () => ({ senders: ["x", "y"] }));
  await minutes(adapter, 9, 12, () => ({ senders: ["y"] }));
  assert.equal(messages("main").length, 1);
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
});

// ------------------------------------------------------------ unclear cases

both("a failure just before the main Canary dies is still reported", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // x is missed at minute 4, while the main Canary is alive: held.
  await minutes(adapter, 3, 6, () => ({ main: true, senders: ["y"] }));
  assert.equal(messages("x").length, 0);
  // The main Canary was last heard at 5:40, under 5 minutes after 4:00, and
  // is silent past its deadline at minute 11.
  await minutes(adapter, 7, 10, () => ({ senders: ["y"] }));
  assert.equal(messages("x").length, 0);
  await minute(adapter, 11, { senders: ["y"] });
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.equal(messages("main").length, 1);
});

both("a flapping main Canary: nothing is lost and its own alerts are never held", async (adapter) => {
  await setup(adapter);
  // Heard up to 4:40 (down at 10), from 14:40 to 15:40 (down at 21), and from 29:40.
  const alive = (m: number): boolean => m <= 5 || (m >= 15 && m <= 16) || m >= 30;
  // x stops after minute 1: missed at 3 while the main Canary is alive, held.
  // The site fails at 15 and 16 (down at 16, held), and is back at 25.
  for (let m = 0; m <= 35; m++) {
    if (m === 15) await siteFails(adapter, true);
    if (m === 25) await siteFails(adapter, false);
    await minute(adapter, m, { main: alive(m), senders: m <= 1 ? ["x", "y"] : ["y"] });
  }
  assert.deepEqual(messages("main").map(states), [["up>down"], ["down>up"], ["up>down"], ["down>up"]]);
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.deepEqual(messages("site").map(states), [["up>down"], ["down>up"]]);
});

both("the main Canary degraded (it cannot deliver): the backup sends", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  await minutes(adapter, 3, 5, () => ({ main: "degraded", senders: ["y"] }));
  assert.deepEqual(messages("main").map(states), [["up>degraded"]]);
  assert.match(String(messages("main")[0].note), /reports degraded/);
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
});

both("a main Canary never heard: the backup sends", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ({ senders: ["x", "y"] }));
  await minutes(adapter, 3, 5, () => ({ senders: ["y"] }));
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.equal(messages("x")[0].backup, true);
});

for (const how of ["deleted", "paused"] as const) {
  both(`standby_for naming a ${how} monitor: the backup sends`, async (adapter) => {
    await setup(adapter);
    await minutes(adapter, 0, 2, () => ALL);
    await minutes(adapter, 3, 3, () => ({ main: true, senders: ["y"] }));
    // x is missed at minute 4, while the main-watching monitor is gone.
    await adapter.prepare(how === "deleted" ? "DELETE FROM monitors WHERE id = ?" : "UPDATE monitors SET paused = 1 WHERE id = ?").bind(MAIN).run();
    await minutes(adapter, 4, 5, () => ({ senders: ["y"] }));
    assert.deepEqual(messages("x").map(states), [["up>down"]]);
    assert.equal(messages("x")[0].backup, true);
  });
}

both("a failure the backup reported is followed by its recovery, even with the main Canary back", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // The main Canary is gone at minute 7; x is missed at minute 9: sent.
  await minutes(adapter, 3, 7, () => ({ senders: ["x", "y"] }));
  await minutes(adapter, 8, 11, () => ({ senders: ["y"] }));
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.equal((await deliveryState(adapter, "x"))?.sent_state, "down");
  // The main Canary is back at 12, x at 14: the recovery is still sent.
  await minutes(adapter, 12, 13, () => ({ main: true, senders: ["y"] }));
  await minutes(adapter, 14, 16, () => ALL);
  assert.deepEqual(messages("x").map(states), [["up>down"], ["down>up"]]);
  // After that, x is held again.
  await minutes(adapter, 17, 30, () => ({ main: true, senders: ["y"] }));
  assert.equal(messages("x").length, 2);
});

both("holding uses no attempt: alerts held for a long time are still sent at the first attempt", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // Home dark from minute 3: x and y are missed at 4 and held for 20 minutes.
  await minutes(adapter, 3, 24, () => ({}));
  assert.equal(await waiting(adapter, "x"), 1);
  assert.equal(await deliveryState(adapter, "x"), null, "no claim while held");
  assert.equal(messages("x").length, 0);
  // y reports again: x is sent, at its first attempt, and delivered.
  await minute(adapter, 25, { senders: ["y"] });
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.deepEqual({ ...(await deliveryState(adapter, "x")) }, {
    attempts: 0,
    tried_upto: null,
    skipped: 0,
    sent_state: "down",
    failed_at: null,
  });
});

// ------------------------------------------------------------ restarts

test("a restart while alerts are held [sqlite file]", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-standby-"));
  const path = join(dir, "canary.db");
  try {
    let adapter = createSqliteAdapter(path);
    await applyMigrations(adapter);
    await setup(adapter);
    await minutes(adapter, 0, 2, () => ALL);
    await minutes(adapter, 3, 6, () => ({ main: true, senders: ["y"] }));
    assert.equal(await waiting(adapter, "x"), 1);
    adapter.close();
    adapter = createSqliteAdapter(path);
    await applyMigrations(adapter);
    // After the restart the main Canary is silent: x is sent at minute 11.
    await minutes(adapter, 7, 12, () => ({ senders: ["y"] }));
    assert.deepEqual(messages("x").map(states), [["up>down"]]);
    adapter.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a restart while alerts are held [d1, persisted]", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-standby-d1-"));
  const open = async (): Promise<{ adapter: DbAdapter; close(): Promise<void> }> => {
    const mf = new Miniflare({
      ...convertV4MiniflareOptions({
        modules: true,
        script: `export default { fetch() { return new Response("ok"); } };`,
        compatibilityDate: "2026-12-22",
        d1Databases: { DB: "canary-standby" },
      }),
      // Kept on disk, so a second instance opens the same database.
      resourcePersistencePath: dir,
    });
    const adapter: DbAdapter = await mf.getD1Database("DB");
    await applyMigrations(adapter);
    return { adapter, close: () => mf.dispose() };
  };
  let backend = await open();
  try {
    await setup(backend.adapter);
    await minutes(backend.adapter, 0, 2, () => ALL);
    await minutes(backend.adapter, 3, 5, () => ({ main: true, senders: ["y"] }));
    assert.equal(await waiting(backend.adapter, "x"), 1);
    await backend.close();
    backend = await open();
    // The main Canary keeps reporting after the restart: x is dropped at 10.
    await minutes(backend.adapter, 6, 9, () => ({ main: true, senders: ["y"] }));
    assert.equal(await waiting(backend.adapter, "x"), 1);
    await minute(backend.adapter, 10, { main: true, senders: ["y"] });
    assert.equal(await waiting(backend.adapter, "x"), 0);
    assert.equal(fake.requests.length, 0);
  } finally {
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ the degraded heartbeat

/**
 * A main Canary (Node limits, one tick a minute here) whose heartbeat goes to
 * the backup's real push route, both in this process: requests to
 * `backup.example` are answered by the push routes on the backup's database,
 * at the simulated time.
 */
function linked(main: DbAdapter, backup: DbAdapter, clock: { now: number }) {
  const routes = new Hono<{ Bindings: { DB: DbAdapter } }>().route("/api/push", createPushRoutes({ now: () => clock.now }));
  const doFetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "backup.example") return routes.fetch(new Request(url, init), { DB: backup });
    return fetch(input, init);
  };
  const heartbeatUrl = "http://backup.example/api/push/home-canary-token-01?status=up&msg=OK";
  return {
    async mainTick(at: number): Promise<ScheduledTickReport> {
      clock.now = at;
      return runScheduledTick(main, {
        limits: NODE_TICK,
        alertLimits: NODE_ALERTS,
        subrequestLimit: Number.POSITIVE_INFINITY,
        heartbeatUrl,
        fetch: doFetch,
        now: at,
        log: () => undefined,
      });
    },
  };
}

for (const [mainName, backupName] of [["sqlite", "d1"], ["d1", "sqlite"]] as const) {
  test(`a main Canary that cannot deliver says degraded, and the backup sends [main ${mainName}, backup ${backupName}]`, async () => {
    const main = (mainName === "d1" ? d1 : sqlite).adapter;
    const backup = (backupName === "d1" ? d1 : sqlite).adapter;
    await setup(backup);
    // At home, the same site, alerting through a webhook that fails.
    await insertMonitor(main, {
      id: "home-site",
      name: "Site - Example",
      type: "pull",
      url: targets.url("/ok?m=home"),
      interval_seconds: 60,
      timeout_ms: SHORT,
      ...webhook("fail"),
    });
    const link = linked(main, backup, { now: H });
    for (let m = 0; m <= 2; m++) {
      const report = await link.mainTick(H + m * MIN - 20 * SEC);
      assert.equal(report.heartbeat?.ok, true);
      assert.equal(report.degraded, false);
      await minute(backup, m, { senders: ["x", "y"] });
    }
    // The site fails for both: at home at 2:40 and 3:40 (down, the send
    // fails), on the backup at 3:00 and 4:00.
    await siteFails(backup, true);
    await main.prepare("UPDATE monitors SET url = ? WHERE id = 'home-site'").bind(targets.url("/status?code=503&m=home")).run();
    await link.mainTick(H + 3 * MIN - 20 * SEC);
    await minute(backup, 3, { senders: ["x", "y"] });
    const failing = await link.mainTick(H + 4 * MIN - 20 * SEC);
    assert.equal(failing.alerts?.retrying, 1);
    assert.equal(failing.degraded, true);
    await minute(backup, 4, { senders: ["x", "y"] });
    // The backup heard `degraded` and sent its own copy of the site's failure.
    const own = await backup.prepare("SELECT state, own_message FROM monitors WHERE id = ?").bind(MAIN).first<{ state: string; own_message: string }>();
    assert.deepEqual({ ...own }, { state: "degraded", own_message: DEGRADED_MESSAGE });
    assert.deepEqual(messages("site").map(states), [["up>down"]]);
    assert.deepEqual(messages("main").map(states), [["up>degraded"]]);
  });
}

both("the heartbeat says degraded while a batch waits for a retry, and for an hour after a give-up", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("gone") });
  const beat = fake.url("/beat?status=up&msg=OK");
  const run = (at: number) =>
    runScheduledTick(adapter, {
      limits: NODE_TICK,
      alertLimits: NODE_ALERTS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl: beat,
      now: at,
      log: () => undefined,
    });
  const beats = (): string[] => fake.requests.filter((r) => r.path.startsWith("/beat")).map((r) => r.path);
  await push(adapter, "m1", H - 2 * MIN);
  assert.equal((await run(H - MIN)).degraded, false);
  assert.equal(beats().at(-1), "/beat?status=up&msg=OK");
  // A 410 gives the batch up at once.
  await push(adapter, "m1", H, "down");
  const report = await run(H);
  assert.equal(report.alerts?.gaveUp, 1);
  assert.equal(report.degraded, true);
  assert.equal(beats().at(-1), `/beat?status=degraded&msg=${encodeURIComponent(DEGRADED_MESSAGE).replace(/%20/g, "+")}`);
  // Nothing waits any more, but the give-up is recent.
  assert.equal((await run(H + DELIVERY_TROUBLE_MS - MIN)).degraded, true);
  assert.equal((await run(H + DELIVERY_TROUBLE_MS)).degraded, false);
  assert.equal(beats().at(-1), "/beat?status=up&msg=OK");
});

both("a batch waiting for a retry makes the heartbeat degraded until it is delivered", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("flaky") });
  fake.mode("flaky", "fail");
  const run = (at: number) =>
    runScheduledTick(adapter, {
      limits: NODE_TICK,
      alertLimits: NODE_ALERTS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl: fake.url("/beat"),
      now: at,
      log: () => undefined,
    });
  await push(adapter, "m1", H - 2 * MIN);
  await push(adapter, "m1", H - MIN, "down");
  assert.equal((await run(H - MIN)).degraded, true, "the first send failed");
  assert.equal((await run(H - 30 * SEC)).degraded, true, "waiting for its retry");
  fake.mode("flaky", "ok");
  const delivered = await run(H);
  assert.equal(delivered.alerts?.sent, 1);
  assert.equal(delivered.degraded, false);
});

test("HOLD_MS is the plan's 5 minutes", () => {
  assert.equal(HOLD_MS, 5 * MIN);
});

test("home counts as dark only when another sender missed its deadline too", () => {
  const base = { type: "push" as const, paused: 0, interval_seconds: 60, grace_seconds: 240 };
  const map = (...monitors: StandbyMonitor[]) => new Map(monitors.map((monitor) => [monitor.id, monitor]));
  const main = { ...base, id: MAIN, state: "down" as const, own_state: "down" as const, own_message: "missed push", own_at: H };
  const daily = { ...base, id: "daily", interval_seconds: 86_400, state: "up" as const, own_state: "up" as const, own_message: null, own_at: H - 3_600_000 };
  const now = H + 6 * MIN;
  // A daily sender that is not due yet says nothing: unclear, so not dark.
  assert.equal(standbyView(MAIN, map(main, daily), now)?.dark, false);
  // Once it has missed its own deadline too, and nobody reported since: dark.
  const missedDaily = { ...daily, state: "down" as const, own_state: "down" as const, own_message: "missed push" };
  assert.equal(standbyView(MAIN, map(main, missedDaily), now)?.dark, true);
  // A sender heard a minute after the main one went quiet: not dark.
  const heard = { ...daily, own_at: H + STILL_MARGIN + 1 };
  const view = standbyView(MAIN, map(main, missedDaily, { ...heard, id: "heard" }), now);
  assert.deepEqual([view?.dark, view?.reporting, view?.alive], [false, true, false]);
  // Unset: off.
  assert.equal(standbyView(null, map(main), now), null);
});

test("a backup's messages say so on the first line and in the webhook, and others are unchanged", () => {
  const alert = { id: 1, from_state: "up" as const, to_state: "down" as const, created_at: H };
  const plain = alertContent({ id: "x", name: "Watchdog - X" }, [alert]);
  assert.equal(plain.text, "Watchdog - X\nup to down, 2023-11-15 00:00 UTC");
  assert.equal("backup" in plain.payload, false);
  const backup = alertContent({ id: "x", name: "Watchdog - X" }, [alert], 0, { note: null });
  assert.equal(backup.text, "Backup Canary: Watchdog - X\nup to down, 2023-11-15 00:00 UTC");
  assert.deepEqual([backup.payload.backup, backup.payload.note], [true, null]);
  const note = alertContent({ id: MAIN, name: "Home Canary - Example" }, [alert], 0, { note: "Silent. This backup is alerting." });
  assert.equal(note.text.split("\n").at(-1), "Silent. This backup is alerting.");
});
