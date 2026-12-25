import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { bindToken } from "../src/alerts/address.ts";
import { sendToDestination, type SendOptions } from "../src/alerts/channels.ts";
import { deliverAlerts } from "../src/alerts/deliver.ts";
import { cutBytes, testContent } from "../src/alerts/format.ts";
import { CLOUDFLARE_ALERT_LIMITS, NODE_ALERT_LIMITS, type AlertLimits } from "../src/alerts/limits.ts";
import { sendTestAlert } from "../src/alerts/test-alert.ts";
import { applyBulk, parseBulkBody } from "../src/api/bulk.ts";
import { adminMonitor, getMonitorRow, listMonitorRows, parseCreateBody, parseUpdateBody } from "../src/api/monitors.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import { limitsFor } from "../src/api/limits.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { applyPush, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import { syncCopiedChannels } from "../src/sync/channel.ts";
import { createD1Backend, createSqliteBackend, getMonitor, insertMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";
import { startFakeAlerts, type FakeAlerts } from "./helpers/fake-alerts.ts";

const H = 1_700_006_400_000;
const MIN = 60_000;
const NTFY_TOKEN = "tk_not-a-real-token-000000000000";
const LIMITS: AlertLimits = { ...NODE_ALERT_LIMITS, timeoutMs: 300 };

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
beforeEach(async () => {
  for (const backend of [d1, sqlite]) await resetBackend(backend.adapter);
  fake.reset();
});

function both(name: string, fn: (adapter: DbAdapter) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter));
}

const discord = (mode: string): Partial<MonitorRecord> => ({
  notify_type: "webhook",
  notify_service: "discord",
  notify_webhook_url: fake.url(`/hook/${mode}?key=secret-${mode}`),
});
const ntfy = (mode: string, token: string | null = NTFY_TOKEN): Partial<MonitorRecord> => ({
  notify_type: "webhook",
  notify_service: "ntfy",
  notify_webhook_url: fake.url(`/hook/${mode}`),
  notify_ntfy_token: token === null ? null : bindToken(fake.url("/"), token),
});

async function push(adapter: DbAdapter, id: string, at: number, status: MonitorState): Promise<void> {
  await applyPush(adapter, id, { status, message: "", at }, { lastRunAt: null });
}
const deliver = (adapter: DbAdapter, now: number, logs: string[] = []) =>
  deliverAlerts(adapter, { limits: LIMITS, now, log: (line) => logs.push(line) });

both("a down and a recovery reach Discord and ntfy", async (adapter) => {
  await insertMonitor(adapter, { id: "d", name: "@everyone <@&1> db_job", ...discord("ok") });
  await insertMonitor(adapter, { id: "n", name: "Nightly - Exämple", ...ntfy("topic") });
  for (const id of ["d", "n"]) await push(adapter, id, H, "down");
  await deliver(adapter, H);
  for (const id of ["d", "n"]) await push(adapter, id, H + MIN, "up");
  await deliver(adapter, H + MIN);

  const toDiscord = fake.requests.filter((r) => r.path.startsWith("/hook/ok"));
  assert.equal(toDiscord.length, 2);
  for (const request of toDiscord) {
    assert.deepEqual(request.json?.allowed_mentions, { parse: [] });
    assert.equal(request.json?.flags, 4);
    assert.match(String(request.json?.content), /db\\_job/);
  }
  const toNtfy = fake.requests.filter((r) => r.path === "/hook/topic");
  assert.equal(toNtfy.length, 2);
  assert.equal(toNtfy[0].headers.authorization, `Bearer ${NTFY_TOKEN}`);
  assert.match(toNtfy[0].body, /^Nightly - Exämple\n.*DOWN/i);
});

both("refused and slow services are retried or given up without naming a secret", async (adapter) => {
  await insertMonitor(adapter, { id: "d-limited", ...discord("hour") });
  await insertMonitor(adapter, { id: "d-gone", ...discord("gone") });
  await insertMonitor(adapter, { id: "n-slow", ...ntfy("dead") });
  for (const id of ["d-limited", "d-gone", "n-slow"]) await push(adapter, id, H, "down");
  const logs: string[] = [];
  const report = await deliver(adapter, H, logs);
  assert.equal(report.retrying, 2);
  assert.equal(report.gaveUp, 1);
  const rows = await adapter
    .prepare("SELECT monitor_id, next_attempt_at, error FROM alert_status ORDER BY monitor_id")
    .all<{ monitor_id: string; next_attempt_at: number; error: string | null }>();
  const status = new Map(rows.results.map((row) => [row.monitor_id, row]));
  assert.equal(status.get("d-limited")?.next_attempt_at, H + 3_600_000);
  assert.equal(status.get("d-gone")?.error, "Discord answered HTTP 410");
  const text = logs.join("\n");
  assert.match(text, /Discord answered HTTP 429/);
  assert.match(text, /no answer within/);
  assert.ok(!text.includes("secret-") && !text.includes(NTFY_TOKEN) && !text.includes("/hook/"), text);
});

test("Discord is sent to API v10, whose 429 wait is in seconds, from the header or the body", async () => {
  // Answers like Discord: seconds on v10, milliseconds on an unversioned path.
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    const factor = request.url?.startsWith("/api/v10/") ? 1 : 1000;
    if (request.url?.includes("/header")) response.writeHead(429, { "retry-after": String(2 * factor) }).end();
    else response.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ retry_after: 1.5 * factor }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const options: SendOptions = { fetch: (input, init) => fetch(input, init), timeoutMs: 2000, allowPrivateTargets: true };
  try {
    for (const [path, waited] of [
      ["/api/webhooks/1/header", 2000],
      ["/api/v6/webhooks/1/body", 2000],
    ] as const) {
      const outcome = await sendToDestination({ kind: "discord", url: `${base}${path}?thread_id=5` }, testContent({ id: "a", name: "A" }, H), options);
      assert.ok(!outcome.ok && outcome.retryAfterMs === waited && !outcome.permanent, JSON.stringify(outcome));
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
  assert.deepEqual(paths, ["/api/v10/webhooks/1/header?thread_id=5", "/api/v10/webhooks/1/body?thread_id=5"]);
});

test("formatting marks at the start of a name are escaped for Discord", async () => {
  const sent: string[] = [];
  const options: SendOptions = {
    fetch: async (_input, init) => {
      sent.push((JSON.parse(String(init?.body)) as { content: string }).content);
      return new Response(null, { status: 204 });
    },
    timeoutMs: 300,
    allowPrivateTargets: true,
  };
  for (const name of ["# Big", "> quoted", "- item", "-# small", "1. first"]) {
    await sendToDestination({ kind: "discord", url: "https://discord.com/api/webhooks/1/x" }, testContent({ id: "a", name }, H), options);
  }
  assert.deepEqual(sent.map((text) => text.split("\n")[0]), ["\\# Big", "\\> quoted", "\\- item", "\\-# small", "1\\. first"]);
});

test("a Discord monitor saves only a Discord webhook address, and the error never repeats it", () => {
  const limits = limitsFor("cloudflare");
  const save = (url: string) =>
    parseCreateBody({ name: "A", type: "push", interval_seconds: 60, notify_type: "discord", notify_webhook_url: url }, limits);
  for (const url of [
    "https://discord.com/api/webhooks/123/ab-C_9",
    "https://discordapp.com/api/v10/webhooks/123/abc",
    "https://ptb.discord.com/api/webhooks/123/abc?thread_id=5",
  ]) {
    assert.ok(save(url).ok, url);
  }
  for (const url of [
    "https://example.com/api/webhooks/1/x",
    "https://hooks.slack.com/services/a",
    "https://discord.com/channels/1/2",
    "http://discord.com/api/webhooks/1/x",
    "https://discord.com.example.com/api/webhooks/1/x",
    "https://discord.com:8443/api/webhooks/1/x",
  ]) {
    const parsed = save(url);
    assert.ok(!parsed.ok && parsed.message.includes("not a Discord webhook address") && !parsed.message.includes(url), url);
  }
});

test("a saved ntfy token never reaches another server, even after an older version moved the address", async () => {
  const stale = await insertMonitor(sqlite.adapter, {
    ...ntfy("topic"),
    notify_webhook_url: fake.url("/hook/topic").replace("127.0.0.1", "localhost"),
  });
  assert.equal(adminMonitor((await getMonitorRow(sqlite.adapter, stale.id))!).notify_ntfy_token_set, false);
  assert.deepEqual(await sendTestAlert(sqlite.adapter, stale.id, { limits: LIMITS, now: H }), { ok: true });
  assert.equal(fake.requests.at(-1)?.headers.authorization, undefined);
});

test("long messages fit each service", () => {
  const cut = cutBytes("é".repeat(5000), 4096);
  assert.ok(new TextEncoder().encode(cut).length <= 4096 && cut.endsWith("…"));
  assert.equal(cutBytes("short", 4096), "short");
});

both("test alerts work for both, and a private address is refused on Cloudflare", async (adapter) => {
  await insertMonitor(adapter, { id: "d", ...discord("ok") });
  await insertMonitor(adapter, { id: "n", ...ntfy("topic", null) });
  for (const id of ["d", "n"]) assert.deepEqual(await sendTestAlert(adapter, id, { limits: LIMITS, now: H }), { ok: true });
  assert.equal(fake.requests.at(-1)?.headers.authorization, undefined);
  fake.reset();
  const refused = await sendTestAlert(adapter, "n", { limits: CLOUDFLARE_ALERT_LIMITS, now: H + MIN });
  assert.ok(!refused.ok && refused.error.startsWith("ntfy URL refused"), JSON.stringify(refused));
  assert.equal(fake.requests.length, 0);
});

both("a copied monitor takes the backup's ntfy channel, token included", async (adapter) => {
  await insertMonitor(adapter, { id: "home", ...ntfy("topic") });
  await setStandbyForStatement(adapter, "home").run();
  await insertMonitor(adapter, { id: "copy", copied_from: "main-1", sync_alerts: 1, ...discord("ok") });
  await syncCopiedChannels(adapter, true);
  const copy = await getMonitor(adapter, "copy");
  assert.equal(copy.notify_service, "ntfy");
  assert.equal(copy.notify_ntfy_token, bindToken(fake.url("/"), NTFY_TOKEN));
});

test("saving Discord and ntfy channels: secrets hidden, addresses and tokens never carried over", async () => {
  const node = limitsFor("node");
  const base = { name: "A", type: "push", interval_seconds: 60 };
  const created = parseCreateBody({ ...base, notify_type: "ntfy", notify_webhook_url: "https://ntfy.sh/topic-a", notify_ntfy_token: NTFY_TOKEN }, node);
  assert.ok(created.ok);
  assert.equal(created.value.notify_type, "webhook");
  assert.equal(created.value.notify_service, "ntfy");
  const row = await insertMonitor(sqlite.adapter, { ...ntfy("topic"), notify_webhook_url: "https://ntfy.sh/topic-a", notify_ntfy_token: bindToken("https://ntfy.sh/", NTFY_TOKEN) });
  const stored = (await getMonitorRow(sqlite.adapter, row.id))!;
  const shown = adminMonitor(stored);
  assert.equal(shown.notify_type, "ntfy");
  assert.equal(shown.notify_ntfy_token_set, true);
  assert.ok(!JSON.stringify(shown).includes(NTFY_TOKEN) && !JSON.stringify(shown).includes("topic-a"));

  const update = (body: Record<string, unknown>) => {
    const parsed = parseUpdateBody(body, stored, node);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return parsed.value.config;
  };
  assert.equal(update({ notify_webhook_url: "https://ntfy.sh/topic-b" }).notify_ntfy_token, bindToken("https://ntfy.sh/", NTFY_TOKEN));
  assert.equal(update({ notify_ntfy_token: null }).notify_ntfy_token, null);
  assert.equal(update({ notify_webhook_url: "https://ntfy.example.com/topic-a" }).notify_ntfy_token, null);
  for (const type of ["webhook", "discord"]) {
    assert.equal(parseUpdateBody({ notify_type: type }, stored, node).ok, false, type);
  }
  const moved = update({ notify_type: "discord", notify_webhook_url: "https://discord.com/api/webhooks/1/x" });
  assert.equal(moved.notify_ntfy_token, null);
  for (const [body, limits] of [
    [{ notify_type: "ntfy", notify_webhook_url: "https://ntfy.sh/" }, node],
    [{ notify_type: "discord", notify_webhook_url: "http://192.168.1.5/x" }, limitsFor("cloudflare")],
    [{ notify_type: "ntfy", notify_webhook_url: "https://ntfy.sh/a", notify_ntfy_token: "tk bad" }, node],
    [{ notify_type: "discord", notify_webhook_url: "https://discord.example/x", notify_ntfy_token: NTFY_TOKEN }, node],
  ] as const) {
    const parsed = parseCreateBody({ ...base, ...body }, limits);
    assert.equal(parsed.ok, false, JSON.stringify(body));
    assert.ok(!parsed.ok && !parsed.message.includes("tk bad"));
  }
});

both("bulk alerts on a mixed selection follow the single-edit rules, each row keeping only its own secrets", async (adapter) => {
  const own = (host: string, token: string) => ({
    notify_type: "webhook" as const,
    notify_service: "ntfy" as const,
    notify_webhook_url: `https://${host}/topic`,
    notify_ntfy_token: bindToken(`https://${host}/`, token),
  });
  const pull = { type: "pull" as const, url: "https://example.com/" };
  await insertMonitor(adapter, { id: "a", ...pull, json_path: "status", json_value: "ok", ...own("one.example.com", "tk_one") });
  await insertMonitor(adapter, { id: "b", ...pull, keyword: "Fatal", keyword_inverted: 1, ...own("two.example.com", "tk_two") });
  await insertMonitor(adapter, { id: "hook", notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" });
  await insertMonitor(adapter, { id: "tg", notify_type: "telegram", notify_telegram_bot_token: `1:${"a".repeat(30)}`, notify_telegram_chat_id: "1" });
  const run = async (alerts: Record<string, unknown>) => {
    const parsed = parseBulkBody({ action: "alerts", ids: ["a", "b", "hook", "tg"], alerts }, "node");
    assert.ok(parsed.ok, JSON.stringify(parsed));
    const refused = await applyBulk(adapter, parsed.value, {
      rows: await listMonitorRows(adapter),
      limits: limitsFor("node"),
      readOnlyCopies: false,
      readOnlyMessage: "",
      context: { lastRunAt: null },
      now: H,
    });
    return refused.map((entry) => entry.id).sort();
  };
  const stored = async (id: string) => {
    const row = await getMonitor(adapter, id);
    return [row.notify_type, row.notify_service, row.notify_webhook_url, row.notify_ntfy_token];
  };

  // Without an address only monitors already on ntfy can take it, each keeping its own.
  assert.deepEqual(await run({ notify_type: "ntfy" }), ["hook", "tg"]);
  assert.deepEqual(await stored("a"), ["webhook", "ntfy", "https://one.example.com/topic", "https://one.example.com tk_one"]);
  assert.deepEqual(await stored("b"), ["webhook", "ntfy", "https://two.example.com/topic", "https://two.example.com tk_two"]);
  // Leaving ntfy empties its address and token; the plain webhook keeps its own.
  assert.deepEqual(await run({ notify_type: "webhook" }), ["a", "b", "tg"]);
  assert.deepEqual(await stored("hook"), ["webhook", null, "https://hooks.example.com/x", null]);
  assert.deepEqual(await run({ notify_type: "discord", notify_webhook_url: "https://example.com/x" }), ["a", "b", "hook", "tg"]);
  assert.deepEqual(await run({ notify_type: "discord", notify_webhook_url: "https://discord.com/api/webhooks/1/x" }), []);
  for (const id of ["a", "b", "hook", "tg"]) {
    assert.deepEqual(await stored(id), ["webhook", "discord", "https://discord.com/api/webhooks/1/x", null], id);
  }
  assert.deepEqual(await run({ notify_type: "ntfy", notify_webhook_url: "https://ntfy.sh/t", notify_ntfy_token: "tk_new" }), []);
  assert.deepEqual(await stored("tg"), ["webhook", "ntfy", "https://ntfy.sh/t", "https://ntfy.sh tk_new"]);
  assert.deepEqual(await run({ notify_type: null }), []);
  assert.deepEqual(await stored("a"), [null, null, null, null]);
  const kept = await getMonitor(adapter, "a");
  assert.deepEqual([kept.json_path, kept.json_value], ["status", "ok"]);
  const inverted = await getMonitor(adapter, "b");
  assert.deepEqual([inverted.keyword, inverted.keyword_inverted], ["Fatal", 1]);
});
