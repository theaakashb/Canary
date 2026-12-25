import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { Hono } from "hono";
import { createPushRoutes } from "../src/push/routes.ts";
import { createSqliteBackend, getAlerts, getMonitor, insertMonitor, type TestBackend } from "./helpers/backends.ts";
import initSqlJs from "sql.js";
import {
  buildCreateRequests,
  KUMA_SHRINK_GUIDANCE,
  KumaImportError,
  MAX_DATABASE_BYTES,
  readKumaSnapshot,
  type CreateMonitorRequest,
  type KumaImportOptions,
  type KumaPreview,
  type SqlJsStatic,
} from "../src/import/kuma.ts";
import { parseKumaBackupJson, parseKumaImport } from "./helpers/kuma.ts";

let SQL: SqlJsStatic;
let wasmBinary: Uint8Array;

const CREATE_FIELDS = new Set([
  "request_headers",
  "failures_for_down",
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
  "ignore_tls",
  "push_limit_per_hour",
  "notify_type",
  "notify_webhook_url",
  "notify_telegram_bot_token",
  "notify_telegram_chat_id",
  "notify_telegram_thread_id",
  "notify_telegram_silent",
  "push_token",
]);

/**
 * The full `monitor` table layout of Uptime Kuma 1.23.16 (the consolidated
 * schema v2's knex_init_db.js also starts from), with invented data only.
 */
const V1_MONITOR_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["id", "INTEGER PRIMARY KEY AUTOINCREMENT"],
  ["name", "VARCHAR(150)"],
  ["active", "BOOLEAN NOT NULL DEFAULT 1"],
  ["user_id", "INTEGER"],
  ["interval", "INTEGER NOT NULL DEFAULT 20"],
  ["url", "TEXT"],
  ["type", "VARCHAR(20)"],
  ["weight", "INTEGER DEFAULT 2000"],
  ["hostname", "VARCHAR(255)"],
  ["port", "INTEGER"],
  ["created_date", "TIMESTAMP"],
  ["keyword", "VARCHAR(255)"],
  ["maxretries", "INTEGER NOT NULL DEFAULT 0"],
  ["ignore_tls", "BOOLEAN default 0 not null"],
  ["upside_down", "BOOLEAN default 0 not null"],
  ["maxredirects", "INTEGER default 10 not null"],
  ["accepted_statuscodes_json", "TEXT default '[\"200-299\"]' not null"],
  ["dns_resolve_type", "VARCHAR(5)"],
  ["dns_resolve_server", "VARCHAR(255)"],
  ["dns_last_result", "VARCHAR(255)"],
  ["retry_interval", "INTEGER default 0 not null"],
  ["push_token", "VARCHAR(32) DEFAULT NULL"],
  ["method", "TEXT default 'GET' not null"],
  ["body", "TEXT default null"],
  ["headers", "TEXT default null"],
  ["basic_auth_user", "TEXT default null"],
  ["basic_auth_pass", "TEXT default null"],
  ["docker_host", "INTEGER"],
  ["docker_container", "VARCHAR(255)"],
  ["proxy_id", "INTEGER"],
  ["expiry_notification", "BOOLEAN default 1"],
  ["mqtt_topic", "TEXT"],
  ["mqtt_success_message", "VARCHAR(255)"],
  ["mqtt_username", "VARCHAR(255)"],
  ["mqtt_password", "VARCHAR(255)"],
  ["database_connection_string", "VARCHAR(2000)"],
  ["database_query", "TEXT"],
  ["auth_method", "VARCHAR(250)"],
  ["auth_domain", "TEXT"],
  ["auth_workstation", "TEXT"],
  ["grpc_url", "VARCHAR(255)"],
  ["grpc_protobuf", "TEXT"],
  ["grpc_body", "TEXT"],
  ["grpc_metadata", "TEXT"],
  ["grpc_method", "VARCHAR(255)"],
  ["grpc_service_name", "VARCHAR(255)"],
  ["grpc_enable_tls", "BOOLEAN default 0 not null"],
  ["radius_username", "VARCHAR(255)"],
  ["radius_password", "VARCHAR(255)"],
  ["radius_calling_station_id", "VARCHAR(50)"],
  ["radius_called_station_id", "VARCHAR(50)"],
  ["radius_secret", "VARCHAR(255)"],
  ["resend_interval", "INTEGER default 0 not null"],
  ["packet_size", "INTEGER default 56 not null"],
  ["game", "VARCHAR(255)"],
  ["http_body_encoding", "VARCHAR(25)"],
  ["description", "TEXT"],
  ["tls_ca", "TEXT default null"],
  ["tls_cert", "TEXT default null"],
  ["tls_key", "TEXT default null"],
  ["parent", "INTEGER default null"],
  ["invert_keyword", "BOOLEAN default 0 not null"],
  ["json_path", "TEXT"],
  ["expected_value", "TEXT"],
  ["kafka_producer_topic", "VARCHAR(255)"],
  ["kafka_producer_brokers", "TEXT"],
  ["kafka_producer_ssl", "BOOLEAN default 0 not null"],
  ["kafka_producer_allow_auto_topic_creation", "BOOLEAN default 0 not null"],
  ["kafka_producer_sasl_options", "TEXT"],
  ["kafka_producer_message", "TEXT"],
  ["oauth_client_id", "TEXT default null"],
  ["oauth_client_secret", "TEXT default null"],
  ["oauth_token_url", "TEXT default null"],
  ["oauth_scopes", "TEXT default null"],
  ["oauth_auth_method", "TEXT default null"],
  ["timeout", "DOUBLE default 0 not null"],
  ["gamedig_given_port_only", "BOOLEAN default 1 not null"],
];

/** Columns Uptime Kuma 2.2.0's knex migrations add to `monitor`. */
const V2_MONITOR_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["mqtt_check_type", "VARCHAR(255)"],
  ["remote_browser", "INTEGER"],
  ["snmp_oid", "TEXT"],
  ["snmp_version", "VARCHAR(20)"],
  ["json_path_operator", "VARCHAR(20)"],
  ["cache_bust", "BOOLEAN default 0 not null"],
  ["conditions", "TEXT"],
  ["rabbitmq_nodes", "TEXT"],
  ["rabbitmq_username", "VARCHAR(255)"],
  ["rabbitmq_password", "VARCHAR(255)"],
  ["smtp_security", "VARCHAR(10)"],
  ["ws_ignore_sec_websocket_accept_header", "BOOLEAN default 0 not null"],
  ["ws_subprotocol", "VARCHAR(255)"],
  ["ping_count", "INTEGER default 3 not null"],
  ["ping_numeric", "BOOLEAN default 0 not null"],
  ["ping_per_request_timeout", "INTEGER default 5000 not null"],
  ["ip_family", "VARCHAR(10)"],
  ["manual_status", "VARCHAR(10)"],
  ["oauth_audience", "TEXT default null"],
  ["mqtt_websocket_path", "VARCHAR(255)"],
  ["domain_expiry_notification", "BOOLEAN default 0"],
  ["save_response", "BOOLEAN default 0 not null"],
  ["save_error_response", "BOOLEAN default 0 not null"],
  ["response_max_length", "INTEGER default 5000 not null"],
  ["system_service_name", "VARCHAR(255)"],
  ["subtype", "VARCHAR(255)"],
  ["location", "VARCHAR(255)"],
  ["protocol", "VARCHAR(255)"],
  ["snmp_v3_username", "VARCHAR(255)"],
  ["expected_tls_alert", "VARCHAR(255)"],
  ["retry_only_on_status_code_failure", "BOOLEAN default 0 not null"],
  ["screenshot_delay", "INTEGER default 0 not null"],
];

type ExecDb = { exec: (sql: string, params?: unknown[]) => unknown };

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

function schemaSql(v2: boolean): string {
  const columns = [...V1_MONITOR_COLUMNS, ...(v2 ? V2_MONITOR_EXTRA_COLUMNS : [])]
    .map(([name, type]) => `  ${name} ${type}`)
    .join(",\n");
  return `
    CREATE TABLE monitor (${columns});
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

function insertRow(db: ExecDb, table: string, values: Record<string, unknown>): void {
  const columns = Object.keys(values);
  const placeholders = columns.map(() => "?").join(", ");
  const quotedTable = table === "group" ? '"group"' : table;
  db.exec(
    `INSERT INTO ${quotedTable} (${columns.join(", ")}) VALUES (${placeholders})`,
    columns.map((column) => values[column] as never),
  );
}

function buildDatabase(v2: boolean, populate: (db: ExecDb) => void): Uint8Array {
  const db = new SQL.Database();
  db.exec(schemaSql(v2));
  populate(db as unknown as ExecDb);
  const bytes = (db as unknown as { export(): Uint8Array }).export();
  db.close();
  return bytes;
}

/** A push or http monitor row with only the columns the test cares about. */
function monitorRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Example Monitor",
    type: "push",
    interval: 60,
    expiry_notification: 0,
    ...overrides,
  };
}

function telegramNotification(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: `Telegram ${id}`,
    config: JSON.stringify({
      type: "telegram",
      telegramBotToken: `telegram-secret-token-${id}`,
      telegramChatID: "100200300",
      telegramSendSilently: true,
      ...overrides,
    }),
    active: 1,
  };
}

function createV1Database(): Uint8Array {
  return buildDatabase(false, (db) => {
    insertRow(db, "notification", telegramNotification(1, { telegramMessageThreadID: "42", telegramUseTemplate: true, telegramTemplate: "{{ msg }}" }));
    insertRow(db, "notification", {
      id: 2,
      name: "Hook",
      config: JSON.stringify({ type: "webhook", webhookURL: "https://hooks.example.test/secret", httpMethod: "post" }),
      active: 1,
    });
    insertRow(db, "notification", {
      id: 3,
      name: "Chat",
      config: JSON.stringify({ type: "slack", slackwebhookURL: "https://slack.example.test/secret" }),
      active: 1,
    });
    insertRow(db, "group", { id: 1, name: "Home Lab" });
    insertRow(db, "monitor", monitorRow({
      id: 1,
      name: "Example API",
      type: "http",
      interval: 20,
      url: "https://api.example.test/health",
      maxretries: 1,
      ignore_tls: 1,
      timeout: 16,
      push_token: "leftover-token-must-be-ignored",
      headers: '{"Authorization":"Bearer secret-header-value"}',
      auth_method: "basic",
      basic_auth_user: "alice",
      basic_auth_pass: "secret-pass",
    }));
    insertRow(db, "monitor", monitorRow({
      id: 2,
      name: "Watchdog - Example",
      push_token: "push-token-secret-one",
    }));
    insertRow(db, "monitor", monitorRow({
      id: 3,
      name: "watchdog - example Health",
      interval: 30,
      push_token: "push-token-secret-two",
    }));
    insertRow(db, "monitor", monitorRow({
      id: 4,
      name: "Private Router",
      type: "http",
      active: 0,
      url: "http://192.168.1.10/status",
      maxretries: 2,
      maxredirects: 0,
      accepted_statuscodes_json: '["200","204"]',
      timeout: 48,
      retry_interval: 30,
      method: "POST",
      body: '{"ping":true}',
    }));
    insertRow(db, "monitor", monitorRow({ id: 5, name: "TCP Example", type: "tcp" }));
    insertRow(db, "monitor_notification", { id: 1, monitor_id: 1, notification_id: 1 });
    insertRow(db, "monitor_notification", { id: 2, monitor_id: 2, notification_id: 2 });
    insertRow(db, "monitor_notification", { id: 3, monitor_id: 4, notification_id: 3 });
    insertRow(db, "monitor_group", { id: 1, monitor_id: 4, group_id: 1 });
  });
}

function createV2Database(): Uint8Array {
  return buildDatabase(true, (db) => {
    insertRow(db, "notification", telegramNotification(1, { telegramBotToken: "v2-telegram-token", telegramChatID: "-100999", telegramSendSilently: false }));
    insertRow(db, "monitor", monitorRow({
      id: 10,
      name: "Example Status",
      type: "http",
      interval: 20,
      url: "http://10.0.0.5/status",
      maxredirects: 0,
      accepted_statuscodes_json: '["201"]',
      timeout: 5,
      method: "head",
    }));
    insertRow(db, "monitor", monitorRow({ id: 11, name: "Watchdog - Example", push_token: "v2-push-token" }));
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
        config: JSON.stringify({ type: "webhook", webhookURL: "https://backup-hook.example.test/secret" }),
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
  const preview = await parseKumaImport(createV1Database(), options());
  assert.equal(preview.sourceFormat, "kuma-db-v1");
  assert.equal(preview.summary.total, 5);
  assert.equal(preview.summary.create, 4);
  assert.equal(preview.summary.skip, 1);
  assert.equal(preview.summary.pairs, 1);
  assert.ok(preview.warnings.some((warning) => /history is not imported/i.test(warning)));
  assert.ok(preview.gaps.some((gap) => gap.includes("Home Lab")));

  const api = monitorByName(preview, "Example API");
  assert.equal(api.action, "create");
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
  assert.equal("failures_for_down" in api.draft, false, "1 retry is 2 failed checks, the default");
  assert.ok(api.gaps.some((gap) => gap.includes("maxredirects 10")));
  assert.ok(api.gaps.some((gap) => gap.includes("basic auth")));
  assert.ok(api.gaps.some((gap) => gap.includes("headers")));
  assert.ok(api.gaps.some((gap) => gap.includes("Telegram custom template")));
  assert.ok(api.gaps.some((gap) => gap.includes("secrets were not opted in")));
  assert.equal(api.secrets.basicAuth, true);
  assert.equal(api.secrets.headers, true);
  assert.equal(api.secrets.telegramBotToken, true);
  assert.equal(api.secrets.pushToken, false, "leftover push token on an http monitor is ignored");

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
  assert.equal(pair.subCheckTtlSeconds, 60, "twice the health monitor's 30 s interval");
  assert.ok(pair.senderChange.includes("watchdog - example Health"));
  assert.ok(pair.senderChange.includes("check=health&status=up&ttl=60"));
  assert.ok(pair.senderChange.includes("check=health&status=degraded&ttl=60"));
  assert.ok(pair.senderChange.includes("never expires"));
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
  assert.equal(router.paused, true, "own active flag is 0");
  assert.ok(router.gaps.some((gap) => gap.includes("paused")));
  assert.ok(router.gaps.some((gap) => gap.includes("Request body")));
  assert.equal(router.draft?.failures_for_down, 3);
  assert.ok(router.gaps.some((gap) => gap.includes("Retry interval 30")));
  assert.ok(router.gaps.some((gap) => gap.includes("Home Lab")));
  assert.ok(router.gaps.some((gap) => gap.includes("slack") && gap.includes("not support")));
  assertAllowedCreateFields(router.draft!);

  const tcp = monitorByName(preview, "TCP Example");
  assert.equal(tcp.action, "skip");
  assert.ok(tcp.skipReason?.includes("tcp"));
  assert.equal(tcp.draft, null);

  const plan = buildCreateRequests(preview);
  assert.equal(plan.requests.length, 4);
  assert.equal(plan.requests.find((request) => request.body.name === "Private Router")?.paused, true);
  assert.equal(plan.requests.find((request) => request.body.name === "Example API")?.paused, false);

  const serialized = JSON.stringify(preview);
  for (const secret of [
    "telegram-secret-token-1",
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
  const preview = await parseKumaImport(createV1Database(), options({ includeSecrets: true }));
  const api = monitorByName(preview, "Example API");
  assert.equal(api.draft?.notify_type, "telegram");
  assert.equal(api.draft?.notify_telegram_bot_token, "telegram-secret-token-1");
  assert.equal(api.draft?.notify_telegram_chat_id, "100200300");
  assert.equal(api.draft?.notify_telegram_thread_id, "42");
  assert.equal(api.draft?.notify_telegram_silent, true);
  assertAllowedCreateFields(api.draft!);
  assert.ok(api.gaps.some((gap) => gap.includes("Telegram custom template")));
  assert.equal(api.secrets.basicAuth, true);
  assert.equal(api.secrets.headers, true);
  // Uptime Kuma sends the Authorization header instead of the login, so only the header comes over.
  assert.deepEqual(api.draft?.request_headers, [{ name: "Authorization", value: "Bearer secret-header-value" }]);
  for (const refused of ["secret-pass", "leftover-token-must-be-ignored"]) {
    assert.ok(!JSON.stringify(preview).includes(refused), `refused secret in the preview: ${refused}`);
  }

  const watchdog = monitorByName(preview, "Watchdog - Example");
  assert.equal(watchdog.draft?.notify_type, "webhook");
  assert.equal(watchdog.draft?.notify_webhook_url, "https://hooks.example.test/secret");
  assert.equal(watchdog.draft?.push_token, "push-token-secret-one", "the old token is kept when opted in");
  assert.ok(!watchdog.gaps.some((gap) => gap.includes("push token cannot be kept")));
  assertAllowedCreateFields(watchdog.draft!);

  const sent = buildCreateRequests(preview).requests;
  for (const [name, secret] of [
    ["Example API", "telegram-secret-token-1"],
    ["Watchdog - Example", "https://hooks.example.test/secret"],
    ["Watchdog - Example", "push-token-secret-one"],
    ["watchdog - example Health", "push-token-secret-two"],
  ] as const) {
    assert.deepEqual(sent.filter((r) => JSON.stringify(r.body).includes(secret)).map((r) => r.body.name), [name], secret);
    // The draft is the only place in the preview that holds it.
    assert.ok(!JSON.stringify({ ...preview, monitors: preview.monitors.map((m) => ({ ...m, draft: null })) }).includes(secret), secret);
  }
});

test("an opted-in login and headers reach the request", async () => {
  const bytes = buildDatabase(false, (db) => {
    const site = { type: "http", url: "https://api.example.test/" };
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Login", ...site, auth_method: "basic", basic_auth_user: "alice", basic_auth_pass: "secret-pass" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Headers", ...site, headers: '{"Authorization":"Bearer secret-header-value"}' }));
  });
  const [login, headers] = buildCreateRequests(await parseKumaImport(bytes, options({ includeSecrets: true }))).requests.map((r) => r.body);
  assert.deepEqual(login?.basic_auth, { username: "alice", password: "secret-pass" });
  assert.equal(login?.request_headers, undefined);
  assert.deepEqual(headers?.request_headers, [{ name: "Authorization", value: "Bearer secret-header-value" }]);
  assert.equal(headers?.basic_auth, undefined);
});

test("an old push token that Canary cannot accept is replaced and reported", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Bad Token", push_token: "bad token!" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Short Token", push_token: "short" }));
  });
  const preview = await parseKumaImport(bytes, options({ includeSecrets: true }));
  for (const [name, token] of [
    ["Watchdog - Bad Token", "bad token!"],
    ["Watchdog - Short Token", "short"],
  ] as [string, string][]) {
    const monitor = monitorByName(preview, name);
    assert.equal(monitor.secrets.pushToken, true);
    assert.ok(!JSON.stringify(preview).includes(token), "a refused token is not in the preview");
    assert.ok(monitor.gaps.some((gap) => gap.includes("push token cannot be kept")));
    assert.ok(!("push_token" in (monitor.draft ?? {})));
  }
});

test("v2 database detected, Node target allows private targets and short intervals", async () => {
  const bytes = createV2Database();
  const cloudflare = await parseKumaImport(bytes, options());
  assert.equal(cloudflare.sourceFormat, "kuma-db-v2");
  const statusCf = monitorByName(cloudflare, "Example Status");
  assert.equal(statusCf.draft?.interval_seconds, 60);
  assert.equal(statusCf.draft?.method, "HEAD");
  assert.equal(statusCf.draft?.expected_status, 201);
  assert.equal(statusCf.draft?.timeout_ms, 5000);
  assert.ok(statusCf.changes.some((change) => change.field === "interval_seconds"));
  assert.ok(statusCf.warnings.some((warning) => warning.includes("10.0.0.5")));
  assert.ok(statusCf.gaps.some((gap) => gap.includes("Telegram") && gap.includes("secrets were not opted in")));

  const node = await parseKumaImport(bytes, options({ target: "node", includeSecrets: true }));
  const statusNode = monitorByName(node, "Example Status");
  assert.equal(statusNode.draft?.interval_seconds, 20);
  assert.ok(!statusNode.changes.some((change) => change.field === "interval_seconds"));
  assert.ok(!statusNode.warnings.some((warning) => warning.includes("10.0.0.5")));
  assert.equal(statusNode.draft?.notify_type, "telegram");
  assert.equal(statusNode.draft?.notify_telegram_bot_token, "v2-telegram-token");
  assert.equal(statusNode.draft?.notify_telegram_chat_id, "-100999");
  assert.equal(statusNode.draft?.notify_telegram_silent, false);
});

test("one unreadable monitor skips only that monitor (finding 1)", async () => {
  const bytes = buildDatabase(true, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Good Http", type: "http", url: "https://good.example.test/", interval: 60 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Good Push", push_token: "token-two" }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Socket Watch", type: "websocket-upgrade", accepted_statuscodes_json: '["1000"]' }));
    insertRow(db, "monitor", monitorRow({ id: 4, name: "High Code", type: "http", url: "https://high.example.test/", accepted_statuscodes_json: '["999"]' }));
    insertRow(db, "monitor", monitorRow({ id: 5, name: "Dns Watch", type: "dns", headers: "not json at all" }));
    insertRow(db, "monitor", monitorRow({ id: 6, name: "Broken Interval", type: "push", interval: "soon" }));
    insertRow(db, "notification", { id: 9, name: "Unused Broken", config: "{bad", active: 1 });
  });
  const preview = await parseKumaImport(bytes, options());
  assert.equal(preview.summary.create, 2);
  assert.equal(preview.summary.skip, 4);
  const socket = monitorByName(preview, "Socket Watch");
  assert.equal(socket.action, "skip");
  assert.ok(socket.skipReason?.includes("websocket-upgrade"), "type is checked before its fields");
  const high = monitorByName(preview, "High Code");
  assert.equal(high.action, "skip");
  assert.ok(high.skipReason?.includes("accepted status codes"));
  const dns = monitorByName(preview, "Dns Watch");
  assert.ok(dns.skipReason?.includes("dns"), "bad headers on a DNS monitor do not stop the import");
  const broken = monitorByName(preview, "Broken Interval");
  assert.ok(broken.skipReason?.includes("Interval"));
  assert.equal(monitorByName(preview, "Good Http").action, "create");
  assert.equal(monitorByName(preview, "Good Push").action, "create");
});

test("URL credentials and query values are secrets (finding 2)", async () => {
  const url = "https://alice:hunter2@example.test/path?api_key=sekrit&x=1";
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Cred Url", type: "http", url, interval: 60 }));
  });

  const plain = await parseKumaImport(bytes, options());
  const monitor = monitorByName(plain, "Cred Url");
  assert.equal(monitor.secrets.urlCredentials, true);
  assert.equal(monitor.secrets.urlQuery, true);
  assert.equal(monitor.draft?.url, "https://example.test/path", "credentials and query stripped by default");
  assert.ok(monitor.changes.some((change) => change.field === "url" && change.to === "https://example.test/path"));
  assert.ok(monitor.warnings.some((warning) => warning.includes("username and password")));
  assert.ok(monitor.gaps.some((gap) => gap.includes("URL credentials")));
  const serialized = JSON.stringify(plain) + JSON.stringify(buildCreateRequests(plain));
  assert.ok(!serialized.includes("hunter2"), "URL password leaked");
  assert.ok(!serialized.includes("sekrit"), "query value leaked");

  const optedIn = await parseKumaImport(bytes, options({ includeSecrets: true }));
  const monitorIn = monitorByName(optedIn, "Cred Url");
  assert.equal(monitorIn.draft?.url, "https://example.test/path?api_key=sekrit&x=1", "query kept on opt-in");
  assert.ok(!monitorIn.draft?.url.includes("alice:"), "credentials are never sent: fetch rejects them");
  assert.ok(monitorIn.warnings.some((warning) => warning.includes("username and password")));
  assert.ok(!JSON.stringify(optedIn).includes("hunter2"), "a password that is not imported is not in the preview");
  const requestText = JSON.stringify(buildCreateRequests(optedIn));
  assert.ok(requestText.includes("sekrit"));
  assert.ok(!requestText.includes("hunter2"));
});

test("error messages never quote file content (finding 2)", async () => {
  let message = "";
  try {
    parseKumaBackupJson('{"monitorList": [{"th_pass": hunter2pw', options());
  } catch (error) {
    message = error instanceof KumaImportError ? error.message : String(error);
  }
  assert.ok(message.length > 0);
  assert.ok(!message.includes("hunter2pw"), `error quotes file content: ${message}`);

  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Linked", push_token: "tok" }));
    insertRow(db, "notification", { id: 1, name: "Broken", config: '{"password": oops', active: 1 });
    insertRow(db, "monitor_notification", { id: 1, monitor_id: 1, notification_id: 1 });
  });
  const preview = await parseKumaImport(bytes, options());
  const monitor = monitorByName(preview, "Linked");
  assert.ok(monitor.gaps.some((gap) => gap.includes("could not be read") && gap.includes("not valid JSON")));
  assert.ok(!JSON.stringify(preview).includes("oops"));
});

test("settings that change the result are listed or skipped (finding 3)", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Inverted Http", type: "http", url: "https://flip.example.test/", upside_down: 1 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Inverted Push", upside_down: 1 }));
    insertRow(db, "monitor", monitorRow({
      id: 3,
      name: "Ntlm Watch",
      type: "http",
      url: "https://ntlm.example.test/",
      auth_method: "ntlm",
      basic_auth_user: "alice",
      basic_auth_pass: "ntlm-pass",
    }));
    insertRow(db, "monitor", monitorRow({
      id: 4,
      name: "Oauth Watch",
      type: "http",
      url: "https://oauth.example.test/",
      auth_method: "oauth2-cc",
      oauth_client_secret: "oauth-secret-value",
    }));
    insertRow(db, "monitor", monitorRow({
      id: 5,
      name: "Mtls Watch",
      type: "http",
      url: "https://mtls.example.test/",
      auth_method: "mtls",
      tls_cert: "client-cert-data",
      tls_key: "client-key-data",
    }));
    insertRow(db, "monitor", monitorRow({
      id: 6,
      name: "Proxied Watch",
      type: "http",
      url: "https://proxied.example.test/",
      proxy_id: 3,
      expiry_notification: 1,
      resend_interval: 300,
      tls_ca: "ca-data",
    }));
  });
  const preview = await parseKumaImport(bytes, options());
  assert.equal(monitorByName(preview, "Inverted Http").skipReason?.includes("upside_down"), true);
  assert.equal(monitorByName(preview, "Inverted Push").skipReason?.includes("upside_down"), true);

  const ntlm = monitorByName(preview, "Ntlm Watch");
  assert.ok(ntlm.gaps.some((gap) => gap.includes("NTLM")), "NTLM is named, not reported as basic auth");
  assert.ok(!ntlm.gaps.some((gap) => gap.includes("HTTP basic auth")));
  assert.equal(ntlm.secrets.basicAuth, true);
  assert.ok(!JSON.stringify(preview).includes("ntlm-pass"));

  const oauth = monitorByName(preview, "Oauth Watch");
  assert.ok(oauth.gaps.some((gap) => gap.includes("OAuth2 client-credentials")));
  assert.equal(oauth.secrets.oauthClientSecret, true);
  assert.ok(!JSON.stringify(preview).includes("oauth-secret-value"));
  const oauthIn = await parseKumaImport(bytes, options({ includeSecrets: true }));
  assert.equal(monitorByName(oauthIn, "Oauth Watch").secrets.oauthClientSecret, true);
  for (const secret of ["oauth-secret-value", "ntlm-pass", "client-cert-data", "client-key-data"]) {
    assert.ok(!JSON.stringify([oauthIn, buildCreateRequests(oauthIn)]).includes(secret), `a secret Canary cannot use is kept: ${secret}`);
  }

  const mtls = monitorByName(preview, "Mtls Watch");
  assert.ok(mtls.gaps.some((gap) => gap.includes("Mutual TLS")));
  assert.equal(mtls.secrets.clientCertificate, true);
  assert.ok(!JSON.stringify(preview).includes("client-key-data"));

  const proxied = monitorByName(preview, "Proxied Watch");
  assert.ok(proxied.gaps.some((gap) => gap.includes("Proxy (proxy_id)")));
  assert.ok(proxied.gaps.some((gap) => gap.includes("Certificate expiry alerts")));
  // Docker/Node watches this certificate itself, so there nothing is lost.
  const onNode = monitorByName(await parseKumaImport(bytes, options({ target: "node" })), "Proxied Watch");
  assert.ok(!onNode.gaps.some((gap) => gap.includes("Certificate expiry alerts")));
  assert.ok(proxied.gaps.some((gap) => gap.includes("every 300 consecutive down checks")));
  assert.ok(proxied.gaps.some((gap) => gap.includes("tls_ca")));
});

test("v2-only result-changing columns are listed by name (finding 3)", async () => {
  const bytes = buildDatabase(true, (db) => {
    insertRow(db, "monitor", monitorRow({
      id: 1,
      name: "V2 Extras",
      type: "http",
      url: "https://extras.example.test/",
      conditions: "[{\"type\":\"jsonata\"}]",
      cache_bust: 1,
      ip_family: "ipv4",
      retry_only_on_status_code_failure: 1,
      remote_browser: 2,
      domain_expiry_notification: 1,
    }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Plain V2", type: "http", url: "https://plain.example.test/" }));
  });
  const preview = await parseKumaImport(bytes, options());
  const extras = monitorByName(preview, "V2 Extras");
  for (const column of ["conditions", "cache_bust", "ip_family", "retry_only_on_status_code_failure", "remote_browser", "domain_expiry_notification"]) {
    assert.ok(extras.gaps.some((gap) => gap.includes(column)), `missing gap for ${column}`);
  }
  const plain = monitorByName(preview, "Plain V2");
  for (const column of ["conditions", "cache_bust", "ip_family", "remote_browser"]) {
    assert.ok(!plain.gaps.some((gap) => gap.includes(column)), `unexpected gap for ${column}`);
  }
});

test("joining a pair keeps or lists the Health half's settings (finding 4)", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "notification", telegramNotification(1, { telegramBotToken: "health-telegram-token" }));
    insertRow(db, "notification", {
      id: 2,
      name: "Main Hook",
      config: JSON.stringify({ type: "webhook", webhookURL: "https://main-hook.example.test/secret" }),
      active: 1,
    });
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Solo", push_token: "solo-token" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Solo Health", interval: 30, push_token: "solo-health-token" }));
    insertRow(db, "monitor_notification", { id: 1, monitor_id: 2, notification_id: 1 });
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Watchdog - Pair", push_token: "pair-token" }));
    insertRow(db, "monitor", monitorRow({ id: 4, name: "Watchdog - Pair Health", interval: 45, push_token: "pair-health-token" }));
    insertRow(db, "monitor_notification", { id: 2, monitor_id: 3, notification_id: 2 });
    insertRow(db, "monitor_notification", { id: 3, monitor_id: 4, notification_id: 1 });
  });

  const solo = await parseKumaImport(bytes, options({ includeSecrets: true }));
  const soloPlan = buildCreateRequests(solo, { joinPairs: true });
  const soloJoined = soloPlan.requests.find((request) => request.joinedPair !== null);
  assert.ok(soloJoined, "solo pair joined");
  assert.equal(soloJoined.body.push_token, "solo-token", "the main half's token is kept");
  assert.equal(soloJoined.body.notify_type, "telegram", "notification kept from the Health half");
  assert.equal(soloJoined.body.notify_telegram_bot_token, "health-telegram-token");
  assert.ok(soloJoined.joinedPair?.notificationAction?.includes("kept from"));
  assert.equal(soloJoined.joinedPair?.subCheckTtlSeconds, 60);
  assert.ok(soloJoined.joinedPair?.senderAction.includes("ttl=60"));
  assert.ok(soloJoined.joinedPair?.senderAction.includes("never expires"));
  assert.ok(soloJoined.joinedPair?.droppedFromHealth.some((gap) => gap.includes("push token cannot be kept")));
  assert.equal(soloJoined.paused, false);
  assert.equal(soloJoined.joinedPair?.pausedFrom, null);

  const pair = await parseKumaImport(bytes, options({ includeSecrets: true }));
  const pairPlan = buildCreateRequests(pair, { joinPairs: true });
  const pairJoined = pairPlan.requests.find((request) => request.joinedPair?.mainName === "Watchdog - Pair");
  assert.ok(pairJoined);
  assert.equal(pairJoined.body.notify_type, "webhook", "the main half's notification wins");
  assert.equal(pairJoined.body.notify_webhook_url, "https://main-hook.example.test/secret");
  assert.ok(pairJoined.joinedPair?.notificationAction?.includes("dropped"));
  assert.ok(pairJoined.joinedPair?.droppedFromHealth.some((gap) => gap.includes("push token cannot be kept")));
  assert.equal(pairJoined.joinedPair?.subCheckTtlSeconds, 90, "twice the health half's 45 s interval");

  const pausedBytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Napping" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Napping Health", active: 0 }));
  });
  const pausedPreview = await parseKumaImport(pausedBytes, options());
  const pausedPlan = buildCreateRequests(pausedPreview, { joinPairs: true });
  const pausedJoined = pausedPlan.requests.find((request) => request.joinedPair !== null);
  assert.ok(pausedJoined);
  assert.equal(pausedJoined.paused, false, "a paused Health half must not pause the live main monitor");
  assert.equal(pausedJoined.joinedPair?.pausedFrom, "health");
  assert.equal(pausedJoined.joinedPair?.healthPaused, true);
  assert.ok(
    pausedJoined.joinedPair?.droppedFromHealth.includes(
      'Health half paused: the joined monitor follows "Watchdog - Napping" and is not paused.',
    ),
  );
  assert.ok(
    !pausedJoined.joinedPair?.droppedFromHealth.some((gap) => gap.includes("creates it and pauses it")),
    "the Health half is not created, so its own pause line does not apply",
  );
  assert.ok(pausedJoined.joinedPair?.senderAction.includes("no active sub-check is suggested"));
  assert.ok(!pausedJoined.joinedPair?.senderAction.startsWith("Sender for"));
});

test("a paused group pauses its children in a database, like a backup", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Sleeping Group", type: "group", active: 0 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Child In Group", type: "http", url: "https://child.example.test/", parent: 1 }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Awake Group", type: "group", active: 1 }));
    insertRow(db, "monitor", monitorRow({ id: 4, name: "Child Awake", type: "http", url: "https://awake.example.test/", parent: 3 }));
  });
  const preview = await parseKumaImport(bytes, options());
  assert.equal(monitorByName(preview, "Child In Group").paused, true);
  assert.equal(monitorByName(preview, "Child Awake").paused, false);
  assert.ok(monitorByName(preview, "Child In Group").gaps.some((gap) => gap.includes("Monitor group membership is not imported")));
  const plan = buildCreateRequests(preview);
  assert.equal(plan.requests.find((request) => request.body.name === "Child In Group")?.paused, true);

  const backup = parseKumaBackupJson(
    JSON.stringify({
      version: "1.23.16",
      monitorList: [
        { id: 1, name: "Backup Child", type: "http", url: "https://backup.example.test/", interval: 60, active: false, parent: 7 },
      ],
    }),
    options(),
  );
  assert.equal(monitorByName(backup, "Backup Child").paused, true);
});

test("Cloudflare check budget warns above 40 pull checks a minute", async () => {
  const bytes = buildDatabase(false, (db) => {
    for (let i = 0; i < 45; i++) {
      insertRow(db, "monitor", monitorRow({ id: i + 1, name: `Budget ${i}`, type: "http", url: `https://budget-${i}.example.test/`, interval: 60 }));
    }
  });
  const cloudflare = await parseKumaImport(bytes, options());
  // Uptime Kuma follows redirects by default, so each web check counts as 4.
  assert.ok(cloudflare.warnings.some((warning) => warning.includes("180 pull checks a minute")));
  const node = await parseKumaImport(bytes, options({ target: "node" }));
  assert.ok(!node.warnings.some((warning) => warning.includes("pull checks a minute")));
});

test("private and local target detection covers ranges, IPv6 and local names", async () => {
  const hosts = [
    ["http://172.20.0.1/", true, "172.16/12 range"],
    ["http://172.32.0.1/", false, "outside 172.16/12"],
    ["http://[::ffff:192.168.1.5]/", true, "IPv4-mapped IPv6"],
    ["http://[fd00::1]/", true, "unique-local IPv6"],
    ["http://[fe80::1]/", true, "link-local IPv6"],
    ["http://[2001:db8::1]/", false, "public IPv6"],
    ["http://nas.home/", true, ".home name"],
    ["http://router/", true, "single-label name"],
    ["http://example.test/", false, "public domain"],
  ];
  const rows: Record<string, unknown>[] = [];
  hosts.forEach(([url], index) => {
    rows.push(monitorRow({ id: index + 1, name: `Host ${index}`, type: "http", url: url as string, interval: 60 }));
  });
  const bytes = buildDatabase(false, (db) => {
    for (const row of rows) insertRow(db, "monitor", row);
  });
  const preview = await parseKumaImport(bytes, options());
  hosts.forEach(([url, expected, label], index) => {
    const monitor = monitorByName(preview, `Host ${index}`);
    const warned = monitor.warnings.some((warning) => warning.includes("private or local address"));
    assert.equal(warned, expected, `${label} (${url})`);
  });
});

test("name truncation, default timeout, maximum interval and Node minimum", async () => {
  const longName = "N".repeat(250);
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: longName, type: "http", url: "https://long.example.test/" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Default Timeout Cf", type: "http", url: "https://dtc.example.test/", interval: 60, timeout: 0 }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Default Timeout Node", type: "http", url: "https://dtn.example.test/", interval: 10, timeout: 0 }));
    insertRow(db, "monitor", monitorRow({ id: 4, name: "Huge Interval", interval: 40_000_000 }));
    insertRow(db, "monitor", monitorRow({ id: 5, name: "Tiny Interval", interval: 5 }));
    insertRow(db, "monitor", monitorRow({ id: 6, name: "Node Ten", interval: 10 }));
  });
  const cloudflare = await parseKumaImport(bytes, options());
  const long = monitorByName(cloudflare, "N".repeat(200));
  assert.equal(long.draft?.name.length, 200);
  assert.ok(long.changes.some((change) => change.field === "name" && change.from === 250 && change.to === 200));
  const dtc = monitorByName(cloudflare, "Default Timeout Cf");
  assert.equal(dtc.draft?.timeout_ms, 8000);
  assert.ok(dtc.changes.some((change) => change.field === "timeout_ms" && change.from === 48000 && change.to === 8000), "0 means 80% of the interval");
  const huge = monitorByName(cloudflare, "Huge Interval");
  assert.equal(huge.draft?.interval_seconds, 31_536_000);
  assert.ok(huge.changes.some((change) => change.field === "interval_seconds" && change.to === 31_536_000));

  const node = await parseKumaImport(bytes, options({ target: "node" }));
  const dtn = monitorByName(node, "Default Timeout Node");
  assert.equal(dtn.draft?.timeout_ms, 8000);
  assert.ok(!dtn.changes.some((change) => change.field === "timeout_ms"), "80% of a 10 s interval fits the limit");
  const tiny = monitorByName(node, "Tiny Interval");
  assert.equal(tiny.draft?.interval_seconds, 10);
  assert.ok(tiny.changes.some((change) => change.field === "interval_seconds" && change.from === 5 && change.to === 10));
  const ten = monitorByName(node, "Node Ten");
  assert.equal(ten.draft?.interval_seconds, 10);
  assert.ok(!ten.changes.some((change) => change.field === "interval_seconds"));
});

test("pairing requires both halves to be push monitors", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Http", type: "http", url: "https://watchdog.example.test/" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Http Health" }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Watchdog - Push" }));
    insertRow(db, "monitor", monitorRow({ id: 4, name: "Watchdog - Push Health", type: "http", url: "https://health.example.test/" }));
  });
  const preview = await parseKumaImport(bytes, options());
  assert.equal(preview.pairSuggestions.length, 0);
});

test("second and inactive notifications are handled per monitor", async () => {
  const db2 = buildDatabase(false, (db) => {
    insertRow(db, "notification", telegramNotification(1, { telegramBotToken: "first-token" }));
    insertRow(db, "notification", telegramNotification(2, { telegramBotToken: "second-token" }));
    insertRow(db, "notification", telegramNotification(3, { telegramBotToken: "inactive-token" }));
    insertRow(db, "notification", { id: 4, name: "Gone", active: 0, config: JSON.stringify({ type: "telegram", telegramBotToken: "gone-token", telegramChatID: "9" }) });
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Two Notes" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Inactive Note" }));
    insertRow(db, "monitor_notification", { id: 1, monitor_id: 1, notification_id: 2 });
    insertRow(db, "monitor_notification", { id: 2, monitor_id: 1, notification_id: 1 });
    insertRow(db, "monitor_notification", { id: 3, monitor_id: 2, notification_id: 4 });
  });
  const preview = await parseKumaImport(db2, options({ includeSecrets: true }));
  const two = monitorByName(preview, "Two Notes");
  assert.equal(two.draft?.notify_telegram_bot_token, "first-token", "the lower notification id is mapped first");
  assert.ok(two.gaps.some((gap) => gap.includes("Additional notification")));
  const inactive = monitorByName(preview, "Inactive Note");
  assert.equal(inactive.draft?.notify_type, undefined);
  assert.ok(inactive.gaps.some((gap) => gap.includes("inactive")));
  assert.ok(!JSON.stringify(preview).includes("gone-token"));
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
  assert.equal(site.draft?.timeout_ms, 30000, "Docker/Node allows 30 s");
  assert.equal(site.draft?.follow_redirects, true, "backups default to following redirects");
  assert.ok(site.gaps.some((gap) => gap.includes("maxredirects 10")), "the redirect hop count is still listed");
  assert.ok(site.changes.some((change) => change.field === "timeout_ms" && change.from === 48000 && change.to === 30000 && change.reason.includes("30000 ms limit on Docker/Node")));
  assert.ok(site.warnings.some((warning) => warning.includes("ignore_tls")));
  assert.equal(site.draft?.failures_for_down, 3);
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
  assert.deepEqual(siteRequest.body.request_headers, [{ name: "X-Secret", value: "backup-header-secret" }]);
  assert.deepEqual(siteRequest.body.basic_auth, { username: "bob", password: "backup-pass" });
});

test("a backup entry that is not an object is an empty monitor with its own reason", async () => {
  const list = [{}, null, 1, "x", true, [], [{ id: 1 }]];
  const { monitors } = await readKumaSnapshot(JSON.stringify({ monitorList: list }), options());
  const [empty, ...others] = monitors;
  assert.equal(empty!.rowError, "monitorList[0] has no readable id.");
  assert.equal(others.length, 6);
  others.forEach((monitor, i) => {
    assert.deepEqual(monitor, { ...empty, id: `row:${i + 2}`, rowError: `monitorList[${i + 1}] is not an object.` });
  });
  const preview = await parseKumaImport(JSON.stringify({ monitorList: list }), options());
  assert.ok(preview.monitors.every((monitor) => monitor.action === "skip"));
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
  const preview = await parseKumaImport(createV1Database(), {
    target: "node",
    sqlJsConfig: { wasmBinary },
  });
  assert.equal(preview.summary.total, 5);
});

test("untrusted input gives clear errors instead of crashing or hanging", async () => {
  await assert.rejects(
    () => parseKumaImport(new Uint8Array([1, 2, 3]), options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "invalid_file",
  );
  await assert.rejects(
    () => parseKumaImport(new TextEncoder().encode("SQLite format 3\0"), options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "invalid_file" && error.message.includes("too short"),
  );
  await assert.rejects(
    () => parseKumaImport(new Uint8Array(200), options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "invalid_file",
  );
  await assert.rejects(
    () => parseKumaImport(createV1Database(), options({ maxDatabaseBytes: 10 })),
    (error: unknown) =>
      error instanceof KumaImportError && error.code === "file_too_large" && error.message.includes("VACUUM"),
    "the size error says how to shrink a copy",
  );
  const oversized = new Uint8Array(MAX_DATABASE_BYTES + 1);
  oversized.set(new TextEncoder().encode("SQLite format 3\0"));
  await assert.rejects(
    () => parseKumaImport(oversized, options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "file_too_large" && error.message.includes("192.0 MiB"),
    "the default database limit is 192 MiB",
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
    () => parseKumaImport(missingMonitorTable, options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "missing_table" && error.message.includes("monitor"),
  );

  const missingColumn = buildDatabase(false, (db) => {
    db.exec("ALTER TABLE monitor DROP COLUMN ignore_tls");
  });
  await assert.rejects(
    () => parseKumaImport(missingColumn, options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "missing_column" && error.message.includes("ignore_tls"),
  );

  const viewInsteadOfTable = buildDatabase(false, (db) => {
    db.exec("DROP TABLE monitor");
    db.exec("CREATE VIEW monitor AS SELECT 1 AS id");
  });
  await assert.rejects(
    () => parseKumaImport(viewInsteadOfTable, options()),
    (error: unknown) => error instanceof KumaImportError && error.code === "missing_table",
  );

  const corruptSqlite = new Uint8Array(100);
  const header = [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00];
  corruptSqlite.set(header, 0);
  await assert.rejects(
    () => parseKumaImport(corruptSqlite, options()),
    (error: unknown) => error instanceof KumaImportError && (error.code === "invalid_database" || error.code === "missing_table"),
  );
});

test("ambiguous health pairs are not suggested", async () => {
  const db = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Example" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "watchdog - example" }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Watchdog - Example Health" }));
  });
  const preview = await parseKumaImport(db, options());
  assert.equal(preview.pairSuggestions.length, 0);
  assert.ok(preview.warnings.some((warning) => warning.includes("no pair was suggested")));
});

test("sql.js stays a dev dependency: only the page bundle uses it", async () => {
  const manifest = JSON.parse(await readFile("package.json", "utf8")) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.equal(manifest.dependencies["sql.js"], undefined, "the server runtime must not install sql.js");
  assert.equal(manifest.devDependencies["sql.js"], "1.17.0");
});

test("push retries become Canary's grace period (re-review 1)", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Retry Push", interval: 60, maxretries: 3, retry_interval: 20 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Retry Push Default", interval: 120, maxretries: 2, retry_interval: 0 }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "No Retry Push", interval: 60, maxretries: 0, retry_interval: 20 }));
    insertRow(db, "monitor", monitorRow({ id: 4, name: "Retry Http", type: "http", url: "https://retry.example.test/", maxretries: 3, retry_interval: 20 }));
  });
  const preview = await parseKumaImport(bytes, options());
  const retry = monitorByName(preview, "Retry Push");
  assert.equal(retry.draft?.grace_seconds, 60, "3 retries every 20 s");
  assert.ok(retry.changes.some((change) => change.field === "grace_seconds" && change.to === 60));
  const fallback = monitorByName(preview, "Retry Push Default");
  assert.equal(fallback.draft?.grace_seconds, 240, "retry_interval 0 means the interval");
  const none = monitorByName(preview, "No Retry Push");
  assert.equal(none.draft?.grace_seconds, 0);
  assert.ok(!none.changes.some((change) => change.field === "grace_seconds"));
  const http = monitorByName(preview, "Retry Http");
  assert.equal(http.draft?.grace_seconds, 0);
  assert.equal(http.draft?.failures_for_down, 4);
  assert.ok(!preview.monitors.some((m) => m.gaps.some((gap) => gap.startsWith("maxretries"))), "the retries are taken over, so nothing is left out");
  assert.equal(retry.draft?.failures_for_down, undefined, "not for push monitors");
  assert.ok(http.gaps.some((gap) => gap.includes("Retry interval 20")));

  const backup = parseKumaBackupJson(
    JSON.stringify({ monitorList: [{ id: 1, name: "Backup Retry", type: "push", interval: 60, maxretries: 2, retryInterval: 30 }] }),
    options(),
  );
  assert.equal(monitorByName(backup, "Backup Retry").draft?.grace_seconds, 60);
});

test("retries become the number of failed checks, cut to 10 with a change that says so", async () => {
  const bytes = buildDatabase(false, (db) => {
    for (const [id, maxretries] of [0, 1, 2, 9, 10, 1000].entries()) {
      insertRow(db, "monitor", monitorRow({ id: id + 1, name: `Site ${maxretries}`, type: "http", url: `https://r${maxretries}.example.test/`, maxretries }));
    }
  });
  const preview = await parseKumaImport(bytes, options());
  const got = preview.monitors.map((m) => [m.draft?.failures_for_down, m.changes.filter((c) => c.field === "failures_for_down").map((c) => [c.from, c.to])]);
  assert.deepEqual(got, [[1, []], [undefined, []], [3, []], [10, []], [10, [[11, 10]]], [10, [[1001, 10]]]]);
  assert.equal(buildCreateRequests(preview).requests.find((r) => r.body.name === "Site 2")?.body.failures_for_down, 3);
});

test("a paused main half pauses the joined monitor (re-review 2)", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Resting", active: 0 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Resting Health" }));
  });
  const preview = await parseKumaImport(bytes, options());
  const plan = buildCreateRequests(preview, { joinPairs: true });
  const joined = plan.requests.find((request) => request.joinedPair !== null);
  assert.ok(joined);
  assert.equal(joined.paused, true);
  assert.equal(joined.joinedPair?.pausedFrom, "main");
  assert.equal(joined.joinedPair?.healthPaused, false);
  assert.ok(joined.joinedPair?.senderAction.startsWith("Sender for"));
});

test("no message tells the user to change the live kuma.db (re-review 3)", async () => {
  const writes = /sqlite3\s+\S*kuma\.db\s+"[^"]*\b(DELETE|VACUUM|UPDATE|INSERT|DROP|ALTER)\b/i;
  const messages: string[] = [KUMA_SHRINK_GUIDANCE];
  try {
    await parseKumaImport(createV1Database(), options({ maxDatabaseBytes: 10 }));
  } catch (error) {
    messages.push(error instanceof Error ? error.message : String(error));
  }
  const preview = await parseKumaImport(createV1Database(), options());
  messages.push(...preview.warnings, ...preview.gaps);
  for (const monitor of preview.monitors) messages.push(...monitor.warnings, ...monitor.gaps, monitor.skipReason ?? "");
  for (const message of messages) {
    assert.ok(!writes.test(message), `message writes to kuma.db: ${message}`);
  }
  assert.ok(KUMA_SHRINK_GUIDANCE.includes(".backup '/tmp/kuma-copy.db'"), "the copy is made first");
  assert.ok(KUMA_SHRINK_GUIDANCE.includes("sqlite3 -readonly /app/data/kuma.db"), "the live file is opened read-only");
  assert.ok(KUMA_SHRINK_GUIDANCE.indexOf(".backup") < KUMA_SHRINK_GUIDANCE.indexOf("DELETE"));
  assert.ok(KUMA_SHRINK_GUIDANCE.includes('sqlite3 /tmp/kuma-copy.db "DELETE FROM heartbeat; VACUUM;"'));
  assert.ok(!KUMA_SHRINK_GUIDANCE.includes("-30 days"), "all of heartbeat can go in the copy");
});

test("backups from before 1.23 without timeout keep their http monitors", () => {
  const preview = parseKumaBackupJson(
    JSON.stringify({
      version: "1.22.1",
      monitorList: [{ id: 1, name: "Old Site", type: "http", url: "https://old.example.test/", interval: 5, active: true }],
    }),
    options({ target: "node" }),
  );
  const site = monitorByName(preview, "Old Site");
  assert.equal(site.action, "create");
  assert.equal(site.draft?.timeout_ms, 4000, "80% of the interval, like Uptime Kuma");
});

test("webhook URLs with credentials, Telegram protected content and maintenance windows", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "notification", {
      id: 1,
      name: "Cred Hook",
      config: JSON.stringify({ type: "webhook", webhookURL: "https://user:hookpass@hook.example.test/in" }),
      active: 1,
    });
    insertRow(db, "notification", telegramNotification(2, { telegramProtectContent: true }));
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Hooked" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Protected" }));
    insertRow(db, "monitor_notification", { id: 1, monitor_id: 1, notification_id: 1 });
    insertRow(db, "monitor_notification", { id: 2, monitor_id: 2, notification_id: 2 });
    db.exec(
      "CREATE TABLE maintenance (id INTEGER PRIMARY KEY AUTOINCREMENT, title VARCHAR(150) NOT NULL, description TEXT NOT NULL, user_id INTEGER, active BOOLEAN NOT NULL DEFAULT 1, strategy VARCHAR(50) NOT NULL DEFAULT 'single', start_date DATETIME, end_date DATETIME, start_time TIME, end_time TIME, weekdays VARCHAR(250) DEFAULT '[]', days_of_month TEXT DEFAULT '[]', interval_day INTEGER, cron TEXT, timezone VARCHAR(255), duration INTEGER)",
    );
    db.exec("CREATE TABLE monitor_maintenance (id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id INTEGER NOT NULL, maintenance_id INTEGER NOT NULL)");
    insertRow(db, "maintenance", { id: 1, title: "Weekly Patch Window", description: "" });
    insertRow(db, "monitor_maintenance", { id: 1, monitor_id: 2, maintenance_id: 1 });
  });
  const preview = await parseKumaImport(bytes, options({ includeSecrets: true }));
  const hooked = monitorByName(preview, "Hooked");
  assert.equal(hooked.draft?.notify_type, undefined, "a URL fetch rejects is not sent");
  assert.ok(hooked.warnings.some((warning) => warning.includes("Cred Hook") && warning.includes("username and password")));
  assert.ok(!JSON.stringify(buildCreateRequests(preview)).includes("hookpass"));
  const protectedMonitor = monitorByName(preview, "Protected");
  assert.ok(protectedMonitor.gaps.some((gap) => gap.includes("telegramProtectContent")));
  assert.ok(protectedMonitor.gaps.some((gap) => gap.includes("Maintenance windows") && gap.includes("Weekly Patch Window")));
  assert.ok(!hooked.gaps.some((gap) => gap.includes("Maintenance windows")));

  const backup = parseKumaBackupJson(
    JSON.stringify({ monitorList: [{ id: 1, name: "In Maintenance", type: "push", interval: 60, maintenance: true }] }),
    options(),
  );
  assert.ok(monitorByName(backup, "In Maintenance").gaps.some((gap) => gap.includes("maintenance")));
});

test("URL fragments are dropped and percent-encoded length is checked", async () => {
  const longPath = "é".repeat(1000);
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Fragment", type: "http", url: "https://frag.example.test/page#secret-fragment" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Encoded Long", type: "http", url: `https://long.example.test/${longPath}` }));
  });
  for (const includeSecrets of [false, true]) {
    const preview = await parseKumaImport(bytes, options({ includeSecrets }));
    const fragment = monitorByName(preview, "Fragment");
    assert.equal(fragment.draft?.url, "https://frag.example.test/page");
    assert.ok(fragment.changes.some((change) => change.field === "url" && String(change.reason).includes("fragment")));
    const plan = JSON.stringify(buildCreateRequests(preview));
    assert.ok(!plan.includes("secret-fragment"));
    if (!includeSecrets) assert.ok(!JSON.stringify(preview).includes("secret-fragment"));
    const long = monitorByName(preview, "Encoded Long");
    assert.equal(long.action, "skip");
    assert.ok(long.skipReason?.includes("percent-encoded"));
  }
});

test("the results and keyword budget warnings shorten the rate as the web one does", async () => {
  // Each limit and one more every 7 minutes: 0.142857 over, shown as .15.
  const warnings = async (count: number, row: Record<string, unknown>) => {
    const bytes = buildDatabase(false, (db) => {
      for (let i = 0; i <= count; i++) {
        insertRow(db, "monitor", monitorRow({ id: i + 1, name: `Over ${i}`, url: `https://over-${i}.example.test/`, interval: i < count ? 60 : 420, maxredirects: 0, ...row }));
      }
    });
    return (await parseKumaImport(bytes, options())).warnings.join("\n");
  };
  assert.match(await warnings(50, { type: "push" }), /would need 50\.15 results a minute/);
  assert.match(await warnings(4, { type: "keyword", keyword: "ok" }), /would run 4\.15 keyword checks a minute/);
});

test("budget warning matches the API: paused, joined halves and exact rates", async () => {
  const exact = buildDatabase(false, (db) => {
    for (let i = 0; i < 120; i++) {
      insertRow(db, "monitor", monitorRow({ id: i + 1, name: `Exact ${i}`, type: "http", url: `https://exact-${i}.example.test/`, interval: 180, maxredirects: 0 }));
    }
  });
  const exactPreview = await parseKumaImport(exact, options());
  // 40 a minute and one every 7 minutes is 40.142857: the warning says 40.15.
  const fraction = buildDatabase(false, (db) => {
    for (let i = 0; i < 40; i++) {
      insertRow(db, "monitor", monitorRow({ id: i + 1, name: `Minute ${i}`, type: "http", url: `https://minute-${i}.example.test/`, interval: 60, maxredirects: 0 }));
    }
    insertRow(db, "monitor", monitorRow({ id: 41, name: "Seven", type: "http", url: "https://seven.example.test/", interval: 420, maxredirects: 0 }));
  });
  const fractionWarnings = (await parseKumaImport(fraction, options())).warnings;
  assert.ok(fractionWarnings.some((warning) => warning.includes("would run 40.15 pull checks a minute")), fractionWarnings.join("\n"));
  assert.ok(!exactPreview.warnings.some((warning) => warning.includes("a minute on Cloudflare")), "exactly 40 a minute is allowed");

  const paused = buildDatabase(false, (db) => {
    for (let i = 0; i < 45; i++) {
      insertRow(db, "monitor", monitorRow({ id: i + 1, name: `Paused ${i}`, type: "http", url: `https://paused-${i}.example.test/`, active: i < 5 ? 0 : 1, maxredirects: 0 }));
    }
  });
  const pausedPreview = await parseKumaImport(paused, options());
  assert.ok(!pausedPreview.warnings.some((warning) => warning.includes("pull checks a minute")), "paused monitors do not run");
  assert.ok(!buildCreateRequests(pausedPreview).warnings.some((warning) => warning.includes("pull checks a minute")));

  const pairs = buildDatabase(false, (db) => {
    for (let i = 0; i < 26; i++) {
      insertRow(db, "monitor", monitorRow({ id: 2 * i + 1, name: `Watchdog - P${i}` }));
      insertRow(db, "monitor", monitorRow({ id: 2 * i + 2, name: `Watchdog - P${i} Health` }));
    }
  });
  const pairPreview = await parseKumaImport(pairs, options());
  assert.ok(!pairPreview.warnings.some((warning) => warning.includes("results a minute")), "26 joined pairs are 26 monitors");
  const unjoined = buildCreateRequests(pairPreview);
  assert.ok(unjoined.warnings.some((warning) => warning.includes("This plan would need 52 results a minute")), "50-a-minute total budget");
  const joined = buildCreateRequests(pairPreview, { joinPairs: true });
  assert.ok(!joined.warnings.some((warning) => warning.includes("results a minute")));
});

test("local names, loopback and a second webhook notification", async () => {
  const bytes = buildDatabase(false, (db) => {
    const hosts = ["http://printer.local/", "http://nas.lan/", "http://localhost:8080/", "http://[::1]/", "http://app.localhost/"];
    hosts.forEach((url, index) => insertRow(db, "monitor", monitorRow({ id: index + 1, name: `Local ${index}`, type: "http", url })));
    insertRow(db, "notification", { id: 1, name: "Hook One", config: JSON.stringify({ type: "webhook", webhookURL: "https://one.example.test/" }), active: 1 });
    insertRow(db, "notification", { id: 2, name: "Hook Two", config: JSON.stringify({ type: "webhook", webhookURL: "https://two.example.test/" }), active: 1 });
    insertRow(db, "monitor", monitorRow({ id: 10, name: "Two Hooks" }));
    insertRow(db, "monitor_notification", { id: 1, monitor_id: 10, notification_id: 1 });
    insertRow(db, "monitor_notification", { id: 2, monitor_id: 10, notification_id: 2 });
  });
  const preview = await parseKumaImport(bytes, options({ includeSecrets: true }));
  for (let index = 0; index < 5; index++) {
    assert.ok(
      monitorByName(preview, `Local ${index}`).warnings.some((warning) => warning.includes("private or local address")),
      `Local ${index}`,
    );
  }
  const two = monitorByName(preview, "Two Hooks");
  assert.equal(two.draft?.notify_webhook_url, "https://one.example.test/");
  assert.ok(two.gaps.some((gap) => gap.includes("Additional notification") && gap.includes("Hook Two")));
});

test("oauth_audience is listed, and ignore_tls is imported on Docker/Node and only marked on Cloudflare", async () => {
  const bytes = buildDatabase(true, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Audience", type: "http", url: "https://aud.example.test/", auth_method: "oauth2-cc", oauth_audience: "api://example" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Self Signed", type: "http", url: "https://self.example.test/", ignore_tls: 1 }));
  });
  const preview = await parseKumaImport(bytes, options());
  assert.ok(monitorByName(preview, "Audience").gaps.some((gap) => gap.includes("oauth_audience")));
  const selfSigned = monitorByName(preview, "Self Signed");
  assert.equal(selfSigned.ignoreTls, true);
  assert.ok(selfSigned.warnings.some((warning) => warning.includes("ignore_tls") && warning.includes("cannot skip certificate verification on Cloudflare")));
  const request = buildCreateRequests(preview).requests.find((entry) => entry.body.name === "Self Signed");
  assert.equal(request?.ignoreTls, true);
  assert.ok(!Object.keys(request?.body ?? {}).some((key) => /tls/i.test(key)), "Cloudflare refuses ignore_tls, so it is not sent");
  assertAllowedCreateFields(request!.body);
  assert.equal(buildCreateRequests(preview).requests.find((entry) => entry.body.name === "Audience")?.ignoreTls, false);

  const node = await parseKumaImport(bytes, options({ target: "node" }));
  const nodeSelfSigned = monitorByName(node, "Self Signed");
  assert.equal(nodeSelfSigned.draft?.ignore_tls, true);
  assert.ok(nodeSelfSigned.warnings.some((warning) => warning.includes("imported with ignore_tls")));
  const nodeRequest = buildCreateRequests(node).requests.find((entry) => entry.body.name === "Self Signed");
  assert.equal(nodeRequest?.body.ignore_tls, true);
  assert.equal(nodeRequest?.ignoreTls, true);
  assertAllowedCreateFields(nodeRequest!.body);
  const audience = buildCreateRequests(node).requests.find((entry) => entry.body.name === "Audience");
  assert.equal(audience?.body.ignore_tls, undefined, "off unless Uptime Kuma had it on");
});

test("a joined Health half's retries extend the suggested ttl (third review, case A)", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Slow", interval: 60 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Slow Health", interval: 300, maxretries: 5, retry_interval: 300 }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Watchdog - Quick", interval: 60 }));
    insertRow(db, "monitor", monitorRow({ id: 4, name: "Watchdog - Quick Health", interval: 300, maxretries: 0 }));
  });
  const preview = await parseKumaImport(bytes, options());
  const slow = preview.pairSuggestions.find((pair) => pair.mainName === "Watchdog - Slow");
  assert.ok(slow);
  assert.equal(slow.healthKumaAlertAfterSeconds, 1800, "300 s interval plus 5 retries of 300 s");
  assert.equal(slow.subCheckTtlSeconds, 1800, "interval plus retries is longer than twice the interval");
  assert.ok(slow.senderChange.includes("ttl=1800"));
  assert.ok(slow.senderChange.includes("about when Uptime Kuma alerts"));
  const quick = preview.pairSuggestions.find((pair) => pair.mainName === "Watchdog - Quick");
  assert.ok(quick);
  assert.equal(quick.subCheckTtlSeconds, 600);
  assert.ok(quick.senderChange.includes("Uptime Kuma alerts after about 300 s, so Canary is 300 s later"));
  const plan = buildCreateRequests(preview, { joinPairs: true });
  const joined = plan.joinedPairs.find((pair) => pair.mainName === "Watchdog - Slow");
  assert.ok(joined?.droppedFromHealth.some((gap) => gap.includes("grace period of 1500 s") && gap.includes("ttl=1800")));
  const health = monitorByName(preview, "Watchdog - Slow Health");
  assert.ok(health.changes.some((change) => change.field === "grace_seconds" && String(change.reason).includes("both alert about 1800 s after the last push")));
});

test("explicit status=down pushes are not retried in Canary (third review, case B)", async () => {
  const bytes = buildDatabase(true, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Down", maxretries: 3 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Down Health", maxretries: 1 }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "No Retries", maxretries: 0 }));
  });
  const preview = await parseKumaImport(bytes, options());
  const main = monitorByName(preview, "Watchdog - Down");
  assert.ok(main.warnings.some((warning) => warning.includes("alerts after at most 4 status=down pushes in a row") && warning.includes("alerts on the first status=down push")));
  const health = monitorByName(preview, "Watchdog - Down Health");
  assert.ok(health.warnings.some((warning) => warning.includes("alerts after at most 2 status=down pushes in a row")));
  assert.ok(!monitorByName(preview, "No Retries").warnings.some((warning) => warning.includes("status=down")));
});

test("each push monitor warns that it raises no alert until its first push", async () => {
  const bytes = buildDatabase(true, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Example" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Paused", active: 0 }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Example API", type: "http", url: "https://api.example.test/health" }));
  });
  const preview = await parseKumaImport(bytes, options());
  const warned = (name: string) =>
    monitorByName(preview, name).warnings.some((warning) => warning.includes("no data and raises no alert") && warning.includes("first time"));
  assert.ok(warned("Watchdog - Example"));
  assert.ok(warned("Watchdog - Paused"));
  assert.ok(!warned("Example API"), "a pull monitor is checked from the start");
});

test("a capped grace period does not claim the same allowance", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Yearly", interval: 31_536_000, maxretries: 2 }));
  });
  const preview = await parseKumaImport(bytes, options());
  const yearly = monitorByName(preview, "Yearly");
  assert.equal(yearly.draft?.grace_seconds, 31_536_000);
  const change = yearly.changes.find((entry) => entry.field === "grace_seconds");
  assert.ok(change?.reason.includes("capped at one year"));
  assert.ok(!change?.reason.includes("the same allowance"));
  assert.ok(change?.reason.includes("sooner than Uptime Kuma"));
});

test("maintenance on a group is listed for its children", async () => {
  const bytes = buildDatabase(false, (db) => {
    db.exec("CREATE TABLE maintenance (id INTEGER PRIMARY KEY AUTOINCREMENT, title VARCHAR(150) NOT NULL, description TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT 1)");
    db.exec("CREATE TABLE monitor_maintenance (id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id INTEGER NOT NULL, maintenance_id INTEGER NOT NULL)");
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Edge Group", type: "group" }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Edge Child", type: "http", url: "https://edge.example.test/", parent: 1 }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Lone Push" }));
    insertRow(db, "maintenance", { id: 1, title: "Edge Upgrade", description: "" });
    insertRow(db, "monitor_maintenance", { id: 1, monitor_id: 1, maintenance_id: 1 });
  });
  const preview = await parseKumaImport(bytes, options());
  assert.ok(monitorByName(preview, "Edge Child").gaps.some((gap) => gap.includes('Edge Upgrade (on group "Edge Group")')));
  assert.ok(!monitorByName(preview, "Lone Push").gaps.some((gap) => gap.includes("Maintenance")));
});

test("paused monitors come first in the plan and say they are paused right away", async () => {
  const bytes = buildDatabase(false, (db) => {
    for (let i = 0; i < 40; i++) {
      insertRow(db, "monitor", monitorRow({ id: i + 1, name: `Active ${i}`, type: "http", url: `https://a-${i}.example.test/`, maxredirects: 0 }));
    }
    insertRow(db, "monitor", monitorRow({ id: 41, name: "Paused Last", type: "http", url: "https://p.example.test/", active: 0 }));
  });
  const preview = await parseKumaImport(bytes, options());
  const plan = buildCreateRequests(preview);
  assert.equal(plan.requests[0]?.body.name, "Paused Last");
  assert.equal(plan.requests[0]?.paused, true);
  assert.ok(plan.requests.slice(1).every((request) => !request.paused));
  assert.ok(!plan.warnings.some((warning) => warning.includes("pull checks a minute")));
  const pausedGap = monitorByName(preview, "Paused Last").gaps.find((gap) => gap.startsWith("This monitor is paused"));
  assert.ok(pausedGap?.includes("creates it and pauses it right away"));
  assert.ok(!pausedGap?.includes("created active"));
});

test("the URL path note appears only when a pull monitor is created", async () => {
  const withPull = await parseKumaImport(
    buildDatabase(false, (db) => insertRow(db, "monitor", monitorRow({ id: 1, name: "Pull", type: "http", url: "https://p.example.test/x" }))),
    options(),
  );
  assert.ok(withPull.warnings.some((warning) => warning.startsWith("URL paths are imported as written")));
  assert.ok(buildCreateRequests(withPull).warnings.some((warning) => warning.startsWith("URL paths are imported as written")));
  const pushOnly = await parseKumaImport(
    buildDatabase(false, (db) => insertRow(db, "monitor", monitorRow({ id: 1, name: "Only Push" }))),
    options(),
  );
  assert.ok(!pushOnly.warnings.some((warning) => warning.startsWith("URL paths are imported as written")));
});

test("read-through wording: retries count, default timeout and a paused main half", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "No Retry Site", type: "http", url: "https://n.example.test/", maxretries: 0, timeout: 0 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Sleepy", active: 0 }));
    insertRow(db, "monitor", monitorRow({ id: 3, name: "Watchdog - Sleepy Health" }));
  });
  const preview = await parseKumaImport(bytes, options());
  const site = monitorByName(preview, "No Retry Site");
  assert.equal(site.draft?.failures_for_down, 1, "no retries: the first failed check alerts");
  assert.ok(site.changes.some((change) => change.field === "timeout_ms" && change.reason.includes("default timeout (80% of the 60 s interval)")));
  const pair = preview.pairSuggestions[0];
  assert.ok(pair?.senderChange.includes("the joined monitor is paused too and nothing is checked until you resume it"));
});

/** Pull the query strings the sender text prints, e.g. "check=health&status=up&ttl=120". */
function printedPushes(text: string): string[] {
  return [...text.matchAll(/check=[^\s&:,]+&status=[a-z]+&ttl=\d+/g)].map((match) => match[0]);
}

let pushBackend: TestBackend | undefined;
after(async () => {
  await pushBackend?.close();
});

test("the printed Health sender pushes work through the real push route (fourth review)", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Watchdog - Disk", interval: 60 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Watchdog - Disk Health", interval: 60 }));
  });
  const preview = await parseKumaImport(bytes, options());
  const plan = buildCreateRequests(preview, { joinPairs: true });
  const joined = plan.requests.find((request) => request.joinedPair !== null);
  assert.ok(joined?.joinedPair);
  const text = joined.joinedPair.senderAction;
  const pushes = printedPushes(text);
  assert.equal(pushes.length, 2, `expected two full pushes in: ${text}`);
  const [healthy, failing] = pushes as [string, string];
  assert.ok(healthy.includes("status=up") && failing.includes("status=degraded"));
  // Every push the sender text names carries check=health; status=degraded never appears without it.
  for (const match of text.matchAll(/status=degraded/g)) {
    const before = text.slice(Math.max(0, (match.index ?? 0) - 20), match.index);
    assert.ok(before.includes("check=health&") || text.slice(0, match.index).endsWith("so "), `bare status=degraded in: ${text}`);
  }
  assert.ok(!/(^|[\s(])status=degraded&/.test(text));

  pushBackend ??= await createSqliteBackend();
  const adapter = pushBackend.adapter;
  const monitor = await insertMonitor(adapter, {
    push_token: "disk-token",
    interval_seconds: joined.body.interval_seconds,
    grace_seconds: joined.body.grace_seconds,
    notify_type: "webhook",
    notify_webhook_url: "https://example.invalid/hook",
  });
  const H = 1_700_006_400_000;
  let clock = H;
  const routes = new Hono().route("/api/push", createPushRoutes({ now: () => clock }));
  const push = async (query: string) => {
    const response = await routes.request(`/api/push/disk-token?${query}`, undefined, { DB: adapter });
    assert.equal(response.status, 200, `push ${query} failed`);
  };

  await push("status=up");
  clock = H + 1_000;
  await push(healthy);
  assert.equal((await getMonitor(adapter, monitor.id)).state, "up", "the healthy push keeps the monitor up");

  clock = H + 30_000;
  await push(`${failing}&msg=disk%20full`);
  const afterFailing = await getMonitor(adapter, monitor.id);
  assert.equal(afterFailing.state, "degraded", "the failing push makes it degraded");
  const alerts = (await getAlerts(adapter, monitor.id)).length;
  assert.ok(alerts >= 1, "the failure alerts");

  // The main sender keeps to its interval (its deadline is interval + grace after its last push).
  clock = H + 50_000;
  await push("status=up");
  assert.equal((await getMonitor(adapter, monitor.id)).state, "degraded", "the main sender's next push does not hide it");
  assert.equal((await getAlerts(adapter, monitor.id)).length, alerts, "and no false recovery is sent");
});

test("the timeout limit comes from the target", async () => {
  const bytes = buildDatabase(false, (db) => {
    insertRow(db, "monitor", monitorRow({ id: 1, name: "Sixteen", type: "http", url: "https://t.example.test/", timeout: 16 }));
    insertRow(db, "monitor", monitorRow({ id: 2, name: "Forty", type: "http", url: "https://f.example.test/", timeout: 40 }));
  });
  const cf = await parseKumaImport(bytes, options());
  const cfSixteen = monitorByName(cf, "Sixteen");
  assert.equal(cfSixteen.draft?.timeout_ms, 8000);
  assert.ok(cfSixteen.changes.some((change) => change.field === "timeout_ms" && change.reason.includes("8000 ms limit on Cloudflare")));
  const node = await parseKumaImport(bytes, options({ target: "node" }));
  const nodeSixteen = monitorByName(node, "Sixteen");
  assert.equal(nodeSixteen.draft?.timeout_ms, 16000, "16 s fits Docker's 30 s limit");
  assert.ok(!nodeSixteen.changes.some((change) => change.field === "timeout_ms"));
  const nodeForty = monitorByName(node, "Forty");
  assert.equal(nodeForty.draft?.timeout_ms, 30000);
  assert.ok(nodeForty.changes.some((change) => change.reason.includes("30000 ms limit on Docker/Node")));
});

test("docs/SPEC.md gives the joined sender both full pushes", async () => {
  const spec = await readFile("docs/SPEC.md", "utf8");
  assert.ok(spec.includes("`check=health&status=up&ttl=<seconds>`"));
  assert.ok(spec.includes("`check=health&status=degraded&ttl=<seconds>`"));
  assert.ok(!spec.includes("`status=degraded` or `check=<name>`"), "never status=degraded without check=health");
});
