// Email alerts: the SMTP client on both targets, delivery, the API, the form and the bulk change.

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { setDefaultCACertificates } from "node:tls";
import { checkMail, isMailAddress, mailUrl, parseMailUrl, tokenFor, type MailSettings } from "../src/alerts/address.ts";
import { sendToDestination, type Destination, type SendOptions } from "../src/alerts/channels.ts";
import { deliverAlerts } from "../src/alerts/deliver.ts";
import { alertContent, reminderContent, testContent } from "../src/alerts/format.ts";
import { CLOUDFLARE_ALERT_LIMITS, NODE_ALERT_LIMITS, type AlertLimits } from "../src/alerts/limits.ts";
import { nodeMail } from "../src/alerts/node-mail.ts";
import { runScheduledTick, type ScheduledTickReport } from "../src/alerts/run.ts";
import { mailMessage, type MailConnect, type MailSocket } from "../src/alerts/smtp.ts";
import { applyBulk, parseBulkBody } from "../src/api/bulk.ts";
import { limitsFor } from "../src/api/limits.ts";
import { adminMonitor, listMonitorRows, parseCreateBody, parseUpdateBody } from "../src/api/monitors.ts";
import { setStandbyForStatement } from "../src/api/settings.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { app } from "../src/app.ts";
import { apiProblem, buildBody, emptyForm, formFrom, withChannel, withoutChannelProblems, type FormValues } from "../src/client/lib/form.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { CLOUDFLARE_LIMITS } from "../src/scheduler/limits.ts";
import { startNodeScheduler } from "../src/scheduler/node-timer.ts";
import { applyPush, type MonitorRecord, type MonitorState } from "../src/state/engine.ts";
import { syncCopiedChannels } from "../src/sync/channel.ts";
import { getMonitor, insertMonitor, recordingAdapter, resetBackend, resetScheduler, d1, sqlite, useBackends, bothAdapters as both } from "./helpers/backends.ts";
import { startFakeMail, type FakeMail } from "./helpers/fake-mail.ts";
import { makeCertificate } from "./helpers/tls.ts";
import { startWorkerd } from "./helpers/workerd.ts";

const H = 1_700_006_400_000;
const MIN = 60_000;
const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const PASSWORD = "invented pass wörd";
const LIMITS: AlertLimits = { ...NODE_ALERT_LIMITS, timeoutMs: 20_000 };
const OPTIONS: SendOptions = { fetch: () => Promise.reject(new Error("no web request")), connectMail: nodeMail, timeoutMs: 20_000, allowPrivateTargets: true };
const MAIL: MailSettings = { host: "mail.example.com", port: 587, user: "canary@example.com", from: "canary@example.com", to: "you@example.com" };

const certificate = makeCertificate();
let mail: FakeMail;
let tls: FakeMail;
let untrusted: FakeMail;
let runtime: Awaited<ReturnType<typeof startWorkerd>>;

useBackends();
before(async () => {
  setDefaultCACertificates([certificate.cert]);
  mail = await startFakeMail(certificate);
  tls = await startFakeMail(certificate, true);
  untrusted = await startFakeMail(makeCertificate());
  runtime = await startWorkerd(
    `import { connect } from "cloudflare:sockets";
     import { sendMail, mailMessage } from "./alerts/smtp.ts";
     import { workerMail } from "./alerts/worker-mail.ts";
     export default { async fetch(request) {
       const { mail, port, password, text } = await request.json();
       const stop = new AbortController();
       const timer = setTimeout(() => stop.abort(), 10000);
       const socket = workerMail(connect)({ hostname: mail.host, port, encrypted: mail.port === 465 });
       try {
         await sendMail(socket, mail, password, mailMessage(mail, { subject: "S", text }, "id", new Date(0)), stop.signal);
         return Response.json({ ok: true });
       } catch (error) {
         return Response.json({ ok: false, permanent: error.permanent, error: error.message });
       } finally {
         clearTimeout(timer);
         await socket.close().catch(() => undefined);
       }
     } };`,
    ["alerts/smtp.ts", "alerts/worker-mail.ts", "alerts/address.ts", "scheduler/target.ts", "access/ip.ts"],
    certificate.cert,
  );
});
after(async () => {
  await runtime?.stop();
  for (const server of [mail, tls, untrusted]) await server?.close();
});
beforeEach(async () => {
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await resetScheduler(backend.adapter);
  }
  for (const server of [mail, tls, untrusted]) server.reset();
});

const local = (more: Partial<MailSettings> = {}): MailSettings => ({ ...MAIL, host: "127.0.0.1", port: mail.port, ...more });
const destination = (settings: MailSettings, token: string | null = settings.user === "" ? null : PASSWORD): Destination => ({ kind: "email", url: mailUrl(settings), token });
const stored = (settings: MailSettings, password: string | null = PASSWORD): Partial<MonitorRecord> => ({
  notify_type: "webhook",
  notify_service: "email",
  notify_webhook_url: mailUrl(settings),
  notify_ntfy_token: password === null ? null : `smtp://${settings.host}:${settings.port} ${password}`,
});
const content = testContent({ id: "a", name: "Website" }, H);
const send = (settings = local(), what = content, options = OPTIONS) => sendToDestination(destination(settings), what, options);
const push = (adapter: DbAdapter, id: string, at: number, status: MonitorState) => applyPush(adapter, id, { status, message: "", at }, { lastRunAt: null });
const quiet = () => undefined;
const error = (outcome: Awaited<ReturnType<typeof send>>): string => (outcome.ok ? "" : outcome.error);
/** Port 465 cannot be opened in a test, so the connection goes to the fake server's port instead. */
const to = (port: number): MailConnect => (address) => nodeMail({ ...address, port });

test("STARTTLS: the message arrives, and nothing but EHLO and STARTTLS goes unencrypted", async () => {
  assert.deepEqual(await send(), { ok: true, subrequests: 1 });
  assert.deepEqual(mail.commands.slice(0, 2), ["EHLO [127.0.0.1]", "STARTTLS"]);
  assert.ok(mail.commands.slice(2).every((line) => line.startsWith("TLS ")), mail.commands.join("\n"));
  const [{ user, password, from, to, data }] = mail.mails;
  assert.deepEqual({ user, password, from, to }, { user: MAIL.user, password: PASSWORD, from: "<canary@example.com>", to: ["<you@example.com>"] });
  assert.match(data, /^Date: \w{3}, \d\d \w{3} \d{4} [\d:]{8} \+0000\r\nMessage-ID: <[0-9a-f]{32}@example\.com>\r\nFrom: Canary <canary@example\.com>\r\nTo: <you@example\.com>\r\nSubject: Website: test alert from Canary\r\n/);
  assert.match(data, /\r\n\r\nWebsite\r\nTest alert from Canary, 2023-11-15 00:00 UTC\. Alerts for this monitor arrive here\.$/);
});

test("port 465: encrypted from the start, with AUTH LOGIN when PLAIN is not offered", async () => {
  tls.offers = ["AUTH LOGIN CRAM-MD5"];
  assert.deepEqual(await send(local({ port: 465 }), content, { ...OPTIONS, connectMail: to(tls.port) }), { ok: true, subrequests: 1 });
  assert.ok(tls.commands.every((line) => line.startsWith("TLS ")) && !tls.commands.includes("TLS STARTTLS"), tls.commands.join("\n"));
  assert.deepEqual([tls.mails[0].user, tls.mails[0].password], [MAIL.user, PASSWORD]);
});

test("the Workers runtime sends both ways, and checks the certificate and the host name", async () => {
  const run = (server: FakeMail, more: Partial<MailSettings> = {}) => runtime.post({ mail: local({ port: server.port, ...more }), port: server.port, password: PASSWORD, text: "A\n.hidden\nö" });
  assert.deepEqual(await run(mail), { ok: true });
  assert.deepEqual(await run(tls, { port: 465 }), { ok: true });
  for (const server of [mail, tls]) {
    assert.equal(server.mails[0].password, PASSWORD);
    assert.equal(Buffer.from(server.mails[0].data.split("\r\n\r\n")[1], "base64").toString(), "A\r\n.hidden\r\nö");
  }
  for (const [server, more] of [[untrusted, {}], [mail, { host: "localhost" }], [tls, { host: "localhost", port: 465 }]] as const) {
    server.reset();
    const refused = (await run(server, more)) as { ok: boolean; permanent: boolean; error: string };
    assert.deepEqual([refused.ok, refused.permanent], [false, false]);
    assert.match(refused.error, /certificate was not accepted$/);
    assert.ok(!server.commands.some((line) => /AUTH|MAIL/.test(line)), server.commands.join("\n"));
  }
  mail.reset();
  mail.answers.STARTTLS = "220 go\r\n250 AUTH PLAIN";
  assert.match(((await run(mail)) as { error: string }).error, /sent more than it should before encryption/);
  mail.reset();
  mail.answers.AUTH = "535 no";
  assert.deepEqual(await run(mail), { ok: false, permanent: true, error: "the mail server answered 535: it refused the user name or password" });
});

test("Node checks the certificate and the host name, and sends no password without encryption", async () => {
  for (const settings of [local({ port: untrusted.port }), local({ host: "localhost" })]) {
    const outcome = await send(settings);
    assert.ok(!outcome.ok && !outcome.permanent);
    assert.match(outcome.error, /certificate was not accepted \([A-Z_]+\)$/);
  }
  assert.match(error(await send(local({ host: "localhost", port: 465 }), content, { ...OPTIONS, connectMail: to(tls.port) })), /certificate was not accepted/);
  mail.answers.EHLO = "250-mail.example.com\r\n250 AUTH PLAIN LOGIN";
  assert.deepEqual(await send(), { ok: false, subrequests: 1, permanent: true, error: "the mail server does not offer STARTTLS on this port, so nothing was sent" });
  mail.reset();
  mail.answers.STARTTLS = "220 go ahead\r\n235 welcome\r\n250 ok";
  assert.match(error(await send()), /sent more than it should before encryption/);
  mail.reset();
  mail.answers.STARTTLS = "454 not now";
  assert.deepEqual(await send(), { ok: false, subrequests: 1, permanent: false, error: "the mail server answered 454: it refused to start encryption" });
  for (const server of [mail, tls, untrusted]) assert.ok(!server.commands.some((line) => /AUTH|MAIL/.test(line)), server.commands.join("\n"));
});

test("refusals: 5xx is permanent, 4xx is tried again, and the server's words are never shown", async () => {
  for (const [command, code, permanent, words] of [
    ["greeting", 421, false, "it refused the connection"],
    ["greeting", 554, true, "it refused the connection"],
    ["AUTH", 535, true, "it refused the user name or password"],
    ["AUTH", 454, false, "it refused the user name or password"],
    ["MAIL", 553, true, "it refused the sender"],
    ["RCPT", 550, true, "it refused the recipient"],
    ["RCPT", 450, false, "it refused the recipient"],
    ["DATA", 451, false, "it refused the message"],
    ["message", 552, true, "it refused the message"],
    ["message", 451, false, "it refused the message"],
  ] as const) {
    mail.reset();
    mail.answers[command] = `${code}-${PASSWORD}\r\n${code} ${MAIL.user}`;
    assert.deepEqual(await send(), { ok: false, subrequests: 1, permanent, error: `the mail server answered ${code}: ${words}` }, `${command} ${code}`);
  }
  mail.reset();
  mail.answers.RCPT = "251 passed on";
  mail.answers.QUIT = "";
  assert.ok((await send()).ok, "a goodbye without an answer changes nothing");
  mail.answers.greeting = "HTTP/1.1 400 Bad Request";
  assert.equal(error(await send()), "the server did not answer like a mail server");
  mail.reset();
  mail.offers = ["AUTH XOAUTH2"];
  assert.match(error(await send()), /offers no sign-in with a password/);
  assert.ok((await send(local({ user: "" }))).ok, "no sign-in is needed without a user");
  assert.equal(mail.mails[0].user, null);
});

test("a sign-in too long for one command follows on a line of its own", async () => {
  const user = "u".repeat(120);
  const long = "p".repeat(254);
  const signIn = (password: string) => sendToDestination(destination(local({ user }), password), content, OPTIONS);
  assert.ok((await signIn(long)).ok);
  assert.deepEqual([mail.mails[0].user, mail.mails[0].password], [user, long]);
  // The longest that still fits: 11 + 496 characters, and 2 for the line's end.
  assert.ok((await signIn("p".repeat(250))).ok);
  assert.equal(mail.mails[1].password, "p".repeat(250));
  assert.ok(mail.commands.every((line) => line.replace(/^TLS /, "").length <= 510), "RFC 5321 allows 512 with the line's end");
  assert.deepEqual(mail.commands.filter((line) => line.startsWith("TLS AUTH")).map((line) => line.length > "TLS AUTH PLAIN".length), [false, true]);
  // The longest user name and password that can be saved, in letters of 3 bytes.
  const most = { user: "€".repeat(254), password: "€".repeat(512) };
  assert.ok(btoa(`\0${"x".repeat(3 * 254)}\0${"x".repeat(3 * 512)}`).length <= 12_288);
  mail.reset();
  assert.ok((await sendToDestination(destination(local({ user: most.user }), most.password), content, OPTIONS)).ok);
  assert.deepEqual([mail.mails[0].user, mail.mails[0].password], [most.user, most.password]);
});

test("one time limit covers the whole conversation, and every connection is closed", async () => {
  for (const command of ["greeting", "STARTTLS", "AUTH", "message"]) {
    mail.reset();
    mail.answers[command] = "";
    assert.deepEqual(await send(local(), content, { ...OPTIONS, timeoutMs: 300 }), { ok: false, subrequests: 1, permanent: false, error: "no answer within 0.3 seconds" }, command);
  }
  for (let i = 0; i < 100 && mail.open() > 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(mail.open(), 0);
  const gone = await startFakeMail(certificate);
  await gone.close();
  assert.equal(error(await send(local({ port: gone.port }))), "could not connect to the mail server (ECONNREFUSED)");
});

test("a name adds no header, recipient or end of the message, and other letters are encoded", async () => {
  const name = ".\r\nBcc: other@example.com\r\n.\r\nRCPT TO:<other@example.com>\u0000 =?utf-8?B?QQ==?=";
  await send(local(), alertContent({ id: "a", name }, [{ id: 1, from_state: "up", to_state: "down", created_at: H }]));
  const [{ to, data }] = mail.mails;
  assert.deepEqual(to, ["<you@example.com>"]);
  assert.equal(mail.mails.length, 1);
  const [head, body] = data.split("\r\n\r\n");
  assert.deepEqual(head.split("\r\n").filter((line) => !line.startsWith(" ")).map((line) => line.split(":")[0]),
    ["Date", "Message-ID", "From", "To", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding", "Auto-Submitted"]);
  assert.equal(subject(head), ". Bcc: other@example.com . RCPT TO:<other@example.com> =?utf-8?B?QQ==?=: down (was up)");
  assert.equal(body, ". Bcc: other@example.com . RCPT TO:<other@example.com> =?utf-8?B?QQ==?=\r\ndown (was up), 2023-11-15 00:00 UTC");

  // The names are cleaned before they get here; the message does not rely on it.
  const raw = mailMessage(MAIL, { subject: "a\r\nBcc: b@example.com", text: "a\r\n.\r\nQUIT" }, "id", new Date(H));
  assert.match(raw, /\r\nSubject: a {2}Bcc: b@example\.com\r\n/);
  assert.equal(raw.indexOf("\r\n.\r\n"), -1);

  mail.reset();
  const long = "Überwachung 🐤 ".repeat(9).trim();
  await send(local(), reminderContent({ id: "a", name: long }, H, 3, H + 180 * MIN, 1, true));
  const [coded, text] = mail.mails[0].data.split("\r\n\r\n");
  assert.ok(mail.mails[0].data.split("\r\n").every((line) => /^[\x20-\x7e]{0,76}$/.test(line)), mail.mails[0].data);
  assert.equal(subject(coded), `Backup Canary: ${long}: still down, 3 h after it went down`);
  assert.match(Buffer.from(text, "base64").toString(), new RegExp(`^Backup Canary: ${long}\r\n\\(1 earlier change was not sent\\)\r\nstill down`));
});

/** The subject as a mail program reads it. */
function subject(head: string): string {
  const raw = /\r\nSubject: ((?:.|\r\n )*)/.exec(head)![1];
  if (!raw.startsWith("=?")) return raw;
  return raw.split("\r\n ").map((word) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(word)![1], "base64").toString()).join("");
}

test("addresses are checked strictly, and port 25 is refused with the reason", () => {
  for (const good of ["you@example.com", "a.b+c@mail.example.com", "root@localhost"]) assert.ok(isMailAddress(good), good);
  for (const bad of [
    "", "you", "@example.com", "you@", "you@example.com, b@example.com", "<you@example.com>", "a b@example.com", "you@example.com\r\nRCPT TO:<b@example.com>",
    "you@example.com\n", "a@b@example.com", "you@example..com", ".a@example.com", "you@-example.com", '"a"@example.com', "ü@example.com", `${"a".repeat(65)}@example.com`,
  ]) assert.ok(!isMailAddress(bad), bad);
  const reason = (more: Partial<MailSettings>, node = false): string => {
    const checked = checkMail({ ...MAIL, ...more }, node);
    return checked.ok ? "" : `${checked.field} ${checked.reason}`;
  };
  assert.equal(reason({}), "");
  for (const node of [true, false]) assert.match(reason({ port: 25 }, node), /^port cannot be 25: that port is for mail between servers/);
  for (const host of ["10.0.0.5", "0x7f.1", "nas.local", "localhost", "[::1]"]) {
    assert.match(reason({ host }), /^host is refused: private-network/, host);
    assert.equal(reason({ host }, true), "", host);
  }
  assert.match(reason({ host: "104.16.1.1" }), /its own addresses/);
  for (const host of ["https://mail.example.com", "mail.example.com:587", "a@mail.example.com", "mail example.com", "mail.example.com\r\nRCPT"]) assert.match(reason({ host }, true), /^host/, host);
  for (const port of [0, 65_536, 1.5]) assert.match(reason({ port }), /^port/);
  assert.match(reason({ user: "a\0b" }), /^user/);
  const url = mailUrl({ ...MAIL, user: "a&to=b@example.com#?", port: 465 });
  assert.deepEqual(parseMailUrl(url), { ...MAIL, user: "a&to=b@example.com#?", port: 465 });
});

both("a down and a recovery arrive; a refused recipient is given up at once, a 4xx waits", async (adapter) => {
  await insertMonitor(adapter, { id: "a", name: "Website", ...stored(local()) });
  const deliver = (now: number, log: (line: string) => void = quiet) => deliverAlerts(adapter, { limits: LIMITS, now, connectMail: nodeMail, log });
  await push(adapter, "a", H, "down");
  assert.equal((await deliver(H)).sent, 1);
  await push(adapter, "a", H + MIN, "up");
  assert.equal((await deliver(H + MIN)).sent, 1);
  const [down, recovery] = mail.mails.map(({ data }) => subject(data));
  assert.match(down, /^Website: .*down/);
  assert.match(recovery, /^Website: .*1 min/);

  const logs: string[] = [];
  await push(adapter, "a", H + 2 * MIN, "down");
  mail.answers.RCPT = `450 later ${PASSWORD}`;
  assert.equal((await deliver(H + 2 * MIN, (line) => logs.push(line))).retrying, 1);
  mail.answers.RCPT = `550 no such user ${PASSWORD}`;
  assert.equal((await deliver(H + 4 * MIN, (line) => logs.push(line))).gaveUp, 1);
  const row = await adapter.prepare("SELECT error FROM alert_status WHERE monitor_id = 'a'").first<{ error: string }>();
  assert.equal(row?.error, "the mail server answered 550: it refused the recipient");
  assert.ok(!logs.join("\n").includes(PASSWORD), logs.join("\n"));
});

test("the Node timer sends email", async () => {
  await insertMonitor(sqlite.adapter, { id: "a", name: "Website", ...stored(local()) });
  await push(sqlite.adapter, "a", Date.now(), "down");
  const report = await new Promise<ScheduledTickReport>((resolve, reject) => {
    const scheduler = startNodeScheduler(sqlite.adapter, { periodMs: 60_000, alertLimits: LIMITS, onTick: (_tick, whole) => void scheduler.stop().then(() => resolve(whole)), onError: reject });
  });
  assert.equal(report.alerts?.sent, 1);
  assert.match(subject(mail.mails[0]!.data), /^Website: .*down/);
});

both("an answer lost after the message is sent again, with the same Message-ID", async (adapter) => {
  await insertMonitor(adapter, { id: "a", ...stored(local()) });
  await push(adapter, "a", H, "down");
  mail.answers.message = "";
  const options = { connectMail: nodeMail, log: quiet };
  assert.equal((await deliverAlerts(adapter, { ...options, limits: { ...LIMITS, timeoutMs: 1000 }, now: H })).retrying, 1);
  delete mail.answers.message;
  assert.equal((await deliverAlerts(adapter, { ...options, limits: LIMITS, now: H + 2 * MIN })).sent, 1);
  const ids = mail.mails.map(({ data }) => /Message-ID: (.*)/.exec(data)![1]);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

/** A mail server as a Worker sees a silent one: it never opens, and `close()` waits for that. */
function silentMail(): MailSocket {
  const never = new Promise<never>(() => undefined);
  return { opened: never, read: () => never, write: () => never, startTls: () => never, close: () => never };
}

both("silent mail servers take at most 2 connections of a Cloudflare tick, and other alerts still go", async (adapter) => {
  for (let i = 0; i < 6; i += 1) {
    await insertMonitor(adapter, { id: `m${i}`, ...stored({ ...MAIL, host: `mail${i}.example.com` }) });
    await push(adapter, `m${i}`, H, "down");
  }
  await insertMonitor(adapter, { id: "hook", notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" });
  await push(adapter, "hook", H + 1, "down");
  let connections = 0;
  const asked: string[] = [];
  const report = await runScheduledTick(adapter, {
    limits: CLOUDFLARE_LIMITS,
    alertLimits: { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: 50 },
    subrequestLimit: 50,
    heartbeatUrl: "https://beat.example.com/x",
    now: H + MIN,
    log: quiet,
    connectMail: () => {
      connections += 1;
      return silentMail();
    },
    fetch: async (url) => {
      asked.push(new URL(url).hostname);
      return new Response("ok");
    },
  });
  assert.equal(connections, 2);
  assert.deepEqual(asked, ["hooks.example.com", "beat.example.com"]);
  assert.deepEqual([report.alerts?.retrying, report.alerts?.deferred], [2, 4], "four were never claimed");
  assert.equal(report.subrequests, 4);
});

/** A mail server that answers at once, without a network. `took` gets each recipient; `refuse` can answer a message with an error. */
function readyMail(took: (to: string) => void, refuse: (message: string) => string | undefined = () => undefined): MailSocket {
  const answers = ["220 hello"];
  let to = "";
  let message = false;
  return {
    ...silentMail(),
    opened: Promise.resolve(),
    read: async () => new TextEncoder().encode(`${answers.shift()}\r\n`),
    async write(bytes) {
      const text = new TextDecoder().decode(bytes);
      const verb = message ? "message" : text.split(/\s/)[0];
      if (verb === "RCPT") to = /<(.*)>/.exec(text)![1];
      const refused = message ? refuse(text) : undefined;
      if (message && refused === undefined) took(to);
      message = verb === "DATA";
      answers.push({ EHLO: "250-hello\r\n250-STARTTLS\r\n250 AUTH PLAIN", STARTTLS: "220 go", AUTH: "235 in", DATA: "354 go on", message: refused }[verb] ?? "250 ok");
    },
    startTls: async () => undefined,
    close: async () => undefined,
  };
}

/**
 * Ticks under Cloudflare's limits. A host `silent…` or in `silent` never
 * answers, one that starts with `refuses` refuses every message, and one
 * that starts with `hangs` takes the message and never closes.
 */
function cloudflareTicks(adapter: DbAdapter, timeoutMs = 100) {
  const got: string[] = [];
  const tried: string[] = [];
  const silent = new Set<string>();
  const connections = { open: 0, most: 0 };
  const webhooks = { open: 0, most: 0 };
  const tick = (now: number) => {
    // A new invocation: what the last one left open is gone.
    connections.open = 0;
    return runScheduledTick(adapter, {
      limits: CLOUDFLARE_LIMITS,
      alertLimits: { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs },
      subrequestLimit: 50,
      now,
      log: quiet,
      connectMail: ({ hostname }) => {
        tried.push(hostname);
        connections.most = Math.max(connections.most, (connections.open += 1));
        if (hostname.startsWith("silent") || silent.has(hostname)) return silentMail();
        const socket = readyMail((to) => got.push(to), () => (hostname.startsWith("refuses") ? "550 no" : undefined));
        if (hostname.startsWith("hangs")) return { ...socket, close: silentMail().close };
        return {
          ...socket,
          close: async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            connections.open -= 1;
          },
        };
      },
      fetch: async (url) => {
        got.push(new URL(url).pathname);
        webhooks.most = Math.max(webhooks.most, (webhooks.open += 1));
        await new Promise((resolve) => setTimeout(resolve, 5));
        webhooks.open -= 1;
        return new Response("ok");
      },
    });
  };
  return { got, tried, silent, connections, webhooks, tick };
}
const mailStatus = (adapter: DbAdapter, id: string) =>
  adapter.prepare("SELECT attempts, tried_upto, skipped, error FROM alert_status WHERE monitor_id = ?").bind(id).first<Record<string, unknown>>();
/** `count` monitors that went down at `at`, each with its own server and recipient. */
async function downByMail(adapter: DbAdapter, name: string, count: number, at: number, more: Partial<MonitorRecord> = {}): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await insertMonitor(adapter, { id: `${name}${i}`, ...stored({ ...MAIL, host: `${name}${i}.example.com`, to: `${name}${i}@example.com` }), ...more });
    await push(adapter, `${name}${i}`, at, "down");
  }
}

both("9 emails to healthy servers go in one tick, 2 connections at a time", async (adapter) => {
  await downByMail(adapter, "good", 10, H);
  for (let i = 1; i < 12; i += 1) await push(adapter, "good9", H + i, i % 2 === 0 ? "down" : "up");
  const { got, connections, tick } = cloudflareTicks(adapter);
  const { alerts } = await tick(H + 1000);
  assert.deepEqual([alerts?.sent, alerts?.deferred, got.length], [9, 1, 9]);
  assert.equal(connections.most, 2);
  assert.deepEqual({ ...(await mailStatus(adapter, "good9")) }, { attempts: 0, tried_upto: null, skipped: 2, error: null }, "the tenth was not claimed, only trimmed");
});

both("an overdue email goes in the first tick it is due, however many fresh ones there are", async (adapter) => {
  const { got, silent, connections, tick } = cloudflareTicks(adapter);
  await insertMonitor(adapter, { id: "late", ...stored(MAIL) });
  await push(adapter, "late", H, "down");
  silent.add(MAIL.host);
  await tick(H);
  silent.delete(MAIL.host);
  await downByMail(adapter, "good", 9, H);
  let lateAt: number | null = null;
  for (let minute = 1; minute <= 30; minute += 1) {
    if (minute > 1) for (let i = 0; i < 9; i += 1) await push(adapter, `good${i}`, H + minute * MIN, minute % 2 === 0 ? "up" : "down");
    got.length = 0;
    await tick(H + minute * MIN);
    if (got.includes(MAIL.to)) lateAt ??= minute;
    assert.equal(got.length, 9, "the fresh ones still get every other send");
  }
  assert.equal(lateAt, 1);
  assert.equal(connections.most, 2);
});

/** Ticks a minute apart to one mail server and recipient. `answer` is what it says to the message of the monitor `name`. */
function sharedServer(adapter: DbAdapter, answer: (name: string) => string | undefined) {
  const asked: string[] = [];
  const connectMail = () =>
    readyMail(() => undefined, (message) => {
      asked.push(/Subject: (\w+)/.exec(message)![1]);
      return answer(asked.at(-1)!);
    });
  const add = (name: string) => insertMonitor(adapter, { id: name, name, ...stored(MAIL) });
  const tick = (now: number) => deliverAlerts(adapter, { limits: CLOUDFLARE_ALERT_LIMITS, now, log: quiet, connectMail });
  return { asked, add, tick };
}

both("a retry goes before newer emails to the same server, also when that one refuses them for good", async (adapter) => {
  let tries = 0;
  const { asked, add, tick } = sharedServer(adapter, (name) => (name === "b" ? "550 no" : (tries += 1) === 1 ? "451 later" : undefined));
  for (const name of ["a", "b"]) {
    await add(name);
    await push(adapter, name, H, "down");
  }
  for (let minute = 0; minute <= 60; minute += 1) {
    if (minute > 0) await push(adapter, "b", H + minute * MIN, minute % 2 === 0 ? "down" : "up");
    await tick(H + minute * MIN);
  }
  assert.equal(asked[2], "a", "in the first tick it is due");
  assert.equal(tries, 2);
  assert.ok(asked.length > 60, "the other one keeps its turns");
});

both("a monitor that changes every minute gets its turn at a failing mail server that 30 others share", async (adapter) => {
  const { asked, add, tick } = sharedServer(adapter, () => "451 later");
  for (let i = 0; i < 30; i += 1) {
    await add(`other${i}`);
    await push(adapter, `other${i}`, H, "down");
  }
  await add("busy");
  // It sent before, so its last send counts once its oldest alerts are trimmed.
  await adapter.prepare("INSERT INTO alert_status (monitor_id, claimed_at) VALUES ('busy', ?)").bind(H - MIN).run();
  for (let minute = 0; minute <= 35; minute += 1) {
    await push(adapter, "busy", H + minute * MIN, minute % 2 === 0 ? "down" : "up");
    await tick(H + minute * MIN);
  }
  assert.ok(asked.includes("busy"), asked.join());
  assert.equal(new Set(asked).size, 31, "and so does everyone else");
});

both("after a silent mail server no further connection is opened in the tick, not even for a reminder", async (adapter) => {
  const { got, tried, tick } = cloudflareTicks(adapter);
  await downByMail(adapter, "good", 3, H, { remind_hours: 1 });
  await insertMonitor(adapter, { id: "hook", notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x", remind_hours: 1 });
  await push(adapter, "hook", H, "down");
  await tick(H);
  assert.equal(got.splice(0).length, 4);
  const later = H + 61 * MIN;
  await downByMail(adapter, "silent", 1, later);
  await downByMail(adapter, "fresh", 3, later);
  tried.length = 0;
  const report = await tick(later);
  // Two emails that go at the same time can connect in either order.
  assert.deepEqual(tried.sort(), ["fresh0.example.com", "silent0.example.com"]);
  assert.deepEqual(got.splice(0), ["fresh0@example.com", "/x"]);
  assert.deepEqual([report.alerts?.retrying, report.alerts?.deferred, report.reminders?.sent, report.reminders?.failed, report.reminders?.deferred], [1, 2, 1, 0, 3]);
  assert.equal(await mailStatus(adapter, "fresh1"), null, "what was not sent was not claimed");
  // The silent one waits for its second attempt now. Reminders get 2 connections a tick.
  await tick(later + MIN / 2);
  assert.deepEqual(got.splice(0).sort(), ["fresh1@example.com", "fresh2@example.com", "good0@example.com", "good1@example.com"]);
  await tick(later + MIN / 2 + 1000);
  assert.deepEqual(got, ["good2@example.com"]);
});

both("a refused message does not stop the emails after it, and a connection that does not close does", async (adapter) => {
  await downByMail(adapter, "refuses", 2, H);
  await downByMail(adapter, "hangs", 1, H + 1);
  await downByMail(adapter, "good", 2, H + 2);
  const { got, connections, tick } = cloudflareTicks(adapter);
  const { alerts } = await tick(H + MIN);
  assert.deepEqual([alerts?.gaveUp, alerts?.sent, alerts?.deferred], [2, 2, 1], "the message that was taken counts as sent");
  assert.deepEqual(got.sort(), ["good0@example.com", "hangs0@example.com"]);
  assert.equal(connections.most, 2);
});

both("when a later wave cannot be claimed, the emails already sent are recorded", async (adapter) => {
  await downByMail(adapter, "good", 4, H);
  let claims = 0;
  const failing: DbAdapter = {
    prepare: (query) => adapter.prepare(query),
    batch: async <T,>(statements: Parameters<DbAdapter["batch"]>[0]) => {
      // The two reads come first, then a claim for each wave.
      claims += 1;
      if (claims === 3) throw new Error("D1_ERROR: made up");
      return adapter.batch<T>(statements);
    },
  };
  const got: string[] = [];
  const deliver = (db: DbAdapter, now: number) =>
    deliverAlerts(db, { limits: { ...CLOUDFLARE_ALERT_LIMITS, timeoutMs: 1000 }, now, log: quiet, connectMail: () => readyMail((to) => got.push(to)) });
  const report = await deliver(failing, H);
  assert.deepEqual([report.sent, report.deferred], [2, 2]);
  await deliver(adapter, H + 1000);
  assert.deepEqual(got.sort(), [0, 1, 2, 3].map((i) => `good${i}@example.com`));
});

both("50 emails to 50 silent servers cost 8 rows each, however long they wait for their turn", async (adapter, backend) => {
  const { adapter: counted, rowsWritten, reset } = recordingAdapter(adapter);
  const { tried, tick } = cloudflareTicks(counted, 2);
  let gaveUp = 0;
  /** Three hours of whole ticks, and the rows they write. */
  const hours = async (from: number): Promise<number> => {
    reset();
    for (let minute = 0; minute < 180; minute += 1) gaveUp += (await tick(from + minute * MIN)).alerts?.gaveUp ?? 0;
    return rowsWritten();
  };
  // An hour of history first, so that both periods close three hours of the same day.
  const start = H + 61 * MIN;
  for (let i = 0; i < 50; i += 1) {
    await insertMonitor(adapter, { id: `m${i}`, interval_seconds: 86_400, ...stored({ ...MAIL, host: `silent${i}.example.com` }) });
    await push(adapter, `m${i}`, H, "up");
  }
  await tick(start - MIN);
  for (let i = 0; i < 50; i += 1) await push(adapter, `m${i}`, start, "down");
  const wave = await hours(start);
  assert.deepEqual([gaveUp, tried.length], [50, 250], "5 attempts each");
  const idle = await hours(start + 180 * MIN);
  assert.equal(tried.length, 250);
  // 5 claims, 1 more for the first, the give-up and the alert's delete, as docs/SPEC.md says.
  if (backend === "d1") assert.equal(wave - idle, 50 * 8);
});

both("silent mail servers leave the other channels their sends", async (adapter) => {
  await downByMail(adapter, "silent", 10, H);
  for (let i = 0; i < 9; i += 1) {
    await insertMonitor(adapter, { id: `h${i}`, notify_type: "webhook", notify_webhook_url: `https://hooks.example.com/${i}` });
    await push(adapter, `h${i}`, H + 1000, "down");
  }
  const { got, webhooks, tick } = cloudflareTicks(adapter);
  await tick(H + MIN);
  assert.equal(got.length, 7);
  assert.equal(webhooks.most, 5, "all places are used at once");
  await tick(H + 2 * MIN);
  assert.equal(got.length, 9);
});

both("the test alert works through the API, and a private address is refused on Cloudflare", async (adapter, backend) => {
  await insertMonitor(adapter, { id: "a", name: "Website", ...stored(local()) });
  const test = async (env: Partial<ApiBindings>) => {
    const response = await app.request("https://canary.example/api/v1/monitors/a/test-alert", { method: "POST", headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } }, { DB: adapter, ADMIN_TOKEN, CONNECT_MAIL: nodeMail, ...env });
    return { status: response.status, text: await response.text() };
  };
  if (backend === "sqlite") {
    assert.deepEqual(await test({ TARGET: "node" }), { status: 200, text: '{"ok":true}' });
    assert.equal(subject(mail.mails[0].data), "Website: test alert from Canary");
    return;
  }
  const refused = await test({ TARGET: "cloudflare" });
  assert.equal(refused.status, 502);
  assert.match(refused.text, /email settings refused: host is refused: private-network/);
  assert.equal(mail.commands.length, 0);
});

const node = limitsFor("node");
const FIELDS = { notify_email_host: "Mail.example.com", notify_email_port: 587, notify_email_user: MAIL.user, notify_email_password: PASSWORD, notify_email_from: MAIL.from, notify_email_to: MAIL.to };

test("saving: the settings are shown again, the password never, and it stays with its server", async () => {
  const create = (more: Record<string, unknown>, limits = node) => parseCreateBody({ name: "A", type: "push", interval_seconds: 60, notify_type: "email", ...FIELDS, ...more }, limits);
  const good = create({});
  assert.ok(good.ok, JSON.stringify(good));
  assert.deepEqual([good.value.notify_type, good.value.notify_service, good.value.notify_webhook_url], ["webhook", "email", mailUrl(MAIL)]);
  for (const [more, message] of [
    [{ notify_email_port: 25 }, /^notify_email_port cannot be 25/],
    [{ notify_email_port: "587" }, /^notify_email_port must be a number/],
    [{ notify_email_host: null }, /^notify_email_host is required/],
    [{ notify_email_to: "you@example.com\r\nBcc: b@example.com" }, /^notify_email_to must be one email address/],
    [{ notify_email_password: null }, /^notify_email_password is required with notify_email_user/],
    [{ notify_email_user: null }, /^notify_email_user is required with notify_email_password/],
    [{ notify_email_password: "a\r\nb" }, /control characters/],
    [{ notify_webhook_url: "https://example.com/x" }, /^notify_webhook_url is not for/],
    [{ notify_type: "slack" }, /only for notify_type email/],
    [{ notify_type: null }, /only for notify_type email/],
  ] as const) {
    const bad = create(more);
    assert.ok(!bad.ok, JSON.stringify(more));
    assert.match(bad.message, message);
    assert.ok(!bad.message.includes(PASSWORD));
  }
  const home = create({ notify_email_host: "192.168.1.5" }, limitsFor("cloudflare"));
  assert.ok(!home.ok && /^notify_email_host is refused: private-network/.test(home.message));
  assert.ok(create({ notify_email_host: "192.168.1.5" }).ok);

  const row = await insertMonitor(sqlite.adapter, stored(MAIL));
  const shown = adminMonitor(row);
  assert.deepEqual(
    [shown.notify_type, shown.notify_email_password_set, shown.notify_email_host, shown.notify_email_port, shown.notify_email_user, shown.notify_email_from, shown.notify_email_to, shown.notify_webhook_url_set],
    ["email", true, MAIL.host, 587, MAIL.user, MAIL.from, MAIL.to, false],
  );
  assert.ok(!JSON.stringify(shown).includes(PASSWORD));

  const update = (body: Record<string, unknown>) => parseUpdateBody(body, row, node);
  const token = (body: Record<string, unknown>) => {
    const parsed = update(body);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return tokenFor(parsed.value.config.notify_webhook_url, parsed.value.config.notify_ntfy_token);
  };
  assert.equal(token({ name: "B" }), PASSWORD);
  assert.equal(token({ notify_email_to: "other@example.com" }), PASSWORD);
  for (const moved of [{ notify_email_host: "mail.example.org" }, { notify_email_port: 2525 }, { notify_email_port: 465 }]) {
    const refused = update(moved);
    assert.ok(!refused.ok && /^notify_email_password is required/.test(refused.message), JSON.stringify(refused));
    assert.equal(token({ ...moved, notify_email_password: "new" }), "new");
  }
  assert.equal(token({ notify_email_user: null }), null);
  const open = await insertMonitor(sqlite.adapter, stored({ ...MAIL, user: "" }, null));
  for (const more of [{}, { notify_type: "email" }, { notify_email_to: "other@example.com" }]) {
    const unused = parseUpdateBody({ notify_email_password: "new", ...more }, open, node);
    assert.ok(!unused.ok && /^notify_email_user is required with notify_email_password/.test(unused.message), JSON.stringify(unused));
  }
  for (const type of ["webhook", "slack", "ntfy"]) assert.ok(!update({ notify_type: type }).ok, type);
  const moved = update({ notify_type: "ntfy", notify_webhook_url: "https://mail.example.com:587/topic" });
  assert.ok(moved.ok && moved.value.config.notify_ntfy_token === null);
});

both("bulk: the settings go to every monitor, and Nothing removes them", async (adapter) => {
  await insertMonitor(adapter, { id: "a", ...stored({ ...MAIL, to: "old@example.com" }) });
  await insertMonitor(adapter, { id: "b", notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" });
  const run = async (alerts: Record<string, unknown>) => {
    const parsed = parseBulkBody({ action: "alerts", ids: ["a", "b"], alerts }, "node");
    assert.ok(parsed.ok, JSON.stringify(parsed));
    const options = { rows: await listMonitorRows(adapter), limits: node, readOnlyCopies: false, readOnlyMessage: "", context: { lastRunAt: null }, now: H };
    return (await applyBulk(adapter, parsed.value, options)).map((entry) => entry.id);
  };
  const row = async (id: string) => {
    const { notify_type, notify_service, notify_webhook_url, notify_ntfy_token } = await getMonitor(adapter, id);
    return [notify_type, notify_service, notify_webhook_url, tokenFor(notify_webhook_url, notify_ntfy_token)];
  };
  assert.deepEqual(await run({ notify_type: "email", notify_email_to: MAIL.to }), ["b"], "b has no server to add it to");
  assert.deepEqual(await row("a"), ["webhook", "email", mailUrl(MAIL), PASSWORD]);
  assert.deepEqual(await run({ notify_type: "email", ...FIELDS, notify_email_host: "mail.example.org", notify_email_password: "new" }), []);
  for (const id of ["a", "b"]) assert.deepEqual(await row(id), ["webhook", "email", mailUrl({ ...MAIL, host: "mail.example.org" }), "new"]);
  assert.deepEqual(await run({ notify_type: null }), []);
  assert.deepEqual(await row("a"), [null, null, null, null]);
});

both("a copied monitor takes the backup's own email channel", async (adapter) => {
  await insertMonitor(adapter, { id: "home", ...stored(MAIL) });
  await setStandbyForStatement(adapter, "home").run();
  await insertMonitor(adapter, { id: "copy", copied_from: "main-1", sync_alerts: 1, notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" });
  await syncCopiedChannels(adapter, true);
  const copy = await getMonitor(adapter, "copy");
  assert.deepEqual([copy.notify_service, copy.notify_webhook_url, tokenFor(copy.notify_webhook_url, copy.notify_ntfy_token)], ["email", mailUrl(MAIL), PASSWORD]);
});

const TYPED: Partial<FormValues> = { channel: "email", mailHost: MAIL.host, mailPort: "587", mailUser: MAIL.user, mailPass: PASSWORD, mailFrom: MAIL.from, mailTo: MAIL.to };

test("the form: every problem at once, only what was touched, and a password only with its server", async () => {
  const none = adminMonitor(await insertMonitor(sqlite.adapter, {})) as unknown as ApiMonitor;
  const saved = adminMonitor(await insertMonitor(sqlite.adapter, stored(MAIL))) as unknown as ApiMonitor;
  const build = (existing: ApiMonitor, change: Partial<FormValues>, platform?: "cloudflare" | "node") => {
    const initial = formFrom(existing);
    return buildBody({ ...initial, ...change }, { existing, initial, groups: true, installation: platform && ({ platform } as never) });
  };
  assert.deepEqual(build(none, TYPED), { body: { notify_type: "email", ...FIELDS, notify_email_host: MAIL.host } });
  const empty = build(none, { channel: "email", mailUser: "me" });
  assert.deepEqual("problems" in empty && Object.keys(empty.problems).sort(), ["mailFrom", "mailHost", "mailPass", "mailTo"]);
  const wrong = build(none, { ...TYPED, mailPort: "25", mailHost: "nas" }, "cloudflare");
  assert.ok("problems" in wrong && /Cloudflare cannot reach/.test(wrong.problems.mailHost ?? "") && /Port 25 is for mail between servers/.test(wrong.problems.mailPort ?? ""));

  assert.deepEqual(build(saved, { name: "B" }), { body: { name: "B" } });
  assert.deepEqual(build(saved, { mailTo: "b@example.com" }), { body: { notify_email_to: "b@example.com" } });
  assert.deepEqual(build(saved, { mailPass: "new" }), { body: { notify_email_host: MAIL.host, notify_email_port: 587, notify_email_password: "new" } });
  const moved = build(saved, { mailHost: "mail.example.org" });
  assert.ok("problems" in moved && /another server or port/.test(moved.problems.mailPass ?? ""));
  assert.equal(apiProblem("invalid_request", "notify_email_port cannot be 25: x", "push").field, "mailPort");
  assert.equal(apiProblem("invalid_request", "notify_email_password is required with x", "push").field, "mailPass");
});

test("another channel takes nothing along, and its problems go with the last one", () => {
  const typed: FormValues = { ...emptyForm(), ...TYPED, hook: "https://ntfy.sh/topic" };
  const back = withChannel(withChannel(typed, "slack"), "email");
  assert.deepEqual(back, { ...emptyForm(), channel: "email" });
  const saved = { ...typed, mailPass: "" };
  assert.deepEqual(withChannel(withChannel(typed, "slack", saved), "email", saved), { ...saved, hook: "" });
  assert.deepEqual(withoutChannelProblems({ name: "n", hook: "h", ntfyToken: "t", chat: "c", mailHost: "m" }), { name: "n" });
});
