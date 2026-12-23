import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { INITIAL_SCHEMA_SQL, MIGRATIONS, applyMigrations, migrationFile } from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import type { DbAdapter } from "../src/db/types.ts";
import {
  createD1Backend,
  createSqliteBackend,
  insertMonitor,
  type TestBackend,
} from "./helpers/backends.ts";

let d1: TestBackend;
let sqlite: TestBackend;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
});

after(async () => {
  await d1.close();
  await sqlite.close();
});

test("D1Database satisfies DbAdapter structurally", () => {
  const assignable: (db: D1Database) => DbAdapter = (db) => db;
  assert.equal(typeof assignable, "function");
});

test("the D1 migration file matches the shared schema SQL", async () => {
  const file = await readFile(
    join(import.meta.dirname, "..", "migrations", "0001_init.sql"),
    "utf8",
  );
  assert.equal(file.trim(), INITIAL_SCHEMA_SQL.trim());
});

test("every D1 migration file matches its shared SQL, and none is missing", async () => {
  const files = (await readdir(join(import.meta.dirname, "..", "migrations"))).filter((name) =>
    name.endsWith(".sql"),
  );
  assert.deepEqual(files.sort(), MIGRATIONS.map(migrationFile).sort());
  for (const migration of MIGRATIONS) {
    const file = await readFile(join(import.meta.dirname, "..", "migrations", migrationFile(migration)), "utf8");
    assert.equal(file.trim(), migration.sql.trim(), migration.id);
  }
});

test("migrations are idempotent on both backends", async () => {
  for (const backend of [d1, sqlite]) {
    await applyMigrations(backend.adapter);
    await applyMigrations(backend.adapter);
  }
  const monitor = await insertMonitor(sqlite.adapter, { id: "after-remigrate" });
  assert.equal(monitor.id, "after-remigrate");
});

test("the schema has no raw heartbeat table", async () => {
  const result = await sqlite.adapter
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all<{ name: string }>();
  const names = result.results.map((row) => row.name);
  for (const expected of [
    "monitors",
    "rollup_hourly",
    "rollup_daily",
    "events",
    "alerts",
    "scheduler_state",
  ]) {
    assert.ok(names.includes(expected), `missing table ${expected}`);
  }
  assert.equal(
    names.some((name) => name.includes("heartbeat")),
    false,
  );
});

test("the node:sqlite adapter sets WAL, busy_timeout and foreign keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canary-sqlite-"));
  const adapter = createSqliteAdapter(join(dir, "canary.db"));
  try {
    const journal = await adapter.prepare("PRAGMA journal_mode").first<{ journal_mode: string }>();
    assert.equal(journal?.journal_mode, "wal");
    const timeout = await adapter.prepare("PRAGMA busy_timeout").first<{ timeout: number }>();
    assert.equal(timeout?.timeout, 5000);
    const foreignKeys = await adapter.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>();
    assert.equal(foreignKeys?.foreign_keys, 1);
  } finally {
    adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("node:sqlite batch runs in one transaction and rolls back on failure", async () => {
  const adapter = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(adapter);
    const monitor = await insertMonitor(adapter, { id: "rollback" });
    await assert.rejects(
      adapter.batch([
        adapter
          .prepare(
            "INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'up', 'down', 'first', 1)",
          )
          .bind(monitor.id),
        adapter
          .prepare(
            "INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'up', 'down', 'missing', 2)",
          )
          .bind("no-such-monitor"),
      ]),
    );
    const events = await adapter
      .prepare("SELECT COUNT(*) AS count FROM events")
      .first<{ count: number }>();
    assert.equal(events?.count, 0);
  } finally {
    adapter.close();
  }
});

test("node:sqlite adapter reports changed rows as rows_written, without index entries", async () => {
  const adapter = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(adapter);
    const monitor = await insertMonitor(adapter, { id: "writes" });
    const update = await adapter
      .prepare("UPDATE monitors SET name = ?, rev = ? WHERE id = ? AND rev = ?")
      .bind("Renamed", "new-rev", monitor.id, monitor.rev)
      .run();
    assert.equal(update.meta.changes, 1);
    assert.equal(update.meta.rows_written, 1);

    const stale = await adapter
      .prepare("UPDATE monitors SET name = ? WHERE id = ? AND rev = ?")
      .bind("Stale", monitor.id, monitor.rev)
      .run();
    assert.equal(stale.meta.changes, 0);
    assert.equal(stale.meta.rows_written, 0);

    // events has two indexes; D1 would count them, SQLite reports the row only.
    const indexed = await adapter
      .prepare(
        "INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'up', 'down', '', 1)",
      )
      .bind(monitor.id)
      .run();
    assert.equal(indexed.meta.rows_written, 1);
  } finally {
    adapter.close();
  }
});
