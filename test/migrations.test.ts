import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  INITIAL_SCHEMA_SQL,
  SCHEDULER_SCHEMA_SQL,
  ALERTS_SCHEMA_SQL,
  MIGRATIONS,
  IGNORE_TLS_SCHEMA_SQL,
  MAINTENANCE_WINDOWS_SCHEMA_SQL,
  STANDBY_SCHEMA_SQL,
  MONITOR_GROUP_SCHEMA_SQL,
  KEYWORD_SCHEMA_SQL,
  SYNC_SCHEMA_SQL,
  AGENT_SCHEMA_SQL,
  DISCORD_NTFY_SCHEMA_SQL,
  BODY_CHECKS_SCHEMA_SQL,
  DOWN_REMINDERS_SCHEMA_SQL,
  MAINTENANCE_SWITCH_SCHEMA_SQL,
  REQUEST_HEADERS_SCHEMA_SQL,
  FAILURES_FOR_DOWN_SCHEMA_SQL,
  ON_PUBLIC_PAGE_SCHEMA_SQL,
  TELEGRAM_MESSAGE_SCHEMA_SQL,
  FALLBACK_EMAIL_SCHEMA_SQL,
  SETTINGS_SCHEMA_SQL,
  TIMED_PAUSE_SCHEMA_SQL,
  applyMigrations,
  splitStatements,
} from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { startServer } from "../src/node.ts";
import { createD1Backend } from "./helpers/backends.ts";

const ALL_IDS = [
  "0001_init",
  "0002_settings",
  "0003_timed_pause",
  "0004_scheduler",
  "0005_alerts",
  "0006_ignore_tls",
  "0007_maintenance_windows",
  "0008_standby",
  "0009_monitor_group",
  "0010_keyword",
  "0011_sync",
  "0012_agent",
  "0014_discord_ntfy",
  "0015_body_checks",
  "0016_down_reminders",
  "0018_maintenance_switch",
  "0019_request_headers",
  "0021_failures_for_down",
  "0022_on_public_page",
  "0023_telegram_message",
  "0024_fallback_email",
];

test("the migration files match the shared schema SQL", async () => {
  const dir = join(import.meta.dirname, "..", "migrations");
  const initial = await readFile(join(dir, "0001_init.sql"), "utf8");
  assert.equal(initial.trim(), INITIAL_SCHEMA_SQL.trim());
  const settings = await readFile(join(dir, "0002_settings.sql"), "utf8");
  assert.equal(settings.trim(), SETTINGS_SCHEMA_SQL.trim());
  const timedPause = await readFile(join(dir, "0003_timed_pause.sql"), "utf8");
  assert.equal(timedPause.trim(), TIMED_PAUSE_SCHEMA_SQL.trim());
  const scheduler = await readFile(join(dir, "0004_scheduler.sql"), "utf8");
  assert.equal(scheduler.trim(), SCHEDULER_SCHEMA_SQL.trim());
  const alerts = await readFile(join(dir, "0005_alerts.sql"), "utf8");
  assert.equal(alerts.trim(), ALERTS_SCHEMA_SQL.trim());
  const ignoreTls = await readFile(join(dir, "0006_ignore_tls.sql"), "utf8");
  assert.equal(ignoreTls.trim(), IGNORE_TLS_SCHEMA_SQL.trim());
  const maintenance = await readFile(join(dir, "0007_maintenance_windows.sql"), "utf8");
  assert.equal(maintenance.trim(), MAINTENANCE_WINDOWS_SCHEMA_SQL.trim());
  const standby = await readFile(join(dir, "0008_standby.sql"), "utf8");
  assert.equal(standby.trim(), STANDBY_SCHEMA_SQL.trim());
  const monitorGroup = await readFile(join(dir, "0009_monitor_group.sql"), "utf8");
  assert.equal(monitorGroup.trim(), MONITOR_GROUP_SCHEMA_SQL.trim());
  const keyword = await readFile(join(dir, "0010_keyword.sql"), "utf8");
  assert.equal(keyword.trim(), KEYWORD_SCHEMA_SQL.trim());
  const sync = await readFile(join(dir, "0011_sync.sql"), "utf8");
  assert.equal(sync.trim(), SYNC_SCHEMA_SQL.trim());
  const agent = await readFile(join(dir, "0012_agent.sql"), "utf8");
  assert.equal(agent.trim(), AGENT_SCHEMA_SQL.trim());
  const services = await readFile(join(dir, "0014_discord_ntfy.sql"), "utf8");
  assert.equal(services.trim(), DISCORD_NTFY_SCHEMA_SQL.trim());
  const bodyChecks = await readFile(join(dir, "0015_body_checks.sql"), "utf8");
  assert.equal(bodyChecks.trim(), BODY_CHECKS_SCHEMA_SQL.trim());
  const reminders = await readFile(join(dir, "0016_down_reminders.sql"), "utf8");
  assert.equal(reminders.trim(), DOWN_REMINDERS_SCHEMA_SQL.trim());
  const maintenanceSwitch = await readFile(join(dir, "0018_maintenance_switch.sql"), "utf8");
  assert.equal(maintenanceSwitch.trim(), MAINTENANCE_SWITCH_SCHEMA_SQL.trim());
  const requestHeaders = await readFile(join(dir, "0019_request_headers.sql"), "utf8");
  assert.equal(requestHeaders.trim(), REQUEST_HEADERS_SCHEMA_SQL.trim());
  const failuresForDown = await readFile(join(dir, "0021_failures_for_down.sql"), "utf8");
  assert.equal(failuresForDown.trim(), FAILURES_FOR_DOWN_SCHEMA_SQL.trim());
  const onPublicPage = await readFile(join(dir, "0022_on_public_page.sql"), "utf8");
  assert.equal(onPublicPage.trim(), ON_PUBLIC_PAGE_SCHEMA_SQL.trim());
  const telegramMessage = await readFile(join(dir, "0023_telegram_message.sql"), "utf8");
  assert.equal(telegramMessage.trim(), TELEGRAM_MESSAGE_SCHEMA_SQL.trim());
  const fallbackEmail = await readFile(join(dir, "0024_fallback_email.sql"), "utf8");
  assert.equal(fallbackEmail.trim(), FALLBACK_EMAIL_SCHEMA_SQL.trim());
  assert.deepEqual(
    MIGRATIONS.map((migration) => migration.id),
    ALL_IDS,
  );
});

test("migrations are recorded and not applied twice on sqlite", async () => {
  const adapter = createSqliteAdapter(":memory:");
  try {
    assert.deepEqual(await applyMigrations(adapter), ALL_IDS);
    assert.deepEqual(await applyMigrations(adapter), []);
    const applied = await adapter
      .prepare("SELECT id FROM schema_migrations ORDER BY id")
      .all<{ id: string }>();
    assert.deepEqual(
      applied.results.map((row) => row.id),
      ALL_IDS,
    );
    await adapter
      .prepare("INSERT INTO settings (key, value) VALUES ('visibility', 'status')")
      .run();
  } finally {
    adapter.close();
  }
});

test("migrations are recorded on D1", async () => {
  const d1 = await createD1Backend();
  try {
    assert.deepEqual(await applyMigrations(d1.adapter), []);
    const applied = await d1.adapter
      .prepare("SELECT id FROM schema_migrations ORDER BY id")
      .all<{ id: string }>();
    assert.deepEqual(
      applied.results.map((row) => row.id),
      ALL_IDS,
    );
  } finally {
    await d1.close();
  }
});

test("a database created by the first migration is upgraded in place", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-upgrade-"));
  const file = join(dir, "canary.db");
  const adapter = createSqliteAdapter(file);
  try {
    // Simulate a database created before migration tracking existed: only
    // the first migration's statements were run, with no schema_migrations table.
    for (const statement of splitStatements(INITIAL_SCHEMA_SQL)) {
      await adapter.prepare(statement).run();
    }
    await adapter
      .prepare(
        "INSERT INTO monitors (id, name, type, interval_seconds, rev, created_at, updated_at) VALUES (?, ?, 'push', 60, ?, 1, 1)",
      )
      .bind("legacy-monitor", "Watchdog - Legacy", "legacy-rev")
      .run();
    const tablesBefore = await adapter
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .all();
    assert.equal(tablesBefore.results.length, 0);

    assert.deepEqual(await applyMigrations(adapter), ALL_IDS);

    const monitor = await adapter
      .prepare("SELECT name FROM monitors WHERE id = 'legacy-monitor'")
      .first<{ name: string }>();
    assert.equal(monitor?.name, "Watchdog - Legacy");
    await adapter
      .prepare("INSERT INTO settings (key, value) VALUES ('visibility', 'details')")
      .run();
    const applied = await adapter
      .prepare("SELECT id FROM schema_migrations ORDER BY id")
      .all<{ id: string }>();
    assert.deepEqual(
      applied.results.map((row) => row.id),
      ALL_IDS,
    );
  } finally {
    adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed migration is rolled back and not recorded", async () => {
  const adapter = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(adapter);
    await assert.rejects(
      applyMigrations(adapter, [
        {
          id: "0099_broken",
          sql: "CREATE TABLE half_done (id TEXT); INSERT INTO missing_table VALUES (1);",
        },
      ]),
    );
    const recorded = await adapter
      .prepare("SELECT id FROM schema_migrations WHERE id = '0099_broken'")
      .first();
    assert.equal(recorded, null);
    const table = await adapter
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'half_done'")
      .first();
    assert.equal(table, null);
  } finally {
    adapter.close();
  }
});

test("the Node server applies migrations at startup and serves the admin API", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-node-"));
  const file = join(dir, "canary.db");
  const saved = {
    DATABASE_PATH: process.env.DATABASE_PATH,
    ADMIN_TOKEN: process.env.ADMIN_TOKEN,
    ALLOWED_CLIENTS: process.env.ALLOWED_CLIENTS,
  };
  process.env.DATABASE_PATH = file;
  process.env.ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
  process.env.ALLOWED_CLIENTS = "127.0.0.1";
  const server = startServer({ port: 0 });
  try {
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const response = await globalThis.fetch(`http://127.0.0.1:${port}/api/v1/monitors`, {
      headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { monitors: [] });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const adapter = createSqliteAdapter(file);
  try {
    const applied = await adapter
      .prepare("SELECT id FROM schema_migrations ORDER BY id")
      .all<{ id: string }>();
    assert.deepEqual(
      applied.results.map((row) => row.id),
      ALL_IDS,
    );
  } finally {
    adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Node database from the version before tracking, with 0001 and 0004, is upgraded and keeps its scheduler row", async () => {
  // The previous Node runner applied 0001 and 0004 at startup, untracked.
  const adapter = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(adapter, INITIAL_SCHEMA_SQL);
    await applyMigrations(adapter, SCHEDULER_SCHEMA_SQL);
    await adapter.prepare("UPDATE scheduler_state SET last_run_at = 12345 WHERE id = 1").run();
    assert.deepEqual(await applyMigrations(adapter), ALL_IDS);
    const row = await adapter.prepare("SELECT last_run_at FROM scheduler_state WHERE id = 1").first<{ last_run_at: number }>();
    assert.equal(row?.last_run_at, 12345, "re-running 0004 keeps the scheduler's row");
    assert.deepEqual(await applyMigrations(adapter), [], "a second run does nothing");
    await adapter.prepare("SELECT paused_until FROM monitors").all();
    await adapter.prepare("SELECT key FROM settings").all();
  } finally {
    adapter.close();
  }
});

/** Indexes and tables a 0005 upgrade changes. */
async function alertSchema(adapter: DbAdapter): Promise<{ index: boolean; status: boolean }> {
  const rows = await adapter
    .prepare("SELECT name FROM sqlite_master WHERE name IN ('idx_alerts_pending', 'alert_status')")
    .all<{ name: string }>();
  const names = rows.results.map((row) => row.name);
  return { index: names.includes("idx_alerts_pending"), status: names.includes("alert_status") };
}

for (const backend of ["sqlite", "d1"] as const) {
  test(`0005 upgrades a database migrated by the previous version and marks its stored alerts never to be sent [${backend}]`, async () => {
    const d1 = backend === "d1" ? await createD1Backend({ migrate: false }) : null;
    const sqlite = backend === "sqlite" ? createSqliteAdapter(":memory:") : null;
    const adapter: DbAdapter = d1?.adapter ?? sqlite!;
    try {
      // The previous version: 0001 to 0004 recorded, an alert waiting.
      assert.deepEqual(await applyMigrations(adapter, MIGRATIONS.slice(0, 4)), ALL_IDS.slice(0, 4));
      assert.deepEqual(await alertSchema(adapter), { index: true, status: false });
      await adapter.prepare("INSERT INTO monitors (id, name, type, interval_seconds, rev, created_at, updated_at) VALUES ('m', 'Watchdog - Example', 'push', 60, 'r', 0, 0)").run();
      const insertAlert = () =>
        adapter
          .prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, next_attempt_at) VALUES ('m', 'up', 'down', 'x', 1, 1)")
          .run();
      await insertAlert();
      assert.deepEqual(await applyMigrations(adapter), [
        "0005_alerts",
        "0006_ignore_tls",
        "0007_maintenance_windows",
        "0008_standby",
        "0009_monitor_group",
        "0010_keyword",
        "0011_sync",
        "0012_agent",
        "0014_discord_ntfy",
        "0015_body_checks",
        "0016_down_reminders",
        "0018_maintenance_switch",
        "0019_request_headers",
        "0021_failures_for_down",
        "0022_on_public_page",
        "0023_telegram_message",
        "0024_fallback_email",
      ]);
      assert.deepEqual(await alertSchema(adapter), { index: false, status: true });
      assert.deepEqual(await applyMigrations(adapter), [], "applied once");
      // The previous version only inserts alerts, the same statement as the
      // state engine's, so it keeps working while 0005 is applied under it.
      await insertAlert();
      const marks = await adapter.prepare("SELECT sent_at FROM alerts ORDER BY id").all<{ sent_at: number | null }>();
      // The alert stored before 0005 is marked never to be sent; the one the
      // previous version stores after it waits to be sent.
      assert.deepEqual(marks.results.map((row) => row.sent_at), [0, null]);
    } finally {
      sqlite?.close();
      await d1?.close();
    }
  });
}

for (const backend of ["sqlite", "d1"] as const) {
  test(`0014 applies to a database that already has 0015, keeping its monitors [${backend}]`, async () => {
    const d1 = backend === "d1" ? await createD1Backend({ migrate: false }) : null;
    const sqlite = backend === "sqlite" ? createSqliteAdapter(":memory:") : null;
    const adapter: DbAdapter = d1?.adapter ?? sqlite!;
    const fresh = createSqliteAdapter(":memory:");
    const columns = async (db: DbAdapter) =>
      (await db.prepare("SELECT name, type, \"notnull\" AS not_null, dflt_value FROM pragma_table_info('monitors') ORDER BY name").all()).results.map((row) => ({ ...(row as object) }));
    const read = () => adapter.prepare("SELECT * FROM monitors").first<Record<string, unknown>>();
    try {
      // An install that was updated to 0015 before 0014 existed.
      await applyMigrations(adapter, MIGRATIONS.filter((m) => m.id !== "0014_discord_ntfy"));
      await adapter
        .prepare("INSERT INTO monitors (id, name, type, interval_seconds, url, keyword, keyword_inverted, json_path, json_value, notify_type, notify_webhook_url, rev, created_at, updated_at) VALUES ('m', 'Example', 'pull', 60, 'https://example.com/', 'error', 1, 'status', 'ok', 'webhook', 'https://example.com/hook', 'r', 0, 0)")
        .run();
      const before = await read();
      assert.deepEqual(await applyMigrations(adapter), ["0014_discord_ntfy"]);
      assert.deepEqual({ ...(await read()) }, { ...before, notify_service: null, notify_ntfy_token: null });
      await applyMigrations(fresh);
      assert.deepEqual(await columns(adapter), await columns(fresh), "same columns as a new install");
      assert.deepEqual(await applyMigrations(adapter), [], "applied once");
    } finally {
      fresh.close();
      sqlite?.close();
      await d1?.close();
    }
  });
}

for (const backend of ["sqlite", "d1"] as const) {
  test(`0016 applies to a database that already has a later migration, and leaves reminders off [${backend}]`, async () => {
    const d1 = backend === "d1" ? await createD1Backend({ migrate: false }) : null;
    const sqlite = backend === "sqlite" ? createSqliteAdapter(":memory:") : null;
    const adapter: DbAdapter = d1?.adapter ?? sqlite!;
    try {
      const later = { id: "0018_example", sql: "ALTER TABLE maintenance_windows ADD COLUMN example INTEGER;" };
      await applyMigrations(adapter, [...MIGRATIONS.filter((m) => m.id < "0016"), later]);
      await adapter.prepare("INSERT INTO monitors (id, name, type, interval_seconds, rev, created_at, updated_at) VALUES ('m', 'Example', 'push', 60, 'r', 0, 0)").run();
      assert.ok((await applyMigrations(adapter)).includes("0016_down_reminders"));
      assert.equal((await adapter.prepare("SELECT remind_hours FROM monitors").first<{ remind_hours: number | null }>())?.remind_hours, null);
    } finally {
      sqlite?.close();
      await d1?.close();
    }
  });
}

for (const backend of ["sqlite", "d1"] as const) {
  test(`0019 applies before or after later migrations, and the previous version's writes keep working [${backend}]`, async () => {
    const d1 = backend === "d1" ? await createD1Backend({ migrate: false }) : null;
    const sqlite = backend === "sqlite" ? createSqliteAdapter(":memory:") : null;
    const adapter: DbAdapter = d1?.adapter ?? sqlite!;
    const insert = (id: string) =>
      adapter.prepare("INSERT INTO monitors (id, name, type, interval_seconds, rev, created_at, updated_at) VALUES (?, 'Example', 'pull', 60, 'r', 0, 0)").bind(id).run();
    try {
      const later = { id: "0022_example", sql: "ALTER TABLE monitors ADD COLUMN example INTEGER;" };
      await applyMigrations(adapter, MIGRATIONS.filter((m) => m.id !== "0019_request_headers"));
      await insert("before");
      assert.deepEqual(await applyMigrations(adapter), ["0019_request_headers"]);
      assert.deepEqual(await applyMigrations(adapter, [...MIGRATIONS, later]), ["0022_example"]);
      await insert("after");
      const rows = await adapter.prepare("SELECT basic_auth, request_headers FROM monitors").all<Record<string, unknown>>();
      assert.deepEqual(rows.results.map((row) => ({ ...row })), Array(2).fill({ basic_auth: null, request_headers: null }));
    } finally {
      sqlite?.close();
      await d1?.close();
    }
  });
}

test("0005 applies after 0006 on D1, keeping stored alerts unsent", async () => {
  const d1 = await createD1Backend({ migrate: false });
  try {
    // 0008, 0012, 0023 and 0024 add columns to 0005's table, so they wait for 0005 too.
    await applyMigrations(d1.adapter, MIGRATIONS.filter((m) => m.id !== "0005_alerts" && m.id !== "0008_standby" && m.id !== "0012_agent" && m.id !== "0023_telegram_message" && m.id !== "0024_fallback_email"));
    await d1.adapter.prepare("INSERT INTO monitors (id, name, type, interval_seconds, rev, created_at, updated_at) VALUES ('m', 'Watchdog - Example', 'push', 60, 'r', 0, 0)").run();
    await d1.adapter.prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, next_attempt_at) VALUES ('m', 'up', 'down', 'x', 1, 1)").run();
    assert.deepEqual(await applyMigrations(d1.adapter), ["0005_alerts", "0008_standby", "0012_agent", "0023_telegram_message", "0024_fallback_email"]);
    assert.deepEqual(await alertSchema(d1.adapter), { index: false, status: true });
    const row = await d1.adapter.prepare("SELECT sent_at FROM alerts").first<{ sent_at: number | null }>();
    assert.equal(row?.sent_at, 0);
  } finally {
    await d1.close();
  }
});

test("0005 applies after 0006, as on production, which has 0006 without 0005", async () => {
  // 0008, 0012, 0023 and 0024 add columns to 0005's table, so they come after 0005 in both cases.
  const withoutFive = MIGRATIONS.filter((m) => m.id !== "0005_alerts" && m.id !== "0008_standby" && m.id !== "0012_agent" && m.id !== "0023_telegram_message" && m.id !== "0024_fallback_email");
  const later = createSqliteAdapter(":memory:");
  const together = createSqliteAdapter(":memory:");
  try {
    // 0006 first, then 0005 lands with this version.
    await applyMigrations(later, withoutFive);
    assert.deepEqual(await applyMigrations(later), ["0005_alerts", "0008_standby", "0012_agent", "0023_telegram_message", "0024_fallback_email"]);
    // Both in order on a new database.
    assert.deepEqual((await applyMigrations(together)).slice(4, 8), ["0005_alerts", "0006_ignore_tls", "0007_maintenance_windows", "0008_standby"]);
    for (const adapter of [later, together]) {
      const column = await adapter
        .prepare("SELECT dflt_value, \"notnull\" AS not_null FROM pragma_table_info('monitors') WHERE name = 'ignore_tls'")
        .first<{ dflt_value: string; not_null: number }>();
      assert.deepEqual({ ...column }, { dflt_value: "0", not_null: 1 });
      assert.deepEqual(await alertSchema(adapter), { index: false, status: true });
    }
  } finally {
    later.close();
    together.close();
  }
});

test("0018 keeps stored windows on, also ones the previous version stores afterwards", async () => {
  const adapter = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(adapter, MIGRATIONS.filter((m) => m.id !== "0018_maintenance_switch"));
    const insert = (id: string) =>
      adapter.prepare("INSERT INTO maintenance_windows (id, name, mode, starts_at, ends_at, created_at, updated_at) VALUES (?, 'Window - Example', 'once', 1, 2, 1, 1)").bind(id).run();
    await insert("before");
    assert.deepEqual(await applyMigrations(adapter), ["0018_maintenance_switch"]);
    await insert("after");
    const rows = await adapter.prepare("SELECT enabled FROM maintenance_windows").all<{ enabled: number }>();
    assert.deepEqual(rows.results.map((row) => row.enabled), [1, 1]);
  } finally {
    adapter.close();
  }
});

test("0021 gives every stored monitor 2, also one the previous version adds or edits afterwards", async () => {
  const adapter = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(adapter, MIGRATIONS.filter((m) => m.id !== "0021_failures_for_down"));
    const insert = (id: string) =>
      adapter.prepare("INSERT INTO monitors (id, name, type, interval_seconds, url, fail_count, rev, created_at, updated_at) VALUES (?, 'Site - Example', 'pull', 60, 'https://example.com/', 1, 'r', 0, 0)").bind(id).run();
    await insert("before");
    // 0016 to 0020 are not there yet and come later; migrations are recorded by id.
    assert.deepEqual(await applyMigrations(adapter), ["0021_failures_for_down"]);
    await insert("after");
    await adapter.prepare("UPDATE monitors SET failures_for_down = 5 WHERE id = 'before'").run();
    await adapter.prepare("UPDATE monitors SET name = 'Renamed', fail_count = 0 WHERE id = 'before'").run();
    const rows = await adapter.prepare("SELECT id, failures_for_down AS n FROM monitors ORDER BY id").all<{ id: string; n: number }>();
    assert.deepEqual(rows.results.map((row) => [row.id, row.n]), [["after", 2], ["before", 5]]);
    const later = { id: "0016_later", sql: "ALTER TABLE monitors ADD COLUMN later_column TEXT;" };
    assert.deepEqual(await applyMigrations(adapter, [...MIGRATIONS.slice(0, -1), later, MIGRATIONS.at(-1)!]), ["0016_later"]);
  } finally {
    adapter.close();
  }
});

test("0022 shows every stored monitor, also one the previous version adds afterwards", async () => {
  const adapter = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(adapter, MIGRATIONS.filter((m) => m.id !== "0022_on_public_page"));
    const insert = (id: string) =>
      adapter.prepare("INSERT INTO monitors (id, name, type, interval_seconds, rev, created_at, updated_at) VALUES (?, 'Job - Example', 'push', 60, 'r', 0, 0)").bind(id).run();
    await insert("before");
    assert.deepEqual(await applyMigrations(adapter), ["0022_on_public_page"]);
    await insert("after");
    const rows = await adapter.prepare("SELECT on_public_page AS shown FROM monitors").all<{ shown: number }>();
    assert.deepEqual(rows.results.map((row) => row.shown), [1, 1]);
  } finally {
    adapter.close();
  }
});

test("0007 is additive: the previous version's queries keep working on a migrated database", async () => {
  const adapter = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(adapter, MIGRATIONS.filter((migration) => migration.id !== "0007_maintenance_windows" && migration.id !== "0011_sync" && migration.id !== "0018_maintenance_switch"));
    await adapter
      .prepare(
        "INSERT INTO monitors (id, name, type, interval_seconds, rev, created_at, updated_at) VALUES ('m', 'Watchdog - Example', 'push', 60, 'r', 1, 1)",
      )
      .run();
    // The previous version pauses by updating only its own columns.
    await adapter
      .prepare("UPDATE monitors SET paused = 1, paused_until = 100 WHERE id = 'm' AND rev = 'r'")
      .run();
    assert.deepEqual(await applyMigrations(adapter), ["0007_maintenance_windows", "0011_sync", "0018_maintenance_switch"]);

    const migrated = await adapter
      .prepare("SELECT * FROM monitors WHERE id = 'm'")
      .first<Record<string, unknown>>();
    assert.equal(migrated?.paused, 1);
    assert.equal(migrated?.paused_until, 100);
    assert.equal(migrated?.pause_reason, null, "an old pause reads as a manual pause");

    // The previous version's update still works and leaves the new column alone.
    await adapter
      .prepare("UPDATE monitors SET paused = 0, paused_until = NULL, rev = 'r2' WHERE id = 'm' AND rev = 'r'")
      .run();
    const resumed = await adapter
      .prepare("SELECT paused, pause_reason FROM monitors WHERE id = 'm'")
      .first<{ paused: number; pause_reason: string | null }>();
    assert.equal(resumed?.paused, 0);

    const tables = await adapter
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'maintenance_windows'")
      .all();
    assert.equal(tables.results.length, 1);
    await adapter
      .prepare(
        "UPDATE monitors SET paused = 1, paused_until = 200, pause_reason = 'maintenance', rev = 'r3' WHERE id = 'm'",
      )
      .run();
    const maintenance = await adapter
      .prepare("SELECT pause_reason FROM monitors WHERE id = 'm'")
      .first<{ pause_reason: string | null }>();
    assert.equal(maintenance?.pause_reason, "maintenance");
  } finally {
    adapter.close();
  }
});

for (const backend of ["d1", "sqlite"] as const) {
  test(`0010 adds an empty keyword under the previous version, which keeps writing monitors [${backend}]`, async () => {
    const d1 = backend === "d1" ? await createD1Backend({ migrate: false }) : null;
    const sqlite = backend === "sqlite" ? createSqliteAdapter(":memory:") : null;
    const adapter: DbAdapter = d1?.adapter ?? sqlite!;
    try {
      await applyMigrations(adapter, MIGRATIONS.filter((m) => m.id !== "0010_keyword"));
      const insert = (id: string) =>
        adapter
          .prepare("INSERT INTO monitors (id, name, type, interval_seconds, ignore_tls, rev, created_at, updated_at) VALUES (?, 'Watchdog - Example', 'pull', 60, 0, 'r', 0, 0)")
          .bind(id)
          .run();
      await insert("before");
      assert.deepEqual(await applyMigrations(adapter), ["0010_keyword"]);
      // The previous version's statements name their columns, so they still work.
      await insert("after");
      await adapter.prepare("UPDATE monitors SET name = 'Watchdog - Renamed', rev = 's' WHERE id = 'after' AND rev = 'r'").run();
      const rows = await adapter.prepare("SELECT id, keyword FROM monitors ORDER BY id").all<{ id: string; keyword: string | null }>();
      assert.deepEqual(rows.results.map((row) => ({ ...row })), [
        { id: "after", keyword: null },
        { id: "before", keyword: null },
      ]);
      // The new column holds text and is kept by updates that do not name it.
      await adapter.prepare("UPDATE monitors SET keyword = 'ok' WHERE id = 'before'").run();
      await adapter.prepare("UPDATE monitors SET name = 'Watchdog - Renamed' WHERE id = 'before'").run();
      const kept = await adapter.prepare("SELECT keyword FROM monitors WHERE id = 'before'").first<{ keyword: string | null }>();
      assert.equal(kept?.keyword, "ok");
    } finally {
      sqlite?.close();
      await d1?.close();
    }
  });

  test(`0010 applies before 0009 when 0009 is missing, and both stay additive [${backend}]`, async () => {
    const d1 = backend === "d1" ? await createD1Backend({ migrate: false }) : null;
    const sqlite = backend === "sqlite" ? createSqliteAdapter(":memory:") : null;
    const adapter: DbAdapter = d1?.adapter ?? sqlite!;
    try {
      await applyMigrations(adapter, MIGRATIONS.filter((m) => m.id !== "0009_monitor_group"));
      assert.deepEqual(await applyMigrations(adapter), ["0009_monitor_group"]);
      const columns = await adapter
        .prepare("SELECT name FROM pragma_table_info('monitors') WHERE name IN ('keyword', 'group_name') ORDER BY name")
        .all<{ name: string }>();
      assert.deepEqual(columns.results.map((row) => row.name), ["group_name", "keyword"]);
    } finally {
      sqlite?.close();
      await d1?.close();
    }
  });
}

for (const backend of ["d1", "sqlite"] as const) {
  test(`0009 adds an empty group under the previous version, which keeps writing monitors [${backend}]`, async () => {
    const d1 = backend === "d1" ? await createD1Backend({ migrate: false }) : null;
    const sqlite = backend === "sqlite" ? createSqliteAdapter(":memory:") : null;
    const adapter: DbAdapter = d1?.adapter ?? sqlite!;
    try {
      await applyMigrations(adapter, MIGRATIONS.filter((m) => m.id !== "0009_monitor_group"));
      const insert = (id: string) =>
        adapter
          .prepare("INSERT INTO monitors (id, name, type, interval_seconds, ignore_tls, rev, created_at, updated_at) VALUES (?, 'Watchdog - Example', 'push', 60, 0, 'r', 0, 0)")
          .bind(id)
          .run();
      await insert("before");
      assert.deepEqual(await applyMigrations(adapter), ["0009_monitor_group"]);
      // The previous version's statements name their columns, so they still work.
      await insert("after");
      await adapter.prepare("UPDATE monitors SET name = 'Watchdog - Renamed', rev = 's' WHERE id = 'after' AND rev = 'r'").run();
      const rows = await adapter.prepare("SELECT id, group_name FROM monitors ORDER BY id").all<{ id: string; group_name: string | null }>();
      assert.deepEqual(rows.results.map((row) => ({ ...row })), [
        { id: "after", group_name: null },
        { id: "before", group_name: null },
      ]);
    } finally {
      sqlite?.close();
      await d1?.close();
    }
  });
}
