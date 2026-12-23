// Tests for the import page's logic: duplicates, secret opt-ins, pair joins,
// partial failure and retry without duplicates, installation limits and the
// large-file guard. Synthetic fixtures only.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import initSqlJs from "sql.js";
import { ApiError } from "../src/client/lib/problem.ts";
import {
  allImported,
  createImportRun,
  defaultSelection,
  duplicateReason,
  fileSizeProblem,
  joinablePairs,
  planImport,
  remainingCount,
  runImport,
  startsWithSqliteHeader,
  type ImportApi,
} from "../src/client/lib/import.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import {
  buildPreview,
  importLimitsFor,
  KUMA_SHRINK_GUIDANCE,
  readKumaSnapshot,
  type KumaImportOptions,
  type KumaPreview,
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
  assert.match(duplicateReason(nameDup, EXISTING) ?? "", /already exists/);
  assert.match(duplicateReason(urlDup, EXISTING) ?? "", /address already exists/);
  assert.equal(duplicateReason(monitor(preview, "Private Example"), EXISTING), null);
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
  assert.ok(big.warnings.some((w) => w.includes("41 pull checks a minute") && w.includes("budget is 40")));
});

test("partial failure says what was and was not created, and retry creates only the rest", async () => {
  const preview = await previewFor(false);
  const selection = new Set(
    ["Example Web", "Private Example", "Self Signed Example"].map((name) => monitor(preview, name).sourceId),
  );
  const plan = planImport(preview, EXISTING, selection, new Set());
  assert.equal(plan.requests.length, 3);
  const server: ApiMonitor[] = [];
  let createCalls = 0;
  let failName = plan.requests[1]!.body.name;
  const api: ImportApi = {
    async create(body) {
      createCalls += 1;
      if (body.name === failName) throw new ApiError(400, "over_budget", "over budget");
      const created = existingMonitor({
        id: `created-${server.length + 1}`,
        name: body.name,
        type: body.type,
        url: body.url ?? null,
        push_token: body.push_token ?? null,
      });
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
  const run = createImportRun(plan.requests, EXISTING);
  await runImport(run, api);
  assert.equal(run.outcomes[0]!.status, "created");
  assert.equal(run.outcomes[1]!.status, "failed");
  assert.match(run.outcomes[1]!.error ?? "", /over budget/);
  assert.equal(run.outcomes[2]!.status, "pending");
  assert.equal(remainingCount(run), 2);
  assert.equal(allImported(run), false);
  assert.equal(server.length, 1);
  assert.equal(createCalls, 2);

  // Retry: the failed one now succeeds; only the failed and the untried are created.
  failName = "";
  await runImport(run, api);
  assert.equal(allImported(run), true);
  assert.deepEqual(server.map((m) => m.name).sort(), plan.requests.map((r) => r.body.name).sort());
  assert.equal(createCalls, 4, "first attempt: 2 calls; retry: 2 calls; nothing created twice");
  assert.equal(new Set(server.map((m) => m.name)).size, 3);
});

test("a lost answer is reconciled on retry and never creates a duplicate", async () => {
  const preview = await previewFor(false);
  const selection = new Set([monitor(preview, "Private Example").sourceId]);
  const plan = planImport(preview, EXISTING, selection, new Set());
  const server: ApiMonitor[] = [];
  let createCalls = 0;
  let loseAnswer = true;
  const api: ImportApi = {
    async create(body) {
      createCalls += 1;
      const created = existingMonitor({ id: "created-1", name: body.name, type: body.type, url: body.url ?? null });
      server.push(created);
      if (loseAnswer) {
        loseAnswer = false;
        throw new ApiError(0, "offline", "Canary could not be reached.");
      }
      return created;
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      return [...server];
    },
  };
  const run = createImportRun(plan.requests, EXISTING);
  await runImport(run, api);
  assert.equal(run.outcomes[0]!.status, "failed");
  assert.equal(server.length, 1);
  await runImport(run, api);
  assert.equal(run.outcomes[0]!.status, "created");
  assert.equal(run.outcomes[0]!.recovered, true);
  assert.equal(createCalls, 1, "the retry found the monitor instead of creating it again");
  assert.equal(server.length, 1);
});

test("if Canary cannot be listed before a retry, the retry refuses instead of risking a duplicate", async () => {
  const preview = await previewFor(false);
  const plan = planImport(preview, EXISTING, new Set([monitor(preview, "Private Example").sourceId]), new Set());
  let createCalls = 0;
  const api: ImportApi = {
    async create(body) {
      createCalls += 1;
      if (createCalls === 1) throw new ApiError(0, "offline", "Canary could not be reached.");
      return existingMonitor({ id: "created-1", name: body.name, type: body.type, url: body.url ?? null });
    },
    async pause() {
      throw new Error("not used");
    },
    async list() {
      throw new ApiError(500, "http_error", "database unavailable");
    },
  };
  const run = createImportRun(plan.requests, EXISTING);
  await runImport(run, api);
  await runImport(run, api);
  assert.equal(createCalls, 1);
  assert.equal(run.outcomes[0]!.status, "failed");
  assert.match(run.outcomes[0]!.error ?? "", /could not check whether it was created/);
});

test("a monitor created but not paused is paused on retry, not created again", async () => {
  const db = new SQL.Database();
  db.exec(schemaSql(false));
  insertRow(db as unknown as ExecDb, "monitor", monitorRow({ id: 1, name: "Paused Example", active: 0, push_token: "paused-token" }));
  const bytes = (db as unknown as { export(): Uint8Array }).export();
  db.close();
  const preview = buildPreview(await readKumaSnapshot(bytes, options()), options());
  const plan = planImport(preview, EXISTING, new Set([preview.monitors[0]!.sourceId]), new Set());
  assert.equal(plan.requests[0]!.paused, true);
  const server: ApiMonitor[] = [];
  let createCalls = 0;
  let pauseCalls = 0;
  let failPause = true;
  const api: ImportApi = {
    async create(body) {
      createCalls += 1;
      const created = existingMonitor({ id: "created-1", name: body.name, type: body.type });
      server.push(created);
      return created;
    },
    async pause(id) {
      pauseCalls += 1;
      if (failPause) {
        failPause = false;
        throw new ApiError(503, "conflict", "monitor was changed concurrently");
      }
      const found = server.find((m) => m.id === id)!;
      return { ...found, paused: true };
    },
    async list() {
      return [...server];
    },
  };
  const run = createImportRun(plan.requests, EXISTING);
  await runImport(run, api);
  assert.equal(run.outcomes[0]!.status, "created");
  assert.equal(run.outcomes[0]!.paused, false);
  assert.match(run.outcomes[0]!.pauseError ?? "", /concurrently/);
  assert.equal(remainingCount(run), 1);
  await runImport(run, api);
  assert.equal(allImported(run), true);
  assert.equal(run.outcomes[0]!.paused, true);
  assert.equal(createCalls, 1);
  assert.equal(pauseCalls, 2);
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

