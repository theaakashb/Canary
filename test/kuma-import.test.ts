import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import initSqlJs from "sql.js";
import {
  buildCreateRequests,
  KumaImportError,
  parseKumaBackupJson,
  parseKumaDatabase,
  parseKumaImport,
  type CreateMonitorRequest,
  type KumaImportOptions,
  type KumaPreview,
  type SqlJsStatic,
} from "../src/import/kuma.ts";

let SQL: SqlJsStatic;
let wasmBinary: Uint8Array;

const CREATE_FIELDS = new Set([
  "name",
  "type",
  "interval_seconds",
  "grace_seconds",
  "url",
  "method",
  "expected_status",
  "timeout_ms",
  "latency_threshold_ms",
  "follow_redirects",
  "push_limit_per_hour",
  "notify_type",
  "notify_webhook_url",
  "notify_telegram_bot_token",
  "notify_telegram_chat_id",
  "notify_telegram_thread_id",
  "notify_telegram_silent",
]);

before(async () => {
  const wasm = await readFile("node_modules/sql.js/dist/sql-wasm.wasm");
  wasmBinary = new Uint8Array(wasm);
  SQL = (await initSqlJs({ wasmBinary: wasm as unknown as ArrayBuffer })) as unknown as SqlJsStatic;
});

function options(overrides: Partial<KumaImportOptions> = {}): KumaImportOptions {
  return {
    target: "cloudflare",
    loadSqlJs: async () => SQL,
    ...overrides,
  };
}

function monitorSchema(v2: boolean): string {
  return `
    CREATE TABLE monitor (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(150),
      active BOOLEAN NOT NULL DEFAULT 1,
      user_id INTEGER,
      interval INTEGER NOT NULL DEFAULT 20,
      url TEXT,
      type VARCHAR(20),
      weight INTEGER DEFAULT 2000,
      hostname VARCHAR(255),
      port INTEGER,
      created_date TIMESTAMP,
      keyword VARCHAR(255),
      maxretries INTEGER NOT NULL DEFAULT 0,
      ignore_tls BOOLEAN default 0 not null,
      upside_down BOOLEAN default 0 not null,
      maxredirects INTEGER default 10 not null,
      accepted_statuscodes_json TEXT default '["200-299"]' not null,
      retry_interval INTEGER default 0 not null,
      push_token VARCHAR(32) DEFAULT NULL,
      method TEXT default 'GET' not null,
      body TEXT default null,
      headers TEXT default null,
      basic_auth_user TEXT default null,
      basic_auth_pass TEXT default null,
      timeout DOUBLE default 0 not null,
      parent INTEGER default null${v2 ? ",\n      mqtt_websocket_path TEXT default null" : ""}
    );
    CREATE TABLE notification (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(255),
      config TEXT,
      active BOOLEAN NOT NULL DEFAULT 1,
      user_id INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE monitor_notification (
      id INTEGER PRIMARY KEY,
      monitor_id INTEGER NOT NULL,
      notification_id INTEGER NOT NULL
    );
    CREATE TABLE "group" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(255) NOT NULL,
      created_date DATETIME,
      public BOOLEAN default 0 not null,
      active BOOLEAN default 1 not null,
      weight INTEGER default 1000 not null
    );
    CREATE TABLE monitor_group (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      monitor_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      weight INTEGER default 1000 not null,
      send_url BOOLEAN default 0 not null${v2 ? ",\n      custom_url TEXT default null" : ""}
    );
    ${v2 ? "CREATE TABLE knex_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, batch INTEGER, migration_time TIMESTAMP);" : ""}
  `;
}

function insertRow(db: { exec: (sql: string, params?: unknown[]) => unknown }, table: string, values: Record<string, unknown>): void {
  const columns = Object.keys(values);
  const placeholders = columns.map(() => "?").join(", ");
  const quotedTable = table === "group" ? '"group"' : table;
  db.exec(
    `INSERT INTO ${quotedTable} (${columns.join(", ")}) VALUES (${placeholders})`,
    columns.map((column) => values[column] as never),
  );
}

function buildDatabase(v2: boolean, populate: (db: { exec: (sql: string, params?: unknown[]) => unknown }) => void): Uint8Array {
  const db = new SQL.Database();
  db.exec(monitorSchema(v2));
  populate(db as unknown as { exec: (sql: string, params?: unknown[]) => unknown });
  const bytes = (db as unknown as { export(): Uint8Array }).export();
  db.close();
  return bytes;
}

function createV1Database(): Uint8Array {
  return buildDatabase(false, (db) => {
    insertRow(db, "notification", {
      id: 1,
      name: "Team Telegram",
      config: JSON.stringify({
        type: "telegram",
        telegramBotToken: "telegram-secret-token",
        telegramChatID: "100200300",
        telegramMessageThreadID: "42",
        telegramSendSilently: true,
        telegramUseTemplate: true,
        telegramTemplate: "{{ msg }}",
        telegramTemplateParseMode: "MarkdownV2",
      }),
      active: 1,
    });
    insertRow(db, "notification", {
      id: 2,
      name: "Hook",
      config: JSON.stringify({
        type: "webhook",
        webhookURL: "https://hooks.example.test/secret",
        httpMethod: "post",
      }),
      active: 1,
    });
    insertRow(db, "notification", {
      id: 3,
      name: "Chat",
      config: JSON.stringify({ type: "discord", discordWebhookURL: "https://discord.example.test/secret" }),
      active: 1,
    });
    insertRow(db, "group", { id: 1, name: "Home Lab" });
    insertRow(db, "monitor", {
      id: 1,
      name: "Example API",
      active: 1,
      interval: 20,
      url: "https://api.example.test/health",
      type: "http",
      maxretries: 1,
      ignore_tls: 1,
      maxredirects: 10,
      accepted_statuscodes_json: '["200-299"]',
      timeout: 16,
      retry_interval: 0,
      push_token: "leftover-token-must-be-ignored",
      method: "GET",
      headers: '{"Authorization":"Bearer secret-header-value"}',
      basic_auth_user: "alice",
      basic_auth_pass: "secret-pass",
    });
    insertRow(db, "monitor", {
      id: 2,
      name: "Watchdog - Example",
      active: 1,
      interval: 60,
      url: null,
      type: "push",
      maxretries: 0,
      ignore_tls: 0,
      maxredirects: 10,
      accepted_statuscodes_json: '["200-299"]',
      timeout: 0,
      retry_interval: 0,
      push_token: "push-token-secret-one",
      method: "GET",
    });
    insertRow(db, "monitor", {
      id: 3,
      name: "watchdog - example Health",
      active: 1,
      interval: 30,
      url: null,
      type: "push",
      maxretries: 0,
      ignore_tls: 0,
      maxredirects: 10,
      accepted_statuscodes_json: '["200-299"]',
      timeout: 0,
      retry_interval: 0,
      push_token: "push-token-secret-two",
      method: "GET",
    });
    insertRow(db, "monitor", {
      id: 4,
      name: "Private Router",
      active: 0,
      interval: 60,
      url: "http://192.168.1.10/status",
      type: "http",
      maxretries: 2,
      ignore_tls: 0,
      maxredirects: 0,
      accepted_statuscodes_json: '["200","204"]',
      timeout: 48,
      retry_interval: 30,
      push_token: null,
      method: "POST",
      body: '{"ping":true}',
    });
    insertRow(db, "monitor", {
      id: 5,
      name: "TCP Example",
      active: 1,
      interval: 60,
      url: null,
      type: "tcp",
      maxretries: 0,
      ignore_tls: 0,
      maxredirects: 10,
      accepted_statuscodes_json: '["200-299"]',
      timeout: 0,
      retry_interval: 0,
      push_token: null,
      method: "GET",
    });
    insertRow(db, "monitor_notification", { id: 1, monitor_id: 1, notification_id: 1 });
    insertRow(db, "monitor_notification", { id: 2, monitor_id: 2, notification_id: 2 });
    insertRow(db, "monitor_notification", { id: 3, monitor_id: 4, notification_id: 3 });
    insertRow(db, "monitor_group", { id: 1, monitor_id: 4, group_id: 1 });
  });
}

function createV2Database(): Uint8Array {
  return buildDatabase(true, (db) => {
    insertRow(db, "notification", {
      id: 1,
      name: "Team Telegram",
      config: JSON.stringify({
        type: "telegram",
        telegramBotToken: "v2-telegram-token",
        telegramChatID: "-100999",
        telegramSendSilently: false,
      }),
      active: 1,
    });
    insertRow(db, "monitor", {
      id: 10,
      name: "Example Status",
      active: 1,
      interval: 20,
      url: "http://10.0.0.5/status",
      type: "http",
      maxretries: 0,
      ignore_tls: 0,
      maxredirects: 0,
      accepted_statuscodes_json: '["201"]',
      timeout: 5,
      retry_interval: 0,
      push_token: null,
      method: "head",
    });
    insertRow(db, "monitor", {
      id: 11,
      name: "Watchdog - Example",
      active: 1,
      interval: 60,
      url: null,
      type: "push",
      maxretries: 0,
      ignore_tls: 0,
      maxredirects: 10,
      accepted_statuscodes_json: '["200-299"]',
      timeout: 0,
      retry_interval: 0,
      push_token: "v2-push-token",
      method: "GET",
    });
    insertRow(db, "monitor_notification", { id: 1, monitor_id: 10, notification_id: 1 });
  });
}

function createBackupJson(): string {
  return JSON.stringify({
    version: "1.23.16",
    notificationList: [
      {
        id: 1,
        name: "Backup Telegram",
        config: JSON.stringify({
          type: "telegram",
          telegramBotToken: "backup-telegram-token",
          telegramChatID: "555",
          telegramMessageThreadID: 7,
          telegramSendSilently: true,
          telegramUseTemplate: true,
          telegramTemplate: "custom",
        }),
        active: true,
      },
      {
        id: 2,
        name: "Backup Hook",
        config: JSON.stringify({
          type: "webhook",
          webhookURL: "https://backup-hook.example.test/secret",
        }),
        active: true,
      },
    ],
    monitorList: [
      {
        id: 20,
        name: "Example Site",
        type: "http",
        url: "https://example.test/",
        method: "GET",
        interval: 60,
        timeout: 48,
        maxretries: 2,
        retryInterval: 5,
        ignoreTls: true,
        maxredirects: 10,
        accepted_statuscodes: ["200"],
        pushToken: "backup-leftover-token",
        headers: '{"X-Secret":"backup-header-secret"}',
        basic_auth_user: "bob",
        basic_auth_pass: "backup-pass",
        active: true,
        notificationIDList: { "1": true },
      },
      {
        id: 21,
        name: "Watchdog - Example",
        type: "push",
        interval: 60,
        pushToken: "backup-push-token-one",
        active: true,
        notificationIDList: { "2": true },
      },
      {
        id: 22,
        name: "Watchdog - Example health",
        type: "push",
        interval: 60,
        pushToken: "backup-push-token-two",
        active: true,
      },
      {
        id: 23,
        name: "Keyword Example",
        type: "keyword",
        url: "https://example.test/",
        interval: 60,
        active: true,
      },
    ],
  });
}

function monitorByName(preview: KumaPreview, name: string) {
  const monitor = preview.monitors.find((entry) => entry.name === name);
  assert.ok(monitor, `monitor ${name} not found`);
  return monitor;
}

function assertAllowedCreateFields(body: CreateMonitorRequest): void {
  for (const key of Object.keys(body)) {
    assert.ok(CREATE_FIELDS.has(key), `unexpected create field: ${key}`);
  }
  assert.equal(typeof body.name, "string");
  assert.ok(body.type === "push" || body.type === "pull");
  assert.ok(Number.isSafeInteger(body.interval_seconds));
}

test("v1 database preview: changes, warnings, gaps and secret opt-in", async () => {
  const bytes = createV1Database();
  const preview = await parseKumaDatabase(bytes, options());
  assert.equal(preview.sourceFormat, "kuma-db-v1");
  assert.equal(preview.target, "cloudflare");
  assert.equal(preview.includeSecrets, false);
  assert.equal(preview.summary.total, 5);
  assert.equal(preview.summary.create, 4);
  assert.equal(preview.summary.skip, 1);
  assert.equal(preview.summary.pairs, 1);
  assert.ok(preview.warnings.some((warning) => /history is not imported/i.test(warning)));
  assert.ok(preview.gaps.some((gap) => gap.includes("Home Lab")));

  const api = monitorByName(preview, "Example API");
  assert.equal(api.action, "create");
  assert.equal(api.sourceType, "http");
  assert.ok(api.draft);
  assert.equal(api.draft.type, "pull");
  assert.equal(api.draft.interval_seconds, 60, "interval raised to Cloudflare minimum");
  assert.equal(api.draft.timeout_ms, 8000, "timeout cut to Canary limit");
  assert.equal(api.draft.expected_status, null);
  assert.equal(api.draft.follow_redirects, true);
  assert.equal(api.draft.method, "GET");
  assert.equal(api.draft.notify_type, undefined, "notification omitted without secret opt-in");
  assertAllowedCreateFields(api.draft);
  assert.ok(api.changes.some((change) => change.field === "interval_seconds" && change.from === 20 && change.to === 60));
  assert.ok(api.changes.some((change) => change.field === "timeout_ms" && change.from === 16000 && change.to === 8000));
  assert.ok(api.warnings.some((warning) => warning.includes("ignore_tls")));
  assert.ok(api.gaps.some((gap) => gap.includes("maxretries 1")));
  assert.ok(api.gaps.some((gap) => gap.includes("maxredirects 10")));
  assert.ok(api.gaps.some((gap) => gap.includes("basic auth")));
  assert.ok(api.gaps.some((gap) => gap.includes("headers")));
  assert.ok(api.gaps.some((gap) => gap.includes("Telegram custom template")));
  assert.ok(api.gaps.some((gap) => gap.includes("secrets were not opted in")));
  assert.equal(api.secrets.basicAuth, true);
  assert.equal(api.secrets.headers, true);
  assert.equal(api.secrets.telegramBotToken, true);
  assert.equal(api.secrets.pushToken, false, "leftover push token on an http monitor is ignored");
  assert.equal(api.secrets.values, undefined);

  const watchdog = monitorByName(preview, "Watchdog - Example");
  assert.equal(watchdog.draft?.type, "push");
  assert.equal(watchdog.secrets.pushToken, true);
  assert.ok(watchdog.gaps.some((gap) => gap.includes("push token cannot be kept")));
  assert.ok(watchdog.gaps.some((gap) => gap.includes("Webhook notification") && gap.includes("secrets were not opted in")));
  assert.ok(!("push_token" in (watchdog.draft ?? {})));
  assert.ok(!("url" in (watchdog.draft ?? {})));
  assertAllowedCreateFields(watchdog.draft!);

  const health = monitorByName(preview, "watchdog - example Health");
  assert.equal(health.pairRole, "health");
  assert.equal(watchdog.pairRole, "main");
  assert.equal(preview.pairSuggestions.length, 1);
  const pair = preview.pairSuggestions[0]!;
  assert.equal(pair.mainSourceId, "2");
  assert.equal(pair.healthSourceId, "3");
  assert.equal(pair.subCheckName, "health");
  assert.ok(pair.senderChange.includes("watchdog - example Health"));
  assert.ok(pair.senderChange.includes("check=health"));
  assert.ok(pair.senderChange.includes("status=degraded"));
  assert.ok(pair.senderChange.includes("Watchdog - Example"));

  const router = monitorByName(preview, "Private Router");
  assert.equal(router.draft?.follow_redirects, false);
  assert.equal(router.draft?.method, "GET");
  assert.equal(router.draft?.expected_status, null);
  assert.ok(router.changes.some((change) => change.field === "method" && change.from === "POST" && change.to === "GET"));
  assert.ok(router.changes.some((change) => change.field === "expected_status"));
  assert.ok(router.changes.some((change) => change.field === "timeout_ms" && change.from === 48000 && change.to === 8000));
  assert.ok(router.warnings.some((warning) => warning.includes("192.168.1.10") && warning.includes("Cloudflare")));
  assert.ok(router.gaps.some((gap) => gap.includes("paused")));
  assert.ok(router.gaps.some((gap) => gap.includes("Request body")));
  assert.ok(router.gaps.some((gap) => gap.includes("maxretries 2")));
  assert.ok(router.gaps.some((gap) => gap.includes("Retry interval 30")));
  assert.ok(router.gaps.some((gap) => gap.includes("Home Lab")));
  assert.ok(router.gaps.some((gap) => gap.includes("discord") && gap.includes("not support")));
  assertAllowedCreateFields(router.draft!);

  const tcp = monitorByName(preview, "TCP Example");
  assert.equal(tcp.action, "skip");
  assert.ok(tcp.skipReason?.includes("tcp"));
  assert.equal(tcp.draft, null);

  const serialized = JSON.stringify(preview);
  for (const secret of [
    "telegram-secret-token",
    "secret-header-value",
    "secret-pass",
    "push-token-secret-one",
    "push-token-secret-two",
    "https://hooks.example.test/secret",
    "leftover-token-must-be-ignored",
  ]) {
    assert.ok(!serialized.includes(secret), `secret leaked into preview: ${secret}`);
  }
});

test("v1 database with secrets opted in includes supported secrets only", async () => {
  const preview = await parseKumaDatabase(createV1Database(), options({ includeSecrets: true }));
  const api = monitorByName(preview, "Example API");
  assert.equal(api.draft?.notify_type, "telegram");
  assert.equal(api.draft?.notify_telegram_bot_token, "telegram-secret-token");
  assert.equal(api.draft?.notify_telegram_chat_id, "100200300");
  assert.equal(api.draft?.notify_telegram_thread_id, "42");
  assert.equal(api.draft?.notify_telegram_silent, true);
  assertAllowedCreateFields(api.draft!);
  assert.ok(api.gaps.some((gap) => gap.includes("Telegram custom template")));
  assert.equal(api.secrets.values?.telegramBotToken, "telegram-secret-token");
  assert.deepEqual(api.secrets.values?.basicAuth, { user: "alice", password: "secret-pass" });
  assert.equal(api.secrets.values?.headers, '{"Authorization":"Bearer secret-header-value"}');
  assert.ok(!JSON.stringify(api.draft).includes("secret-header-value"));
  assert.ok(!JSON.stringify(api.draft).includes("secret-pass"));
  assert.ok(!JSON.stringify(api.draft).includes("leftover-token-must-be-ignored"));

  const watchdog = monitorByName(preview, "Watchdog - Example");
  assert.equal(watchdog.draft?.notify_type, "webhook");
  assert.equal(watchdog.draft?.notify_webhook_url, "https://hooks.example.test/secret");
  assert.equal(watchdog.secrets.values?.pushToken, "push-token-secret-one");
  assert.ok(watchdog.gaps.some((gap) => gap.includes("push token cannot be kept")));
  assert.ok(!JSON.stringify(watchdog.draft).includes("push-token-secret-one"));
});

test("v2 database detected, Node target allows private targets and short intervals", async () => {
  const bytes = createV2Database();
  const cloudflare = await parseKumaDatabase(bytes, options());
  assert.equal(cloudflare.sourceFormat, "kuma-db-v2");
  const statusCf = monitorByName(cloudflare, "Example Status");
  assert.equal(statusCf.draft?.interval_seconds, 60);
  assert.equal(statusCf.draft?.method, "HEAD");
  assert.equal(statusCf.draft?.expected_status, 201);
  assert.equal(statusCf.draft?.timeout_ms, 5000);
  assert.ok(statusCf.changes.some((change) => change.field === "interval_seconds"));
  assert.ok(statusCf.warnings.some((warning) => warning.includes("10.0.0.5")));
  assert.ok(statusCf.gaps.some((gap) => gap.includes("Telegram") && gap.includes("secrets were not opted in")));

  const node = await parseKumaDatabase(bytes, options({ target: "node", includeSecrets: true }));
  const statusNode = monitorByName(node, "Example Status");
  assert.equal(statusNode.draft?.interval_seconds, 20);
  assert.ok(!statusNode.changes.some((change) => change.field === "interval_seconds"));
  assert.ok(!statusNode.warnings.some((warning) => warning.includes("10.0.0.5")));
  assert.equal(statusNode.draft?.notify_type, "telegram");
  assert.equal(statusNode.draft?.notify_telegram_bot_token, "v2-telegram-token");
  assert.equal(statusNode.draft?.notify_telegram_chat_id, "-100999");
  assert.equal(statusNode.draft?.notify_telegram_silent, false);
});

test("v1 JSON backup parses, pairs and plans requests", async () => {
  const json = createBackupJson();
  const preview = parseKumaBackupJson(json, options({ target: "node" }));
  assert.equal(preview.sourceFormat, "kuma-backup-v1");
  assert.equal(preview.summary.total, 4);
  assert.equal(preview.summary.create, 3);
  assert.equal(preview.summary.skip, 1);
  assert.equal(preview.summary.pairs, 1);

  const site = monitorByName(preview, "Example Site");
  assert.equal(site.draft?.type, "pull");
  assert.equal(site.draft?.expected_status, 200);
  assert.equal(site.draft?.timeout_ms, 8000);
  assert.equal(site.draft?.follow_redirects, true);
  assert.ok(site.changes.some((change) => change.field === "timeout_ms" && change.from === 48000));
  assert.ok(site.warnings.some((warning) => warning.includes("ignore_tls")));
  assert.ok(site.gaps.some((gap) => gap.includes("maxretries 2")));
  assert.ok(site.gaps.some((gap) => gap.includes("Retry interval 5")));
  assert.ok(site.gaps.some((gap) => gap.includes("Telegram custom template")));
  assert.equal(site.secrets.pushToken, false, "http monitor's leftover push token is ignored");
  assert.ok(!JSON.stringify(preview).includes("backup-push-token-one"));
  assert.ok(!JSON.stringify(preview).includes("backup-header-secret"));
  assert.ok(!JSON.stringify(preview).includes("backup-telegram-token"));
  assert.ok(!JSON.stringify(preview).includes("backup-hook.example.test"));

  const pair = preview.pairSuggestions[0]!;
  assert.equal(pair.mainName, "Watchdog - Example");
  assert.equal(pair.healthName, "Watchdog - Example health");

  const planWithoutJoin = buildCreateRequests(preview);
  assert.equal(planWithoutJoin.requests.length, 3);
  assert.equal(planWithoutJoin.joinedPairs.length, 0);
  assert.ok(planWithoutJoin.skipped.some((entry) => entry.name === "Keyword Example"));

  const planJoined = buildCreateRequests(preview, { joinPairs: true });
  assert.equal(planJoined.requests.length, 2);
  assert.equal(planJoined.joinedPairs.length, 1);
  const joined = planJoined.requests.find((request) => request.joinedPair !== null);
  assert.ok(joined);
  const joinedPair = joined.joinedPair;
  assert.ok(joinedPair);
  assert.deepEqual(joined.sourceIds, ["21", "22"]);
  assert.equal(joined.body.name, "Watchdog - Example");
  assert.ok(joinedPair.senderAction.includes("Watchdog - Example health"));
  assert.ok(joinedPair.senderAction.includes("check=health"));
  assert.ok(joinedPair.senderAction.includes("status=degraded"));
  for (const request of planJoined.requests) assertAllowedCreateFields(request.body);
  for (const secret of ["backup-telegram-token", "backup-hook.example.test", "backup-header-secret", "backup-push-token-one"]) {
    assert.ok(!JSON.stringify(planJoined.requests).includes(secret), `secret leaked into requests: ${secret}`);
  }

  const planJoinedOne = buildCreateRequests(preview, { joinPairs: [pair.id] });
  assert.equal(planJoinedOne.requests.length, 2);
  assert.throws(() => buildCreateRequests(preview, { joinPairs: ["pair-unknown"] }), KumaImportError);

  const withSecrets = parseKumaBackupJson(json, options({ includeSecrets: true }));
  const siteWithSecrets = monitorByName(withSecrets, "Example Site");
  assert.equal(siteWithSecrets.draft?.notify_type, "telegram");
  assert.equal(siteWithSecrets.draft?.notify_telegram_bot_token, "backup-telegram-token");
  assert.equal(siteWithSecrets.draft?.notify_telegram_thread_id, "7");
  const planWithSecrets = buildCreateRequests(withSecrets, { joinPairs: true });
  const siteRequest = planWithSecrets.requests.find((request) => request.body.name === "Example Site");
  assert.ok(siteRequest);
  assert.equal(siteRequest.body.notify_telegram_bot_token, "backup-telegram-token");
  assert.ok(!JSON.stringify(planWithSecrets.requests).includes("backup-leftover-token"));
  assert.ok(!JSON.stringify(planWithSecrets.requests).includes("backup-header-secret"));
  assert.ok(!JSON.stringify(planWithSecrets.requests).includes("backup-pass"));
});

test("auto-detect reads both SQLite bytes and JSON text", async () => {
  const fromDb = await parseKumaImport(createV1Database(), options());
  assert.equal(fromDb.sourceFormat, "kuma-db-v1");
  const fromJson = await parseKumaImport(new TextEncoder().encode(createBackupJson()), options());
  assert.equal(fromJson.sourceFormat, "kuma-backup-v1");
  const fromString = await parseKumaImport(createBackupJson(), options());
  assert.equal(fromString.sourceFormat, "kuma-backup-v1");
});

test("default sql.js loader is used lazily when no loader is injected", async () => {
  const preview = await parseKumaDatabase(createV1Database(), {
    target: "node",
    sqlJsConfig: { wasmBinary },
  });
  assert.equal(preview.summary.total, 5);
});

test("untrusted input gives clear errors instead of crashing or hanging", async () => {
  await assert.rejects(
    () => parseKumaDatabase(new Uint8Array([1, 2, 3]), options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "invalid_file",
  );
  await assert.rejects(
    () => parseKumaDatabase(new Uint8Array(200), options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "invalid_file",
  );
  await assert.rejects(
    () => parseKumaDatabase(createV1Database(), options({ maxDatabaseBytes: 10 })),
    (error: unknown) => error instanceof KumaImportError && error.code === "file_too_large",
  );
  await assert.rejects(
    () => parseKumaImport(new TextEncoder().encode("not a database"), options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "invalid_file",
  );
  await assert.rejects(
    () => Promise.resolve().then(() => parseKumaBackupJson("{not json", options())),
    (error: unknown) => error instanceof KumaImportError && error.code === "invalid_json",
  );
  await assert.rejects(
    () => Promise.resolve().then(() => parseKumaBackupJson("[]", options())),
    (error: unknown) => error instanceof KumaImportError && error.code === "invalid_value",
  );
  await assert.rejects(
    () => Promise.resolve().then(() => parseKumaBackupJson('{"version":"1.23.16"}', options())),
    (error: unknown) => error instanceof KumaImportError && error.code === "missing_table",
  );
  await assert.rejects(
    () => Promise.resolve().then(() => parseKumaBackupJson(createBackupJson(), options({ maxJsonBytes: 10 }))),
    (error: unknown) => error instanceof KumaImportError && error.code === "file_too_large",
  );

  const missingMonitorTable = buildDatabase(false, (db) => {
    db.exec("DROP TABLE monitor");
  });
  await assert.rejects(
    () => parseKumaDatabase(missingMonitorTable, options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "missing_table" && error.message.includes("monitor"),
  );

  const missingColumn = buildDatabase(false, (db) => {
    db.exec("ALTER TABLE monitor DROP COLUMN ignore_tls");
  });
  await assert.rejects(
    () => parseKumaDatabase(missingColumn, options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "missing_column" && error.message.includes("ignore_tls"),
  );

  const wrongType = buildDatabase(false, (db) => {
    insertRow(db, "monitor", { id: 1, name: "Bad Interval", type: "push", interval: "soon" });
  });
  await assert.rejects(
    () => parseKumaDatabase(wrongType, options()),
    (error: unknown) =>
      error instanceof KumaImportError && error.code === "unexpected_type" && error.message.includes("interval"),
  );

  const badConfig = buildDatabase(false, (db) => {
    insertRow(db, "monitor", { id: 1, name: "Bad Config", type: "push", interval: 60 });
    insertRow(db, "notification", { id: 1, name: "Broken", config: "{bad", active: 1 });
    insertRow(db, "monitor_notification", { id: 1, monitor_id: 1, notification_id: 1 });
  });
  await assert.rejects(
    () => parseKumaDatabase(badConfig, options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "invalid_json" && error.message.includes("config"),
  );

  const corruptSqlite = new Uint8Array(100);
  const header = [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00];
  corruptSqlite.set(header, 0);
  await assert.rejects(
    () => parseKumaDatabase(corruptSqlite, options()),
    (error: unknown) => error instanceof KumaImportError && (error.code === "invalid_database" || error.code === "missing_table"),
  );
});

test("ambiguous health pairs are not suggested", async () => {
  const db = buildDatabase(false, (db) => {
    insertRow(db, "monitor", { id: 1, name: "Watchdog - Example", type: "push", interval: 60 });
    insertRow(db, "monitor", { id: 2, name: "watchdog - example", type: "push", interval: 60 });
    insertRow(db, "monitor", { id: 3, name: "Watchdog - Example Health", type: "push", interval: 60 });
  });
  const preview = await parseKumaDatabase(db, options());
  assert.equal(preview.pairSuggestions.length, 0);
  assert.ok(preview.warnings.some((warning) => warning.includes("no pair was suggested")));
});
