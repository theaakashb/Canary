import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { deploy, type CfResult, type CfRunner } from "../scripts/workers-builds.ts";

const repoRoot = join(import.meta.dirname, "..");
const PROD_ID = "11111111-1111-4111-8111-111111111111";
const PREVIEW_ID = "22222222-2222-4222-8222-222222222222";

let root: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "canary-builds-"));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Writes Build Output as `cf build` does (synchronously, as the fake build must). */
function writeBuildOutput(isPreview: boolean, db: Record<string, string>): void {
  const dir = join(root, ".cloudflare", "output", "v1");
  mkdirSync(join(dir, "workers", "default"), { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ buildContext: { isPreview, mode: "production" } }));
  writeFileSync(
    join(dir, "workers", "default", "worker.config.json"),
    JSON.stringify({ name: "canary", env: { ASSETS: { type: "assets" }, DB: { type: "d1", ...db } } }),
  );
}

interface Call {
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/** A fake `cf` holding a list of databases; `fail` makes a command exit 1. */
function fakeCf(databases: { uuid: string; name: string }[], fail: (args: string[]) => boolean = () => false) {
  const calls: Call[] = [];
  const cf: CfRunner = (args, options = {}) => {
    calls.push({ args, env: options.env });
    const ok = (stdout = ""): CfResult => ({ status: 0, stdout });
    if (fail(args)) return { status: 1, stdout: "" };
    const [group, command] = args;
    if (group === "d1" && command === "list") {
      const name = args[args.indexOf("--name") + 1];
      return ok(JSON.stringify(databases.filter((db) => db.name.includes(name))));
    }
    if (group === "d1" && command === "create") {
      const name = args[args.indexOf("--name") + 1];
      const uuid = name === "canary" ? PROD_ID : PREVIEW_ID;
      databases.push({ uuid, name });
      return ok(JSON.stringify({ result: { uuid, name }, success: true }));
    }
    if (group === "build") {
      const isPreview = options.env?.CLOUDFLARE_PREVIEW_BUILD === "true";
      writeBuildOutput(isPreview, { name: isPreview ? "canary-preview" : "canary" });
    }
    return ok();
  };
  return { cf, calls, commands: () => calls.map((call) => call.args.slice(0, 3).join(" ")) };
}

const quiet = () => {};

test("production migrates the existing database, then deploys the prebuilt output", async () => {
  writeBuildOutput(false, { name: "canary" });
  const { cf, calls, commands } = fakeCf([
    { uuid: PREVIEW_ID, name: "canary-preview" },
    { uuid: PROD_ID, name: "canary" },
  ]);
  deploy("production", { cf, root, env: {}, log: quiet });
  assert.deepEqual(commands(), ["d1 list --name", "d1 migrations apply", "deploy --prebuilt"]);
  assert.deepEqual(calls[1].args, ["d1", "migrations", "apply", PROD_ID, "--dir", join(root, "migrations")]);
});

test("the first run creates the database before migrating it", async () => {
  writeBuildOutput(false, { name: "canary" });
  // A search for "canary" also finds "canary-preview"; only an exact name counts.
  const { cf, calls, commands } = fakeCf([{ uuid: PREVIEW_ID, name: "canary-preview" }]);
  deploy("production", { cf, root, env: {}, log: quiet });
  assert.deepEqual(commands(), ["d1 list --name", "d1 create --name", "d1 migrations apply", "deploy --prebuilt"]);
  assert.equal(calls[2].args[3], PROD_ID);
});

test("a database another build created at the same moment is used", async () => {
  writeBuildOutput(false, { name: "canary" });
  const databases: { uuid: string; name: string }[] = [];
  const { cf, calls, commands } = fakeCf(databases, (args) => {
    if (args[1] !== "create") return false;
    databases.push({ uuid: PROD_ID, name: "canary" });
    return true;
  });
  deploy("production", { cf, root, env: {}, log: quiet });
  assert.deepEqual(commands(), [
    "d1 list --name",
    "d1 create --name",
    "d1 list --name",
    "d1 migrations apply",
    "deploy --prebuilt",
  ]);
  assert.equal(calls[3].args[3], PROD_ID);
});

test("a failed migration stops before the deploy", async () => {
  writeBuildOutput(false, { name: "canary" });
  const { cf, commands } = fakeCf([{ uuid: PROD_ID, name: "canary" }], (args) => args[1] === "migrations");
  assert.throws(() => deploy("production", { cf, root, env: {}, log: quiet }), /migrations apply/);
  assert.deepEqual(commands(), ["d1 list --name", "d1 migrations apply"]);
});

test("a database bound by id is migrated without a lookup", async () => {
  writeBuildOutput(false, { id: PROD_ID });
  const { cf, commands } = fakeCf([]);
  deploy("production", { cf, root, env: {}, log: quiet });
  assert.deepEqual(commands(), ["d1 migrations apply", "deploy --prebuilt"]);
});

test("production refuses Preview Build Output, and preview refuses production output", async () => {
  writeBuildOutput(true, { name: "canary-preview" });
  const prod = fakeCf([]);
  assert.throws(() => deploy("production", { cf: prod.cf, root, env: {}, log: quiet }), /Preview build/);
  assert.deepEqual(prod.calls, []);

  // A preview whose build somehow produced production output must not migrate "canary".
  const preview = fakeCf([], () => false);
  const cf: CfRunner = (args, options) =>
    args[0] === "build" ? { status: 0, stdout: "" } : preview.cf(args, options);
  writeBuildOutput(false, { name: "canary" });
  assert.throws(() => deploy("preview", { cf, root, env: {}, log: quiet }), /production build/);
  assert.deepEqual(preview.calls, []);
});

test("preview builds as a Preview, migrates the preview database and keeps its URL off the pull request", async () => {
  const env = {
    PATH: "/usr/bin",
    WRANGLER_OUTPUT_FILE_PATH: "/tmp/report.json",
    WRANGLER_OUTPUT_FILE_DIRECTORY: "/tmp/reports",
  };
  const { cf, calls, commands } = fakeCf([{ uuid: PROD_ID, name: "canary" }]);
  deploy("preview", { cf, root, env, log: quiet });
  assert.deepEqual(commands(), [
    "build",
    "d1 list --name",
    "d1 create --name",
    "d1 migrations apply",
    "previews deploy --prebuilt",
  ]);
  assert.equal(calls[0].env?.CLOUDFLARE_PREVIEW_BUILD, "true");
  assert.equal(calls[1].args[3], "canary-preview");
  assert.equal(calls[3].args[3], PREVIEW_ID);
  const last = calls[4];
  assert.ok(last.args.includes("--quiet"));
  assert.equal(last.env?.WRANGLER_OUTPUT_FILE_PATH, undefined);
  assert.equal(last.env?.WRANGLER_OUTPUT_FILE_DIRECTORY, undefined);
  assert.equal(last.env?.PATH, "/usr/bin");
});

test("CANARY_REPORT_PREVIEW_URL=true lets the preview report its URL", async () => {
  const env = { WRANGLER_OUTPUT_FILE_PATH: "/tmp/report.json", CANARY_REPORT_PREVIEW_URL: "true" };
  const { cf, calls } = fakeCf([{ uuid: PREVIEW_ID, name: "canary-preview" }]);
  deploy("preview", { cf, root, env, log: quiet });
  const last = calls.at(-1);
  assert.deepEqual(last?.args, ["previews", "deploy", "--prebuilt"]);
  assert.equal(last?.env?.WRANGLER_OUTPUT_FILE_PATH, "/tmp/report.json");
});

test("a failed preview build stops before any database command", async () => {
  const { cf, commands } = fakeCf([], (args) => args[0] === "build");
  assert.throws(() => deploy("preview", { cf, root, env: {}, log: quiet }), /cf build failed/);
  assert.deepEqual(commands(), ["build"]);
});

test("only the Node server applies migrations itself; on D1, cf's d1_migrations ledger is the only one", async () => {
  // src/db records migrations in its own ledger on Node. If Worker code ran it
  // on D1 as well, the two ledgers would disagree and files would run twice.
  const src = join(repoRoot, "src");
  const files = (await readdir(src, { recursive: true })).filter((file) => file.endsWith(".ts"));
  const callers = [];
  for (const file of files) {
    if (file === "node.ts" || file === join("db", "schema.ts")) continue;
    if (/applyMigrations/.test(await readFile(join(src, file), "utf8"))) callers.push(file);
  }
  assert.deepEqual(callers, []);
});

/** Runs the project's real `cf` against a local D1 simulation. */
function localApply(dir: string, state: string): { status: number; output: string } {
  const result = spawnSync(
    join(repoRoot, "node_modules", ".bin", "cf"),
    ["d1", "migrations", "apply", PROD_ID, "--dir", dir, "--local", "--persist-to", state],
    {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: state, CI: "1", DO_NOT_TRACK: "1", CF_SEND_TELEMETRY: "false" },
      timeout: 60_000,
    },
  );
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
}

test("cf applies every file in migrations/ once, and stops at a failing one", { timeout: 180_000 }, async () => {
  const work = await mkdtemp(join(tmpdir(), "canary-cf-migrations-"));
  try {
    const dir = join(work, "migrations");
    const state = join(work, "state");
    await cp(join(repoRoot, "migrations"), dir, { recursive: true });
    const files = (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort();

    const first = localApply(dir, state);
    assert.equal(first.status, 0, first.output);
    for (const file of files) assert.match(first.output, new RegExp(`"name": "${file}"`));

    const again = localApply(dir, state);
    assert.equal(again.status, 0, again.output);
    assert.doesNotMatch(again.output, /"name":/);

    // A new file is picked up without any change to the scripts; a failing one
    // exits non-zero and is not recorded, so the next run tries it again.
    await writeFile(join(dir, "9998_ok.sql"), "CREATE TABLE IF NOT EXISTS later_ok (id TEXT);\n");
    await writeFile(join(dir, "9999_broken.sql"), "INSERT INTO table_that_does_not_exist VALUES (1);\n");
    const broken = localApply(dir, state);
    assert.notEqual(broken.status, 0, broken.output);
    assert.match(broken.output, /About to apply 2 migration/);
    assert.match(broken.output, /table_that_does_not_exist/);

    // The good file stayed applied; only the failing one is tried again.
    const retry = localApply(dir, state);
    assert.notEqual(retry.status, 0, retry.output);
    assert.match(retry.output, /About to apply 1 migration/);
    assert.match(retry.output, /table_that_does_not_exist/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
