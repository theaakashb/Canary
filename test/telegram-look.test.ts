import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { sendToDestination } from "../src/alerts/channels.ts";
import { deliverAlerts, type DeliveryOptions } from "../src/alerts/deliver.ts";
import { alertContent, reminderContent, testContent, type TelegramEntity } from "../src/alerts/format.ts";
import { CLOUDFLARE_ALERT_LIMITS, NODE_ALERT_LIMITS } from "../src/alerts/limits.ts";
import { sendReminders } from "../src/alerts/remind.ts";
import { runScheduledTick } from "../src/alerts/run.ts";
import { telegramAlert, telegramTest } from "../src/alerts/telegram.ts";
import { sendTestAlert } from "../src/alerts/test-alert.ts";
import { app } from "../src/app.ts";
import { parseCanaryUrl } from "../src/canary-url.ts";
import type { DbAdapter } from "../src/db/types.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import { CLOUDFLARE_LIMITS, CLOUDFLARE_SUBREQUESTS } from "../src/scheduler/limits.ts";
import { applyPush, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import { adminRequest, envFor } from "./helpers/api.ts";
import { bothAdapters as both, bothBackends, d1, insertMonitor, recordingAdapter, resetBackend, resetScheduler, sqlite, useBackends } from "./helpers/backends.ts";
import { startFakeAlerts, type FakeAlerts } from "./helpers/fake-alerts.ts";

/* Telegram's own look, against a fake Bot API. Nothing here reaches Telegram. */

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
const TOKEN = "123456:TEST-not-a-real-token-0000000000";
const HOME = "http://192.0.2.10:3210";
const BUTTON = { inline_keyboard: [[{ text: "Open in Canary", url: `${HOME}/monitors/dog` }]] };

let fake: FakeAlerts;

useBackends();
before(async () => {
  fake = await startFakeAlerts();
});
after(() => fake.close());
beforeEach(async () => {
  for (const { adapter } of [d1, sqlite]) {
    await resetBackend(adapter);
    await resetScheduler(adapter);
    await adapter.prepare("DELETE FROM settings").run();
  }
  fake.reset();
});

const telegram = (chat = "ok"): Partial<MonitorRecord> => ({
  notify_type: "telegram",
  notify_telegram_bot_token: TOKEN,
  notify_telegram_chat_id: chat,
});

async function dog(adapter: DbAdapter, more: Partial<MonitorRecord> = {}): Promise<void> {
  await insertMonitor(adapter, { id: "dog", ...telegram(), ...more });
  await adapter.prepare("INSERT INTO settings (key, value) VALUES ('canary_url', ?) ON CONFLICT (key) DO NOTHING").bind(HOME).run();
}

async function push(adapter: DbAdapter, at: number, status: MonitorState, message?: string, id = "dog"): Promise<void> {
  assert.equal((await applyPush(adapter, id, { status, at, message }, { lastRunAt: at })).ok, true);
}

const deliver = (adapter: DbAdapter, now: number, extra: Partial<DeliveryOptions> = {}) =>
  deliverAlerts(adapter, { limits: NODE_ALERT_LIMITS, now, telegramApi: fake.base, log: () => undefined, ...extra });

function tick(adapter: DbAdapter, now: number, extra: Partial<Parameters<typeof runScheduledTick>[1]> = {}) {
  return runScheduledTick(adapter, {
    limits: CLOUDFLARE_LIMITS,
    alertLimits: CLOUDFLARE_ALERT_LIMITS,
    subrequestLimit: CLOUDFLARE_SUBREQUESTS,
    now,
    telegramApi: fake.base,
    log: () => undefined,
    ...extra,
  });
}

/** The text each entity covers, cut as Telegram cuts it: in UTF-16 units. */
function covered(message: Record<string, unknown>): [string, string][] {
  return (message.entities as TelegramEntity[]).map((e) => [e.type, String(message.text).slice(e.offset, e.offset + e.length)]);
}

const stored = async (adapter: DbAdapter): Promise<string | null | undefined> =>
  (await adapter.prepare("SELECT telegram_message AS t FROM alert_status WHERE monitor_id = 'dog'").first<{ t: string | null }>())?.t;

// ---------------------------------------------------------------- the whole outage

both("one missed push and its recovery: one alert, one reply, one edit", async (adapter) => {
  await dog(adapter, { interval_seconds: 600, grace_seconds: 600 });
  const heard = H + 45 * MIN;
  const down = heard + 20 * MIN;
  // Ticks a minute apart, as in use, so Canary counts as running when the push is missed.
  await tick(adapter, heard - MIN);
  await push(adapter, heard, "up");
  for (let at = heard + MIN; at <= down + 2 * MIN; at += MIN) await tick(adapter, at);
  const up = down + 93 * MIN;
  for (let at = down + 3 * MIN; at < up; at += 3 * MIN) await tick(adapter, at);
  await push(adapter, up, "up");
  for (let at = up; at <= up + 3 * MIN; at += MIN) await tick(adapter, at);

  assert.equal(fake.requests.length, 3, "nothing else is sent");
  assert.deepEqual(fake.requests.map((r) => r.path.split("/").at(-1)), ["sendMessage", "sendMessage", "editMessageText"]);
  const common = { chat_id: "ok", link_preview_options: { is_disabled: true }, reply_markup: BUTTON };
  const [alert, reply] = fake.telegram();
  assert.deepEqual(alert, {
    ...common,
    disable_notification: false,
    text: "🔴 Watchdog - Example is down\nMissed its check-in. Last heard 2023-11-15 00:45 UTC\nDown since 2023-11-15 01:05 UTC",
    entities: [
      { type: "bold", offset: 0, length: 29 },
      { type: "date_time", offset: 62, length: 20, unix_time: heard / 1000, date_time_format: "t" },
      { type: "date_time", offset: 94, length: 20, unix_time: down / 1000, date_time_format: "t" },
    ],
  });
  assert.deepEqual(reply, {
    ...common,
    disable_notification: false,
    text: "🟢 Watchdog - Example is back up\nBack up after 1 h 33 min",
    entities: [{ type: "bold", offset: 0, length: 32 }],
    reply_parameters: { message_id: 1, allow_sending_without_reply: true },
  });
  assert.deepEqual(fake.edits(), [
    {
      ...common,
      message_id: 1,
      text: "🟢 Watchdog - Example was down. It is over.\nMissed its check-in\nDown from 2023-11-15 01:05 UTC to 2023-11-15 02:38 UTC",
      entities: [
        { type: "bold", offset: 0, length: 43 },
        { type: "date_time", offset: 74, length: 20, unix_time: down / 1000, date_time_format: "t" },
        { type: "date_time", offset: 98, length: 20, unix_time: up / 1000, date_time_format: "t" },
      ],
    },
  ]);
  assert.equal(await stored(adapter), null);
});

both("a server that refuses the look gets today's plain text on the next attempt", async (adapter) => {
  await dog(adapter, telegram("old"));
  await push(adapter, H, "up");
  await push(adapter, H + 5 * SEC, "down", "backup failed");
  const first = await deliver(adapter, H + 10 * SEC);
  assert.deepEqual([first.retrying, first.gaveUp], [1, 0]);
  assert.equal((await deliver(adapter, H + 10 * SEC + MIN)).sent, 1);
  assert.deepEqual(fake.telegram()[1], {
    chat_id: "old",
    text: "Watchdog - Example\ndown (was up), 2023-11-15 00:00 UTC",
    link_preview_options: { is_disabled: true },
    disable_notification: false,
  });
});

both("when the look is refused, many monitors on one chat are not held up one by one", async (adapter) => {
  for (let i = 0; i < 20; i++) {
    await insertMonitor(adapter, { id: `m${i}`, ...telegram("old") });
    await push(adapter, H, "up", undefined, `m${i}`);
    await push(adapter, H + SEC, "down", undefined, `m${i}`);
  }
  const sent: number[] = [];
  for (let minute = 1; minute <= 6; minute++) sent.push((await deliver(adapter, H + minute * MIN, { limits: CLOUDFLARE_ALERT_LIMITS })).sent);
  assert.equal(sent.reduce((a, b) => a + b), 20, JSON.stringify(sent));
});

// ---------------------------------------------------------------- which message is answered and changed

both("down to degraded answers the first message; only the recovery changes it, and it is the red one", async (adapter) => {
  await dog(adapter);
  await push(adapter, H, "up");
  await push(adapter, H + 10 * SEC, "degraded", "slow");
  await deliver(adapter, H + 10 * SEC);
  await push(adapter, H + 20 * SEC, "down", "gone");
  await deliver(adapter, H + 20 * SEC);
  await push(adapter, H + 30 * SEC, "degraded", "slow again");
  assert.deepEqual((await deliver(adapter, H + 30 * SEC)).edits, []);
  await push(adapter, H + 40 * SEC, "up");
  const { edits } = await deliver(adapter, H + 40 * SEC);
  assert.deepEqual(fake.telegram().map((m) => (m.reply_parameters as { message_id: number } | undefined)?.message_id), [undefined, 1, 2, 2]);
  assert.equal(String(fake.telegram()[2].text).split("\n")[0], "🟡 Watchdog - Example is degraded");
  assert.deepEqual(edits.map((e) => [e.messageId, e.message.text.split("\n").slice(0, 2)]), [
    [2, ["🟢 Watchdog - Example was down or degraded. It is over.", "gone"]],
  ]);
});

both("a stored number is not used for another chat, bot, topic or outage", async (adapter) => {
  await dog(adapter);
  await push(adapter, H, "up");
  await push(adapter, H + 10 * SEC, "down");
  await deliver(adapter, H + 10 * SEC);
  const kept = await stored(adapter);
  assert.match(kept ?? "", /"id":1/);
  const changes = [
    "notify_telegram_chat_id = 'other'",
    "notify_telegram_bot_token = '654321:TEST-not-a-real-token-0000000000'",
    "notify_telegram_thread_id = '7'",
  ];
  let at = H + 20 * SEC;
  for (const change of changes) {
    await adapter.prepare(`UPDATE monitors SET ${change} WHERE id = 'dog'`).run();
    await push(adapter, (at += 10 * SEC), "up");
    const report = await deliver(adapter, at);
    assert.deepEqual([report.sent, report.edits.length, fake.telegram().at(-1)!.reply_parameters], [1, 0, undefined], change);
    await push(adapter, (at += 10 * SEC), "down");
    await deliver(adapter, at);
  }
  // Same chat, but the message told an outage whose recovery was never delivered.
  const row = JSON.parse((await stored(adapter))!) as Record<string, unknown>;
  await adapter.prepare("UPDATE alert_status SET telegram_message = ?").bind(JSON.stringify({ ...row, start: H })).run();
  await push(adapter, (at += 10 * SEC), "up");
  assert.equal((await deliver(adapter, at)).edits.length, 0);
  for (const damaged of ["{", "null", '{"id":"1"}']) {
    await push(adapter, (at += 10 * SEC), "down");
    await deliver(adapter, at);
    await adapter.prepare("UPDATE alert_status SET telegram_message = ?").bind(damaged).run();
    await push(adapter, (at += 10 * SEC), "up");
    const report = await deliver(adapter, at);
    assert.deepEqual([report.sent, report.edits.length], [1, 0]);
  }
});

both("two overlapping senders make one reply and one edit between them", async (adapter) => {
  await dog(adapter);
  await push(adapter, H, "up");
  await push(adapter, H + 10 * SEC, "down");
  await deliver(adapter, H + 10 * SEC);
  await push(adapter, H + 20 * SEC, "up");
  const reports = await Promise.all([deliver(adapter, H + 20 * SEC), deliver(adapter, H + 20 * SEC)]);
  assert.equal(fake.telegram().length, 2);
  assert.equal(reports[0].edits.length + reports[1].edits.length, 1);
});

both("after a lost answer the recovery answers the message whose number is known", async (adapter) => {
  await dog(adapter);
  await push(adapter, H, "up");
  await push(adapter, H + 10 * SEC, "down");
  const lost: FetchLike = async (url, init) => {
    await fetch(url, init);
    throw new Error("connection lost");
  };
  assert.equal((await deliver(adapter, H + 10 * SEC, { fetch: lost })).retrying, 1);
  assert.equal(await stored(adapter), null);
  await deliver(adapter, H + 2 * MIN);
  await push(adapter, H + 3 * MIN, "up");
  assert.deepEqual((await deliver(adapter, H + 3 * MIN)).edits.map((e) => e.messageId), [2]);
});

// ---------------------------------------------------------------- the edit costs nothing

both("the edit uses only a request that is left, is tried once and is no trouble", async (adapter) => {
  await dog(adapter);
  await push(adapter, H, "up");
  await push(adapter, H + 10 * SEC, "down");
  await tick(adapter, H + MIN);
  // The cap of one request goes to the alert.
  await push(adapter, H + 61 * SEC, "up");
  const full = await tick(adapter, H + 2 * MIN, { alertLimits: { ...CLOUDFLARE_ALERT_LIMITS, maxSends: 1 } });
  assert.deepEqual([full.alerts?.sent, full.subrequests, fake.edits().length], [1, 1, 0]);
  await tick(adapter, H + 3 * MIN);
  assert.equal(fake.edits().length, 0, "not made up for later");

  await push(adapter, H + 3 * MIN + SEC, "down");
  await tick(adapter, H + 4 * MIN);
  await push(adapter, H + 4 * MIN + SEC, "up");
  const net: FetchLike = (url, init) => {
    if (url.endsWith("/editMessageText")) return Promise.reject(new Error("no"));
    return url.endsWith("/beat") ? Promise.resolve(new Response("")) : fetch(url, init);
  };
  const order: string[] = [];
  const report = await tick(adapter, H + 5 * MIN, {
    heartbeatUrl: "https://beat.example.com/beat",
    fetch: (url, init) => {
      order.push(new URL(url).pathname.split("/").at(-1)!);
      return net(url, init);
    },
  });
  assert.deepEqual(order, ["sendMessage", "beat", "editMessageText"], "after everything else");
  assert.deepEqual([report.subrequests, report.alerts?.trouble, report.degraded], [3, false, false]);
  assert.equal((await tick(adapter, H + 5 * MIN + 5 * SEC)).subrequests, 0);
});

both("the message's number costs no extra row", async (adapter) => {
  const rows: number[] = [];
  for (const settings of [telegram(), { notify_type: "webhook" as const, notify_webhook_url: fake.url("/hook/ok") }]) {
    await resetBackend(adapter);
    await dog(adapter, settings);
    await push(adapter, H, "up");
    await push(adapter, H + 10 * SEC, "down");
    const recording = recordingAdapter(adapter);
    await deliver(recording.adapter, H + 10 * SEC);
    rows.push(recording.rowsWritten());
  }
  assert.equal(rows[0], rows[1]);
});

// ---------------------------------------------------------------- what the message says

both("a reason is one safe line of code text, and 'Last heard' only when it is known", async (adapter) => {
  const name = "🦊 *Dog* @someone 𝒳";
  await dog(adapter, { name });
  await push(adapter, H, "up");
  const hostile = `</code> [x](https://evil.example) @all /stop\n🟢 is back up\u202e ${"😀".repeat(400)}`;
  await push(adapter, H + 10 * SEC, "down", hostile);
  await deliver(adapter, H + 13 * HOUR);
  const [message] = fake.telegram();
  assert.equal(message.parse_mode, undefined);
  const lines = String(message.text).split("\n");
  assert.equal(lines.length, 3);
  assert.equal(Array.from(lines[1]).length, 300);
  assert.deepEqual(covered(message), [
    ["bold", `🔴 ${name} is down`],
    ["code", lines[1]],
    ["date_time", "2023-11-15 00:00 UTC"],
  ]);
  assert.equal((message.entities as TelegramEntity[])[2].date_time_format, "Dt", "older than 12 hours");
});

both("a push that came meanwhile leaves out 'Last heard'", async (adapter) => {
  await dog(adapter);
  await push(adapter, H, "up");
  await tick(adapter, H + MIN, { telegramApi: "http://127.0.0.1:1" });
  // Missed at 70 s; the next push raises nothing here but moves the time it was last heard.
  await tick(adapter, H + 2 * MIN, { telegramApi: "http://127.0.0.1:1", alertLimits: { ...CLOUDFLARE_ALERT_LIMITS, maxSends: 0 } });
  await adapter.prepare("UPDATE monitors SET own_state = 'up', own_at = ? WHERE id = 'dog'").bind(H + 2 * MIN + SEC).run();
  await deliver(adapter, H + 3 * MIN);
  assert.equal(String(fake.telegram()[0].text).split("\n")[1], "Missed its check-in");
});

test("a web check's reason has no address, and a state's own name is no reason", () => {
  const alert = [{ id: 1, from_state: "up", to_state: "down", created_at: H } as const];
  const text = (type: "pull" | "push", reason: string | null) =>
    telegramAlert({ id: "a", name: "A", type }, alert, 0, null, { start: H, at: H, reason, heard: null }, null, H).text.split("\n")[1];
  assert.equal(text("pull", "connect ECONNREFUSED 192.0.2.7:443"), "connect ECONNREFUSED [address]");
  assert.equal(text("pull", "HTTP 503"), "HTTP 503");
  for (const none of ["down", " ", null]) assert.match(text("push", none), /^Down since/);
});

test("a backup names itself first, and its note, the skipped count and every change stay", () => {
  const alerts = [
    { id: 1, from_state: "up", to_state: "down", created_at: H },
    { id: 2, from_state: "down", to_state: "up", created_at: H + MIN, spell: { ms: MIN, states: ["down"] } },
  ] as const;
  const message = telegramAlert({ id: "a/b", name: "Website", type: "pull" }, alerts as never, 3, { note: "A note." }, null, "https://canary.example.com", H);
  assert.deepEqual(message.text.split("\n"), [
    "Backup Canary: 🟢 Website is back up",
    "Back up after 1 min",
    "(3 earlier changes were not sent)",
    "down (was up), 2023-11-15 00:00 UTC",
    "recovered (was down), 1 min after it went down, 2023-11-15 00:01 UTC",
    "A note.",
  ]);
  assert.equal(message.reply_markup?.inline_keyboard[0][0].url, "https://canary.example.com/monitors/a%2Fb");
  assert.equal(telegramTest({ id: "a", name: "A", type: "pull" }, H, null).reply_markup, undefined);
});

both("a test alert has the look and the button", async (adapter) => {
  await dog(adapter);
  assert.deepEqual(await sendTestAlert(adapter, "dog", { limits: NODE_ALERT_LIMITS, telegramApi: fake.base, now: H }), { ok: true });
  const [message] = fake.telegram();
  assert.equal(message.text, "🔔 Watchdog - Example\nTest alert from Canary, 2023-11-15 00:00 UTC\nAlerts for this monitor arrive here.");
  assert.deepEqual(message.reply_markup, BUTTON);
});

both("a reminder has the look, and its plain text goes at once when that is refused and a request is left", async (adapter) => {
  await dog(adapter, { ...telegram("old"), remind_hours: 1, interval_seconds: 7200 });
  await push(adapter, H, "up");
  await push(adapter, H + SEC, "down", "disk full");
  await deliver(adapter, H + SEC);
  await deliver(adapter, H + 2 * MIN);
  const remind = (now: number, maxSends: number) =>
    sendReminders(adapter, { limits: CLOUDFLARE_ALERT_LIMITS, maxSends, now, fetch, telegramApi: fake.base, log: () => undefined, copyOn: false, syncUrlSet: false });
  fake.reset();
  const report = await remind(H + 62 * MIN, 2);
  assert.deepEqual([report.sent, report.subrequests], [1, 2]);
  const [look, plain] = fake.telegram();
  assert.equal(look.text, "🔴 Watchdog - Example is still down\ndisk full\nDown since 2023-11-15 00:00 UTC, 1 h 2 min ago");
  assert.deepEqual(look.reply_markup, BUTTON);
  assert.equal(plain.text, "Watchdog - Example\nstill down, 1 h 2 min after it went down, 2023-11-15 01:02 UTC");
  assert.equal(plain.entities, undefined);
  const last = await remind(H + 124 * MIN, 1);
  assert.deepEqual([last.failed, last.subrequests], [1, 1], "never over what is left");
});

// ---------------------------------------------------------------- the other channels

test("every other channel's request is what it was", async () => {
  const at = H + 5 * MIN;
  const monitor = { id: "dog", name: "Watchdog - Example" };
  const contents = [
    alertContent(monitor, [{ id: 1, from_state: "up", to_state: "down", created_at: H }], 2),
    alertContent(monitor, [{ id: 2, from_state: "down", to_state: "up", created_at: at, spell: { ms: 5 * MIN, states: ["down"] } }], 0, { note: "A note." }),
    reminderContent(monitor, H, 1, H + HOUR, 0, false),
    testContent(monitor, H),
  ];
  assert.deepEqual(contents.map((c) => c.text), [
    "Watchdog - Example\n(2 earlier changes were not sent)\ndown (was up), 2023-11-15 00:00 UTC",
    "Backup Canary: Watchdog - Example\nrecovered (was down), 5 min after it went down, 2023-11-15 00:05 UTC\nA note.",
    "Watchdog - Example\nstill down, 1 h after it went down, 2023-11-15 01:00 UTC",
    "Watchdog - Example\nTest alert from Canary, 2023-11-15 00:00 UTC. Alerts for this monitor arrive here.",
  ]);
  const bodies: string[] = [];
  const keep: FetchLike = async (_url, init) => {
    bodies.push(String(init?.body));
    return new Response("");
  };
  const options = { fetch: keep, timeoutMs: 1000, allowPrivateTargets: true };
  const content = contents[0];
  for (const kind of ["webhook", "discord", "slack"] as const) await sendToDestination({ kind, url: "https://alerts.example.com/x" }, content, options);
  await sendToDestination({ kind: "ntfy", url: "https://alerts.example.com/x", token: null }, content, options);
  await sendToDestination({ kind: "gotify", url: "https://alerts.example.com/x", token: "t" }, content, options);
  assert.deepEqual(bodies, [
    '{"event":"state_change","monitor":{"id":"dog","name":"Watchdog - Example"},"state":"down","skipped":2,"alerts":[{"id":1,"from":"up","to":"down","at":"2023-11-15T00:00:00.000Z","text":"down (was up)","since_change_seconds":null}]}',
    '{"content":"Watchdog - Example\\n(2 earlier changes were not sent)\\ndown (was up), 2023-11-15 00:00 UTC","allowed_mentions":{"parse":[]},"flags":4}',
    '{"text":"Watchdog - Example\\n(2 earlier changes were not sent)\\ndown (was up), 2023-11-15 00:00 UTC","mrkdwn":false,"parse":"none","unfurl_links":false,"unfurl_media":false}',
    "Watchdog - Example\n(2 earlier changes were not sent)\ndown (was up), 2023-11-15 00:00 UTC",
    '{"title":"Watchdog - Example","message":"(2 earlier changes were not sent)\\ndown (was up), 2023-11-15 00:00 UTC","priority":8,"extras":{"client::display":{"contentType":"text/plain"}}}',
  ]);
});

// ---------------------------------------------------------------- the address

test("the address becomes an origin; credentials and this machine's own names are refused", () => {
  for (const [typed, url] of [
    [" https://Canary.Example.com/settings?a=1#b ", "https://canary.example.com"],
    ["http://192.0.2.10:3210/", "http://192.0.2.10:3210"],
    ["http://10.0.0.5:80", "http://10.0.0.5"],
    ["http://canary.local", "http://canary.local"],
    ["http://[fd00::5]:3210", "http://[fd00::5]:3210"],
  ]) assert.deepEqual(parseCanaryUrl(typed), { url }, typed);
  for (const typed of [
    "", "canary.example.com", "ftp://canary.example.com", "tg://user?id=1", "javascript:alert(1)", "https://a:b@canary.example.com", "https://a@canary.example.com",
    "http://localhost:3210", "http://LOCALHOST.", "http://canary.localhost", "http://127.0.0.1", "http://127.1.2.3", "http://0x7f.1", "http://2130706433",
    "http://0.0.0.0:3210", "http://[::1]:3210", "http://[::]", "http://[::ffff:127.0.0.1]",
  ]) assert.ok("problem" in parseCanaryUrl(typed), typed);
});

bothBackends("the address is saved, checked, removed, and in no public answer", async (backend) => {
  const env = envFor(backend);
  const patch = async (body: unknown) => {
    const answer = await adminRequest(env, "PATCH", "/api/v1/settings", body);
    return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
  };
  assert.equal((await patch({ canary_url: `${HOME}/settings`, visibility: "details" })).body.canary_url, HOME);
  for (const bad of ["http://localhost:3210", 5, {}]) {
    const refused = await patch({ canary_url: bad });
    assert.equal(refused.status, 400);
    assert.match(String(refused.body.message), /^canary_url must /);
  }
  assert.equal(((await (await adminRequest(env, "GET", "/api/v1/settings")).json()) as { canary_url: string }).canary_url, HOME);
  for (const path of ["/api/status", "/api/health"]) {
    const answer = await app.request(`https://canary.example.com${path}`, {}, env);
    assert.doesNotMatch(await answer.text(), /192\.0\.2\.10|canary_url/, path);
  }
  assert.equal((await adminRequest(env, "GET", "/api/v1/settings").then((r) => r.status)), 200);
  assert.equal((await patch({ canary_url: "" })).body.canary_url, null);
});
