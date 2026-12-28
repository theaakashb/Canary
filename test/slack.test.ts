import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { isSlackWebhook } from "../src/alerts/address.ts";
import { sendToDestination } from "../src/alerts/channels.ts";
import { deliverAlerts } from "../src/alerts/deliver.ts";
import { reminderContent, testContent } from "../src/alerts/format.ts";
import { CLOUDFLARE_ALERT_LIMITS, NODE_ALERT_LIMITS, type AlertLimits } from "../src/alerts/limits.ts";
import { sendTestAlert } from "../src/alerts/test-alert.ts";
import { applyBulk, parseBulkBody } from "../src/api/bulk.ts";
import { limitsFor } from "../src/api/limits.ts";
import { adminMonitor, listMonitorRows, parseCreateBody, parseUpdateBody } from "../src/api/monitors.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import { buildBody, emptyForm, formFrom, withChannel } from "../src/client/lib/form.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { applyPush, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import { syncCopiedChannels } from "../src/sync/channel.ts";
import { getMonitor, insertMonitor, resetBackend, d1, sqlite, useBackends, bothAdapters as both } from "./helpers/backends.ts";
import { listen } from "./helpers/targets.ts";

const H = 1_700_006_400_000;
const MIN = 60_000;
const PATH = "/services/T0/B0/inventedSecret";
const ADDRESS = `https://hooks.slack.com${PATH}`;
const LIMITS: AlertLimits = { ...NODE_ALERT_LIMITS, timeoutMs: 20_000 };

let server: Server;
let base: string;
const received: { path: string; type?: string; body: Record<string, unknown> }[] = [];
/** The next answers: Slack sends plain text, `ok` when it posted the message. */
let answer: { status: number; text: string; headers?: Record<string, string> };

useBackends();
before(async () => {
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    request.on("end", () => {
      received.push({ path: request.url ?? "", type: request.headers["content-type"], body: JSON.parse(text) as Record<string, unknown> });
      response.writeHead(answer.status, { "content-type": "text/html", ...answer.headers }).end(answer.text);
    });
  });
  base = `http://127.0.0.1:${await listen(server)}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(async () => {
  for (const backend of [d1, sqlite]) await resetBackend(backend.adapter);
  received.length = 0;
  answer = { status: 200, text: "ok" };
});

const slack = (address = `${base}${PATH}`): Partial<MonitorRecord> => ({
  notify_type: "webhook",
  notify_service: "slack",
  notify_webhook_url: address,
});
const push = (adapter: DbAdapter, id: string, at: number, status: MonitorState) =>
  applyPush(adapter, id, { status, message: "", at }, { lastRunAt: null });

both("a down and a recovery reach Slack as plain text, and a name cannot mention, link or format", async (adapter) => {
  const name = "<!channel> <@U012> *R&D* https://example.com <https://example.com|x>\nfake line";
  await insertMonitor(adapter, { id: "a", name, ...slack() });
  await push(adapter, "a", H, "down");
  await deliverAlerts(adapter, { limits: LIMITS, now: H, log: () => undefined });
  await push(adapter, "a", H + MIN, "up");
  await deliverAlerts(adapter, { limits: LIMITS, now: H + MIN, log: () => undefined });
  assert.equal(received.length, 2);
  for (const { path, type, body } of received) {
    assert.equal(path, PATH);
    assert.equal(type, "application/json");
    const { text, ...rest } = body;
    assert.deepEqual(rest, { mrkdwn: false, parse: "none", unfurl_links: false, unfurl_media: false });
    assert.equal(
      String(text).split("\n")[0],
      "&lt;!channel&gt; &lt;@U012&gt; *R&amp;D* https://example.com &lt;https://example.com|x&gt; fake line",
    );
    assert.equal(String(text).split("\n").length, 2);
  }
  assert.match(String(received[0].body.text), /\ndown.*UTC$/);
  assert.match(String(received[1].body.text), /\nrecovered.*UTC$/);
});

test("a reminder from a backup arrives, with the longest name escaped in full", async () => {
  const content = reminderContent({ id: "a", name: "&".repeat(200) }, H, 3, H + 180 * MIN, 1, true);
  const options = { fetch: (input: string, init: RequestInit) => fetch(input, init), timeoutMs: 20_000, allowPrivateTargets: true };
  assert.ok((await sendToDestination({ kind: "slack", url: `${base}${PATH}` }, content, options)).ok);
  const text = String(received[0].body.text);
  assert.ok(text.startsWith(`Backup Canary: ${"&amp;".repeat(127)}…\n`), text);
  assert.match(text, /still down, 3 h/);
  assert.ok(text.length < 4000);
});

test("Slack's answers: refusals are permanent, a rate limit waits, a server error is retried", async () => {
  const options = { fetch: (input: string, init: RequestInit) => fetch(input, init), timeoutMs: 20_000, allowPrivateTargets: true };
  for (const [status, text, permanent, error] of [
    [404, "no_service", true, "Slack answered HTTP 404: no_service"],
    [410, "channel_is_archived", true, "Slack answered HTTP 410: channel_is_archived"],
    [403, "action_prohibited", true, "Slack answered HTTP 403: action_prohibited"],
    [400, "invalid_payload", true, "Slack answered HTTP 400: invalid_payload"],
    [500, "invalid_token", false, "Slack answered HTTP 500: invalid_token"],
    // Anything but Slack's own error words is left out: it could repeat the address.
    [404, `no such address ${PATH}`, true, "Slack answered HTTP 404"],
    [404, "inventedsecret", true, "Slack answered HTTP 404"],
    [404, "bad_inventedsecret", true, "Slack answered HTTP 404"],
    [503, `<html>${"x".repeat(5000)}</html>`, false, "Slack answered HTTP 503"],
  ] as const) {
    answer = { status, text };
    const outcome = await sendToDestination({ kind: "slack", url: `${base}${PATH}` }, testContent({ id: "a", name: "A" }, H), options);
    assert.deepEqual(outcome, { ok: false, subrequests: 1, permanent, error });
  }
  answer = { status: 429, text: "rate_limited", headers: { "retry-after": "30" } };
  const limited = await sendToDestination({ kind: "slack", url: `${base}${PATH}` }, testContent({ id: "a", name: "A" }, H), options);
  assert.ok(!limited.ok && !limited.permanent && limited.retryAfterMs === 30_000, JSON.stringify(limited));
});

test("the status and the wait count when the text after them breaks off or never comes", async () => {
  for (const breaks of [true, false]) {
    for (const [status, permanent, retryAfterMs] of [[429, false, 600_000], [404, true, undefined], [410, true, undefined]] as const) {
      const fake = async (_url: string, init: RequestInit) => {
        const body = new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode("no_"));
            if (breaks) stream.error(new Error("cut off"));
            else init.signal!.addEventListener("abort", () => stream.error(init.signal!.reason));
          },
        });
        return new Response(body, { status, headers: status === 429 ? { "retry-after": "600" } : {} });
      };
      const outcome = await sendToDestination({ kind: "slack", url: ADDRESS }, testContent({ id: "a", name: "A" }, H), { fetch: fake, timeoutMs: 50, allowPrivateTargets: true });
      const error = `Slack answered HTTP ${status}`;
      assert.deepEqual(outcome, { ok: false, subrequests: 1, permanent, error, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
    }
  }
});

both("a removed webhook is given up at once, a rate limit waits, and no log names the address", async (adapter) => {
  await insertMonitor(adapter, { id: "a", ...slack() });
  await push(adapter, "a", H, "down");
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  answer = { status: 429, text: "rate_limited", headers: { "retry-after": "600" } };
  assert.equal((await deliverAlerts(adapter, { limits: LIMITS, now: H, log })).retrying, 1);
  await deliverAlerts(adapter, { limits: LIMITS, now: H + 9 * MIN, log });
  assert.equal(received.length, 1, "nothing is sent before the wait is over");
  answer = { status: 404, text: "no_service" };
  assert.equal((await deliverAlerts(adapter, { limits: LIMITS, now: H + 10 * MIN, log })).gaveUp, 1);
  const row = await adapter.prepare("SELECT error FROM alert_status WHERE monitor_id = 'a'").first<{ error: string }>();
  assert.equal(row?.error, "Slack answered HTTP 404: no_service");
  assert.ok(!logs.join("\n").includes("inventedSecret") && !logs.join("\n").includes(base), logs.join("\n"));
});

both("the test alert works, and a private address is refused on Cloudflare", async (adapter) => {
  await insertMonitor(adapter, { id: "a", name: "Website", ...slack() });
  assert.deepEqual(await sendTestAlert(adapter, "a", { limits: LIMITS, now: H }), { ok: true });
  assert.match(String(received[0].body.text), /^Website\nTest alert from Canary/);
  const refused = await sendTestAlert(adapter, "a", { limits: CLOUDFLARE_ALERT_LIMITS, now: H + MIN });
  assert.ok(!refused.ok && refused.error.startsWith("Slack webhook URL refused"), JSON.stringify(refused));
  assert.equal(received.length, 1);
});

test("only an incoming webhook address of Slack is accepted", () => {
  for (const address of [ADDRESS, `https://hooks.slack-gov.com${PATH}`]) assert.ok(isSlackWebhook(address), address);
  for (const address of [
    `http://hooks.slack.com${PATH}`,
    `https://hooks.slack.com:8443${PATH}`,
    `https://hooks.slack.com.example.com${PATH}`,
    `https://slack.com${PATH}`,
    "https://hooks.slack.com/services/T0/B0",
    "https://hooks.slack.com/triggers/T0/123/invented",
    "https://hooks.slack.com/workflows/T0/A0/123/invented",
    "https://example.slack.com/archives/C0",
    "not an address",
  ]) {
    assert.ok(!isSlackWebhook(address), address);
  }
});

test("saving: another address is refused, the saved one is hidden and never carried to another service", async () => {
  const node = limitsFor("node");
  const create = (url: string) =>
    parseCreateBody({ name: "A", type: "push", interval_seconds: 60, notify_type: "slack", notify_webhook_url: url }, node);
  const good = create(ADDRESS);
  assert.ok(good.ok);
  assert.deepEqual([good.value.notify_type, good.value.notify_service], ["webhook", "slack"]);
  const bad = create("https://example.com/inventedSecret");
  assert.ok(!bad.ok && bad.message.includes("not a Slack webhook address") && !bad.message.includes("inventedSecret"));

  const stored = await insertMonitor(sqlite.adapter, slack(ADDRESS));
  const shown = adminMonitor(stored);
  assert.deepEqual([shown.notify_type, shown.notify_webhook_url_set], ["slack", true]);
  assert.ok(!JSON.stringify(shown).includes("inventedSecret"));
  assert.ok(parseUpdateBody({ name: "B" }, stored, node).ok);
  for (const type of ["webhook", "discord", "ntfy"]) assert.ok(!parseUpdateBody({ notify_type: type }, stored, node).ok, type);
});

both("bulk: the address goes to every monitor, and Nothing removes it", async (adapter) => {
  await insertMonitor(adapter, { id: "a", ...slack(ADDRESS) });
  await insertMonitor(adapter, { id: "b", notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" });
  const run = async (alerts: Record<string, unknown>) => {
    const parsed = parseBulkBody({ action: "alerts", ids: ["a", "b"], alerts }, "node");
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
    return [row.notify_type, row.notify_service, row.notify_webhook_url];
  };
  assert.deepEqual(await run({ notify_type: "slack" }), ["b"]);
  assert.deepEqual(await run({ notify_type: "slack", notify_webhook_url: "https://example.com/x" }), ["a", "b"]);
  assert.deepEqual(await run({ notify_type: "slack", notify_webhook_url: `${ADDRESS}2` }), []);
  for (const id of ["a", "b"]) assert.deepEqual(await stored(id), ["webhook", "slack", `${ADDRESS}2`]);
  assert.deepEqual(await run({ notify_type: null }), []);
  assert.deepEqual(await stored("a"), [null, null, null]);
});

both("a copied monitor takes the backup's own Slack channel", async (adapter) => {
  await insertMonitor(adapter, { id: "home", ...slack() });
  await setStandbyForStatement(adapter, "home").run();
  await insertMonitor(adapter, { id: "copy", copied_from: "main-1", sync_alerts: 1, notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" });
  await syncCopiedChannels(adapter, true);
  const copy = await getMonitor(adapter, "copy");
  assert.deepEqual([copy.notify_service, copy.notify_webhook_url], ["slack", `${base}${PATH}`]);
});

test("the form takes no address or token along to another channel", () => {
  const typed = { ...emptyForm(), channel: "ntfy" as const, hook: "https://ntfy.sh/topic", ntfyToken: "tk_a", gotifyToken: "A1", chat: "5" };
  const { channel, hook, ntfyToken, gotifyToken, chat } = withChannel(withChannel(typed, "slack"), "ntfy");
  assert.deepEqual({ channel, hook, ntfyToken, gotifyToken, chat }, { channel: "ntfy", hook: "", ntfyToken: "", gotifyToken: "", chat: "5" });
});

test("the form refuses another address and sends a Slack one", async () => {
  const none = adminMonitor(await insertMonitor(sqlite.adapter, {})) as unknown as ApiMonitor;
  const initial = formFrom(none);
  const build = (hook: string) => buildBody({ ...initial, channel: "slack", hook }, { existing: none, initial, groups: true });
  const wrong = build("https://example.com/x");
  assert.ok("problems" in wrong && /not a Slack webhook address/.test(wrong.problems.hook ?? ""));
  assert.deepEqual(build(` ${ADDRESS} `), { body: { notify_type: "slack", notify_webhook_url: ADDRESS } });
});
