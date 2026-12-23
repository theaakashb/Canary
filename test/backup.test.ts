// Tests of src/backup.ts, the Docker / Node backup and restore tool, on real
// SQLite databases.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, truncateSync, utimesSync, writeFileSync, writeSync, closeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, test } from "node:test";
import { BackupError, backup, inUse, listBackups, problemWith, restore, type Paths, type RestoreStep } from "../src/backup.ts";
import { MIGRATIONS, applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";

const tool = join(import.meta.dirname, "..", "src", "backup.ts");

let root: string;
let count = 0;
let paths: Paths;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "canary-backup-"));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A Canary database with a marker in `settings`, closed cleanly. */
async function makeDatabase(path: string, marker: string, migrations = MIGRATIONS): Promise<void> {
  const db = createSqliteAdapter(path);
  await applyMigrations(db, migrations);
  await db.prepare("INSERT INTO settings (key, value) VALUES ('test_marker', ?)").bind(marker).run();
  db.close();
}

function setMarker(path: string, marker: string): void {
  const db = new DatabaseSync(path);
  db.prepare("UPDATE settings SET value = ? WHERE key = 'test_marker'").run(marker);
  db.close();
}

function marker(path: string): string | undefined {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT value FROM settings WHERE key = 'test_marker'").get() as { value: string } | undefined)?.value;
  } finally {
    db.close();
  }
}

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, second));

beforeEach(async () => {
  const dir = join(root, `case-${count++}`);
  mkdirSync(dir);
  paths = { database: join(dir, "canary.db"), backups: join(dir, "backups") };
  await makeDatabase(paths.database, "first");
});

test("a backup is one checked file with a dated name, and leaves nothing unfinished", () => {
  const path = backup(paths, at(0));
  assert.match(path, /backups\/canary-20260101-120000\.db$/);
  assert.equal(problemWith(path), null);
  assert.equal(marker(path), "first");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(paths.backups).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(paths.backups), ["canary-20260101-120000.db"]);
  assert.throws(() => backup(paths, at(0)), /already exists/);
  backup(paths, at(1));
  assert.deepEqual(listBackups(paths), ["canary-20260101-120000.db", "canary-20260101-120001.db"]);
});

test("a backup includes what is still only in the WAL", () => {
  const writer = new DatabaseSync(paths.database);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  writer.prepare("UPDATE settings SET value = 'in the wal' WHERE key = 'test_marker'").run();
  assert.ok(statSync(`${paths.database}-wal`).size > 0, "the WAL holds the change");
  const path = backup(paths, at(0));
  writer.close();
  assert.equal(marker(path), "in the wal");
});

test("a backup taken while another process writes is consistent", async () => {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS load (n INTEGER, pad TEXT)");
    const insert = db.prepare("INSERT INTO load VALUES (?, ?)");
    let n = 0;
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      db.exec("BEGIN"); for (let i = 0; i < 50; i++) insert.run(++n, "x".repeat(200)); db.exec("COMMIT");
    }`;
  const child = spawn(process.execPath, ["-e", script, paths.database], { stdio: "inherit" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const counts: number[] = [];
  for (let second = 0; second < 5; second++) {
    const path = backup(paths, at(second));
    assert.equal(problemWith(path), null);
    const db = new DatabaseSync(path, { readOnly: true });
    const row = db.prepare("SELECT count(*) AS c, max(n) AS m FROM load").get() as { c: number; m: number };
    db.close();
    assert.equal(row.c, row.m, "whole transactions only");
    assert.equal(row.c % 50, 0, "whole transactions only");
    counts.push(row.c);
  }
  await new Promise((resolve) => child.on("exit", resolve));
  assert.ok(counts.at(-1)! > counts[0]!, `the writer kept writing: ${counts.join(", ")}`);
});

test("a failed write keeps no backup and says so", () => {
  mkdirSync(paths.backups, { mode: 0o700 });
  chmodSync(paths.backups, 0o500);
  try {
    assert.throws(() => backup(paths, at(0)), (error: unknown) => error instanceof BackupError && /The copy failed/.test(error.message));
  } finally {
    chmodSync(paths.backups, 0o700);
  }
  assert.deepEqual(readdirSync(paths.backups), []);
});

test("damaged, empty, foreign and newer files are refused, and nothing is changed", () => {
  const good = backup(paths, at(0));
  mkdirSync(join(paths.backups, "bad"));
  const bytes = readFileSync(good);
  const damaged = join(paths.backups, "bad", "damaged.db");
  const garbage = Buffer.from(bytes);
  garbage.fill(0x41, 4096 * 2, 4096 * 3);
  writeFileSync(damaged, garbage);
  const cut = join(paths.backups, "bad", "cut.db");
  writeFileSync(cut, bytes.subarray(0, bytes.length - 4096));
  const empty = join(paths.backups, "bad", "empty.db");
  writeFileSync(empty, "");
  const text = join(paths.backups, "bad", "text.db");
  writeFileSync(text, "not a database at all\n".repeat(200));
  const foreign = join(paths.backups, "bad", "foreign.db");
  const other = new DatabaseSync(foreign);
  other.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
  other.close();
  const newer = join(paths.backups, "bad", "newer.db");
  writeFileSync(newer, bytes);
  const db = new DatabaseSync(newer);
  db.exec("INSERT INTO schema_migrations (id, applied_at) VALUES ('9999_future', 0)");
  db.close();

  setMarker(paths.database, "live");
  for (const [file, reason] of [
    [damaged, /damaged|cannot be read/],
    [cut, /damaged|cannot be read/],
    [empty, /empty/],
    [text, /cannot be read/],
    [foreign, /not a Canary database/],
    [newer, /newer version/],
  ] as const) {
    assert.throws(() => restore(paths, file), (error: unknown) => error instanceof BackupError && reason.test(error.message) && /Nothing was changed/.test(error.message), file);
    assert.equal(marker(paths.database), "live", file);
  }
  assert.deepEqual(readdirSync(join(paths.database, "..")).filter((name) => name.startsWith("before-restore-")), []);
});

test("a mistyped name or path lists the backups", () => {
  backup(paths, at(0));
  assert.throws(() => restore(paths, "canary-20260101-12000.db"), /There is no backup canary-20260101-12000\.db\. Your backups:\ncanary-20260101-120000\.db/);
  assert.throws(() => restore(paths, "/data/backups/nothing.db"), /There is no backup/);
});

test("a restore refuses while Canary has the database open", async () => {
  const path = backup(paths, at(0));
  const running = createSqliteAdapter(paths.database);
  await running.prepare("UPDATE settings SET value = 'live' WHERE key = 'test_marker'").run();
  try {
    assert.throws(() => restore(paths, path), /Canary is still running/);
  } finally {
    running.close();
  }
  assert.equal(marker(paths.database), "live");
});

test("a restore refuses while another process has a healthy database open", async () => {
  const path = backup(paths, at(0));
  const child = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = WAL");
    db.prepare("SELECT 1").get();
    console.log("open");
    setTimeout(() => db.close(), 60_000);`, paths.database], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((resolve) => child.stdout.once("data", resolve));
    assert.equal(inUse(paths.database), true);
    assert.throws(() => restore(paths, path), /Canary is still running/);
  } finally {
    child.kill();
  }
  await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(inUse(paths.database), false);
});

test("a restore checks again before it moves the live database", () => {
  const path = backup(paths, at(0));
  setMarker(paths.database, "live");
  let started: DatabaseSync | undefined;
  try {
    assert.throws(
      () =>
        restore(paths, path, {
          now: at(10),
          beforeSetAside: () => {
            // Canary is started while the copy is made.
            started = new DatabaseSync(paths.database);
            started.exec("PRAGMA journal_mode = WAL");
            started.prepare("SELECT 1").get();
          },
        }),
      /Canary is still running/,
    );
  } finally {
    started?.close();
  }
  assert.equal(marker(paths.database), "live");
  const dir = join(paths.database, "..");
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("before-restore-") || name.endsWith(".restoring")), []);
});

/** Ways the live database can be damaged; each must be set aside, not reported as running. */
const DAMAGE: [string, (database: string) => void][] = [
  ["header zeroed", (db) => overwrite(db, 0, Buffer.alloc(4096))],
  ["header overwritten", (db) => overwrite(db, 0, Buffer.alloc(100, 0x41))],
  ["table list on page 1 overwritten", (db) => overwrite(db, 100, Buffer.alloc(3996, 0x41))],
  ["later pages overwritten", (db) => overwrite(db, 4096 * 2, Buffer.alloc(4096 * 4, 0x41))],
  ["random WAL", (db) => writeFileSync(`${db}-wal`, Buffer.alloc(64 * 1024, 0x5a))],
  ["empty file", (db) => truncateSync(db, 0)],
  ["cut off", (db) => truncateSync(db, 4096 + 100)],
];

function overwrite(path: string, offset: number, bytes: Buffer): void {
  const fd = openSync(path, "r+");
  writeSync(fd, bytes, 0, bytes.length, offset);
  closeSync(fd);
}

for (const [kind, damage] of DAMAGE) {
  test(`a restore over a damaged live database (${kind}) sets it aside and goes on`, () => {
    const path = backup(paths, at(0));
    damage(paths.database);
    const damagedBytes = readFileSync(paths.database);
    assert.equal(inUse(paths.database), false);
    const result = restore(paths, path, { now: at(10) });
    assert.equal(marker(paths.database), "first");
    assert.equal(problemWith(paths.database), null);
    assert.ok(result.replaced !== null);
    assert.ok(existsSync(join(result.replaced, "canary.db")), "the damaged file is kept");
    if (kind !== "random WAL") assert.equal(readFileSync(join(result.replaced, "canary.db")).length, damagedBytes.length);
  });
}

/** Folders and files a restore leaves next to the live database. */
function leftovers(): string[] {
  return readdirSync(join(paths.database, "..")).filter((name) => name.startsWith("before-restore-") || name.endsWith(".restoring"));
}

for (const mode of [0o000, 0o444]) {
  test(`a restore refuses, and changes nothing, when it cannot tell whether Canary is running (mode ${mode.toString(8)})`, () => {
    const path = backup(paths, at(0));
    setMarker(paths.database, "live");
    chmodSync(paths.database, mode);
    try {
      assert.throws(
        () => restore(paths, path, { now: at(10) }),
        (error: unknown) =>
          error instanceof BackupError &&
          /Could not check whether Canary is running/.test(error.message) &&
          /Nothing was changed/.test(error.message) &&
          /move canary\.db and canary\.db-wal out of .* by hand/.test(error.message),
      );
    } finally {
      chmodSync(paths.database, 0o600);
    }
    assert.equal(marker(paths.database), "live");
    assert.deepEqual(leftovers(), []);
  });
}

test("a restore that cannot check again before it moves the live database removes its copy", () => {
  const path = backup(paths, at(0));
  setMarker(paths.database, "live");
  try {
    assert.throws(
      () => restore(paths, path, { now: at(10), beforeSetAside: () => chmodSync(paths.database, 0o000) }),
      /Could not check whether Canary is running/,
    );
  } finally {
    chmodSync(paths.database, 0o600);
  }
  assert.equal(marker(paths.database), "live");
  assert.deepEqual(leftovers(), []);
});

test("a restore refuses while a starting Canary holds a database that is still empty", () => {
  const path = backup(paths, at(0));
  truncateSync(paths.database, 0);
  const starting = new DatabaseSync(paths.database);
  starting.exec("BEGIN EXCLUSIVE");
  try {
    assert.equal(inUse(paths.database), true);
    assert.throws(() => restore(paths, path), /Canary is still running/);
  } finally {
    starting.exec("ROLLBACK");
    starting.close();
  }
  assert.equal(statSync(paths.database).size, 0);
  assert.deepEqual(leftovers(), []);
  assert.equal(inUse(paths.database), false);
  assert.equal(statSync(paths.database).size, 0, "the check leaves an empty file empty");
});

test("a restore over an empty database keeps a WAL that still holds data", () => {
  const path = backup(paths, at(0));
  truncateSync(paths.database, 0);
  const wal = Buffer.alloc(4096, 7);
  writeFileSync(`${paths.database}-wal`, wal);
  const { replaced } = restore(paths, path, { now: at(10) });
  assert.ok(replaced !== null);
  assert.deepEqual(readFileSync(join(replaced, "canary.db-wal")), wal);
  assert.equal(marker(paths.database), "first");
});

test("a restore also moves a leftover rollback journal aside", () => {
  const path = backup(paths, at(0));
  // A first byte of 0 is not a hot journal, so SQLite leaves the file alone.
  writeFileSync(`${paths.database}-journal`, Buffer.alloc(512));
  const result = restore(paths, path, { now: at(10) });
  assert.equal(existsSync(`${paths.database}-journal`), false);
  assert.ok(result.replaced !== null && existsSync(join(result.replaced, "canary.db-journal")));
  assert.equal(marker(paths.database), "first");
});

test("a restore over an empty database with a journal left by a killed first start puts the backup in place", () => {
  const path = backup(paths, at(0));
  truncateSync(paths.database, 0);
  writeFileSync(`${paths.database}-journal`, Buffer.alloc(4096, 0x41));
  restore(paths, path, { now: at(10) });
  assert.equal(existsSync(`${paths.database}-journal`), false);
  assert.equal(marker(paths.database), "first");
  assert.equal(problemWith(paths.database), null);
});

test("a backup removes only this tool's own unfinished copies, once they are an hour old", () => {
  mkdirSync(paths.backups, { mode: 0o700 });
  const old = new Date(at(0).getTime() - 2 * 3_600_000);
  const oldNames = ["canary-20260101-100000.db.partial", "canary-20260101-100000.db.partial-journal", "holiday.partial", "notes.db.partial"];
  for (const name of oldNames) {
    writeFileSync(join(paths.backups, name), "x");
    utimesSync(join(paths.backups, name), old, old);
  }
  const recent = "canary-20260101-115959.db.partial";
  writeFileSync(join(paths.backups, recent), "x");
  utimesSync(join(paths.backups, recent), at(-1), at(-1));
  backup(paths, at(0));
  assert.deepEqual(readdirSync(paths.backups).sort(), [recent, "canary-20260101-120000.db", "holiday.partial", "notes.db.partial"]);
});

test("a restore sets the live database aside and puts the backup in place; twice works too", () => {
  const name = "canary-20260101-120000.db";
  backup(paths, at(0));
  setMarker(paths.database, "changed");
  const first = restore(paths, name, { now: at(10) });
  assert.equal(marker(paths.database), "first");
  assert.equal(first.setAside.length, 1);
  assert.equal(marker(join(first.setAside[0]!, "canary.db")), "changed");
  // Twice in the same second: the first set-aside database is kept.
  const second = restore(paths, name, { now: at(10) });
  assert.equal(second.setAside.length, 2);
  assert.deepEqual(second.setAside.map((folder) => marker(join(folder, "canary.db"))), ["changed", "first"]);
  // After the clock went back, the folder named is still the one this restore made.
  const third = restore(paths, name, { now: at(5) });
  assert.equal(third.replaced, join(paths.database, "..", "before-restore-20260101-120005"));
  assert.equal(marker(paths.database), "first");
  assert.equal(problemWith(paths.database), null);
});

for (const step of ["checked", "staged", "set-aside-database", "set-aside"] as RestoreStep[]) {
  test(`a restore stopped after "${step}" can be run again, and nothing is lost`, () => {
    const name = "canary-20260101-120000.db";
    backup(paths, at(0));
    setMarker(paths.database, "changed");
    restore(paths, name, { now: at(10), stopAfter: step });
    const result = restore(paths, name, { now: at(10) });
    assert.equal(marker(paths.database), "first");
    const kept = result.setAside.map((folder) => join(folder, "canary.db")).filter((file) => existsSync(file));
    assert.deepEqual(kept.map(marker), ["changed"], "the replaced database is kept once");
  });
}

test("a backup from before a migration restores, and Canary migrates it on start", async () => {
  const dir = join(root, `case-${count++}`);
  mkdirSync(dir);
  const old: Paths = { database: join(dir, "canary.db"), backups: join(dir, "backups") };
  await makeDatabase(old.database, "old schema", MIGRATIONS.slice(0, 4));
  const path = backup(old, at(0));
  restore(paths, path, { now: at(10) });
  const db = createSqliteAdapter(paths.database);
  const applied = await applyMigrations(db);
  db.close();
  assert.deepEqual(applied, MIGRATIONS.slice(4).map((migration) => migration.id));
  assert.equal(marker(paths.database), "old schema");
});

test("the command line saves, lists and restores", () => {
  const env = { ...process.env, DATABASE_PATH: paths.database };
  const run = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], { env, encoding: "utf8" });
  const saved = run("backup");
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /Backup saved: canary-\d{8}-\d{6}\.db/);
  const name = listBackups(paths)[0]!;
  const listed = run("restore");
  assert.equal(listed.status, 0);
  assert.match(listed.stdout, new RegExp(`Your backups \\(times are UTC\\):\\n${name.replace(".", "\\.")}`));
  const wrong = run("restore", "nope.db");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /There is no backup nope\.db/);
  const restored = run("restore", name);
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /Restored .*Start Canary again\.\nThe database it replaced is in .*before-restore-/s);
});
