// The fallback email: used only when a monitor's own channel fails.

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { setDefaultCACertificates } from "node:tls";
import { mailUrl, type MailSettings } from "../src/alerts/address.ts";
import { deliverAlerts, type DeliveryOptions } from "../src/alerts/deliver.ts";
import { FALLBACK_KEY } from "../src/alerts/fallback.ts";
import { CLOUDFLARE_ALERT_LIMITS, NODE_ALERT_LIMITS } from "../src/alerts/limits.ts";
import { nodeMail } from "../src/alerts/node-mail.ts";
import { runScheduledTick, type ScheduledTickOptions } from "../src/alerts/run.ts";
import type { MailSocket } from "../src/alerts/smtp.ts";
import { changeAgentConfig, newAgentSecret } from "../src/alerts/agent.ts";
import { readAlertFailures, sendFallbackTest } from "../src/alerts/test-alert.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import type { DbAdapter, DbStatement } from "../src/db/types.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import { applyPush, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import { ADMIN_TOKEN, adminRequest, envFor, resetBothAndCaches } from "./helpers/api.ts";
import { app } from "../src/app.ts";
import { d1, insertMonitor, recordingAdapter, resetScheduler, sqlite, useBackends, bothAdapters as both, bothBackends } from "./helpers/backends.ts";
import { startFakeAlerts, type FakeAlerts } from "./helpers/fake-alerts.ts";
import { startFakeMail, type FakeMail } from "./helpers/fake-mail.ts";
import { makeCertificate } from "./helpers/tls.ts";

const SEC = 1000;
const MIN = 60_000;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
/** Shaped like a bot token, so it passes validation, but not a real one. */
const TOKEN = "123456:TEST-not-a-real-token-0000000000";
const PASSWORD = "invented fallback pass";
const NAME = "Watchdog - Example";

let fake: FakeAlerts;
let mail: FakeMail;

useBackends();
before(async () => {
  const certificate = makeCertificate();
  setDefaultCACertificates([certificate.cert]);
  fake = await startFakeAlerts();
  mail = await startFakeMail(certificate);
});
after(async () => {
  await fake.close();
  await mail.close();
});
beforeEach(async () => {
  await resetBothAndCaches();
  for (const backend of [d1, sqlite]) await resetScheduler(backend.adapter);
  fake.reset();
  mail.reset();
});

const address = (more: Partial<MailSettings> = {}): MailSettings => ({ host: "127.0.0.1", port: mail.port, user: "canary@example.com", from: "canary@example.com", to: "you@example.com", ...more });
const stored = (settings = address()) => ({ url: mailUrl(settings), token: `smtp://${settings.host}:${settings.port} ${PASSWORD}` });
const switchOn = (adapter: DbAdapter, settings = address()) =>
  adapter.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(FALLBACK_KEY, JSON.stringify(stored(settings))).run();
const telegram = (chat: string): Partial<MonitorRecord> => ({ notify_type: "telegram", notify_telegram_bot_token: TOKEN, notify_telegram_chat_id: chat });
const push = (adapter: DbAdapter, id: string, at: number, status: MonitorState, message = "") => applyPush(adapter, id, { status, message, at }, { lastRunAt: null });

async function down(adapter: DbAdapter, id: string, settings: Partial<MonitorRecord>, at = H, message = "Disk full"): Promise<void> {
  await insertMonitor(adapter, { id, name: NAME, interval_seconds: 86_400, ...settings });
  await push(adapter, id, at - 30 * SEC, "up");
  await push(adapter, id, at, "down", message);
}

const deliver = (adapter: DbAdapter, now: number, more: Partial<DeliveryOptions> = {}) =>
  deliverAlerts(adapter, { limits: { ...NODE_ALERT_LIMITS, timeoutMs: 3000 }, now, telegramApi: fake.base, connectMail: nodeMail, log: () => undefined, ...more });
const tick = (adapter: DbAdapter, now: number, more: Partial<ScheduledTickOptions> = {}) =>
  runScheduledTick(adapter, { limits: NODE_LIMITS, alertLimits: { ...NODE_ALERT_LIMITS, timeoutMs: 3000 }, subrequestLimit: 1000, now, telegramApi: fake.base, connectMail: nodeMail, log: () => undefined, ...more });

const row = (adapter: DbAdapter, id = "a") =>
  adapter.prepare("SELECT * FROM alert_status WHERE monitor_id = ?").bind(id).first<{ attempts: number; failed_at: number | null; fallback: string | null; error: string | null }>();
const alertCount = async (adapter: DbAdapter) => (await adapter.prepare("SELECT COUNT(*) AS n FROM alerts").first<{ n: number }>())!.n;
const bodies = () => mail.mails.map(({ data }) => {
  const [head, body] = data.split("\r\n\r\n").length === 2 ? data.split("\r\n\r\n") : [data.split("\r\n\r\n")[0], data.split("\r\n\r\n").slice(1).join("\r\n\r\n")];
  return (/base64/.test(head) ? Buffer.from(body, "base64").toString() : body).replaceAll("\r\n", "\n");
});

/** A mail server as a Worker sees a silent one: it never opens, and `close()` waits for that. */
function silentMail(): MailSocket {
  const never = new Promise<never>(() => undefined);
  return { opened: never, read: () => never, write: () => never, startTls: () => never, close: () => never };
}

both("Telegram is down: one email within two minutes, and the Telegram message once it is back", async (adapter) => {
  await switchOn(adapter);
  fake.mode("chat", "fail");
  await down(adapter, "a", telegram("chat"));
  const degraded: (boolean | undefined)[] = [];
  const run = async (at: number) => degraded.push((await tick(adapter, at, { heartbeatUrl: fake.url("/beat") })).degraded);
  await run(H);
  assert.equal(mail.mails.length, 0, "one failure is not enough");
  await run(H + 1 * MIN);
  assert.deepEqual(bodies(), [
    `${NAME}\ndown (was up), 2023-11-15 00:00 UTC\nReason: Disk full\n\n` +
      "Canary could not send this alert through Telegram: Telegram answered HTTP 500: Internal Server Error.\n" +
      "It keeps trying Telegram, so the alert may arrive there too.",
  ]);
  assert.match(mail.mails[0].data, new RegExp(`\r\nSubject: ${NAME}: down \\(was up\\)\r\n`));
  for (let minute = 2; minute < 7; minute += 1) await run(H + minute * MIN);
  fake.mode("chat", "ok");
  fake.requests.length = 0;
  await run(H + 7 * MIN);
  await run(H + 8 * MIN);
  assert.equal(mail.mails.length, 1, "one email a batch");
  assert.equal(fake.telegram().length, 1);
  assert.match(String(fake.telegram()[0].text), /^Watchdog - Example\ndown \(was up\)/);
  assert.equal(await alertCount(adapter), 0);
  assert.deepEqual(degraded, [true, true, true, true, true, true, true, false, false], "the heartbeat says what it said before");
});

both("switched off, nothing differs, and switched on, the usual channel's own requests and state do not", async (adapter, backend) => {
  const play = async (on: boolean) => {
    await resetBothAndCaches();
    await resetScheduler(adapter);
    fake.reset();
    mail.reset();
    await adapter.prepare("DELETE FROM sqlite_sequence WHERE name = 'alerts'").run();
    if (on) await switchOn(adapter);
    fake.mode("chat", "fail");
    const meter = recordingAdapter(adapter);
    await down(adapter, "a", telegram("chat"));
    const seen: unknown[] = [];
    const cost: unknown[] = [];
    for (let minute = 0; minute < 18; minute += 1) {
      if (minute === 4) await push(adapter, "a", H + 4 * MIN - 1, "up");
      if (minute === 17) fake.mode("chat", "ok");
      fake.requests.length = 0;
      meter.reset();
      const report = await deliver(meter.adapter, H + minute * MIN);
      cost.push([meter.batchCount(), meter.readCount(), meter.rowsWritten()]);
      const state = await adapter.prepare("SELECT attempts, next_attempt_at, tried_upto, dest, skipped, failed_at, failed_alerts, error, sent_state FROM alert_status").all();
      seen.push([fake.requests.map((request) => request.body), report.trouble, report.gaveUp, report.retrying, state.results]);
    }
    return { seen, cost, emails: mail.mails.length, states: await row(adapter) };
  };
  const off = await play(false);
  const on = await play(true);
  assert.deepEqual(on.seen, off.seen);
  assert.equal(off.emails, 0);
  assert.equal(off.states?.fallback, null);
  // Per minute: batches, single reads and rows, measured the same way on the version before the fallback existed.
  const [idle, first, failing] = [[1, 1, 0], [2, 1, backend === "d1" ? 2 : 1], [2, 1, 1]];
  assert.deepEqual(off.cost, [first, failing, idle, failing, idle, idle, idle, failing, idle, idle, idle, idle, idle, idle, idle, [3, 1, 3], failing, [3, 1, 3]]);
  // One email for each of the two batches, at the second failure; here the second batch succeeds first.
  assert.equal(on.emails, 1);
  assert.deepEqual(on.cost.map((cost, minute) => (JSON.stringify(cost) === JSON.stringify(off.cost[minute]) ? 0 : minute)).filter(Boolean), [1]);
  assert.deepEqual(on.cost[1], [3, 1, 2], "one more batch, one more row");
});

both("a channel that gives up at once: the email goes at once, and the record says so", async (adapter, backend) => {
  await switchOn(adapter);
  await insertMonitor(adapter, { id: "b", name: "Other - Example", interval_seconds: 86_400, notify_type: "telegram", notify_telegram_bot_token: "broken", notify_telegram_chat_id: "1" });
  await push(adapter, "b", H, "down");
  await down(adapter, "a", telegram("blocked"));
  const report = await deliver(adapter, H, { recordDegraded: true });
  assert.deepEqual([report.gaveUp, report.emailed, report.trouble, mail.mails.length], [2, 2, true, 2]);
  const [broken, blocked] = bodies().sort();
  assert.match(broken, /^Other - Example\ndown \(no data before\), .*\n\nCanary could not send this alert through Telegram: the Telegram bot token is missing or not a bot token\.\nIt has stopped trying Telegram for this alert\.$/);
  assert.match(blocked, /Telegram answered HTTP 403: Forbidden: bot was blocked by the user\.\nIt has stopped trying Telegram for this alert\.$/);
  assert.equal(await alertCount(adapter), 0);
  const env = envFor(backend === "d1" ? d1 : sqlite);
  const failure = async () => ((await (await adminRequest(env, "GET", "/api/v1/monitors/a")).json()) as { alert_failure: unknown }).alert_failure;
  const expected = { at: H, alerts: 1, error: "Telegram answered HTTP 403: Forbidden: bot was blocked by the user" };
  assert.deepEqual(await failure(), { ...expected, emailed: 1 });
  assert.equal((await deliver(adapter, H + 1 * MIN)).emailed, 0);
  // The next failure has no email, so it does not say so.
  await adapter.prepare("DELETE FROM settings").run();
  await push(adapter, "a", H + 2 * MIN, "up");
  await deliver(adapter, H + 2 * MIN);
  assert.deepEqual(await failure(), { ...expected, at: H + 2 * MIN });
});

both("five failures: the record says that the alert went by email minutes before", async (adapter, backend) => {
  await switchOn(adapter);
  await down(adapter, "a", telegram("fail"));
  for (const minute of [0, 1, 3, 7, 15]) await deliver(adapter, H + minute * MIN);
  assert.equal(mail.mails.length, 1);
  const { alert_failure } = (await (await adminRequest(envFor(backend === "d1" ? d1 : sqlite), "GET", "/api/v1/monitors/a")).json()) as { alert_failure: { emailed?: number; at: number } };
  assert.deepEqual([alert_failure.at, alert_failure.emailed], [H + 15 * MIN, 1]);
});

both("alerts that join a batch after its email go in the next one, and none twice", async (adapter) => {
  await switchOn(adapter);
  await down(adapter, "a", telegram("fail"));
  await deliver(adapter, H);
  await push(adapter, "a", H + 30 * SEC, "up");
  await deliver(adapter, H + 1 * MIN);
  assert.match(bodies()[0], /down \(was up\), 2023-11-15 00:00 UTC\nrecovered \(was down\), 30 s after it went down, 2023-11-15 00:00 UTC\n\nCanary/);
  await push(adapter, "a", H + 2 * MIN, "down");
  for (let minute = 2; minute <= 18; minute += 1) await deliver(adapter, H + minute * MIN);
  assert.equal(mail.mails.length, 2);
  assert.match(bodies()[1], /^Watchdog - Example\ndown \(was up\), 2023-11-15 00:02 UTC\n\nCanary/);
});

both("two give-ups told by one late email: the record counts what emails carried, whichever give-up they were for", async (adapter) => {
  await switchOn(adapter);
  const failure = async () => (await readAlertFailures(adapter, ["a"])).get("a");
  mail.answers.RCPT = "450 later";
  await down(adapter, "a", telegram("blocked"));
  await deliver(adapter, H);
  await deliver(adapter, H + 1 * MIN);
  delete mail.answers.RCPT;
  await push(adapter, "a", H + 2 * MIN - SEC, "up");
  await deliver(adapter, H + 2 * MIN);
  assert.equal(mail.mails.length, 0, "the next try is not due");
  assert.deepEqual(await failure(), { at: H + 2 * MIN, alerts: 1, error: "Telegram answered HTTP 403: Forbidden: bot was blocked by the user" });
  await deliver(adapter, H + 3 * MIN);
  assert.equal(mail.mails.length, 1);
  assert.match(bodies()[0], /down \(was up\).*\nrecovered \(was down\)/);
  assert.equal((await failure())?.emailed, 1);
});

both("an alert that joined after the email is not counted as emailed until an email carries it", async (adapter) => {
  await switchOn(adapter);
  const failure = async () => (await readAlertFailures(adapter, ["a"])).get("a");
  await down(adapter, "a", telegram("fail"));
  await deliver(adapter, H);
  await deliver(adapter, H + 1 * MIN);
  await push(adapter, "a", H + 2 * MIN, "up");
  for (const minute of [3, 7, 15]) await deliver(adapter, H + minute * MIN);
  assert.equal(mail.mails.length, 1);
  assert.deepEqual([(await failure())?.alerts, (await failure())?.emailed], [2, 1]);
  await deliver(adapter, H + 16 * MIN);
  await deliver(adapter, H + 17 * MIN);
  assert.equal(mail.mails.length, 2);
  assert.deepEqual([(await failure())?.alerts, (await failure())?.emailed], [2, 2]);
});

both("an alert that an email carried does not go in a later one", async (adapter) => {
  await switchOn(adapter);
  await down(adapter, "a", telegram("chat"));
  fake.mode("chat", "fail");
  await deliver(adapter, H);
  await push(adapter, "a", H + 30 * SEC, "up");
  await deliver(adapter, H + 1 * MIN); // carries both
  for (const minute of [3, 7, 15]) await deliver(adapter, H + minute * MIN);
  // The recovery starts the next batch, with a new outage; given up at once while the mail server fails.
  await push(adapter, "a", H + 15 * MIN + SEC, "down");
  fake.mode("chat", "blocked");
  mail.answers.RCPT = "450 later";
  await deliver(adapter, H + 16 * MIN);
  delete mail.answers.RCPT;
  await deliver(adapter, H + 17 * MIN);
  assert.equal(mail.mails.length, 2);
  assert.match(bodies()[1], /^Watchdog - Example\ndown \(was up\), 2023-11-15 00:15 UTC\n\nCanary/);
});

both("an owed email names the channel that failed, not the one chosen since", async (adapter) => {
  await switchOn(adapter);
  mail.answers.RCPT = "450 later";
  await down(adapter, "a", telegram("blocked"));
  await deliver(adapter, H);
  delete mail.answers.RCPT;
  await adapter.prepare("UPDATE monitors SET notify_type = 'webhook', notify_webhook_url = ? WHERE id = 'a'").bind(fake.url("/hook/ok")).run();
  await deliver(adapter, H + 1 * MIN);
  assert.match(bodies()[0], /through Telegram: Telegram answered HTTP 403: .*\nIt has stopped trying Telegram for this alert\.$/);
});

both("overlapping senders send one email", async (adapter) => {
  await switchOn(adapter);
  await insertMonitor(adapter, { id: "b", interval_seconds: 86_400, notify_type: "webhook", notify_webhook_url: "ftp://invalid.example/x" });
  await insertMonitor(adapter, { id: "c", interval_seconds: 86_400, notify_type: "telegram", notify_telegram_bot_token: "broken", notify_telegram_chat_id: "1" });
  for (const id of ["b", "c"]) await push(adapter, id, H, "down");
  await down(adapter, "a", telegram("blocked"));
  await Promise.all([deliver(adapter, H), deliver(adapter, H + 1), deliver(adapter, H + 2)]);
  await Promise.all([deliver(adapter, H + 10 * SEC), deliver(adapter, H + 10 * SEC)]);
  assert.equal(mail.mails.length, 3);
  assert.equal(await alertCount(adapter), 0);
  await down(adapter, "d", telegram("fail"));
  await Promise.all([deliver(adapter, H + 1 * MIN), deliver(adapter, H + 1 * MIN)]);
  await Promise.all([deliver(adapter, H + 2 * MIN), deliver(adapter, H + 2 * MIN), deliver(adapter, H + 2 * MIN + 5 * SEC)]);
  assert.equal(mail.mails.length, 4);
});

both("a sender that sees another one's email under way leaves it alone", async (adapter) => {
  await switchOn(adapter);
  await insertMonitor(adapter, { id: "c", interval_seconds: 86_400, notify_type: "telegram", notify_telegram_bot_token: "broken", notify_telegram_chat_id: "1" });
  await push(adapter, "c", H, "down");
  let second: Promise<unknown> | undefined;
  await deliver(adapter, H, {
    connectMail: async (to) => {
      // The first sender has claimed and is about to send.
      second ??= deliver(adapter, H + 10 * SEC);
      await second;
      return nodeMail(to);
    },
  });
  await deliver(adapter, H + 2 * MIN);
  assert.equal(mail.mails.length, 1);
  assert.equal(await alertCount(adapter), 0);
});

/** An adapter whose batch number `at` (from 1) fails, as when a tick is cut off there. */
function cutOff(adapter: DbAdapter, at: number): DbAdapter {
  let batches = 0;
  return {
    prepare: (query) => adapter.prepare(query),
    batch: <T,>(statements: DbStatement[]) => ((batches += 1) === at ? Promise.reject(new Error("cut off")) : adapter.batch<T>(statements)),
  };
}

both("a tick cut off after the email sends it again, and never loses it", async (adapter) => {
  await switchOn(adapter);
  await down(adapter, "a", telegram("blocked"));
  // Batches: the read, the claim, the result. The result is lost.
  await assert.rejects(deliver(cutOff(adapter, 3), H));
  assert.equal(mail.mails.length, 1);
  await deliver(adapter, H + 1 * MIN);
  await deliver(adapter, H + 3 * MIN);
  assert.equal(mail.mails.length, 2);
  const ids = mail.mails.map(({ data }) => /Message-ID: (.*)/.exec(data)![1]);
  assert.equal(ids[0], ids[1], "the same alert, so a mail program can drop one");
  assert.equal(await alertCount(adapter), 0);
});

both("an email that fails after a give-up is tried at most 5 times, and a late one still arrives", async (adapter) => {
  await switchOn(adapter);
  mail.answers.RCPT = "450 later";
  await down(adapter, "a", telegram("blocked"));
  const tries = () => mail.commands.filter((line) => line.startsWith("TLS RCPT")).length;
  assert.equal((await deliver(adapter, H)).gaveUp, 1, "the usual channel's record does not wait");
  assert.equal((await row(adapter))?.failed_at, H);
  assert.equal(await alertCount(adapter), 1);
  for (let second = 10; second <= 40 * 60; second += 30) await deliver(adapter, H + second * SEC);
  assert.equal(tries(), 5);
  assert.equal(await alertCount(adapter), 0);
  assert.equal((await adapter.prepare("SELECT skipped FROM alert_status").first<{ skipped: number }>())?.skipped, 1);

  mail.reset();
  mail.answers.RCPT = "450 later";
  await push(adapter, "a", H + 60 * MIN, "up");
  await deliver(adapter, H + 60 * MIN);
  delete mail.answers.RCPT;
  await deliver(adapter, H + 61 * MIN);
  assert.equal(mail.mails.length, 1);
  assert.match(bodies()[0], /recovered \(was down\).*\n\n.*HTTP 403.*\nIt has stopped trying/);
  assert.equal(await alertCount(adapter), 0);
  assert.equal((await readAlertFailures(adapter, ["a"])).get("a")?.emailed, 1);
});

both("an owed email does not come long after, nor once the usual channel or the owner has moved on", async (adapter) => {
  for (const [label, change, at] of [
    ["too old", async () => undefined, H + 21 * MIN],
    ["switched off", () => adapter.prepare("DELETE FROM settings").run(), H + 1 * MIN],
    ["alerts turned off", () => adapter.prepare("UPDATE monitors SET notify_type = NULL").run(), H + 1 * MIN],
    ["told by the usual channel", async () => {
      fake.mode("blocked", "ok");
      await push(adapter, "a", H + 30 * SEC, "up");
    }, H + 1 * MIN],
  ] as const) {
    await resetBothAndCaches();
    fake.reset();
    mail.reset();
    await switchOn(adapter);
    mail.answers.RCPT = "450 later";
    await down(adapter, "a", telegram("blocked"));
    await deliver(adapter, H);
    delete mail.answers.RCPT;
    await change();
    await deliver(adapter, at);
    assert.equal(mail.mails.length, 0, label);
    assert.equal(await alertCount(adapter), 0, label);
    // The next failure starts anew.
    if (label === "too old") {
      await push(adapter, "a", at + MIN, "up");
      await deliver(adapter, at + MIN);
      assert.equal(mail.mails.length, 1);
    }
  }
});

both("the same mail server and recipient is not sent to twice; another recipient or server is", async (adapter) => {
  await switchOn(adapter);
  const own = (settings: MailSettings): Partial<MonitorRecord> => ({ notify_type: "webhook", notify_service: "email", notify_webhook_url: stored(settings).url, notify_ntfy_token: stored(settings).token });
  mail.answers.MAIL = "550 no";
  await down(adapter, "a", own(address({ to: "You@example.com" })));
  await deliver(adapter, H);
  assert.equal(mail.commands.filter((line) => line.startsWith("TLS MAIL")).length, 1);
  mail.reset();
  await down(adapter, "b", { notify_type: "webhook", notify_service: "email", notify_webhook_url: "smtp://127.0.0.1:1/?from=a%40example.com&to=you%40example.com&user=", notify_ntfy_token: null });
  await deliver(adapter, H);
  await deliver(adapter, H + 1 * MIN);
  assert.equal(mail.mails.length, 0, "the same host and recipient");
  await down(adapter, "c", { notify_type: "webhook", notify_service: "email", notify_webhook_url: "smtp://localhost:1/?from=a%40example.com&to=you%40example.com&user=", notify_ntfy_token: null });
  await deliver(adapter, H + 2 * MIN);
  await deliver(adapter, H + 3 * MIN);
  assert.equal(mail.mails.length, 1);
  assert.match(bodies()[0], /through its own email settings: could not connect to the mail server/);
});

const CF: Partial<ScheduledTickOptions> = { limits: { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true }, alertLimits: { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: 100, allowPrivateTargets: true }, subrequestLimit: 50 };

both("Cloudflare: a silent mail server gets 2 connections, stops the emails of its tick and delays no alert", async (adapter) => {
  await switchOn(adapter);
  for (let i = 0; i < 5; i += 1) await down(adapter, `m${i}`, telegram("blocked"), H + i);
  let connections = 0;
  const report = await tick(adapter, H + SEC, { ...CF, connectMail: () => { connections += 1; return silentMail(); } });
  assert.equal(connections, 2);
  assert.deepEqual([report.alerts?.gaveUp, report.alerts?.emailed, report.alerts?.subrequests, report.alerts?.mailStopped], [5, 0, 7, true]);
  assert.equal(await alertCount(adapter), 5, "their emails are still owed");
  // A new outage's alert goes first and on time; the emails follow it.
  await down(adapter, "new", { notify_type: "webhook", notify_webhook_url: fake.url("/hook/ok") }, H + 30 * SEC);
  const later = await tick(adapter, H + MIN + 2 * SEC, { ...CF, alertLimits: { ...CF.alertLimits!, timeoutMs: 3000 } });
  assert.equal(fake.hooks("/hook/ok").length, 1);
  assert.deepEqual([later.alerts?.sent, later.alerts?.emailed], [1, 5]);
  assert.equal(mail.maxOpen() <= 2, true, String(mail.maxOpen()));
  assert.equal(await alertCount(adapter), 0);
});

both("Cloudflare: a monitor's own silent mail server leaves one of the 2 connections for the fallback", async (adapter) => {
  await switchOn(adapter);
  await down(adapter, "a", { notify_type: "webhook", notify_service: "email", notify_webhook_url: "smtp://silent.example.com:587/?from=a%40example.com&to=you%40example.com&user=", notify_ntfy_token: null });
  const limits = { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: 1000, allowPrivateTargets: true };
  const connectMail: DeliveryOptions["connectMail"] = (to) => (to.hostname === "silent.example.com" ? silentMail() : nodeMail(to));
  await deliver(adapter, H, { limits, connectMail });
  assert.equal((await deliver(adapter, H + 1 * MIN, { limits, connectMail })).emailed, 1);
  assert.match(bodies()[0], /through its own email settings: no answer within 1 second\./);
});

both("Cloudflare: emails share the tick's 9 sends and take only what alerts and retries leave", async (adapter) => {
  await switchOn(adapter);
  await down(adapter, "a", telegram("blocked"), H);
  for (let i = 0; i < 9; i += 1) await down(adapter, `m${i}`, { notify_type: "webhook", notify_webhook_url: fake.url(`/hook/h${i}`) }, H + 1 + i);
  const limits = { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: 3000, allowPrivateTargets: true };
  const full = await deliver(adapter, H + SEC, { limits });
  assert.deepEqual([full.subrequests, full.sent, full.emailed, full.deferred], [9, 8, 0, 1]);
  const next = await deliver(adapter, H + MIN, { limits });
  assert.deepEqual([next.sent, next.emailed], [1, 1]);

  // A claim protects a send for 50 s, so no email starts after 40 s less its own time limit.
  await down(adapter, "z", telegram("blocked"), H + 2 * MIN);
  const clock = Date.now;
  const from = clock();
  let late = 0;
  try {
    const slow = await deliver(adapter, H + 2 * MIN, {
      fetch: async (url, init) => {
        late = 38_000;
        Date.now = () => from + late;
        return fetch(url, init);
      },
    });
    assert.deepEqual([slow.gaveUp, slow.emailed], [1, 0]);
  } finally {
    Date.now = clock;
  }
  assert.equal((await deliver(adapter, H + 2 * MIN + 10 * SEC)).emailed, 1);
});

both("Cloudflare: many monitors on one dead bot get their emails while they wait for their turn", async (adapter) => {
  for (const [count, last] of [[1, 1], [10, 2], [20, 12]] as const) {
    const play = async (on: boolean) => {
      await resetBothAndCaches();
      await resetScheduler(adapter);
      fake.reset();
      mail.reset();
      await adapter.prepare("DELETE FROM sqlite_sequence WHERE name = 'alerts'").run();
      if (on) await switchOn(adapter);
      for (let i = 0; i < count; i += 1) await down(adapter, `m${String(i).padStart(2, "0")}`, telegram("fail"), H);
      const minutes: number[] = [];
      const seen: unknown[] = [];
      for (let minute = 0; minute <= 75; minute += 1) {
        const report = await deliver(adapter, H + minute * MIN, { limits: { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: 3000, allowPrivateTargets: true } });
        assert.ok(report.subrequests <= CLOUDFLARE_ALERT_LIMITS.maxSends);
        minutes.push(...Array<number>(report.emailed).fill(minute));
        const state = await adapter.prepare("SELECT monitor_id, attempts, next_attempt_at, tried_upto, skipped, failed_at FROM alert_status ORDER BY monitor_id").all();
        seen.push([report.gaveUp, report.retrying, report.trouble, state.results]);
      }
      return { minutes, seen };
    };
    const on = await play(true);
    assert.deepEqual([on.minutes.length, on.minutes[0], on.minutes.at(-1)], [count, 1, last], `${count} monitors: ${on.minutes.join(" ")}`);
    if (count === 10) assert.deepEqual(on.seen, (await play(false)).seen, "the usual channel's order, tries and state");
  }
});

both("mail that works again before a batch is given up: nobody's alert is lost to tries made while it was open", async (adapter) => {
  for (const [back, command, answer] of [[18, "RCPT", "450 later"], [20, "AUTH", "535 no"], [22, "RCPT", "450 later"], [22, "AUTH", "535 no"], [28, "RCPT", "450 later"]] as const) {
    await resetBothAndCaches();
    await resetScheduler(adapter);
    fake.reset();
    mail.reset();
    await switchOn(adapter);
    mail.answers[command] = answer;
    for (let i = 0; i < 10; i += 1) await down(adapter, `m${i}`, telegram("fail"));
    let emailed = 0;
    for (let minute = 0; minute <= 60; minute += 1) {
      if (minute === back) delete mail.answers[command];
      emailed += (await deliver(adapter, H + minute * MIN, { limits: { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: 3000, allowPrivateTargets: true } })).emailed;
    }
    const failures = await readAlertFailures(adapter, Array.from({ length: 10 }, (_, i) => `m${i}`));
    assert.deepEqual([emailed, [...failures.values()].filter((failure) => failure.emailed === 1).length], [10, 10], `mail back at minute ${back} after ${answer}`);
    assert.equal(await alertCount(adapter), 0);
  }
});

both("an alert the usual channel delivers clears the tries of its email", async (adapter) => {
  await switchOn(adapter);
  fake.mode("chat", "blocked");
  mail.answers.RCPT = "450 later";
  await down(adapter, "a", telegram("chat"));
  await deliver(adapter, H);
  await deliver(adapter, H + 1 * MIN);
  delete mail.answers.RCPT;
  fake.mode("chat", "ok");
  await push(adapter, "a", H + 70 * SEC, "up");
  await deliver(adapter, H + 70 * SEC);
  fake.mode("chat", "blocked");
  await push(adapter, "a", H + 80 * SEC, "down");
  assert.equal((await deliver(adapter, H + 80 * SEC)).emailed, 1, "at once, not after the last email's wait");
});

both("a turn that succeeds sends no email to the monitors that waited for it", async (adapter) => {
  await switchOn(adapter);
  fake.mode("chat", "fail");
  for (const id of ["a", "b", "c"]) await down(adapter, id, telegram("chat"));
  await deliver(adapter, H);
  fake.mode("chat", "ok");
  for (let minute = 1; minute < 5; minute += 1) await deliver(adapter, H + minute * MIN);
  assert.equal(mail.mails.length, 0);
  assert.equal(await alertCount(adapter), 0);
});

both("the owner's agent keeps its place before the emails", async (adapter) => {
  await switchOn(adapter);
  await changeAgentConfig(adapter, () => ({ url: fake.url("/hook/agent"), secret: newAgentSecret(), enabled: true, daily_limit: 10 }));
  await down(adapter, "a", telegram("blocked"));
  await down(adapter, "b", { notify_type: "webhook", notify_webhook_url: fake.url("/hook/ok") });
  const report = await tick(adapter, H + SEC, { subrequestLimit: 3 });
  assert.deepEqual([report.alerts?.emailed, report.agent?.ok], [0, true]);
  assert.equal((await tick(adapter, H + MIN + 2 * SEC, { subrequestLimit: 3 })).alerts?.emailed, 1);
});

both("a backup that holds an alert sends no email, and one that sends uses its own fallback", async (adapter) => {
  await switchOn(adapter);
  await insertMonitor(adapter, { id: "home", name: "Home - Example", interval_seconds: 60, grace_seconds: 240, ...telegram("blocked") });
  await setStandbyForStatement(adapter, "home").run();
  await push(adapter, "home", H, "up");
  await down(adapter, "a", telegram("blocked"), H + 10 * SEC);
  await push(adapter, "home", H + 60 * SEC, "up");
  const held = await deliver(adapter, H + 70 * SEC);
  assert.deepEqual([held.held, held.emailed, mail.mails.length], [1, 0, 0]);
  await push(adapter, "home", H + 2 * MIN, "down", "alerts");
  const sent = await deliver(adapter, H + 2 * MIN);
  assert.equal(sent.emailed, 2);
  assert.ok(bodies().every((body) => body.startsWith("Backup Canary: ")), bodies().join("\n---\n"));
});

both("a failed reminder sends no email", async (adapter) => {
  await switchOn(adapter);
  await down(adapter, "a", { ...telegram("chat"), remind_hours: 1 });
  await tick(adapter, H);
  fake.mode("chat", "blocked");
  const report = await tick(adapter, H + 60 * MIN);
  assert.equal(report.reminders?.failed, 1);
  assert.equal(mail.mails.length, 0);
});

bothBackends("the API: saved, shown without its password, tested, and switched off", async (backend) => {
  // Cloudflare refuses a private mail server, so its settings are checked with a public name.
  const env = envFor(backend, { TARGET: "node", CONNECT_MAIL: nodeMail });
  const path = "/api/v1/fallback-email";
  const ask = async (method: string, body?: unknown, to = path) => {
    const answer = await adminRequest(env, method, to, body);
    const text = await answer.text();
    assert.ok(!text.includes(PASSWORD), text);
    return { status: answer.status, retry: answer.headers.get("retry-after"), body: text === "" ? null : (JSON.parse(text) as Record<string, unknown>) };
  };
  assert.deepEqual((await ask("GET")).body, { email: null });
  assert.equal((await ask("POST", undefined, `${path}/test`)).status, 409);
  const fields = { notify_email_host: "127.0.0.1", notify_email_port: mail.port, notify_email_user: "canary@example.com", notify_email_from: "canary@example.com", notify_email_to: "you@example.com" };
  for (const [bad, words] of [
    [{}, /no fields/],
    [fields, /^notify_email_password is required/],
    [{ ...fields, notify_email_password: PASSWORD, notify_email_port: 25 }, /^notify_email_port cannot be 25/],
    [{ ...fields, notify_email_password: PASSWORD, notify_email_to: "a@example.com, b@example.com" }, /^notify_email_to must be one/],
    [{ ...fields, notify_email_password: PASSWORD, name: "x" }, /name/],
  ] as const) {
    const refused = await ask("PATCH", bad);
    assert.equal(refused.status, 400);
    assert.match(String(refused.body?.message), words);
  }
  assert.deepEqual((await ask("GET")).body, { email: null });
  const shown = { email: { ...fields, notify_email_password_set: true } };
  assert.deepEqual((await ask("PATCH", { ...fields, notify_email_password: PASSWORD })).body, shown);
  assert.deepEqual((await ask("GET")).body, shown);

  assert.deepEqual((await ask("POST", undefined, `${path}/test`)).body, { ok: true });
  assert.equal(mail.mails[0].password, PASSWORD);
  assert.match(bodies()[0], /^Test from Canary, .* UTC\. If a monitor's own alert channel fails, its alert arrives here\.$/);
  const again = await ask("POST", undefined, `${path}/test`);
  assert.deepEqual([again.status, again.body?.error, Number(again.retry) > 0], [429, "rate_limited", true]);
  mail.answers.AUTH = `535 no ${PASSWORD}`;
  assert.deepEqual(await sendFallbackTest(backend.adapter, { limits: NODE_ALERT_LIMITS, connectMail: nodeMail, now: Date.now() + MIN }), { ok: false, reason: "failed", error: "the mail server answered 535: it refused the user name or password" });

  // Another recipient keeps the password; another server needs it again.
  assert.equal(((await ask("PATCH", { notify_email_to: "other@example.com" })).body as typeof shown).email.notify_email_password_set, true);
  assert.equal((await ask("PATCH", { notify_email_host: "mail.example.org" })).status, 400);
  // Nothing else shows any of it, and it is not part of a monitor or of the copy to a backup.
  await adminRequest(env, "PATCH", "/api/v1/settings", { visibility: "details" });
  for (const other of ["/api/v1/settings", "/api/v1/monitors", "/api/v1/sync", "/api/v1/installation"]) {
    assert.doesNotMatch(JSON.stringify((await ask("GET", undefined, other)).body), /127\.0\.0\.1|example\.com|fallback/, other);
  }
  for (const page of ["/api/status", "/status"]) {
    const answer = await app.fetch(new Request(`https://canary.example${page}`), env);
    assert.doesNotMatch(await answer.text(), /fallback|you@example|other@example/, page);
  }
  assert.equal((await ask("DELETE")).status, 204);
  assert.deepEqual((await ask("GET")).body, { email: null });
  assert.equal((await backend.adapter.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = ?").bind(FALLBACK_KEY).first<{ n: number }>())?.n, 0);
  assert.ok(ADMIN_TOKEN);
});

both("the password reaches no log, stored error or report", async (adapter) => {
  await switchOn(adapter);
  mail.answers.AUTH = `535 no ${PASSWORD}`;
  await down(adapter, "a", telegram("blocked"));
  const logs: string[] = [];
  const report = await deliver(adapter, H, { log: (line) => logs.push(line) });
  assert.match(logs.join("\n"), /the fallback email for monitor a failed: the mail server answered 535: it refused the user name or password/);
  const kept = await adapter.prepare("SELECT * FROM alert_status").all();
  assert.ok(![...logs, JSON.stringify(report), JSON.stringify(kept.results)].join("\n").includes(PASSWORD));
  assert.equal(await alertCount(adapter), 0, "a refusal for good is not tried again");
});

test("going back: the previous version's sender deletes what is owed by email", async () => {
  await switchOn(sqlite.adapter);
  mail.answers.RCPT = "450 later";
  await down(sqlite.adapter, "a", telegram("blocked"));
  await deliver(sqlite.adapter, H);
  // Its statement and its test for waiting alerts.
  assert.equal((await sqlite.adapter.prepare("SELECT COUNT(*) AS n FROM alerts WHERE sent_at IS NULL").first<{ n: number }>())?.n, 0);
  await sqlite.adapter.prepare("DELETE FROM alerts WHERE sent_at IS NOT NULL").run();
  delete mail.answers.RCPT;
  await push(sqlite.adapter, "a", H + 5 * MIN, "up");
  assert.equal((await deliver(sqlite.adapter, H + 5 * MIN)).emailed, 1);
});
