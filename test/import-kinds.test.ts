// The monitor kinds and alert services the Uptime Kuma import takes over, from
// made-up v1 and v2 databases and a v1 backup through to the stored monitor.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, beforeEach, test } from "node:test";
import initSqlJs from "sql.js";
import { app } from "../src/app.ts";
import { REMIND_HOURS } from "../src/api/monitors.ts";
import { api, setRequest } from "../src/client/lib/api.ts";
import { ApiError } from "../src/client/lib/problem.ts";
import { buildBody, emptyForm, type FormValues } from "../src/client/lib/form.ts";
import { ImportController } from "../src/client/lib/import-page.ts";
import { alertDestination, applyCorrection, createImportRun, defaultSelection, planImport, runImport, type Correction, type ImportApi } from "../src/client/lib/import.ts";
import { buildMonitorViews, hasLoginChoice, monitorTypeLabel, secretChoice, shortSkipReason } from "../src/client/lib/import-view.ts";
import type { ApiInstallation, ApiMonitor } from "../src/client/lib/types.ts";
import { buildPreview, readKumaSnapshot, type CreateMonitorRequest, type KumaPreview, type SqlJsStatic } from "../src/import/kuma.ts";
import { portUrl } from "../src/scheduler/target.ts";
import { REMIND_CHOICES, plainJsonPath } from "../src/import/kuma-preview.ts";
import { parseKumaBackupJson } from "./helpers/kuma.ts";
import { resetBackend, type TestBackend, d1, sqlite, useBackends } from "./helpers/backends.ts";

const ADMIN_TOKEN = "synthetic-admin-token-for-import-kinds";
let SQL: SqlJsStatic;

useBackends();
before(async () => {
  const wasm = await readFile("node_modules/sql.js/dist/sql-wasm.wasm");
  SQL = (await initSqlJs({ wasmBinary: wasm as unknown as ArrayBuffer })) as unknown as SqlJsStatic;
});
beforeEach(async () => {
  for (const backend of [d1, sqlite]) await resetBackend(backend.adapter);
});

type Row = Record<string, unknown>;
type Format = "v1" | "v2" | "backup";

const V1_COLUMNS =
  "id INTEGER PRIMARY KEY, name TEXT, active BOOLEAN NOT NULL DEFAULT 1, interval INTEGER NOT NULL DEFAULT 60, keyword VARCHAR(255), " +
  "invert_keyword BOOLEAN DEFAULT 0 NOT NULL, url TEXT, type VARCHAR(20), maxretries INTEGER NOT NULL DEFAULT 0, ignore_tls BOOLEAN DEFAULT 0, " +
  "upside_down BOOLEAN DEFAULT 0, maxredirects INTEGER DEFAULT 0, accepted_statuscodes_json TEXT DEFAULT '[\"200-299\"]', timeout DOUBLE DEFAULT 8, " +
  "retry_interval INTEGER DEFAULT 0, push_token VARCHAR(32), method TEXT DEFAULT 'GET', body TEXT, headers TEXT, basic_auth_user TEXT, " +
  "basic_auth_pass TEXT, auth_method TEXT, proxy_id INTEGER, expiry_notification BOOLEAN DEFAULT 0, resend_interval INTEGER DEFAULT 0, " +
  "parent INTEGER, oauth_client_secret TEXT, tls_ca TEXT, tls_cert TEXT, tls_key TEXT, hostname VARCHAR(255), port INTEGER, json_path TEXT, expected_value VARCHAR(255)";
const V2_COLUMNS = `${V1_COLUMNS}, json_path_operator VARCHAR(255), smtp_security VARCHAR(255), expected_tls_alert VARCHAR(50)`;
/** Column names a v1 backup spells differently (Monitor.toJSON at 1.23.16). */
const BACKUP_NAMES: Readonly<Record<string, string>> = {
  auth_method: "authMethod",
  invert_keyword: "invertKeyword",
  json_path: "jsonPath",
  expected_value: "expectedValue",
  resend_interval: "resendInterval",
};

/** `monitors` by column name; `alerts` are linked by a monitor's `notify` list of ids, from 1. */
async function preview(format: Format, target: "cloudflare" | "node", monitors: Row[], alerts: Row[] = [], secrets = true): Promise<KumaPreview> {
  const options = { target, includeSecrets: secrets, loadSqlJs: async () => SQL };
  const notifications = alerts.map((config, i) => ({ id: i + 1, name: `Alert ${i + 1}`, config: JSON.stringify(config), active: 1 }));
  if (format === "backup") {
    const monitorList = monitors.map(({ notify, ...row }, i) => ({
      id: i + 1,
      active: true,
      maxretries: 0,
      maxredirects: 0,
      timeout: 8,
      expiryNotification: false,
      notificationIDList: Object.fromEntries(((notify as number[] | undefined) ?? []).map((id) => [String(id), true])),
      ...Object.fromEntries(Object.entries(row).map(([key, value]) => [BACKUP_NAMES[key] ?? key, value])),
    }));
    return parseKumaBackupJson(JSON.stringify({ version: "1.23.16", monitorList, notificationList: notifications }), options);
  }
  const db = new SQL.Database();
  const insert = (table: string, row: Row): void => {
    const keys = Object.keys(row);
    (db as unknown as { exec(sql: string, params: unknown[]): unknown }).exec(
      `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
      Object.values(row),
    );
  };
  db.exec(`CREATE TABLE monitor (${format === "v2" ? V2_COLUMNS : V1_COLUMNS});
    CREATE TABLE notification (id INTEGER PRIMARY KEY, name TEXT, config TEXT, active BOOLEAN, is_default BOOLEAN DEFAULT 0);
    CREATE TABLE monitor_notification (id INTEGER PRIMARY KEY, monitor_id INTEGER, notification_id INTEGER);
    CREATE TABLE "group" (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE monitor_group (id INTEGER PRIMARY KEY, monitor_id INTEGER, group_id INTEGER);
    ${format === "v2" ? "CREATE TABLE knex_migrations (id INTEGER PRIMARY KEY);" : ""}`);
  for (const row of notifications) insert("notification", row);
  monitors.forEach(({ notify, ...row }, i) => {
    insert("monitor", { id: i + 1, ...(format === "v2" && row.type === "json-query" ? { json_path_operator: "==" } : {}), ...row });
    for (const id of (notify as number[] | undefined) ?? []) insert("monitor_notification", { monitor_id: i + 1, notification_id: id });
  });
  const bytes = (db as unknown as { export(): Uint8Array }).export();
  db.close();
  return buildPreview(await readKumaSnapshot(bytes, options), options);
}

async function call(backend: TestBackend, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await app.fetch(
    new Request(`https://canary.example${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { DB: backend.adapter, ADMIN_TOKEN, TARGET: backend.name === "d1" ? "cloudflare" : "node" },
  );
  const answer = (await response.json()) as { error?: { code: string; message: string } };
  if (!response.ok) throw new ApiError(response.status, answer.error?.code ?? "error", answer.error?.message ?? "refused");
  return answer;
}

function apiFor(backend: TestBackend): ImportApi {
  return {
    create: async (body) => (await call(backend, "POST", "/api/v1/monitors", body)) as ApiMonitor,
    pause: async (id) => (await call(backend, "POST", `/api/v1/monitors/${id}/pause`)) as ApiMonitor,
    list: async () => ((await call(backend, "GET", "/api/v1/monitors")) as { monitors: ApiMonitor[] }).monitors,
  };
}

/** The stored settings by monitor name, without what every new monitor gets of its own. */
async function stored(backend: TestBackend): Promise<Map<string, Row>> {
  const { results } = await backend.adapter.prepare("SELECT * FROM monitors ORDER BY name").all<Row>();
  return new Map(results.map((row) => {
    const own = Object.entries(row).filter(([key]) => key !== "id" && key !== "rev" && key !== "push_token" && !key.endsWith("_at"));
    return [String(row.name), Object.fromEntries(own)];
  }));
}

const DISCORD = "https://discord.com/api/webhooks/123456789/synthetic_Discord-secret";
const SLACK = "https://hooks.slack.com/services/T0/B0/syntheticSlack";
const ALERTS: Row[] = [
  { type: "discord", discordWebhookUrl: DISCORD },
  { type: "ntfy", ntfyserverurl: "https://ntfy.example.test/", ntfytopic: "synthetic-topic", ntfyPriority: 5, ntfyAuthenticationMethod: "accessToken", ntfyaccesstoken: "tk_synthetic_ntfy" },
  { type: "gotify", gotifyserverurl: "https://gotify.example.test/base/", gotifyapplicationToken: "Synthetic.gotify", gotifyPriority: 8 },
  {
    type: "smtp", smtpHost: "mail.example.com", smtpPort: 587, smtpSecure: false, smtpIgnoreTLSError: true, smtpUsername: "synthetic-mail-user", smtpPassword: " synthetic mail pässword",
    smtpFrom: '"Alerts, home" <canary@example.com>', smtpTo: "you@example.com, Two <two@example.com>", smtpCC: "three@example.com", customSubject: "HOSTILE {{NAME}}",
  },
];
const LOGIN = { auth_method: "basic", basic_auth_user: "synthetic-user", basic_auth_pass: "synthetic pässword" };
const HEADERS = '{"X-Api-Key":" synthetic-header-key ","Accept-Language":"en"}';
const SECRETS = ["synthetic-user", "synthetic pässword", "synthetic-header-key", DISCORD, "synthetic-topic", "tk_synthetic_ntfy", "Synthetic.gotify", "synthetic-mail-user", "synthetic mail pässword"];

const MONITORS: Row[] = [
  { name: "Port", type: "port", hostname: "db.example.test", port: 5432, interval: 300, maxretries: 4, notify: [3], resend_interval: 36 },
  { name: "Port v6", type: "port", hostname: "2001:db8::1", port: 22, interval: 300, maxretries: 1 },
  { name: "Inverted", type: "keyword", url: "https://page.example.test/", keyword: "Fatal error", invert_keyword: 1, interval: 300, notify: [1] },
  { name: "Json", type: "json-query", url: "https://api.example.test/health", json_path: "$.data.items[0].state", expected_value: "ready", interval: 300, notify: [2] },
  { name: "Heartbeat", type: "push", interval: 600, maxretries: 1, notify: [2], resend_interval: 6 },
  { name: "Login", type: "http", url: "https://login.example.test/", interval: 300, ...LOGIN, headers: HEADERS },
  { name: "Token", type: "http", url: "http://token.example.test/", interval: 300, auth_method: null, basic_auth_user: "synthetic-user", headers: '{"Authorization":"Bearer synthetic-header-key"}' },
  { name: "Mail", type: "push", interval: 600, maxretries: 1, notify: [4], resend_interval: 6 },
];
const minutes = (n: number): FormValues["every"] => ({ n: String(n), unit: "minutes" });
const eight: FormValues["timeout"] = { n: "8", unit: "seconds" };
const FORMS: Partial<FormValues>[] = [
  { kind: "port", name: "Port", host: "db.example.test", port: "5432", every: minutes(5), failures: "5", timeout: { n: "5", unit: "seconds" }, channel: "gotify", hook: "https://gotify.example.test/base/", gotifyToken: "Synthetic.gotify", remind: "3" },
  { kind: "port", name: "Port v6", host: "2001:db8::1", port: "22", every: minutes(5), timeout: { n: "5", unit: "seconds" } },
  { kind: "pull", name: "Inverted", url: "https://page.example.test/", keyword: "Fatal error", inverted: true, every: minutes(5), failures: "1", timeout: eight, channel: "discord", hook: DISCORD },
  { kind: "pull", name: "Json", url: "https://api.example.test/health", jsonPath: "data.items.0.state", jsonValue: "ready", every: minutes(5), failures: "1", timeout: eight, channel: "ntfy", hook: "https://ntfy.example.test/synthetic-topic", ntfyToken: "tk_synthetic_ntfy" },
  { kind: "push", name: "Heartbeat", pushEvery: minutes(10), grace: minutes(10), channel: "ntfy", hook: "https://ntfy.example.test/synthetic-topic", ntfyToken: "tk_synthetic_ntfy", remind: "1" },
  { kind: "pull", name: "Login", url: "https://login.example.test/", every: minutes(5), failures: "1", timeout: eight, user: "synthetic-user", pass: "synthetic pässword", headers: [{ name: "X-Api-Key", value: "synthetic-header-key" }, { name: "Accept-Language", value: "en" }] },
  { kind: "pull", name: "Token", url: "http://token.example.test/", every: minutes(5), failures: "1", timeout: eight, headers: [{ name: "Authorization", value: "Bearer synthetic-header-key" }] },
  {
    kind: "push", name: "Mail", pushEvery: minutes(10), grace: minutes(10), channel: "email", remind: "1", mailHost: "mail.example.com", mailPort: "587",
    mailUser: "synthetic-mail-user", mailPass: " synthetic mail pässword", mailFrom: "canary@example.com", mailTo: "you@example.com",
  },
];

for (const format of ["v1", "v2", "backup"] as const) {
  for (const target of ["cloudflare", "node"] as const) {
    test(`a ${format} file stores what the form stores, and once only [${target}]`, async () => {
      const backend = target === "cloudflare" ? d1 : sqlite;
      const api = apiFor(backend);
      const installation = { platform: target, min_interval_seconds: target === "node" ? 10 : 60, max_timeout_ms: target === "node" ? 30_000 : 8_000 } as ApiInstallation;
      for (const form of FORMS) {
        const built = buildBody({ ...emptyForm(form.kind), ...form }, { groups: true, installation });
        assert.ok("body" in built, JSON.stringify(built));
        await call(backend, "POST", "/api/v1/monitors", built.body);
      }
      const byForm = await stored(backend);
      await resetBackend(backend.adapter);

      const file = await preview(format, target, MONITORS, ALERTS);
      assert.deepEqual(file.monitors.map((m) => m.skipReason), MONITORS.map(() => null));
      const plan = planImport(file, [], defaultSelection(file, []), new Set());
      const run = await runImport(createImportRun(plan.requests, []), api);
      assert.deepEqual(run.outcomes.map((o) => [o.status, o.error]), MONITORS.map(() => ["created", undefined]));
      assert.deepEqual(await stored(backend), byForm);

      const again = defaultSelection(file, await api.list());
      assert.equal(again.size, 0, "a second import of the same file ticks nothing");
    });
  }
}

const viewsOf = (file: KumaPreview, includeSecrets = true) =>
  buildMonitorViews(file, {
    target: file.target, includeSecrets, keepPushTokens: true, existing: [], noRedirect: new Set(), joined: new Set(), joinable: new Set(),
  }).views;

test("the preview shows an address and token only as set, and holds none without the opt-in", async () => {
  for (const format of ["v1", "v2", "backup"] as const) {
    const on = viewsOf(await preview(format, "cloudflare", MONITORS, ALERTS));
    const shown = JSON.stringify(on.map(({ what, note, details, alert }) => ({ what, note, details, alert })));
    for (const secret of SECRETS) assert.ok(!shown.includes(secret), secret);
    assert.ok(shown.includes("ntfy · ntfy.example.test · token set"));
    assert.ok(shown.includes("Gotify · gotify.example.test · token set"));
    assert.ok(on[0]!.what.startsWith("db.example.test:5432"));
    assert.equal(monitorTypeLabel(on[0]!.monitor), "Port");
    assert.ok(on[0]!.details.some((d) => d.label === "Down after" && d.text === "5 failed checks in a row."));
    assert.ok(on[0]!.details.some((d) => d.text.includes("every 3 h") && d.text.includes("36 failed checks")));
    assert.ok(on[2]!.details.some((d) => d.text.includes("Down when the text")));
    assert.ok(on[3]!.details.some((d) => d.text.includes("data.items.0.state")));
    assert.ok(on[3]!.details.some((d) => d.text.includes("without its priority")));
    assert.ok(shown.includes("Email · you@example.com · mail.example.com · password set"));
    assert.ok(on[7]!.details.some((d) => d.text.includes("without 2 of its 3 recipients (Canary sends to one address), the sender's name, the setting to accept any certificate (Canary always checks it), the subject.")));

    const off = await preview(format, "cloudflare", MONITORS, ALERTS, false);
    for (const secret of SECRETS) assert.ok(!JSON.stringify(off).includes(secret), secret);
    assert.equal(off.monitors[0]!.draft?.notify_type, undefined);
    assert.equal(off.monitors[0]!.draft?.remind_hours, undefined, "the API refuses reminders without a channel");
    assert.equal(viewsOf(off, false)[0]!.note, "Alert channel left out");
  }
});

test("a login or headers come over whole, by the form's rules, or are left out with the reason", async () => {
  const many = JSON.stringify(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`X-Secret-${i}`, "v"])));
  const cases: [Row, login: string | null, headers: string | null, sent?: string[]][] = [
    // null: imported or not there; else a part of the reason shown.
    [{ ...LOGIN, headers: HEADERS }, null, null],
    [{ ...LOGIN, basic_auth_pass: null }, null, null],
    [{ headers: "{}" }, null, null],
    [{ headers: "null" }, null, null],
    [{ ...LOGIN, auth_method: "" }, null, null],
    [{ ...LOGIN, basic_auth_user: null }, null, null],
    [{ ...LOGIN, basic_auth_user: null, basic_auth_pass: "" }, "It has no user name or password.", null],
    [{ ...LOGIN, basic_auth_user: "secret:user" }, "cannot contain a colon", null],
    [{ ...LOGIN, basic_auth_pass: "secret\nline" }, "Remove line breaks", null],
    [{ ...LOGIN, basic_auth_pass: "secret".repeat(100) }, "512 characters", null],
    [{ ...LOGIN, url: "https://secret:secret@site.example.test/" }, "the one in the address", null],
    [{ ...LOGIN, headers: '{"authorization":"secret"}' }, "sends the Authorization header instead", null, ["authorization"]],
    [{ ...LOGIN, basic_auth_user: null, headers: '{"Authorization":"secret","X-Key":"kept"}' }, "sends the Authorization header instead", null, ["Authorization", "X-Key"]],
    [{ ...LOGIN, headers: '{"Authorization":"secret","User-Agent":"secret"}' }, "sends the Authorization header instead", "cannot be set"],
    [{ url: "https://secret:secret@site.example.test/", headers: '{"Authorization":"secret"}' }, null, "the login in the address instead"],
    [{ url: "https://secret:secret@site.example.test/", headers: '{"Authorization":"secret","X-Key":"kept"}' }, null, "the login in the address instead", ["X-Key"]],
    [{ url: "https://secret:secret@site.example.test/", headers: '{"Authorization":5,"User-Agent":"secret"}' }, null, "Header 2: this header cannot be set"],
    [{ headers: '{"X-Ok":"secret","User-Agent":"secret"}' }, null, "Header 2: this header cannot be set"],
    [{ headers: '{"CF-Access-Client-Secret":"secret"}' }, null, "Header 1: this header cannot be set"],
    [{ headers: '{"X-A":"secret","x-a":"secret"}' }, null, "in the list twice"],
    [{ headers: '{"secret value: x":"y"}' }, null, "a name has only letters"],
    [{ headers: '{"X-A":"secr\u00e9t"}' }, null, "plain English letters"],
    [{ headers: '{"X-A":""}' }, null, "type its value"],
    [{ headers: '{"X-A":5}' }, null, "Header 1: its value is not text."],
    [{ headers: '{"X-A":{"b":"secret"}}' }, null, "Header 1: its value is not text."],
    [{ headers: many }, null, "10 headers or fewer"],
    [{ headers: JSON.stringify({ "X-A": "secret".repeat(1000) }) }, null, "4096 characters"],
  ];
  const rows = cases.map(([row], i) => ({ name: `Site ${i}`, type: "http", interval: 60, url: `https://site-${i}.example.test/`, ...row }));
  for (const format of ["v1", "v2", "backup"] as const) {
    const file = await preview(format, "node", rows);
    const views = viewsOf(file);
    cases.forEach(([row, login, headers, sent = row.headers === HEADERS && headers === null ? Object.keys(JSON.parse(HEADERS) as object) : []], i) => {
      const { draft } = file.monitors[i]!;
      const view = views.find((v) => v.monitor === file.monitors[i])!;
      const text = view.details.map((d) => d.text).join("\n");
      const wantsLogin = login === null && row.auth_method === "basic";
      assert.equal(draft?.basic_auth !== undefined, wantsLogin, `login ${i}`);
      assert.deepEqual(draft?.request_headers?.map((h) => h.name) ?? [], sent, `headers ${i}`);
      assert.equal(text.includes("The login is not imported."), login !== null, `login reason ${i}`);
      assert.equal(/The (request headers are|Authorization header is) not imported\./.test(text), headers !== null, `headers reason ${i}`);
      for (const reason of [login, headers]) assert.ok(reason === null || text.includes(reason), `${i}: ${reason}`);
      if (login !== null || headers !== null) assert.equal(view.group, "look");
      assert.ok(!/secret|synthetic/i.test(JSON.stringify([view.what, view.note, view.details])), `no text from the file ${i}`);
    });
  }

  for (const headers of ["{broken secret", '"secret"', '["secret"]']) {
    const [m] = (await preview("v2", "node", [{ name: "Broken", type: "http", url: "https://a.example.test/", headers }])).monitors;
    assert.equal(m!.action, "skip");
    assert.equal(shortSkipReason(m!), "The headers could not be read");
    assert.ok(!m!.skipReason!.includes("secret"));
  }
});

test("another way to sign in is named and brings no login over", async () => {
  for (const method of ["ntlm", "oauth2-cc", "mtls", "bearer", "Basic <b>"]) {
    for (const user of [LOGIN.basic_auth_user, null]) {
      const file = await preview("v2", "node", [{ name: "Other", type: "http", url: "https://a.example.test/", ...LOGIN, auth_method: method, basic_auth_user: user }]);
      const [view] = viewsOf(file);
      assert.equal(file.monitors[0]!.draft?.basic_auth, undefined, method);
      assert.equal(view!.group, "look", method);
      assert.equal(view!.note, "Login details not imported", method);
      assert.ok(!JSON.stringify([view!.note, view!.details]).includes("<b>"));
    }
  }
});

test("a row with a login says what is set, and that a backup Canary gets no copy", async () => {
  const site = { type: "http", ...LOGIN, headers: HEADERS };
  const rows = [
    { name: "Https", url: "https://a.example.test/", ...site },
    { name: "Http", url: "http://b.example.test/", ...site },
    { name: "Unverified", url: "https://c.example.test/", ...site, ignore_tls: 1 },
  ];
  const views = viewsOf(await preview("v1", "node", rows));
  const text = (name: string) => views.find((v) => v.monitor.name === name)!.details.map((d) => `${d.label}: ${d.text}`).join("\n");
  for (const { name } of rows) {
    assert.ok(text(name).includes("Login: Set.") && text(name).includes("Headers: 2 set."));
    assert.ok(text(name).includes("does not copy this monitor to a backup Canary"));
    assert.equal(text(name).includes("starts with http://"), name === "Http");
    assert.equal(text(name).includes("intercept the connection"), name === "Unverified");
  }

  const off = await preview("v1", "node", rows, [], false);
  assert.ok(off.monitors.every((m) => m.draft!.basic_auth === undefined && m.draft!.request_headers === undefined && hasLoginChoice(m)));
  const offText = JSON.stringify(viewsOf(off, false).map((v) => v.details));
  assert.ok(offText.includes("turn on logins") && offText.includes("turn on headers") && !offText.includes("backup Canary"));
  assert.equal(secretChoice(false, true, false).label, "Include logins and headers");
  assert.equal(secretChoice(true, true, true).label, "Include alert channels, logins and headers");
  assert.equal(secretChoice(true, false, true).label, "Include alert channels");

  // A backup from before login methods has no authMethod: a user name meant basic.
  const old = await preview("backup", "node", [{ name: "Old", type: "http", interval: 60, url: "https://a.example.test/", basic_auth_user: "u", basic_auth_pass: "p" }]);
  assert.deepEqual(old.monitors[0]!.draft?.basic_auth, { username: "u", password: "p" });
});

test("JSON checks come over only when they mean the same", async () => {
  const cases: [Row, boolean][] = [
    [{ json_path_operator: "==" }, true],
    ...["!=", ">", ">=", "<", "<=", "contains", "<img src=x>", null].map((json_path_operator): [Row, boolean] => [{ json_path_operator }, false]),
    [{ expected_value: "200" }, true],
    [{ expected_value: "1.50" }, false],
    [{ expected_value: "9007199254740993" }, false],
    [{ expected_value: "null" }, false],
    [{ expected_value: "" }, false],
    [{ expected_value: "x".repeat(201) }, false],
    [{ json_path: null }, false],
    [{ json_path: "$count(items)" }, false],
    [{ method: "HEAD" }, false],
  ];
  const file = await preview("v2", "node", cases.map(([row], i) => ({
    name: `Json ${i}`, type: "json-query", url: `https://api-${i}.example.test/`, json_path: "state", expected_value: "ok", ...row,
  })));
  assert.deepEqual(file.monitors.map((m) => m.action === "create"), cases.map(([, ok]) => ok));
  for (const m of file.monitors.filter((x) => x.action === "skip")) {
    assert.ok(!m.skipReason!.includes("<img"), "no text from the file");
    assert.notEqual(shortSkipReason(m), "Not supported");
  }

  for (const [path, want] of [
    ["$.a.b", "a.b"], ["a", "a"], ["$[0].a", "0.a"], ["a[2].b", "a.2.b"], ["`content-type`.x", "content-type.x"],
    ["$", null], ["", null], ["$.", null], ["a.", null], ["a..b", null], ["a[-1]", null], ["a[x=1]", null], ["a.*", null], ["a.true", null],
    ["a b", null], ["a & b", null], ["`a.b`", null], ["a.`0`", null], ["$sum(a)", null], ["$$.a", null], ["a[0][1]", null],
  ] as const) assert.equal(plainJsonPath(path), want, path);
});

test("ports: what a target cannot reach is left out with the reason", async () => {
  const rows: Row[] = [
    { hostname: "192.168.1.5", port: 22 },
    { hostname: "mail.example.test", port: 25 },
    { hostname: "104.16.0.1", port: 443 },
    { hostname: null, port: 22 },
    { hostname: "db.example.test", port: 0 },
    { hostname: "db.example.test", port: "http" },
    { hostname: "https://db.example.test/x", port: 22 },
    { hostname: "tls.example.test", port: 443, expected_tls_alert: "certificate_required" },
    { hostname: "smtp.example.test", port: 465, smtp_security: "secure", expiry_notification: 1 },
  ].map((row, i) => ({ name: `Port ${i}`, type: "port", ...row }));
  const cloud = await preview("v2", "cloudflare", rows);
  assert.deepEqual(cloud.monitors.map((m) => m.action === "create"), [false, false, false, false, false, false, false, false, true]);
  assert.match(cloud.monitors[0]!.skipReason!, /private-network/);
  assert.match(cloud.monitors[1]!.skipReason!, /port 25/);
  assert.match(cloud.monitors[2]!.skipReason!, /its own addresses/);
  assert.equal(viewsOf(cloud)[8]!.note, "Port's certificate not checked");
  assert.equal(viewsOf(cloud)[8]!.group, "look");
  const node = await preview("v2", "node", rows);
  assert.deepEqual(node.monitors.map((m) => m.action === "create"), [true, true, true, false, false, false, false, false, true]);
});

test("alert channels Canary cannot use as they are say why, without quoting the file's secrets", async () => {
  const ntfy = { type: "ntfy", ntfyserverurl: "https://ntfy.sh", ntfytopic: "topic" };
  const mail = { type: "smtp", smtpHost: "mail.example.com", smtpPort: "465", smtpSecure: true, smtpFrom: "a@example.com", smtpTo: "b@example.com" };
  const alerts: [Row, RegExp][] = [
    [{ ...mail, smtpPort: 25, smtpSecure: false }, /port 25, which Canary does not/],
    [{ ...mail, smtpPort: 2465 }, /port other than 465/],
    [{ ...mail, smtpPort: 587, smtpSecure: false, smtpIgnoreSTARTTLS: true }, /without encryption/],
    [{ ...mail, smtpSecure: false, smtpIgnoreSTARTTLS: true }, /without encryption/],
    [{ ...mail, smtpHost: "192.168.1.9" }, /private or local/],
    [{ ...mail, smtpHost: "HOSTILE host" }, /its server is missing or not valid/],
    [{ ...mail, smtpFrom: "HOSTILE" }, /its sender is missing or not valid/],
    [{ ...mail, smtpTo: "b@example.com\r\nRCPT TO:<HOSTILE@example.com" }, /its recipient is missing or not valid/],
    [{ ...mail, smtpTo: "", smtpBCC: "" }, /its recipient is missing/],
    [{ ...mail, smtpUsername: "HOSTILE" }, /its user name or its password is missing/],
    [{ ...mail, smtpUsername: "a", smtpPassword: "HOSTILE\r\n" }, /too long or has control characters/],
    [{ ...mail, htmlBody: true, customBody: "HOSTILE", smtpAdditionalHeaders: "HOSTILE", smtpDkimDomain: "HOSTILE" }, /without the message template, the extra headers, the DKIM signature\.$/],
    [{ type: "discord", discordWebhookUrl: DISCORD, discordChannelType: "postToThread", threadId: "1" }, /posts to a thread/],
    [{ type: "discord", discordWebhookUrl: DISCORD, discordChannelType: "createNewForumPost" }, /forum post/],
    [{ type: "discord", discordWebhookUrl: "https://evil.example.test/HOSTILE" }, /not a Discord webhook/],
    [{ type: "discord" }, /address is missing/],
    [{ type: "discord", discordWebhookUrl: ["HOSTILE"] }, /could not be read/],
    [{ type: "discord", discordWebhookUrl: DISCORD, discordPrefixMessage: "HOSTILE" }, /without the text before/],
    [{ type: "slack", slackwebhookURL: "https://hooks.slack.com/triggers/T0/1/HOSTILE" }, /not a Slack webhook/],
    [{ type: "slack" }, /address is missing/],
    [
      { type: "slack", slackwebhookURL: SLACK, slackchannel: "#HOSTILE", slackusername: "HOSTILE", slackiconemo: ":HOSTILE:", slackrichmessage: true, slackchannelnotify: true },
      /without the channel name \(.*\), the bot name, the icon, the rich message, the @channel mention\.$/,
    ],
    // With a template, Uptime Kuma sends that and no rich message.
    [{ type: "slack", slackwebhookURL: SLACK, slackrichmessage: true, slackUseTemplate: true, slackTemplate: "HOSTILE" }, /imported without the message template\.$/],
    [{ ...ntfy, ntfyAuthenticationMethod: "usernamePassword", ntfyusername: "HOSTILE", ntfypassword: "HOSTILE" }, /user name and password/],
    [{ ...ntfy, ntfytopic: "a/../HOSTILE" }, /not valid/],
    [{ ...ntfy, ntfyserverurl: "http://192.168.1.9" }, /private or local/],
    [{ ...ntfy, ntfyserverurl: "https://u:HOSTILE@ntfy.sh" }, /user name and password/],
    [{ ...ntfy, ntfyAuthenticationMethod: "accessToken", ntfyaccesstoken: "HOSTILE token" }, /unusual characters/],
    [{ type: "gotify", gotifyserverurl: "https://g.example.test" }, /token is missing/],
    [{ type: "gotify", gotifyserverurl: "https://g.example.test/?HOSTILE", gotifyapplicationToken: "A" }, /not valid/],
    [{ type: "gotify", gotifyserverurl: "https://g.example.test", gotifyapplicationToken: "A", gotifyPriority: 3 }, /without its priority/],
  ];
  const file = await preview("v2", "cloudflare", alerts.map((_, i) => ({ name: `Push ${i}`, type: "push", notify: [i + 1], resend_interval: 1 })), alerts.map(([a]) => a));
  file.monitors.forEach((m, i) => {
    const line = m.gaps.find((g) => g.startsWith("Alert channel "))!;
    assert.match(line, alerts[i]![1]);
    assert.ok(!JSON.stringify(m.gaps).includes("HOSTILE"));
    assert.equal(viewsOf(file)[i]!.group, "look");
    const imported = line.includes("is imported without");
    assert.equal(m.draft?.notify_type !== undefined, imported);
    assert.equal(m.draft?.remind_hours !== undefined, imported);
  });
  // On Docker a server at home is fine.
  const home = await preview("v1", "node", [{ name: "P", type: "push", notify: [1] }], [{ ...ntfy, ntfyserverurl: "http://192.168.1.9" }]);
  assert.equal(home.monitors[0]!.draft?.notify_webhook_url, "http://192.168.1.9/topic");
});

test("several linked channels keep the first one Canary can use, and an unlinked default is not added", async () => {
  const file = await preview("v2", "cloudflare", [
    { name: "Two", type: "push", notify: [1, 2, 3] },
    { name: "None", type: "push" },
  ], [{ type: "discord" }, ALERTS[2]!, { ...ALERTS[0]!, isDefault: true }]);
  assert.equal(file.monitors[0]!.draft?.notify_type, "gotify");
  assert.ok(file.monitors[0]!.gaps.some((g) => g.startsWith('Additional notification "Alert 3"')));
  assert.equal(file.monitors[1]!.draft?.notify_type, undefined);
});

test("the repeat setting becomes the nearest reminder, the longer one on a tie", async () => {
  assert.deepEqual([...REMIND_CHOICES], REMIND_HOURS);
  const cases = [[1, 60, 1], [120, 60, 3], [119, 60, 1], [6, 3600, 6], [10, 3600, 12], [17, 3600, 12], [18, 3600, 24], [5000, 3600, 24]] as const;
  const file = await preview("v1", "cloudflare", cases.map(([resend_interval, interval], i) => ({ name: `R ${i}`, type: "push", interval, resend_interval, notify: [1] })), ALERTS);
  assert.deepEqual(file.monitors.map((m) => m.draft?.remind_hours), cases.map((c) => c[2]));
  assert.match(viewsOf(file)[0]!.note, /^Reminds every 1 h, not every minute$/);
  // The check interval Uptime Kuma used counts, not the one raised for Cloudflare.
  const fast = await preview("v1", "cloudflare", [{ name: "Fast", type: "push", interval: 20, resend_interval: 540, notify: [1] }], ALERTS);
  assert.equal(fast.monitors[0]!.draft?.interval_seconds, 60);
  assert.equal(fast.monitors[0]!.draft?.remind_hours, 3);
});

test("JSON checks count in the keyword budget", async () => {
  const file = await preview("v2", "cloudflare", Array.from({ length: 5 }, (_, i) => ({ name: `J ${i}`, type: "json-query", url: `https://j${i}.example.test/`, json_path: "a", expected_value: "b" })));
  assert.equal(planImport(file, [], defaultSelection(file, []), new Set()).budget.over, "keyword");
  assert.ok(file.warnings.some((w) => w.includes("keyword checks a minute")));
});

test("a joined pair keeps one channel with its own reminders", async () => {
  const join = async (main: Row, health: Row) => {
    const file = await preview("v1", "cloudflare", [{ name: "Watchdog - X", type: "push", ...main }, { name: "Watchdog - X Health", type: "push", ...health }], ALERTS);
    return planImport(file, [], defaultSelection(file, []), new Set([file.pairSuggestions[0]!.id])).requests[0]!;
  };
  const fromHealth = await join({}, { notify: [2], resend_interval: 60 });
  assert.equal(fromHealth.body.notify_ntfy_token, "tk_synthetic_ntfy");
  assert.equal(fromHealth.body.remind_hours, 1);
  const fromMain = await join({ notify: [1] }, { notify: [2], resend_interval: 60 });
  assert.equal(fromMain.body.notify_type, "discord");
  assert.equal(fromMain.body.notify_ntfy_token, undefined);
  assert.equal(fromMain.body.remind_hours, undefined);
  assert.ok(fromMain.joinedPair!.droppedFromHealth.some((g) => g.startsWith("The reminders of the Health monitor")));
});

test("a corrected address keeps its token only on the same server, and no channel means no reminders", () => {
  const body = {
    name: "P", type: "push", interval_seconds: 60, grace_seconds: 0, notify_type: "ntfy",
    notify_webhook_url: "https://ntfy.example.test/a", notify_ntfy_token: "tk_old", remind_hours: 3,
  } as const;
  assert.equal(applyCorrection(body, { webhook_url: "https://ntfy.example.test/b" }).notify_ntfy_token, "tk_old");
  assert.equal(applyCorrection(body, { webhook_url: "https://other.example.test/a" }).notify_ntfy_token, undefined);
  assert.equal(applyCorrection(body, { webhook_url: "https://other.example.test/a", alert_token: "tk_new" }).notify_ntfy_token, "tk_new");
  assert.deepEqual(applyCorrection(body, { keep_alert: false }), { name: "P", type: "push", interval_seconds: 60, grace_seconds: 0 });
  assert.equal(alertDestination({ ...body, notify_type: "discord" }), "Discord");
});

test("a keyword that can look different in a JSON answer is named, and an inverted one needs a look", async () => {
  const cases: [keyword: string, differs: boolean][] = [
    ["error", false], ["Service is down", false], ["v1.2-rc_3", false],
    ['"status":"error"', true], ['"status": "error"', true], ["\u00c9chec", true], ["http://error", true], ["a\\b", true], ["error ", true], ["a, b", true],
  ];
  const rows = cases.flatMap(([keyword], i) => [0, 1].map((invert_keyword) => ({
    name: `Page ${i} ${invert_keyword}`, type: "keyword", url: `https://page-${i}.example.test/${invert_keyword}`, keyword, invert_keyword,
  })));
  const views = viewsOf(await preview("v2", "node", rows));
  cases.forEach(([keyword, differs], i) => {
    const [plain, inverted] = [0, 1].map((n) => views.find((v) => v.monitor.name === `Page ${i} ${n}`)!);
    for (const view of [plain!, inverted!]) assert.equal(view.details.some((d) => d.text.includes("Canary searches it as sent")), differs, keyword);
    assert.equal(plain!.group, "ready", keyword);
    assert.equal(inverted!.group, differs ? "look" : "ready", keyword);
    assert.equal(inverted!.note, differs ? "Check the keyword if the answer is JSON" : "", keyword);
  });
  assert.equal(viewsOf(await preview("v2", "node", [{ ...MONITORS[3], notify: [] }]))[0]!.note, "Check the path if the answer has lists");
});

test("what was typed for a refused monitor is gone after a retry, a cancel or another monitor", async () => {
  const sent: CreateMonitorRequest[] = [];
  const snapshot = await readKumaSnapshot(JSON.stringify({
    version: "1.23.16",
    monitorList: ["One", "Two"].map((name, i) => ({ id: i + 1, name, type: "http", url: `https://${name.toLowerCase()}.example.test/`, active: true, interval: 60, maxretries: 0, timeout: 8, authMethod: LOGIN.auth_method, basic_auth_user: LOGIN.basic_auth_user, basic_auth_pass: LOGIN.basic_auth_pass, headers: HEADERS, notificationIDList: { 1: true } })),
    notificationList: [{ id: 1, name: "Phone", active: 1, config: JSON.stringify(ALERTS[1]) }],
  }), { target: "node" });
  const c = new ImportController({
    api: {
      create: async (body) => {
        sent.push(body);
        throw new ApiError(400, "invalid_request", "refused");
      },
      pause: async () => {
        throw new Error("not used");
      },
      list: async () => [],
    },
    target: "node", origin: "https://canary.example", existing: [],
  });
  c.setSnapshot(snapshot);
  c.setIncludeSecrets(true);
  await c.start();
  assert.equal(c.phase(), "finished-refused");
  const apply = async (index: number, patch: Correction): Promise<CreateMonitorRequest> => {
    c.editFix(index);
    assert.deepEqual(c.fix, { index, correction: {} }, "the fields open empty");
    c.typeFix(patch);
    await c.retryOutcome(index, c.fix!.correction);
    assert.equal(c.fix, null);
    return sent.at(-1)!;
  };

  assert.equal((await apply(0, { webhook_url: "https://server-b.example.test/t", alert_token: "tk_b" })).notify_ntfy_token, "tk_b");
  assert.equal((await apply(0, { webhook_url: "https://server-c.example.test/t" })).notify_ntfy_token, undefined, "server-b's token does not go to server-c");

  c.editFix(1);
  c.typeFix({ alert_token: "tk_cancelled" });
  c.editFix(null);
  assert.equal((await apply(1, { webhook_url: "https://server-d.example.test/t" })).notify_ntfy_token, undefined);
  c.editFix(1);
  c.typeFix({ alert_token: "tk_other" });
  c.editFix(0);
  assert.deepEqual(c.fix, { index: 0, correction: {} });
  c.changeChoice();
  assert.equal(c.fix, null);

  // The monitor's own login goes with its address, which cannot be corrected here.
  for (const body of sent) {
    assert.ok(["https://one.example.test/", "https://two.example.test/"].includes(body.url!));
    assert.deepEqual(body.basic_auth, { username: LOGIN.basic_auth_user, password: LOGIN.basic_auth_pass });
    assert.equal(body.request_headers?.length, 2);
  }
});

test("opted-in secrets leave the page only in the create calls to this Canary", async (t) => {
  const requests: { url: string; init: RequestInit }[] = [];
  setRequest(async (url, init) => {
    requests.push({ url, init });
    return Response.json(init.method === "POST" ? { id: "m1", ...(JSON.parse(String(init.body)) as object) } : { monitors: [] });
  });
  t.after(() => setRequest((url, init) => fetch(url, init)));
  const c = new ImportController({
    api: { create: (body) => api.create(body as unknown as Record<string, unknown>), pause: (id) => api.pause(id), list: () => api.monitors() },
    target: "node", origin: "https://canary.example", existing: [],
  });
  c.setSnapshot(await readKumaSnapshot(JSON.stringify({
    monitorList: [
      { id: 1, name: "Site", type: "http", url: "https://site.example.test/?key=synthetic-query", active: true, interval: 60, maxretries: 0, timeout: 8, authMethod: LOGIN.auth_method, basic_auth_user: LOGIN.basic_auth_user, basic_auth_pass: LOGIN.basic_auth_pass, headers: HEADERS, notificationIDList: { 1: true } },
      { id: 2, name: "Sender", type: "push", active: true, interval: 60, maxretries: 0, pushToken: "synthetic-push-token" },
    ],
    notificationList: [{ id: 1, name: "Phone", active: 1, config: JSON.stringify({ type: "telegram", telegramBotToken: "synthetic-bot-token", telegramChatID: "1" }) }],
  }), { target: "node" }));
  c.setIncludeSecrets(true);
  c.setKeepPushTokens(true);
  await c.start();
  assert.equal(c.phase(), "finished");
  assert.ok(requests.every(({ url }) => url === "/api/v1/monitors"), "no request leaves this Canary");
  const bodies = requests.filter(({ init }) => init.method === "POST").map(({ init }) => JSON.parse(String(init.body)) as CreateMonitorRequest);
  assert.equal(bodies.length, 2);
  assert.ok(requests.every(({ init }) => init.method === "POST" || init.body === undefined));
  const [site, sender] = bodies;
  assert.deepEqual(site!.basic_auth, { username: LOGIN.basic_auth_user, password: LOGIN.basic_auth_pass });
  assert.deepEqual(site!.request_headers, [{ name: "X-Api-Key", value: "synthetic-header-key" }, { name: "Accept-Language", value: "en" }]);
  assert.equal(site!.url, "https://site.example.test/?key=synthetic-query");
  assert.equal(site!.notify_telegram_bot_token, "synthetic-bot-token");
  assert.equal(sender!.push_token, "synthetic-push-token");
});

test("hosts and servers of any length are read, and normal hosts as before", async () => {
  const before = (host: string): string => `tcp://${/^[0-9a-f:.]*:[0-9a-f:.]*:[0-9a-f:.]*$/i.test(host) ? `[${host}]` : host}:80`;
  for (const host of ["", "a", "db.example.test", "10.0.0.1", "::", "::1", "2001:DB8::1", "::ffff:10.0.0.1", "[::1]", "a:b", "a:b:c", "a:b:g", "db:80", ":", ":.:", "fe80::1%eth0", "x::1"]) {
    assert.equal(portUrl(` ${host} `, 80), before(host), host);
  }
  // With the old patterns these would not end.
  const colons = `${":".repeat(1_000_000)}x`;
  const slashes = `https://ntfy.example.test${"/".repeat(1_000_000)}x`;
  const file = await preview("v2", "node", [
    { name: "Colons", type: "port", hostname: colons, port: 80 },
    { name: "Only colons", type: "port", hostname: colons.slice(0, -1), port: 80 },
    { name: "Slashes", type: "push", notify: [1, 2] },
  ], [{ ...ALERTS[1], ntfyserverurl: slashes }, { type: "telegram", telegramBotToken: "t", telegramChatID: "1", telegramServerUrl: slashes }]);
  assert.deepEqual(file.monitors.map((m) => m.action), ["skip", "skip", "create"]);
  assert.ok(file.monitors[2]!.gaps.some((g) => g.includes("its address is not valid")));
});

test("a large file with hostile names and links is read quickly and shortened", async () => {
  const name = `<img src=x onerror=alert(1)>${"N".repeat(5_000)}`;
  const file = parseKumaBackupJson(JSON.stringify({
    monitorList: Array.from({ length: 3000 }, (_, i) => ({ id: i + 1, name, type: "port", interval: 60, maxretries: 0, hostname: "h".repeat(i === 0 ? 5000 : 10) + ".test", port: 80, notificationIDList: { 1: true } })),
    notificationList: [{ id: 1, name, active: true, config: JSON.stringify({ type: "gotify", gotifyserverurl: "x" }) }],
  }), { target: "cloudflare", includeSecrets: true });
  assert.equal(file.monitors[0]!.action, "skip");
  assert.equal(file.monitors[1]!.draft?.name.length, 200);
  assert.ok(file.monitors[1]!.gaps.every((g) => g.length < 300));
});
