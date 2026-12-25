import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import config from "../cloudflare.config.ts";
import { deliverAlerts, type DeliveryOptions } from "../src/alerts/deliver.ts";
import { alertContent, cutUnits, formatDuration, safeLine } from "../src/alerts/format.ts";
import { sendToDestination } from "../src/alerts/channels.ts";
import { sendHeartbeat } from "../src/alerts/heartbeat.ts";
import {
  ALERT_SEND_ROWS_PER_TICK,
  CLOUDFLARE_ALERT_LIMITS,
  MAX_ATTEMPTS,
  NODE_ALERT_LIMITS,
  RETRY_DELAYS_MS,
  TEST_ALERT_INTERVAL_MS,
  type AlertLimits,
} from "../src/alerts/limits.ts";
import { runScheduledTick } from "../src/alerts/run.ts";
import { sendTestAlert } from "../src/alerts/test-alert.ts";
import type { DbAdapter, DbResult, DbStatement } from "../src/db/types.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import { CLOUDFLARE_LIMITS, CLOUDFLARE_SUBREQUESTS, type TickLimits } from "../src/scheduler/limits.ts";
import { ROW_COST, applyPush, setMonitorPaused, type EngineContext, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  insertMonitor,
  recordingAdapter,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";
import { startFakeAlerts, type FakeAlerts } from "./helpers/fake-alerts.ts";
import { startTargets, type FakeTargets } from "./helpers/targets.ts";

const SEC = 1000;
const MIN = 60_000;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
const RUNNING: EngineContext = { lastRunAt: null };
/** Shaped like a bot token, so it passes validation, but not a real one. */
const TOKEN = "123456:TEST-not-a-real-token-0000000000";
const SHORT = 300;

let d1: TestBackend;
let sqlite: TestBackend;
let fake: FakeAlerts;
let targets: FakeTargets;

/** Alert limits for tests: the fake servers run on loopback, and timeouts are short. */
const CF_ALERTS: AlertLimits = { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: SHORT, allowPrivateTargets: true };
const NODE_ALERTS: AlertLimits = { ...NODE_ALERT_LIMITS, timeoutMs: SHORT };
const CF_TICK: TickLimits = { ...CLOUDFLARE_LIMITS, maxTimeoutMs: SHORT, deadlineMs: 7 * SHORT + 1000, allowPrivateTargets: true };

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

beforeEach(async () => {
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter
      .prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1")
      .run();
  }
  fake.reset();
  targets.reset();
});

function both(name: string, fn: (adapter: DbAdapter, backend: "d1" | "sqlite") => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter, "d1"));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter, "sqlite"));
}

function webhook(name: string): Partial<MonitorRecord> {
  return { notify_type: "webhook", notify_webhook_url: fake.url(`/hook/${name}?secret=hook-secret-${name}`) };
}

function telegram(chat: string): Partial<MonitorRecord> {
  return { notify_type: "telegram", notify_telegram_bot_token: TOKEN, notify_telegram_chat_id: chat };
}

async function push(adapter: DbAdapter, id: string, at: number, status: MonitorState): Promise<void> {
  const outcome = await applyPush(adapter, id, { status, at }, RUNNING);
  assert.equal(outcome.ok, true);
}

/** A monitor that went up, then down: one waiting alert, up to down, at `at`. */
async function downAlert(adapter: DbAdapter, id: string, settings: Partial<MonitorRecord>, at = H): Promise<void> {
  await insertMonitor(adapter, { id, ...settings });
  await push(adapter, id, at - 30 * SEC, "up");
  await push(adapter, id, at, "down");
}

function deliver(adapter: DbAdapter, now: number, extra: Partial<DeliveryOptions> = {}, logs: string[] = []) {
  return deliverAlerts(adapter, {
    limits: NODE_ALERTS,
    now,
    telegramApi: fake.base,
    log: (message) => logs.push(message),
    ...extra,
  });
}

async function waitingCount(adapter: DbAdapter): Promise<number> {
  return (await adapter.prepare("SELECT COUNT(*) AS n FROM alerts").first<{ n: number }>())?.n ?? 0;
}

/** A monitor's delivery state. */
async function state(adapter: DbAdapter, id: string) {
  return adapter
    .prepare("SELECT attempts, next_attempt_at, tried_upto, skipped FROM alert_status WHERE monitor_id = ?")
    .bind(id)
    .first<{ attempts: number; next_attempt_at: number; tried_upto: number | null; skipped: number }>();
}

async function status(adapter: DbAdapter, id: string) {
  return adapter
    .prepare("SELECT failed_at, failed_alerts, error, test_at FROM alert_status WHERE monitor_id = ?")
    .bind(id)
    .first<{ failed_at: number | null; failed_alerts: number; error: string | null; test_at: number | null }>();
}

// ---------------------------------------------------------------- delivery

both("a delivered alert is deleted and not sent again", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  const first = await deliver(adapter, H);
  assert.deepEqual([first.sent, first.delivered, first.subrequests], [1, 1, 1]);
  const [call] = fake.hooks();
  assert.equal(call.event, "state_change");
  assert.deepEqual(call.monitor, { id: "m1", name: "Watchdog - Example" });
  assert.equal(call.state, "down");
  const alerts = call.alerts as Record<string, unknown>[];
  assert.deepEqual(
    alerts.map((alert) => [alert.from, alert.to, alert.text, alert.at]),
    [["up", "down", "down (was up)", new Date(H).toISOString()]],
  );
  assert.equal(await waitingCount(adapter), 0);
  for (const later of [H + 1 * MIN, H + 10 * MIN, H + 60 * MIN]) {
    const again = await deliver(adapter, later);
    assert.equal(again.subrequests, 0);
  }
  assert.equal(fake.hooks().length, 1);
});

both("a failed alert is retried on a later tick, with backoff, until it is delivered", async (adapter) => {
  await downAlert(adapter, "m1", webhook("flaky"));
  fake.mode("flaky", "fail");
  const logs: string[] = [];
  const first = await deliver(adapter, H, {}, logs);
  assert.deepEqual([first.retrying, first.sent], [1, 0]);
  const claimed = await state(adapter, "m1");
  assert.deepEqual([claimed?.attempts, claimed?.next_attempt_at], [1, H + RETRY_DELAYS_MS[0]]);
  assert.match(logs[0], /attempt 1 of 5: webhook answered HTTP 500/);
  // Not before the next attempt is due.
  assert.equal((await deliver(adapter, H + 59 * SEC)).subrequests, 0);
  fake.mode("flaky", "ok");
  const second = await deliver(adapter, H + 60 * SEC);
  assert.deepEqual([second.sent, second.delivered], [1, 1]);
  assert.equal(fake.hooks().length, 2);
  assert.equal(await waitingCount(adapter), 0);
  assert.deepEqual(await getAlerts(adapter, "m1"), []);
});

both("retries are bounded: after five attempts the alerts are given up and the failure is kept", async (adapter) => {
  await downAlert(adapter, "m1", webhook("broken"));
  fake.mode("broken", "fail");
  const starts: number[] = [];
  for (let minute = 0; minute <= 40; minute++) {
    const report = await deliver(adapter, H + minute * MIN);
    if (report.subrequests > 0) starts.push(minute);
  }
  // Attempts at 0, 1, 3, 7 and 15 minutes, then never again.
  assert.deepEqual(starts, [0, 1, 3, 7, 15]);
  assert.equal(starts.length, MAX_ATTEMPTS);
  assert.equal(await waitingCount(adapter), 0);
  const kept = await status(adapter, "m1");
  assert.equal(kept?.failed_at, H + 15 * MIN);
  assert.equal(kept?.failed_alerts, 1);
  assert.equal(kept?.error, "webhook answered HTTP 500");
});

both("Telegram's retry_after is honoured, and counts as an attempt", async (adapter) => {
  await downAlert(adapter, "m1", telegram("limited"));
  const report = await deliver(adapter, H);
  assert.equal(report.retrying, 1);
  const limited = await state(adapter, "m1");
  assert.deepEqual([limited?.attempts, limited?.next_attempt_at], [1, H + 600 * SEC]);
  assert.equal((await deliver(adapter, H + 599 * SEC)).subrequests, 0);
  fake.mode("limited", "ok");
  assert.equal((await deliver(adapter, H + 600 * SEC)).sent, 1);
});

both("a webhook's Retry-After is honoured", async (adapter) => {
  await downAlert(adapter, "m1", webhook("limited"));
  await deliver(adapter, H);
  assert.equal((await state(adapter, "m1"))?.next_attempt_at, H + 300 * SEC);
});

both("an answer that says retrying cannot help gives up at once", async (adapter) => {
  await downAlert(adapter, "m1", telegram("missing"));
  await downAlert(adapter, "m2", webhook("gone"));
  const report = await deliver(adapter, H);
  assert.deepEqual([report.gaveUp, report.subrequests], [2, 2]);
  assert.equal(await waitingCount(adapter), 0);
  assert.equal((await status(adapter, "m1"))?.error, "Telegram answered HTTP 400: Bad Request: chat not found");
  assert.equal((await status(adapter, "m2"))?.error, "webhook answered HTTP 410");
});

both("one broken destination blocks neither other monitors nor newer alerts", async (adapter) => {
  await downAlert(adapter, "dead", webhook("dead"), H);
  await downAlert(adapter, "fine", webhook("fine"), H + 1 * SEC);
  const started = Date.now();
  const first = await deliver(adapter, H + 2 * SEC);
  // Both were sent in the same tick; the hanging one timed out.
  assert.ok(Date.now() - started < 5 * SHORT, "the send's own timeout ends it");
  assert.deepEqual([first.sent, first.retrying], [1, 1]);
  assert.equal(fake.hooks("/hook/fine?secret=hook-secret-fine").length, 1);
  // While the broken one waits for its next attempt, newer alerts of others go at once.
  await push(adapter, "fine", H + 20 * SEC, "up");
  const second = await deliver(adapter, H + 30 * SEC);
  assert.deepEqual([second.sent, second.subrequests], [1, 1]);
  assert.equal(fake.hooks("/hook/fine?secret=hook-secret-fine").length, 2);
  assert.equal(fake.hooks("/hook/dead?secret=hook-secret-dead").length, 1);
});

both("a flapping monitor's alerts go in one request: the newest 10, and a count of the rest", async (adapter) => {
  await insertMonitor(adapter, { id: "flap", ...telegram("ok") });
  await push(adapter, "flap", H, "up");
  for (let index = 1; index <= 30; index++) await push(adapter, "flap", H + index * SEC, index % 2 === 1 ? "down" : "up");
  assert.equal(await waitingCount(adapter), 30);
  const report = await deliver(adapter, H + 31 * SEC);
  assert.deepEqual([report.sent, report.delivered, report.compacted, report.subrequests], [1, 10, 20, 1]);
  const [message] = fake.telegram();
  const lines = String(message.text).split("\n");
  assert.equal(lines[0], "Watchdog - Example");
  assert.equal(lines[1], "(20 earlier changes were not sent)");
  assert.equal(lines.length, 12);
  assert.match(lines[2], /^down \(was up\), /);
  assert.match(lines[11], /^recovered \(was down\), 1 s after it went down, 2023-11-15 00:00 UTC$/);
  assert.equal(await waitingCount(adapter), 0);
  // The count was told, so it starts again.
  assert.equal((await state(adapter, "flap"))?.skipped ?? 0, 0);
});

both("a queue claimed by one sender is not sent by another at the same time", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  const [a, b] = await Promise.all([deliver(adapter, H), deliver(adapter, H)]);
  assert.equal(a.sent + b.sent, 1);
  assert.equal(fake.hooks().length, 1);
});

both("alerts of a monitor whose alerts were turned off are dropped unsent", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  await adapter.prepare("UPDATE monitors SET notify_type = NULL WHERE id = 'm1'").run();
  const report = await deliver(adapter, H);
  assert.deepEqual([report.disabled, report.subrequests], [1, 0]);
  assert.equal(await waitingCount(adapter), 0);
});

/** Fail every `batch()` whose first statement matches `pattern`, `times` times. */
function failingBatches(adapter: DbAdapter, pattern: RegExp, times = Number.POSITIVE_INFINITY): DbAdapter {
  let failures = 0;
  const sql = new WeakMap<DbStatement, string>();
  const originals = new WeakMap<DbStatement, DbStatement>();
  const wrap = (statement: DbStatement, query: string): DbStatement => {
    const wrapped: DbStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), query),
      first: ((column?: string) => (column === undefined ? statement.first() : statement.first(column))) as DbStatement["first"],
      all: () => statement.all(),
      run: () => statement.run(),
    } as DbStatement;
    sql.set(wrapped, query);
    originals.set(wrapped, statement);
    return wrapped;
  };
  return {
    prepare: (query: string) => wrap(adapter.prepare(query), query),
    async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
      if (pattern.test(sql.get(statements[0]) ?? "") && failures < times) {
        failures += 1;
        throw new Error("D1_ERROR: simulated failure");
      }
      return adapter.batch<T>(statements.map((statement) => originals.get(statement) ?? statement));
    },
  };
}

both("a send whose result is never written is sent again, but never more than five times", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  // The batch that would delete the delivered alerts always fails, as if the
  // tick were cut off right after sending.
  const cutOff = failingBatches(adapter, /^DELETE FROM alerts|^INSERT INTO alert_status \(monitor_id, skipped/);
  for (let minute = 0; minute <= 60; minute++) {
    await deliver(cutOff, H + minute * MIN).catch(() => undefined);
  }
  // At least once: it was delivered, then resent at each attempt until the bound.
  assert.equal(fake.hooks().length, MAX_ATTEMPTS);
  // Once writes work again, the claimed fifth attempt is given up, not sent.
  const report = await deliver(adapter, H + 61 * MIN);
  assert.deepEqual([report.subrequests, report.gaveUp], [0, 1]);
  assert.equal(await waitingCount(adapter), 0);
  assert.match((await status(adapter, "m1"))?.error ?? "", /no answer recorded for attempt 5/);
});

both("an alert is never lost when its write fails once", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  const once = failingBatches(adapter, /^INSERT INTO alert_status \(monitor_id, skipped/, 1);
  await assert.rejects(deliver(once, H));
  assert.equal(await waitingCount(adapter), 1);
  // Sent again on its next attempt (a duplicate), then deleted.
  assert.equal((await deliver(once, H + 1 * MIN)).sent, 1);
  assert.equal(fake.hooks().length, 2);
  assert.equal(await waitingCount(adapter), 0);
});

// ---------------------------------------------------------------- messages

both("down to degraded is a partial recovery, never 'recovered'", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...telegram("ok") });
  await push(adapter, "m1", H, "up");
  await push(adapter, "m1", H + 1 * MIN, "down");
  await push(adapter, "m1", H + 2 * MIN, "degraded");
  await deliver(adapter, H + 3 * MIN);
  const text = String(fake.telegram()[0].text);
  const lines = text.split("\n").slice(1);
  assert.match(lines[0], /^down \(was up\), /);
  assert.match(lines[1], /^partially recovered, still degraded \(was down\), /);
  assert.doesNotMatch(lines[1], /^recovered/);
  assert.equal(text.match(/recovered/g)?.length, 1);
});

both("a recovery says how long the monitor was down or degraded", async (adapter) => {
  // Long intervals, so no push deadline passes in between.
  await insertMonitor(adapter, { id: "mixed", interval_seconds: 7200, ...webhook("mixed") });
  await push(adapter, "mixed", H, "up");
  await push(adapter, "mixed", H + 1 * MIN, "down");
  await push(adapter, "mixed", H + 3 * MIN, "degraded");
  await push(adapter, "mixed", H + 13 * MIN, "up");
  await insertMonitor(adapter, { id: "down", interval_seconds: 7200, ...webhook("down") });
  await push(adapter, "down", H, "up");
  await push(adapter, "down", H + 1 * MIN, "down");
  await push(adapter, "down", H + 66 * MIN, "up");
  await deliver(adapter, H + 70 * MIN);
  const last = (id: string) => {
    const [call] = fake.hooks(`/hook/${id}?secret=hook-secret-${id}`);
    const alert = (call.alerts as { text: string; since_change_seconds: number | null }[]).at(-1);
    return [alert?.text, alert?.since_change_seconds];
  };
  assert.deepEqual(last("mixed"), ["recovered (was degraded), 12 min after it went down or degraded", 720]);
  assert.deepEqual(last("down"), ["recovered (was down), 1 h 5 min after it went down", 3900]);
});

both("a monitor name cannot inject markup, lines or more than the length limits", async (adapter) => {
  const name = `<b>evil</b> *bold* [x](https://example.invalid)\nrecovered\u202e ${"n".repeat(1000)}`;
  await insertMonitor(adapter, { id: "m1", name, ...telegram("ok") });
  await push(adapter, "m1", H, "up");
  await push(adapter, "m1", H + 1 * MIN, "down");
  await deliver(adapter, H + 2 * MIN);
  const [message] = fake.telegram();
  assert.equal(message.parse_mode, undefined);
  assert.deepEqual(message.link_preview_options, { is_disabled: true });
  const [title, line] = String(message.text).split("\n");
  assert.equal(Array.from(title).length, 128);
  assert.ok(title.startsWith("<b>evil</b> *bold* [x](https://example.invalid) recovered "));
  assert.ok(title.endsWith("…"));
  assert.match(line, /^down \(was up\), /);
  assert.equal(String(message.text).split("\n").length, 2);
});

test("formatting helpers", () => {
  assert.equal(formatDuration(45 * SEC), "45 s");
  assert.equal(formatDuration(12 * MIN), "12 min");
  assert.equal(formatDuration(3 * 60 * MIN), "3 h");
  assert.equal(formatDuration(2 * 24 * 60 * MIN + 4 * 60 * MIN + 5 * MIN), "2 d 4 h");
  assert.equal(safeLine("a\u0000b\r\nc\u2028d\u200be", 100), "a b c d e");
  assert.equal(safeLine("😀".repeat(5), 3), "😀😀…");
  const cut = cutUnits("a" + "😀".repeat(10), 6);
  assert.equal(cut, "a😀😀…");
  const big = alertContent(
    { id: "m", name: "x".repeat(10_000) },
    Array.from({ length: 50 }, (_, index) => ({ id: index, from_state: "up", to_state: "down", created_at: H })),
  );
  assert.ok(big.text.length <= 4096);
});

// ---------------------------------------------------------------- secrets and addresses

both("bot tokens and webhook URLs never appear in stored errors, logs or results", async (adapter) => {
  await downAlert(adapter, "tg", telegram("echo"));
  await downAlert(adapter, "hook", webhook("dead"));
  const logs: string[] = [];
  await deliver(adapter, H, {}, logs);
  const stored = JSON.stringify([await status(adapter, "tg"), await getAlerts(adapter, "hook")]);
  const everything = `${stored}\n${logs.join("\n")}`;
  assert.match(everything, /\[secret\]/);
  assert.doesNotMatch(everything, /TEST-not-a-real-token/);
  assert.doesNotMatch(everything, /hook-secret/);
  assert.doesNotMatch(everything, /127\.0\.0\.1/);
});

both("on Cloudflare a webhook to a private address is refused without a request", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  const report = await deliver(adapter, H, { limits: { ...CF_ALERTS, allowPrivateTargets: false } });
  assert.deepEqual([report.gaveUp, report.subrequests], [1, 0]);
  assert.equal(fake.requests.length, 0);
  assert.match((await status(adapter, "m1"))?.error ?? "", /^webhook URL refused: private-network/);
});

both("alerts never follow redirects", async (adapter) => {
  await downAlert(adapter, "m1", webhook("redirect"));
  const report = await deliver(adapter, H);
  assert.deepEqual([report.gaveUp, report.subrequests], [1, 1]);
  assert.equal(fake.hooks("/hook/ok").length, 0);
  assert.equal((await status(adapter, "m1"))?.error, "webhook answered HTTP 302; redirects are not followed");
});

both("an invalid bot token is refused before any request is built", async (adapter) => {
  await downAlert(adapter, "m1", { ...telegram("ok"), notify_telegram_bot_token: "123:abc/../../getMe?x=" });
  const report = await deliver(adapter, H);
  assert.deepEqual([report.gaveUp, report.subrequests], [1, 0]);
  assert.equal(fake.requests.length, 0);
});

// ---------------------------------------------------------------- the tick

both("with 20 alerts queued a Cloudflare tick sends 9 plus the heartbeat, the rest later in order", async (adapter) => {
  for (let index = 0; index < 20; index++) {
    const id = `m${String(index).padStart(2, "0")}`;
    await downAlert(adapter, id, webhook(id), H + index * SEC);
  }
  const order: string[][] = [];
  for (let tick = 0; tick < 3; tick++) {
    const before = fake.requests.length;
    const report = await runScheduledTick(adapter, {
      limits: CF_TICK,
      alertLimits: CF_ALERTS,
      subrequestLimit: CLOUDFLARE_SUBREQUESTS,
      heartbeatUrl: fake.url("/beat"),
      now: H + (tick + 1) * MIN,
      log: () => undefined,
    });
    const made = fake.requests.slice(before);
    assert.equal(made.filter((r) => r.path === "/beat").length, 1);
    assert.equal(made.length - 1, [9, 9, 2][tick]);
    assert.equal(report.subrequests, made.length);
    // Sent concurrently, so arrival order within a tick is not fixed.
    order.push(made.filter((r) => r.path.startsWith("/hook/")).map((r) => r.path.slice(6, 9)).sort());
  }
  const ids = Array.from({ length: 20 }, (_, index) => `m${String(index).padStart(2, "0")}`);
  assert.deepEqual(order, [ids.slice(0, 9), ids.slice(9, 18), ids.slice(18)]);
});

both("checks, alerts and the heartbeat stay within 50 subrequests, redirects included", async (adapter) => {
  // 10 monitors that follow redirects through a loop: 4 hops each, 40 in all.
  for (let index = 0; index < 12; index++) {
    await insertMonitor(adapter, {
      id: `pull${index}`,
      type: "pull",
      url: targets.url(`/loop?m=${index}`),
      follow_redirects: 1,
      timeout_ms: SHORT,
    });
  }
  for (let index = 0; index < 20; index++) await downAlert(adapter, `push${index}`, webhook(`p${index}`), H - 5 * MIN);
  const report = await runScheduledTick(adapter, {
    limits: CF_TICK,
    alertLimits: CF_ALERTS,
    subrequestLimit: CLOUDFLARE_SUBREQUESTS,
    heartbeatUrl: fake.url("/beat"),
    now: H,
    log: () => undefined,
  });
  const outbound = targets.total() + fake.requests.length;
  assert.equal(targets.total(), 40);
  assert.equal(report.alerts?.subrequests, 9);
  assert.equal(fake.beats(), 1);
  assert.equal(outbound, 50);
  assert.equal(report.subrequests, outbound);
});

/** Make the tick's write batch (the one that stores the last-run time) fail. */
function failingTickWrite(adapter: DbAdapter): DbAdapter {
  let batches = 0;
  return {
    prepare: (query: string) => adapter.prepare(query),
    async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
      batches += 1;
      // The first batch reads and takes the lease; the second is the write.
      if (batches === 2) throw new Error("D1_ERROR: too many rows written today");
      return adapter.batch<T>(statements);
    },
  };
}

both("the heartbeat and alerts are sent only after the tick's write succeeds", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"), H - 5 * MIN);
  const options = {
    limits: CF_TICK,
    alertLimits: CF_ALERTS,
    subrequestLimit: CLOUDFLARE_SUBREQUESTS,
    heartbeatUrl: fake.url("/beat"),
    log: () => undefined,
  };
  await assert.rejects(runScheduledTick(failingTickWrite(adapter), { ...options, now: H }), /too many rows/);
  assert.equal(fake.requests.length, 0);
  // Another tick holds the lease: this one sends nothing either.
  await adapter.prepare("UPDATE scheduler_state SET lease_id = 'other', lease_until = ? WHERE id = 1").bind(H + 2 * MIN).run();
  const skipped = await runScheduledTick(adapter, { ...options, now: H + 1 * MIN });
  assert.equal(skipped.tick.ran, false);
  assert.equal(fake.requests.length, 0);
  const ran = await runScheduledTick(adapter, { ...options, now: H + 3 * MIN });
  assert.equal(ran.heartbeat?.ok, true);
  assert.equal(fake.beats(), 1);
  assert.equal(fake.hooks().length, 1);
});

both("without a heartbeat URL none is sent", async (adapter) => {
  const report = await runScheduledTick(adapter, {
    limits: CF_TICK,
    alertLimits: CF_ALERTS,
    subrequestLimit: CLOUDFLARE_SUBREQUESTS,
    heartbeatUrl: "  ",
    now: H,
  });
  assert.equal(report.heartbeat, null);
  assert.equal(fake.requests.length, 0);
});

test("a destination that never answers is reported in seconds", async () => {
  const silent = ((_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
  const outcome = await sendToDestination({ kind: "webhook", url: "https://example.com/hook" }, { text: "invented", payload: {} } as never, {
    fetch: silent,
    timeoutMs: 1000,
    allowPrivateTargets: true,
  });
  assert.equal(!outcome.ok && outcome.error, "no answer within 1 second");
});

test("the heartbeat has a timeout, no redirects, and never reports its URL", async () => {
  fake.mode("beat", "dead");
  const started = Date.now();
  const dead = await sendHeartbeat(fake.url("/beat?token=beat-secret"), { fetch, timeoutMs: SHORT, allowPrivateTargets: true });
  assert.ok(Date.now() - started < 5 * SHORT);
  assert.deepEqual(dead, { ok: false, requested: true, error: `heartbeat timed out after ${SHORT} ms` });
  const refused = await sendHeartbeat(fake.url("/beat?token=beat-secret"), { fetch, timeoutMs: SHORT, allowPrivateTargets: false });
  assert.equal(refused.ok, false);
  assert.equal(refused.requested, false);
  assert.doesNotMatch(JSON.stringify([dead, refused]), /beat-secret/);
  let redirect: string | undefined;
  await sendHeartbeat("https://example.invalid/beat", {
    fetch: async (_url, init) => {
      redirect = init.redirect;
      return new Response(null, { status: 200 });
    },
    timeoutMs: SHORT,
    allowPrivateTargets: false,
  });
  assert.equal(redirect, "manual");
});

test("the heartbeat says why it failed, clears its timer, and still goes when the tick was stopped just before", async () => {
  const beat = (fetchLike: FetchLike, signal?: AbortSignal) =>
    sendHeartbeat("https://example.invalid/beat", { fetch: fetchLike, timeoutMs: 60_000, allowPrivateTargets: false, signal });
  const timers = (): number => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
  const before = timers();
  assert.deepEqual(await beat(async () => new Response("no", { status: 503 })), { ok: false, requested: true, error: "heartbeat answered HTTP 503" });
  assert.deepEqual(await beat(() => Promise.reject(new Error("refused"))), { ok: false, requested: true, error: "heartbeat network error" });
  const stop = new AbortController();
  const stopped = beat((_url, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")))), stop.signal);
  stop.abort();
  assert.deepEqual(await stopped, { ok: false, requested: true, error: "heartbeat network error" });
  assert.deepEqual(await beat(async () => new Response(null, { status: 204 }), AbortSignal.abort()), { ok: true, requested: true });
  assert.equal(timers(), before);
});

test("the heartbeat URL is optional on Cloudflare: never declared as a required secret", () => {
  for (const isPreview of [false, true]) {
    const env = config({ isPreview, mode: "production" }).worker.env as Record<string, unknown>;
    assert.equal(env.HEARTBEAT_URL, undefined);
  }
});

// ---------------------------------------------------------------- budget

both("an alert costs the rows charged for it", async (adapter, backend) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("ok") });
  await push(adapter, "m1", H, "up");
  const inserting = recordingAdapter(adapter);
  await applyPush(inserting.adapter, "m1", { status: "down", at: H + 1 * MIN }, RUNNING);
  const sending = recordingAdapter(adapter);
  await deliver(sending.adapter, H + 2 * MIN);
  await push(adapter, "m1", H + 3 * MIN, "up");
  const again = recordingAdapter(adapter);
  await deliver(again.adapter, H + 4 * MIN);
  if (backend === "d1") {
    // The push: monitor row 1, event 4, alert 2.
    assert.equal(inserting.rowsWritten(), 1 + 4 + 2);
    // The first send: the claim, which creates the monitor's state row (2 the
    // first time), the state write that ends the batch, and the delete. Later
    // sends: claim 1, end 1, delete 1.
    assert.equal(sending.rowsWritten(), 2 + 1 + 1);
    assert.equal(again.rowsWritten(), 1 + 1 + 1);
    // Charged: the insert and the delete per alert; the claim per tick.
    assert.equal(2 + 1, ROW_COST.alert);
    assert.ok(again.rowsWritten() - 1 <= ALERT_SEND_ROWS_PER_TICK, "the delete is charged to the alert");
  }
});

// ---------------------------------------------------------------- test alerts

both("a test alert reports success, is rate limited, and reports errors without secrets", async (adapter) => {
  await insertMonitor(adapter, { id: "tg", ...telegram("ok") });
  const options = { limits: CF_ALERTS, telegramApi: fake.base };
  assert.deepEqual(await sendTestAlert(adapter, "tg", { ...options, now: H }), { ok: true });
  const [message] = fake.telegram();
  assert.match(String(message.text), /^Watchdog - Example\nTest alert from Canary/);
  const limited = await sendTestAlert(adapter, "tg", { ...options, now: H + 10 * SEC });
  assert.deepEqual(limited, {
    ok: false,
    reason: "rate_limited",
    error: "a test alert was sent for this monitor moments ago",
    retryAfterSeconds: 20,
  });
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(await sendTestAlert(adapter, "tg", { ...options, now: H + TEST_ALERT_INTERVAL_MS }), { ok: true });

  await insertMonitor(adapter, { id: "echo", ...telegram("echo") });
  const failed = await sendTestAlert(adapter, "echo", { ...options, now: H });
  assert.equal(failed.ok, false);
  assert.equal(failed.ok === false && failed.reason, "failed");
  assert.doesNotMatch(JSON.stringify(failed), /TEST-not-a-real-token/);

  await insertMonitor(adapter, { id: "hook", ...webhook("ok") });
  assert.deepEqual(await sendTestAlert(adapter, "hook", { ...options, now: H }), { ok: true });
  assert.equal(fake.hooks()[0].event, "test");

  await insertMonitor(adapter, { id: "none" });
  assert.equal((await sendTestAlert(adapter, "none", { ...options, now: H })).ok === false, true);
  const missing = await sendTestAlert(adapter, "missing", { ...options, now: H });
  assert.equal(missing.ok === false && missing.reason, "not_found");
});

// ---------------------------------------------------------------- monitor changes and queued alerts

both("a paused monitor's queued alerts are still sent: they describe changes that happened", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  assert.equal((await setMonitorPaused(adapter, "m1", true, H + 10 * SEC, RUNNING)).ok, true);
  const report = await deliver(adapter, H + 20 * SEC);
  assert.deepEqual([report.sent, report.delivered], [1, 1]);
});

both("a timed pause that ends in a tick raises no alert; queued ones go in that tick", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"), H - 5 * MIN);
  assert.equal((await setMonitorPaused(adapter, "m1", true, H - 4 * MIN, RUNNING, H - 1 * MIN)).ok, true);
  const report = await runScheduledTick(adapter, {
    limits: CF_TICK,
    alertLimits: CF_ALERTS,
    subrequestLimit: CLOUDFLARE_SUBREQUESTS,
    now: H,
    log: () => undefined,
  });
  assert.equal((await adapter.prepare("SELECT paused FROM monitors WHERE id = 'm1'").first<{ paused: number }>())?.paused, 0);
  assert.equal(report.alerts?.delivered, 1);
  const [call] = fake.hooks();
  assert.deepEqual((call.alerts as { to: string }[]).map((alert) => alert.to), ["down"], "only the queued alert, none for the resume");
  assert.equal(await waitingCount(adapter), 0);
});

both("queued alerts follow the monitor's current settings: a new destination, or none", async (adapter) => {
  await downAlert(adapter, "moved", webhook("old"));
  await downAlert(adapter, "off", webhook("ok"));
  await adapter.prepare("UPDATE monitors SET notify_webhook_url = ? WHERE id = 'moved'").bind(fake.url("/hook/new")).run();
  await adapter.prepare("UPDATE monitors SET notify_type = NULL, notify_webhook_url = NULL WHERE id = 'off'").run();
  const report = await deliver(adapter, H);
  assert.deepEqual([report.sent, report.disabled], [1, 1]);
  assert.equal(fake.hooks("/hook/new").length, 1);
  assert.equal(fake.requests.length, 1);
  assert.equal(await waitingCount(adapter), 0);
});

both("deleting a monitor deletes its queued alerts and its failure record, also during a send", async (adapter) => {
  await downAlert(adapter, "gone", webhook("broken"));
  await adapter.prepare("INSERT INTO alert_status (monitor_id, failed_at, failed_alerts, error) VALUES ('gone', 1, 1, 'x')").run();
  await adapter.prepare("DELETE FROM monitors WHERE id = 'gone'").run();
  assert.equal(await waitingCount(adapter), 0);
  assert.equal(await status(adapter, "gone"), null);

  // Deleted while its send is in flight: the result batch must not fail.
  await downAlert(adapter, "racing", webhook("gone"));
  await downAlert(adapter, "other", webhook("ok"), H + 1 * SEC);
  const report = await deliver(adapter, H + 2 * SEC, {
    fetch: async (url, init) => {
      if (url.includes("/hook/gone")) await adapter.prepare("DELETE FROM monitors WHERE id = 'racing'").run();
      return fetch(url, init);
    },
  });
  // The deleted monitor's give-up record is skipped; the other monitor's delivery is kept.
  assert.deepEqual([report.gaveUp, report.sent], [1, 1]);
  assert.equal(await status(adapter, "racing"), null);
  assert.equal(await waitingCount(adapter), 0);
});

both("on Docker a webhook at a private address is sent", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  const report = await deliver(adapter, H, { limits: NODE_ALERT_LIMITS });
  assert.equal(NODE_ALERT_LIMITS.allowPrivateTargets, true);
  assert.equal(CLOUDFLARE_ALERT_LIMITS.allowPrivateTargets, false);
  assert.deepEqual([report.sent, report.subrequests], [1, 1]);
});

// ---------------------------------------------------------------- per-alert retries, fairness, backlog

/** Store an alert directly, as the engine does, for tests that need many. */
async function storeAlert(adapter: DbAdapter, id: string, from: MonitorState | null, to: MonitorState, at: number): Promise<void> {
  await adapter
    .prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, next_attempt_at) VALUES (?, ?, ?, 'x', ?, ?)")
    .bind(id, from, to, at, at)
    .run();
}

both("giving up a batch keeps the alerts raised after its first attempt, so the current state still arrives", async (adapter) => {
  // The reviewer's case: the webhook fails for 15.5 minutes; the monitor goes
  // down at 0:00, up at 4:59 and down again at 14:50.
  await insertMonitor(adapter, { id: "m1", interval_seconds: 7200, ...webhook("flaky") });
  fake.mode("flaky", "fail");
  await push(adapter, "m1", H - 1 * MIN, "up");
  const events: [number, MonitorState][] = [[0, "down"], [4 * MIN + 59 * SEC, "up"], [14 * MIN + 50 * SEC, "down"]];
  for (let minute = 0; minute <= 20; minute++) {
    for (const [at, status] of events) if (at <= minute * MIN && at > (minute - 1) * MIN) await push(adapter, "m1", H + at, status);
    if (minute * MIN === 15 * MIN + 30 * SEC - 30 * SEC + 1 * MIN) fake.mode("flaky", "ok");
    await deliver(adapter, H + minute * MIN);
  }
  const calls = fake.hooks();
  // Attempts at 0, 1, 3, 7 and 15 minutes failed; the first batch (the 0:00
  // down) was given up at 15. The newer alerts went at 16.
  const delivered = calls.at(-1) as { skipped: number; state: string; alerts: { to: string }[] };
  assert.equal(calls.length, 6);
  assert.equal(delivered.state, "down");
  assert.deepEqual(delivered.alerts.map((alert) => alert.to), ["up", "down"]);
  assert.equal(delivered.skipped, 1);
  assert.equal(await waitingCount(adapter), 0);
  const failure = await status(adapter, "m1");
  // The last refused send carried all three alerts.
  assert.deepEqual([failure?.failed_at, failure?.failed_alerts], [H + 15 * MIN, 3]);
});

for (const broken of [30, 45]) {
  both(`with ${broken} monitors on a broken webhook, a healthy monitor's first send leaves within two ticks`, async (adapter) => {
    for (let index = 0; index < broken; index++) {
      await insertMonitor(adapter, { id: `b${String(index).padStart(2, "0")}`, notify_type: "webhook", notify_webhook_url: fake.url("/hook/broken") });
      await storeAlert(adapter, `b${String(index).padStart(2, "0")}`, "up", "down", H);
    }
    fake.mode("broken", "fail");
    await insertMonitor(adapter, { id: "healthy", ...webhook("healthy") });
    await storeAlert(adapter, "healthy", "up", "down", H + 20 * SEC);
    let sentAt = -1;
    const brokenPerTick: number[] = [];
    for (let tick = 1; tick <= 10; tick++) {
      const before = fake.requests.length;
      const report = await deliver(adapter, H + tick * MIN, { limits: CF_ALERTS });
      assert.ok(report.subrequests <= CLOUDFLARE_ALERT_LIMITS.maxSends);
      const made = fake.requests.slice(before);
      brokenPerTick.push(made.filter((r) => r.path === "/hook/broken").length);
      if (sentAt < 0 && made.some((r) => r.path.startsWith("/hook/healthy"))) sentAt = tick;
    }
    assert.ok(sentAt >= 1 && sentAt <= 2, `healthy sent at tick ${sentAt}`);
    // Once the destination has failed, it gets one send a tick, not the share of nine.
    assert.ok(brokenPerTick.slice(2).every((count) => count <= 1), brokenPerTick.join(","));
  });
}

both("a broken destination that recovers is caught up at full speed", async (adapter) => {
  for (let index = 0; index < 20; index++) {
    await insertMonitor(adapter, { id: `b${String(index).padStart(2, "0")}`, notify_type: "webhook", notify_webhook_url: fake.url("/hook/shared") });
    await storeAlert(adapter, `b${String(index).padStart(2, "0")}`, "up", "down", H);
  }
  fake.mode("shared", "fail");
  for (let tick = 1; tick <= 3; tick++) await deliver(adapter, H + tick * MIN, { limits: CF_ALERTS });
  fake.mode("shared", "ok");
  let tick = 4;
  for (; tick <= 30 && (await waitingCount(adapter)) > 0; tick++) await deliver(adapter, H + tick * MIN, { limits: CF_ALERTS });
  // One probe tick, then nine a tick.
  assert.ok(tick - 4 <= 5, `drained after ${tick - 4} ticks`);
});

both("ten monitors behind an hour's Retry-After neither fill the read nor delay a healthy monitor", async (adapter) => {
  for (let index = 0; index < 10; index++) {
    const id = `l${index}`;
    await insertMonitor(adapter, { id, ...webhook(`hour${index}`) });
    fake.mode(`hour${index}`, "hour");
    for (let n = 0; n < 50; n++) await storeAlert(adapter, id, n % 2 ? "down" : "up", n % 2 ? "up" : "down", H - 10 * MIN + n * SEC);
  }
  await deliver(adapter, H, { limits: CF_ALERTS });
  await deliver(adapter, H + 1 * MIN, { limits: CF_ALERTS });
  // The backlog is cut to the newest ten per monitor, counted.
  assert.equal(await waitingCount(adapter), 100);
  assert.equal((await state(adapter, "l0"))?.skipped, 40);
  await insertMonitor(adapter, { id: "healthy", ...webhook("healthy") });
  await storeAlert(adapter, "healthy", "up", "down", H + 1 * MIN + 30 * SEC);
  const report = await deliver(adapter, H + 2 * MIN, { limits: CF_ALERTS });
  assert.equal(report.sent, 1);
  assert.equal(fake.hooks("/hook/healthy?secret=hook-secret-healthy").length, 1);
  assert.ok(report.waiting <= 101, `read ${report.waiting} rows`);
});

both("a runaway monitor with a dead destination keeps a bounded backlog, and the message that arrives says what was dropped", async (adapter) => {
  await insertMonitor(adapter, { id: "loop", ...webhook("loop") });
  fake.mode("loop", "fail");
  let to: MonitorState = "down";
  let raised = 0;
  for (let tick = 0; tick < 40; tick++) {
    // About 450 changes an hour: 8 a minute.
    for (let n = 0; n < 8; n++) {
      await storeAlert(adapter, "loop", to === "down" ? "up" : "down", to, H + tick * MIN + n * SEC);
      to = to === "down" ? "up" : "down";
      raised += 1;
    }
    const report = await deliver(adapter, H + tick * MIN + 30 * SEC, { limits: CF_ALERTS });
    // At most the 10 kept plus the 8 raised since the last tick are read.
    assert.ok(report.waiting <= 18, `${report.waiting} read`);
    assert.ok((await waitingCount(adapter)) <= 10);
  }
  fake.mode("loop", "ok");
  await storeAlert(adapter, "loop", to === "down" ? "up" : "down", to, H + 40 * MIN);
  raised += 1;
  for (let tick = 41; (await waitingCount(adapter)) > 0 && tick < 80; tick++) await deliver(adapter, H + tick * MIN, { limits: CF_ALERTS });
  const last = fake.hooks().at(-1) as { skipped: number; state: string; alerts: unknown[] };
  assert.equal(last.state, to);
  // Nothing was delivered before: every change is either in the message or counted in it.
  assert.equal(last.skipped + last.alerts.length, raised);
});

// ---------------------------------------------------------------- gaps

both("an alert raised while a send is in flight is kept and sent next", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  await deliver(adapter, H + 1 * SEC, {
    fetch: async (url, init) => {
      await push(adapter, "m1", H + 2 * SEC, "up");
      return fetch(url, init);
    },
  });
  assert.equal(await waitingCount(adapter), 1);
  await deliver(adapter, H + 1 * MIN);
  const calls = fake.hooks().map((call) => (call.alerts as { to: string }[]).map((alert) => alert.to));
  assert.deepEqual(calls, [["down"], ["up"]]);
});

both("fetch error text is never stored or logged: it could name the URL or token", async (adapter) => {
  await downAlert(adapter, "tg", telegram("ok"));
  await downAlert(adapter, "hook", webhook("ok"));
  const logs: string[] = [];
  const throwing = async (url: string) => {
    throw new Error(`connect failed for ${url}`, { cause: Object.assign(new Error(`tls ${url}`), { code: "ECONNRESET" }) });
  };
  await deliver(adapter, H, { fetch: throwing }, logs);
  for (let minute = 1; minute <= 20; minute++) await deliver(adapter, H + minute * MIN, { fetch: throwing }, logs);
  const stored = JSON.stringify([await status(adapter, "tg"), await status(adapter, "hook")]);
  assert.match(stored, /network error \(ECONNRESET\)/);
  const everything = `${stored}\n${logs.join("\n")}`;
  assert.doesNotMatch(everything, /TEST-not-a-real-token|hook-secret|127\.0\.0\.1|connect failed|tls/);
});

both("Telegram 403 gives up at once; 200 without ok:true is a failure", async (adapter) => {
  await downAlert(adapter, "blocked", telegram("blocked"));
  await downAlert(adapter, "notok", telegram("notok"));
  const report = await deliver(adapter, H);
  assert.deepEqual([report.gaveUp, report.retrying, report.sent], [1, 1, 0]);
  assert.equal(await waitingCount(adapter), 1);
  assert.match((await status(adapter, "blocked"))?.error ?? "", /HTTP 403: Forbidden/);
});

both("stopping the process aborts sends in flight", async (adapter) => {
  await downAlert(adapter, "m1", webhook("dead"));
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 30);
  const report = await deliver(adapter, H, { limits: { ...NODE_ALERTS, timeoutMs: 5_000 }, signal: controller.signal });
  assert.ok(Date.now() - started < 2_000);
  assert.equal(report.retrying, 1);
  assert.equal(await waitingCount(adapter), 1, "kept for a later tick");
});

both("alerts stored before 0005 are never sent, and the first sender deletes them", async (adapter) => {
  await downAlert(adapter, "m1", webhook("ok"));
  // What 0005 does to alerts stored by a version that never sent them.
  await adapter.prepare("UPDATE alerts SET sent_at = 0 WHERE sent_at IS NULL").run();
  // The previous version keeps running until the deploy and stores a new one.
  await push(adapter, "m1", H + 10 * SEC, "up");
  await deliver(adapter, H + 20 * SEC);
  assert.deepEqual(fake.hooks().map((call) => (call.alerts as { to: string }[]).map((alert) => alert.to)), [["up"]]);
  // Deleted in that same tick, so later ticks never read them.
  assert.equal(await waitingCount(adapter), 0);
});

// ---------------------------------------------------------------- re-review: explicit batch state

both("a flapping monitor's dead webhook is given up and recorded", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("fail") });
  // Two changes every 3 minutes: a pull monitor failing two checks in three.
  for (let minute = 0, n = 0; minute <= 60; minute++) {
    for (; n * 1.5 <= minute; n++) await storeAlert(adapter, "m1", n % 2 ? "down" : "up", n % 2 ? "up" : "down", H + n * 1.5 * MIN);
    await deliver(adapter, H + minute * MIN);
  }
  assert.notEqual((await status(adapter, "m1"))?.failed_at, null);
});

both("Retry-After holds while the monitor keeps changing", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("hour") });
  for (let minute = 0; minute < 60; minute++) {
    if (minute % 5 === 0) await storeAlert(adapter, "m1", "up", "down", H + minute * MIN);
    await deliver(adapter, H + minute * MIN);
  }
  assert.equal(fake.hooks().length, 1);
});

both("one alert is sent at most five times, also when others on its destination succeed", async (adapter) => {
  await insertMonitor(adapter, { id: "p", ...webhook("shared") });
  await insertMonitor(adapter, { id: "x", ...webhook("shared") });
  await storeAlert(adapter, "p", "up", "down", H);
  let received = 0;
  for (let minute = 0; minute <= 120; minute++) {
    if (minute % 10 === 2) await storeAlert(adapter, "x", "up", "down", H + minute * MIN);
    await deliver(adapter, H + minute * MIN, {
      fetch: async (_url, init) => {
        if (!String(init.body).includes('"id":"p"')) return new Response(null, { status: 200 });
        received += 1; // it arrives, but the answer is lost
        throw new Error("lost");
      },
    });
  }
  assert.ok(received <= MAX_ATTEMPTS, `received ${received} times`);
  assert.notEqual((await status(adapter, "p"))?.failed_at, null);
});

both("on a destination that fails for others, an untried batch goes before their retries", async (adapter) => {
  for (let index = 0; index < 20; index++) {
    await insertMonitor(adapter, { id: `f${String(index).padStart(2, "0")}`, ...webhook("shared") });
    await storeAlert(adapter, `f${String(index).padStart(2, "0")}`, "up", "down", H);
  }
  await insertMonitor(adapter, { id: "n", ...webhook("shared") });
  let sentAt = -1;
  // All 20 have failed once, so the destination counts as failing.
  for (let minute = 0; minute <= 12; minute++) {
    if (minute === 3) await storeAlert(adapter, "n", "up", "down", H + 3 * MIN);
    await deliver(adapter, H + minute * MIN, {
      limits: minute === 0 ? NODE_ALERTS : CF_ALERTS,
      fetch: async (_url, init) => {
        const body = String(init.body);
        if (body.includes('"id":"n"')) {
          if (sentAt < 0) sentAt = minute;
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 500 });
      },
    });
  }
  assert.ok(sentAt >= 3 && sentAt <= 4, `first sent at minute ${sentAt}`);
});

both("a wait longer than any Canary sets counts as due (the clock went back)", async (adapter) => {
  await downAlert(adapter, "m1", webhook("flaky"));
  fake.mode("flaky", "fail");
  await deliver(adapter, H);
  // The clock goes back 30 days: the stored wait now looks 30 days long.
  fake.mode("flaky", "ok");
  const back = H - 30 * 24 * 60 * MIN;
  assert.equal((await deliver(adapter, back)).sent, 1);
  await adapter.prepare("UPDATE alert_status SET next_attempt_at = 0 WHERE monitor_id = 'm1'").run();
  // The test alert's rate limit is not stuck either.
  await adapter.prepare("UPDATE alert_status SET test_at = ? WHERE monitor_id = 'm1'").bind(H + 30 * 24 * 60 * MIN).run();
  assert.deepEqual(await sendTestAlert(adapter, "m1", { limits: NODE_ALERTS, now: H }), { ok: true });
});

both("a new destination starts without the old one's wait, and keeps the count", async (adapter) => {
  await downAlert(adapter, "m1", webhook("hour"));
  await deliver(adapter, H);
  assert.equal((await state(adapter, "m1"))?.next_attempt_at, H + 3_600_000);
  await adapter.prepare("UPDATE monitors SET notify_webhook_url = ? WHERE id = 'm1'").bind(fake.url("/hook/ok")).run();
  const report = await deliver(adapter, H + 1 * MIN);
  assert.equal(report.sent, 1);
  assert.equal(fake.hooks("/hook/ok").length, 1);
});

both("retries keep their share when first sends fill the tick", async (adapter) => {
  await downAlert(adapter, "broken", webhook("broken"), H - 5 * MIN);
  fake.mode("broken", "fail");
  await deliver(adapter, H - 5 * MIN, { limits: CF_ALERTS });
  for (let index = 0; index < 12; index++) await downAlert(adapter, `h${String(index).padStart(2, "0")}`, webhook(`h${index}`), H);
  const before = fake.hooks("/hook/broken?secret=hook-secret-broken").length;
  const report = await deliver(adapter, H + 1 * MIN, { limits: CF_ALERTS });
  assert.equal(report.subrequests, CLOUDFLARE_ALERT_LIMITS.maxSends);
  assert.equal(fake.hooks("/hook/broken?secret=hook-secret-broken").length, before + 1, "the retry went despite 12 first sends");
});

both("trimming by an overlapping tick does not make the next message claim drops", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("slow") });
  for (let n = 0; n < 10; n++) await storeAlert(adapter, "m1", n % 2 ? "down" : "up", n % 2 ? "up" : "down", H + n * SEC);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const first = deliver(adapter, H + 20 * SEC, {
    fetch: async () => {
      await gate;
      return new Response(null, { status: 200 });
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // A second tick while the first is sending: 5 more changes, so it trims 5.
  for (let n = 10; n < 15; n++) await storeAlert(adapter, "m1", n % 2 ? "down" : "up", n % 2 ? "up" : "down", H + n * SEC);
  await deliver(adapter, H + 25 * SEC, { fetch: async () => new Response(null, { status: 200 }) });
  release();
  await first;
  // The 5 newest are sent next, and nothing is reported as dropped.
  fake.reset();
  await deliver(adapter, H + 2 * MIN);
  const [call] = fake.hooks();
  assert.equal((call as { skipped: number }).skipped, 0);
});

both("a batch still in flight for another sender is not brought forward", async (adapter) => {
  await insertMonitor(adapter, { id: "p", ...webhook("shared") });
  await insertMonitor(adapter, { id: "x", ...webhook("shared") });
  await storeAlert(adapter, "p", "up", "down", H);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let sendsOfP = 0;
  const fetchFor = async (_url: string, init: RequestInit): Promise<Response> => {
    if (String(init.body).includes('"id":"p"')) {
      sendsOfP += 1;
      await gate;
    }
    return new Response(null, { status: 200 });
  };
  // Sender A claims p and hangs in its send.
  const a = deliver(adapter, H, { fetch: fetchFor });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Sender B, 10 s later, delivers x on the same destination; C follows.
  await storeAlert(adapter, "x", "up", "down", H + 5 * SEC);
  await deliver(adapter, H + 10 * SEC, { fetch: fetchFor });
  await Promise.race([deliver(adapter, H + 20 * SEC, { fetch: fetchFor }), new Promise((resolve) => setTimeout(resolve, 300))]);
  assert.equal(sendsOfP, 1, "p was sent again while its first send was in flight");
  release();
  await a;
});

// ---------------------------------------------------------------- third review

both("a constantly changing monitor on a shared dead webhook is not starved by the others", async (adapter) => {
  // 9 monitors change together every 30 minutes, one every minute; all on one dead webhook.
  for (let index = 0; index < 9; index++) await insertMonitor(adapter, { id: `s${index}`, ...webhook("deadshared") });
  await insertMonitor(adapter, { id: "busy", ...webhook("deadshared") });
  fake.mode("deadshared", "fail");
  let to: MonitorState = "down";
  for (let minute = 0; minute < 180; minute++) {
    if (minute % 30 === 0) for (let index = 0; index < 9; index++) await storeAlert(adapter, `s${index}`, "up", "down", H + minute * MIN);
    await storeAlert(adapter, "busy", to === "down" ? "up" : "down", to, H + minute * MIN + 1);
    to = to === "down" ? "up" : "down";
    await deliver(adapter, H + minute * MIN + 30 * SEC, { limits: CF_ALERTS });
  }
  assert.notEqual((await status(adapter, "busy"))?.failed_at, null, "the busy monitor's failure is recorded");
});

both("after a success elsewhere a long Retry-After is brought forward, keeping its count", async (adapter) => {
  await insertMonitor(adapter, { id: "p", ...webhook("shared") });
  await insertMonitor(adapter, { id: "x", ...webhook("shared") });
  await storeAlert(adapter, "p", "up", "down", H);
  let answer = 429;
  const fetchFor = async (): Promise<Response> => new Response(null, { status: answer, headers: answer === 429 ? { "retry-after": "3600" } : {} });
  await deliver(adapter, H, { fetch: fetchFor });
  assert.equal((await state(adapter, "p"))?.next_attempt_at, H + 3_600_000);
  answer = 200;
  await storeAlert(adapter, "x", "up", "down", H + 2 * MIN);
  await deliver(adapter, H + 2 * MIN, { fetch: fetchFor });
  const brought = await state(adapter, "p");
  assert.deepEqual([brought?.next_attempt_at, brought?.attempts], [0, 1]);
  assert.equal((await deliver(adapter, H + 3 * MIN, { fetch: fetchFor })).sent, 1);
});

both("a give-up never records 0 alerts, even when the batch's own alerts were trimmed", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("fail") });
  fake.mode("fail", "fail");
  // The batch's one alert, then 11 more at minute 2, which trims it away.
  await storeAlert(adapter, "m1", "up", "down", H);
  let to: MonitorState = "up";
  for (let minute = 0; minute <= 16; minute++) {
    if (minute === 2) {
      for (let n = 0; n < 11; n++) {
        await storeAlert(adapter, "m1", to === "down" ? "up" : "down", to, H + 2 * MIN + n);
        to = to === "down" ? "up" : "down";
      }
    }
    await deliver(adapter, H + minute * MIN + 30 * SEC);
  }
  const failure = await status(adapter, "m1");
  assert.notEqual(failure?.failed_at, null);
  assert.ok((failure?.failed_alerts ?? 0) > 0, `failed_alerts ${failure?.failed_alerts}`);
});

both("bringing a wait forward never overrides a claim another sender made meanwhile", async (adapter) => {
  await insertMonitor(adapter, { id: "p", ...webhook("shared") });
  await insertMonitor(adapter, { id: "x", ...webhook("shared") });
  await storeAlert(adapter, "p", "up", "down", H);
  const fail = async (): Promise<Response> => new Response(null, { status: 500 });
  await deliver(adapter, H, { fetch: fail });
  // p waits until H + 1 min. Sender B reads that state, then sends x slowly.
  await storeAlert(adapter, "x", "up", "down", H + 30 * SEC);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let sendsOfP = 0;
  const b = deliver(adapter, H + 59 * SEC, {
    fetch: async (_url, init) => {
      if (String(init.body).includes('"id":"x"')) await gate;
      return new Response(null, { status: 200 });
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Meanwhile sender A claims p (its wait has ended) and its send fails.
  await deliver(adapter, H + 2 * MIN, {
    fetch: async (_url, init) => {
      if (String(init.body).includes('"id":"p"')) sendsOfP += 1;
      return new Response(null, { status: 500 });
    },
  });
  assert.equal(sendsOfP, 1);
  const claimed = await state(adapter, "p");
  // B finishes: its success on the destination must not reset A's new wait.
  release();
  await b;
  assert.equal((await state(adapter, "p"))?.next_attempt_at, claimed?.next_attempt_at);
});

// ---------------------------------------------------------------- review of the delivery change

both("a sender that read before another finished does not send the same alerts again", async (adapter) => {
  await insertMonitor(adapter, { id: "m1", ...webhook("ok") });
  await downAlert(adapter, "m2", webhook("ok"));
  let batches = 0;
  const late: DbAdapter = {
    prepare: (query) => adapter.prepare(query),
    async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
      batches += 1;
      if (batches === 2) await deliver(adapter, H); // the other sender delivers between this one's read and claim
      return adapter.batch<T>(statements);
    },
  };
  const report = await deliver(late, H);
  assert.equal(fake.hooks().length, 1);
  assert.equal(report.lostClaims, 1);
});

both("every claim stores its own time, not only a monitor's first", async (adapter) => {
  await downAlert(adapter, "m1", webhook("down"));
  fake.mode("down", "fail");
  const claimedAt = async () =>
    (await adapter.prepare("SELECT claimed_at FROM alert_status WHERE monitor_id = 'm1'").first<{ claimed_at: number }>())?.claimed_at;
  await deliver(adapter, H);
  assert.equal(await claimedAt(), H);
  assert.equal((await deliver(adapter, H + 2 * MIN)).subrequests, 1);
  assert.equal(await claimedAt(), H + 2 * MIN);
});

both("between failing destinations, the retry due longest goes first", async (adapter) => {
  // "a" is read first, but "z" has waited longer: a's destination asked for 2 minutes.
  await insertMonitor(adapter, { id: "a", ...webhook("dest-a") });
  await insertMonitor(adapter, { id: "z", ...webhook("dest-z") });
  await storeAlert(adapter, "a", "up", "down", H);
  await storeAlert(adapter, "z", "up", "down", H);
  const sent: string[] = [];
  const fetchFor = async (_url: string, init: RequestInit): Promise<Response> => {
    const id = String(init.body).includes('"id":"a"') ? "a" : "z";
    sent.push(id);
    return id === "a" ? new Response(null, { status: 429, headers: { "retry-after": "120" } }) : new Response(null, { status: 500 });
  };
  await deliver(adapter, H, { fetch: fetchFor });
  assert.deepEqual(sent.sort(), ["a", "z"]);
  assert.deepEqual([(await state(adapter, "a"))?.next_attempt_at, (await state(adapter, "z"))?.next_attempt_at], [H + 2 * MIN, H + 1 * MIN]);
  // Both are due; the tick has one send.
  sent.length = 0;
  await deliver(adapter, H + 3 * MIN, { fetch: fetchFor, limits: { ...NODE_ALERTS, maxSends: 1 } });
  assert.deepEqual(sent, ["z"]);
});
