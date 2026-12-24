// End-to-end tests of scripts/workers-builds.ts: the real script and the real
// `cf` 1.3.0, talking to a fake Cloudflare API on localhost with a fake token,
// an empty HOME (so no auth profile is read) and telemetry off.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { startFakeApi, type FakeApi } from "./helpers/fake-cloudflare-api.ts";

const repoRoot = join(import.meta.dirname, "..");
const ACCOUNT = "0123456789abcdef0123456789abcdef";

let work: string;
let project: string;
let productionOutput: string;

/** Environment for `cf`: no credentials beyond a fake token, nothing from the real HOME. */
function cfEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = join(work, "home");
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CI: "1",
    DO_NOT_TRACK: "1",
    CF_SEND_TELEMETRY: "false",
    ...extra,
  };
}

before(async () => {
  work = await mkdtemp(join(tmpdir(), "canary-builds-"));
  await mkdir(join(work, "home", ".config"), { recursive: true });
  // A copy of the project, so that the script's root and the Build Output
  // are in the copy. Sources and dependencies are linked.
  project = join(work, "project");
  await mkdir(join(project, "scripts"), { recursive: true });
  await cp(join(repoRoot, "scripts", "workers-builds.ts"), join(project, "scripts", "workers-builds.ts"));
  for (const file of ["cloudflare.config.ts", "index.html", "status.html", "vite.config.ts", "vite.client.ts", "package.json", "package-lock.json"]) {
    await cp(join(repoRoot, file), join(project, file));
  }
  for (const entry of ["node_modules", "src", "public"]) await symlink(join(repoRoot, entry), join(project, entry));
  const build = spawnSync(join(project, "node_modules", ".bin", "cf"), ["build"], {
    cwd: project,
    env: cfEnv(),
    encoding: "utf8",
  });
  assert.equal(build.status, 0, build.stderr);
  productionOutput = join(work, "production-output");
  await cp(join(project, ".cloudflare", "output"), productionOutput, { recursive: true });
});

after(async () => {
  await rm(work, { recursive: true, force: true });
});

async function resetProject(): Promise<void> {
  await rm(join(project, ".cloudflare", "output"), { recursive: true, force: true });
  await cp(productionOutput, join(project, ".cloudflare", "output"), { recursive: true });
  await rm(join(project, "migrations"), { recursive: true, force: true });
  await cp(join(repoRoot, "migrations"), join(project, "migrations"), { recursive: true });
}

interface Run {
  status: number | null;
  output: string;
  reportFile: string;
}

/** Runs the script in the project copy against `api`, as Workers Builds would. */
async function runScript(target: string, api: FakeApi): Promise<Run> {
  const reportFile = join(work, `report-${Date.now()}.json`);
  const child = spawn(process.execPath, [join(project, "scripts", "workers-builds.ts"), target], {
    cwd: project,
    stdio: ["ignore", "pipe", "pipe"],
    env: cfEnv({
      CLOUDFLARE_API_TOKEN: "fake-token-for-a-local-fake-api",
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      CLOUDFLARE_API_BASE_URL: api.url,
      WORKERS_CI_BRANCH: "feature-x",
      WRANGLER_OUTPUT_FILE_PATH: reportFile,
    }),
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, output, reportFile };
}

const migrationFiles = async () =>
  (await readdir(join(repoRoot, "migrations"))).filter((file) => file.endsWith(".sql")).sort();

function applied(api: FakeApi, name: string): string[] {
  const db = api.databases.find((entry) => entry.name === name);
  if (!db) return [];
  const table = db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'd1_migrations'").get();
  if (!table) return [];
  return db.sqlite.prepare("SELECT name FROM d1_migrations ORDER BY id").all().map((row) => String(row.name));
}

/** The metadata of the upload that deploys: a Worker version or a Preview deployment. */
function uploadedMetadata(api: FakeApi, pathEnd: RegExp): Record<string, unknown> | undefined {
  const upload = api.requests.find((request) => request.method === "POST" && pathEnd.test(request.path));
  if (!upload) return undefined;
  const start = upload.body.indexOf("{", upload.body.indexOf('name="metadata"'));
  const end = upload.body.indexOf("\r\n--", start);
  return JSON.parse(upload.body.slice(start, end)) as Record<string, unknown>;
}

const WORKER_VERSION = /\/workers\/scripts\/canary\/versions$/;
const PREVIEW_DEPLOYMENT = /\/previews\/[^/]+\/deployments$/;

const TIMEOUT = { timeout: 180_000 };

test("production, first run: creates the database, migrates it, deploys with its ID", TIMEOUT, async () => {
  await resetProject();
  const api = await startFakeApi();
  try {
    const run = await runScript("production", api);
    assert.equal(run.status, 0, run.output);
    const db = api.databases.find((entry) => entry.name === "canary");
    assert.ok(db, "the production database was created");
    assert.deepEqual(applied(api, "canary"), await migrationFiles());
    const metadata = uploadedMetadata(api, WORKER_VERSION) as { bindings: { name: string; database_id?: string }[] };
    assert.equal(metadata.bindings.find((binding) => binding.name === "DB")?.database_id, db.uuid);
    // With the name, `cf deploy` stops after a secret was added in the dashboard.
    const workerPath = join(project, ".cloudflare", "output", "v1", "workers", "default", "worker.config.json");
    assert.deepEqual(JSON.parse(await readFile(workerPath, "utf8")).env.DB, { type: "d1", id: db.uuid });
    assert.ok(api.requests.some((request) => request.method === "PUT" && request.path.endsWith("/schedules")));
    assert.deepEqual(api.unhandled, []);

    // A second run applies nothing and creates nothing.
    await resetProject();
    const before = api.requests.length;
    const again = await runScript("production", api);
    assert.equal(again.status, 0, again.output);
    assert.equal(api.databases.length, 1);
    assert.deepEqual(applied(api, "canary"), await migrationFiles());
    const creates = api.requests
      .slice(before)
      .filter((request) => request.method === "POST" && request.path.endsWith("/d1/database"));
    assert.deepEqual(creates, []);
  } finally {
    await api.close();
  }
});

test("preview: builds a Preview, migrates only canary-preview, sends its ID and reports no URL", TIMEOUT, async () => {
  await resetProject();
  const api = await startFakeApi();
  try {
    const production = api.addDatabase("canary");
    const run = await runScript("preview", api);
    assert.equal(run.status, 0, run.output);
    const preview = api.databases.find((entry) => entry.name === "canary-preview");
    assert.ok(preview, "the Preview database was created");
    assert.notEqual(preview.uuid, production.uuid);
    assert.deepEqual(applied(api, "canary-preview"), await migrationFiles());
    assert.deepEqual(applied(api, "canary"), []);
    assert.ok(!api.requests.some((request) => request.path.includes(`/d1/database/${production.uuid}/`)));

    const metadata = uploadedMetadata(api, PREVIEW_DEPLOYMENT) as {
      env: Record<string, { type: string; database_id?: string }>;
    };
    assert.ok(metadata, run.output);
    assert.deepEqual(metadata.env.DB, { type: "d1", database_id: preview.uuid, database_name: "canary-preview" });
    assert.ok(!api.requests.some((request) => request.path.endsWith("/schedules")));

    assert.equal(existsSync(run.reportFile), false, "no report file for Workers Builds");
    assert.doesNotMatch(run.output, /workers\.dev/);
    assert.deepEqual(api.unhandled, []);
  } finally {
    await api.close();
  }
});

const HOME_LIST = JSON.stringify([
  { origin: "http://10.0.0.5:8080", service: "service-id-for-photos" },
  ...[6, 7, 8, 9].map((n) => ({ origin: `https://10.0.0.${n}:844${n}`, service: `service-id-for-device-${n}` })),
  { check: true, service: "service-id-for-the-check" },
]);
/** What a build or deploy log must never show. */
const HOME_SECRETS = /10\.0\.|844\d|service-id|HOME_ROUTE_/;

function buildWith(homeRoutes: string, extra: Record<string, string> = {}): { status: number | null; output: string } {
  const build = spawnSync(join(project, "node_modules", ".bin", "cf"), ["build"], {
    cwd: project,
    env: cfEnv({ HOME_ROUTES: homeRoutes, ...extra }),
    encoding: "utf8",
  });
  return { status: build.status, output: build.stdout + build.stderr };
}

test("HOME_ROUTES: a production build binds the services, and neither log shows an address or a service id", TIMEOUT, async () => {
  await resetProject();
  const build = buildWith(HOME_LIST);
  assert.equal(build.status, 0, build.output);
  assert.doesNotMatch(build.output, HOME_SECRETS);
  const api = await startFakeApi();
  try {
    const run = await runScript("production", api);
    assert.equal(run.status, 0, run.output);
    assert.doesNotMatch(run.output, HOME_SECRETS);
    const { bindings } = uploadedMetadata(api, WORKER_VERSION) as { bindings: Record<string, unknown>[] };
    const named = (name: string) => bindings.find((binding) => binding.name === name);
    assert.deepEqual(named("HOME_ROUTE_1"), { name: "HOME_ROUTE_1", type: "vpc_service", service_id: "service-id-for-photos" });
    assert.deepEqual(named("HOME_CHECK"), { name: "HOME_CHECK", type: "vpc_service", service_id: "service-id-for-the-check" });
    assert.deepEqual(named("HOME_ROUTES"), { name: "HOME_ROUTES", type: "json", json: {
      "http://10.0.0.5:8080": "HOME_ROUTE_1",
      "https://10.0.0.6:8446": "HOME_ROUTE_2",
      "https://10.0.0.7:8447": "HOME_ROUTE_3",
      "https://10.0.0.8:8448": "HOME_ROUTE_4",
      "https://10.0.0.9:8449": "HOME_ROUTE_5",
    } });
    // The rest of the log is still there.
    assert.match(run.output, /env\.DB/);
    assert.match(run.output, /Deploy complete/);
  } finally {
    await api.close();
  }
});

test("HOME_ROUTES: a broken list stops the build without quoting it, and a Preview ignores the list", TIMEOUT, async () => {
  await resetProject();
  const broken = buildWith(HOME_LIST.slice(0, -1));
  assert.notEqual(broken.status, 0);
  assert.match(broken.output, /HOME_ROUTES is not valid JSON/);
  assert.doesNotMatch(broken.output, HOME_SECRETS);

  const preview = buildWith(HOME_LIST, { CLOUDFLARE_PREVIEW_BUILD: "true" });
  assert.equal(preview.status, 0, preview.output);
  const worker = await readFile(join(project, ".cloudflare", "output", "v1", "workers", "default", "worker.config.json"), "utf8");
  assert.doesNotMatch(worker, /HOME_|10\.0\.0\.5/);
});

test("a failing migration stops before the deploy and is not recorded", TIMEOUT, async () => {
  await resetProject();
  await writeFile(join(project, "migrations", "9999_broken.sql"), "INSERT INTO table_that_does_not_exist VALUES (1);\n");
  const api = await startFakeApi();
  try {
    const run = await runScript("production", api);
    assert.notEqual(run.status, 0, run.output);
    assert.deepEqual(applied(api, "canary"), await migrationFiles());
    assert.equal(uploadedMetadata(api, WORKER_VERSION), undefined);
  } finally {
    await api.close();
  }
});

test("a migration D1 reports as failed (200, success: false) stops the deploy", TIMEOUT, async () => {
  await resetProject();
  await writeFile(join(project, "migrations", "9999_reported.sql"), "CREATE TABLE IF NOT EXISTS reported (id TEXT);\n");
  const api = await startFakeApi();
  api.reportFailureFor = "CREATE TABLE IF NOT EXISTS reported";
  try {
    const run = await runScript("production", api);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /Migrations not applied/);
    assert.equal(uploadedMetadata(api, WORKER_VERSION), undefined);
  } finally {
    await api.close();
  }
});

test("a Preview whose database is the production database is refused", TIMEOUT, async () => {
  await resetProject();
  const api = await startFakeApi();
  try {
    const production = api.addDatabase("canary");
    api.addDatabase("canary-preview", production.uuid);
    const run = await runScript("preview", api);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /is the production database/);
    assert.ok(!api.requests.some((request) => request.path.includes("/query")));
    assert.equal(uploadedMetadata(api, PREVIEW_DEPLOYMENT), undefined);
  } finally {
    await api.close();
  }
});

test("production refuses Preview Build Output, and Build Output without DB", TIMEOUT, async () => {
  const api = await startFakeApi();
  try {
    await resetProject();
    const configPath = join(project, ".cloudflare", "output", "v1", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    await writeFile(configPath, JSON.stringify({ ...config, buildContext: { ...config.buildContext, isPreview: true } }));
    const wrongKind = await runScript("production", api);
    assert.notEqual(wrongKind.status, 0);
    assert.match(wrongKind.output, /refusing to deploy it as production/);

    await resetProject();
    const workerPath = join(project, ".cloudflare", "output", "v1", "workers", "default", "worker.config.json");
    const worker = JSON.parse(await readFile(workerPath, "utf8"));
    delete worker.env.DB;
    await writeFile(workerPath, JSON.stringify(worker));
    const noDb = await runScript("production", api);
    assert.notEqual(noDb.status, 0);
    assert.match(noDb.output, /no D1 binding named DB/);
    assert.deepEqual(api.requests, []);
  } finally {
    await api.close();
  }
});

test("no Worker code runs src/db's migration SQL; on D1 only cf's d1_migrations records migrations", async () => {
  // src/db runs the same SQL itself, with no record of what it ran. Worker
  // code running it on D1 would bypass cf's d1_migrations record.
  const src = join(repoRoot, "src");
  const files = (await readdir(src, { recursive: true })).filter((file) => file.endsWith(".ts"));
  const callers = [];
  for (const file of files) {
    if (file === "node.ts" || file === join("db", "schema.ts")) continue;
    if (/applyMigrations/.test(await readFile(join(src, file), "utf8"))) callers.push(file);
  }
  assert.deepEqual(callers, []);
});

/** Runs the project's real `cf` against its local D1 simulation. */
function localApply(dir: string, state: string): { status: number; output: string } {
  const args = ["d1", "migrations", "apply", "11111111-1111-4111-8111-111111111111", "--dir", dir];
  const result = spawnSync(join(repoRoot, "node_modules", ".bin", "cf"), [...args, "--local", "--persist-to", state], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: cfEnv(),
    timeout: 60_000,
  });
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
}

test("cf's local D1 applies every file once and keeps files before a failing one", TIMEOUT, async () => {
  const dir = join(work, "local-migrations");
  const state = join(work, "local-state");
  await cp(join(repoRoot, "migrations"), dir, { recursive: true });
  const files = await migrationFiles();

  const first = localApply(dir, state);
  assert.equal(first.status, 0, first.output);
  for (const file of files) assert.match(first.output, new RegExp(`"name": "${file}"`));

  const again = localApply(dir, state);
  assert.equal(again.status, 0, again.output);
  assert.doesNotMatch(again.output, /"name":/);

  await writeFile(join(dir, "9998_ok.sql"), "CREATE TABLE IF NOT EXISTS later_ok (id TEXT);\n");
  await writeFile(join(dir, "9999_broken.sql"), "INSERT INTO table_that_does_not_exist VALUES (1);\n");
  const broken = localApply(dir, state);
  assert.notEqual(broken.status, 0, broken.output);
  assert.match(broken.output, /About to apply 2 migration/);

  const retry = localApply(dir, state);
  assert.notEqual(retry.status, 0, retry.output);
  assert.match(retry.output, /About to apply 1 migration/);
});

test("production order on cf's local D1: 0001 and 0004 first, then 0002 and 0003 later", TIMEOUT, async () => {
  const dir = join(work, "order-migrations");
  const state = join(work, "order-state");
  await mkdir(dir, { recursive: true });
  for (const file of ["0001_init.sql", "0004_scheduler.sql"]) {
    await cp(join(repoRoot, "migrations", file), join(dir, file));
  }
  const first = localApply(dir, state);
  assert.equal(first.status, 0, first.output);
  assert.match(first.output, /"name": "0004_scheduler.sql"/);

  for (const file of ["0002_settings.sql", "0003_timed_pause.sql"]) {
    await cp(join(repoRoot, "migrations", file), join(dir, file));
  }
  const later = localApply(dir, state);
  assert.equal(later.status, 0, later.output);
  assert.match(later.output, /"name": "0002_settings.sql"/);
  assert.match(later.output, /"name": "0003_timed_pause.sql"/);
  assert.doesNotMatch(later.output, /"name": "000[14]_/);

  const again = localApply(dir, state);
  assert.equal(again.status, 0, again.output);
  assert.doesNotMatch(again.output, /"name":/);
});
