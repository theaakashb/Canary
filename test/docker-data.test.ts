// Tests of scripts/docker-data.sh, the Docker backup and restore helper from
// docs/docker.md. `docker` and `sudo` are stand-ins on PATH: `docker compose
// stop|up` records what it was asked and can be made to fail, and `sudo` runs
// the command as it is, or fails a copy the way a full disk does.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";

const script = join(import.meta.dirname, "..", "scripts", "docker-data.sh");

let root: string;
let bin: string;
let dir: string;

const DOCKER = `#!/bin/sh
echo "$*" >> "$DOCKER_LOG"
case "$2" in
  stop) [ -n "\${FAIL_STOP:-}" ] && exit 1 ;;
  up) [ -n "\${FAIL_UP:-}" ] && exit 1 ;;
esac
exit 0
`;

// A copy that fails part-way: the destination exists with a cut-off database.
const SUDO = `#!/bin/sh
if [ "$1" = cp ] && [ -n "\${FAIL_CP:-}" ]; then
  "$@"
  dest=$4
  : > "$dest/canary.db"
  echo "cp: error writing '$dest/canary.db': No space left on device" >&2
  exit 1
fi
exec "$@"
`;

async function makeDatabase(folder: string, monitor: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  const db = createSqliteAdapter(join(folder, "canary.db"));
  await applyMigrations(db);
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?)")
    .bind("test_marker", monitor)
    .run();
  // A clean close checkpoints the WAL, as stopping the container does.
  db.close();
}

async function marker(folder: string): Promise<string | null> {
  const db = createSqliteAdapter(join(folder, "canary.db"));
  try {
    return (await db.prepare("SELECT value FROM settings WHERE key = ?").bind("test_marker").first<string>("value")) ?? null;
  } finally {
    db.close();
  }
}

function run(args: string[], env: Record<string, string> = {}): { status: number | null; out: string; docker: string[] } {
  const log = join(dir, "docker.log");
  rmSync(log, { force: true });
  const result = spawnSync("sh", [script, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, DOCKER_LOG: log, ...env },
  });
  const docker = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  return { status: result.status, out: result.stdout + result.stderr, docker };
}

function folders(prefix: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  root = await mkdtemp(join(tmpdir(), "canary-docker-data-"));
  bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), DOCKER);
  await writeFile(join(bin, "sudo"), SUDO);
  await chmod(join(bin, "docker"), 0o755);
  await chmod(join(bin, "sudo"), 0o755);
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

let count = 0;
beforeEach(async () => {
  dir = join(root, `case-${count++}`);
  await makeDatabase(join(dir, "canary-data"), "live");
});

test("a backup stops Canary, saves a complete copy under a new name and starts Canary again", async () => {
  const first = run(["backup"]);
  assert.equal(first.status, 0, first.out);
  assert.deepEqual(first.docker, ["compose stop canary", "compose up -d --force-recreate canary"]);
  const [name] = folders("canary-data-backup-");
  assert.match(name!, /^canary-data-backup-\d{8}-\d{6}$/);
  assert.match(first.out, new RegExp(`Backup saved in ${name}`));
  assert.equal(await marker(join(dir, name!)), "live");

  // A second backup on the same day is a separate folder.
  await wait(1100);
  assert.equal(run(["backup"]).status, 0);
  assert.equal(folders("canary-data-backup-").length, 2);
});

test("a backup whose copy fails is not saved and Canary is started again", () => {
  const result = run(["backup"], { FAIL_CP: "1" });
  assert.equal(result.status, 1);
  assert.match(result.out, /BACKUP FAILED/);
  assert.deepEqual(folders("canary-data-backup-"), []);
  assert.deepEqual(result.docker, ["compose stop canary", "compose up -d --force-recreate canary"]);
});

test("a backup does not copy when Canary cannot be stopped", () => {
  const result = run(["backup"], { FAIL_STOP: "1" });
  assert.equal(result.status, 1);
  assert.match(result.out, /no backup was made/);
  assert.deepEqual(folders("canary-data-backup-"), []);
});

test("a restore puts the backup in place, keeps the current data, and can run twice", async () => {
  assert.equal(run(["backup"]).status, 0);
  const [name] = folders("canary-data-backup-");
  // Change the live data after the backup.
  await rm(join(dir, "canary-data"), { recursive: true });
  await makeDatabase(join(dir, "canary-data"), "changed");

  const first = run(["restore", name!]);
  assert.equal(first.status, 0, first.out);
  assert.equal(await marker(join(dir, "canary-data")), "live");
  const [previous] = folders("canary-data-before-restore-");
  assert.equal(await marker(join(dir, previous!)), "changed");
  assert.match(first.out, /Delete it only once your monitors are there again/);

  await wait(1100);
  const second = run(["restore", `${name!}/`]);
  assert.equal(second.status, 0, second.out);
  assert.equal(await marker(join(dir, "canary-data")), "live");
  assert.equal(folders("canary-data-before-restore-").length, 2);
  assert.deepEqual(folders("canary-data-restoring-"), []);
});

test("a restore refuses a backup that is not a complete Canary database, and changes nothing", async () => {
  assert.equal(run(["backup"]).status, 0);
  const [name] = folders("canary-data-backup-");
  const db = join(dir, name!, "canary.db");
  const size = (await readFile(db)).length;

  const empty = join(dir, "canary-data-backup-empty");
  await mkdir(empty);
  await writeFile(join(empty, "canary.db"), "");
  const cut = join(dir, "canary-data-backup-cut");
  await mkdir(cut);
  await writeFile(join(cut, "canary.db"), await readFile(db));
  await truncate(join(cut, "canary.db"), size - 4096);
  const other = join(dir, "canary-data-backup-other");
  await mkdir(other);
  const plain = createSqliteAdapter(join(other, "canary.db"));
  await plain.prepare("CREATE TABLE t (x)").run();
  plain.close();

  for (const backup of ["canary-data-backup-empty", "canary-data-backup-cut", "canary-data-backup-other", "canary-data-backup-20260101-120000", "canary-dta-backup-typo"]) {
    const result = run(["restore", backup]);
    assert.equal(result.status, 1, backup);
    assert.match(result.out, /does not hold a complete Canary database. Nothing was changed./, backup);
    assert.deepEqual(result.docker, [], backup);
    assert.equal(await marker(join(dir, "canary-data")), "live", backup);
  }
  assert.deepEqual(folders("canary-data-before-restore-"), []);
});

test("a restore without a name lists the backups", () => {
  assert.equal(run(["backup"]).status, 0);
  const result = run(["restore"]);
  assert.equal(result.status, 1);
  assert.match(result.out, /Your backups:\ncanary-data-backup-\d{8}-\d{6}\n/);
});

test("a restore whose copy fails changes nothing, and running it again works", async () => {
  assert.equal(run(["backup"]).status, 0);
  const [name] = folders("canary-data-backup-");
  await rm(join(dir, "canary-data"), { recursive: true });
  await makeDatabase(join(dir, "canary-data"), "changed");

  const failed = run(["restore", name!], { FAIL_CP: "1" });
  assert.equal(failed.status, 1);
  assert.match(failed.out, /Nothing was changed/);
  assert.deepEqual(failed.docker, []);
  assert.equal(await marker(join(dir, "canary-data")), "changed");
  assert.deepEqual(folders("canary-data-restoring-"), []);

  const again = run(["restore", name!]);
  assert.equal(again.status, 0, again.out);
  assert.equal(await marker(join(dir, "canary-data")), "live");
});

test("a restore that cannot start Canary says how to start it", async () => {
  assert.equal(run(["backup"]).status, 0);
  const [name] = folders("canary-data-backup-");
  const result = run(["restore", name!], { FAIL_UP: "1" });
  assert.equal(result.status, 1);
  assert.match(result.out, /docker compose up -d --force-recreate canary/);
  assert.equal(await marker(join(dir, "canary-data")), "live");
});
