// Random worlds with two Canaries: a main one at home and a backup on
// Cloudflare, driven through the real scheduled tick, the real copy endpoint
// and the real push routes, one tick a minute. The main copies its monitors
// and windows through `POST /api/v1/sync`; the backup runs them and holds
// their alerts while the main is alive. Each seed adds outages, sync cuts,
// edits (renames, intervals, pauses, added and deleted monitors, windows) and
// failing senders and sites. Checked at the end: no failure lasting to the
// end goes untold, every told failure that recovers has its recovery told,
// and the backup's copied rows match the main's at the end.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createApp } from "../src/app.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import { runScheduledTick } from "../src/alerts/run.ts";
import { NODE_ALERT_LIMITS } from "../src/alerts/limits.ts";
import { NODE_LIMITS } from "../src/scheduler/limits.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { readSyncIn } from "../src/sync/state.ts";
import { applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import { createD1Backend, insertMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";
import { startFakeAlerts, type FakeAlerts } from "./helpers/fake-alerts.ts";
import { startTargets, type FakeTargets } from "./helpers/targets.ts";

const ADMIN_TOKEN = "random-test-admin-token-aaaaaaaaaaaa";
const SYNC_TOKEN = "random-test-sync-token-bbbbbbbbbbbbbbbbb";
const MIN = 60_000;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
const SHORT = 400;
const RUN_MINUTES = 50;
const SETTLE_MINUTES = 20;

const NODE_ALERTS = { ...NODE_ALERT_LIMITS, timeoutMs: SHORT };
const NODE_TICK = { ...NODE_LIMITS, maxTimeoutMs: SHORT };

let fake: FakeAlerts;
let targets: FakeTargets;
let d1Main: TestBackend;
let d1Backup: TestBackend;

before(async () => {
  fake = await startFakeAlerts();
  targets = await startTargets();
  d1Main = await createD1Backend();
  d1Backup = await createD1Backend();
});
after(async () => {
  await d1Main.close();
  await d1Backup.close();
  await fake.close();
  await targets.close();
});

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

interface Failure {
  from: number;
  until: number | null;
}

interface Sender {
  id: string;
  interval: number;
  grace: number;
  phase: number;
  failure: Failure | null;
  extraFailures?: Failure[];
}

interface Site {
  id: string;
  interval: number;
  failure: Failure | null;
  extraFailures?: Failure[];
}

interface Scenarios {
  /** Point 5: a sender fails, recovers while the main is away, then fails again as it returns. */
  flap: { id: string; first: Failure; second: Failure; outage: Window };
  /** Point 4: the main is replaced and the owner confirms; its first copy is delayed. */
  replace: { id: string; at: number; confirmAt: number; cut: Window; fail: Failure };
  /** Point 3: main alerts off, backup copy off, then copy and alerts back on. */
  toggle: { id: string; offAt: number; copyOff: Window; onAt: number; fail: Failure };
  /** Point 5 bound: after a recovery the backup told, short failures with the main back. */
  shortFlaps: { id: string; outage: Window; flaps: Failure[] };
  /** Point 5 end: after a told recovery, a sender already flapping as the main returns, for 90 minutes. */
  returnFlap: { id: string; outage: Window; until: number };
}

interface World {
  seed: number;
  senders: Sender[];
  sites: Site[];
  mainOutages: Window[];
  backupOutages: Window[];
  syncCuts: Window[];
  edits: { rename: number; interval: number; spareAdd: number; sparePause: number; spareDelete: number; windowAdd: number; windowRename: number };
  scenarios: Scenarios;
  runEnd: number;
  totalMinutes: number;
}

function pick<T>(r: () => number, items: readonly T[]): T {
  return items[Math.floor(r() * items.length)];
}
function int(r: () => number, from: number, to: number): number {
  return from + Math.floor(r() * (to - from + 1));
}
const inWindow = (windows: readonly Window[], minute: number): boolean =>
  windows.some((w) => minute >= w.from && minute < w.to);

function failureOf(r: () => number): Failure | null {
  if (r() > 0.5) return null;
  const from = int(r, 4, RUN_MINUTES - 6);
  if (r() < 0.55) return { from, until: null };
  return { from, until: from + int(r, 2, 12) };
}

function buildWorld(seed: number): World {
  const r = random(seed);
  const senders: Sender[] = [];
  const senderCount = int(r, 2, 3);
  for (let i = 0; i < senderCount; i += 1) {
    const interval = pick(r, [60, 120]);
    senders.push({
      id: `s${i}`,
      interval,
      grace: pick(r, [60, 120]),
      phase: int(r, 0, interval / 60 - 1),
      failure: null,
    });
  }
  const sites: Site[] = [];
  const siteCount = int(r, 1, 2);
  for (let i = 0; i < siteCount; i += 1) {
    sites.push({ id: `site${i}`, interval: pick(r, [60, 120]), failure: null });
  }
  // At most one sender fails, and never for good, so another sender keeps
  // reporting to the backup while the main is silent.
  const firstSender = senders[0];
  const siteFailure = failureOf(r);
  if (siteFailure !== null) sites[0].failure = siteFailure;
  const senderFailure = failureOf(r);
  if (senderFailure !== null) firstSender.failure = { from: senderFailure.from, until: senderFailure.until ?? senderFailure.from + 20 };
  // At least one permanent failure and one recovery across the world.
  const permanentExists = [...senders, ...sites].some((m) => m.failure !== null && m.failure.until === null);
  if (!permanentExists) {
    const target = sites[sites.length - 1];
    target.failure = { from: int(r, 5, RUN_MINUTES - 10), until: null };
  }
  const recoveryExists = [...senders, ...sites].some((m) => m.failure !== null && m.failure.until !== null && m.failure.until < RUN_MINUTES);
  if (!recoveryExists) {
    const target = senders[1] ?? senders[0];
    const from = int(r, 3, RUN_MINUTES - 15);
    target.failure = { from, until: from + 5 };
  }
  const mainOutages: Window[] = [];
  for (let i = 0; i < int(r, 1, 2); i += 1) {
    const from = int(r, 2, RUN_MINUTES - 15);
    mainOutages.push({ from, to: from + pick(r, [1, 2, 6, 8]) });
  }
  const backupOutages: Window[] = [];
  if (r() < 0.8) {
    const from = int(r, 2, RUN_MINUTES - 10);
    const candidate = { from, to: from + int(r, 1, 3) };
    if (!mainOutages.some((w) => candidate.from < w.to && w.from < candidate.to)) backupOutages.push(candidate);
  }
  const syncCuts: Window[] = [];
  for (let i = 0; i < int(r, 1, 2); i += 1) {
    const from = int(r, 2, RUN_MINUTES - 10);
    syncCuts.push({ from, to: from + int(r, 2, 12) });
  }
  const freeMinute = (from: number, to: number): number => {
    for (let tries = 0; tries < 100; tries += 1) {
      const m = int(r, from, to);
      if (!inWindow(mainOutages, m)) return m;
    }
    return from;
  };
  const edits = {
    rename: freeMinute(3, RUN_MINUTES - 12),
    interval: freeMinute(3, RUN_MINUTES - 12),
    spareAdd: freeMinute(1, 8),
    sparePause: 0,
    spareDelete: 0,
    windowAdd: freeMinute(2, 12),
    windowRename: 0,
  };
  edits.sparePause = freeMinute(edits.spareAdd + 1, Math.min(RUN_MINUTES - 8, edits.spareAdd + 6));
  edits.spareDelete = freeMinute(edits.sparePause + 1, Math.min(RUN_MINUTES - 4, edits.sparePause + 8));
  edits.windowRename = freeMinute(edits.windowAdd + 1, Math.min(RUN_MINUTES - 4, edits.windowAdd + 8));
  const existingEnd = Math.max(RUN_MINUTES, ...[...mainOutages, ...backupOutages, ...syncCuts].map((w) => w.to));
  const base = existingEnd + 2;
  // Point 5: a sender fails, recovers while the main is away, then fails again
  // as the main returns. The main stays down from the first failure, so only
  // the backup can tell the second one.
  const flapSender = senders[0];
  truncateBefore(flapSender, base - 5);
  const flapOutage: Window = { from: base + 5, to: base + 12 };
  const flapStep = flapSender.interval / 60;
  let recoverAt = flapOutage.from + 1;
  while (recoverAt % flapStep !== flapSender.phase % flapStep) recoverAt += 1;
  const flapFirst: Failure = { from: base, until: recoverAt };
  const flapSecond: Failure = { from: flapOutage.to, until: null };
  flapSender.extraFailures = [...(flapSender.extraFailures ?? []), flapFirst, flapSecond];
  mainOutages.push(flapOutage);

  // Point 4: the main is replaced at base4; the owner confirms two minutes
  // later, and a sync cut keeps the new main's first copy from arriving for
  // six more minutes. A web check fails during that window.
  const replaceAt = base + 25;
  const replaceSite = sites[0];
  truncateBefore(replaceSite, replaceAt - 5);
  const replaceCut: Window = { from: replaceAt + 2, to: replaceAt + 8 };
  const replaceFail: Failure = { from: replaceAt + 2, until: replaceAt + 12 };
  replaceSite.extraFailures = [...(replaceSite.extraFailures ?? []), replaceFail];
  syncCuts.push(replaceCut);

  // Point 3: main alerts are off for one web check; the backup copy is off
  // while it fails and alerts on its own channel; the copy comes back on with
  // alerts still off; it recovers; then the main turns its alerts on.
  const toggleAt = base + 50;
  const toggleSite = sites[sites.length - 1];
  truncateBefore(toggleSite, toggleAt - 5);
  const toggleCopyOff: Window = { from: toggleAt + 1, to: toggleAt + 7 };
  const toggleFail: Failure = { from: toggleAt + 1, until: toggleAt + 25 };
  toggleSite.extraFailures = [...(toggleSite.extraFailures ?? []), toggleFail];

  // Point 5 bound: a sender fails and recovers while the main is away (the
  // backup tells both), then fails for 5 minutes three times with the main
  // back. Each of those recovers inside H, and the main tells it.
  const shortAt = toggleAt + 30;
  const shortSender = senders[1];
  truncateBefore(shortSender, shortAt - 5);
  const shortOutage: Window = { from: shortAt + 2, to: shortAt + 14 };
  mainOutages.push(shortOutage);
  const shortFlaps: Failure[] = [30, 45, 60].map((offset) => ({ from: shortAt + offset, until: shortAt + offset + 5 }));
  shortSender.extraFailures = [...(shortSender.extraFailures ?? []), { from: shortAt + 3, until: shortAt + 9 }, ...shortFlaps];

  // Point 5 end: the same sender fails and recovers while the main is away
  // again (the backup tells both), then is down 5 minutes and up 2 from just
  // before the main returns, for 90 minutes. Every repeat ends 4 x H after
  // the return.
  const flapAt = shortAt + 75;
  const returnOutage: Window = { from: flapAt + 2, to: flapAt + 14 };
  mainOutages.push(returnOutage);
  const returnFlaps: Failure[] = [{ from: flapAt + 3, until: flapAt + 9 }];
  for (let from = flapAt + 12; from < flapAt + 102; from += 7) returnFlaps.push({ from, until: from + 5 });
  shortSender.extraFailures = [...(shortSender.extraFailures ?? []), ...returnFlaps];

  const scenarios: Scenarios = {
    flap: { id: flapSender.id, first: flapFirst, second: flapSecond, outage: flapOutage },
    replace: { id: replaceSite.id, at: replaceAt, confirmAt: replaceAt + 2, cut: replaceCut, fail: replaceFail },
    toggle: { id: toggleSite.id, offAt: toggleAt, copyOff: toggleCopyOff, onAt: toggleAt + 20, fail: toggleFail },
    shortFlaps: { id: shortSender.id, outage: shortOutage, flaps: shortFlaps },
    returnFlap: { id: shortSender.id, outage: returnOutage, until: flapAt + 102 },
  };
  const all = [...mainOutages, ...backupOutages, ...syncCuts];
  const scenarioEnd = flapAt + 110;
  const runEnd = Math.max(RUN_MINUTES, ...all.map((w) => w.to), scenarioEnd);
  return { seed, senders, sites, mainOutages, backupOutages, syncCuts, edits, scenarios, runEnd, totalMinutes: runEnd + SETTLE_MINUTES };
}

function deadAt(failure: Failure | null, minute: number): boolean {
  return failure !== null && minute >= failure.from && (failure.until === null || minute < failure.until);
}

function deadAtEntity(entity: { failure: Failure | null; extraFailures?: Failure[] }, minute: number): boolean {
  return deadAt(entity.failure, minute) || (entity.extraFailures ?? []).some((failure) => deadAt(failure, minute));
}

/** Keep a monitor alive before a scenario, ending any failure that would still be running then. */
function truncateBefore(entity: { failure: Failure | null }, before: number): void {
  if (entity.failure === null) return;
  if (entity.failure.until === null || entity.failure.until > before) {
    entity.failure = { from: entity.failure.from, until: before };
  }
}

interface Delivered {
  side: "main" | "backup";
  minute: number;
  monitor: string;
  alerts: { from: string | null; to: string; at: number }[];
}

async function resetAdapter(adapter: DbAdapter): Promise<void> {
  await resetBackend(adapter);
  await adapter.batch([
    adapter.prepare("DELETE FROM settings"),
    adapter.prepare(
      "UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1",
    ),
  ]);
}

async function runWorld(mainDb: DbAdapter, backupDb: DbAdapter, world: World): Promise<{ delivered: Delivered[]; violations: string[] }> {
  await resetAdapter(mainDb);
  await resetAdapter(backupDb);
  fake.reset();
  targets.reset();
  const clock = { now: H };
  const mainEnv: ApiBindings = { DB: mainDb, ADMIN_TOKEN, TARGET: "node", SYNC_TOKEN };
  const copyOffAt = (minute: number): boolean =>
    minute >= world.scenarios.toggle.copyOff.from && minute < world.scenarios.toggle.copyOff.to;
  const backupEnvAt = (minute: number): ApiBindings => ({
    DB: backupDb,
    ADMIN_TOKEN,
    TARGET: "cloudflare",
    ...(copyOffAt(minute) ? {} : { SYNC_TOKEN }),
  });
  const simApp = createApp({ now: () => clock.now });
  const hook = (path: string): Partial<MonitorRecordSeed> => ({
    notify_type: "webhook",
    notify_webhook_url: fake.url(path),
  });
  type MonitorRecordSeed = Parameters<typeof insertMonitor>[1] & object;
  const token = (id: string) => `token-${id}-0000`;
  // Main monitors.
  for (const sender of world.senders) {
    await insertMonitor(mainDb, {
      id: sender.id,
      name: `Watchdog - ${sender.id}`,
      interval_seconds: sender.interval,
      grace_seconds: sender.grace,
      push_token: token(sender.id),
      ...hook(`/hook/main-${sender.id}`),
    });
  }
  for (const site of world.sites) {
    await insertMonitor(mainDb, {
      id: site.id,
      name: `Site - ${site.id}`,
      type: "pull",
      url: `http://site.example/${site.id}`,
      interval_seconds: site.interval,
      timeout_ms: SHORT,
      ...hook(`/hook/main-${site.id}`),
    });
  }
  await insertMonitor(mainDb, {
    id: "sched-site",
    name: "Scheduled site - Example",
    type: "pull",
    url: "http://site.example/sched-site",
    interval_seconds: 60,
    timeout_ms: SHORT,
  });
  await mainDb
    .prepare(
      `INSERT INTO maintenance_windows (id, name, monitor_ids, mode, starts_at, ends_at, weekdays, local_start,
         duration_seconds, timezone, early_end_at, created_at, updated_at, copied_from)
       VALUES ('sched-window', 'Scheduled window', ?, 'once', ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
    )
    .bind(JSON.stringify(["sched-site"]), H + 10 * MIN, H + 20 * MIN, H, H)
    .run();
  await insertMonitor(mainDb, {
    id: "home-check",
    name: "Home box - Example",
    type: "pull",
    url: "http://127.0.0.1:8080/",
    interval_seconds: 60,
    paused: 1,
  });
  // Backup hand-made rows: Home Canary with its own channel, a hand monitor
  // and a hand window. A copy never changes or deletes them.
  await insertMonitor(backupDb, {
    id: "home",
    name: "Home Canary - Example",
    interval_seconds: 60,
    grace_seconds: 240,
    push_token: "home-token-00000001",
    ...hook("/hook/backup-home"),
  });
  await insertMonitor(backupDb, {
    id: "hand",
    name: "Hand - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 60,
    push_token: "hand-token-00000001",
    ...hook("/hook/hand"),
  });
  await backupDb
    .prepare(
      `INSERT INTO maintenance_windows (id, name, monitor_ids, mode, starts_at, ends_at, weekdays, local_start,
         duration_seconds, timezone, early_end_at, created_at, updated_at, copied_from)
       VALUES ('hand-w', 'Hand window', NULL, 'once', ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
    )
    .bind(H + 1000 * MIN, H + 1060 * MIN, H, H)
    .run();
  await setStandbyForStatement(backupDb, "home").run();

  const mainFetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "backup.example") {
      const minute = Math.round((clock.now - H) / MIN);
      if (inWindow(world.backupOutages, minute)) throw new Error("backup unreachable");
      if (url.pathname === "/api/v1/sync" && inWindow(world.syncCuts, minute)) throw new Error("sync cut");
      return simApp.fetch(new Request(url, init), backupEnvAt(minute));
    }
    if (url.hostname === "site.example") {
      const id = url.pathname.slice(1);
      const minute = Math.round((clock.now - H) / MIN);
      const site = world.sites.find((s) => s.id === id);
      const dead = site !== undefined && deadAtEntity(site, minute);
      const target = new URL(targets.url(dead ? `/status?code=503&m=${id}` : `/ok?m=${id}`));
      return fetch(target, init);
    }
    return fetch(input, init);
  };
  const backupFetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "site.example") {
      const id = url.pathname.slice(1);
      const minute = Math.round((clock.now - H) / MIN);
      const site = world.sites.find((s) => s.id === id);
      const dead = site !== undefined && deadAtEntity(site, minute);
      const target = new URL(targets.url(dead ? `/status?code=503&m=${id}` : `/ok?m=${id}`));
      return fetch(target, init);
    }
    return fetch(input, init);
  };

  const push = async (side: "main" | "backup", tokenValue: string): Promise<void> => {
    const host = side === "main" ? "main.example" : "backup.example";
    const env = side === "main" ? mainEnv : backupEnvAt(Math.round((clock.now - H) / MIN));
    await simApp.fetch(
      new Request(`http://${host}/api/push`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokenValue}`, "content-type": "application/json" },
        body: "{}",
      }),
      env,
    );
  };
  const apiMain = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown> | undefined> => {
    const headers: Record<string, string> = { authorization: `Bearer ${ADMIN_TOKEN}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await simApp.fetch(
      new Request(`http://main.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
      mainEnv,
    );
    if (response.status >= 400) throw new Error(`main API ${method} ${path}: ${response.status} ${await response.clone().text()}`);
    return response.status === 204 ? undefined : ((await response.json()) as Record<string, unknown>);
  };

  const heartbeat = `http://backup.example/api/push/home-token-00000001?status=up&msg=OK`;
  const mainTick = (at: number) =>
    runScheduledTick(mainDb, {
      limits: NODE_TICK,
      alertLimits: NODE_ALERTS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl: heartbeat,
      syncToken: SYNC_TOKEN,
      syncUrl: "https://backup.example",
      fetch: mainFetch,
      now: at,
      log: () => undefined,
    });
  const backupTick = (at: number) =>
    runScheduledTick(backupDb, {
      limits: NODE_TICK,
      alertLimits: NODE_ALERTS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      ...(copyOffAt(Math.round((at - H) / MIN)) ? {} : { syncToken: SYNC_TOKEN }),
      fetch: backupFetch,
      now: at,
      log: () => undefined,
    });

  let seen = 0;
  const delivered: Delivered[] = [];
  const collect = (minute: number): void => {
    for (const request of fake.requests.slice(seen)) {
      let side: "main" | "backup" | null = null;
      let monitor = "";
      const mainMatch = /^\/hook\/main-(.+)$/.exec(request.path);
      if (mainMatch) {
        side = "main";
        monitor = mainMatch[1];
      } else if (request.path === "/hook/backup-home") {
        side = "backup";
        monitor = String((request.json?.monitor as { id?: unknown } | undefined)?.id ?? "");
      }
      if (side === null || request.json === null) continue;
      const alerts = Array.isArray(request.json.alerts)
        ? (request.json.alerts as { from: string | null; to: string; at: string }[]).map((a) => ({
            from: a.from,
            to: a.to,
            at: Date.parse(a.at),
          }))
        : [];
      if (alerts.length === 0) continue;
      delivered.push({ side, minute, monitor, alerts });
    }
    seen = fake.requests.length;
  };

  let spareId: string | null = null;
  let windowId: string | null = null;
  const violations: string[] = [];
  const previousAlerts = new Map<string, number>();
  let replaceMainId: string | null = null;
  for (let minute = 0; minute < world.totalMinutes; minute += 1) {
    const at = H + minute * MIN;
    clock.now = at;
    const mainDown = inWindow(world.mainOutages, minute);
    const backupDown = inWindow(world.backupOutages, minute);
    // Edits on the main Canary.
    if (!mainDown) {
      if (minute === world.edits.rename && world.sites.length > 0) {
        await apiMain("PATCH", `/api/v1/monitors/${world.sites[0].id}`, { name: `Site renamed ${minute} - Example` });
      }
      if (minute === world.edits.interval && world.sites.length > 0) {
        const site = world.sites[0];
        const next = site.interval === 60 ? 120 : 60;
        await apiMain("PATCH", `/api/v1/monitors/${site.id}`, { interval_seconds: next });
      }
      if (minute === world.edits.spareAdd) {
        const created = await apiMain("POST", "/api/v1/monitors", {
          name: "Spare job - Example",
          type: "push",
          interval_seconds: 60,
          grace_seconds: 60,
          notify_type: "webhook",
          notify_webhook_url: fake.url("/hook/main-spare"),
        });
        spareId = String(created?.id);
      }
      if (minute === world.edits.sparePause && spareId !== null) {
        await apiMain("POST", `/api/v1/monitors/${spareId}/pause`);
      }
      if (minute === world.edits.spareDelete && spareId !== null) {
        await apiMain("DELETE", `/api/v1/monitors/${spareId}`);
        spareId = null;
      }
      if (minute === world.edits.windowAdd && world.sites.length > 0) {
        const created = await apiMain("POST", "/api/v1/maintenance-windows", {
          name: "Future window - Example",
          monitor_ids: [world.sites[0].id],
          mode: "once",
          starts_at: H + 1000 * MIN,
          ends_at: H + 1060 * MIN,
        });
        windowId = String(created?.id);
      }
      if (minute === world.edits.windowRename && windowId !== null) {
        await apiMain("PATCH", `/api/v1/maintenance-windows/${windowId}`, { name: "Future window renamed" });
      }
      if (minute === 22) await apiMain("POST", "/api/v1/monitors/sched-site/pause");
      if (minute === 30) await apiMain("POST", "/api/v1/monitors/sched-site/resume");
    }
    const sc = world.scenarios;
    if (minute === sc.replace.at) {
      await mainDb.prepare("DELETE FROM settings WHERE key = 'sync_out'").run();
    }
    if (minute === sc.toggle.offAt) {
      await mainDb.prepare("UPDATE monitors SET notify_type = NULL, notify_webhook_url = NULL WHERE id = ?").bind(sc.toggle.id).run();
    }
    if (minute === sc.toggle.onAt) {
      await mainDb
        .prepare("UPDATE monitors SET notify_type = 'webhook', notify_webhook_url = ? WHERE id = ?")
        .bind(fake.url(`/hook/main-${sc.toggle.id}`), sc.toggle.id)
        .run();
    }
    if (minute === sc.toggle.copyOff.from) {
      // While the backup copy is off, the copied monitor gets its own channel.
      await backupDb
        .prepare("UPDATE monitors SET notify_type = 'webhook', notify_webhook_url = ? WHERE copied_from = ?")
        .bind(fake.url("/hook/backup-home"), sc.toggle.id)
        .run();
    }
    // Main tick first, so the first copy is on the backup before the first
    // sender push reaches it.
    if (!mainDown) await mainTick(at);
    // Point 3: a copy turning alerts from off to on must clear what the
    // backup last told, or the next failure is sent twice.
    {
      const rows = (
        await backupDb
          .prepare(
            `SELECT m.id AS id, m.sync_alerts AS sync_alerts, s.sent_state AS sent_state
             FROM monitors m LEFT JOIN alert_status s ON s.monitor_id = m.id
             WHERE m.copied_from IS NOT NULL`,
          )
          .all<{ id: string; sync_alerts: number; sent_state: string | null }>()
      ).results;
      for (const row of rows) {
        const before = previousAlerts.get(row.id);
        if (before === 0 && row.sync_alerts === 1 && row.sent_state !== null) {
          violations.push(`seed ${world.seed}: copy turning alerts on kept sent_state at minute ${minute}`);
        }
        previousAlerts.set(row.id, row.sync_alerts);
      }
    }
    if (minute === sc.replace.confirmAt) {
      const pending = (await readSyncIn(backupDb)).pending_confirm;
      if (pending === null) {
        violations.push(`seed ${world.seed}: no copy waited for confirmation at minute ${minute}`);
      } else {
        const response = await simApp.fetch(
          new Request("http://backup.example/api/v1/sync/confirm", {
            method: "POST",
            headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
            body: JSON.stringify({ main_id: pending.main_id, allow_empty: false }),
          }),
          backupEnvAt(minute),
        );
        if (response.status !== 200) violations.push(`seed ${world.seed}: confirmation answered ${response.status}`);
        replaceMainId = pending.main_id;
        const state = await readSyncIn(backupDb);
        if (state.confirmed_awaiting_copy !== pending.main_id) {
          violations.push(`seed ${world.seed}: the confirmation did not record its wait at minute ${minute}`);
        }
      }
    }
    if (minute === sc.replace.cut.to) {
      const state = await readSyncIn(backupDb);
      if (state.confirmed_awaiting_copy !== null) {
        violations.push(`seed ${world.seed}: confirmed state stayed after the first copy at minute ${minute}`);
      }
      if (state.main_id !== replaceMainId) {
        violations.push(`seed ${world.seed}: the new main's first copy did not become the accepted main`);
      }
    }
    // Senders report to both Canaries with the same token.
    for (const sender of world.senders) {
      const step = sender.interval / 60;
      if (minute % step !== sender.phase % step) continue;
      if (deadAtEntity(sender, minute)) continue;
      if (!mainDown) await push("main", token(sender.id));
      if (!backupDown) await push("backup", token(sender.id));
    }
    let backupReport: Awaited<ReturnType<typeof backupTick>> | null = null;
    if (!backupDown) backupReport = await backupTick(at);
    // Point 4: after a confirmation and before the new main's first successful
    // copy, backup mode holds nothing.
    if (minute >= sc.replace.confirmAt && minute < sc.replace.cut.to) {
      const state = await readSyncIn(backupDb);
      if (state.confirmed_awaiting_copy === null) {
        violations.push(`seed ${world.seed}: confirmed state lost before the first copy at minute ${minute}`);
      }
      if (backupReport?.alerts != null && (backupReport.alerts.held > 0 || backupReport.alerts.heldDropped > 0)) {
        violations.push(`seed ${world.seed}: backup held alerts after confirmation at minute ${minute}`);
      }
    }
    collect(minute);
  }

  // Final convergence: the copy is up to date and only copied rows changed.
  const mainRows = (await mainDb.prepare("SELECT * FROM monitors ORDER BY id").all<Record<string, unknown>>()).results;
  const backupRows = (await backupDb.prepare("SELECT * FROM monitors ORDER BY id").all<Record<string, unknown>>()).results;
  const copied = backupRows.filter((row) => row.copied_from !== null);
  const copiedByMain = new Map(copied.map((row) => [String(row.copied_from), row]));
  const localToMain = new Map(copied.map((row) => [String(row.id), String(row.copied_from)]));
  const expectedMain = mainRows.filter((row) => row.id !== "home-check");
  if (copiedByMain.size !== expectedMain.length) {
    violations.push(`seed ${world.seed}: backup has ${copiedByMain.size} copied monitors, main has ${expectedMain.length}`);
  }
  for (const row of expectedMain) {
    const copy = copiedByMain.get(String(row.id));
    if (!copy) {
      violations.push(`seed ${world.seed}: monitor ${row.id} is not copied`);
      continue;
    }
    const expectedInterval = Math.max(60, Number(row.interval_seconds));
    if (
      copy.name !== row.name ||
      copy.interval_seconds !== expectedInterval ||
      copy.grace_seconds !== row.grace_seconds ||
      copy.url !== row.url ||
      copy.push_token !== row.push_token ||
      copy.paused !== row.paused ||
      copy.sync_alerts !== (row.notify_type !== null ? 1 : 0)
    ) {
      violations.push(`seed ${world.seed}: copied monitor ${row.id} does not match main`);
    }
  }
  // Main's webhook secrets never reach the backup.
  for (const row of backupRows) {
    if (typeof row.notify_webhook_url === "string" && row.notify_webhook_url.includes("/hook/main-")) {
      violations.push(`seed ${world.seed}: a main alert address reached the backup`);
    }
  }
  const hand = backupRows.find((row) => row.id === "hand");
  if (hand?.name !== "Hand - Example" || hand?.copied_from !== null) violations.push(`seed ${world.seed}: hand-made monitor changed`);
  const handWindow = await backupDb.prepare("SELECT * FROM maintenance_windows WHERE id = 'hand-w'").first<{ name: string; monitor_ids: string | null; copied_from: string | null }>();
  if (handWindow?.name !== "Hand window" || handWindow.monitor_ids !== null || handWindow.copied_from !== null) {
    violations.push(`seed ${world.seed}: hand-made window changed`);
  }
  const mainWindows = (await mainDb.prepare("SELECT * FROM maintenance_windows ORDER BY id").all<Record<string, unknown>>()).results;
  const backupWindows = (await backupDb.prepare("SELECT * FROM maintenance_windows WHERE copied_from IS NOT NULL ORDER BY id").all<Record<string, unknown>>()).results;
  if (backupWindows.length !== mainWindows.length) {
    violations.push(`seed ${world.seed}: backup has ${backupWindows.length} copied windows, main has ${mainWindows.length}`);
  }
  for (const mainWindow of mainWindows) {
    const copy = backupWindows.find((row) => row.copied_from === mainWindow.id);
    if (!copy) {
      violations.push(`seed ${world.seed}: window ${String(mainWindow.id)} is not copied`);
      continue;
    }
    const mainIds = mainWindow.monitor_ids === null
      ? expectedMain.map((row) => String(row.id))
      : (JSON.parse(String(mainWindow.monitor_ids)) as string[]).filter((id) => expectedMain.some((row) => row.id === id));
    const expectedLocal = mainIds.map((id) => String(copiedByMain.get(id)?.id ?? "")).filter(Boolean).sort();
    const copyIds = JSON.parse(String(copy.monitor_ids)) as string[];
    if (copy.name !== mainWindow.name || copy.mode !== mainWindow.mode || !sameSet(copyIds, expectedLocal)) {
      violations.push(`seed ${world.seed}: copied window ${String(mainWindow.id)} does not match main`);
    }
  }
  const syncIn = await readSyncIn(backupDb);
  if (syncIn.last_success_at === null) violations.push(`seed ${world.seed}: no copy ever succeeded`);
  if (syncIn.last_error !== null) violations.push(`seed ${world.seed}: last copy error ${syncIn.last_error.code}`);
  if ((syncIn.last_copy?.skipped.length ?? 0) !== 1) violations.push(`seed ${world.seed}: skipped home checks not reported`);

  // Alerts: translate backup local ids to main ids and check failure/recovery.
  const translated: Delivered[] = delivered.map((d) => ({
    ...d,
    monitor: d.side === "backup" ? (localToMain.get(d.monitor) ?? d.monitor) : d.monitor,
  }));
  const unableMain = (m: number) => m < world.runEnd && inWindow(world.mainOutages, m);
  const unableBackup = (m: number) => m < world.runEnd && inWindow(world.backupOutages, m);
  const told = (id: string) =>
    translated
      .filter((d) => d.monitor === id)
      .flatMap((d) => d.alerts.map((a) => ({ minute: d.minute, to: a.to, at: a.at })))
      .sort((a, b) => a.minute - b.minute || a.at - b.at);
  const failures = [
    ...world.senders.flatMap((s) => [s.failure, ...(s.extraFailures ?? [])].filter((f): f is Failure => f !== null).map((failure) => ({ id: s.id, failure }))),
    ...world.sites.flatMap((s) => [s.failure, ...(s.extraFailures ?? [])].filter((f): f is Failure => f !== null).map((failure) => ({ id: s.id, failure }))),
  ];
  for (const { id, failure } of failures) {
    const alerts = told(id);
    const last = alerts[alerts.length - 1];
    const permanent = failure.until === null || failure.until >= world.totalMinutes;
    if (permanent) {
      if (last !== undefined && (last.to === "down" || last.to === "degraded")) continue;
      let bothUnable = true;
      for (let m = failure.from; m < world.totalMinutes; m += 1) {
        if (!(unableMain(m) && unableBackup(m))) {
          bothUnable = false;
          break;
        }
      }
      if (!bothUnable) violations.push(`seed ${world.seed}: permanent failure of ${id} at ${failure.from} was never told`);
      continue;
    }
    const knownDown = alerts.some((a) => a.minute < failure.until! && (a.to === "down" || a.to === "degraded"));
    if (!knownDown) continue;
    const recoveryTime = H + failure.until! * MIN;
    const toldRecovery = alerts.some((a) => a.to === "up" && a.at >= recoveryTime - MIN && a.minute >= failure.until!);
    if (!toldRecovery) violations.push(`seed ${world.seed}: recovery of ${id} at ${failure.until} was never told`);
  }
  // Repeats: a failure the backup sends although the main Canary had been
  // there for long before it and until the message. The main tells those
  // itself. Windows where doubles are accepted are left out: a copy waiting
  // for or just after confirmation, and the copy switched off on the backup.
  // Longer than 4 x H for any monitor here (a web check every 2 minutes: 30 minutes).
  const QUIET_MIN = 31;
  const mainThere = (from: number, to: number): boolean => {
    if (from < 0) return false;
    for (let m = from; m <= to; m += 1) if (inWindow(world.mainOutages, m)) return false;
    return true;
  };
  const sc = world.scenarios;
  const accepted = (minute: number): boolean =>
    (minute >= sc.replace.at && minute <= sc.replace.cut.to + QUIET_MIN) ||
    (minute >= sc.toggle.copyOff.from && minute <= sc.toggle.copyOff.to + QUIET_MIN);
  for (const d of translated) {
    if (d.side !== "backup" || d.monitor === "home") continue;
    for (const alert of d.alerts) {
      if (alert.to === "up") continue;
      const changed = Math.floor((alert.at - H) / MIN);
      if (accepted(changed) || accepted(d.minute)) continue;
      if (mainThere(changed - QUIET_MIN, d.minute)) {
        violations.push(`seed ${world.seed}: backup repeated a failure of ${d.monitor} at minute ${d.minute} with the main there`);
      }
    }
  }
  // A sender flapping as the main returns: the backup may repeat its
  // failures only until 4 x H after the return (22 minutes for a push
  // monitor here), and never after.
  const returnEnd = sc.returnFlap.outage.to + 22 + 1;
  for (const d of translated) {
    if (d.side !== "backup" || d.monitor !== sc.returnFlap.id) continue;
    for (const alert of d.alerts) {
      const changed = Math.floor((alert.at - H) / MIN);
      if (alert.to !== "up" && changed >= returnEnd && changed <= sc.returnFlap.until) {
        violations.push(`seed ${world.seed}: backup repeated a failure of ${d.monitor} at minute ${d.minute}, ${changed - sc.returnFlap.outage.to} minutes after the main returned`);
      }
    }
  }
  return { delivered: translated, violations };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

const SEEDS = [20261231, 20261232, 20261233, 20261234, 20261235, 20261236];

test("random two-Canary worlds on node:sqlite lose no failure and no recovery", async () => {
  for (const seed of SEEDS) {
    const main = createSqliteAdapter(":memory:");
    const backup = createSqliteAdapter(":memory:");
    try {
      await applyMigrations(main);
      await applyMigrations(backup);
      const world = buildWorld(seed);
      const result = await runWorld(main, backup, world);
      assert.deepEqual(result.violations, [], JSON.stringify(world));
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
    assert.deepEqual(result.violations, [], JSON.stringify(world));
  }
});
