import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";
import { CLOUDFLARE_ALERT_LIMITS, NODE_ALERT_LIMITS, type AlertLimits } from "../src/alerts/limits.ts";
import { runScheduledTick } from "../src/alerts/run.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { createPushRoutes } from "../src/push/routes.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import { applyPullResult, type MonitorRecord } from "../src/state/engine.ts";
import { applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import { createD1Backend, insertMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";

/*
 * Random comparison of two Canaries: a main one at home and a backup, each
 * with its own database, both driven through the real scheduled tick and the
 * real push routes, one tick a minute. The same monitors exist on both sides,
 * as if copied: push monitors whose senders report to both, and web checks
 * that each side runs at its own interval and phase. Main's self-heartbeat
 * goes to the backup's push route for the `home` monitor.
 *
 * Each seed builds a world of a 90-minute run, then any outage, cut or block
 * still running to its end, and then 60 minutes of settling time, during
 * which every outage and block is over and every sender and target that is
 * not permanently dead works again:
 * - senders of different speeds (1, 5, 15 and 30 minutes), some dying for
 *   good, some recovering;
 * - web checks every 1, 5 or 15 minutes, main checking at a different phase;
 * - home internet cuts of 1 minute to 5 hours: main keeps running, but its
 *   alert sends, its heartbeat and its own web checks fail, and senders at
 *   home do not reach the backup. A cut can outlast the 90-minute run; the
 *   settling time starts when the last cut, outage or block ends.
 * - power cuts at home: main does not tick and senders at home do not push;
 * - backup outages: the backup does not tick and receives no pushes;
 * - the main-watching monitor's interval (1, 2 or 5 minutes) and grace (1, 4,
 *   7, 10 or 60 minutes): a long grace lets main be gone for longer before
 *   the backup knows, and the hold must outlast that;
 * - alert services blocked on one side at a time, and never on the backup
 *   while main is cut off from its alert service (both down at once for
 *   longer than a few retries is the documented "both alert services down"
 *   case, outside these rules).
 *
 * Properties checked at the end:
 * 1. A failure that lasts to the end of the run plus the settling time has
 *    been told by at least one side: a message delivered with a `down` alert
 *    for that monitor, or, for a missed push still waiting in the dark, the
 *    backup's dark message that says push monitors wait. Unless both sides
 *    were unable to send for the whole time.
 * 2. Every told failure that recovered has its recovery told: a delivered
 *    `up` alert for that monitor after it recovered.
 */

const MIN = 60_000;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
const SHORT = 300;
const RUN_MINUTES = 90;
const SETTLE_MINUTES = 60;

const CF_ALERTS: AlertLimits = { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: SHORT, allowPrivateTargets: true };
const NODE_ALERTS: AlertLimits = { ...NODE_ALERT_LIMITS, timeoutMs: SHORT };
const CF_TICK: TickLimits = { ...CLOUDFLARE_LIMITS, maxTimeoutMs: SHORT, deadlineMs: 7 * SHORT + 1000, allowPrivateTargets: true };
const NODE_TICK: TickLimits = { ...NODE_LIMITS, maxTimeoutMs: SHORT };

let d1Main: TestBackend;
let d1Backup: TestBackend;

before(async () => {
  d1Main = await createD1Backend();
  d1Backup = await createD1Backend();
});

after(async () => {
  await d1Main.close();
  await d1Backup.close();
});

/** A small deterministic generator (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Window {
  from: number;
  to: number;
}

interface Sender {
  id: string;
  interval: number;
  grace: number;
  /** Minute of each hour-ish cycle at which it pushes. */
  phase: number;
  deadFrom: number | null;
  deadUntil: number | null;
}

interface Site {
  id: string;
  interval: number;
  phaseMain: number;
  phaseBackup: number;
  deadFrom: number | null;
  deadUntil: number | null;
}

interface World {
  seed: number;
  /** Interval and grace of the main-watching monitor on the backup. */
  main: { interval: number; grace: number };
  senders: Sender[];
  sites: Site[];
  internetCuts: Window[];
  powerCuts: Window[];
  backupOutages: Window[];
  mainBlocks: Window[];
  backupBlocks: Window[];
  /** The end of the run: at least RUN_MINUTES, and the end of every cut, outage and block. */
  runEnd: number;
  /** `runEnd` plus the settling time. */
  totalMinutes: number;
}

function pick<T>(r: () => number, items: readonly T[]): T {
  return items[Math.floor(r() * items.length)];
}

function int(r: () => number, from: number, to: number): number {
  return from + Math.floor(r() * (to - from + 1));
}

function buildWorld(seed: number): World {
  const r = random(seed);
  const main = { interval: pick(r, [60, 120, 300] as const), grace: pick(r, [60, 240, 420, 600, 3600] as const) };
  const senderSpeeds = [
    { interval: 60, grace: 60 },
    { interval: 60, grace: 60 },
    { interval: 300, grace: 300 },
    { interval: 900, grace: 900 },
    { interval: 1800, grace: 600 },
  ];
  const senderCount = int(r, 2, 4);
  const chosen = [...senderSpeeds].sort(() => r() - 0.5).slice(0, senderCount);
  const senders: Sender[] = chosen.map((speed, index) => ({
    id: `s${index}`,
    interval: speed.interval,
    grace: speed.grace,
    phase: int(r, 0, Math.max(0, Math.floor(speed.interval / 60) - 1)),
    deadFrom: null,
    deadUntil: null,
  }));
  const siteIntervals = [60, 300, 900];
  const siteCount = int(r, 1, 3);
  const sites: Site[] = [];
  for (let index = 0; index < siteCount; index++) {
    const interval = siteIntervals[index % siteIntervals.length];
    const minutes = Math.floor(interval / 60);
    const phaseBackup = int(r, 0, minutes - 1);
    // Main checks later in its cycle: a different phase.
    const phaseMain = minutes > 1 ? (phaseBackup + int(r, 1, minutes - 1)) % minutes : 0;
    sites.push({ id: `site${index}`, interval, phaseMain, phaseBackup, deadFrom: null, deadUntil: null });
  }
  const death = (): { from: number; until: number | null } | null => {
    if (r() > 0.45) return null;
    const from = int(r, 3, RUN_MINUTES - 1);
    if (r() < 0.5) return { from, until: null };
    return { from, until: from + int(r, 1, 40) };
  };
  for (const sender of senders) {
    const d = death();
    if (d) {
      sender.deadFrom = d.from;
      sender.deadUntil = d.until;
    }
  }
  for (const site of sites) {
    const d = death();
    if (d) {
      site.deadFrom = d.from;
      site.deadUntil = d.until;
    }
  }
  const windows = (count: number, lengths: readonly number[]): Window[] => {
    const out: Window[] = [];
    for (let i = 0; i < count; i++) {
      const from = int(r, 0, RUN_MINUTES - 1);
      out.push({ from, to: from + pick(r, lengths) });
    }
    return out;
  };
  const internetCuts = windows(int(r, 0, 2), [1, 2, 5, 10, 20, 45, 90, 180, 300]);
  const powerCuts = windows(int(r, 0, 1), [1, 2, 5, 15, 30, 60]);
  const backupOutages = windows(int(r, 0, 1), [1, 2, 5, 15, 30, 60]);
  // Alert service blocks, one side at a time, and not on the backup while
  // main is cut off from its alert service.
  const mainBlocks = windows(int(r, 0, 2), [1, 3, 10, 16, 25, 40]);
  const mainUnreachable = [...mainBlocks, ...internetCuts];
  const backupBlocks: Window[] = [];
  for (const candidate of windows(int(r, 0, 2), [1, 3, 10, 16, 25, 40])) {
    if (!mainUnreachable.some((w) => candidate.from < w.to && w.from < candidate.to)) backupBlocks.push(candidate);
  }
  const all = [...internetCuts, ...powerCuts, ...backupOutages, ...mainBlocks, ...backupBlocks];
  const runEnd = Math.max(RUN_MINUTES, ...all.map((w) => w.to));
  return {
    seed,
    main,
    senders,
    sites,
    internetCuts,
    powerCuts,
    backupOutages,
    mainBlocks,
    backupBlocks,
    runEnd,
    totalMinutes: runEnd + SETTLE_MINUTES,
  };
}

const inWindow = (windows: readonly Window[], minute: number): boolean =>
  windows.some((w) => minute >= w.from && minute < w.to);

/** Whether an entity that died is still dead at minute m. */
function deadAt(entity: { deadFrom: number | null; deadUntil: number | null }, minute: number): boolean {
  return entity.deadFrom !== null && minute >= entity.deadFrom && (entity.deadUntil === null || minute < entity.deadUntil);
}

interface Delivered {
  side: "main" | "backup";
  minute: number;
  monitor: string;
  note: string | null;
  alerts: { from: string | null; to: string; at: number }[];
}

interface Result {
  delivered: Delivered[];
  /** Alerts still waiting in the backup's table at the end. */
  backupWaiting: string[];
}

async function runWorld(mainDb: DbAdapter, backupDb: DbAdapter, world: World): Promise<Result> {
  for (const db of [mainDb, backupDb]) {
    await resetBackend(db);
    await db.batch([
      db.prepare("DELETE FROM settings"),
      db.prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1"),
    ]);
  }
  const clock = { now: H };
  const delivered: Delivered[] = [];
  const sideFor = (minute: number, side: "main" | "backup"): boolean => {
    if (minute >= world.runEnd) return false; // settling: nothing is blocked or down
    if (side === "main") return inWindow(world.mainBlocks, minute) || inWindow(world.internetCuts, minute);
    return inWindow(world.backupBlocks, minute);
  };
  const homeOut = (minute: number): boolean => minute < world.runEnd && inWindow(world.powerCuts, minute);
  const internetCut = (minute: number): boolean => minute < world.runEnd && inWindow(world.internetCuts, minute);
  const backupOut = (minute: number): boolean => minute < world.runEnd && inWindow(world.backupOutages, minute);

  // The two push routes and the one fetch that answers every request in this process.
  const mainRoutes = new Hono<{ Bindings: { DB: DbAdapter; TARGET: "node" } }>().route("/api/push", createPushRoutes({ now: () => clock.now }));
  const backupRoutes = new Hono<{ Bindings: { DB: DbAdapter; TARGET: "node" } }>().route("/api/push", createPushRoutes({ now: () => clock.now }));
  const minuteOf = (): number => Math.floor((clock.now - H) / MIN);
  const sideFetch =
    (side: "main" | "backup"): FetchLike =>
    async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "site.example") {
        const site = world.sites.find((s) => url.pathname === `/${s.id}`)!;
        // A home internet cut fails main's own web checks too.
        const down = deadAt(site, minuteOf()) || (side === "main" && internetCut(minuteOf()));
        return new Response(null, { status: down ? 503 : 200 });
      }
      if (url.hostname === "hook.example") {
        if (sideFor(minuteOf(), side)) return new Response("blocked", { status: 500 });
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          monitor: { id: string };
          note?: string | null;
          alerts: { from: string | null; to: string; at: string }[];
        };
        delivered.push({
          side,
          minute: minuteOf(),
          monitor: body.monitor.id,
          note: body.note ?? null,
          alerts: body.alerts.map((alert) => ({ from: alert.from, to: alert.to, at: Date.parse(alert.at) })),
        });
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.hostname === "backup.example") {
        if (internetCut(minuteOf()) || backupOut(minuteOf())) throw new Error("network error");
        return backupRoutes.fetch(new Request(url, init), { DB: backupDb, TARGET: "node" });
      }
      if (url.hostname === "main.example") {
        if (homeOut(minuteOf())) throw new Error("network error");
        return mainRoutes.fetch(new Request(url, init), { DB: mainDb, TARGET: "node" });
      }
      throw new Error(`unexpected request to ${url.hostname}`);
    };
  // Sender pushes go straight to each side's real push route; the caller has
  // already decided whether they reach the main one and the backup.
  const push = async (side: "main" | "backup", token: string): Promise<void> => {
    const host = side === "main" ? "main.example" : "backup.example";
    const routes = side === "main" ? mainRoutes : backupRoutes;
    const db = side === "main" ? mainDb : backupDb;
    const response = await routes.fetch(
      new Request(`http://${host}/api/push`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      }),
      { DB: db, TARGET: "node" },
    );
    assert.equal(response.status, 200, `push ${side} ${token}`);
  };

  // Monitors on both sides: the backup also has `home`, reached by main's heartbeat.
  const token = (id: string): string => `token-${id}-0000`;
  const hook = (side: "main" | "backup", id: string): Partial<MonitorRecord> => ({
    notify_type: "webhook",
    notify_webhook_url: `http://hook.example/${side}/${id}`,
  });
  const setupSide = async (side: "main" | "backup"): Promise<void> => {
    const db = side === "main" ? mainDb : backupDb;
    if (side === "backup") {
      await insertMonitor(db, {
        id: "home",
        name: "Home Canary - Example",
        interval_seconds: world.main.interval,
        grace_seconds: world.main.grace,
        push_token: token("home"),
        ...hook("backup", "home"),
      });
    }
    for (const sender of world.senders) {
      await insertMonitor(db, {
        id: sender.id,
        name: `Watchdog - ${sender.id}`,
        interval_seconds: sender.interval,
        grace_seconds: sender.grace,
        push_token: token(sender.id),
        ...(side === "backup" ? { copied_from: `main-${sender.id}`, sync_alerts: 1 } : {}),
        ...hook(side, sender.id),
      });
    }
    for (const site of world.sites) {
      await insertMonitor(db, {
        id: site.id,
        name: `Site - ${site.id}`,
        type: "pull",
        url: `http://site.example/${site.id}`,
        interval_seconds: site.interval,
        timeout_ms: SHORT,
        ...(side === "backup" ? { copied_from: `main-${site.id}`, sync_alerts: 1 } : {}),
        ...hook(side, site.id),
      });
    }
  };
  await setupSide("main");
  await setupSide("backup");
  await setStandbyForStatement(backupDb, "home").run();
  // Prime each side's web checks at its own phase, up, before the run starts.
  for (const site of world.sites) {
    for (const [db, phase] of [
      [mainDb, site.phaseMain],
      [backupDb, site.phaseBackup],
    ] as const) {
      const outcome = await applyPullResult(db, site.id, { status: "up", at: H - phase * MIN }, { lastRunAt: null });
      assert.equal(outcome.ok, true);
    }
  }

  const heartbeat = `http://backup.example/api/push/${token("home")}?status=up&msg=OK`;
  // Before the run starts, every sender and main have already reported to
  // both sides, so both know the monitors before any outage begins.
  clock.now = H - 30_000;
  for (const sender of world.senders) {
    await push("main", token(sender.id));
    await push("backup", token(sender.id));
  }
  await push("backup", token("home"));
  for (let m = 0; m < world.totalMinutes; m++) {
    const tickAt = H + m * MIN;
    // Sender pushes of this minute, 15 s before the ticks.
    if (!homeOut(m)) {
      clock.now = tickAt - 15_000;
      for (const sender of world.senders) {
        if (deadAt(sender, m)) continue;
        if (m % (sender.interval / 60) !== sender.phase % (sender.interval / 60)) continue;
        await push("main", token(sender.id));
        if (!internetCut(m) && !backupOut(m)) await push("backup", token(sender.id));
      }
    }
    clock.now = tickAt;
    if (!homeOut(m)) {
      await runScheduledTick(mainDb, {
        limits: NODE_TICK,
        alertLimits: NODE_ALERTS,
        subrequestLimit: Number.POSITIVE_INFINITY,
        heartbeatUrl: heartbeat,
        fetch: sideFetch("main"),
        now: tickAt,
        log: () => undefined,
      });
    }
    if (!backupOut(m)) {
      await runScheduledTick(backupDb, {
        limits: CF_TICK,
        alertLimits: CF_ALERTS,
        subrequestLimit: 50,
        fetch: sideFetch("backup"),
        now: tickAt,
        log: () => undefined,
      });
    }
  }
  const waitingRows = await backupDb.prepare("SELECT DISTINCT monitor_id FROM alerts").all<{ monitor_id: string }>();
  return { delivered, backupWaiting: waitingRows.results.map((row) => row.monitor_id) };
}

/** Check both properties for one world; returns a list of violations. */
function violations(world: World, result: Result): string[] {
  const out: string[] = [];
  const failures: { id: string; kind: "sender" | "site"; from: number; until: number | null }[] = [
    ...world.senders.map((s) => ({ id: s.id, kind: "sender" as const, from: s.deadFrom, until: s.deadUntil })),
    ...world.sites.map((s) => ({ id: s.id, kind: "site" as const, from: s.deadFrom, until: s.deadUntil })),
  ].filter((f): f is { id: string; kind: "sender" | "site"; from: number; until: number | null } => f.from !== null);
  const unableMain = (m: number): boolean =>
    m < world.runEnd && (inWindow(world.powerCuts, m) || inWindow(world.internetCuts, m) || inWindow(world.mainBlocks, m));
  const unableBackup = (m: number): boolean =>
    m < world.runEnd && (inWindow(world.backupOutages, m) || inWindow(world.backupBlocks, m));
  // Every alert delivered for a monitor, in the order it was delivered.
  const told = (id: string): { minute: number; to: string; at: number }[] =>
    result.delivered
      .filter((d) => d.monitor === id)
      .flatMap((d) => d.alerts.map((a) => ({ minute: d.minute, to: a.to, at: a.at })))
      .sort((a, b) => a.minute - b.minute || a.at - b.at);

  for (const failure of failures) {
    const alerts = told(failure.id);
    const last = alerts[alerts.length - 1];
    const knownDown = (upToMinute: number): boolean => {
      const before = alerts.filter((a) => a.minute <= upToMinute);
      const latest = before[before.length - 1];
      return latest !== undefined && (latest.to === "down" || latest.to === "degraded");
    };
    const permanent = failure.until === null || failure.until >= world.totalMinutes;
    if (permanent) {
      // The owner's last word about this monitor is that it is down.
      if (last !== undefined && (last.to === "down" || last.to === "degraded")) continue;
      let bothUnable = true;
      for (let m = failure.from; m < world.totalMinutes; m++) {
        if (!(unableMain(m) && unableBackup(m))) {
          bothUnable = false;
          break;
        }
      }
      if (bothUnable) continue;
      // Told in the dark: the backup's dark message announced that push
      // monitors wait, and this one is still waiting at the end. The message
      // went out at or after this sender's missed deadline.
      const darkTold =
        failure.kind === "sender" &&
        result.backupWaiting.includes(failure.id) &&
        result.delivered.some(
          (d) =>
            d.side === "backup" &&
            d.monitor === "home" &&
            d.minute >= missedMinute(world, failure.id, failure.from) &&
            /push monitor/.test(d.note ?? ""),
        );
      if (darkTold) continue;
      out.push(`seed ${world.seed}: permanent failure of ${failure.id} at minute ${failure.from} was never told`);
      continue;
    }
    // Recovered failure: if its failure was told, its recovery must be told.
    if (!knownDown(failure.until!)) continue;
    const recoveryTime = H + failure.until! * MIN;
    const toldRecovery = alerts.some((a) => a.to === "up" && a.at >= recoveryTime - MIN && a.minute >= failure.until!);
    if (!toldRecovery) {
      out.push(`seed ${world.seed}: recovery of ${failure.id} at minute ${failure.until} was never told`);
    }
  }
  return out;
}

/** The minute a sender that died at `from` misses its push (its last push plus interval and grace). */
function missedMinute(world: World, id: string, from: number): number {
  const sender = world.senders.find((s) => s.id === id)!;
  const cycle = sender.interval / 60;
  let last = from - 1;
  while (last % cycle !== sender.phase % cycle) last -= 1;
  return last + (sender.interval + sender.grace) / 60;
}

const SEEDS = [20261223, 20261224, 20261225, 20261226, 20261227, 20261228, 20261229, 20261230];

test("random worlds on node:sqlite: failures lasting to the end are told, and told recoveries are told", async () => {
  for (const seed of SEEDS) {
    const main = createSqliteAdapter(":memory:");
    const backup = createSqliteAdapter(":memory:");
    try {
      await applyMigrations(main);
      await applyMigrations(backup);
      const world = buildWorld(seed);
      const result = await runWorld(main, backup, world);
      assert.deepEqual(violations(world, result), [], JSON.stringify(world));
    } finally {
      main.close();
      backup.close();
    }
  }
});

test("a small random sample on D1", async () => {
  for (const seed of SEEDS.slice(1, 2)) {
    const world = buildWorld(seed);
    const result = await runWorld(d1Main.adapter, d1Backup.adapter, world);
    assert.deepEqual(violations(world, result), [], JSON.stringify(world));
  }
});
