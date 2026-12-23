import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  INITIAL_SCHEMA_SQL,
  SCHEDULER_SCHEMA_SQL,
  MIGRATIONS,
  SETTINGS_SCHEMA_SQL,
  TIMED_PAUSE_SCHEMA_SQL,
  applyMigrations,
  splitStatements,
} from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import { startServer } from "../src/node.ts";
import { createD1Backend } from "./helpers/backends.ts";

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
  assert.deepEqual(
    MIGRATIONS.map((migration) => migration.id),
    ["0001_init", "0002_settings", "0003_timed_pause", "0004_scheduler"],
  );
});

test("migrations are recorded and not applied twice on sqlite", async () => {
  const adapter = createSqliteAdapter(":memory:");
  try {
    assert.deepEqual(await applyMigrations(adapter), ["0001_init", "0002_settings", "0003_timed_pause", "0004_scheduler"]);
    assert.deepEqual(await applyMigrations(adapter), []);
    const applied = await adapter
      .prepare("SELECT id FROM schema_migrations ORDER BY id")
      .all<{ id: string }>();
    assert.deepEqual(
      applied.results.map((row) => row.id),
      ["0001_init", "0002_settings", "0003_timed_pause", "0004_scheduler"],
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
      ["0001_init", "0002_settings", "0003_timed_pause", "0004_scheduler"],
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

    assert.deepEqual(await applyMigrations(adapter), ["0001_init", "0002_settings", "0003_timed_pause", "0004_scheduler"]);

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
      ["0001_init", "0002_settings", "0003_timed_pause", "0004_scheduler"],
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
      ["0001_init", "0002_settings", "0003_timed_pause", "0004_scheduler"],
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
    assert.deepEqual(await applyMigrations(adapter), ["0001_init", "0002_settings", "0003_timed_pause", "0004_scheduler"]);
    const row = await adapter.prepare("SELECT last_run_at FROM scheduler_state WHERE id = 1").first<{ last_run_at: number }>();
    assert.equal(row?.last_run_at, 12345, "re-running 0004 keeps the scheduler's row");
    assert.deepEqual(await applyMigrations(adapter), [], "a second run does nothing");
    await adapter.prepare("SELECT paused_until FROM monitors").all();
    await adapter.prepare("SELECT key FROM settings").all();
  } finally {
    adapter.close();
  }
});
