// Backup and restore for the Docker / Node target. SQLite does the copying,
// so the WAL, links and file owners do not matter. See docs/docker.md.
//
//   node dist-node/backup.js backup            while Canary runs
//   node dist-node/backup.js restore           lists the backups
//   node dist-node/backup.js restore <name>    while Canary is stopped
//
// Backups go to `backups/` next to the database (`/data/backups` in the
// image). Nothing is ever deleted except this tool's own unfinished copies.

import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { MIGRATIONS } from "./db/schema.ts";

const BACKUP_NAME = /^canary-\d{8}-\d{6}\.db$/;
const PARTIAL_NAME = /^canary-\d{8}-\d{6}\.db\.partial(-journal)?$/;
const KNOWN_MIGRATIONS = new Set(MIGRATIONS.map((migration) => migration.id));

export class BackupError extends Error {}

export interface Paths {
  database: string;
  backups: string;
}

export function pathsFromEnv(env: NodeJS.ProcessEnv = process.env): Paths {
  const database = env.DATABASE_PATH ?? "canary.db";
  return { database, backups: join(dirname(database), "backups") };
}

/** UTC date and time as `YYYYMMDD-HHMMSS`. */
export function stamp(now: Date = new Date()): string {
  return now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

function open(path: string, readOnly: boolean): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly });
  db.exec("PRAGMA busy_timeout = 5000");
  // A read-only container has no writable /tmp.
  db.exec("PRAGMA temp_store = MEMORY");
  return db;
}

/**
 * Why `path` is not a complete Canary database, or null when it is. Opened
 * read-only, so a checked file is never changed.
 */
export function problemWith(path: string): string | null {
  if (!existsSync(path)) return "the file does not exist";
  if (statSync(path).size === 0) return "the file is empty";
  let db: DatabaseSync | undefined;
  try {
    db = open(path, true);
    const integrity = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") return "the database is damaged";
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name),
    );
    if (!tables.has("monitors") || !tables.has("schema_migrations")) return "it is not a Canary database";
    const ids = (db.prepare("SELECT id FROM schema_migrations").all() as { id: string }[]).map((row) => row.id);
    if (!ids.includes("0001_init")) return "it has no record of Canary's migrations";
    const unknown = ids.filter((id) => !KNOWN_MIGRATIONS.has(id));
    if (unknown.length > 0) return `it was made by a newer version of Canary (${unknown.join(", ")})`;
    return null;
  } catch (error) {
    return `it cannot be read as a database (${error instanceof Error ? error.message : String(error)})`;
  } finally {
    db?.close();
  }
}

/** Copy `source` into a new file with SQLite: one consistent copy, even while it is written to. */
function copyDatabase(source: string, target: string): void {
  rmSync(target, { force: true });
  rmSync(`${target}-journal`, { force: true });
  const db = open(source, true);
  try {
    db.prepare("VACUUM INTO ?").run(target);
  } finally {
    db.close();
  }
  chmodSync(target, 0o600);
}

export function listBackups(paths: Paths): string[] {
  if (!existsSync(paths.backups)) return [];
  return readdirSync(paths.backups).filter((name) => BACKUP_NAME.test(name)).sort();
}

/** Write a checked backup of the live database. Returns the backup's path. */
export function backup(paths: Paths, now: Date = new Date()): string {
  if (!existsSync(paths.database)) throw new BackupError(`There is no database at ${paths.database}.`);
  mkdirSync(paths.backups, { recursive: true, mode: 0o700 });
  // Unfinished copies left by a backup that was killed an hour or more ago.
  for (const entry of readdirSync(paths.backups)) {
    const file = join(paths.backups, entry);
    if (PARTIAL_NAME.test(entry) && now.getTime() - statSync(file).mtimeMs > 3_600_000) rmSync(file, { force: true });
  }
  const name = `canary-${stamp(now)}.db`;
  const target = join(paths.backups, name);
  if (existsSync(target)) throw new BackupError(`${name} already exists. Wait a second and try again.`);
  const partial = `${target}.partial`;
  try {
    copyDatabase(paths.database, partial);
    const problem = problemWith(partial);
    if (problem !== null) throw new BackupError(`The copy failed its check: ${problem}. No backup was saved.`);
    renameSync(partial, target);
    return target;
  } catch (error) {
    rmSync(partial, { force: true });
    rmSync(`${partial}-journal`, { force: true });
    if (error instanceof BackupError) throw error;
    throw new BackupError(`The copy failed: ${error instanceof Error ? error.message : String(error)}. No backup was saved.`);
  }
}

/** SQLITE_CORRUPT and SQLITE_NOTADB: the file's content is damaged. */
const DAMAGED = new Set([11, 26]);

/**
 * Whether another process (a running Canary) has the database open. A lock
 * means it is in use; a damaged file is not, and is set aside as it is. Any
 * other error, such as a permission or read error, throws: the tool cannot
 * tell, so it changes nothing.
 */
export function inUse(database: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    if (!existsSync(database)) return false;
    // A starting Canary can hold the file while it is still empty.
    const empty = statSync(database).size === 0;
    // Opening an empty file makes SQLite delete its WAL. A running Canary never
    // has this pair: it writes the file's first page before the WAL.
    const wal = `${database}-wal`;
    if (empty && existsSync(wal) && statSync(wal).size > 0) return false;
    db = new DatabaseSync(database);
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE");
    if (empty) {
      // Leave an empty file empty.
      db.exec("ROLLBACK");
      return false;
    }
    db.exec("COMMIT");
    // Write everything from the WAL into the file, so the file alone holds it.
    const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | undefined;
    return result !== undefined && result.busy !== 0;
  } catch (error) {
    // Extended codes carry the primary code in their low byte.
    const code = ((error as { errcode?: number }).errcode ?? 0) % 256;
    if (code === 5) return true;
    if (DAMAGED.has(code)) return false;
    const file = basename(database);
    throw new BackupError(
      `Could not check whether Canary is running: ${error instanceof Error ? error.message : String(error)}. Nothing was changed. ` +
        `If Canary is stopped, move ${file} and ${file}-wal out of ${dirname(database)} by hand, then run the same command again.`,
    );
  } finally {
    try {
      db?.close();
    } catch {
      // A damaged file can fail to close cleanly; it is set aside anyway.
    }
  }
}

/** Create a folder that did not exist before: `base`, else `base-2`, `base-3`... */
function newFolder(base: string): string {
  for (let n = 1; ; n++) {
    const path = n === 1 ? base : `${base}-${n}`;
    try {
      mkdirSync(path, { mode: 0o700 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

function resolveBackup(paths: Paths, name: string): string {
  const path = name.includes("/") ? name : join(paths.backups, name);
  if (!existsSync(path)) {
    const known = listBackups(paths);
    throw new BackupError(
      `There is no backup ${name}.` + (known.length > 0 ? ` Your backups:\n${known.join("\n")}` : " There are no backups yet."),
    );
  }
  return path;
}

export type RestoreStep = "checked" | "staged" | "set-aside-database" | "set-aside";

export interface RestoreResult {
  /** The folder this restore moved the live database into, if there was one. */
  replaced: string | null;
  /** Folders that hold databases set aside by this and earlier restores. */
  setAside: string[];
}

const RUNNING = "Canary is still running. Stop it first, then try again. Nothing was changed.";

/**
 * Restore a backup while Canary is stopped. The backup is checked, copied
 * next to the live database and checked again; then the live database and
 * its WAL and journal files are moved into `before-restore-<time>/`, and the copy is
 * renamed into place. `stopAfter` ends the run early, for tests.
 */
export function restore(
  paths: Paths,
  name: string,
  options: { now?: Date; stopAfter?: RestoreStep; beforeSetAside?: () => void } = {},
): RestoreResult {
  const early: RestoreResult = { replaced: null, setAside: [] };
  const source = resolveBackup(paths, name);
  const problem = problemWith(source);
  if (problem !== null) throw new BackupError(`${name} cannot be restored: ${problem}. Nothing was changed.`);
  if (options.stopAfter === "checked") return early;

  const dir = dirname(paths.database);
  if (inUse(paths.database)) throw new BackupError(RUNNING);
  const staged = join(dir, `${basename(paths.database)}.restoring`);
  try {
    copyDatabase(source, staged);
  } catch (error) {
    rmSync(staged, { force: true });
    throw new BackupError(
      `Could not copy ${name}: ${error instanceof Error ? error.message : String(error)}. Nothing was changed.`,
    );
  }
  const stagedProblem = problemWith(staged);
  if (stagedProblem !== null) {
    rmSync(staged, { force: true });
    throw new BackupError(`The copy of ${name} failed its check: ${stagedProblem}. Nothing was changed.`);
  }
  if (options.stopAfter === "staged") return early;

  // Canary may have been started while the copy was made: check again.
  options.beforeSetAside?.();
  let running: boolean;
  try {
    running = inUse(paths.database);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
  if (running) {
    rmSync(staged, { force: true });
    throw new BackupError(RUNNING);
  }
  let replaced: string | null = null;
  const live = [paths.database, `${paths.database}-wal`, `${paths.database}-shm`, `${paths.database}-journal`].filter((file) =>
    existsSync(file),
  );
  if (live.length > 0) {
    const aside = newFolder(join(dir, `before-restore-${stamp(options.now)}`));
    replaced = aside;
    for (const file of live) {
      renameSync(file, join(aside, basename(file)));
      if (options.stopAfter === "set-aside-database") return early;
    }
  }
  if (options.stopAfter === "set-aside") return early;
  renameSync(staged, paths.database);
  const setAside = readdirSync(dir)
    .filter((entry) => entry.startsWith("before-restore-"))
    .sort()
    .map((entry) => join(dir, entry));
  return { replaced, setAside };
}

function main(argv: string[]): number {
  const paths = pathsFromEnv();
  const [command, name] = argv;
  try {
    if (command === "backup") {
      const path = backup(paths);
      console.log(`Backup saved: ${basename(path)} (in ${paths.backups}).`);
      console.log("It is on the same disk as Canary. Copy it elsewhere too.");
      return 0;
    }
    if (command === "restore" && name === undefined) {
      const known = listBackups(paths);
      console.log(known.length > 0 ? `Your backups (times are UTC):\n${known.join("\n")}` : "There are no backups yet.");
      console.log("To restore one: restore <name>, while Canary is stopped.");
      return 0;
    }
    if (command === "restore" && name !== undefined) {
      const { replaced, setAside } = restore(paths, name);
      console.log(`Restored ${name}. Start Canary again.`);
      if (replaced !== null) console.log(`The database it replaced is in ${replaced}.`);
      if (setAside.length > 0) {
        console.log("Delete set-aside databases only once your monitors are there again:");
        for (const folder of setAside) console.log(`  ${folder}`);
      }
      return 0;
    }
    console.error("Usage: backup | restore [name]");
    return 2;
  } catch (error) {
    if (error instanceof BackupError) {
      console.error(error.message);
    } else {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed: ${message}. Nothing was deleted; fix the cause and run the same command again.`);
    }
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
