import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { deliverAlerts } from "../src/alerts/deliver.ts";
import { alertContent } from "../src/alerts/format.ts";
import { DEGRADED_MESSAGE } from "../src/alerts/heartbeat.ts";
import { CLOUDFLARE_ALERT_LIMITS, DEGRADED_WINDOW_MS, NODE_ALERT_LIMITS, type AlertLimits } from "../src/alerts/limits.ts";
import { runScheduledTick, type ScheduledTickReport } from "../src/alerts/run.ts";
import {
  HOLD_MIN_MS,
  STILL_REPORTING_MARGIN_MS as STILL_MARGIN,
  STORED_PUSH_LAG_MS,
  standbyView,
  type StandbyMonitor,
} from "../src/alerts/standby.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import { applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { createPushRoutes } from "../src/push/routes.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import { readSchedulerContext } from "../src/scheduler/last-run.ts";
import { CLOUDFLARE_LIMITS, CLOUDFLARE_SUBREQUESTS, NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import { applyPush, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import { createD1Backend, createSqliteBackend, insertMonitor, recordingAdapter, resetBackend, type TestBackend } from "./helpers/backends.ts";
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
 * - `site`: a pull check of a public site (every minute unless a test says
 *   otherwise).
 *
 * All copied monitors share the main-watching monitor's webhook, as the channel
 * rule makes them, so messages are counted apart by monitor id. The
 * pushes of minute m arrive 20 s (main) or 15 s (senders) before the tick of
 * minute m. So x or y last pushed in minute m is missed at the tick of minute
 * m + 2 (its deadline is m + 2 minutes minus 15 s), and main last heard in
 * minute m is missed at the tick of minute m + 5.
 */

const SEC = 1000;
const MIN = 60_000;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
const SHORT = 300;
const MAIN = "main";
const SYNC_TOKEN = "unit-test-sync-token-bbbbbbbbbbbbbbbb";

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
  return fake.hooks("/hook/main").filter((message) => (message.monitor as { id?: string } | undefined)?.id === name);
}

function states(message: Record<string, unknown>): string[] {
  return (message.alerts as { from: string | null; to: string }[]).map((alert) => `${alert.from}>${alert.to}`);
}

interface SetupOptions {
  standby?: boolean;
  /** false: no x and y, the fast senders. */
  fast?: boolean;
  /** false: the main-watching monitor has no alert channel. */
  mainChannel?: boolean;
  /** Grace of the main-watching monitor (interval is 60 s); 240 by default. */
  mainGrace?: number;
  /** Interval of the main-watching monitor; 60 s by default. */
  mainInterval?: number;
  siteInterval?: number;
  /** Extra push monitors: id, interval and grace in seconds. */
  extra?: readonly { id: string; interval: number; grace: number }[];
}

async function setup(adapter: DbAdapter, options: SetupOptions = {}): Promise<void> {
  await insertMonitor(adapter, {
    id: MAIN,
    name: "Home Canary - Example",
    interval_seconds: options.mainInterval ?? 60,
    grace_seconds: options.mainGrace ?? 240,
    push_token: "home-canary-token-01",
    ...(options.mainChannel === false ? {} : webhook("main")),
  });
  for (const id of options.fast === false ? [] : ["x", "y"]) {
    await insertMonitor(adapter, {
      id,
      name: `Watchdog - ${id.toUpperCase()}`,
      interval_seconds: 60,
      grace_seconds: 60,
      copied_from: `main-${id}`,
      sync_alerts: 1,
      ...webhook("main"),
    });
  }
  for (const extra of options.extra ?? []) {
    await insertMonitor(adapter, {
      id: extra.id,
      name: `Watchdog - ${extra.id}`,
      interval_seconds: extra.interval,
      grace_seconds: extra.grace,
      copied_from: `main-${extra.id}`,
      sync_alerts: 1,
      ...webhook("main"),
    });
  }
  await insertMonitor(adapter, {
    id: "site",
    name: "Site - Example",
    type: "pull",
    url: targets.url("/ok?m=site"),
    interval_seconds: options.siteInterval ?? 60,
    timeout_ms: SHORT,
    copied_from: "main-site",
    sync_alerts: 1,
    ...webhook("main"),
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
    syncToken: SYNC_TOKEN,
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
    .prepare("SELECT attempts, tried_upto, skipped, sent_state, sent_note, failed_at FROM alert_status WHERE monitor_id = ?")
    .bind(id)
    .first<{ attempts: number; tried_upto: number | null; skipped: number; sent_state: string | null; sent_note: string | null; failed_at: number | null }>();
}

// ------------------------------------------------------------ unset, and rule 1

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

both("a home server down while the main Canary is fine: held for D, then deleted", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // Site fails from minute 3: down at the tick of minute 4 (created 4:00). x
  // stops after minute 2: missed at the tick of minute 4 too (created 4:00).
  // The main Canary is alive throughout, up since 0:00 minus 20 s. Main's
  // interval + grace is 60 + 240 s, so D = 5 minutes 30 s.
  await siteFails(adapter, true);
  await minutes(adapter, 3, 9, () => ({ main: true, senders: ["y"] }));
  // x: 4:00 + 5:30 = 9:30, the tick of minute 10. Site: 4:00 + 1 min interval + 5:30 = 10:30, the tick of minute 11.
  assert.equal(await waiting(adapter, "x"), 1, "x still held at minute 9");
  assert.equal(await waiting(adapter, "site"), 1, "site still held at minute 9");
  assert.equal(await deliveryState(adapter, "x"), null, "never claimed while held");
  const ten = await minute(adapter, 10, { main: true, senders: ["y"] });
  assert.equal(ten.alerts?.heldDropped, 1);
  assert.equal(await waiting(adapter, "x"), 0, "x deleted at 9:30, the tick of minute 10");
  assert.equal(await waiting(adapter, "site"), 1, "site still held at minute 10: under 6 minutes 30 s after 4:00");
  // The site is back for the check at minute 11: its down alert is deleted at
  // 10:30 (tick 11) and its recovery, raised at 11:00, is held (mature 17:30).
  // x is back at 12:00 minus 15 s: its recovery is held (mature 17:15).
  await siteFails(adapter, false);
  const eleven = await minute(adapter, 11, { main: true, senders: ["y"] });
  assert.equal(eleven.alerts?.heldDropped, 1);
  assert.equal(await waiting(adapter, "site"), 1, "the site's recovery is held");
  await minutes(adapter, 12, 17, () => ({ main: true, senders: ["x", "y"] }));
  assert.equal(await waiting(adapter, "x") + (await waiting(adapter, "site")), 2, "still held at minute 17");
  assert.equal(fake.requests.length, 0, "the backup sent nothing");
  await minute(adapter, 18, { main: true, senders: ["x", "y"] });
  assert.equal(await waiting(adapter, "x") + (await waiting(adapter, "site")), 0);
  assert.equal(await deliveryState(adapter, "x"), null);
});

both("a pull check's hold grows with its interval: a change is not deleted before main could check it", async (adapter) => {
  // Site every 10 minutes: H = 10 + 5:30 = 15 minutes 30 s.
  await setup(adapter, { siteInterval: 600 });
  await minute(adapter, 0, { main: true, senders: ["x", "y"] });
  // One failure already counted, so the check at minute 10 makes it down.
  await siteFails(adapter, true);
  await adapter.prepare("UPDATE monitors SET fail_count = 1 WHERE id = 'site'").run();
  // Main keeps reporting until minute 19, then says it cannot deliver.
  await minutes(adapter, 1, 18, () => ({ main: true, senders: ["x", "y"] }));
  assert.equal(await waiting(adapter, "site"), 1);
  assert.equal(messages("site").length, 0, "held at minute 18, under 15 minutes 30 s after the change at 10:00");
  // Main degraded at minute 19: not alive, so the backup sends at once.
  const report = await minute(adapter, 19, { main: "degraded", senders: ["x", "y"] });
  assert.equal(report.alerts?.sent, 2, "site and the main-watching monitor");
  assert.deepEqual(messages("site").map(states), [["up>down"]]);
});

both("the main Canary down, the rest of home fine: one message, then normal alerts", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // The board dies after minute 2; the senders keep reporting. Main is
  // missed at the tick of minute 7.
  await minutes(adapter, 3, 7, () => ({ senders: ["x", "y"] }));
  const [silent] = messages("main");
  assert.deepEqual(states(silent), ["up>down"]);
  assert.equal(silent.backup, true);
  assert.match(String(silent.note), /Other senders still report, so the main Canary or its machine is down/);
  assert.equal((await deliveryState(adapter, MAIN))?.sent_note, "alerting");
  // Then the backup alerts as usual: the public site, and a sender that stops.
  await siteFails(adapter, true);
  await minutes(adapter, 8, 9, () => ({ senders: ["x", "y"] }));
  await minutes(adapter, 10, 12, () => ({ senders: ["y"] }));
  // Site down at minute 10, x missed at minute 12.
  assert.deepEqual(messages("site").map(states), [["up>down"]]);
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.equal(messages("x")[0].backup, true);
  assert.equal(messages("main").length, 1);
});

both("home internet or power out: one message saying pushes wait, and one when back; nothing held is sent", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // Nothing at home reports for 40 minutes; the public site stays up. x and
  // y are missed at the tick of minute 4, main at the tick of minute 7.
  await minutes(adapter, 3, 7, () => ({}));
  const [silent] = messages("main");
  assert.deepEqual(states(silent), ["up>down"]);
  assert.match(String(silent.note), /nothing else at home reports: probably internet or power/);
  assert.match(String(silent.note), /2 push monitors/);
  assert.equal((await deliveryState(adapter, MAIN))?.sent_note, "dark");
  await minutes(adapter, 8, 42, () => ({}));
  assert.equal(messages("x").length + messages("y").length, 0, "missed pushes wait");
  assert.equal(await waiting(adapter, "x"), 1);
  // Everything is back at minute 43: main alive since 42:40, x and y up at 42:45.
  // Held until 42:45 + 5:30 = 48:15, the tick of minute 49.
  await minutes(adapter, 43, 48, () => ALL);
  assert.equal(messages("main").length, 2);
  assert.deepEqual(states(messages("main")[1]), ["down>up"]);
  assert.match(String(messages("main")[1].note), /reports again/);
  assert.equal(fake.requests.length, 2, "two messages from the backup in all");
  assert.equal(await waiting(adapter, "x") + (await waiting(adapter, "y")), 4, "down and recovery still held at 48:00, under 5 minutes 30 s since 42:45");
  await minute(adapter, 49, ALL);
  assert.equal(await waiting(adapter, "x") + (await waiting(adapter, "y")), 0, "recovered, nothing sent: deleted");
  assert.equal(fake.requests.length, 2);
});

both("home dark: a public site that fails still alerts, and missed pushes go once a sender reports", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  await siteFails(adapter, true);
  await minutes(adapter, 3, 7, () => ({}));
  // Site down at 4:00, held while main was alive, then sent at 7:00 when main was missed.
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
  await minutes(adapter, 9, 11, () => ({ senders: ["y"] }));
  assert.equal(messages("main").length, 1);
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
});

// ------------------------------------------------------------ blocker 1: a long outage at home

for (const outage of [10, 90] as const) {
  both(`blocker 1: a server that dies during a ${outage}-minute home outage is reported when the main one returns`, async (adapter) => {
    await setup(adapter);
    await minutes(adapter, 0, 2, () => ALL);
    // Internet out at home: nothing reaches the backup, main keeps running.
    // x is dead for good; y and main come back at minute 3 + outage.
    const back = 3 + outage;
    await minutes(adapter, 3, back - 1, () => ({}));
    assert.equal(messages("main").length, 1);
    assert.match(String(messages("main")[0].note), /2 push monitors/);
    // Main is back at `back` (alive since back:00 minus 20 s), y pushes too, x never does.
    await minutes(adapter, back, back + 5, () => ({ main: true, senders: ["y"] }));
    assert.equal(messages("x").length, 0, "still held: main alive for under 5 minutes 30 s since it returned");
    assert.equal(await waiting(adapter, "x"), 1);
    // back:00 minus 20 s + 5 minutes 30 s = back + 5 minutes 10 s: the tick of back + 6.
    await minute(adapter, back + 6, { main: true, senders: ["y"] });
    assert.deepEqual(messages("x").map(states), [["up>down"]], "still failing: sent");
    assert.equal(messages("y").length, 0, "recovered and nothing about its failure was sent: deleted");
    assert.equal(messages("main").length, 2);
    assert.deepEqual(states(messages("main")[1]), ["down>up"]);
  });
}

// ------------------------------------------------------------ rule 1: the other cases

both("main stops being alive during the hold: the held alerts go out at once", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // x stops after minute 2: missed at 4:00, held while main is alive.
  await minutes(adapter, 3, 7, () => ({ main: true, senders: ["y"] }));
  assert.equal(messages("x").length, 0);
  // At minute 8 the main Canary says it cannot deliver: not alive.
  await minute(adapter, 8, { main: "degraded", senders: ["y"] });
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.deepEqual(messages("main").map(states), [["up>degraded"]]);
});

both("a failure just before the main Canary dies is still reported", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // x is missed at 4:00, while the main Canary is alive: held (mature at 9:00).
  // Main was last heard in minute 4 (4:00 minus 20 s) and is missed at 9:00.
  await minutes(adapter, 3, 4, () => ({ main: true, senders: ["y"] }));
  await minutes(adapter, 5, 9, () => ({ senders: ["y"] }));
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.equal(messages("main").length, 1);
});

both("a flapping main Canary: nothing is lost and its own alerts are never held", async (adapter) => {
  await setup(adapter);
  // Heard in minutes 0 to 5 (missed at 10), 15 and 16 (missed at 21), and from 30.
  const alive = (m: number): boolean => m <= 5 || (m >= 15 && m <= 16) || m >= 30;
  // x stops after minute 1: missed at 3:00 while the main Canary is alive,
  // deleted at 8:00. The site fails at 15 and 16 (down at 16:00), main is
  // missed at 21:00, so the site alert is sent at 21; the site is back at 25.
  for (let m = 0; m <= 35; m++) {
    if (m === 15) await siteFails(adapter, true);
    if (m === 25) await siteFails(adapter, false);
    await minute(adapter, m, { main: alive(m), senders: m <= 1 ? ["x", "y"] : ["y"] });
  }
  assert.deepEqual(messages("main").map(states), [["up>down"], ["down>up"], ["up>down"], ["down>up"]]);
  assert.deepEqual(messages("x").map(states), []);
  assert.equal(await waiting(adapter, "x"), 0);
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
    await minute(adapter, 3, { main: true, senders: ["y"] });
    // x is missed at minute 4, while the main-watching monitor is gone.
    await adapter.prepare(how === "deleted" ? "DELETE FROM monitors WHERE id = ?" : "UPDATE monitors SET paused = 1 WHERE id = ?").bind(MAIN).run();
    await minute(adapter, 4, { senders: ["y"] });
    assert.deepEqual(messages("x").map(states), [["up>down"]]);
    assert.equal(messages("x")[0].backup, true);
  });
}

both("a failure the backup reported is followed by its recovery, even with the main Canary back", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // Main silent from minute 3: missed at the tick of minute 7. x stops after
  // minute 6: missed at 8:00, sent at once (main not alive).
  await minutes(adapter, 3, 6, () => ({ senders: ["x", "y"] }));
  await minutes(adapter, 7, 8, () => ({ senders: ["y"] }));
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.equal((await deliveryState(adapter, "x"))?.sent_state, "down");
  // The main Canary is back at minute 12; x recovers at minute 14: still sent.
  await minutes(adapter, 9, 11, () => ({ senders: ["y"] }));
  await minutes(adapter, 12, 13, () => ({ main: true, senders: ["y"] }));
  await minutes(adapter, 14, 16, () => ALL);
  assert.deepEqual(messages("x").map(states), [["up>down"], ["down>up"]]);
  // After that, x is held again: it stops after 16, missed at 18, deleted at 23.
  await minutes(adapter, 17, 25, () => ({ main: true, senders: ["y"] }));
  assert.equal(messages("x").length, 2);
  assert.equal(await waiting(adapter, "x"), 0);
});

both("holding uses no attempt: alerts held for a long time are still sent at the first attempt", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // Home dark from minute 3: x and y are missed at 4:00 and held for 20 minutes.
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
    sent_note: null,
    failed_at: null,
  });
});

// ------------------------------------------------------------ rule 2: dark only when announced

both("blocker 2: a slower sender that misses after the main one went quiet is sent, not held", async (adapter) => {
  // slow pushes every 15 minutes (interval and grace 900 s: missed after 30 minutes).
  await setup(adapter, { fast: false, extra: [{ id: "slow", interval: 900, grace: 900 }] });
  await minutes(adapter, 0, 2, (m) => ({ main: true, senders: m === 0 ? ["slow"] : [] }));
  // Everything at home stops after minute 2. slow last pushed in minute 0, so it
  // is missed at minute 30. Main is missed at minute 7, when slow is not due
  // yet: the message says this backup is alerting, not that pushes wait.
  await minutes(adapter, 3, 30, () => ({}));
  const [silent] = messages("main");
  assert.deepEqual(states(silent), ["up>down"]);
  assert.equal((await deliveryState(adapter, MAIN))?.sent_note, "silent");
  assert.match(String(silent.note), /This backup is alerting/);
  assert.doesNotMatch(String(silent.note), /wait/);
  // slow's missed push is sent when it is missed: the owner was not told it would wait.
  assert.deepEqual(messages("slow").map(states), [["up>down"]]);
});

both("blocker 2: a main message given up while the alert service is down does not keep pushes held", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // The backup's alert service fails for every monitor from minute 3.
  fake.mode("main", "fail");
  await minutes(adapter, 3, 22, () => ({}));
  // Main's down message (raised at minute 7) was tried at 7, 8, 10, 14 and 22 and given up.
  const mainState = await deliveryState(adapter, MAIN);
  assert.equal(mainState?.sent_note, null);
  assert.notEqual(mainState?.failed_at, null);
  assert.equal(await waiting(adapter, MAIN), 0);
  assert.equal(await waiting(adapter, "x"), 1, "still held while main's message was on its way");
  assert.equal(messages("main").length, 5, "five failed tries");
  assert.equal(messages("x").length, 0, "x was not tried while main's message was on its way");
  // x and y are sent from minute 23 (main's message given up), fail at 23,
  // 24 and 26, and are delivered at 30 once the service is back.
  await minutes(adapter, 23, 27, () => ({}));
  assert.equal(messages("x").length, 3, "tried at 23, 24 and 26 while the service is down");
  fake.mode("main", "ok");
  await minutes(adapter, 28, 31, () => ({}));
  for (const id of ["x", "y"]) {
    assert.equal(await waiting(adapter, id), 0);
    assert.deepEqual({ ...(await deliveryState(adapter, id)) }, {
      attempts: 0,
      tried_upto: null,
      skipped: 0,
      sent_state: "down",
      sent_note: null,
      failed_at: null,
    });
    assert.deepEqual(messages(id).map(states), Array(4).fill(["up>down"]), "tried at 23, 24, 26 and delivered at 30");
  }
  assert.equal(messages("main").length, 5, "the main message was never delivered");
});

both("blocker 2: a main-watching monitor with no channel holds nothing", async (adapter) => {
  await setup(adapter, { mainChannel: false });
  await minutes(adapter, 0, 2, () => ALL);
  // Home dark from minute 3: x and y missed at 4:00 (held while main is alive
  // until 6:40), main missed at 7:00. Main has no channel, so no message tells
  // the owner that pushes wait: x and y are sent at minute 7.
  await minutes(adapter, 3, 6, () => ({}));
  assert.equal(messages("x").length, 0);
  await minute(adapter, 7, {});
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.deepEqual(messages("y").map(states), [["up>down"]]);
});

both("home turning dark after the message went out holds nothing", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // Main is silent from minute 3 (missed at 7); x and y keep reporting until
  // minute 7. At minute 7 they still report, so the message says "other
  // senders still report", and they are missed at minute 9: sent.
  await minutes(adapter, 3, 7, () => ({ senders: ["x", "y"] }));
  const [silent] = messages("main");
  assert.match(String(silent.note), /Other senders still report/);
  assert.equal((await deliveryState(adapter, MAIN))?.sent_note, "alerting");
  await minutes(adapter, 8, 9, () => ({}));
  assert.deepEqual(messages("x").map(states), [["up>down"]]);
  assert.deepEqual(messages("y").map(states), [["up>down"]]);
});

both("a sender silent since long before the main one went quiet is no evidence of a home outage", async (adapter) => {
  // y pushes only in minute 0 and dies; h pushes once an hour.
  await setup(adapter, { fast: false, extra: [{ id: "y", interval: 60, grace: 60 }, { id: "h", interval: 3600, grace: 60 }] });
  await minutes(adapter, 0, 10, (m) => ({ main: true, senders: m === 0 ? ["y", "h"] : [] }));
  // y was missed at minute 2 and dropped at minute 7 (main alive). Main stops
  // after minute 10: missed at minute 15. h last pushed in minute 0 and is not
  // due until minute 60. So nothing else reports, but nothing stopped with
  // main either: not dark.
  await minutes(adapter, 11, 15, () => ({}));
  const [silent] = messages("main");
  assert.deepEqual(states(silent), ["up>down"]);
  assert.equal((await deliveryState(adapter, MAIN))?.sent_note, "silent");
  assert.equal(silent.note, "Silent. This backup is alerting.");
});

both("a public site that fails while home is dark waits while main is alive, then goes out", async (adapter) => {
  await setup(adapter);
  await minutes(adapter, 0, 2, () => ALL);
  // Site down at minute 4 while main is alive (until 6:40): held; at minute 7
  // main is missed and home is dark, so the pull check is sent.
  await siteFails(adapter, true);
  await minutes(adapter, 3, 6, () => ({}));
  assert.equal(messages("site").length, 0);
  await minute(adapter, 7, {});
  assert.deepEqual(messages("site").map(states), [["up>down"]]);
});

// ------------------------------------------------------------ blocker 3: long intervals

for (const minutesPerCheck of [10, 30, 60] as const) {
  both(`blocker 3: a site checked every ${minutesPerCheck} min, main noticing 9 min later and degraded, is still reported`, async (adapter) => {
    await setup(adapter, { siteInterval: minutesPerCheck * 60 });
    await minute(adapter, 0, { main: true, senders: ["x", "y"] });
    // One failure already counted, so the check at minute `minutesPerCheck`
    // makes the site down. Main keeps reporting for 9 more minutes, then
    // says it cannot deliver its alerts (its own send failed).
    await siteFails(adapter, true);
    await adapter.prepare("UPDATE monitors SET fail_count = 1 WHERE id = 'site'").run();
    const downAt = minutesPerCheck;
    const degradedAt = downAt + 9;
    await minutes(adapter, 1, degradedAt - 1, () => ({ main: true, senders: ["x", "y"] }));
    assert.equal(await waiting(adapter, "site"), 1, "held: under interval + 5 minutes after the change");
    assert.equal(messages("site").length, 0);
    await minute(adapter, degradedAt, { main: "degraded", senders: ["x", "y"] });
    assert.deepEqual(messages("site").map(states), [["up>down"]]);
  });
}

both("blocker 3: a site checked every 10 min while the main one dies in that window is reported", async (adapter) => {
  await setup(adapter, { siteInterval: 600 });
  await minute(adapter, 0, { main: true, senders: ["x", "y"] });
  await siteFails(adapter, true);
  await adapter.prepare("UPDATE monitors SET fail_count = 1 WHERE id = 'site'").run();
  // Site down at minute 10. Main's last push is in minute 10, so it is missed
  // at minute 15, before the 15 minutes of H (25:00).
  await minutes(adapter, 1, 10, () => ({ main: true, senders: ["x", "y"] }));
  await minutes(adapter, 11, 14, () => ({ senders: ["x", "y"] }));
  assert.equal(messages("site").length, 0);
  await minute(adapter, 15, { senders: ["x", "y"] });
  assert.deepEqual(messages("site").map(states), [["up>down"]]);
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
    // After the restart main is still alive: x is deleted at 9:30 (4:00 + 5:30), the tick of minute 10.
    await minutes(adapter, 7, 9, () => ({ main: true, senders: ["y"] }));
    assert.equal(await waiting(adapter, "x"), 1);
    await minute(adapter, 10, { main: true, senders: ["y"] });
    assert.equal(await waiting(adapter, "x"), 0);
    assert.equal(fake.requests.length, 0);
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
    await minutes(backend.adapter, 3, 4, () => ({ main: true, senders: ["y"] }));
    assert.equal(await waiting(backend.adapter, "x"), 1);
    await backend.close();
    backend = await open();
    // Main's last push was in minute 4: it is missed at minute 9, the same
    // tick x would be deleted on (4:00 + 5). Not alive, so x is sent.
    await minutes(backend.adapter, 5, 8, () => ({ senders: ["y"] }));
    assert.equal(messages("x").length, 0);
    await minute(backend.adapter, 9, { senders: ["y"] });
    assert.deepEqual(messages("x").map(states), [["up>down"]]);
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

both("the heartbeat says degraded while a batch waits for a retry, and for an hour from the heartbeat after a give-up", async (adapter) => {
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
  // The heartbeat got through at the give-up tick, so the hour starts there.
  assert.equal((await run(H + DEGRADED_WINDOW_MS - MIN)).degraded, true);
  assert.equal((await run(H + DEGRADED_WINDOW_MS)).degraded, false);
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

// ------------------------------------------------------------ unit checks

test("D is the larger of 5 minutes and the main monitor's interval + grace, plus the 30 s stored push lag", () => {
  assert.equal(HOLD_MIN_MS, 5 * MIN);
  assert.equal(STORED_PUSH_LAG_MS, 30 * SEC);
  const map = (interval: number, grace: number) =>
    new Map<string, StandbyMonitor>([[MAIN, { ...baseMonitor(), id: MAIN, interval_seconds: interval, grace_seconds: grace }]]);
  // The guide's 60 + 240 s: 5 minutes wins, then 30 s.
  assert.equal(standbyView(MAIN, map(60, 240), H)?.holdMs, 5 * MIN + 30 * SEC);
  // A longer grace wins: 420, 600 and 3600 s, plus the lag.
  assert.equal(standbyView(MAIN, map(60, 420), H)?.holdMs, 480 * SEC + 30 * SEC);
  assert.equal(standbyView(MAIN, map(60, 600), H)?.holdMs, 660 * SEC + 30 * SEC);
  assert.equal(standbyView(MAIN, map(60, 3600), H)?.holdMs, 3660 * SEC + 30 * SEC);
  // A longer interval counts too.
  assert.equal(standbyView(MAIN, map(600, 60), H)?.holdMs, 660 * SEC + 30 * SEC);
});

function baseMonitor(): StandbyMonitor {
  return {
    id: "",
    type: "push",
    paused: 0,
    state: "up",
    own_state: "up",
    own_message: null,
    own_at: H,
    interval_seconds: 60,
    grace_seconds: 240,
    notify_type: "webhook",
    up_since: H,
    copied_from: null,
  };
}

test("home counts as dark only when another sender that was due stopped too", () => {
  const base: StandbyMonitor = baseMonitor();
  const map = (...monitors: StandbyMonitor[]) => new Map(monitors.map((monitor) => [monitor.id, monitor]));
  const main: StandbyMonitor = { ...base, id: MAIN, state: "down", own_state: "down", own_message: "missed push", own_at: H };
  const now = H + 6 * MIN;
  // A daily sender not due yet says nothing: unclear, so not dark.
  const daily: StandbyMonitor = { ...base, id: "daily", own_at: H - 3_600_000, interval_seconds: 86_400, grace_seconds: 60 };
  assert.equal(standbyView(MAIN, map(main, daily), now)?.dark, false);
  // Once it has missed its own deadline too: its deadline was after main's last push, so dark.
  const missedDaily: StandbyMonitor = { ...daily, state: "down", own_state: "down", own_message: "missed push" };
  assert.equal(standbyView(MAIN, map(main, missedDaily), now)?.dark, true);
  // Silent since long before main went quiet: no evidence of a home outage.
  const old: StandbyMonitor = { ...missedDaily, own_at: H - 3_600_000, interval_seconds: 60 };
  assert.equal(standbyView(MAIN, map(main, old), now)?.dark, false);
  // A sender heard a minute after the main one went quiet: not dark, it reports.
  const heard: StandbyMonitor = { ...base, id: "heard", own_at: H + STILL_MARGIN + 1 };
  const view = standbyView(MAIN, map(main, missedDaily, heard), now);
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

// ------------------------------------------------------------ a give-up during an internet cut

interface PairDelivery {
  side: "main" | "backup";
  minute: number;
  monitor: string;
  alerts: { from: string | null; to: string; at: number }[];
}

/**
 * Two Canaries, each on its own database, and the network between them: the
 * main one's heartbeat reaches the backup's push route, and alerts go to an
 * in-process webhook that fails for main while the home internet is cut.
 */
function pair(mainDb: DbAdapter, backupDb: DbAdapter, clock: { now: number; internetCut: boolean }) {
  const mainRoutes = new Hono<{ Bindings: { DB: DbAdapter; TARGET: "node" } }>().route("/api/push", createPushRoutes({ now: () => clock.now }));
  const backupRoutes = new Hono<{ Bindings: { DB: DbAdapter; TARGET: "node" } }>().route("/api/push", createPushRoutes({ now: () => clock.now }));
  const delivered: PairDelivery[] = [];
  const fetchFor =
    (side: "main" | "backup"): FetchLike =>
    async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "backup.example") {
        if (clock.internetCut) throw new Error("network error");
        return backupRoutes.fetch(new Request(url, init), { DB: backupDb, TARGET: "node" });
      }
      if (url.hostname === "main.example") return mainRoutes.fetch(new Request(url, init), { DB: mainDb, TARGET: "node" });
      if (url.hostname === "hook.example") {
        if (side === "main" && clock.internetCut) return new Response("blocked", { status: 500 });
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          monitor: { id: string };
          alerts: { from: string | null; to: string; at: string }[];
        };
        delivered.push({
          side,
          minute: Math.floor((clock.now - H) / MIN),
          monitor: body.monitor.id,
          alerts: body.alerts.map((alert) => ({ from: alert.from, to: alert.to, at: Date.parse(alert.at) })),
        });
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected request to ${url.hostname}`);
    };
  const heartbeatUrl = "http://backup.example/api/push/home-canary-token-01?status=up&msg=OK";
  return {
    delivered,
    async push(side: "main" | "backup", token: string): Promise<void> {
      const host = side === "main" ? "main.example" : "backup.example";
      const routes = side === "main" ? mainRoutes : backupRoutes;
      const db = side === "main" ? mainDb : backupDb;
      const response = await routes.fetch(
        new Request(`http://${host}/api/push`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" }),
        { DB: db, TARGET: "node" },
      );
      assert.equal(response.status, 200, `push ${side} ${token}`);
    },
    mainTick(at: number): Promise<ScheduledTickReport> {
      clock.now = at;
      return runScheduledTick(mainDb, {
        limits: NODE_TICK,
        alertLimits: NODE_ALERTS,
        subrequestLimit: Number.POSITIVE_INFINITY,
        heartbeatUrl,
        fetch: fetchFor("main"),
        now: at,
        log: () => undefined,
      });
    },
    backupTick(at: number): Promise<ScheduledTickReport> {
      clock.now = at;
      return runScheduledTick(backupDb, {
        limits: CF_TICK,
        alertLimits: CF_ALERTS,
        subrequestLimit: CLOUDFLARE_SUBREQUESTS,
        syncToken: SYNC_TOKEN,
        fetch: fetchFor("backup"),
        now: at,
        log: () => undefined,
      });
    },
  };
}

function pairHook(side: "main" | "backup", id: string): Partial<MonitorRecord> {
  return { notify_type: "webhook", notify_webhook_url: `http://hook.example/${side}/${id}` };
}

async function pairSetup(mainDb: DbAdapter, backupDb: DbAdapter, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    for (const [side, db] of [
      ["main", mainDb],
      ["backup", backupDb],
    ] as const) {
      await insertMonitor(db, {
        id,
        name: `Watchdog - ${id.toUpperCase()}`,
        interval_seconds: 60,
        grace_seconds: 60,
        push_token: `token-${id}-0000`,
        ...(side === "backup" ? { copied_from: `main-${id}`, sync_alerts: 1 } : {}),
        ...pairHook(side, id),
      });
    }
  }
  await insertMonitor(backupDb, {
    id: MAIN,
    name: "Home Canary - Example",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-canary-token-01",
    ...pairHook("backup", MAIN),
  });
  await setStandbyForStatement(backupDb, MAIN).run();
}

const PAIRS = [
  ["sqlite", "d1"],
  ["d1", "sqlite"],
] as const;

for (const [mainName, backupName] of PAIRS) {
  for (const after of [80, 180, 300] as const) {
    test(`a recovery given up during an internet cut is told when the connection returns, ${after} min after it [main ${mainName}, backup ${backupName}]`, async () => {
      const mainDb = mainName === "d1" ? d1.adapter : sqlite.adapter;
      const backupDb = backupName === "d1" ? d1.adapter : sqlite.adapter;
      await pairSetup(mainDb, backupDb, ["x"]);
      const clock = { now: H, internetCut: false };
      const p = pair(mainDb, backupDb, clock);
      // x fails at minute 30 (main tells it, the backup deletes its copy);
      // internet cut from minute 60; x recovers at minute 75; the cut ends
      // `after` minutes after the recovery, long after main gave the recovery up.
      const cutStart = 60;
      const recovery = 75;
      const cutEnd = recovery + after;
      const reports = new Map<number, ScheduledTickReport>();
      for (let m = 0; m <= cutEnd + 1; m++) {
        clock.internetCut = m >= cutStart && m < cutEnd;
        clock.now = H + m * MIN - 15 * SEC;
        if (m < 30 || m >= recovery) {
          await p.push("main", "token-x-0000");
          if (!clock.internetCut) await p.push("backup", "token-x-0000");
        }
        reports.set(m, await p.mainTick(H + m * MIN));
        await p.backupTick(H + m * MIN);
      }
      // Main told the failure at minute 31; the backup deleted its copy at 36.
      assert.ok(p.delivered.some((d) => d.side === "main" && d.monitor === "x" && d.alerts.some((a) => a.to === "down")));
      assert.equal(
        p.delivered.filter((d) => d.side === "backup" && d.monitor === "x" && d.minute < cutEnd).length,
        0,
        "no x message from the backup before the cut ends",
      );
      // Main gave the recovery up at minute 90, during the cut, and could not
      // send a heartbeat: it is pending, so the heartbeat still says degraded
      // when the cut ends.
      assert.equal(reports.get(90)?.alerts?.gaveUp, 1);
      assert.equal(reports.get(90)?.heartbeat?.ok, false);
      assert.equal(reports.get(cutEnd - 1)?.degraded, true);
      assert.equal(reports.get(cutEnd)?.heartbeat?.ok, true);
      assert.equal(reports.get(cutEnd)?.degraded, true, "the hour of degraded starts at the first heartbeat that gets through");
      // The backup heard degraded and sent the recovery it was holding.
      const told = p.delivered.filter(
        (d) => d.side === "backup" && d.monitor === "x" && d.alerts.some((a) => a.to === "up" && a.at >= H + recovery * MIN - 20 * SEC),
      );
      assert.equal(told.length, 1, "the recovery was told by the backup");
    });
  }
}

for (const [mainName, backupName] of PAIRS) {
  for (const after of [80, 180, 300] as const) {
    test(`a failure during an internet cut while the backup is offline is told when both return, ${after} min after the give-up [main ${mainName}, backup ${backupName}]`, async () => {
      const mainDb = mainName === "d1" ? d1.adapter : sqlite.adapter;
      const backupDb = backupName === "d1" ? d1.adapter : sqlite.adapter;
      await pairSetup(mainDb, backupDb, ["x", "y"]);
      const clock = { now: H, internetCut: false };
      const p = pair(mainDb, backupDb, clock);
      // y dies at minute 70, during a cut and a backup outage that start at
      // minute 60. Main gives y's missed push up at minute 86; both return
      // `after` minutes after that, long after the old hour would have ended.
      const cutStart = 60;
      const yDies = 70;
      const cutEnd = 86 + after;
      const reports = new Map<number, ScheduledTickReport>();
      for (let m = 0; m < cutEnd + 5; m++) {
        clock.internetCut = m >= cutStart && m < cutEnd;
        const backupOnline = !clock.internetCut;
        clock.now = H + m * MIN - 15 * SEC;
        for (const [id, alive] of [["x", true], ["y", m < yDies]] as const) {
          if (!alive) continue;
          await p.push("main", `token-${id}-0000`);
          if (!clock.internetCut) await p.push("backup", `token-${id}-0000`);
        }
        reports.set(m, await p.mainTick(H + m * MIN));
        if (backupOnline) await p.backupTick(H + m * MIN);
      }
      assert.equal(reports.get(86)?.alerts?.gaveUp, 1, "main gave y's missed push up during the cut");
      assert.equal(reports.get(cutEnd)?.degraded, true);
      // The backup came back to a degraded main Canary and told y's failure.
      const told = p.delivered.filter(
        (d) => d.side === "backup" && d.monitor === "y" && d.minute >= cutEnd && d.alerts.some((a) => a.to === "down"),
      );
      assert.equal(told.length, 1, "the failure was told by the backup");
    });
  }
}

both("a given-up alert stays pending across heartbeats that fail, and its hour starts when one gets through", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("gone") });
  const beat = fake.url("/beat");
  const run = (at: number) =>
    runScheduledTick(adapter, {
      limits: NODE_TICK,
      alertLimits: NODE_ALERTS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl: beat,
      now: at,
      log: () => undefined,
    });
  const state = () => adapter.prepare("SELECT value FROM settings WHERE key = 'heartbeat_degraded'").first<{ value: string }>();
  await push(adapter, "m1", H - 2 * MIN);
  await run(H - MIN);
  assert.equal(await state(), null, "no state row without trouble");
  // A 410 gives the batch up at once; the heartbeat fails (internet cut).
  fake.mode("beat", "fail");
  await push(adapter, "m1", H, "down");
  const gaveUp = await run(H);
  assert.equal(gaveUp.alerts?.gaveUp, 1);
  assert.equal(gaveUp.degraded, true);
  assert.equal(gaveUp.heartbeat?.ok, false);
  assert.deepEqual(JSON.parse((await state())!.value), { pending: H, until: 0 });
  // Five hours of failed heartbeats: still pending, still degraded, nothing changes.
  for (const hours of [1, 2, 5]) {
    const report = await run(H + hours * 60 * MIN);
    assert.equal(report.heartbeat?.ok, false);
    assert.equal(report.degraded, true);
    assert.deepEqual(JSON.parse((await state())!.value), { pending: H, until: 0 });
  }
  // The first heartbeat that gets through starts the hour there.
  fake.mode("beat", "ok");
  const through = H + 5 * 60 * MIN + 7 * MIN;
  const first = await run(through);
  assert.equal(first.heartbeat?.ok, true);
  assert.equal(first.degraded, true);
  assert.deepEqual(JSON.parse((await state())!.value), { pending: null, until: through + DEGRADED_WINDOW_MS });
  assert.equal((await run(through + DEGRADED_WINDOW_MS - MIN)).degraded, true);
  assert.equal((await run(through + DEGRADED_WINDOW_MS)).degraded, false);
});

both("the degraded state writes nothing per heartbeat", async (adapter) => {
  const recorder = recordingAdapter(adapter);
  await insertMonitor(adapter, { id: "m1", ...webhook("ok") });
  const beat = fake.url("/beat");
  const run = (at: number, heartbeatUrl = beat) =>
    runScheduledTick(recorder.adapter, {
      limits: NODE_TICK,
      alertLimits: NODE_ALERTS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl,
      now: at,
      log: () => undefined,
    });
  // A quiet tick writes the same with and without the heartbeat.
  recorder.reset();
  await run(H, "");
  const without = recorder.rowsWritten();
  recorder.reset();
  const quiet = await run(H + MIN);
  const withBeat = recorder.rowsWritten();
  assert.equal(quiet.heartbeat?.ok, true);
  assert.equal(withBeat, without, "no row written for the heartbeat");
  assert.equal(await adapter.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'heartbeat_degraded'").first<{ n: number }>().then((r) => r?.n), 0);
  // A give-up with a heartbeat that gets through writes the state once.
  await insertMonitor(adapter, { id: "m2", ...webhook("gone") });
  await push(adapter, "m2", H + 2 * MIN);
  await push(adapter, "m2", H + 3 * MIN, "down");
  recorder.reset();
  const gaveUp = await run(H + 3 * MIN);
  assert.equal(gaveUp.alerts?.gaveUp, 1);
  assert.equal(gaveUp.degraded, true);
  const atGiveUp = recorder.rowsWritten();
  // The give-up's delivery state and the alert deleted, the pending state in
  // the same batch, and the hour set after the heartbeat: 4 rows on SQLite,
  // 6 on D1, which also counts index entries.
  assert.ok(atGiveUp - without >= 4 && atGiveUp - without <= 6, `give-up tick wrote ${atGiveUp - without} rows`);
  const stored = await adapter.prepare("SELECT value FROM settings WHERE key = 'heartbeat_degraded'").first<{ value: string }>();
  assert.deepEqual(JSON.parse(stored!.value), { pending: null, until: H + 3 * MIN + DEGRADED_WINDOW_MS });
  // During the hour of degraded, a heartbeat each minute writes nothing.
  for (let m = 1; m <= 5; m++) {
    recorder.reset();
    const report = await run(H + (3 + m) * MIN);
    assert.equal(report.degraded, true);
    assert.equal(recorder.rowsWritten(), without, `tick ${m} of the hour wrote nothing extra`);
  }
});

test("the degraded state survives a restart of the main Canary [sqlite file]", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-degraded-"));
  const path = join(dir, "canary.db");
  try {
    let adapter = createSqliteAdapter(path);
    await applyMigrations(adapter);
    await insertMonitor(adapter, { id: "m1", ...webhook("gone") });
    const beat = fake.url("/beat");
    const run = (db: DbAdapter, at: number) =>
      runScheduledTick(db, {
        limits: NODE_TICK,
        alertLimits: NODE_ALERTS,
        subrequestLimit: Number.POSITIVE_INFINITY,
        heartbeatUrl: beat,
        now: at,
        log: () => undefined,
      });
    fake.mode("beat", "fail");
    await push(adapter, "m1", H - 2 * MIN);
    await push(adapter, "m1", H, "down");
    const gaveUp = await run(adapter, H);
    assert.equal(gaveUp.alerts?.gaveUp, 1);
    assert.equal(gaveUp.degraded, true);
    // Restart: close the database and open it again.
    adapter.close();
    adapter = createSqliteAdapter(path);
    await applyMigrations(adapter);
    fake.mode("beat", "ok");
    const back = H + 5 * 60 * MIN;
    const first = await run(adapter, back);
    assert.equal(first.degraded, true, "still pending after the restart");
    assert.equal(first.heartbeat?.ok, true);
    assert.equal((await run(adapter, back + DEGRADED_WINDOW_MS - MIN)).degraded, true);
    assert.equal((await run(adapter, back + DEGRADED_WINDOW_MS)).degraded, false);
    adapter.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the degraded state survives a restart of the main Canary [d1, persisted]", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-degraded-d1-"));
  const open = async (): Promise<{ adapter: DbAdapter; close(): Promise<void> }> => {
    const mf = new Miniflare({
      ...convertV4MiniflareOptions({
        modules: true,
        script: `export default { fetch() { return new Response("ok"); } };`,
        compatibilityDate: "2026-12-22",
        d1Databases: { DB: "canary-degraded" },
      }),
      resourcePersistencePath: dir,
    });
    const adapter: DbAdapter = await mf.getD1Database("DB");
    await applyMigrations(adapter);
    return { adapter, close: () => mf.dispose() };
  };
  let backend = await open();
  try {
    await insertMonitor(backend.adapter, { id: "m1", ...webhook("gone") });
    const beat = fake.url("/beat");
    const run = (db: DbAdapter, at: number) =>
      runScheduledTick(db, {
        limits: NODE_TICK,
        alertLimits: NODE_ALERTS,
        subrequestLimit: Number.POSITIVE_INFINITY,
        heartbeatUrl: beat,
        now: at,
        log: () => undefined,
      });
    fake.mode("beat", "fail");
    await push(backend.adapter, "m1", H - 2 * MIN);
    await push(backend.adapter, "m1", H, "down");
    assert.equal((await run(backend.adapter, H)).degraded, true);
    await backend.close();
    backend = await open();
    fake.mode("beat", "ok");
    const back = H + 5 * 60 * MIN;
    assert.equal((await run(backend.adapter, back)).degraded, true);
    assert.equal((await run(backend.adapter, back + DEGRADED_WINDOW_MS)).degraded, false);
  } finally {
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ D follows the main monitor's grace

for (const grace of [240, 420, 600, 3600] as const) {
  both(`blocker: a sender that dies with the internet and never returns is told with a main grace of ${grace} s`, async (adapter) => {
    await setup(adapter, { mainGrace: grace });
    // Minutes 0 to 2: all fine. At minute 3 the home internet is cut and x
    // dies for good. Nobody reaches the backup until minute 33; from then
    // main reports itself degraded for an hour (it gave x's alert up during
    // the cut), then up. x never pushes again.
    // Main was last heard in minute 2 (2:00 minus 20 s); it is missed at the
    // tick after 1:40 + 60 s + grace.
    const missedTick = Math.ceil((H + 2 * MIN - 20 * SEC + (60 + grace) * 1000 - H) / MIN);
    const last = Math.max(missedTick, 34);
    for (let m = 0; m <= last; m++) {
      if (m <= 2) await minute(adapter, m, { main: true, senders: ["x", "y"] });
      else if (m < 33) await minute(adapter, m, {});
      else await minute(adapter, m, { main: m <= 92 ? "degraded" : true });
    }
    const told = messages("x").filter((message) => states(message).includes("up>down"));
    assert.equal(told.length, 1, "the backup told x's failure");
    assert.equal(await waiting(adapter, "x"), 0);
    assert.equal((await deliveryState(adapter, "x"))?.sent_state, "down");
  });
}

both("a give-up writes the pending degraded state in the same batch, so stopping right after cannot lose it", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("gone") });
  await push(adapter, "m1", H - 2 * MIN);
  await push(adapter, "m1", H - MIN, "down");
  // Delivery alone, as if the process stopped before the heartbeat.
  const report = await deliverAlerts(adapter, { limits: NODE_ALERTS, now: H, recordDegraded: true, log: () => undefined });
  assert.equal(report.gaveUp, 1);
  assert.equal(await waiting(adapter, "m1"), 0, "the alert is gone");
  const row = await adapter.prepare("SELECT value FROM settings WHERE key = 'heartbeat_degraded'").first<{ value: string }>();
  assert.deepEqual(JSON.parse(row!.value), { pending: H, until: 0 });
  // After a restart, the first heartbeat that gets through starts the hour.
  const beat = fake.url("/beat");
  const run = (at: number) =>
    runScheduledTick(adapter, {
      limits: NODE_TICK,
      alertLimits: NODE_ALERTS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl: beat,
      now: at,
      log: () => undefined,
    });
  fake.mode("beat", "ok");
  const first = await run(H + 3 * 60 * MIN);
  assert.equal(first.degraded, true);
  assert.equal(first.heartbeat?.ok, true);
  assert.equal((await run(H + 3 * 60 * MIN + DEGRADED_WINDOW_MS)).degraded, false);
});

both("an open fifth attempt found after a restart is given up, and marks the degraded state pending", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("ok") });
  await push(adapter, "m1", H - 2 * MIN);
  await push(adapter, "m1", H - MIN, "down");
  const alert = await adapter.prepare("SELECT MAX(id) AS id FROM alerts WHERE monitor_id = 'm1'").first<{ id: number }>();
  // A send was claimed as attempt 5 and the process stopped before its answer.
  await adapter
    .prepare(
      "INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at) VALUES ('m1', 5, ?, ?, NULL, ?)",
    )
    .bind(H + MIN, alert!.id, H - 60 * SEC)
    .run();
  fake.mode("beat", "fail");
  const beat = fake.url("/beat");
  const run = (at: number) =>
    runScheduledTick(adapter, {
      limits: NODE_TICK,
      alertLimits: NODE_ALERTS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl: beat,
      now: at,
      log: () => undefined,
    });
  // The next tick finds the open last attempt: no answer was recorded, so it
  // is given up and marks the degraded state pending, the heartbeat still failing.
  const gaveUp = await run(H + MIN);
  assert.equal(gaveUp.alerts?.gaveUp, 1);
  assert.equal(gaveUp.degraded, true);
  assert.equal(await waiting(adapter, "m1"), 0);
  const row = await adapter.prepare("SELECT value FROM settings WHERE key = 'heartbeat_degraded'").first<{ value: string }>();
  assert.deepEqual(JSON.parse(row!.value), { pending: H + MIN, until: 0 });
  fake.mode("beat", "ok");
  const through = H + 5 * 60 * MIN;
  const first = await run(through);
  assert.equal(first.heartbeat?.ok, true);
  assert.equal(first.degraded, true);
  assert.equal((await run(through + DEGRADED_WINDOW_MS)).degraded, false);
});
