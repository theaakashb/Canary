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
async function runScript(target: string, api: FakeApi, extra: Record<string, string> = {}): Promise<Run> {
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
      ...extra,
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
// The ports count only where they stand alone, after a colon or after an escape
// (URL, JSON, terminal colour), so that a random id or hash holding 844x passes.
const HOME_SECRETS =
  /10\.0\.|(?::|%(?:25)*[\dA-Fa-f]{2}|\\[nrt]|\[[\d;]*m)844\d(?!\d)|(?<![\dA-Za-z]|[\dA-Fa-f]{4}-)844\d(?![\dA-Za-z]|-[\dA-Fa-f]{4})|service-id|HOME_ROUTE_/;

test("the leak pattern matches a printed origin, not a random id", () => {
  assert.match("https%3A%2F%2Fnas%3A8446", HOME_SECRETS);
  assert.match("https://nas:8446", HOME_SECRETS);
  assert.doesNotMatch("1b4e28ba-2fa1-4d3b-9054-8449f2b3546d", HOME_SECRETS);
});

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

type Route = [origin: string, service: string];
const PHOTOS: Route = ["http://10.0.0.5:8080", "service-id-for-photos"];
const NAS: Route = ["https://nas.example.test", "service-id-for-nas"];
const PRINTER: Route = ["https://10.0.0.7:8447", "service-id-for-printer"];
const ANY_ROUTE = /10\.0\.|nas\.example|service-id|HOME_ROUTE_/;

/** The bindings of a live Worker with these routes, as Cloudflare lists them. */
const liveBindings = (databaseId: string, routes: Route[]) => [
  { name: "DB", type: "d1", id: databaseId, database_id: databaseId },
  { name: "ASSETS", type: "assets" },
  { name: "ALLOWED_CLIENTS", type: "secret_text" },
  { name: "ADMIN_TOKEN", type: "secret_text" },
  // Added in the dashboard, which made that the Worker's last change.
  { name: "SYNC_TOKEN", type: "secret_text" },
  ...(routes.length === 0 ? [] : [
    { name: "HOME_ROUTES", type: "json", json: Object.fromEntries(routes.map(([origin], i) => [origin, `HOME_ROUTE_${i + 1}`])) },
    ...routes.map(([, service], i) => ({ name: `HOME_ROUTE_${i + 1}`, type: "vpc_service", service_id: service })),
    { name: "HOME_CHECK", type: "vpc_service", service_id: "service-id-for-the-check" },
  ]),
];

/** Builds with `next` and deploys over a Worker with `live`, last changed in the dashboard. */
async function deployOver(live: Route[], next: Route[], changes: { bindings?: Record<string, unknown>[]; script?: Record<string, unknown> } = {}) {
  await resetProject();
  if (next.length > 0) {
    const list = [...next.map(([origin, service]) => ({ origin, service })), { check: true, service: "service-id-for-the-check" }];
    const build = buildWith(JSON.stringify(list));
    assert.equal(build.status, 0, build.output);
  }
  const api = await startFakeApi();
  try {
    api.dashboardBindings = [...liveBindings(api.addDatabase("canary").uuid, live), ...(changes.bindings ?? [])];
    api.dashboardScript = { compatibility_date: "2026-12-22", ...changes.script };
    const run = await runScript("production", api);
    const uploads = api.requests.filter((request) => request.method === "POST" && WORKER_VERSION.test(request.path)).length;
    return { run, uploads, metadata: uploadedMetadata(api, WORKER_VERSION) as { bindings: { name: string; service_id?: string }[] } | undefined };
  } finally {
    await api.close();
  }
}

test("HOME_ROUTES: after a dashboard change, changed or removed routes still deploy, and no log shows an old or new one", TIMEOUT, async () => {
  const cases: [string, Route[], Route[]][] = [
    ["the same", [PHOTOS, NAS], [PHOTOS, NAS]],
    ["the first ones", [], [PHOTOS, NAS]],
    ["one added in front", [PHOTOS], [NAS, PHOTOS]],
    ["one removed", [PHOTOS, NAS, PRINTER], [PHOTOS, PRINTER]],
    ["another service", [PHOTOS, NAS], [PHOTOS, [NAS[0], "service-id-for-new-nas"]]],
    ["another origin", [PHOTOS, NAS], [PHOTOS, ["https://10.0.0.6", NAS[1]]]],
    ["HOME_ROUTES removed", [PHOTOS, NAS], []],
  ];
  for (const [name, live, next] of cases) {
    const { run, uploads, metadata } = await deployOver(live, next);
    assert.equal(run.status, 0, `${name}: ${run.output}`);
    assert.doesNotMatch(run.output, ANY_ROUTE, name);
    assert.match(run.output, /Deploy complete/, name);
    assert.equal(uploads, 1, name);
    assert.deepEqual(
      metadata?.bindings.flatMap((binding) => (/^HOME_ROUTE_/.test(binding.name) ? [binding.service_id] : [])),
      next.map(([, service]) => service),
      name,
    );
  }
});

test("HOME_ROUTES: any other dashboard change still stops the deploy, and is named without a route", TIMEOUT, async () => {
  const variable = { name: "EXTRA", type: "plain_text", text: "x" };
  const cases: [string, Route[], Parameters<typeof deployOver>[2], RegExp][] = [
    ["a variable", [PHOTOS], { bindings: [variable] }, /besides the home routes: EXTRA\./],
    ["a JSON variable", [PHOTOS], { bindings: [{ name: "EXTRA", type: "json", json: { a: 1 } }] }, /besides the home routes: EXTRA\./],
    ["a VPC service", [PHOTOS], { bindings: [{ name: "OTHER", type: "vpc_service", service_id: "service-id-for-other" }] }, /besides the home routes: "OTHER"\./],
    ["a compatibility date", [], { script: { compatibility_date: "2026-01-01" } }, /besides the home routes: compatibility_date\./],
    // Without a change of the routes the whole comparison is shown, as before.
    ["a variable alone", [PHOTOS, NAS], { bindings: [variable] }, /- +EXTRA: "x"/],
  ];
  for (const [name, next, changes, message] of cases) {
    const { run, uploads } = await deployOver([PHOTOS, NAS], next, changes);
    assert.notEqual(run.status, 0, name);
    assert.match(run.output, /Aborting the upload operation because of conflicts/, name);
    assert.match(run.output, message, name);
    assert.doesNotMatch(run.output, ANY_ROUTE, name);
    assert.equal(uploads, 0, name);
  }
});

test("HOME_ROUTES: a Worker secret with that name stops the deploy, and the log says a line was left out", TIMEOUT, async () => {
  const secret = { name: "HOME_ROUTES", type: "secret_text" };
  const { run, uploads } = await deployOver([], [PHOTOS], { bindings: [secret] });
  assert.notEqual(run.status, 0, run.output);
  assert.equal(uploads, 0);
  assert.match(run.output, /Left out of this log: text about a home route[\s\S]*Aborting the upload/);
  assert.doesNotMatch(run.output, ANY_ROUTE);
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

  const api = await startFakeApi();
  try {
    api.addDatabase("canary");
    const run = await runScript("preview", api, { HOME_ROUTES: HOME_LIST.slice(0, -1), PLACEMENT_REGION: "nowhere" });
    assert.equal(run.status, 0, run.output);
  } finally {
    await api.close();
  }
});

test("PLACEMENT_REGION: setting, changing and removing it deploys over a dashboard change, and any other change still stops", TIMEOUT, async () => {
  const self = { name: "SELF", type: "service", service: "canary", environment: "production" };
  const selfName = { name: "SELF_NAME", type: "plain_text", text: "canary" };
  const other = { name: "OTHER", type: "service", service: "another-worker", environment: "production" };
  const placed = { placement_mode: "targeted" };
  const cases: [string, Record<string, unknown>[], Record<string, unknown>, string, RegExp | null][] = [
    ["first time", [], {}, "aws:us-east-1", null],
    ["set before", [self, selfName], placed, "aws:us-east-1", null],
    ["taken out", [self, selfName], placed, "", null],
    ["another binding", [self, selfName, other], placed, "aws:us-east-1", /besides the placement: "OTHER"/],
    ["a variable", [self, selfName, { name: "EXTRA", type: "plain_text", text: "x" }], placed, "", /besides the placement: EXTRA\./],
    // A binding somebody made by hand under the same name is not this build's to replace.
    ["another SELF, no region", [{ ...self, service: "another-worker" }], {}, "", /- +service: "another-worker"/],
    ["another SELF, a region", [{ ...self, service: "another-worker" }], {}, "aws:us-east-1", /besides the placement: services\./],
    ["SELF to a named entrypoint", [{ ...self, entrypoint: "Admin" }, selfName], placed, "", /besides the placement: services\./],
    ["another name by hand", [self, { ...selfName, text: "canary-2" }], placed, "", /besides the placement: SELF_NAME\./],
    ["Smart placement by hand, then a region", [], { placement_mode: "smart" }, "aws:us-east-1", /besides the placement: placement\./],
    ["a placement by hand", [], { placement_mode: "smart" }, "", /- +mode: "smart"/],
  ];
  for (const [name, live, script, region, stops] of cases) {
    await resetProject();
    const build = buildWith("", { PLACEMENT_REGION: region });
    assert.equal(build.status, 0, build.output);
    const api = await startFakeApi();
    try {
      api.dashboardBindings = [...liveBindings(api.addDatabase("canary").uuid, []), ...live];
      api.dashboardScript = { compatibility_date: "2026-12-22", ...script };
      const run = await runScript("production", api);
      const metadata = uploadedMetadata(api, WORKER_VERSION) as { bindings: { name: string }[]; placement?: unknown } | undefined;
      if (stops !== null) {
        assert.notEqual(run.status, 0, name);
        assert.match(run.output, stops, name);
        assert.equal(metadata, undefined, name);
        continue;
      }
      assert.equal(run.status, 0, `${name}: ${run.output}`);
      assert.deepEqual(metadata?.placement, region === "" ? undefined : { mode: "targeted", region }, name);
      const bound = metadata?.bindings.filter((binding) => binding.name.startsWith("SELF"));
      assert.deepEqual(bound, region === "" ? [] : [selfName, { name: "SELF", type: "service", service: "canary" }], name);
    } finally {
      await api.close();
    }
  }
});

test("PLACEMENT_REGION: in a Worker connected under another name, SELF is that Worker", TIMEOUT, async () => {
  await resetProject();
  const build = buildWith("", { PLACEMENT_REGION: "aws:us-east-1" });
  assert.equal(build.status, 0, build.output);
  const api = await startFakeApi();
  try {
    const selfIn = (worker: string) => [
      { name: "SELF_NAME", type: "plain_text", text: worker },
      { name: "SELF", type: "service", service: worker },
    ];
    const live = liveBindings(api.addDatabase("canary").uuid, []);
    api.dashboardScript = { compatibility_date: "2026-12-22", placement_mode: "targeted" };
    const deployOverSelf = async (worker: string) => {
      api.requests.length = 0;
      api.dashboardBindings = [...live, ...selfIn(worker)];
      const run = await runScript("production", api, { CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: "canary-2" });
      const metadata = uploadedMetadata(api, /\/workers\/scripts\/canary-2\/versions$/) as { bindings: { name: string }[] } | undefined;
      return { run, bound: metadata?.bindings.filter((binding) => binding.name.startsWith("SELF")) };
    };
    const own = await deployOverSelf("canary-2");
    assert.equal(own.run.status, 0, own.run.output);
    assert.deepEqual(own.bound, selfIn("canary-2"));
    // The name in the config is another Worker here, so this SELF was made by hand.
    const other = await deployOverSelf("canary");
    assert.notEqual(other.run.status, 0);
    assert.equal(other.bound, undefined);
  } finally {
    await api.close();
  }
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
