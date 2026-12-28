// Tests for the import page's logic: duplicates, secret opt-ins, pair joins,
// partial failure and retry without duplicates, installation limits and the
// large-file guard. Synthetic fixtures only.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import initSqlJs from "sql.js";
import { ApiError, problemText } from "../src/client/lib/problem.ts";
import {
  PHASE_TEXT,
  alertDestination,
  allImported,
  applyCorrection,
  createImportRun,
  defaultSelection,
  fileSizeProblem,
  importPhase,
  joinablePairs,
  matchFileMonitors,
  planImport,
  runImport,
  skipOutcome,
  type FileMonitorKey,
  type ImportApi,
} from "../src/client/lib/import.ts";
import {
  ALERT_NOTES,
  alertLossFromParts,
  buildMonitorViews,
  certificateExpiryLine,
  differencesFor,
  fileNotes,
  leftOutMonitors,
  monitorTypeLabel,
  pushTokenChoiceNote,
  runDifferences,
  shortSkipReason,
  senderRows,
  shellCommand,
  withoutAlerts,
} from "../src/client/lib/import-view.ts";
import { DIFFERENCE_KINDS, differenceKindText } from "./helpers/import-messages.ts";
import { parseKumaBackupJson } from "./helpers/kuma.ts";
import { ImportController } from "../src/client/lib/import-page.ts";
import { checkCheckBudget } from "../src/budget.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import {
  buildPreview,
  importLimitsFor,
  KUMA_SHRINK_GUIDANCE,
  readKumaSnapshot,
  startsWithSqliteHeader,
  type CreateMonitorRequest,
  type KumaImportOptions,
  type KumaPreview,
  type MonitorPreview,
  type SqlJsStatic,
} from "../src/import/kuma.ts";

let SQL: SqlJsStatic;

before(async () => {
  const wasm = await readFile("node_modules/sql.js/dist/sql-wasm.wasm");
  SQL = (await initSqlJs({ wasmBinary: wasm as unknown as ArrayBuffer })) as unknown as SqlJsStatic;
});

after(() => undefined);

function options(overrides: Partial<KumaImportOptions> = {}): KumaImportOptions {
  return { target: "cloudflare", loadSqlJs: async () => SQL, ...overrides };
}

type ExecDb = { exec: (sql: string, params?: unknown[]) => unknown };

const MONITOR_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["id", "INTEGER PRIMARY KEY AUTOINCREMENT"],
  ["name", "VARCHAR(150)"],
  ["active", "BOOLEAN NOT NULL DEFAULT 1"],
  ["interval", "INTEGER NOT NULL DEFAULT 20"],
  ["keyword", "VARCHAR(255)"],
  ["invert_keyword", "BOOLEAN default 0 not null"],
  ["url", "TEXT"],
  ["type", "VARCHAR(20)"],
  ["maxretries", "INTEGER NOT NULL DEFAULT 0"],
  ["ignore_tls", "BOOLEAN default 0 not null"],
  ["upside_down", "BOOLEAN default 0 not null"],
  ["maxredirects", "INTEGER default 10 not null"],
  ["accepted_statuscodes_json", "TEXT default '[\"200-299\"]' not null"],
  ["retry_interval", "INTEGER default 0 not null"],
  ["push_token", "VARCHAR(32) DEFAULT NULL"],
  ["method", "TEXT default 'GET' not null"],
  ["body", "TEXT default null"],
  ["headers", "TEXT default null"],
  ["basic_auth_user", "TEXT default null"],
  ["basic_auth_pass", "TEXT default null"],
  ["auth_method", "TEXT default null"],
  ["proxy_id", "INTEGER default null"],
  ["expiry_notification", "BOOLEAN default 0 not null"],
  ["resend_interval", "INTEGER default 0 not null"],
  ["parent", "INTEGER default null"],
  ["oauth_client_secret", "TEXT default null"],
  ["tls_ca", "TEXT default null"],
  ["tls_cert", "TEXT default null"],
  ["tls_key", "TEXT default null"],
  ["timeout", "INTEGER default 48 not null"],
];

function schemaSql(v2: boolean): string {
  const columns = [...MONITOR_COLUMNS, ...(v2 ? ([["cache_bust", "BOOLEAN default 0 not null"]] as const) : [])]
    .map(([name, type]) => `  ${name} ${type}`)
    .join(",\n");
  return `
    CREATE TABLE monitor (${columns});
    CREATE TABLE notification (id INTEGER PRIMARY KEY AUTOINCREMENT, name VARCHAR(255), config TEXT, active BOOLEAN NOT NULL DEFAULT 1);
    CREATE TABLE monitor_notification (id INTEGER PRIMARY KEY, monitor_id INTEGER NOT NULL, notification_id INTEGER NOT NULL);
    CREATE TABLE "group" (id INTEGER PRIMARY KEY AUTOINCREMENT, name VARCHAR(255) NOT NULL);
    CREATE TABLE monitor_group (id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id INTEGER NOT NULL, group_id INTEGER NOT NULL);
    ${v2 ? "CREATE TABLE knex_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, batch INTEGER);" : ""}
  `;
}

function insertRow(db: ExecDb, table: string, values: Record<string, unknown>): void {
  const columns = Object.keys(values);
  const placeholders = columns.map(() => "?").join(", ");
  const quoted = table === "group" ? '"group"' : table;
  db.exec(
    `INSERT INTO ${quoted} (${columns.join(", ")}) VALUES (${placeholders})`,
    columns.map((column) => values[column] as never),
  );
}

function monitorRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "Example Monitor", type: "push", interval: 60, expiry_notification: 0, ...overrides };
}

function buildDatabase(v2: boolean): Uint8Array {
  const db = new SQL.Database();
  db.exec(schemaSql(v2));
  const exec = db as unknown as ExecDb;
  insertRow(exec, "notification", {
    id: 1,
    name: "Example Telegram",
    config: JSON.stringify({
      type: "telegram",
      telegramBotToken: "synthetic-bot-token-1",
      telegramChatID: "100200300",
      telegramUseTemplate: true,
      telegramTemplate: "Custom template",
    }),
    active: 1,
  });
  insertRow(exec, "notification", {
    id: 2,
    name: "Example Hook",
    config: JSON.stringify({ type: "webhook", webhookURL: "https://hooks.example.test/synthetic-webhook-secret" }),
    active: 1,
  });
  insertRow(exec, "group", { id: 1, name: "Example Group" });
  insertRow(exec, "monitor", monitorRow({
    id: 1,
    name: "Example Web",
    type: "http",
    interval: 20,
    url: "https://example.test/health?token=query-secret-value",
    maxretries: 1,
    timeout: 48,
    maxredirects: 10,
    accepted_statuscodes_json: '["200-299"]',
    push_token: "leftover-ignored",
  }));
  insertRow(exec, "monitor_notification", { id: 1, monitor_id: 1, notification_id: 1 });
  insertRow(exec, "monitor_group", { id: 1, monitor_id: 1, group_id: 1 });
  insertRow(exec, "monitor", monitorRow({
    id: 2,
    name: "Watchdog - Example",
    push_token: "synthetic-main-token-1",
  }));
  insertRow(exec, "monitor_notification", { id: 2, monitor_id: 2, notification_id: 2 });
  insertRow(exec, "monitor", monitorRow({
    id: 3,
    name: "Watchdog - example Health",
    interval: 30,
    maxretries: 1,
    retry_interval: 10,
    push_token: "synthetic-health-token-1",
  }));
  insertRow(exec, "monitor", monitorRow({
    id: 4,
    name: "Private Example",
    type: "http",
    interval: 60,
    url: "http://192.168.1.50/status",
    timeout: 16000,
  }));
  insertRow(exec, "monitor", monitorRow({ id: 5, name: "DNS Example", type: "dns", interval: 60, url: "example.test" }));
  insertRow(exec, "monitor", monitorRow({ id: 6, name: "Duplicate Example", push_token: "dup-token" }));
  insertRow(exec, "monitor", monitorRow({
    id: 7,
    name: "Same Address",
    type: "http",
    interval: 60,
    url: "https://existing.example.test/status",
    timeout: 16000,
  }));
  insertRow(exec, "monitor", monitorRow({
    id: 8,
    name: "Self Signed Example",
    type: "http",
    interval: 60,
    url: "https://selfsigned.example.test/",
    timeout: 16000,
    ignore_tls: 1,
  }));
  const bytes = (db as unknown as { export(): Uint8Array }).export();
  db.close();
  return bytes;
}

function existingMonitor(overrides: Partial<ApiMonitor>): ApiMonitor {
  return {
    id: "existing-1",
    name: "Existing",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 0,
    url: null,
    method: "GET",
    expected_status: null,
    timeout_ms: 8000,
    latency_threshold_ms: null,
    follow_redirects: false,
    ignore_tls: false,
    push_token: null,
    notify_type: null,
    notify_webhook_url_set: false,
    notify_telegram_bot_token_set: false,
    notify_telegram_chat_id: null,
    notify_telegram_thread_id: null,
    notify_telegram_silent: false,
    paused: false,
    paused_until: null,
    push_limit_per_hour: 120,
    state: null,
    own_state: null,
    own_message: null,
    own_at: null,
    subchecks: [],
    results: [],
    deadline_at: null,
    created_at: 0,
    updated_at: 0,
    alert_failure: null,
    ...overrides,
  };
}

const EXISTING: ApiMonitor[] = [
  existingMonitor({ id: "existing-name", name: "duplicate example" }),
  existingMonitor({ id: "existing-url", name: "Existing Web", type: "pull", url: "https://existing.example.test/status" }),
];

function monitor(preview: KumaPreview, name: string) {
  const found = preview.monitors.find((m) => m.name === name);
  assert.ok(found, `monitor ${name} exists`);
  return found;
}

async function previewFor(v2: boolean, overrides: Partial<KumaImportOptions> = {}): Promise<KumaPreview> {
  const snapshot = await readKumaSnapshot(buildDatabase(v2), options(overrides));
  return buildPreview(snapshot, options(overrides));
}

test("synthetic v1, v2 and JSON files are read and previewed", async () => {
  const v1 = await previewFor(false);
  assert.equal(v1.sourceFormat, "kuma-db-v1");
  assert.equal(v1.summary.total, 8);
  assert.equal(v1.summary.skip, 1);
  assert.ok(monitor(v1, "DNS Example").skipReason?.includes("not supported"));
  assert.ok(v1.warnings.some((w) => /history is not imported/i.test(w)));
  assert.ok(v1.gaps.some((g) => g.includes("Example Group")));
  assert.ok(monitor(v1, "Example Web").gaps.some((g) => g.includes("Telegram custom template")));

  const v2 = await previewFor(true);
  assert.equal(v2.sourceFormat, "kuma-db-v2");
  assert.equal(v2.monitors.length, v1.monitors.length);

  const json = JSON.stringify({
    version: "1",
    monitorList: [
      {
        id: 1,
        name: "Backup Web",
        type: "http",
        interval: 60,
        url: "https://backup.example.test/",
        timeout: 16,
        maxredirects: 10,
        accepted_statuscodes: ["200-299"],
        maxretries: 0,
        ignoreTls: false,
        upsideDown: false,
        active: true,
      },
    ],
    notificationList: [],
  });
  const snapshot = await readKumaSnapshot(json, options());
  const backup = buildPreview(snapshot, options());
  assert.equal(backup.sourceFormat, "kuma-backup-v1");
  assert.equal(backup.monitors.length, 1);
  assert.equal(backup.monitors[0]!.draft?.url, "https://backup.example.test/");
});

test("duplicates by name or address are marked and unticked by default", async () => {
  const preview = await previewFor(false);
  const nameDup = monitor(preview, "Duplicate Example");
  const urlDup = monitor(preview, "Same Address");
  const { views } = buildMonitorViews(preview, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: EXISTING,
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  });
  const duplicate = (name: string): string | null => views.find((v) => v.monitor.name === name)!.duplicate;
  assert.match(duplicate("Duplicate Example") ?? "", /already exists/);
  assert.match(duplicate("Same Address") ?? "", /address already exists/);
  assert.equal(duplicate("Private Example"), null);
  const selection = defaultSelection(preview, EXISTING);
  assert.ok(!selection.has(nameDup.sourceId));
  assert.ok(!selection.has(urlDup.sourceId));
  assert.ok(selection.has(monitor(preview, "Private Example").sourceId));
  const plan = planImport(preview, EXISTING, selection, new Set());
  assert.ok(plan.requests.every((r) => r.body.name !== "Duplicate Example" && r.body.name !== "Same Address"));
  assert.ok(plan.notSelected.some((item) => item.name === "Duplicate Example"));
  assert.ok(plan.notSelected.some((item) => item.name === "Same Address"));
});

test("secrets are absent from requests unless opted in, separately for alerts and push tokens", async () => {
  const secretFragments = [
    "synthetic-bot-token-1",
    "synthetic-webhook-secret",
    "query-secret-value",
    "synthetic-main-token-1",
    "synthetic-health-token-1",
  ];
  const base = await previewFor(false);
  const selection = new Set(base.monitors.filter((m) => m.action === "create").map((m) => m.sourceId));
  const nonePlan = planImport(base, EXISTING, selection, new Set());
  const noneJson = JSON.stringify(nonePlan.requests);
  for (const fragment of secretFragments) assert.ok(!noneJson.includes(fragment), `no secrets by default: ${fragment}`);
  assert.ok(!noneJson.includes("leftover-ignored"), "a leftover push token on an HTTP monitor is never used");
  assert.equal(monitor(base, "Example Web").draft?.url, "https://example.test/health", "query stripped");
  assert.ok(monitor(base, "Watchdog - Example").gaps.some((g) => g.includes("push token cannot be kept")));
  assert.ok(monitor(base, "Example Web").gaps.some((g) => g.includes("Telegram") && g.includes("secrets were not opted in")));
  assert.ok(monitor(base, "Watchdog - Example").gaps.some((g) => g.includes("Webhook notification") && g.includes("secrets were not opted in")));

  const alerts = await previewFor(false, { includeSecrets: true, includePushTokens: false });
  const alertsPlan = planImport(alerts, EXISTING, selection, new Set());
  const alertsJson = JSON.stringify(alertsPlan.requests);
  assert.ok(alertsJson.includes("synthetic-bot-token-1"));
  assert.ok(alertsJson.includes("synthetic-webhook-secret"));
  assert.ok(alertsJson.includes("query-secret-value"));
  assert.ok(!alertsJson.includes("synthetic-main-token-1"), "push tokens stay out without their own opt-in");
  assert.ok(monitor(alerts, "Watchdog - Example").gaps.some((g) => g.includes("push token cannot be kept")));

  const tokens = await previewFor(false, { includePushTokens: true });
  const tokensPlan = planImport(tokens, EXISTING, selection, new Set());
  const tokensJson = JSON.stringify(tokensPlan.requests);
  assert.ok(tokensJson.includes("synthetic-main-token-1"));
  assert.ok(!tokensJson.includes("synthetic-bot-token-1"));
  assert.ok(!tokensJson.includes("synthetic-webhook-secret"));
  assert.ok(!tokensJson.includes("query-secret-value"));
  assert.equal(monitor(tokens, "Example Web").draft?.url, "https://example.test/health");
  assert.ok(monitor(tokens, "Example Web").gaps.some((g) => g.includes("Telegram") && g.includes("secrets were not opted in")));

  const both = await previewFor(false, { includeSecrets: true, includePushTokens: true });
  const bothJson = JSON.stringify(planImport(both, EXISTING, selection, new Set()).requests);
  for (const fragment of secretFragments) assert.ok(bothJson.includes(fragment), `opted in: ${fragment}`);
});

test("Watchdog pairs match ignoring case and are joined only when confirmed", async () => {
  const preview = await previewFor(false, { includeSecrets: true, includePushTokens: true });
  assert.equal(preview.pairSuggestions.length, 1);
  const pair = preview.pairSuggestions[0]!;
  assert.equal(pair.mainName, "Watchdog - Example");
  assert.equal(pair.healthName, "Watchdog - example Health");
  assert.equal(pair.subCheckTtlSeconds, 60);
  assert.ok(pair.senderChange.includes("check=health"));
  const main = monitor(preview, "Watchdog - Example");
  const health = monitor(preview, "Watchdog - example Health");
  assert.equal(main.pairRole, "main");
  assert.equal(health.pairRole, "health");

  const selection = defaultSelection(preview, EXISTING);
  assert.ok(joinablePairs(preview, selection).has(pair.id));
  const unjoined = planImport(preview, EXISTING, selection, new Set());
  assert.equal(unjoined.requests.filter((r) => r.body.type === "push" && r.body.name.toLowerCase().startsWith("watchdog - example")).length, 2, "not merged without a yes");
  assert.equal(unjoined.joinedPairs.length, 0);

  const joined = planImport(preview, EXISTING, selection, new Set([pair.id]));
  const joinedRequests = joined.requests.filter((r) => r.joinedPair !== null);
  assert.equal(joinedRequests.length, 1);
  const request = joinedRequests[0]!;
  assert.deepEqual(request.sourceIds, [main.sourceId, health.sourceId]);
  assert.equal(request.body.name, "Watchdog - Example");
  assert.equal(request.body.push_token, "synthetic-main-token-1");
  assert.equal(joined.joinedPairs.length, 1);
  assert.ok(joined.joinedPairs[0]!.senderAction.includes('"Watchdog - example Health"'));
  assert.ok(joined.joinedPairs[0]!.senderAction.includes("check=health"));
  assert.ok(joined.joinedPairs[0]!.senderAction.includes("ttl=60"));
  assert.ok(!joined.requests.some((r) => r.body.name === "Watchdog - example Health"), "health half not created separately");

  // Unticking one half makes the pair unjoinable and leaves the other out of the join.
  const withoutHealth = new Set(selection);
  withoutHealth.delete(health.sourceId);
  assert.ok(!joinablePairs(preview, withoutHealth).has(pair.id));
  const partial = planImport(preview, EXISTING, withoutHealth, new Set([pair.id]));
  assert.equal(partial.joinedPairs.length, 0);
  assert.ok(partial.notSelected.some((item) => item.name === "Watchdog - example Health"));
});

test("installation limits are applied in the preview: interval, timeout, private host and budget", async () => {
  const cf = importLimitsFor("cloudflare");
  assert.equal(cf.minIntervalSeconds, 60);
  assert.equal(cf.maxPullPerMinute, 40);
  assert.equal(cf.allowPrivateTargets, false);

  const cloudflare = await previewFor(false);
  const web = monitor(cloudflare, "Example Web");
  assert.equal(web.draft?.interval_seconds, 60);
  assert.equal(web.draft?.timeout_ms, 8000);
  assert.ok(web.changes.some((c) => c.field === "interval_seconds" && c.from === 20 && c.to === 60));
  assert.ok(web.changes.some((c) => c.field === "timeout_ms" && c.from === 48000 && c.to === 8000));
  assert.ok(monitor(cloudflare, "Private Example").warnings.some((w) => w.includes("192.168.1.50") && w.includes("Cloudflare cannot reach it")));
  assert.ok(monitor(cloudflare, "Self Signed Example").warnings.some((w) => w.includes("ignore_tls")));

  const node = await previewFor(false, { target: "node" });
  const nodeWeb = monitor(node, "Example Web");
  assert.equal(nodeWeb.draft?.interval_seconds, 20);
  assert.equal(nodeWeb.draft?.timeout_ms, 30000);
  assert.ok(!monitor(node, "Private Example").warnings.some((w) => w.includes("Cloudflare cannot reach it")));
  assert.equal(monitor(node, "Self Signed Example").draft?.ignore_tls, true);

  const many = Array.from({ length: 41 }, (_, i) => ({
    id: i + 1,
    name: `Budget ${i + 1}`,
    type: "http",
    interval: 60,
    url: `https://budget-${i + 1}.example.test/`,
    timeout: 10,
    maxredirects: 10,
    accepted_statuscodes: ["200-299"],
    maxretries: 0,
    ignoreTls: false,
    upsideDown: false,
    active: true,
  }));
  const big = buildPreview(await readKumaSnapshot(JSON.stringify({ version: "1", monitorList: many }), options()), options());
  // Redirects are followed by default: 41 web monitors weigh 4 each, so 164 a minute.
  assert.ok(big.warnings.some((w) => w.includes("164 pull checks a minute") && w.includes("budget is 40")));
});

function backupPreview(
  monitors: Record<string, unknown>[],
  overrides: Partial<KumaImportOptions> = {},
  notifications: Record<string, unknown>[] = [],
): KumaPreview {
  return parseKumaBackupJson(JSON.stringify({ version: "1", monitorList: monitors, notificationList: notifications }), options(overrides));
}

function httpBackup(id: number, name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name,
    type: "http",
    interval: 60,
    url: `https://site-${id}.example.test/`,
    timeout: 10,
    maxredirects: 10,
    accepted_statuscodes: ["200-299"],
    maxretries: 0,
    ignoreTls: false,
    upsideDown: false,
    active: true,
    ...overrides,
  };
}

function pushBackup(id: number, name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name, type: "push", interval: 60, maxretries: 0, active: true, ...overrides };
}

test("budget preview counts redirects and current use exactly as the API does", () => {
  const monitors = [...Array.from({ length: 11 }, (_, i) => httpBackup(i + 1, `Site ${i + 1}`)), pushBackup(12, "Push Example")];
  const preview = backupPreview(monitors);
  const selected = defaultSelection(preview, []);
  const plan = planImport(preview, [], selected, new Set());
  assert.equal(plan.requests.length, 12);
  assert.equal(plan.budget.ok, false, "11 redirecting web monitors plus a push is over 40 web checks");
  assert.equal(plan.budget.over, "pull");
  assert.equal(plan.budget.overRateText, "44");
  assert.equal(plan.budget.redirecting, 11);
  // The same shared check the API runs says the same.
  const combined = plan.requests
    .filter((r) => !r.paused)
    .map((r) => ({ type: r.body.type, interval_seconds: r.body.interval_seconds, paused: false, follow_redirects: r.body.follow_redirects }));
  assert.equal(checkCheckBudget(combined, importLimitsFor("cloudflare")).ok, false);

  // The two ways out: fewer monitors, or stop following redirects (only when chosen).
  const pullIds = new Set(preview.monitors.filter((m) => m.draft?.type === "pull").map((m) => m.sourceId));
  const fixed = planImport(preview, [], selected, new Set(), { noRedirect: pullIds });
  assert.equal(fixed.budget.ok, true);
  assert.equal(fixed.budget.redirecting, 0);
  assert.ok(fixed.requests.filter((r) => r.body.type === "pull").every((r) => r.body.follow_redirects === false));
  assert.ok(plan.requests.filter((r) => r.body.type === "pull").every((r) => r.body.follow_redirects === true), "redirects are never changed silently");
  const fewer = new Set(selected);
  fewer.delete(preview.monitors[10]!.sourceId);
  assert.equal(planImport(preview, [], fewer, new Set()).budget.ok, true, "10 redirecting web monitors are exactly 40");

  // Existing use counts, open-ended pauses free their place, timed pauses do not.
  const nineExisting = Array.from({ length: 9 }, (_, i) =>
    existingMonitor({ id: `e${i}`, name: `Existing ${i}`, type: "pull", url: `https://existing-${i}.example.test/`, interval_seconds: 60, follow_redirects: true }),
  );
  const two = backupPreview([httpBackup(1, "One"), httpBackup(2, "Two")]);
  const twoSelected = defaultSelection(two, []);
  const withExisting = planImport(two, nineExisting, twoSelected, new Set(), { currentUsage: { pull: 36, total: 36 } });
  assert.equal(withExisting.budget.pullUsed, 36);
  assert.equal(withExisting.budget.over, "pull");
  assert.equal(withExisting.budget.overRateText, "44");
  assert.equal(withExisting.budget.totalAfter, 44);
  const existingBudget = nineExisting.map((m) => ({
    type: m.type,
    interval_seconds: m.interval_seconds,
    paused: m.paused,
    paused_until: m.paused_until,
    follow_redirects: m.follow_redirects,
  }));
  assert.equal(
    checkCheckBudget(
      [...existingBudget, ...withExisting.requests.map((r) => ({ type: r.body.type, interval_seconds: r.body.interval_seconds, paused: false, follow_redirects: r.body.follow_redirects }))],
      importLimitsFor("cloudflare"),
    ).ok,
    false,
  );
  const pausedOpen = [existingMonitor({ id: "p1", name: "Paused", type: "pull", interval_seconds: 60, follow_redirects: true, paused: true, paused_until: null })];
  assert.equal(planImport(two, pausedOpen, twoSelected, new Set()).budget.ok, true, "an open-ended pause frees its place");
  assert.equal(planImport(two, pausedOpen, twoSelected, new Set()).budget.pullAfter, 8);
  const pausedTimed = [existingMonitor({ id: "p2", name: "Paused timed", type: "pull", interval_seconds: 60, follow_redirects: true, paused: true, paused_until: Date.now() + 60_000 })];
  assert.equal(planImport(two, pausedTimed, twoSelected, new Set()).budget.pullAfter, 12, "a timed pause still counts");
});

function fakeApi(initial: ApiMonitor[] = []): {
  api: ImportApi;
  server: ApiMonitor[];
  calls: { create: number; pause: number; list: number };
  setCreateFail: (fn: (body: CreateMonitorRequest, call: number) => void) => void;
  setPauseFail: (fn: (id: string, call: number) => void) => void;
  setListFail: (fn: (call: number) => void) => void;
} {
  const server = [...initial];
  const calls = { create: 0, pause: 0, list: 0 };
  let createFail: (body: CreateMonitorRequest, call: number) => void = () => undefined;
  let pauseFail: (id: string, call: number) => void = () => undefined;
  let listFail: (call: number) => void = () => undefined;
  const api: ImportApi = {
    async create(body) {
      calls.create += 1;
      createFail(body, calls.create);
      const created = existingMonitor({
        id: `created-${calls.create}`,
        name: body.name,
        type: body.type,
        url: body.url ?? null,
        push_token: body.push_token ?? null,
      });
      server.push(created);
      return created;
    },
    async pause(id) {
      calls.pause += 1;
      pauseFail(id, calls.pause);
      const found = server.find((m) => m.id === id);
      assert.ok(found);
      return { ...found, paused: true };
    },
    async list() {
      calls.list += 1;
      listFail(calls.list);
      return [...server];
    },
  };
  return {
    api,
    server,
    calls,
    setCreateFail: (fn) => {
      createFail = fn;
    },
    setPauseFail: (fn) => {
      pauseFail = fn;
    },
    setListFail: (fn) => {
      listFail = fn;
    },
  };
}

function threePushPlan(includePushTokens = true) {
  const preview = backupPreview(
    [pushBackup(1, "First Push", { pushToken: "first-token" }), pushBackupFix(2, "Second Push"), pushBackup(3, "Third Push", { pushToken: "third-token" })],
    { includePushTokens },
  );
  const selected = defaultSelection(preview, []);
  return { preview, selected, plan: planImport(preview, [], selected, new Set()) };
}

function pushBackupFix(id: number, name: string): Record<string, unknown> {
  return pushBackup(id, name, { pushToken: "second-token" });
}

test("a refused monitor does not block the rest, and can be corrected, skipped or retried", async () => {
  const { plan } = threePushPlan();
  const fake = fakeApi();
  let refuseSecond = true;
  fake.setCreateFail((body) => {
    if (body.name === "Second Push" && refuseSecond) throw new ApiError(409, "push_token_in_use", "push_token is already in use");
  });
  const run = createImportRun(plan.requests, []);
  await runImport(run, fake.api);
  assert.deepEqual(run.outcomes.map((o) => o.status), ["created", "refused", "created"]);
  assert.equal(allImported(run), true, "a 4xx refusal is terminal, not a stopped run");
  assert.equal(run.stop, undefined);
  assert.equal(importPhase(run, false), "finished-refused");
  assert.equal(PHASE_TEXT["finished-refused"], "Import finished with some refused");
  assert.equal(run.outcomes[1]!.name, "Second Push");
  assert.equal(run.outcomes[1]!.error, problemText(new ApiError(409, "push_token_in_use", "push_token is already in use")));
  assert.equal(fake.calls.create, 3, "the third monitor was still tried after the second was refused");

  // Correct the refused one: use a new push token, then retry only it.
  refuseSecond = false;
  const corrected = applyCorrection(run.requests[1]!.body, { new_push_token: true });
  assert.equal(corrected.push_token, undefined);
  assert.equal(corrected.name, "Second Push");
  run.requests[1]!.body = corrected;
  await runImport(run, fake.api, { only: [1] });
  assert.equal(run.outcomes[1]!.status, "created");
  assert.equal(importPhase(run, false), "finished");
  assert.equal(fake.calls.create, 4, "only the refused one was tried again");
  assert.deepEqual(fake.server.map((m) => m.name).sort(), ["First Push", "Second Push", "Third Push"]);

  // Skipping a refused one finishes cleanly and never creates it.
  const { plan: plan2 } = threePushPlan();
  const fake2 = fakeApi();
  fake2.setCreateFail((body) => {
    if (body.name === "Second Push") throw new ApiError(409, "push_token_in_use", "push_token is already in use");
  });
  const run2 = createImportRun(plan2.requests, []);
  await runImport(run2, fake2.api);
  const skipped = skipOutcome(run2, 1);
  assert.equal(skipped.outcomes[1]!.status, "skipped");
  assert.equal(importPhase(skipped, false), "finished");
  assert.equal(skipped.outcomes[1]!.skipReason, "Skipped by you.");
  assert.equal(fake2.calls.create, 3);
});

test("a lost connection, an ended session or a 5xx stops the run, and continuing keeps the state", async () => {
  // 401: stops, the refused monitor stays pending, and after signing in it continues.
  const { plan } = threePushPlan();
  const fake = fakeApi();
  let unauthorized = true;
  fake.setCreateFail((body) => {
    if (body.name === "Second Push" && unauthorized) throw new ApiError(401, "unauthorized", "sign in");
  });
  const run = createImportRun(plan.requests, []);
  await runImport(run, fake.api);
  assert.deepEqual(run.outcomes.map((o) => o.status), ["created", "pending", "pending"]);
  assert.equal(run.stop?.kind, "session");
  assert.equal(importPhase(run, false), "stopped");
  assert.equal(importPhase(run, true), "running", "while working it says running, never stopped");
  assert.equal(PHASE_TEXT.stopped, "Import stopped");
  assert.equal(fake.calls.create, 2);
  unauthorized = false;
  await runImport(run, fake.api);
  assert.equal(run.stop, undefined);
  assert.equal(importPhase(run, false), "finished");
  assert.deepEqual(fake.server.map((m) => m.name).sort(), ["First Push", "Second Push", "Third Push"]);
  assert.equal(fake.calls.create, 4, "the first monitor was not created again");

  // 5xx: stops; continuing retries the stopped request and the rest.
  const { plan: plan5 } = threePushPlan();
  const fake5 = fakeApi();
  let serverError = true;
  fake5.setCreateFail((body) => {
    if (body.name === "Second Push" && serverError) throw new ApiError(503, "unavailable", "database busy");
  });
  const run5 = createImportRun(plan5.requests, []);
  await runImport(run5, fake5.api);
  assert.equal(run5.outcomes[1]!.status, "unknown", "a 5xx may have created it: unknown until the list is read");
  assert.equal(run5.outcomes[2]!.status, "pending");
  assert.equal(run5.stop?.kind, "server");
  assert.equal(importPhase(run5, false), "stopped");
  serverError = false;
  await runImport(run5, fake5.api);
  assert.equal(importPhase(run5, false), "finished");
  assert.deepEqual(fake5.server.map((m) => m.name).sort(), ["First Push", "Second Push", "Third Push"]);
  assert.equal(fake5.calls.create, 4);
});

test("a lost answer is unknown until the monitor list is read again, then resolved without a duplicate", async () => {
  const { plan } = threePushPlan();
  const fake = fakeApi();
  let loseAnswer = true;
  // The server creates it, then the answer is lost.
  fake.setCreateFail((body) => {
    if (body.name === "First Push" && loseAnswer) {
      // fakeApi pushes after createFail, so throw from list? Instead simulate by wrapping create.
    }
  });
  const server: ApiMonitor[] = [];
  let createCalls = 0;
  const api: ImportApi = {
    async create(body) {
      createCalls += 1;
      if (body.name === "Second Push" && loseAnswer) {
        server.push(existingMonitor({ id: "lost-1", name: body.name, type: body.type, push_token: body.push_token ?? null }));
        loseAnswer = false;
        throw new ApiError(0, "offline", "Canary could not be reached.");
      }
      const created = existingMonitor({ id: `created-${createCalls}`, name: body.name, type: body.type, push_token: body.push_token ?? null });
      server.push(created);
      return created;
    },
    async pause(id) {
      const found = server.find((m) => m.id === id);
      assert.ok(found);
      return { ...found, paused: true };
    },
    async list() {
      return [...server];
    },
  };
  const run = createImportRun(plan.requests, []);
  await runImport(run, api);
  assert.equal(run.outcomes[0]!.status, "created");
  assert.equal(run.outcomes[1]!.status, "unknown");
  assert.equal(run.outcomes[2]!.status, "pending");
  assert.equal(run.stop?.kind, "connection");
  assert.equal(importPhase(run, false), "stopped");
  assert.equal(createCalls, 2);
  await runImport(run, api);
  assert.equal(run.outcomes[1]!.status, "created");
  assert.equal(run.outcomes[1]!.recovered, true);
  assert.equal(run.outcomes[2]!.status, "created");
  assert.equal(createCalls, 3, "the lost answer was found in the list, not created twice");
  assert.deepEqual(server.map((m) => m.name).sort(), ["First Push", "Second Push", "Third Push"]);

  // If the list cannot be read before the retry, the unknown stays unknown and nothing is created.
  const { plan: plan2 } = threePushPlan();
  let calls2 = 0;
  let lists2 = 0;
  const api2: ImportApi = {
    async create(body) {
      calls2 += 1;
      if (body.name === "First Push") throw new ApiError(0, "offline", "Canary could not be reached.");
      return existingMonitor({ id: `x-${calls2}`, name: body.name, type: body.type });
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      lists2 += 1;
      if (lists2 > 2) throw new ApiError(503, "unavailable", "database busy");
      return [];
    },
  };
  const run2 = createImportRun(plan2.requests, []);
  await runImport(run2, api2);
  assert.equal(run2.outcomes[0]!.status, "unknown");
  await runImport(run2, api2);
  assert.equal(run2.outcomes[0]!.status, "unknown");
  assert.equal(run2.stop?.kind, "server");
  assert.equal(calls2, 1);
});

test("reading the list before importing skips a monitor another tab already created", async () => {
  const preview = backupPreview([pushBackup(1, "First Push", { pushToken: "first-token" }), pushBackup(2, "Second Push", { pushToken: "second-token" })], {
    includePushTokens: true,
  });
  const selected = defaultSelection(preview, []);
  const plan = planImport(preview, [], selected, new Set());
  // The other tab created First Push after this tab read its empty list.
  const otherTab = existingMonitor({ id: "other-tab", name: "First Push", type: "push", push_token: "first-token" });
  const fake = fakeApi([otherTab]);
  const run = createImportRun(plan.requests, []);
  await runImport(run, fake.api);
  assert.equal(run.outcomes[0]!.status, "skipped");
  assert.match(run.outcomes[0]!.skipReason ?? "", /Already in Canary/);
  assert.equal(run.outcomes[1]!.status, "created");
  assert.equal(fake.calls.create, 1, "the monitor another tab created was not created again");
  assert.equal(fake.server.filter((m) => m.name === "First Push").length, 1);
  assert.equal(importPhase(run, false), "finished");
});

test("a monitor created but not paused is paused on retry, not created again", async () => {
  const preview = backupPreview([pushBackup(1, "Paused Example", { active: false, pushToken: "paused-token" })], { includePushTokens: true });
  const plan = planImport(preview, [], defaultSelection(preview, []), new Set());
  assert.equal(plan.requests[0]!.paused, true);
  const fake = fakeApi();
  let failPause = true;
  fake.setPauseFail(() => {
    if (failPause) {
      failPause = false;
      throw new ApiError(503, "conflict", "monitor was changed concurrently");
    }
  });
  const run = createImportRun(plan.requests, []);
  await runImport(run, fake.api);
  assert.equal(run.outcomes[0]!.status, "created");
  assert.equal(run.outcomes[0]!.paused, false);
  assert.equal(run.stop?.kind, "server");
  assert.equal(importPhase(run, false), "stopped");
  await runImport(run, fake.api);
  assert.equal(importPhase(run, false), "finished");
  assert.equal(run.outcomes[0]!.paused, true);
  assert.equal(fake.calls.create, 1);
  assert.equal(fake.calls.pause, 2);
});

test("alert destinations are shown without secrets, and the preview words stay plain", async () => {
  const preview = await previewFor(false, { includeSecrets: true, includePushTokens: true });
  const selected = defaultSelection(preview, EXISTING);
  const joined = new Set<string>();
  const ctx = {
    target: "cloudflare" as const,
    includeSecrets: true,
    keepPushTokens: true,
    existing: EXISTING,
    noRedirect: new Set<string>(),
    joined,
    joinable: joinablePairs(preview, selected),
  };
  const { views, commonNotes } = buildMonitorViews(preview, ctx);
  const notes = fileNotes(preview, commonNotes);
  const view = (name: string) => views.find((v) => v.monitor.name === name)!;
  assert.equal(view("DNS Example").group, "cant");
  assert.equal(view("Duplicate Example").group, "look");
  assert.equal(view("Private Example").group, "look");
  assert.equal(view("Self Signed Example").group, "look");
  assert.equal(view("Example Web").group, "look");
  assert.equal(view("Example Web").note, "Telegram template not imported");
  assert.equal(view("Private Example").note, "Private address not reachable");
  assert.equal(view("Self Signed Example").note, "Certificate check stays on");
  assert.equal(view("DNS Example").note, "Not supported");
  assert.ok(view("Example Web").what.includes("Telegram · chat 100200300"));
  assert.ok(view("Example Web").what.includes("https://example.test/health?…"));
  assert.ok(!view("Example Web").what.includes("query-secret-value"));
  assert.ok(view("Watchdog - Example").what.includes("Webhook · hooks.example.test"));
  const details = view("Example Web").details.map((d) => `${d.label}: ${d.text}`).join("\n");
  assert.ok(details.includes("Telegram · chat 100200300"));
  assert.ok(details.includes("Checks every minute instead of every 20 s"));
  const plainInterval = backupPreview([httpBackup(1, "Interval Site", { interval: 20 })]);
  const intervalView = buildMonitorViews(plainInterval, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views[0]!;
  assert.equal(intervalView.note, "Every minute instead of 20 s");
  assert.ok(details.includes("Gives up after 8 s instead of 48 s"));
  assert.ok(details.includes("Each check counts as 4 towards the Cloudflare limit"));
  assert.ok(details.includes("custom Telegram message template") || details.includes("Telegram message template"));
  const shown = views.map((v) => ({
    group: v.group,
    duplicate: v.duplicate,
    what: v.what,
    note: v.note,
    alert: v.alert,
    details: v.details,
    pair: v.pair ? { mainName: v.pair.mainName, healthName: v.pair.healthName } : null,
  }));
  const allText = JSON.stringify({ shown, commonNotes, notes });
  for (const secret of ["synthetic-bot-token-1", "synthetic-webhook-secret", "query-secret-value", "synthetic-main-token-1"]) {
    assert.ok(!allText.includes(secret), `no secret in preview words: ${secret}`);
  }
  for (const banned of ["ignore_tls", "maxretries", "plan marks", "opted in", "create API", "48000 ms", "maxredirects", "expiry_notification", "basic_auth", "pull monitor", "consecutive failures", "joined monitor"]) {
    assert.ok(!allText.includes(banned), `no internal word in preview: ${banned}`);
  }
  assert.ok(details.includes("failed checks in a row."), "the number of failed checks is under Details");
  assert.ok(commonNotes.some((n) => n.includes("A push monitor shows no data until its sender pushes once.")));
  assert.ok(notes.includes("Monitor history is not imported."));
  assert.ok(notes.some((n) => n.includes("Example Group")));
  assert.ok(notes.some((n) => n.includes("URL paths are imported as written")));
  assert.equal(notes.filter((n) => n === "Monitor history is not imported.").length, 1);

  // A paused monitor starts paused and says so in plain words.
  const pausedPreview = backupPreview([pushBackup(1, "Paused Example", { active: false })]);
  const pausedView = buildMonitorViews(pausedPreview, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views[0]!;
  assert.equal(pausedView.group, "ready");
  assert.equal(pausedView.note, "Starts paused");
  const pausedText = JSON.stringify({ what: pausedView.what, note: pausedView.note, details: pausedView.details });
  assert.ok(pausedText.includes("Starts paused, as it is in Uptime Kuma."));
  assert.ok(!pausedText.includes("plan marks"));
  assert.ok(!pausedText.includes("create API"));

  // Alert destination helper: host only for webhooks, chat for Telegram, never a secret.
  assert.equal(alertDestination({ name: "x", type: "push", interval_seconds: 60, grace_seconds: 0 }), null);
  assert.equal(
    alertDestination({
      name: "x",
      type: "push",
      interval_seconds: 60,
      grace_seconds: 0,
      notify_type: "webhook",
      notify_webhook_url: "https://hooks.example.test/secret-path?token=abc",
    }),
    "Webhook · hooks.example.test",
  );
  assert.equal(
    alertDestination({
      name: "x",
      type: "push",
      interval_seconds: 60,
      grace_seconds: 0,
      notify_type: "telegram",
      notify_telegram_chat_id: "100200300",
      notify_telegram_thread_id: "7",
      notify_telegram_silent: true,
    }),
    "Telegram · chat 100200300 · topic 7 · silent",
  );
});

test("applyCorrection changes only what the person chose", () => {
  const base: CreateMonitorRequest = {
    name: "Example",
    type: "pull",
    interval_seconds: 60,
    grace_seconds: 0,
    url: "https://example.test/",
    follow_redirects: true,
    notify_type: "telegram",
    notify_telegram_bot_token: "old-token",
    notify_telegram_chat_id: "100",
  };
  assert.deepEqual(applyCorrection(base, { interval_seconds: 120, follow_redirects: false }), {
    ...base,
    interval_seconds: 120,
    follow_redirects: false,
  });
  assert.equal(applyCorrection(base, { keep_alert: false }).notify_type, undefined);
  const tg = applyCorrection(base, { bot_token: "new-token", chat_id: "200" });
  assert.equal(tg.notify_telegram_bot_token, "new-token");
  assert.equal(tg.notify_telegram_chat_id, "200");
  const hook = applyCorrection({ ...base, notify_type: "webhook", notify_webhook_url: "https://old.example.test/" }, { webhook_url: "https://new.example.test/" });
  assert.equal(hook.notify_webhook_url, "https://new.example.test/");
  const push: CreateMonitorRequest = { name: "P", type: "push", interval_seconds: 60, grace_seconds: 0, push_token: "t" };
  assert.equal(applyCorrection(push, { new_push_token: true }).push_token, undefined);
  assert.equal(applyCorrection(push, {}).push_token, "t");
});

test("long names are cut between characters, never inside an emoji", async () => {
  const name = `${"A".repeat(199)}😀tail`;
  const preview = backupPreview([pushBackup(1, name)]);
  const cut = preview.monitors[0]!.draft?.name ?? "";
  assert.equal(cut.length, 199);
  assert.equal(cut, "A".repeat(199));
  assert.ok(!/[\uD800-\uDFFF]/.test(cut), "no lone surrogate");
});

test("a very large file is refused before reading, with shrink guidance", () => {
  const fiveHundred = 500 * 1024 * 1024;
  const message = fileSizeProblem(fiveHundred, true);
  assert.ok(message);
  assert.match(message, /500\.0 MiB/);
  assert.match(message, /192\.0 MiB/);
  assert.ok(message.includes(KUMA_SHRINK_GUIDANCE));
  assert.match(fileSizeProblem(40 * 1024 * 1024, false) ?? "", /32\.0 MiB/);
  assert.equal(fileSizeProblem(1024, true), null);
  assert.equal(fileSizeProblem(1024, false), null);
  assert.equal(startsWithSqliteHeader(new TextEncoder().encode("SQLite format 3\0")), true);
  assert.equal(startsWithSqliteHeader(new TextEncoder().encode("{\"monitorList\":[]}")), false);
});

test("the target limits used by the preview match the two targets", () => {
  assert.deepEqual(
    { min: importLimitsFor("cloudflare").minIntervalSeconds, pull: importLimitsFor("cloudflare").maxPullPerMinute, private: importLimitsFor("cloudflare").allowPrivateTargets },
    { min: 60, pull: 40, private: false },
  );
  assert.deepEqual(
    { min: importLimitsFor("node").minIntervalSeconds, pull: importLimitsFor("node").maxPullPerMinute, private: importLimitsFor("node").allowPrivateTargets },
    { min: 10, pull: null, private: true },
  );
});

test("the result's sender to-do list has complete addresses in the right order", () => {
  // An ordinary push monitor: one row, copy the whole address.
  const ordinaryPreview = backupPreview([pushBackup(1, "Nightly backup", { pushToken: "nightly-token-1" })], { includePushTokens: true });
  const ordinaryPlan = planImport(ordinaryPreview, [], defaultSelection(ordinaryPreview, []), new Set());
  const ordinaryRun = createImportRun(ordinaryPlan.requests, []);
  ordinaryRun.outcomes[0]!.status = "created";
  ordinaryRun.outcomes[0]!.monitor = existingMonitor({ id: "m1", name: "Nightly backup", type: "push", push_token: "nightly-token-1" });
  const ordinaryRows = senderRows(ordinaryRun, "https://canary.example");
  assert.equal(ordinaryRows.length, 1);
  assert.equal(ordinaryRows[0]!.step, null);
  assert.equal(ordinaryRows[0]!.name, "Nightly backup");
  assert.deepEqual(ordinaryRows[0]!.parts, [
    { text: "use this command instead", address: shellCommand("https://canary.example/api/push/nightly-token-1"), copyLabel: "Copy command" },
    { text: "or this address", address: "https://canary.example/api/push/nightly-token-1", copyLabel: "Copy address" },
  ]);

  // A combined pair: main first, then the Health sender with both full addresses.
  const pairPreview = backupPreview(
    [pushBackup(1, "Watchdog - Example", { pushToken: "main-token-1" }), pushBackup(2, "Watchdog - Example Health", { interval: 30, pushToken: "health-token-1" })],
    { includePushTokens: true },
  );
  const pair = pairPreview.pairSuggestions[0]!;
  const pairPlan = planImport(pairPreview, [], defaultSelection(pairPreview, []), new Set([pair.id]));
  const pairRun = createImportRun(pairPlan.requests, []);
  pairRun.outcomes[0]!.status = "created";
  pairRun.outcomes[0]!.monitor = existingMonitor({ id: "m2", name: "Watchdog - Example", type: "push", push_token: "main-token-1" });
  const pairRows = senderRows(pairRun, "https://canary.example/");
  assert.equal(pairRows.length, 2);
  assert.equal(pairRows[0]!.step, 1);
  assert.equal(pairRows[0]!.name, "Watchdog - Example");
  assert.deepEqual(pairRows[0]!.parts, [
    { text: "use this command when working", address: shellCommand("https://canary.example/api/push/main-token-1"), copyLabel: "Copy command" },
    { text: "or this address", address: "https://canary.example/api/push/main-token-1", copyLabel: "Copy address" },
  ]);
  assert.equal(pairRows[1]!.step, 2);
  assert.equal(pairRows[1]!.name, "Watchdog - Example Health");
  assert.deepEqual(pairRows[1]!.parts, [
    { text: "send this command when healthy", address: shellCommand("https://canary.example/api/push/main-token-1?check=health&status=up&ttl=60"), copyLabel: "Copy command" },
    { text: "and this command when not", address: shellCommand("https://canary.example/api/push/main-token-1?check=health&status=degraded&ttl=60"), copyLabel: "Copy command" },
  ]);
  assert.ok(pairRows[1]!.parts[0]!.address.includes("'https://canary.example/api/push/main-token-1?check=health&status=up&ttl=60'"), "address is quoted for a shell");
});

test("differences are said once for all, in plain words, with no monitor prefixes", async () => {
  const preview = await previewFor(false, { includeSecrets: true, includePushTokens: true });
  const differences = differencesFor(preview, { target: "cloudflare", includeSecrets: true, keepPushTokens: true });
  assert.ok(differences.includes("Monitor history is not imported."));
  assert.ok(differences.includes("Follows at most 3 redirects instead of 10."));
  assert.ok(!differences.some((d) => d.includes("failed checks")), "retries are taken over");
  assert.ok(differences.some((d) => d.includes("custom Telegram message template")));
  assert.ok(differences.some((d) => d.includes("Example Group")));
  const expiryPreview = backupPreview([httpBackup(1, "Expiry Site", { expiryNotification: true })], { includeSecrets: true, includePushTokens: true });
  assert.ok(
    !differencesFor(expiryPreview, { target: "cloudflare", includeSecrets: true, keepPushTokens: true }).some((d) =>
      d.includes("Certificate expiry alerts are not imported"),
    ),
    "certificate expiry is said once in the visible line, not the closed section",
  );
  assert.equal(certificateExpiryLine(expiryPreview, [expiryPreview.monitors[0]!.sourceId]), "1 monitor won't alert when the certificate expires.");
  assert.equal(new Set(differences).size, differences.length, "no repeated line");
  for (const line of differences) {
    assert.ok(!line.startsWith("Example Web:") && !line.startsWith("Private Example:") && !line.startsWith("DNS Example:"), `no monitor prefix: ${line}`);
  }

  // A run's differences cover what was created, including a joined pair's dropped settings.
  const pairPreview = backupPreview(
    [pushBackup(1, "Watchdog - Example", { pushToken: "main-token-1" }), pushBackup(2, "Watchdog - Example Health", { interval: 30, maxretries: 1, retryInterval: 10, pushToken: "health-token-1" })],
    { includePushTokens: true },
  );
  const pair = pairPreview.pairSuggestions[0]!;
  const pairPlan = planImport(pairPreview, [], defaultSelection(pairPreview, []), new Set([pair.id]));
  const pairRun = createImportRun(pairPlan.requests, []);
  pairRun.outcomes[0]!.status = "created";
  pairRun.outcomes[0]!.monitor = existingMonitor({ id: "m2", name: "Watchdog - Example", type: "push", push_token: "main-token-1" });
  const runDiffs = runDifferences(pairRun, pairPreview, { target: "cloudflare", includeSecrets: true, keepPushTokens: true });
  assert.ok(runDiffs.some((d) => d.includes("The Health monitor's retry wait is covered")));
  assert.ok(runDiffs.some((d) => d.includes("The Health monitor's own push token is not kept")));
  assert.ok(runDiffs.includes("Monitor history is not imported."));
});

test("Not imported lists only monitors, one short reason each", async () => {
  const preview = await previewFor(false, { includeSecrets: true, includePushTokens: true });
  const selection = defaultSelection(preview, EXISTING);
  selection.delete(monitor(preview, "Private Example").sourceId);
  const plan = planImport(preview, EXISTING, selection, new Set());
  const run = createImportRun(plan.requests, []);
  // Mark one chosen monitor as skipped by the person.
  const index = run.outcomes.findIndex((o) => o.name === "Self Signed Example");
  assert.ok(index >= 0);
  run.outcomes[index]!.status = "skipped";
  run.outcomes[index]!.skipReason = "Skipped by you.";
  const left = leftOutMonitors(preview, plan, run);
  const reason = (name: string) => left.find((item) => item.name === name)?.reason;
  assert.equal(reason("DNS Example"), "DNS checks aren't supported");
  assert.equal(reason("Duplicate Example"), "Already in Canary");
  assert.equal(reason("Same Address"), "Already in Canary");
  assert.equal(reason("Private Example"), "Not chosen");
  assert.equal(reason("Self Signed Example"), "Skipped by you");
  assert.ok(!left.some((item) => item.name === "Example Web"), "created monitors are not listed");
  for (const item of left) assert.ok(item.reason.length < 60, item.reason);
});

test("the DNS row says DNS once, and the push-token line speaks in senders", async () => {
  const preview = await previewFor(false);
  const view = buildMonitorViews(preview, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: EXISTING,
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views.find((v) => v.monitor.name === "DNS Example")!;
  assert.equal(monitorTypeLabel(view.monitor), "DNS");
  assert.equal(view.what, "", "no second DNS line");
  assert.equal(view.note, "Not supported");
  assert.ok(view.details.some((d) => d.text.includes("DNS checks aren't supported")));

  const on = pushTokenChoiceNote(true);
  const off = pushTokenChoiceNote(false);
  assert.match(on, /^On: senders /);
  assert.match(off, /^Off: senders /);
  assert.ok(on.includes("server's address"));
  assert.ok(off.includes("new address"));
  assert.ok(!on.includes("script") && !off.includes("script"));
});

test("no internal words appear in the preview's or the result's text", async () => {
  const banned = [
    "ignore_tls",
    "maxretries",
    "maxredirects",
    "expiry_notification",
    "pull monitor",
    "consecutive failures",
    "joined monitor",
    "plan marks",
    "opted in",
    "create api",
    "48000 ms",
    "scripts",
  ];
  const texts: string[] = [];
  for (const includeSecrets of [false, true]) {
    for (const keepPushTokens of [false, true]) {
      const preview = await previewFor(false, { includeSecrets, includePushTokens: keepPushTokens });
      const selection = defaultSelection(preview, EXISTING);
      const plan = planImport(preview, EXISTING, selection, new Set());
      const ctx = {
        target: "cloudflare" as const,
        includeSecrets,
        keepPushTokens,
        existing: EXISTING,
        noRedirect: new Set<string>(),
        joined: new Set<string>(),
        joinable: joinablePairs(preview, selection),
      };
      const { views, commonNotes } = buildMonitorViews(preview, ctx);
      for (const view of views) {
        texts.push(view.what, view.note, view.duplicate ?? "", ...view.details.map((d) => `${d.label}: ${d.text}`));
      }
      texts.push(...fileNotes(preview, commonNotes));
      texts.push(...differencesFor(preview, { target: "cloudflare", includeSecrets, keepPushTokens }));
      texts.push(...leftOutMonitors(preview, plan, undefined).map((m) => `${m.name}: ${m.reason}`));
      const run = createImportRun(plan.requests, EXISTING);
      for (const outcome of run.outcomes) {
        if (outcome.monitor === undefined) {
          outcome.monitor = existingMonitor({ id: `m-${outcome.name}`, name: outcome.name, type: "push", push_token: "tok" });
        }
      }
      for (const outcome of run.outcomes) outcome.status = "created";
      for (const row of senderRows(run, "https://canary.example")) {
        texts.push(row.name, ...row.parts.flatMap((part) => [part.text, part.address, part.copyLabel]));
      }
      texts.push(...runDifferences(run, preview, { target: "cloudflare", includeSecrets, keepPushTokens }));
      texts.push(pushTokenChoiceNote(keepPushTokens));
    }
  }
  const all = texts.join("\n").toLowerCase();
  for (const word of banned) assert.ok(!all.includes(word), `internal word in page text: ${word}`);
});

const BANNED_WORDS = [
  "ignore_tls",
  "maxretries",
  "maxredirects",
  "expiry_notification",
  "pull monitor",
  "consecutive failures",
  "joined monitor",
  "plan marks",
  "opted in",
  "create api",
  "48000 ms",
  "scripts",
];

test("accepted status codes are explained on the row, not only in Details", () => {
  const preview = backupPreview([httpBackup(1, "Status Site", { accepted_statuscodes: ["200-299", "401"] })]);
  const view = buildMonitorViews(preview, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views[0]!;
  assert.equal(view.group, "look", "a changed status code needs a look");
  assert.equal(view.note, "Accepted 200-299 and 401 before; 2xx now");
  const details = view.details.map((d) => d.text).join("\n");
  assert.ok(details.includes("Uptime Kuma accepted 200-299 and 401; Canary will accept any 2xx response and show other answers as down."));
  const diffs = differencesFor(preview, { target: "cloudflare", includeSecrets: false, keepPushTokens: false });
  assert.ok(diffs.includes("Uptime Kuma accepted 200-299 and 401; Canary will accept any 2xx response and show other answers as down."));

  const range = backupPreview([httpBackup(1, "Range Site", { accepted_statuscodes: ["300-399"] })]);
  const rangeView = buildMonitorViews(range, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views[0]!;
  assert.equal(rangeView.note, "Accepted 300-399 before; 2xx now");
});

test("a combined pair tells which alert channel is kept or dropped on the row", () => {
  const notifications = [
    { id: 1, name: "Main Telegram", config: JSON.stringify({ type: "telegram", telegramBotToken: "100200300:synthetic-bot-token-ok", telegramChatID: "100200300" }), active: 1 },
    { id: 2, name: "Health Hook", config: JSON.stringify({ type: "webhook", webhookURL: "https://hooks.example.test/health-secret" }), active: 1 },
  ];
  const make = (mainHas: boolean, healthHas: boolean) =>
    backupPreview(
      [
        pushBackup(1, "Watchdog - Example", { pushToken: "main-token", ...(mainHas ? { notificationIDList: { "1": true } } : {}) }),
        pushBackup(2, "Watchdog - Example Health", { interval: 30, pushToken: "health-token", ...(healthHas ? { notificationIDList: { "2": true } } : {}) }),
      ],
      { includeSecrets: true, includePushTokens: true },
      notifications,
    );
  const viewsFor = (preview: KumaPreview, joined: boolean) => {
    const pair = preview.pairSuggestions[0]!;
    const joinedSet = joined ? new Set([pair.id]) : new Set<string>();
    return buildMonitorViews(preview, {
      target: "cloudflare",
      includeSecrets: true,
      keepPushTokens: true,
      existing: [],
      noRedirect: new Set(),
      joined: joinedSet,
      joinable: new Set([pair.id]),
    }).views;
  };

  // Both halves have a channel: the Health webhook is dropped, said on its row with a way not to combine.
  const both = make(true, true);
  const bothViews = viewsFor(both, true);
  const mainBoth = bothViews.find((v) => v.monitor.pairRole === "main")!;
  const healthBoth = bothViews.find((v) => v.monitor.pairRole === "health")!;
  assert.equal(mainBoth.alert, "Telegram · chat 100200300");
  assert.equal(healthBoth.alert, "Webhook · hooks.example.test");
  assert.equal(healthBoth.alertDropped, "Webhook · hooks.example.test");
  assert.equal(healthBoth.note, "Alert channel Webhook · hooks.example.test won't be used");
  const healthDetails = healthBoth.details.map((d) => d.text).join("\n");
  assert.ok(healthDetails.includes("This channel (Webhook · hooks.example.test) is not used if combined; the combined monitor keeps Telegram · chat 100200300."));
  const mainDetails = mainBoth.details.map((d) => d.text).join("\n");
  assert.ok(mainDetails.includes("The Health monitor's alert channel (Webhook · hooks.example.test) is not used on the combined monitor."));
  const bothDiffs = differencesFor(both, { target: "cloudflare", includeSecrets: true, keepPushTokens: true, joined: new Set([both.pairSuggestions[0]!.id]) });
  assert.ok(bothDiffs.some((d) => d.includes("Alert channel from Watchdog - Example Health (Webhook · hooks.example.test) is not used on the combined monitor.")));

  // Only the Health half has a channel: the combined monitor uses it, and the main row says so.
  const healthOnly = make(false, true);
  const healthOnlyViews = viewsFor(healthOnly, true);
  const mainHealthOnly = healthOnlyViews.find((v) => v.monitor.pairRole === "main")!;
  assert.equal(mainHealthOnly.alert, "Webhook · hooks.example.test");
  assert.equal(mainHealthOnly.alertFromHealth, true);
  assert.ok(mainHealthOnly.what.includes("Webhook · hooks.example.test"));
  assert.ok(mainHealthOnly.details.some((d) => d.label === "Alerts" && d.text.includes("(from Watchdog - Example Health)")));
  assert.equal(mainHealthOnly.alertDropped, null);
  const healthOnlyDiffs = differencesFor(healthOnly, { target: "cloudflare", includeSecrets: true, keepPushTokens: true, joined: new Set([healthOnly.pairSuggestions[0]!.id]) });
  assert.ok(healthOnlyDiffs.some((d) => d.includes("Alert channel from Watchdog - Example Health (Webhook · hooks.example.test) is used on the combined monitor.")));

  // Only the main half has a channel: nothing is dropped.
  const mainOnly = make(true, false);
  const mainOnlyViews = viewsFor(mainOnly, true);
  assert.ok(mainOnlyViews.every((v) => v.alertDropped === null));
  assert.ok(mainOnlyViews.find((v) => v.monitor.pairRole === "health")!.details.some((d) => d.label === "Alerts" && d.text === "No alert channel."));
});

test("the page says how many monitors will have no alerts, and keeps risky ones out of Ready", () => {
  const preview = backupPreview([
    pushBackup(1, "Quiet Push"),
    pushBackup(2, "Discord Push", { notificationIDList: { "1": true } }),
    httpBackup(3, "Auth Site", { basic_auth_user: "user", basic_auth_pass: "pass" }),
    httpBackup(4, "Header Site", { headers: JSON.stringify({ Authorization: "Bearer x" }) }),
  ], {}, [
    { id: 1, name: "Discord", config: JSON.stringify({ type: "teams", webhookUrl: "https://teams.example.test/hook" }), active: 1 },
  ]);
  const views = buildMonitorViews(preview, {
    target: "cloudflare",
    includeSecrets: true,
    keepPushTokens: true,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views;
  const plan = planImport(preview, [], defaultSelection(preview, []), new Set());
  assert.equal(withoutAlerts(plan), 4, "none of these four has an alert channel Canary can use");
  const auth = views.find((v) => v.monitor.name === "Auth Site")!;
  const headers = views.find((v) => v.monitor.name === "Header Site")!;
  assert.equal(auth.group, "look");
  assert.equal(auth.note, "Login details not imported");
  assert.equal(headers.group, "look");
  assert.equal(headers.note, "Headers not imported");
  const authDetails = auth.details.map((d) => d.text).join("\n");
  assert.equal(authDetails.split("Login left out, so this monitor will usually show as down; turn on logins to include it.").length - 1, 1, "the login is said once");
});

test("left-out monitors with the same name are both listed, and redirects off is a difference", async () => {
  const preview = backupPreview([
    { id: 1, name: "Same Name", type: "dns", interval: 60, url: "a.example.test", maxretries: 0, active: true },
    { id: 2, name: "Same Name", type: "dns", interval: 60, url: "b.example.test", maxretries: 0, active: true },
  ]);
  const left = leftOutMonitors(preview, undefined, undefined);
  assert.equal(left.length, 2);
  assert.deepEqual(left.map((l) => l.reason), ["DNS checks aren't supported", "DNS checks aren't supported"]);

  const redirects = backupPreview([httpBackup(1, "Redirect Site")]);
  const selected = defaultSelection(redirects, []);
  const sourceId = redirects.monitors[0]!.sourceId;
  const plan = planImport(redirects, [], selected, new Set(), { noRedirect: new Set([sourceId]) });
  const run = createImportRun(plan.requests, []);
  run.outcomes[0]!.status = "created";
  run.outcomes[0]!.monitor = existingMonitor({ id: "m1", name: "Redirect Site", type: "pull", url: "https://site-1.example.test/", follow_redirects: false });
  const diffs = runDifferences(run, redirects, { target: "cloudflare", includeSecrets: false, keepPushTokens: false });
  assert.ok(diffs.includes("Does not follow redirects: an address that redirects will show as down."));
});

test("a 5xx after the server created a monitor is unknown, then created, paused and given a sender command", async () => {
  const preview = backupPreview(
    [pushBackup(1, "Paused Push", { active: false, pushToken: "paused-token" }), pushBackup(2, "Second Push", { pushToken: "second-token" })],
    { includePushTokens: true },
  );
  const plan = planImport(preview, [], defaultSelection(preview, []), new Set());
  const server: ApiMonitor[] = [];
  let createCalls = 0;
  let pauseCalls = 0;
  const api: ImportApi = {
    async create(body) {
      createCalls += 1;
      const monitor = existingMonitor({ id: `c-${createCalls}`, name: body.name, type: "push", push_token: body.push_token ?? null });
      server.push(monitor);
      if (body.name === "Paused Push") throw new ApiError(502, "bad_gateway", "Bad gateway");
      return monitor;
    },
    async pause(id) {
      pauseCalls += 1;
      const monitor = server.find((m) => m.id === id)!;
      return { ...monitor, paused: true };
    },
    async list() {
      return [...server];
    },
  };
  const run = createImportRun(plan.requests, []);
  await runImport(run, api);
  assert.equal(run.outcomes[0]!.status, "unknown");
  assert.equal(run.stop?.kind, "server");
  await runImport(run, api);
  assert.equal(run.outcomes[0]!.status, "created");
  assert.equal(run.outcomes[0]!.recovered, true);
  assert.equal(run.outcomes[0]!.paused, true);
  assert.equal(run.outcomes[1]!.status, "created");
  assert.equal(createCalls, 2, "the monitor created before the 502 was not created again");
  assert.equal(pauseCalls, 1, "the recovered paused monitor was paused");
  assert.equal(server.filter((m) => m.name === "Paused Push").length, 1);
  const rows = senderRows(run, "https://canary.example");
  assert.deepEqual(rows.map((r) => r.name), ["Paused Push", "Second Push"]);
});

test("every kind of importer difference has words on the page", async () => {
  const source = await readFile("src/import/kuma-preview.ts", "utf8");
  const fields = new Set([...source.matchAll(/field: "([a-z_]+)"/g)].map((m) => m[1]!));
  const changeKinds = DIFFERENCE_KINDS.filter((k) => k.type === "change");
  for (const field of fields) {
    assert.ok(changeKinds.some((k) => k.match === field), `change kind without words: ${field}`);
  }
  const literals = new Set<string>();
  const re = /(?:gaps|warnings|droppedFromHealth)\.(?:push|unshift)\(\s*(?:`([^`]*)`|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g;
  for (const m of source.matchAll(re)) {
    const text = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\"/g, '"').replace(/\\'/g, "'").trim();
    // Budget warnings are shown by the shared budget notice, not the parser's text.
    if (text && !text.startsWith("${scope}")) literals.add(text);
  }
  const kinds = DIFFERENCE_KINDS.filter((k) => k.type === "gap" || k.type === "warning");
  for (const literal of literals) {
    const matched = kinds.some(
      (k) => literal.startsWith(k.match) && (k.contains === undefined || literal.includes(k.contains)),
    );
    assert.ok(matched, `importer message kind without words on the page: ${literal.slice(0, 90)}`);
  }
  for (const [start, , contains = ""] of ALERT_NOTES) {
    assert.ok([...literals].some((literal) => literal.startsWith(start) && literal.includes(contains)), `alert note matches no importer message: ${start}`);
  }
  for (const kind of kinds) {
    const matched = [...literals].some(
      (literal) => literal.startsWith(kind.match) && (kind.contains === undefined || literal.includes(kind.contains)),
    );
    assert.ok(matched, `registry entry matches no importer message: ${kind.id}`);
  }
  for (const kind of DIFFERENCE_KINDS) {
    assert.ok(kind.where.length > 0, kind.id);
    const words = differenceKindText(kind);
    assert.ok(words.length > 0, `no words for ${kind.id}`);
    assert.ok(words.toLowerCase().includes(kind.expect.toLowerCase()), `${kind.id}: expected ${kind.expect}, got ${words}`);
    for (const banned of BANNED_WORDS) assert.ok(!words.toLowerCase().includes(banned), `${kind.id} contains internal word ${banned}`);
  }
});

test("every reason the importer skips a monitor for has words on the page", async () => {
  const preview = await readFile("src/import/kuma-preview.ts", "utf8");
  const parse = await readFile("src/import/kuma-parse.ts", "utf8");
  const found = (source: string, before: string) =>
    [...source.matchAll(new RegExp(`${before}(\`[^\`]*\`|"[^"\\n]*")`, "g"))].map((m) => m[1]!.slice(1, -1));
  const between = (from: string, to: string) => preview.slice(preview.indexOf(from), preview.indexOf(to));
  // A reason passed on in a variable is read where it is written, below. A new one has to be added there too.
  const passedOn = [...preview.matchAll(/\bskip\((?![`"])([^,)]+)/g)].map((m) => m[1]!);
  assert.deepEqual(passedOn, ["raw.rowError", "json.problem", "target.problem"]);
  const keywordProblems = found(between("function textProblem", "const JSONATA_WORDS"), "return ");
  const written = [
    found(preview, "\\bskip\\(\\s*").filter((reason) => reason !== "Keyword ${problem}"),
    keywordProblems.map((problem) => `Keyword ${problem}`),
    found(between("function readJsonCheck", "function applyLoginAndHeaders"), "problem: "),
    found(parse, "rowError(?::| =)[^?\\n]*\\? "),
  ];
  assert.ok(written.every((reasons) => reasons.length > 0), "a source of skip reasons was not found");
  // The start of each reason and the exact words for it; the first start that fits counts.
  const words: [string, string][] = [
    ["Monitor row", "This entry could not be read"],
    ["monitorList[", "This entry could not be read"],
    ["Monitor type could not", "The check type could not be read"],
    ["Monitor type ", "DNS checks aren't supported"],
    ["This monitor is inverted", "Inverted checks aren't supported"],
    ["Monitor has no readable name", "No readable name"],
    ["Interval is not", "The check interval could not be read"],
    ["URL is missing", "No address"],
    ["URL is not a valid", "Not a valid web address"],
    ["URL is longer", "The address is too long"],
    ["Timeout could not", "The timeout could not be read"],
    ["Request headers", "The headers could not be read"],
    ["maxredirects", "The redirect limit could not be read"],
    ["Monitor was skipped because its", "The accepted status codes could not be read"],
    ["ignore_tls", "The certificate setting could not be read"],
    ["HTTP method could not", "The HTTP method could not be read"],
    ["Keyword monitor has no keyword text", "No keyword text"],
    ["Keyword is longer", "Keyword too long"],
    ["Keyword contains control characters", "Keyword has control characters"],
    ["Keyword is not valid Unicode", "Keyword is not valid text"],
    ["Keyword could not be read", "Keyword could not be read"],
    ["Keyword checks cannot use HEAD", "Keyword needs GET"],
    ["JSON checks cannot use HEAD", "JSON check needs GET"],
    ["JSON", "Canary can't make the same JSON check"],
    ["Port cannot be checked", "Cloudflare can't reach this host or port"],
    ["Port", "Canary can't make the same port check"],
  ];
  for (const skipReason of written.flat()) {
    const expected = words.find(([start]) => skipReason.startsWith(start))?.[1];
    assert.ok(expected !== undefined, `skip reason without words: ${skipReason}`);
    assert.equal(shortSkipReason(bareMonitor({ action: "skip", draft: null, sourceType: "dns", skipReason })), expected, skipReason);
  }
});

function bareMonitor(overrides: Partial<MonitorPreview>): MonitorPreview {
  return {
    sourceId: "m1",
    name: "Example",
    sourceType: "http",
    action: "create",
    paused: false,
    ignoreTls: false,
    kumaAlertAfterSeconds: null,
    skipReason: null,
    draft: { name: "Example", type: "pull", interval_seconds: 60, grace_seconds: 0, url: "https://example.test/" },
    changes: [],
    warnings: [],
    gaps: [],
    secrets: {
      pushToken: false,
      telegramBotToken: false,
      webhookUrl: false,
      basicAuth: false,
      headers: false,
      urlCredentials: false,
      urlQuery: false,
      oauthClientSecret: false,
      clientCertificate: false,
    },
    pairId: null,
    pairRole: null,
    ...overrides,
  };
}

test("every alerting kind has words once alone and once shared by several monitors", () => {
  // Written out here so removing a kind's note fails this test. The two
  // maintenance kinds are left out on purpose: they add alerts during a
  // maintenance window rather than losing alert messages. Certificate expiry
  // has one line for the whole file instead of a note.
  const ALERTING_IDS = [
    "gap-channel-refused",
    "gap-channel-not-opted",
    "gap-channel-options",
    "gap-notification-missing",
    "gap-notification-unreadable",
    "gap-notification-inactive",
    "gap-notification-active-flag",
    "gap-notification-unsupported",
    "gap-telegram-protected",
    "gap-telegram-template",
    "gap-telegram-server",
    "gap-telegram-missing-token",
    "gap-telegram-not-opted",
    "gap-telegram-bot-too-long",
    "gap-telegram-missing-chat",
    "gap-telegram-chat-too-long",
    "gap-telegram-thread-too-long",
    "gap-additional-notification",
    "gap-webhook-method",
    "gap-webhook-content-type",
    "gap-webhook-body",
    "gap-webhook-headers",
    "gap-webhook-missing-url",
    "gap-webhook-not-opted",
    "gap-webhook-invalid-url",
    "gap-webhook-credentials",
    "warning-webhook-credentials",
    "gap-domain-expiry",
    "gap-repeat-alerts",
    "gap-resend-unreadable",
  ];
  for (const kind of DIFFERENCE_KINDS) {
    if (kind.type === "change") continue;
    const note = alertLossFromParts({ gaps: kind.type === "gap" ? [kind.sample] : [], warnings: kind.type === "warning" ? [kind.sample] : [], keptChannels: 0 });
    assert.equal(note !== "", ALERTING_IDS.includes(kind.id), `alert note wrong for ${kind.id}`);
  }
  const emptyCtx = {
    target: "cloudflare" as const,
    includeSecrets: true,
    keepPushTokens: true,
    existing: [],
    noRedirect: new Set<string>(),
    joined: new Set<string>(),
    joinable: new Set<string>(),
  };
  for (const kind of DIFFERENCE_KINDS.filter((k) => ALERTING_IDS.includes(k.id) || k.id === "gap-certificate-expiry")) {
    if (kind.id === "gap-certificate-expiry") {
      const preview: KumaPreview = {
        sourceFormat: "kuma-backup-v1",
        target: "cloudflare",
        includeSecrets: true,
        monitors: [bareMonitor({ sourceId: "a", gaps: [kind.sample] }), bareMonitor({ sourceId: "b", gaps: [kind.sample] })],
        pairSuggestions: [],
        warnings: [],
        gaps: [],
        summary: { total: 2, create: 2, skip: 0, pairs: 0 },
      };
      const { views } = buildMonitorViews(preview, emptyCtx);
      assert.ok(views.every((v) => v.group === "ready"), "certificate expiry leaves rows Ready");
      assert.ok(views.every((v) => !v.details.some((d) => d.text.includes("Certificate expiry"))), "not repeated in Details");
      assert.equal(certificateExpiryLine(preview, ["a", "b"]), "2 monitors won't alert when the certificate expires.");
      continue;
    }
    for (const count of [1, 3]) {
      const monitors = Array.from({ length: count }, (_, i) =>
        bareMonitor({
          sourceId: `m${i}`,
          gaps: kind.type === "gap" ? [kind.sample] : [],
          warnings: kind.type === "warning" ? [kind.sample] : [],
          draft: { name: `Example ${i}`, type: "pull", interval_seconds: 60, grace_seconds: 0, url: `https://example-${i}.test/` },
        }),
      );
      const preview: KumaPreview = {
        sourceFormat: "kuma-backup-v1",
        target: "cloudflare",
        includeSecrets: true,
        monitors,
        pairSuggestions: [],
        warnings: [],
        gaps: [],
        summary: { total: count, create: count, skip: 0, pairs: 0 },
      };
      const { views } = buildMonitorViews(preview, emptyCtx);
      for (const view of views) {
        assert.equal(view.group, "look", `${kind.id} alone=${count} puts the row in Needs a look`);
        assert.ok(view.note.length > 0, `${kind.id} has a row sentence`);
        assert.ok(view.details.some((d) => d.keep === true), `${kind.id} keeps its line in Details when shared`);
      }
    }
  }
});

test("the page freezes its preview and budget once Import is pressed", async () => {
  const monitors = Array.from({ length: 10 }, (_, i) => httpBackup(i + 1, `Site ${i + 1}`));
  const snapshot = await readKumaSnapshot(JSON.stringify({ version: "1", monitorList: monitors }), options());
  const server: ApiMonitor[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  let wait = true;
  const api: ImportApi = {
    async create(body) {
      calls += 1;
      if (wait) {
        wait = false;
        await held;
      }
      const monitor = existingMonitor({
        id: `c-${calls}`,
        name: body.name,
        type: body.type,
        url: body.url ?? null,
        interval_seconds: body.interval_seconds,
        follow_redirects: body.follow_redirects ?? false,
      });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({
    api,
    target: "cloudflare",
    origin: "https://canary.example",
    existing: [],
    onCreated: (monitor) => controller.setExisting([...server, monitor]),
  });
  controller.setSnapshot(snapshot);
  const before = controller.current()!;
  assert.equal(before.plan.budget.ok, true);
  assert.equal(before.plan.budget.pullAfter, 40, "ten redirecting web monitors are exactly 40");
  assert.ok(before.views.every((v) => v.group === "ready"));
  const running = controller.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.busy, true);
  // A created monitor lands in the page's live list while the run is still going.
  const first = existingMonitor({ id: "c-1", name: "Site 1", type: "pull", url: "https://site-1.example.test/", interval_seconds: 60, follow_redirects: true });
  controller.setExisting([first]);
  const during = controller.current()!;
  assert.equal(during, controller.frozen, "the same frozen preview is shown during the run");
  assert.equal(during.plan.budget.ok, true, "no false over-budget alert during the run");
  assert.equal(during.plan.budget.pullAfter, 40);
  assert.equal(during.plan.requests.length, 10);
  assert.ok(during.views.every((v) => v.group === "ready" && v.duplicate === null), "rows do not move to Needs a look");
  assert.equal(controller.progressFor(during.views[0]!.monitor.sourceId), "Importing…");
  release();
  await running;
  assert.equal(controller.phase(), "finished");
  assert.equal(calls, 10);
});

test("the page resumes after signing in again without losing the run", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({ version: "1", monitorList: [pushBackup(1, "First Push"), pushBackup(2, "Second Push")] }),
    options(),
  );
  const server: ApiMonitor[] = [];
  let calls = 0;
  let expired = 0;
  let fail401 = true;
  const api: ImportApi = {
    async create(body) {
      calls += 1;
      if (fail401) {
        fail401 = false;
        throw new ApiError(401, "unauthorized", "sign in");
      }
      const monitor = existingMonitor({ id: `c-${calls}`, name: body.name, type: "push" });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({
    api,
    target: "cloudflare",
    origin: "https://canary.example",
    existing: [],
    onSessionExpired: () => {
      expired += 1;
    },
  });
  controller.setSnapshot(snapshot);
  await controller.start();
  assert.equal(controller.phase(), "stopped");
  assert.equal(controller.run?.stop?.kind, "session");
  assert.equal(expired, 1);
  assert.equal(controller.run?.outcomes.every((o) => o.status === "pending"), true);
  assert.equal(await controller.onSignIn(), true);
  assert.equal(controller.phase(), "finished");
  assert.equal(server.length, 2);
  assert.equal(calls, 3, "the first refusal was retried once, the rest created");
});

test("Check the list and continue finishes a monitor created before a 5xx and pauses it", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({
      version: "1",
      monitorList: [pushBackup(1, "Paused Push", { active: false, pushToken: "paused-token" }), pushBackup(2, "Second Push", { pushToken: "second-token" })],
    }),
    options({ includePushTokens: true }),
  );
  const server: ApiMonitor[] = [];
  let calls = 0;
  let pauseCalls = 0;
  let failOnce = true;
  const api: ImportApi = {
    async create(body) {
      calls += 1;
      const monitor = existingMonitor({ id: `c-${calls}`, name: body.name, type: "push", push_token: body.push_token ?? null });
      server.push(monitor);
      if (failOnce) {
        failOnce = false;
        throw new ApiError(502, "bad_gateway", "Bad gateway");
      }
      return monitor;
    },
    async pause(id) {
      pauseCalls += 1;
      const monitor = server.find((m) => m.id === id)!;
      return { ...monitor, paused: true };
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({
    api,
    target: "cloudflare",
    origin: "https://canary.example",
    existing: [],
  });
  controller.setSnapshot(snapshot);
  // Keep push tokens on for the run, as the person would.
  controller.setKeepPushTokens(true);
  await controller.start();
  assert.equal(controller.phase(), "stopped");
  assert.equal(controller.run?.outcomes[0]!.status, "unknown");
  assert.equal(controller.run?.outcomes[0]!.name, "Paused Push");
  assert.equal(controller.progressFor(controller.run!.outcomes[0]!.sourceIds[0]!), "Unknown");
  assert.equal(await controller.continueRun(), true);
  assert.equal(controller.phase(), "finished");
  assert.equal(controller.run?.outcomes[0]!.status, "created");
  assert.equal(controller.run?.outcomes[0]!.paused, true);
  assert.equal(pauseCalls, 1);
  assert.equal(server.filter((m) => m.name === "Paused Push").length, 1, "no duplicate");
  const rows = controller.resultSenderRows();
  assert.deepEqual(rows.map((r) => r.name), ["Paused Push", "Second Push"]);
  assert.ok(rows[0]!.parts[0]!.address.startsWith("curl -sS -X POST 'https://canary.example/api/push/"));
});

test("the frozen preview stays through a retry, skip, finish, stop and sign-in, and only Change my choice thaws it", async () => {
  const monitors = Array.from({ length: 10 }, (_, i) => httpBackup(i + 1, `Site ${i + 1}`));
  monitors.push(pushBackup(11, "Refused Push", { pushToken: "refused-token" }));
  const snapshot = await readKumaSnapshot(JSON.stringify({ version: "1", monitorList: monitors }), options({ includePushTokens: true }));
  const server: ApiMonitor[] = [];
  let calls = 0;
  let refuse = true;
  const api: ImportApi = {
    async create(body) {
      calls += 1;
      if (body.name === "Refused Push" && refuse) throw new ApiError(400, "invalid_request", "bad request");
      const monitor = existingMonitor({
        id: `c-${calls}`,
        name: body.name,
        type: body.type,
        url: body.url ?? null,
        interval_seconds: body.interval_seconds,
        follow_redirects: body.follow_redirects ?? false,
        push_token: body.push_token ?? null,
      });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({ api, target: "cloudflare", origin: "https://canary.example", existing: [] });
  controller.setSnapshot(snapshot);
  controller.setKeepPushTokens(true);
  await controller.start();
  assert.equal(controller.phase(), "finished-refused");
  const frozen = controller.frozen;
  assert.ok(frozen, "the preview is still stored after a run with refusals");
  assert.equal(controller.current(), frozen);
  assert.equal(controller.current()!.plan.budget.pullAfter, 40);
  // A retry does not thaw the preview or bring back the limit warning.
  refuse = false;
  await controller.retryOutcome(10, { interval_seconds: 60 });
  assert.equal(controller.phase(), "finished");
  assert.equal(controller.current(), frozen, "retry keeps the stored preview");
  assert.equal(controller.current()!.plan.budget.ok, true);
  assert.ok(controller.current()!.views.every((v) => v.group !== "look"));
  // Ticks and options cannot change during or after a run.
  const before = new Set(controller.selected);
  controller.toggleMonitor(controller.preview!.monitors[0]!.sourceId);
  controller.togglePair("any");
  controller.setIncludeSecrets(true);
  controller.setKeepPushTokens(false);
  assert.deepEqual([...controller.selected], [...before]);
  assert.equal(controller.includeSecrets, false);
  assert.equal(controller.keepPushTokens, true);
  // Only Change my choice thaws it.
  controller.setExisting([...server]);
  controller.changeChoice();
  assert.equal(controller.frozen, undefined);
  assert.equal(controller.run, undefined);
  const live = controller.current()!;
  assert.notEqual(live, frozen);
  assert.equal(live.views.filter((v) => v.group === "look").length, 11, "created monitors are marked and unticked after thawing");
  assert.ok(live.views.every((v) => v.duplicate !== null));
});

test("a monitor another tab creates mid-run is skipped and shown as Already in Canary", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({ version: "1", monitorList: [httpBackup(1, "First Site"), httpBackup(2, "Second Site")] }),
    options(),
  );
  const server: ApiMonitor[] = [];
  let created = 0;
  let listCalls = 0;
  const api: ImportApi = {
    async create(body) {
      created += 1;
      const monitor = existingMonitor({ id: `c-${created}`, name: body.name, type: "pull", url: body.url ?? null, interval_seconds: 60, follow_redirects: true });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      listCalls += 1;
      // Another tab creates First Site after this run started (after the start
      // and prepare reads) but before the first create.
      if (listCalls === 3) {
        server.push(existingMonitor({ id: "other-tab", name: "First Site", type: "pull", url: "https://site-1.example.test/", interval_seconds: 60, follow_redirects: true }));
      }
      return [...server];
    },
  };
  const controller = new ImportController({ api, target: "cloudflare", origin: "https://canary.example", existing: [] });
  controller.setSnapshot(snapshot);
  await controller.start();
  assert.equal(controller.phase(), "finished");
  assert.equal(controller.run?.outcomes[0]!.status, "skipped");
  assert.match(controller.run?.outcomes[0]!.skipReason ?? "", /Already in Canary/);
  assert.equal(controller.progressFor(controller.run!.outcomes[0]!.sourceIds[0]!), "Already in Canary");
  assert.equal(controller.run?.outcomes[1]!.status, "created");
  assert.equal(created, 1, "First Site was not created twice");
  assert.equal(controller.resultLeftOut().find((m) => m.name === "First Site")?.reason, "Already in Canary");
});

test("a monitor already in Canary is only created when ticked after seeing the mark", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({ version: "1", monitorList: [httpBackup(1, "Site One"), pushBackup(2, "Push One", { pushToken: "tok" })] }),
    options({ includePushTokens: true }),
  );
  const existing = [existingMonitor({ id: "old", name: "Site One", type: "pull", url: "https://site-1.example.test/", interval_seconds: 60, follow_redirects: true })];
  const server = [...existing];
  let created = 0;
  const api: ImportApi = {
    async create(body) {
      created += 1;
      const monitor = existingMonitor({ id: `c-${created}`, name: body.name, type: "pull", url: body.url ?? null, interval_seconds: 60, follow_redirects: true });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({ api, target: "cloudflare", origin: "https://canary.example", existing });
  controller.setSnapshot(snapshot);
  const siteId = controller.preview!.monitors.find((m) => m.name === "Site One")!.sourceId;
  assert.equal(controller.selected.has(siteId), false, "marked duplicate starts unticked");
  // Tick after seeing the mark: it is now allowed.
  controller.toggleMonitor(siteId);
  assert.equal(controller.selected.has(siteId), true);
  await controller.start();
  assert.equal(created, 2, "the ticked duplicate and the new push monitor were created");
  // A list refresh that reveals a new duplicate untickes it.
  controller.changeChoice();
  controller.toggleMonitor(siteId);
  const extra = existingMonitor({ id: "new-dup", name: "Push One", type: "push", push_token: "tok" });
  controller.setExisting([...server, extra]);
  const pushId = controller.preview!.monitors.find((m) => m.name === "Push One")!.sourceId;
  assert.equal(controller.selected.has(pushId), false, "a row that turns out to exist is unticked");
  assert.equal(controller.current()!.views.find((v) => v.monitor.sourceId === pushId)!.note, "Already in Canary");
});

test("Skip this monitor and continue gets past a monitor that always answers 5xx", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({ version: "1", monitorList: [pushBackup(1, "Broken Push"), pushBackup(2, "Good Push")] }),
    options(),
  );
  const server: ApiMonitor[] = [];
  let goodCalls = 0;
  const api: ImportApi = {
    async create(body) {
      if (body.name === "Broken Push") throw new ApiError(502, "bad_gateway", "Bad gateway");
      goodCalls += 1;
      const monitor = existingMonitor({ id: `c-${goodCalls}`, name: body.name, type: "push" });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({ api, target: "cloudflare", origin: "https://canary.example", existing: [] });
  controller.setSnapshot(snapshot);
  await controller.start();
  assert.equal(controller.phase(), "stopped");
  assert.equal(controller.run?.outcomes[0]!.status, "unknown");
  assert.equal(await controller.skipStopped(), true);
  assert.equal(controller.phase(), "finished");
  assert.equal(controller.run?.outcomes[0]!.status, "skipped");
  assert.equal(controller.run?.outcomes[1]!.status, "created");
  assert.equal(controller.frozen !== undefined, true, "the preview stays frozen after skipping");
});

test("keywords: keyword and inverted keyword monitors import, and the 200-character limit and keyword budget are enforced", async () => {
  const keywordMonitor = (id: number, name: string, keyword: unknown, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    type: "keyword",
    interval: 60,
    url: `https://keyword-${id}.example.test/`,
    keyword,
    maxretries: 0,
    active: true,
    ...extra,
  });
  const preview = backupPreview([
    keywordMonitor(1, "Keyword Site", "Ready to serve"),
    keywordMonitor(2, "Inverted Keyword", "Ready", { invertKeyword: true }),
    keywordMonitor(3, "Long Keyword", "😀".repeat(201)),
    keywordMonitor(4, "Exact Limit Keyword", "😀".repeat(200)),
    keywordMonitor(5, "Empty Keyword", ""),
    keywordMonitor(6, "Control Keyword", "line\nbreak"),
    keywordMonitor(7, "Head Keyword", "Ready", { method: "HEAD" }),
  ]);
  const byName = (name: string) => preview.monitors.find((m) => m.name === name)!;
  assert.equal(byName("Keyword Site").action, "create");
  assert.equal(byName("Keyword Site").draft?.keyword, "Ready to serve");
  assert.equal(byName("Keyword Site").draft?.type, "pull");
  assert.equal(monitorTypeLabel(byName("Keyword Site")), "Web");
  assert.equal(byName("Inverted Keyword").draft?.keyword_inverted, true);
  assert.equal(byName("Keyword Site").draft?.keyword_inverted, undefined);
  assert.ok(byName("Long Keyword").skipReason?.includes("200-character"));
  assert.equal(byName("Exact Limit Keyword").action, "create");
  assert.equal(byName("Exact Limit Keyword").draft?.keyword, "😀".repeat(200));
  assert.ok(byName("Empty Keyword").skipReason?.includes("no keyword"));
  assert.ok(byName("Control Keyword").skipReason?.includes("control characters"));
  assert.ok(byName("Head Keyword").skipReason?.includes("HEAD"));
  assert.equal(shortSkipReason(byName("Long Keyword")), "Keyword too long");

  // Keyword budget on Cloudflare: 4 a minute, counted with existing keyword monitors.
  const keywordBackup = (count: number) => Array.from({ length: count }, (_, i) => keywordMonitor(i + 1, `K ${i + 1}`, "ok"));
  const five = backupPreview(keywordBackup(5));
  const fivePlan = planImport(five, [], defaultSelection(five, []), new Set());
  assert.equal(fivePlan.budget.ok, false);
  assert.equal(fivePlan.budget.over, "keyword");
  assert.equal(fivePlan.budget.overRateText, "5");
  assert.equal(fivePlan.budget.keywordAfter, 5);
  assert.equal(fivePlan.budget.keywordLimit, 4);
  // Four a minute and one a day is 4.000694: shown as 4.01, never 4.00.
  const fourAndDaily = backupPreview([...keywordBackup(4), keywordMonitor(5, "K daily", "ok", { interval: 86_400 })]);
  assert.equal(planImport(fourAndDaily, [], defaultSelection(fourAndDaily, []), new Set()).budget.overRateText, "4.01");
  const four = backupPreview(keywordBackup(4));
  assert.equal(planImport(four, [], defaultSelection(four, []), new Set()).budget.ok, true);
  const existingKeyword = existingMonitor({ id: "ek", name: "Existing K", type: "pull", url: "https://existing-k.example.test/", interval_seconds: 60, keyword: "ok" });
  assert.equal(planImport(four, [existingKeyword], defaultSelection(four, []), new Set()).budget.over, "keyword");
  assert.equal(planImport(five, [], defaultSelection(five, []), new Set(), {}).budget.over, "keyword");
  const nodePreview = backupPreview(keywordBackup(5), { target: "node" });
  const nodePlan = planImport(nodePreview, [], defaultSelection(nodePreview, []), new Set());
  assert.equal(nodePlan.budget.ok, true, "the Cloudflare keyword limit does not apply on Node");
});

test("commands quote safely, and the sender rows keep a failure-reporting script working", () => {
  assert.equal(shellCommand("https://x.test/api/push/t?a=1&b=2"), "curl -sS -X POST 'https://x.test/api/push/t?a=1&b=2'");
  assert.equal(shellCommand("https://x.test/a'b"), "curl -sS -X POST 'https://x.test/a'\\''b'");
  const preview = backupPreview(
    [pushBackup(1, "Watchdog - Pair", { pushToken: "main" }), pushBackup(2, "Watchdog - Pair Health", { pushToken: "health" }), pushBackup(3, "Ordinary Push", { pushToken: "ordinary" })],
    { includePushTokens: true },
  );
  const pair = preview.pairSuggestions[0]!;
  const plan = planImport(preview, [], defaultSelection(preview, []), new Set([pair.id]));
  const run = createImportRun(plan.requests, []);
  for (const [i, token] of [[0, "main"], [1, "ordinary"]] as const) {
    run.outcomes[i]!.status = "created";
    run.outcomes[i]!.monitor = existingMonitor({ id: `m${i}`, name: run.outcomes[i]!.name, type: "push", push_token: token });
  }
  const rows = senderRows(run, "https://canary.example");
  const main = rows.find((r) => r.step === 1)!;
  assert.equal(main.parts[0]!.text, "use this command when working");
  assert.equal(main.parts[1]!.copyLabel, "Copy address");
  assert.equal(main.parts[1]!.address, "https://canary.example/api/push/main");
  const ordinary = rows.find((r) => r.step === null)!;
  assert.equal(ordinary.parts[0]!.copyLabel, "Copy command");
  assert.equal(ordinary.parts[1]!.copyLabel, "Copy address");
  assert.equal(ordinary.parts[1]!.address, "https://canary.example/api/push/ordinary");
  const health = rows.find((r) => r.step === 2)!;
  assert.equal(health.parts.length, 2);
  assert.ok(health.parts.every((p) => p.address.includes("check=health&status=")));
});

test("a second alert channel, an unsupported service or an inactive channel is on the row and kept in Details", () => {
  const notifications = [
    { id: 1, name: "Main Telegram", config: JSON.stringify({ type: "telegram", telegramBotToken: "100200300:synthetic-bot-token-ok", telegramChatID: "100200300" }), active: 1 },
    { id: 2, name: "Second Hook", config: JSON.stringify({ type: "webhook", webhookURL: "https://hooks.example.test/second" }), active: 1 },
    { id: 3, name: "Discord", config: JSON.stringify({ type: "teams", webhookUrl: "https://teams.example.test/hook" }), active: 1 },
    { id: 4, name: "Off Hook", config: JSON.stringify({ type: "webhook", webhookURL: "https://hooks.example.test/off" }), active: 0 },
  ];
  const preview = backupPreview(
    [
      pushBackup(1, "Two Channels", { notificationIDList: { "1": true, "2": true } }),
      pushBackup(2, "Two Channels Again", { notificationIDList: { "1": true, "2": true } }),
      pushBackup(3, "Discord Only", { notificationIDList: { "3": true } }),
      pushBackup(4, "Discord Beside Telegram", { notificationIDList: { "1": true, "3": true } }),
      pushBackup(5, "Inactive Only", { notificationIDList: { "4": true } }),
    ],
    { includeSecrets: true, includePushTokens: true },
    notifications,
  );
  const views = buildMonitorViews(preview, {
    target: "cloudflare",
    includeSecrets: true,
    keepPushTokens: true,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views;
  const byName = (name: string) => views.find((v) => v.monitor.name === name)!;
  const two = byName("Two Channels");
  assert.equal(two.group, "look");
  assert.equal(two.note, "1 of 2 alert channels imported");
  assert.ok(two.details.some((d) => d.text.includes('Alert channel "Second Hook" was not imported; Canary supports one alert channel per monitor.') && d.keep === true), "alert line stays in Details and names the channel");
  const again = byName("Two Channels Again");
  assert.ok(again.details.some((d) => d.text.includes('Alert channel "Second Hook" was not imported; Canary supports one alert channel per monitor.') && d.keep === true), "shared alert line stays in Details for every row");
  assert.equal(byName("Discord Only").group, "look");
  assert.equal(byName("Discord Only").note, "Alert service not supported");
  assert.equal(byName("Discord Beside Telegram").group, "look");
  assert.equal(byName("Discord Beside Telegram").note, "Alert service not supported");
  assert.equal(byName("Inactive Only").group, "look");
  assert.equal(byName("Inactive Only").note, "Alert channel is inactive");

  // A channel named "Proxy alerts" must not produce the Proxy row note.
  const named = backupPreview(
    [pushBackup(1, "Named Channel", { notificationIDList: { "1": true } })],
    { includeSecrets: true },
    [{ id: 1, name: "Proxy alerts", config: JSON.stringify({ type: "teams", webhookUrl: "https://teams.example.test/x" }), active: 1 }],
  );
  const namedView = buildMonitorViews(named, {
    target: "cloudflare",
    includeSecrets: true,
    keepPushTokens: true,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views[0]!;
  assert.equal(namedView.note, "Alert service not supported");
  assert.ok(!namedView.note.includes("Proxy"));
});

test("keyword monitors are read from a database too, inverted ones included", async () => {
  const db = new SQL.Database();
  db.exec(schemaSql(false));
  const exec = db as unknown as ExecDb;
  insertRow(exec, "monitor", monitorRow({ id: 1, name: "DB Keyword", type: "keyword", url: "https://kw.example.test/", keyword: "Ready to serve", invert_keyword: 0 }));
  insertRow(exec, "monitor", monitorRow({ id: 2, name: "DB Inverted Keyword", type: "keyword", url: "https://kw2.example.test/", keyword: "Ready", invert_keyword: 1 }));
  const bytes = (db as unknown as { export(): Uint8Array }).export();
  db.close();
  const preview = buildPreview(await readKumaSnapshot(bytes, options()), options());
  const good = preview.monitors.find((m) => m.name === "DB Keyword")!;
  assert.equal(good.action, "create");
  assert.equal(good.draft?.keyword, "Ready to serve");
  const inverted = preview.monitors.find((m) => m.name === "DB Inverted Keyword")!;
  assert.equal(inverted.draft?.keyword, "Ready");
  assert.equal(inverted.draft?.keyword_inverted, true);
});

test("an interval above one year is explained as the longest interval, not the shortest", () => {
  const preview = backupPreview([httpBackup(1, "Yearly Site", { interval: 40_000_000 })]);
  const view = buildMonitorViews(preview, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views[0]!;
  const details = view.details.map((d) => d.text).join("\n");
  assert.ok(details.includes("because that is the longest interval here"), details);
  const changed = view.details.find((d) => d.label === "Changed")!;
  assert.ok(!changed.text.includes("shortest interval"), changed.text);
});

test("two file monitors with the same name are both created, and one existing monitor matches only one", async () => {
  const preview = backupPreview(
    [pushBackup(1, "Backup", { pushToken: "backup-one" }), pushBackup(2, "Backup", { pushToken: "backup-two" })],
    { includePushTokens: true },
  );
  const plan = planImport(preview, [], defaultSelection(preview, []), new Set());
  assert.equal(plan.requests.length, 2);
  const server: ApiMonitor[] = [];
  const api: ImportApi = {
    async create(body) {
      const monitor = existingMonitor({ id: `c-${server.length + 1}`, name: body.name, type: "push", push_token: body.push_token ?? null });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const run = createImportRun(plan.requests, []);
  await runImport(run, api);
  assert.deepEqual(run.outcomes.map((o) => o.status), ["created", "created"], "the first create does not make the second look already there");
  assert.equal(server.length, 2);

  // One Canary monitor named Backup matches only one of the two file monitors.
  const existing = [existingMonitor({ id: "old", name: "Backup", type: "push", push_token: "old-token" })];
  const selection = defaultSelection(preview, existing);
  assert.equal(selection.size, 1, "one of the two is matched and unticked");
  const views = buildMonitorViews(preview, {
    target: "cloudflare",
    includeSecrets: true,
    keepPushTokens: true,
    existing,
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views;
  assert.deepEqual(views.map((v) => v.note), ["Already in Canary", ""]);
  const planWithExisting = planImport(preview, existing, selection, new Set());
  assert.equal(planWithExisting.requests.length, 1, "the second same-name monitor is still new");
});

test("a pair whose main half is already in Canary untickes its Health half and says why", async () => {
  const preview = backupPreview(
    [pushBackup(1, "Watchdog - Pair", { pushToken: "main-token" }), pushBackup(2, "Watchdog - Pair Health", { interval: 30, pushToken: "health-token" })],
    { includePushTokens: true },
  );
  const pair = preview.pairSuggestions[0]!;
  const existing = [existingMonitor({ id: "old-main", name: "Watchdog - Pair", type: "push", push_token: "main-token" })];
  const selection = defaultSelection(preview, existing);
  const healthId = preview.monitors.find((m) => m.pairRole === "health")!.sourceId;
  const mainId = preview.monitors.find((m) => m.pairRole === "main")!.sourceId;
  assert.equal(selection.has(mainId), false);
  assert.equal(selection.has(healthId), false, "the Health half is unticked with its main");
  const ctx = {
    target: "cloudflare" as const,
    includeSecrets: true,
    keepPushTokens: true,
    existing,
    noRedirect: new Set<string>(),
    joined: new Set([pair.id]),
    joinable: new Set([pair.id]),
  };
  const healthView = buildMonitorViews(preview, ctx).views.find((v) => v.monitor.pairRole === "health")!;
  assert.equal(healthView.group, "look");
  assert.equal(healthView.note, "Its main monitor is already in Canary. Tick it only if you want it on its own.".replace("Canary", "Canary"));
  assert.ok(!healthView.pairJoined, "a blocked pair is not combined");
  assert.equal(joinablePairs(preview, new Set([mainId, healthId]), existing).size, 0, "cannot combine when the main exists");
  assert.equal(planImport(preview, existing, selection, new Set([pair.id])).requests.length, 0, "the default selection creates nothing for the blocked pair");

  // After Change my choice: the pair was created by the run, and the Health half stays out.
  const snapshot = await readKumaSnapshot(
    JSON.stringify({
      version: "1",
      monitorList: [
        { id: 1, name: "Watchdog - Pair", type: "push", interval: 60, pushToken: "main-token", maxretries: 0, active: true },
        { id: 2, name: "Watchdog - Pair Health", type: "push", interval: 30, pushToken: "health-token", maxretries: 0, active: true },
      ],
    }),
    options({ includePushTokens: true }),
  );
  const server: ApiMonitor[] = [];
  let created = 0;
  const api: ImportApi = {
    async create(body) {
      created += 1;
      const monitor = existingMonitor({ id: `c-${created}`, name: body.name, type: "push", push_token: body.push_token ?? null });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({
    api,
    target: "cloudflare",
    origin: "https://canary.example",
    existing: [],
    onCreated: (m) => controller.setExisting([...server, m]),
  });
  controller.setSnapshot(snapshot);
  controller.setKeepPushTokens(true);
  controller.togglePair(controller.preview!.pairSuggestions[0]!.id);
  await controller.start();
  assert.equal(created, 1, "only the combined main was created");
  controller.changeChoice();
  const health = controller.preview!.monitors.find((m) => m.pairRole === "health")!;
  assert.equal(controller.selected.has(health.sourceId), false, "after Change my choice the Health half is unticked");
  const after = buildMonitorViews(controller.preview!, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: true,
    existing: controller.existing,
    noRedirect: new Set(),
    joined: controller.joined,
    joinable: controller.joinable(),
  }).views.find((v) => v.monitor.sourceId === health.sourceId)!;
  assert.equal(after.note, "Its main monitor is already in Canary. Tick it only if you want it on its own.");
  assert.equal(controller.current()!.plan.requests.length, 0, "importing the same file again creates no extra Health monitor");

  // Second tab: B combined the pair, A created the main first; B's start untickes Health and creates nothing.
  const serverB = [existingMonitor({ id: "main-by-a", name: "Watchdog - Pair", type: "push", push_token: "main-token" })];
  let createdB = 0;
  const apiB: ImportApi = {
    async create(body) {
      createdB += 1;
      return existingMonitor({ id: `b-${createdB}`, name: body.name, type: "push", push_token: body.push_token ?? null });
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...serverB];
    },
  };
  const second = new ImportController({ api: apiB, target: "cloudflare", origin: "https://canary.example", existing: [] });
  second.setSnapshot(snapshot);
  second.setKeepPushTokens(true);
  second.togglePair(second.preview!.pairSuggestions[0]!.id);
  await second.start();
  assert.equal(createdB, 0, "the second tab does not create the Health half alone");
  assert.equal(second.selected.has(health.sourceId), false);
});

test("Skip this monitor skips the unknown one, and a 502 that created it is recovered instead", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({
      version: "1",
      monitorList: [pushBackup(1, "Refused Push"), pushBackup(2, "Stuck Push"), pushBackup(3, "Last Push")],
    }),
    options(),
  );
  const server: ApiMonitor[] = [];
  let stuckCreates = 0;
  let lastCreates = 0;
  const api: ImportApi = {
    async create(body) {
      if (body.name === "Refused Push") throw new ApiError(400, "invalid_request", "bad request");
      if (body.name === "Stuck Push") {
        stuckCreates += 1;
        const monitor = existingMonitor({ id: "stuck-1", name: body.name, type: "push" });
        server.push(monitor);
        throw new ApiError(502, "bad_gateway", "Bad gateway");
      }
      lastCreates += 1;
      const monitor = existingMonitor({ id: "last-1", name: body.name, type: "push" });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({ api, target: "cloudflare", origin: "https://canary.example", existing: [] });
  controller.setSnapshot(snapshot);
  await controller.start();
  assert.equal(controller.run?.outcomes[0]!.status, "refused");
  assert.equal(controller.run?.outcomes[1]!.status, "unknown");
  assert.equal(controller.run?.outcomes[2]!.status, "pending");
  assert.equal(await controller.skipStopped(), true);
  assert.equal(controller.run?.outcomes[0]!.status, "refused", "the refused monitor was not the one skipped");
  assert.equal(controller.run?.outcomes[1]!.status, "created", "the list showed the 502 had created it");
  assert.equal(controller.run?.outcomes[1]!.recovered, true);
  assert.equal(controller.run?.outcomes[2]!.status, "created");
  assert.equal(stuckCreates, 1, "no duplicate");
  assert.equal(lastCreates, 1);
  assert.equal(controller.phase(), "finished-refused");
});

test("keywords are used only for Uptime Kuma's keyword type, and the reading limit is shown", () => {
  const plain = backupPreview([httpBackup(1, "Plain Web", { keyword: "old keyword", invertKeyword: true })]);
  const view = buildMonitorViews(plain, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views[0]!;
  assert.equal(view.monitor.action, "create", "an old invert flag on a plain web monitor is ignored");
  assert.equal(view.monitor.draft?.keyword, undefined, "an old keyword on a plain web monitor is ignored");
  assert.ok(!view.details.some((d) => d.label === "Keyword"));

  const keyword = backupPreview([{ id: 1, name: "Keyword Site", type: "keyword", interval: 60, url: "https://kw.example.test/", keyword: "Ready", maxretries: 0, active: true }]);
  const cloudflare = buildMonitorViews(keyword, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views[0]!;
  const kwLine = cloudflare.details.find((d) => d.label === "Keyword")!;
  assert.ok(kwLine.text.includes("reading the first 64 KB"), kwLine.text);
  assert.ok(kwLine.text.includes("Counts toward the 4 keyword checks a minute on Cloudflare"));
  const node = buildMonitorViews(keyword, {
    target: "node",
    includeSecrets: false,
    keepPushTokens: false,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views[0]!;
  assert.ok(node.details.find((d) => d.label === "Keyword")!.text.includes("reading the first 1 MB"));
});

test("a private address note wins over an alert-channel note, and shared warnings stay in Details", () => {
  const notifications = [
    { id: 1, name: "Off Telegram", config: JSON.stringify({ type: "telegram", telegramBotToken: "100200300:synthetic-bot-token-ok", telegramChatID: "100200300" }), active: 1 },
  ];
  const preview = backupPreview(
    [
      httpBackup(1, "Private One", { url: "http://192.168.1.50/one", notificationIDList: { "1": true } }),
      httpBackup(2, "Private Two", { url: "http://192.168.1.50/two", notificationIDList: { "1": true } }),
    ],
    { includeSecrets: false },
    notifications,
  );
  const views = buildMonitorViews(preview, {
    target: "cloudflare",
    includeSecrets: false,
    keepPushTokens: false,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  }).views;
  for (const view of views) {
    assert.equal(view.group, "look");
    assert.equal(view.note, "Private address not reachable");
    assert.ok(view.details.some((d) => d.text.includes("private or local address") && d.keep === true), "shared private warning stays in Details");
  }
});

test("Import pressed untickes rows that turned out to exist, and first list read skips them", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({ version: "1", monitorList: [httpBackup(1, "Site One"), httpBackup(2, "Site Two")] }),
    options(),
  );
  const existingNow = [existingMonitor({ id: "old-1", name: "Site One", type: "pull", url: "https://site-1.example.test/", interval_seconds: 60, follow_redirects: true })];
  let created = 0;
  const api: ImportApi = {
    async create(body) {
      created += 1;
      return existingMonitor({ id: `c-${created}`, name: body.name, type: "pull", url: body.url ?? null, interval_seconds: 60, follow_redirects: true });
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...existingNow];
    },
  };
  const controller = new ImportController({ api, target: "cloudflare", origin: "https://canary.example", existing: [] });
  controller.setSnapshot(snapshot);
  // The list gained Site One after the file was read, before Import was pressed.
  await controller.start();
  assert.equal(controller.selected.has(controller.preview!.monitors[0]!.sourceId), false, "the row is unticked when Import reads the list");
  assert.equal(created, 1, "only Site Two was created");
  assert.equal(controller.run?.outcomes.length, 1);
  assert.equal(controller.run?.outcomes[0]!.status, "created");
  assert.equal(controller.run?.outcomes[0]!.name, "Site Two");

  // The run's own first list read also skips an existing monitor, even before any create.
  const preview = backupPreview([httpBackup(1, "Site One")]);
  const plan = planImport(preview, [], defaultSelection(preview, []), new Set());
  let creates = 0;
  let listCalls = 0;
  const run = createImportRun(plan.requests, []);
  await runImport(run, {
    async create() {
      creates += 1;
      throw new Error("must not create");
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      listCalls += 1;
      return existingNow;
    },
  });
  assert.equal(listCalls, 1, "the first read already skipped it; no create read followed");
  assert.equal(creates, 0);
  assert.equal(run.outcomes[0]!.status, "skipped");
});

test("ticking a duplicate after the mark is not kept for a second run", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({ version: "1", monitorList: [pushBackup(1, "Backup", { pushToken: "new-token" })] }),
    options({ includePushTokens: true }),
  );
  const existing = [existingMonitor({ id: "old", name: "Backup", type: "push", push_token: "old-token" })];
  const server = [...existing];
  let creates = 0;
  const api: ImportApi = {
    async create(body) {
      creates += 1;
      const monitor = existingMonitor({ id: `c-${creates}`, name: body.name, type: "push", push_token: body.push_token ?? null });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({ api, target: "cloudflare", origin: "https://canary.example", existing });
  controller.setSnapshot(snapshot);
  controller.setKeepPushTokens(true);
  const id = controller.preview!.monitors[0]!.sourceId;
  assert.equal(controller.selected.has(id), false);
  controller.toggleMonitor(id);
  assert.equal(controller.selected.has(id), true);
  await controller.start();
  assert.equal(creates, 1);
  controller.changeChoice();
  assert.equal(controller.selected.has(id), false, "the confirmation does not carry to a second run");
  await controller.start();
  assert.equal(creates, 1, "the second run creates nothing");
});

test("same-name and same-address rows that the preview leaves Ready are created by the run", async () => {
  // Two push monitors named Backup, one already in Canary: the second is created.
  const pushPreview = backupPreview(
    [pushBackup(1, "Backup", { pushToken: "tok-one" }), pushBackup(2, "Backup", { pushToken: "tok-two" }), pushBackup(3, "Backup", { pushToken: "tok-three" })],
    { includePushTokens: true },
  );
  const oldBackup = existingMonitor({ id: "old", name: "Backup", type: "push", push_token: "tok-old" });
  const server = [oldBackup];
  let n = 0;
  const api: ImportApi = {
    async create(body) {
      n += 1;
      const monitor = existingMonitor({ id: `new-${n}`, name: body.name, type: "push", push_token: body.push_token ?? null });
      server.push(monitor);
      return monitor;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const controller = new ImportController({ api, target: "node", origin: "https://canary.example", existing: server });
  controller.setSnapshot(await readKumaSnapshot(JSON.stringify({
    version: "1",
    monitorList: [
      pushBackup(1, "Backup", { pushToken: "tok-one" }),
      pushBackup(2, "Backup", { pushToken: "tok-two" }),
      pushBackup(3, "Backup", { pushToken: "tok-three" }),
    ],
  }), options({ includePushTokens: true })));
  controller.setKeepPushTokens(true);
  assert.equal(controller.selected.size, 2, "one of three same-name rows is matched, two are Ready and ticked");
  await controller.start();
  assert.deepEqual(controller.run?.outcomes.map((o) => o.status), ["created", "created"], "both Ready rows are created");
  assert.equal(server.length, 3, "old plus two new");
  assert.ok(pushPreview);

  // Same address: Canary has Shop (web); file has Shop (web) and Shop text (keyword) on one address.
  const addressPreview = backupPreview([
    httpBackup(1, "Shop", { url: "https://shop.example.test/" }),
    { id: 2, name: "Shop text", type: "keyword", interval: 60, url: "https://shop.example.test/", keyword: "Open", maxretries: 0, active: true },
  ]);
  const existingShop = existingMonitor({ id: "shop", name: "Shop", type: "pull", url: "https://shop.example.test/", interval_seconds: 60, follow_redirects: true });
  assert.deepEqual([...defaultSelection(addressPreview, [existingShop])], [addressPreview.monitors[1]!.sourceId]);
  const shopServer = [existingShop];
  let shopCreates = 0;
  const shopController = new ImportController({
    api: {
      async create(body) {
        shopCreates += 1;
        const monitor = existingMonitor({ id: `new-${shopCreates}`, name: body.name, type: body.type, url: body.url ?? null, keyword: body.keyword ?? null });
        shopServer.push(monitor);
        return monitor;
      },
      async pause() {
        throw new Error("not used");
      },
      async list() {
        return [...shopServer];
      },
    },
    target: "node",
    origin: "https://canary.example",
    existing: shopServer,
  });
  shopController.setSnapshot(await readKumaSnapshot(JSON.stringify({
    version: "1",
    monitorList: [
      httpBackup(1, "Shop", { url: "https://shop.example.test/" }),
      { id: 2, name: "Shop text", type: "keyword", interval: 60, url: "https://shop.example.test/", keyword: "Open", maxretries: 0, active: true },
    ],
  }), options()));
  await shopController.start();
  assert.equal(shopCreates, 1);
  assert.equal(shopController.run?.outcomes[0]!.status, "created");
  assert.equal(shopServer.some((m) => m.name === "Shop text"), true);

  // The other direction: Canary has only Shop text (keyword); Shop (web) is created, no duplicate Shop text.
  const keywordExisting = existingMonitor({ id: "shop-text", name: "Shop text", type: "pull", url: "https://shop.example.test/", interval_seconds: 60, follow_redirects: true, keyword: "Open" });
  const otherPreview = backupPreview([
    httpBackupForTest(1, "Shop"),
    { id: 2, name: "Shop text", type: "keyword", interval: 60, url: "https://shop.example.test/", keyword: "Open", maxretries: 0, active: true },
  ]);
  const selection = defaultSelection(otherPreview, [keywordExisting]);
  assert.equal(selection.has(otherPreview.monitors[0]!.sourceId), true, "Shop is new");
  assert.equal(selection.has(otherPreview.monitors[1]!.sourceId), false, "Shop text matches first by name and type");
});

function httpBackupForTest(id: number, name: string): Record<string, unknown> {
  return httpBackup(id, name, { url: "https://shop.example.test/" });
}

test("a row that is Ready and ticked is created, always, unless a new monitor appears during the run", async () => {
  // Small deterministic PRNG so failures can be repeated.
  let seed = 123456789;
  const rnd = (limit: number): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % limit;
  };
  const names = ["A", "B", "C"];
  const urls = ["https://one.example.test/", "https://two.example.test/"];
  for (let round = 0; round < 25; round++) {
    const keepTokens = rnd(2) === 0;
    const existingCount = rnd(5);
    const existing: ApiMonitor[] = [];
    for (let i = 0; i < existingCount; i++) {
      const type = rnd(3) === 0 ? "push" : "pull";
      existing.push(
        existingMonitor({
          id: `old-${i}`,
          name: names[rnd(names.length)]!,
          type,
          url: type === "pull" ? urls[rnd(urls.length)]! : null,
          push_token: type === "push" ? `tok-${rnd(8)}` : null,
          follow_redirects: true,
        }),
      );
    }
    const fileCount = 1 + rnd(8);
    const monitorList: Record<string, unknown>[] = [];
    for (let i = 0; i < fileCount; i++) {
      const kind = rnd(4);
      const name = names[rnd(names.length)]!;
      if (kind === 0) {
        monitorList.push(pushBackup(i + 1, name, { pushToken: `tok-${rnd(8)}` }));
      } else if (kind === 1) {
        monitorList.push({ id: i + 1, name, type: "keyword", interval: 60, url: urls[rnd(urls.length)]!, keyword: "ok", maxretries: 0, active: true });
      } else {
        monitorList.push(httpBackup(i + 1, name, { url: urls[rnd(urls.length)]! }));
      }
    }
    const snapshot = await readKumaSnapshot(JSON.stringify({ version: "1", monitorList }), options());
    const server = existing.map((m) => ({ ...m }));
    let creates = 0;
    const controller = new ImportController({
      api: {
        async create(body) {
          creates += 1;
          const monitor = existingMonitor({
            id: `new-${round}-${creates}`,
            name: body.name,
            type: body.type,
            url: body.url ?? null,
            push_token: body.push_token ?? (body.type === "push" ? `gen-${round}-${creates}` : null),
            keyword: body.keyword ?? null,
            follow_redirects: body.follow_redirects ?? false,
          });
          server.push(monitor);
          return monitor;
        },
        async pause() {
          throw new Error("not used");
        },
        async list() {
          return [...server];
        },
      },
      target: "node",
      origin: "https://canary.example",
      existing: server,
    });
    controller.setSnapshot(snapshot);
    if (keepTokens) controller.setKeepPushTokens(true);
    // Tick some rows that carry the Already in Canary mark, as the person can.
    const marked = controller.current()!.views.filter((v) => v.note === "Already in Canary").map((v) => v.monitor.sourceId);
    for (const id of marked) if (rnd(2) === 0) controller.toggleMonitor(id);
    const ticked = [...controller.selected];
    await controller.start();
    assert.equal(server.length, existing.length + ticked.length, `round ${round}: exactly the ticked rows are added`);
    assert.equal(creates, ticked.length, `round ${round}: each ticked row is created once`);
    if (ticked.length === 0) {
      assert.equal(controller.run, undefined);
    } else {
      assert.equal(controller.run?.outcomes.length, ticked.length);
      for (const outcome of controller.run!.outcomes) {
        assert.equal(outcome.status, "created", `round ${round}: ticked row created`);
        assert.ok(ticked.some((id) => outcome.sourceIds.includes(id)));
      }
      const ids = new Set(controller.run!.outcomes.map((o) => o.monitor?.id));
      assert.equal(ids.size, ticked.length, `round ${round}: no duplicate created monitor`);
    }
    // Existing monitors are untouched.
    for (const old of existing) assert.ok(server.some((m) => m.id === old.id));
  }
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("a second start, retry, continue or skip while a request is under way is ignored", async () => {
  // start: double call while the first list read is held.
  const snapshot = await readKumaSnapshot(JSON.stringify({ version: "1", monitorList: [pushBackup(1, "One Push")] }), options());
  const startGate = deferred<ApiMonitor[]>();
  let startLists = 0;
  let startCreates = 0;
  const startServer: ApiMonitor[] = [];
  const startController = new ImportController({
    api: {
      async create(body) {
        startCreates += 1;
        const m = existingMonitor({ id: `s-${startCreates}`, name: body.name, type: "push" });
        startServer.push(m);
        return m;
      },
      async pause() {
        throw new Error("not used");
      },
      list() {
        startLists += 1;
        if (startLists === 1) return startGate.promise;
        return Promise.resolve([...startServer]);
      },
    },
    target: "node",
    origin: "https://canary.example",
    existing: [],
  });
  startController.setSnapshot(snapshot);
  const firstStart = startController.start();
  assert.equal(startController.busy, true);
  const secondStart = startController.start();
  await secondStart;
  assert.equal(startController.busy, true, "the second start returned without doing anything");
  startGate.resolve([]);
  await firstStart;
  assert.equal(startCreates, 1);
  assert.equal(startLists, 3, "one start read: start list, prepare list, before-create list");

  // continueRun: stop the first run on a connection error, then double continue.
  const contGate = deferred<ApiMonitor[]>();
  let contLists = 0;
  let contCreates = 0;
  const contServer: ApiMonitor[] = [];
  const contController = new ImportController({
    api: {
      async create(body) {
        contCreates += 1;
        if (contCreates === 1) throw new ApiError(0, "connection", "Canary could not be reached");
        const m = existingMonitor({ id: `c-${contCreates}`, name: body.name, type: "push" });
        contServer.push(m);
        return m;
      },
      async pause() {
        throw new Error("not used");
      },
      list() {
        contLists += 1;
        if (contLists === 4) return contGate.promise;
        return Promise.resolve([...contServer]);
      },
    },
    target: "node",
    origin: "https://canary.example",
    existing: [],
  });
  contController.setSnapshot(snapshot);
  await contController.start();
  assert.equal(contController.phase(), "stopped");
  const beforeContinueLists = contLists;
  const c1 = contController.continueRun();
  const c2 = contController.continueRun();
  assert.equal(await c2, false, "second continue ignored");
  contGate.resolve([...contServer]);
  assert.equal(await c1, true);
  assert.equal(contCreates, 2, "the monitor was created once on continue");
  assert.ok(contLists - beforeContinueLists <= 3, "no doubled list reads");

  // retryOutcome: a refused monitor retried twice while the create is held.
  const retryGate = deferred<ApiMonitor>();
  let retryCreates = 0;
  const retryController = new ImportController({
    api: {
      async create(body) {
        retryCreates += 1;
        if (retryCreates === 1) throw new ApiError(400, "invalid_request", "bad request");
        const m = existingMonitor({ id: "r-1", name: body.name, type: "push" });
        return retryGate.promise.then(() => m);
      },
      async pause() {
        throw new Error("not used");
      },
      async list() {
        return [];
      },
    },
    target: "node",
    origin: "https://canary.example",
    existing: [],
  });
  retryController.setSnapshot(snapshot);
  await retryController.start();
  assert.equal(retryController.run?.outcomes[0]!.status, "refused");
  const r1 = retryController.retryOutcome(0, { interval_seconds: 120 });
  const r2 = retryController.retryOutcome(0, { interval_seconds: 120 });
  await r2;
  retryGate.resolve(existingMonitor({ id: "r-1", name: "One Push", type: "push" }));
  await r1;
  assert.equal(retryCreates, 2, "one initial create plus one retry");
  assert.equal(retryController.run?.outcomes[0]!.status, "created");

  // skipStopped: two unknown runs; double skip while the list read is held.
  const skipSnapshot = await readKumaSnapshot(JSON.stringify({ version: "1", monitorList: [pushBackup(1, "Stuck Push"), pushBackup(2, "Last Push")] }), options());
  const skipGate = deferred<ApiMonitor[]>();
  let skipLists = 0;
  let skipCreates = 0;
  const skipServer: ApiMonitor[] = [];
  const skipController = new ImportController({
    api: {
      async create(body) {
        skipCreates += 1;
        if (body.name === "Stuck Push") throw new ApiError(502, "bad_gateway", "Bad gateway");
        const m = existingMonitor({ id: `k-${skipCreates}`, name: body.name, type: "push" });
        skipServer.push(m);
        return m;
      },
      async pause() {
        throw new Error("not used");
      },
      list() {
        skipLists += 1;
        if (skipLists === 4) return skipGate.promise;
        return Promise.resolve([...skipServer]);
      },
    },
    target: "node",
    origin: "https://canary.example",
    existing: [],
  });
  skipController.setSnapshot(skipSnapshot);
  await skipController.start();
  assert.equal(skipController.run?.outcomes[0]!.status, "unknown");
  const s1 = skipController.skipStopped();
  const s2 = skipController.skipStopped();
  assert.equal(await s2, false, "second skip ignored while the first list read is held");
  skipGate.resolve([...skipServer]);
  assert.equal(await s1, true);
  assert.equal(skipCreates, 2, "one 502 and one create for Last Push");
  assert.equal(skipController.run?.outcomes[1]!.status, "created");

  // skipOutcome is ignored while another request is under way.
  const busySnapshot = await readKumaSnapshot(JSON.stringify({ version: "1", monitorList: [pushBackup(1, "Busy Push")] }), options());
  const busyGate = deferred<ApiMonitor[]>();
  const busyController = new ImportController({
    api: {
      async create() {
        throw new ApiError(400, "invalid_request", "bad request");
      },
      async pause() {
        throw new Error("not used");
      },
      list() {
        return busyGate.promise;
      },
    },
    target: "node",
    origin: "https://canary.example",
    existing: [],
  });
  busyController.setSnapshot(busySnapshot);
  const pendingStart = busyController.start();
  busyController.skipOutcome(0);
  assert.equal(busyController.run, undefined, "skip ignored while start's list read is held");
  busyGate.resolve([]);
  await pendingStart;
});

test("an unknown answer takes its own monitor off the new list, and a recovered monitor counts as created", async () => {
  // Two unknown answers with the same name: each takes a different new monitor.
  const twoPreview = backupPreview(
    [pushBackup(1, "Same", { pushToken: "t1" }), pushBackup(2, "Same", { pushToken: "t2" })],
    { includePushTokens: true },
  );
  const twoPlan = planImport(twoPreview, [], defaultSelection(twoPreview, []), new Set());
  const twoRun = createImportRun(twoPlan.requests, []);
  for (const outcome of twoRun.outcomes) outcome.status = "unknown";
  const a = existingMonitor({ id: "new-a", name: "Same", type: "push", push_token: "t1" });
  const b = existingMonitor({ id: "new-b", name: "Same", type: "push", push_token: "t2" });
  let creates = 0;
  await runImport(twoRun, {
    async create() {
      creates += 1;
      throw new Error("must not create");
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [a, b];
    },
  });
  assert.equal(creates, 0);
  assert.deepEqual(twoRun.outcomes.map((o) => o.status), ["created", "created"]);
  assert.deepEqual(twoRun.outcomes.map((o) => o.monitor?.id), ["new-a", "new-b"], "the first match is taken off the list");
  assert.equal(twoRun.createdIds.size, 2);

  // First is recovered from an unknown answer; second same-name row must still be created.
  const recoverPreview = backupPreview(
    [pushBackup(1, "Same", { pushToken: "t1" }), pushBackup(2, "Same", { pushToken: "t2" })],
    { includePushTokens: true },
  );
  const recoverPlan = planImport(recoverPreview, [], defaultSelection(recoverPreview, []), new Set());
  const recoverRun = createImportRun(recoverPlan.requests, []);
  recoverRun.outcomes[0]!.status = "unknown";
  const recovered = existingMonitor({ id: "recovered-1", name: "Same", type: "push", push_token: "t1" });
  const server = [recovered];
  let recoverCreates = 0;
  await runImport(recoverRun, {
    async create(body) {
      recoverCreates += 1;
      const m = existingMonitor({ id: "second-2", name: body.name, type: "push", push_token: body.push_token ?? null });
      server.push(m);
      return m;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  });
  assert.equal(recoverCreates, 1);
  assert.deepEqual(recoverRun.outcomes.map((o) => o.status), ["created", "created"]);
  assert.equal(recoverRun.outcomes[1]!.monitor?.id, "second-2", "the recovered monitor does not make the second row look existing");
  assert.equal(recoverRun.createdIds.has("recovered-1"), true);
});

test("an unknown answer never matches an old monitor, and a kept token wins over the name", async () => {
  // Old monitor with the same name is not a candidate for the unknown answer.
  const old = existingMonitor({ id: "old-same", name: "Same", type: "push", push_token: "old-token" });
  const preview = backupPreview([pushBackup(1, "Same", { pushToken: "new-token" })], { includePushTokens: true });
  // The row is ticked after seeing the mark, so it is in the run.
  const plan = planImport(preview, [old], new Set([preview.monitors[0]!.sourceId]), new Set());
  assert.equal(plan.requests.length, 1);
  const run = createImportRun(plan.requests, [old]);
  run.outcomes[0]!.status = "unknown";
  const created = existingMonitor({ id: "fresh", name: "Same", type: "push", push_token: "new-token" });
  const server = [old];
  let createCalls = 0;
  await runImport(run, {
    async create() {
      createCalls += 1;
      server.push(created);
      return created;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  });
  assert.equal(createCalls, 1, "not recovered from the old monitor");
  assert.equal(run.outcomes[0]!.status, "created");
  assert.equal(run.outcomes[0]!.monitor?.id, "fresh");
  assert.notEqual(run.outcomes[0]!.recovered, true);

  // Kept token: two new monitors, the same name one and the token one; the token one is chosen.
  const tokenPreview = backupPreview([pushBackup(1, "Backup", { pushToken: "kept-token" })], { includePushTokens: true });
  const tokenPlan = planImport(tokenPreview, [], defaultSelection(tokenPreview, []), new Set());
  const tokenRun = createImportRun(tokenPlan.requests, []);
  tokenRun.outcomes[0]!.status = "unknown";
  const sameName = existingMonitor({ id: "same-name", name: "Backup", type: "push", push_token: "other-token" });
  const sameToken = existingMonitor({ id: "same-token", name: "Different Name", type: "push", push_token: "kept-token" });
  await runImport(tokenRun, {
    async create() {
      throw new Error("must not create");
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [sameName, sameToken];
    },
  });
  assert.equal(tokenRun.outcomes[0]!.monitor?.id, "same-token", "the kept token matched its own monitor");
});

test("a combination that no longer holds is dropped, and a Health half ticked on its own stays ticked", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({
      version: "1",
      monitorList: [
        { id: 1, name: "Watchdog - Pair", type: "push", interval: 60, pushToken: "main-token", maxretries: 0, active: true },
        { id: 2, name: "Watchdog - Pair Health", type: "push", interval: 30, pushToken: "health-token", maxretries: 0, active: true },
      ],
    }),
    options({ includePushTokens: true }),
  );
  const mainExisting = existingMonitor({ id: "main-old", name: "Watchdog - Pair", type: "push", push_token: "main-token" });
  const server = [mainExisting];
  let creates = 0;
  const controller = new ImportController({
    api: {
      async create(body) {
        creates += 1;
        const m = existingMonitor({ id: `new-${creates}`, name: body.name, type: "push", push_token: body.push_token ?? null });
        server.push(m);
        return m;
      },
      async pause() {
        throw new Error("not used");
      },
      async list() {
        return [...server];
      },
    },
    target: "node",
    origin: "https://canary.example",
    existing: [],
  });
  controller.setSnapshot(snapshot);
  controller.setKeepPushTokens(true);
  const pair = controller.preview!.pairSuggestions[0]!;
  controller.togglePair(pair.id);
  assert.equal(controller.joined.has(pair.id), true);
  // The main monitor appears in Canary before Import is pressed.
  controller.setExisting(server);
  assert.equal(controller.joined.has(pair.id), false, "the combination no longer holds and is dropped");
  const healthId = controller.preview!.monitors.find((m) => m.pairRole === "health")!.sourceId;
  assert.equal(controller.selected.has(healthId), false);
  // The person ticks Health after seeing the sentence: it stays ticked on the next list refresh.
  controller.toggleMonitor(healthId);
  assert.equal(controller.selected.has(healthId), true);
  controller.setExisting(server);
  assert.equal(controller.selected.has(healthId), true, "the ticked Health half is remembered");
  await controller.start();
  assert.equal(creates, 1);
  assert.equal(controller.run?.outcomes[0]!.name, "Watchdog - Pair Health");
  assert.equal(controller.run?.outcomes[0]!.status, "created");
  assert.equal(server.length, 2);
});

test("matching: name, type and address or kept token come before name and type alone", () => {
  // Two web monitors named Website; only beta is in Canary. Beta is the match, alpha is still new.
  const web: FileMonitorKey[] = [
    { sourceId: "alpha", name: "Website", type: "pull", url: "https://alpha.example.test/" },
    { sourceId: "beta", name: "Website", type: "pull", url: "https://beta.example.test/" },
  ];
  const betaInCanary = existingMonitor({ id: "beta-old", name: "Website", type: "pull", url: "https://beta.example.test/" });
  const webMatches = matchFileMonitors(web, [betaInCanary]);
  assert.equal(webMatches.get("beta")?.id, "beta-old");
  assert.equal(webMatches.has("alpha"), false, "alpha is not marked Already in Canary");
  // The same with two push monitors told apart by their kept tokens.
  const push: FileMonitorKey[] = [
    { sourceId: "one", name: "Backup", type: "push", pushToken: "token-one" },
    { sourceId: "two", name: "Backup", type: "push", pushToken: "token-two" },
  ];
  const twoInCanary = existingMonitor({ id: "two-old", name: "Backup", type: "push", push_token: "token-two" });
  const pushMatches = matchFileMonitors(push, [twoInCanary]);
  assert.equal(pushMatches.get("two")?.id, "two-old");
  assert.equal(pushMatches.has("one"), false);

  // Through the preview: alpha stays ticked, beta is unticked.
  const preview = backupPreview([
    httpBackup(1, "Website", { url: "https://alpha.example.test/" }),
    httpBackup(2, "Website", { url: "https://beta.example.test/" }),
  ]);
  const selection = defaultSelection(preview, [betaInCanary]);
  assert.deepEqual([...selection].map((id) => preview.monitors.find((m) => m.sourceId === id)?.draft?.url), ["https://alpha.example.test/"]);
});

test("matching: each step decides on its own, in order", () => {
  // Name and type beat the same name of another type, even at another address.
  const pushShop = existingMonitor({ id: "push-shop", name: "Shop", type: "push" });
  const webShop = existingMonitor({ id: "web-shop", name: "Shop", type: "pull", url: "https://old.example.test/" });
  const byType = matchFileMonitors([{ sourceId: "s", name: "Shop", type: "pull", url: "https://new.example.test/" }], [pushShop, webShop]);
  assert.equal(byType.get("s")?.id, "web-shop");
  // A kept push token finds a renamed monitor.
  const renamed = existingMonitor({ id: "renamed", name: "Old name", type: "push", push_token: "kept-token" });
  const byToken = matchFileMonitors([{ sourceId: "s", name: "New name", type: "push", pushToken: "kept-token" }], [renamed]);
  assert.equal(byToken.get("s")?.id, "renamed");
  // The same name of another type still counts.
  const bySameName = matchFileMonitors([{ sourceId: "s", name: "Shop", type: "push", pushToken: null }], [webShop]);
  assert.equal(bySameName.get("s")?.id, "web-shop");
  // The address alone finds a renamed web monitor.
  const byAddress = matchFileMonitors([{ sourceId: "s", name: "Other", type: "pull", url: "https://old.example.test/" }], [webShop]);
  assert.equal(byAddress.get("s")?.id, "web-shop");
});

test("the page is never left locked: a failed list read in Skip, nothing left to import, and skipping a refused monitor", async () => {
  // Skip this monitor: the list read fails once, then works.
  const stuck = await readKumaSnapshot(JSON.stringify({ version: "1", monitorList: [pushBackup(1, "Broken Push")] }), options());
  let listFails = false;
  const stuckController = new ImportController({
    api: {
      async create() {
        throw new ApiError(502, "bad_gateway", "Bad gateway");
      },
      async pause() {
        throw new Error("not used");
      },
      async list() {
        if (listFails) throw new ApiError(500, "internal", "Server error");
        return [];
      },
    },
    target: "cloudflare",
    origin: "https://canary.example",
    existing: [],
  });
  stuckController.setSnapshot(stuck);
  await stuckController.start();
  assert.equal(stuckController.run?.outcomes[0]!.status, "unknown");
  listFails = true;
  assert.equal(await stuckController.skipStopped(), false);
  assert.equal(stuckController.busy, false, "unlocked after a failed list read");
  listFails = false;
  assert.equal(await stuckController.skipStopped(), true, "Skip works again");
  assert.equal(stuckController.run?.outcomes[0]!.status, "skipped");
  assert.equal(stuckController.busy, false);

  // Import pressed, but another tab created the only ticked monitor meanwhile.
  const one = await readKumaSnapshot(JSON.stringify({ version: "1", monitorList: [pushBackup(1, "One Push")] }), options());
  let creates = 0;
  const emptyController = new ImportController({
    api: {
      async create() {
        creates += 1;
        throw new Error("not used");
      },
      async pause() {
        throw new Error("not used");
      },
      async list() {
        return [existingMonitor({ id: "other-tab", name: "One Push", type: "push" })];
      },
    },
    target: "cloudflare",
    origin: "https://canary.example",
    existing: [],
  });
  emptyController.setSnapshot(one);
  await emptyController.start();
  assert.equal(emptyController.run, undefined, "nothing was started");
  assert.equal(creates, 0);
  assert.equal(emptyController.busy, false, "unlocked when nothing is left to import");

  // A refused monitor is skipped.
  const refused = await readKumaSnapshot(JSON.stringify({ version: "1", monitorList: [pushBackup(1, "Refused Push"), pushBackup(2, "Good Push")] }), options());
  const server: ApiMonitor[] = [];
  const refusedController = new ImportController({
    api: {
      async create(body) {
        if (body.name === "Refused Push") throw new ApiError(400, "invalid_request", "bad request");
        const m = existingMonitor({ id: "good", name: body.name, type: "push" });
        server.push(m);
        return m;
      },
      async pause() {
        throw new Error("not used");
      },
      async list() {
        return [...server];
      },
    },
    target: "cloudflare",
    origin: "https://canary.example",
    existing: [],
  });
  refusedController.setSnapshot(refused);
  await refusedController.start();
  assert.equal(refusedController.run?.outcomes[0]!.status, "refused");
  refusedController.skipOutcome(0);
  assert.equal(refusedController.run?.outcomes[0]!.status, "skipped");
  assert.equal(refusedController.busy, false, "unlocked after skipping a refused monitor");
});

test("a monitor found during Skip counts as created by this run, so a second one of the same name is still created", async () => {
  const snapshot = await readKumaSnapshot(
    JSON.stringify({ version: "1", monitorList: [pushBackup(1, "Stuck Push"), pushBackup(2, "Stuck Push")] }),
    options(),
  );
  const server: ApiMonitor[] = [];
  let creates = 0;
  const controller = new ImportController({
    api: {
      async create(body) {
        creates += 1;
        const monitor = existingMonitor({ id: `stuck-${creates}`, name: body.name, type: "push" });
        server.push(monitor);
        // The first create is stored, but its answer is a 502.
        if (creates === 1) throw new ApiError(502, "bad_gateway", "Bad gateway");
        return monitor;
      },
      async pause() {
        throw new Error("not used");
      },
      async list() {
        return [...server];
      },
    },
    target: "cloudflare",
    origin: "https://canary.example",
    existing: [],
  });
  controller.setSnapshot(snapshot);
  await controller.start();
  assert.equal(controller.run?.outcomes[0]!.status, "unknown");
  assert.equal(await controller.skipStopped(), true);
  assert.equal(controller.run?.outcomes[0]!.status, "created");
  assert.equal(controller.run?.outcomes[0]!.monitor?.id, "stuck-1");
  assert.equal(controller.run?.createdIds.has("stuck-1"), true);
  assert.equal(controller.run?.outcomes[1]!.status, "created", "the second monitor is not taken for one another tab made");
  assert.equal(server.length, 2);
});
