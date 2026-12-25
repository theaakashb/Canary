import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { bindToken, gotifySendAddress } from "../src/alerts/address.ts";
import { sendToDestination } from "../src/alerts/channels.ts";
import { deliverAlerts } from "../src/alerts/deliver.ts";
import { reminderContent } from "../src/alerts/format.ts";
import { CLOUDFLARE_ALERT_LIMITS, NODE_ALERT_LIMITS, type AlertLimits } from "../src/alerts/limits.ts";
import { sendTestAlert } from "../src/alerts/test-alert.ts";
import { applyBulk, parseBulkBody } from "../src/api/bulk.ts";
import { limitsFor } from "../src/api/limits.ts";
import { adminMonitor, listMonitorRows, parseCreateBody, parseUpdateBody } from "../src/api/monitors.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import { buildBody, formFrom } from "../src/client/lib/form.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { applyPush, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import { syncCopiedChannels } from "../src/sync/channel.ts";
import { createD1Backend, createSqliteBackend, getMonitor, insertMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";

const H = 1_700_006_400_000;
const MIN = 60_000;
const TOKEN = "A-invented.app_token";
const LIMITS: AlertLimits = { ...NODE_ALERT_LIMITS, timeoutMs: 20_000 };

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: { title?: unknown; message?: unknown; priority?: unknown; extras?: unknown };
}

let d1: TestBackend;
let sqlite: TestBackend;
let server: Server;
let base: string;
const received: Received[] = [];
/** Answers every request with this status instead, when set. */
let forced: number | null = null;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  // Answers like Gotify's POST /message: 401 without a known token, 400 without a message.
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    request.on("end", () => {
      const path = request.url ?? "";
      const body = JSON.parse(text) as Received["body"];
      received.push({ path, headers: request.headers, body });
      const answer = (status: number, json: unknown, headers = {}) =>
        response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(json));
      if (forced !== null) return answer(forced, {}, forced === 302 ? { location: `${base}/elsewhere` } : {});
      if (request.method !== "POST" || !path.endsWith("/message")) return answer(404, { error: "Not Found" });
      const token = request.headers["x-gotify-key"];
      if (token !== TOKEN) return answer(401, { error: "Unauthorized", errorDescription: `bad token ${String(token)}` });
      if (typeof body.message !== "string" || body.message === "") return answer(400, { error: "Bad Request" });
      answer(200, { id: received.length, appid: 1, ...body });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await d1.close();
  await sqlite.close();
  server.closeAllConnections();
  server.close();
});
beforeEach(async () => {
  for (const backend of [d1, sqlite]) await resetBackend(backend.adapter);
  received.length = 0;
  forced = null;
});

function both(name: string, fn: (adapter: DbAdapter) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter));
}

const gotify = (token = TOKEN, address = base): Partial<MonitorRecord> => ({
  notify_type: "webhook",
  notify_service: "gotify",
  notify_webhook_url: address,
  notify_ntfy_token: bindToken(address, token),
});
const push = (adapter: DbAdapter, id: string, at: number, status: MonitorState) =>
  applyPush(adapter, id, { status, message: "", at }, { lastRunAt: null });

both("a down and a recovery reach Gotify as plain text, the token only in its header", async (adapter) => {
  const name = "**[Shop](https://example.com)** <img src=x>\nfake line";
  await insertMonitor(adapter, { id: "a", name, ...gotify() });
  await push(adapter, "a", H, "down");
  const first = await deliverAlerts(adapter, { limits: LIMITS, now: H, log: () => undefined });
  assert.deepEqual([first.sent, first.subrequests], [1, 1]);
  await push(adapter, "a", H + MIN, "up");
  await deliverAlerts(adapter, { limits: LIMITS, now: H + MIN, log: () => undefined });
  assert.equal(received.length, 2);
  for (const { path, headers, body } of received) {
    assert.equal(path, "/message");
    assert.equal(headers["x-gotify-key"], TOKEN);
    assert.equal(headers.authorization, undefined);
    assert.equal(body.title, "**[Shop](https://example.com)** <img src=x> fake line");
    assert.deepEqual(body.extras, { "client::display": { contentType: "text/plain" } });
    assert.ok(!JSON.stringify(body).includes(TOKEN));
  }
  assert.match(String(received[0].body.message), /^down.*UTC$/i);
  assert.match(String(received[1].body.message), /^recovered.*UTC$/);
  assert.deepEqual(received.map((r) => r.body.priority), [8, 5]);
});

test("a reminder has the lower priority, and the longest text fits", async () => {
  const destination = { kind: "gotify", url: base, token: TOKEN } as const;
  const options = { fetch: (input: string, init: RequestInit) => fetch(input, init), timeoutMs: 20_000, allowPrivateTargets: true };
  const content = reminderContent({ id: "a", name: "é".repeat(200) }, H, 3, H + 180 * MIN, 1, true);
  assert.ok((await sendToDestination(destination, content, options)).ok);
  const { title, message, priority } = received[0].body;
  assert.equal(priority, 5);
  assert.ok(Array.from(String(title)).length === "Backup Canary: ".length + 128 && String(title).startsWith("Backup Canary: é"));
  assert.match(String(message), /^\(1 earlier change was not sent\)\nstill down, 3 h/);
});

both("a wrong token is given up at once with a clear message; a server error is retried", async (adapter) => {
  await insertMonitor(adapter, { id: "wrong", ...gotify("A-other") });
  await push(adapter, "wrong", H, "down");
  const logs: string[] = [];
  const report = await deliverAlerts(adapter, { limits: LIMITS, now: H, log: (line) => logs.push(line) });
  assert.deepEqual([report.gaveUp, report.retrying], [1, 0]);
  const row = await adapter.prepare("SELECT error FROM alert_status WHERE monitor_id = 'wrong'").first<{ error: string }>();
  assert.equal(row?.error, "Gotify answered HTTP 401: the app token is wrong or was deleted");
  assert.ok(!logs.join("\n").includes("A-other") && !logs.join("\n").includes(base), logs.join("\n"));

  await insertMonitor(adapter, { id: "later", ...gotify() });
  await push(adapter, "later", H, "down");
  forced = 503;
  const second = await deliverAlerts(adapter, { limits: LIMITS, now: H, log: () => undefined });
  assert.deepEqual([second.gaveUp, second.retrying], [0, 1]);
});

both("the test alert works; a redirect is not followed and a private address is refused on Cloudflare", async (adapter) => {
  await insertMonitor(adapter, { id: "a", name: "Website", ...gotify() });
  assert.deepEqual(await sendTestAlert(adapter, "a", { limits: LIMITS, now: H }), { ok: true });
  assert.equal(received[0].body.title, "Website");
  assert.equal(received[0].body.priority, 5);
  forced = 302;
  const moved = await sendTestAlert(adapter, "a", { limits: LIMITS, now: H + MIN });
  assert.ok(!moved.ok && moved.error === "Gotify answered HTTP 302; redirects are not followed", JSON.stringify(moved));
  assert.equal(received.length, 2);
  const refused = await sendTestAlert(adapter, "a", { limits: CLOUDFLARE_ALERT_LIMITS, now: H + 2 * MIN });
  assert.ok(!refused.ok && refused.error.startsWith("Gotify URL refused"), JSON.stringify(refused));
  assert.equal(received.length, 2);
});

test("the token never follows an address changed by an older version", async () => {
  const other = base.replace("127.0.0.1", "localhost");
  await insertMonitor(sqlite.adapter, { id: "a", ...gotify(), notify_webhook_url: other });
  const result = await sendTestAlert(sqlite.adapter, "a", { limits: LIMITS, now: H });
  assert.ok(!result.ok && result.error === "the Gotify app token is missing", JSON.stringify(result));
  assert.equal(received.length, 0);
});

test("messages go to /message under the server's address", () => {
  for (const [address, sent] of [
    ["https://g.example.com", "https://g.example.com/message"],
    ["https://g.example.com/", "https://g.example.com/message"],
    ["https://g.example.com/message", "https://g.example.com/message"],
    ["https://example.com/gotify//", "https://example.com/gotify/message"],
    ["https://example.com/gotify/message/", "https://example.com/gotify/message"],
    ["https://example.com/gotify//message//", "https://example.com/gotify/message"],
    // Slashes inside the path are kept, however many.
    [`https://example.com/a${"/".repeat(1900)}b/`, `https://example.com/a${"/".repeat(1900)}b/message`],
    ["https://example.com/mymessage", "https://example.com/mymessage/message"],
  ]) {
    assert.equal(gotifySendAddress(address), sent);
  }
});

test("saving: the token is required, hidden, and dropped with a message when the server changes", async () => {
  const node = limitsFor("node");
  const create = (extra: Record<string, unknown>, limits = node) =>
    parseCreateBody({ name: "A", type: "push", interval_seconds: 60, notify_type: "gotify", ...extra }, limits);
  const good = create({ notify_webhook_url: "https://g.example.com", notify_gotify_token: TOKEN });
  assert.ok(good.ok);
  assert.equal(good.value.notify_ntfy_token, `https://g.example.com ${TOKEN}`);
  for (const [extra, says, limits] of [
    [{ notify_webhook_url: "https://g.example.com" }, /^notify_gotify_token is required/, node],
    [{ notify_gotify_token: TOKEN }, /^notify_webhook_url is required/, node],
    [{ notify_webhook_url: "https://g.example.com", notify_gotify_token: "A bad" }, /spaces/, node],
    [{ notify_webhook_url: `https://g.example.com/message?token=${TOKEN}`, notify_gotify_token: TOKEN }, /without \? or #/, node],
    [{ notify_webhook_url: "https://g.example.com", notify_ntfy_token: TOKEN }, /only for notify_type ntfy/, node],
    [{ notify_type: "ntfy", notify_webhook_url: "https://ntfy.sh/a", notify_gotify_token: TOKEN }, /only for notify_type gotify/, node],
    [{ notify_webhook_url: "http://192.168.1.5", notify_gotify_token: TOKEN }, /refused/, limitsFor("cloudflare")],
  ] as const) {
    const parsed = create(extra, limits);
    assert.ok(!parsed.ok && says.test(parsed.message), JSON.stringify([extra, parsed]));
    assert.ok(!parsed.message.includes(TOKEN) && !parsed.message.includes("A bad"));
  }

  const stored = await insertMonitor(sqlite.adapter, gotify(TOKEN, "https://g.example.com"));
  const shown = adminMonitor(stored);
  assert.deepEqual([shown.notify_type, shown.notify_gotify_token_set, shown.notify_ntfy_token_set], ["gotify", true, false]);
  assert.ok(!JSON.stringify(shown).includes(TOKEN) && !JSON.stringify(shown).includes("g.example.com"));

  const update = (body: Record<string, unknown>) => parseUpdateBody(body, stored, node);
  const samePlace = update({ notify_webhook_url: "https://g.example.com/sub" });
  assert.ok(samePlace.ok && samePlace.value.config.notify_ntfy_token === `https://g.example.com ${TOKEN}`);
  for (const address of ["https://other.example.com", "http://g.example.com", "https://g.example.com:8443"]) {
    const moved = update({ notify_webhook_url: address });
    assert.ok(!moved.ok && /^notify_gotify_token is required.*dropped/.test(moved.message), address);
  }
  assert.ok(update({ notify_webhook_url: "https://other.example.com", notify_gotify_token: "A-new" }).ok);
  assert.ok(!update({ notify_gotify_token: null }).ok);
  assert.ok(update({ name: "B" }).ok);
  // Another service on the same server gets neither the address nor the token.
  assert.ok(!update({ notify_type: "ntfy" }).ok);
  const ntfy = update({ notify_type: "ntfy", notify_webhook_url: "https://g.example.com/topic" });
  assert.ok(ntfy.ok && ntfy.value.config.notify_ntfy_token === null);
  // A row an older version left without its token can still be paused and renamed.
  const lost = await insertMonitor(sqlite.adapter, { ...gotify(), notify_ntfy_token: null });
  assert.ok(parseUpdateBody({ paused: true, name: "C" }, lost, node).ok);
});

both("bulk: address and token go to every monitor, and never from one to another", async (adapter) => {
  await insertMonitor(adapter, { id: "a", ...gotify("A-one", "https://one.example.com") });
  await insertMonitor(adapter, { id: "b", ...gotify("A-two", "https://two.example.com") });
  await insertMonitor(adapter, { id: "none" });
  const run = async (alerts: Record<string, unknown>) => {
    const parsed = parseBulkBody({ action: "alerts", ids: ["a", "b", "none"], alerts }, "node");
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
  const tokens = async () => Promise.all(["a", "b", "none"].map(async (id) => (await getMonitor(adapter, id)).notify_ntfy_token));
  assert.deepEqual(await run({ notify_type: "gotify" }), ["none"]);
  assert.deepEqual(await tokens(), ["https://one.example.com A-one", "https://two.example.com A-two", null]);
  assert.deepEqual(await run({ notify_type: "gotify", notify_gotify_token: "A-three" }), ["none"]);
  assert.deepEqual(await tokens(), ["https://one.example.com A-three", "https://two.example.com A-three", null]);
  // Only the monitor already on that server keeps its token; the others are refused and unchanged.
  assert.deepEqual(await run({ notify_type: "gotify", notify_webhook_url: "https://one.example.com/x" }), ["b", "none"]);
  assert.deepEqual(await run({ notify_type: "gotify", notify_webhook_url: "https://g.example.com", notify_gotify_token: "A-new" }), []);
  assert.deepEqual(await tokens(), Array(3).fill("https://g.example.com A-new"));
  assert.deepEqual(await run({ notify_type: null }), []);
  assert.deepEqual(await tokens(), [null, null, null]);
});

both("a copied monitor takes the backup's own Gotify channel", async (adapter) => {
  await insertMonitor(adapter, { id: "home", ...gotify() });
  await setStandbyForStatement(adapter, "home").run();
  await insertMonitor(adapter, { id: "copy", copied_from: "main-1", sync_alerts: 1, notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" });
  await syncCopiedChannels(adapter, true);
  const copy = await getMonitor(adapter, "copy");
  assert.deepEqual([copy.notify_service, copy.notify_webhook_url, copy.notify_ntfy_token], ["gotify", base, bindToken(base, TOKEN)]);
});

test("the form asks for the token once and sends it in its own field", async () => {
  const none = adminMonitor(await insertMonitor(sqlite.adapter, {})) as unknown as ApiMonitor;
  const initial = formFrom(none);
  const build = (values: Partial<typeof initial>, existing = none, from = initial) =>
    buildBody({ ...from, ...values }, { existing, initial: from, groups: true });
  const missing = build({ channel: "gotify", hook: "https://g.example.com" });
  assert.ok("problems" in missing && missing.problems.gotifyToken);
  const query = build({ channel: "gotify", hook: "https://g.example.com/message?token=x", gotifyToken: TOKEN });
  assert.ok("problems" in query && query.problems.hook);
  assert.deepEqual(build({ channel: "gotify", hook: "https://g.example.com", gotifyToken: ` ${TOKEN} ` }), {
    body: { notify_type: "gotify", notify_webhook_url: "https://g.example.com", notify_gotify_token: TOKEN },
  });
  const saved = adminMonitor(await insertMonitor(sqlite.adapter, gotify())) as unknown as ApiMonitor;
  assert.deepEqual(build({ hook: "https://g.example.com/sub" }, saved, formFrom(saved)), { body: { notify_webhook_url: "https://g.example.com/sub" } });
});
