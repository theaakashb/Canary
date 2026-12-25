// Home routes: devices the Canary on Cloudflare checks through Workers VPC.
// The fake bindings throw the errors measured on the real ones.

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { setStandbyForStatement, setVisibility } from "../src/api/settings.ts";
import { CLOUDFLARE_ALERT_LIMITS } from "../src/alerts/limits.ts";
import { runScheduledTick } from "../src/alerts/run.ts";
import { readSchedulerContext } from "../src/scheduler/last-run.ts";
import { parseHomeRoutes } from "../src/home-routes-build.ts";
import { homeRoutes } from "../src/home-routes.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { HOME_UNREACHABLE, ROUTE_GONE, ROUTE_UNCLEAR, runHttpCheck, type FetchLike } from "../src/scheduler/http-check.ts";
import { CLOUDFLARE_LIMITS } from "../src/scheduler/limits.ts";
import { planChecks, runTick, type TickReport } from "../src/scheduler/tick.ts";
import { applyPush, type MonitorRecord } from "../src/state/engine.ts";
import { prepareSync, runPreparedSync } from "../src/sync/client.ts";
import { readSyncOut } from "../src/sync/state.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  getDailyRollups,
  getEvents,
  getMonitor,
  insertMonitor,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const MIN = 60_000;
/** 2023-11-15T00:00:00Z. */
const H = 1_700_006_400_000;
const ORIGIN = "http://10.0.0.5:8080";
const REFUSED = "ProxyError: connection_refused";
const GONE = "ProxyError: destination_unavailable";
const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const SYNC_TOKEN = "unit-test-sync-token-bbbbbbbbbbbbbbbbbb";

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
beforeEach(async () => {
  for (const { adapter } of [d1, sqlite]) {
    await resetBackend(adapter);
    await adapter.batch([
      adapter.prepare("DELETE FROM settings"),
      adapter.prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1"),
    ]);
  }
});

function both(name: string, fn: (adapter: DbAdapter, other: DbAdapter) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter, sqlite.adapter));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter, d1.adapter));
}

type Answer = number | string | "hang" | (() => Response);

/** A home behind one tunnel. Each device answers with a status, an error text or never. */
class Home {
  tunnel = true;
  /** What the tunnel check says; by default what the tunnel makes of it. */
  check: Answer | undefined;
  checks = 0;
  hits: string[] = [];
  devices: Record<string, Answer>;
  constructor(devices: Record<string, Answer> = { [ORIGIN]: 200 }) {
    this.devices = devices;
  }

  /** The Worker's environment, as the build makes it. */
  env(): Record<string, unknown> {
    const origins = Object.keys(this.devices);
    const env: Record<string, unknown> = {
      HOME_ROUTES: Object.fromEntries(origins.map((origin, i) => [origin, `HOME_ROUTE_${i + 1}`])),
      HOME_CHECK: {
        fetch: (_url: string, init: RequestInit) => {
          this.checks += 1;
          return this.answer(this.check ?? (this.tunnel ? REFUSED : GONE), init);
        },
      },
    };
    origins.forEach((origin, i) => {
      env[`HOME_ROUTE_${i + 1}`] = {
        fetch: (url: string, init: RequestInit) => {
          this.hits.push(url);
          return this.answer(this.tunnel ? this.devices[origin] : GONE, init);
        },
      };
    });
    return env;
  }

  private async answer(answer: Answer, init: RequestInit): Promise<Response> {
    if (typeof answer === "function") return answer();
    if (typeof answer === "number") return new Response("ok", { status: answer });
    if (answer !== "hang") throw new Error(answer);
    return new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("the test's fake was never aborted")), 10_000);
      init.signal!.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      });
    });
  }
}

const redirectTo = (location: string) => () => new Response(null, { status: 302, headers: { location } });
const noPublic: FetchLike = async (url) => {
  throw new Error(`a request outside the home routes: ${url}`);
};

function tick(adapter: DbAdapter, home: Home, minute: number, fetch: FetchLike = noPublic): Promise<TickReport> {
  return runTick(adapter, { limits: CLOUDFLARE_LIMITS, now: H + minute * MIN, fetch, homeRoutes: homeRoutes(home.env()) });
}

/** A device's monitor that alerts. */
function insertDevice(adapter: DbAdapter, seed: Partial<MonitorRecord> = {}): Promise<MonitorRecord> {
  return insertMonitor(adapter, {
    id: "photos",
    name: "Photos - Example",
    type: "pull",
    url: `${ORIGIN}/`,
    grace_seconds: 0,
    notify_type: "webhook",
    notify_webhook_url: "https://hooks.example.com/a",
    ...seed,
  });
}

async function changes(adapter: DbAdapter, id = "photos"): Promise<string[]> {
  const events = (await getEvents(adapter, id)) as { from_state: string | null; to_state: string }[];
  return events.map((event) => `${event.from_state}>${event.to_state}`);
}

const check = (home: Home, seed: Partial<MonitorRecord>, fetch: FetchLike = noPublic) =>
  insertDevice(sqlite.adapter, seed).then((row) =>
    runHttpCheck(row, CLOUDFLARE_LIMITS, { fetch, homeRoutes: homeRoutes(home.env()) }),
  );

// ------------------------------------------------------------- device or tunnel

both("a device that is off behind a live tunnel goes down after the usual two checks, with one alert", async (adapter) => {
  const home = new Home();
  await insertDevice(adapter);
  await tick(adapter, home, 0);
  assert.equal((await getMonitor(adapter, "photos")).state, "up");
  assert.equal(home.checks, 0, "a healthy tick asks no tunnel check");

  home.devices[ORIGIN] = GONE;
  const first = await tick(adapter, home, 1);
  assert.equal(first.subrequests, 2);
  assert.equal((await getMonitor(adapter, "photos")).state, "up");
  assert.equal((await getAlerts(adapter, "photos")).length, 0);
  await tick(adapter, home, 2);
  const row = await getMonitor(adapter, "photos");
  assert.equal(row.state, "down");
  assert.equal(row.own_message, "host unreachable");
  assert.deepEqual(await changes(adapter), ["null>up", "up>down"]);
  assert.equal((await getAlerts(adapter, "photos")).length, 1);
  assert.equal(home.checks, 2);
});

both("a refused connection and a TLS error count without a tunnel check, and store no address", async (adapter) => {
  for (const [text, message] of [
    [REFUSED, "connection refused"],
    ["TLS handshake failed: certificate is not valid for 10.0.0.5", "TLS error"],
  ]) {
    await adapter.prepare("DELETE FROM monitors").run();
    const home = new Home({ [ORIGIN]: text });
    await insertDevice(adapter);
    await tick(adapter, home, 0);
    await tick(adapter, home, 1);
    const row = await getMonitor(adapter, "photos");
    assert.equal(row.state, "down");
    assert.equal(row.own_message, message);
    assert.doesNotMatch(row.results, /10\.0\.0\.5/);
    assert.equal(home.checks, 0);
    await adapter.prepare("UPDATE scheduler_state SET last_run_at = NULL").run();
  }
});

both("a tunnel down for one tick changes nothing at all", async (adapter) => {
  const home = new Home();
  await insertDevice(adapter);
  await tick(adapter, home, 0);
  const before = await getMonitor(adapter, "photos");
  home.tunnel = false;
  const report = await tick(adapter, home, 1);
  assert.equal(report.unclear, 1);
  assert.equal(report.results, 0);
  assert.deepEqual(await getMonitor(adapter, "photos"), before);
  home.tunnel = true;
  await tick(adapter, home, 2);
  assert.deepEqual(await changes(adapter), ["null>up"]);
});

both("a tunnel down for an hour: no data with the reason, no failure, no alert, no uptime, and one write", async (adapter) => {
  const home = new Home();
  await insertDevice(adapter);
  await tick(adapter, home, 0);
  home.tunnel = false;
  let written = 0;
  for (let minute = 1; minute <= 59; minute += 1) written += (await tick(adapter, home, minute)).written;
  let row = await getMonitor(adapter, "photos");
  assert.equal(written, 1);
  assert.equal(home.checks, 59, "it is tried again every tick");
  assert.equal(row.state, null);
  assert.equal(row.own_message, HOME_UNREACHABLE);
  assert.equal(row.own_at, H, "the last result keeps its time");
  assert.equal(row.fail_count, 0);
  // Credited to its next check and no further.
  assert.deepEqual([row.up_ms, row.degraded_ms, row.down_ms], [MIN, 0, 0]);

  for (let minute = 60; minute <= 65; minute += 1) await tick(adapter, home, minute);
  assert.deepEqual((await getDailyRollups(adapter, "photos")).map((r) => [r.up_ms, r.down_ms]), [[MIN, 0]]);
  home.tunnel = true;
  await tick(adapter, home, 66);
  row = await getMonitor(adapter, "photos");
  assert.equal(row.state, "up");
  assert.deepEqual(await changes(adapter), ["null>up"]);
  assert.equal((await getAlerts(adapter, "photos")).length, 0);
});

both("a device that died while the tunnel was down is reported once it is back, after two checks", async (adapter) => {
  const home = new Home();
  await insertDevice(adapter);
  await tick(adapter, home, 0);
  home.tunnel = false;
  for (let minute = 1; minute <= 5; minute += 1) await tick(adapter, home, minute);
  home.tunnel = true;
  home.devices[ORIGIN] = GONE;
  await tick(adapter, home, 6);
  let row = await getMonitor(adapter, "photos");
  assert.equal(row.state, null);
  assert.equal(row.own_message, null, "the home can be reached again");
  await tick(adapter, home, 7);
  row = await getMonitor(adapter, "photos");
  assert.equal(row.state, "down");
  assert.deepEqual(await changes(adapter), ["null>up", "up>down"]);
});

both("a device that was down before the tunnel died is not reported again, and its recovery is", async (adapter) => {
  const home = new Home({ [ORIGIN]: REFUSED });
  await insertDevice(adapter);
  await tick(adapter, home, 0);
  await tick(adapter, home, 1);
  home.tunnel = false;
  for (let minute = 2; minute <= 5; minute += 1) await tick(adapter, home, minute);
  assert.equal((await getMonitor(adapter, "photos")).state, null);
  home.tunnel = true;
  await tick(adapter, home, 6);
  assert.equal((await getMonitor(adapter, "photos")).state, "down");
  assert.deepEqual(await changes(adapter), ["null>down"]);
  home.devices[ORIGIN] = 200;
  await tick(adapter, home, 7);
  assert.deepEqual(await changes(adapter), ["null>down", "down>up"]);
});

both("one failure before an outage and one after it are not two in a row", async (adapter) => {
  const home = new Home();
  await insertDevice(adapter);
  await tick(adapter, home, 0);
  home.devices[ORIGIN] = REFUSED;
  await tick(adapter, home, 1);
  home.tunnel = false;
  for (let minute = 2; minute <= 5; minute += 1) await tick(adapter, home, minute);
  home.tunnel = true;
  await tick(adapter, home, 6);
  assert.deepEqual(await changes(adapter), ["null>up"]);
});

both("home is cut off: the backup's one message comes as before, and the devices send none", async (adapter) => {
  const home = new Home();
  const channel = { notify_type: "webhook" as const, notify_webhook_url: "https://hooks.example.com/a" };
  await insertMonitor(adapter, { id: "main", name: "Home Canary - Example", push_token: "push-token-main-0001", grace_seconds: 240, ...channel });
  await insertDevice(adapter);
  await setStandbyForStatement(adapter, "main").run();
  const sent: { monitor: { id: string }; note: string | null }[] = [];
  const hooks: FetchLike = async (url, init) => {
    assert.equal(new URL(url).hostname, "hooks.example.com");
    sent.push(JSON.parse(String(init.body)));
    return new Response("ok");
  };
  const run = async (minute: number) => {
    const now = H + minute * MIN;
    if (home.tunnel) await applyPush(adapter, "main", { status: "up", at: now }, { lastRunAt: now - MIN });
    const report = await runScheduledTick(adapter, {
      limits: CLOUDFLARE_LIMITS, alertLimits: CLOUDFLARE_ALERT_LIMITS, subrequestLimit: 50, now, fetch: hooks, homeRoutes: homeRoutes(home.env()),
    });
    assert.ok(report.subrequests <= 50);
  };
  for (let minute = 0; minute < 10; minute += 1) await run(minute);
  assert.equal(sent.length, 0);
  home.tunnel = false;
  for (let minute = 10; minute < 80; minute += 1) await run(minute);
  assert.deepEqual(sent.map((message) => message.monitor.id), ["main"]);
  assert.match(sent[0].note ?? "", /^Silent\. This backup is alerting\./);
  home.tunnel = true;
  for (let minute = 80; minute < 100; minute += 1) await run(minute);
  assert.deepEqual(sent.map((message) => message.monitor.id), ["main", "main"]);
});

// ------------------------------------------------------------- the tunnel check

both("five devices at once: one tunnel check, for a dead tunnel and for dead devices", async (adapter) => {
  const origins = [5, 6, 7, 8, 9].map((n) => `http://10.0.0.${n}`);
  const home = new Home(Object.fromEntries(origins.map((origin) => [origin, GONE])));
  for (const [i, origin] of origins.entries()) await insertDevice(adapter, { id: `device-${i}`, url: `${origin}/` });
  home.tunnel = false;
  let report = await tick(adapter, home, 0);
  assert.deepEqual([report.subrequests, report.unclear, report.results], [6, 5, 0]);
  assert.equal(home.checks, 1);
  home.tunnel = true;
  report = await tick(adapter, home, 1);
  assert.deepEqual([report.subrequests, report.unclear, report.results], [6, 0, 5]);
  assert.equal(home.checks, 2);
  await tick(adapter, home, 2);
  for (const i of origins.keys()) assert.equal((await getMonitor(adapter, `device-${i}`)).state, "down");
});

both("a documented fault of the service goes down with a live tunnel, and gives no result with a dead one", async (adapter) => {
  for (const [code, message] of [
    ["connection_terminated", "connection closed"],
    ["tls_certificate_error", "TLS error"],
    ["tls_protocol_error", "TLS error"],
    ["http_protocol_error", "invalid HTTP response"],
    ["http_response_incomplete", "invalid HTTP response"],
  ]) {
    await adapter.batch([adapter.prepare("DELETE FROM monitors"), adapter.prepare("UPDATE scheduler_state SET last_run_at = NULL")]);
    const home = new Home();
    await insertDevice(adapter);
    await tick(adapter, home, 0);
    home.devices[ORIGIN] = `ProxyError: ${code}`;
    home.check = GONE;
    for (const minute of [1, 2, 3]) assert.deepEqual([(await tick(adapter, home, minute)).unclear, home.checks], [1, minute], code);
    let row = await getMonitor(adapter, "photos");
    assert.deepEqual([row.state, row.own_message], [null, HOME_UNREACHABLE], code);
    assert.deepEqual(await changes(adapter), ["null>up"], code);
    home.check = undefined;
    await tick(adapter, home, 4);
    await tick(adapter, home, 5);
    row = await getMonitor(adapter, "photos");
    assert.deepEqual([row.state, row.own_message], ["down", message], code);
    assert.equal((await getAlerts(adapter, "photos")).length, 1, code);
  }
});

test("a tunnel check that times out, answers or says anything else decides nothing", async () => {
  const { adapter } = sqlite;
  await insertDevice(adapter);
  const home = new Home();
  await tick(adapter, home, 0);
  home.devices[ORIGIN] = GONE;
  let minute = 1;
  for (const answer of ["hang", 200, 502, "ProxyError: proxy_internal_error", `${REFUSED}_by_edge`] satisfies Answer[]) {
    home.check = answer;
    const report = await tick(adapter, home, minute);
    assert.deepEqual([report.unclear, report.results], [1, 0], String(answer));
    minute += 1;
  }
  // The check's own binding is missing.
  const env = home.env();
  delete env.HOME_CHECK;
  const report = await runTick(adapter, { limits: CLOUDFLARE_LIMITS, now: H + minute * MIN, fetch: noPublic, homeRoutes: homeRoutes(env) });
  assert.deepEqual([report.unclear, report.results, report.subrequests], [1, 0, 1]);
  assert.deepEqual(await changes(adapter), ["null>up"]);
});

test("a device that never answers: a timeout counts with a live tunnel and not with a dead one", async () => {
  const { adapter } = sqlite;
  const home = new Home({ [ORIGIN]: "hang" });
  await insertDevice(adapter, { timeout_ms: 50 });
  home.check = GONE;
  assert.equal((await tick(adapter, home, 0)).unclear, 1);
  home.check = undefined;
  await tick(adapter, home, 1);
  await tick(adapter, home, 2);
  const row = await getMonitor(adapter, "photos");
  assert.equal(row.state, "down");
  assert.equal(row.own_message, "timeout after 50 ms");
});

both("unknown errors and a missing binding give no result, never up or down, and no other request", async (adapter) => {
  const home = new Home();
  await insertDevice(adapter);
  await tick(adapter, home, 0);
  let minute = 1;
  for (const text of ["ProxyError: fetch() failed: port_not_open", "ProxyError: something_new", `${REFUSED}_maybe`, "internal error"]) {
    home.devices[ORIGIN] = text;
    assert.equal((await tick(adapter, home, minute)).unclear, 1, text);
    minute += 1;
  }
  assert.equal(home.checks, 0);
  assert.equal((await getMonitor(adapter, "photos")).own_message, ROUTE_UNCLEAR);
  const env = home.env();
  delete env.HOME_ROUTE_1;
  const report = await runTick(adapter, { limits: CLOUDFLARE_LIMITS, now: H + minute * MIN, fetch: noPublic, homeRoutes: homeRoutes(env) });
  assert.deepEqual([report.unclear, report.subrequests], [1, 0]);
  assert.deepEqual(await changes(adapter), ["null>up"]);
  assert.equal((await getAlerts(adapter, "photos")).length, 0);
});

test("monitors waiting for the home go after the checks that work, keyword checks too", async () => {
  const waiting = { own_state: null, own_message: HOME_UNREACHABLE, own_at: H - 60 * MIN };
  const rows: MonitorRecord[] = [];
  for (let i = 0; i < 45; i += 1) {
    rows.push(await insertDevice(sqlite.adapter, { id: `home-${i}`, keyword: i < 10 ? "ok" : null, ...waiting }));
  }
  const working = { url: "https://example.com/", own_state: "up" as const, own_at: H - MIN };
  rows.push(await insertDevice(sqlite.adapter, { id: "site", ...working }));
  rows.push(await insertDevice(sqlite.adapter, { id: "site-keyword", keyword: "ok", ...working }));
  const plan = planChecks(rows, H, CLOUDFLARE_LIMITS);
  assert.deepEqual(plan.checks.slice(0, 2).map((row) => row.id), ["site", "site-keyword"]);
  assert.equal(plan.checks.length, 40);
});

// ------------------------------------------------------------- where requests go

test("a route is used for its exact origin only; every other private address is refused without a request", async () => {
  const home = new Home({ [ORIGIN]: 200 });
  for (const url of ["https://10.0.0.5:8080/", "http://10.0.0.5/", "http://10.0.0.5:8081/", "http://10.0.0.6:8080/", "http://user:pw@10.0.0.5:8080/"]) {
    await sqlite.adapter.prepare("DELETE FROM monitors").run();
    const outcome = await check(home, { url });
    assert.match(outcome.result?.message ?? "", /^target refused/, url);
    assert.equal(outcome.subrequests, 0);
  }
  assert.deepEqual(home.hits, []);
});

test("every redirect hop picks its own route or the public rules", async () => {
  const other = "https://10.0.0.6";
  const cases: [string, Answer, Partial<MonitorRecord>, string, string[], string[]][] = [
    ["to another device with a route", redirectTo(`${other}/login`), {}, "HTTP 200", [`${ORIGIN}/`, `${other}/login`], []],
    ["to a public site", redirectTo("https://example.com/x"), {}, "HTTP 200", [`${ORIGIN}/`], ["https://example.com/x"]],
    ["to a device without a route", redirectTo("http://10.0.0.7/"), {}, "redirect refused", [`${ORIGIN}/`], []],
    ["to another port of the device", redirectTo("http://10.0.0.5/"), {}, "redirect refused", [`${ORIGIN}/`], []],
    ["from a public site to a device", 200, { url: "https://example.com/go" }, "HTTP 200", [`${ORIGIN}/a`], ["https://example.com/go"]],
  ];
  for (const [name, answer, seed, message, viaHome, viaPublic] of cases) {
    await sqlite.adapter.prepare("DELETE FROM monitors").run();
    const home = new Home({ [ORIGIN]: answer, [other]: 200 });
    const hits: string[] = [];
    const outcome = await check(home, { follow_redirects: 1, ...seed }, async (url) => {
      hits.push(url);
      return url.endsWith("/go") ? redirectTo(`${ORIGIN}/a`)() : new Response("ok");
    });
    assert.ok(outcome.result?.message.startsWith(message), `${name}: ${outcome.result?.message}`);
    assert.deepEqual([home.hits, hits], [viaHome, viaPublic], name);
    assert.equal(outcome.subrequests, viaHome.length + viaPublic.length);
  }
});

test("without HOME_ROUTES a private address is refused as before", async () => {
  assert.equal(homeRoutes({}), undefined);
  assert.equal(homeRoutes({ HOME_CHECK: { fetch } }), undefined);
  const outcome = await runHttpCheck(await insertDevice(sqlite.adapter), CLOUDFLARE_LIMITS, { fetch: noPublic });
  assert.equal(outcome.result?.message, "target refused: private-network and local hosts cannot be checked from Cloudflare");
});

// ------------------------------------------------------------- the settings copy

const SYNC = { token: SYNC_TOKEN, syncUrl: "https://backup.example.com", timeoutMs: 5000, allowPrivateTargets: true };

/** One tick's copy from `main` to a backup with this environment; the bodies that were sent. */
async function copy(main: DbAdapter, backup: DbAdapter, env: Record<string, unknown>, now: number, resolveHost?: (host: string) => Promise<string[]>): Promise<{ sent: string[]; status: number | null }> {
  const sent: string[] = [];
  let status: number | null = null;
  const fetch: FetchLike = async (url, init) => {
    sent.push(String(init.body));
    const response = await app.fetch(new Request(url, init), { DB: backup, SYNC_TOKEN, ADMIN_TOKEN, ...env } as ApiBindings);
    status = response.status;
    return response;
  };
  const options = { ...SYNC, now, fetch, resolveHost };
  await runPreparedSync(main, await prepareSync(main, options), options);
  return { sent, status };
}

async function copySetup(main: DbAdapter, backup: DbAdapter): Promise<void> {
  await insertMonitor(backup, { id: "main", name: "Home Canary - Example", push_token: "push-token-main-0001", notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/a" });
  await setStandbyForStatement(backup, "main").run();
  await insertDevice(main, { ignore_tls: 1 });
  await insertDevice(main, { id: "other", name: "Other - Example", url: "http://10.0.0.99/" });
  await insertDevice(main, { id: "login", name: "Login - Example", url: "http://user:pw@10.0.0.5:8080/" });
  await insertDevice(main, { id: "site", name: "Site - Example", url: "https://example.com/" });
}

async function copied(backup: DbAdapter): Promise<string[]> {
  const { results } = await backup.prepare("SELECT copied_from FROM monitors WHERE copied_from IS NOT NULL ORDER BY copied_from").all<{ copied_from: string }>();
  return results.map((row) => row.copied_from);
}

both("the copy: only monitors with a route follow, once the backup has said which it has", async (backup, main) => {
  await copySetup(main, backup);
  const env = new Home().env();
  const first = await copy(main, backup, env, H);
  assert.equal(first.status, 200);
  assert.doesNotMatch(first.sent[0], /10\.0\.0\./, "no home address leaves before the backup asked for it");
  assert.deepEqual(await copied(backup), ["site"]);

  const second = await copy(main, backup, env, H + MIN);
  assert.equal(second.status, 200);
  assert.deepEqual(await copied(backup), ["photos", "site"]);
  assert.doesNotMatch(second.sent[0], /10\.0\.0\.99|user:pw/);
  assert.deepEqual((JSON.parse(second.sent[0]) as { skipped: unknown }).skipped, [
    { name: "Login - Example", reason: "home" },
    { name: "Other - Example", reason: "home" },
  ]);
  assert.deepEqual((await copy(main, backup, env, H + 2 * MIN)).sent, [], "then it is quiet");
});

both("the copy: a route that disappears takes its copy away and leaves the others", async (backup, main) => {
  await copySetup(main, backup);
  const both = new Home({ [ORIGIN]: 200, "http://10.0.0.99": 200 });
  await copy(main, backup, both.env(), H);
  await copy(main, backup, both.env(), H + MIN);
  assert.deepEqual(await copied(backup), ["other", "photos", "site"]);

  // Until the main one hears of it, the copy without a route gives no result.
  const one = new Home({ "http://10.0.0.99": 200 });
  await tick(backup, one, 2, async () => new Response("ok"));
  const { results } = await backup.prepare("SELECT * FROM monitors WHERE copied_from = 'photos'").all<MonitorRecord>();
  assert.deepEqual([results[0].state, results[0].own_message], [null, ROUTE_GONE]);

  await main.prepare("UPDATE monitors SET name = 'Site 2 - Example' WHERE id = 'site'").run();
  assert.equal((await copy(main, backup, one.env(), H + 3 * MIN)).status, 400);
  assert.deepEqual(await copied(backup), ["other", "photos", "site"], "a refused copy changes nothing");
  assert.equal((await copy(main, backup, one.env(), H + 4 * MIN)).status, 200);
  assert.deepEqual(await copied(backup), ["other", "site"]);
});

const NAMED = "https://nas.example.test";

/** A copied monitor by address, one by name, and one whose public site leads to the named device. */
async function namedSetup(main: DbAdapter, backup: DbAdapter): Promise<Home> {
  await copySetup(main, backup);
  await insertDevice(main, { id: "nas", name: "NAS - Example", url: `${NAMED}/` });
  await insertDevice(main, { id: "hop", name: "Hop - Example", url: "https://go.example.com/", follow_redirects: 1 });
  const home = new Home({ [ORIGIN]: 200, [NAMED]: 200 });
  await copy(main, backup, home.env(), H, PRIVATE_NAS);
  await copy(main, backup, home.env(), H + MIN, PRIVATE_NAS);
  assert.deepEqual(await copied(backup), ["hop", "nas", "photos", "site"]);
  return home;
}
/** The main one's name lookup: the NAS has a home address. */
const PRIVATE_NAS = async (host: string) => [host === "nas.example.test" ? "10.0.0.6" : "203.0.113.7"];

const byMain = async (backup: DbAdapter, id: string) =>
  (await backup.prepare("SELECT * FROM monitors WHERE copied_from = ?").bind(id).all<MonitorRecord>()).results[0];

for (const [name, left] of [["one route", [ORIGIN]], ["HOME_ROUTES", []]] as const) {
  both(`a removed route (${name}): the copied monitor gives no result and makes no request until the next copy, also by name`, async (backup, main) => {
    const home = await namedSetup(main, backup);
    const hits: string[] = [];
    const web: FetchLike = async (url) => {
      hits.push(url);
      if (new URL(url).origin === NAMED) throw new Error("no such host");
      return url === "https://go.example.com/" ? redirectTo(`${NAMED}/`)() : new Response("ok");
    };
    await tick(backup, home, 2, web);
    for (const id of ["nas", "hop", "photos"]) assert.equal((await byMain(backup, id)).state, "up", id);

    const after = new Home(Object.fromEntries(left.map((origin) => [origin, 200])));
    const env = left.length > 0 ? after.env() : {};
    const run = (minute: number) =>
      runTick(backup, { limits: CLOUDFLARE_LIMITS, now: H + minute * MIN, fetch: web, homeRoutes: homeRoutes(env) });
    for (let minute = 3; minute < 30; minute += 1) await run(minute);
    for (const id of ["nas", "hop"]) {
      const row = await byMain(backup, id);
      assert.deepEqual([row.state, row.own_message, row.fail_count], [null, ROUTE_GONE, 0], id);
      assert.deepEqual(await changes(backup, row.id), ["null>up"], id);
      assert.equal((await getAlerts(backup, row.id)).length, 0, id);
    }

    // The main one's first copy was made for the old routes: refused, and the
    // monitor stays without a request until the second one takes it away.
    await main.prepare("UPDATE monitors SET name = 'Site 2 - Example' WHERE id = 'site'").run();
    assert.equal((await copy(main, backup, env, H + 30 * MIN, PRIVATE_NAS)).status, 400);
    await run(30);
    assert.equal((await byMain(backup, "nas")).own_message, ROUTE_GONE);
    assert.equal((await copy(main, backup, env, H + 31 * MIN, PRIVATE_NAS)).status, 200);
    assert.deepEqual(await copied(backup), left.length > 0 ? ["hop", "photos", "site"] : ["hop", "site"]);
    assert.ok(!hits.some((url) => url.startsWith(NAMED)), "never asked over the public internet");
  });
}

both("a removed route: a name the main one finds on the internet is checked there after the next copy", async (backup, main) => {
  await namedSetup(main, backup);
  const everywhere = async () => ["203.0.113.7"];
  await main.prepare("UPDATE monitors SET name = 'Site 2 - Example' WHERE id = 'site'").run();
  assert.equal((await copy(main, backup, {}, H + 2 * MIN, everywhere)).status, 400);
  assert.equal((await copy(main, backup, {}, H + 3 * MIN, everywhere)).status, 200);
  await runTick(backup, { limits: CLOUDFLARE_LIMITS, now: H + 4 * MIN, fetch: async () => new Response("ok") });
  assert.equal((await byMain(backup, "nas")).state, "up");
});

both("a removed route: a copy kept because its name cannot be looked up still makes no request", async (backup, main) => {
  const home = await namedSetup(main, backup);
  await tick(backup, home, 2, async () => new Response("ok"));
  const nowhere = async (host: string) => (host === "nas.example.test" ? [] : ["203.0.113.7"]);
  await main.prepare("UPDATE monitors SET name = 'Site 2 - Example' WHERE id = 'site'").run();
  assert.equal((await copy(main, backup, {}, H + 3 * MIN, nowhere)).status, 400);
  assert.equal((await copy(main, backup, {}, H + 4 * MIN, nowhere)).status, 200);
  assert.ok((await copied(backup)).includes("nas"));
  const hits: string[] = [];
  await runTick(backup, { limits: CLOUDFLARE_LIMITS, now: H + 5 * MIN, fetch: async (url) => (hits.push(url), new Response("ok")) });
  assert.ok(!hits.some((url) => url.startsWith(NAMED)));
});

/** Two named devices copied and checked at home; then both routes go, and only the wiki's name can be looked up. */
async function removedRoutes(main: DbAdapter, backup: DbAdapter) {
  await namedSetup(main, backup);
  await insertDevice(main, { id: "wiki", name: "Wiki - Example", url: "https://wiki.example.test/" });
  const home = new Home({ [ORIGIN]: 200, [NAMED]: 200, "https://wiki.example.test": 200 });
  const atHome = async (host: string) => [host.endsWith(".test") ? "10.0.0.6" : "203.0.113.7"];
  await copy(main, backup, home.env(), H + 2 * MIN, atHome);
  await copy(main, backup, home.env(), H + 3 * MIN, atHome);
  await tick(backup, home, 4, async () => new Response("ok"));

  // Both routes go. The main one now finds the wiki on the internet, and cannot look the NAS up.
  const later = async (host: string) => (host === "nas.example.test" ? [] : ["203.0.113.7"]);
  await main.prepare("UPDATE monitors SET name = 'Site 2 - Example' WHERE id = 'site'").run();
  assert.equal((await copy(main, backup, {}, H + 5 * MIN, later)).status, 400);
  assert.equal((await copy(main, backup, {}, H + 6 * MIN, later)).status, 200);
  const hits: string[] = [];
  const web: FetchLike = async (url) => (hits.push(url), new Response("ok"));
  return { hits, web };
}

/** `home_routes_seen` as the first version with home routes reads it: the strings of a list. */
async function seenByOldVersion(adapter: DbAdapter): Promise<unknown[]> {
  const row = await adapter.prepare("SELECT value FROM settings WHERE key = 'home_routes_seen'").first<{ value: string }>();
  const value: unknown = JSON.parse(row?.value ?? "[]");
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}

both("a removed route: one name that cannot be looked up keeps only its own copy without a request", async (backup, main) => {
  const { hits, web } = await removedRoutes(main, backup);
  await runTick(backup, { limits: CLOUDFLARE_LIMITS, now: H + 7 * MIN, fetch: web });
  assert.equal((await byMain(backup, "wiki")).state, "up");
  assert.equal((await byMain(backup, "nas")).own_message, ROUTE_GONE);
  assert.ok(!hits.some((url) => url.startsWith(NAMED)));

  // A route added back and removed again is remembered beside the kept copy's.
  await tick(backup, new Home({ "https://wiki.example.test": 200 }), 8, web);
  hits.length = 0;
  await runTick(backup, { limits: CLOUDFLARE_LIMITS, now: H + 9 * MIN, fetch: web });
  assert.ok(!hits.some((url) => url.startsWith(NAMED) || url.startsWith("https://wiki.example.test")));
});

both("a removed route: an older version still finds every gone origin in the stored list", async (backup, main) => {
  const { web } = await removedRoutes(main, backup);
  const gone = [ORIGIN, NAMED, "https://wiki.example.test"].sort();
  assert.deepEqual((await seenByOldVersion(backup)).sort(), gone);

  // Also after a route is new again.
  await tick(backup, new Home({ "https://wiki.example.test": 200 }), 8, web);
  assert.deepEqual((await seenByOldVersion(backup)).sort(), gone);
});

both("a removed route: a later failed lookup does not stop a monitor already found on the internet", async (backup, main) => {
  const { hits, web } = await removedRoutes(main, backup);
  await runTick(backup, { limits: CLOUDFLARE_LIMITS, now: H + 7 * MIN, fetch: web });
  assert.equal((await byMain(backup, "wiki")).state, "up");

  await main.prepare("UPDATE monitors SET name = 'Site 3 - Example' WHERE id = 'site'").run();
  assert.equal((await copy(main, backup, {}, H + 8 * MIN, async (host) => (host.endsWith(".test") ? [] : ["203.0.113.7"]))).status, 200);
  assert.equal((await byMain(backup, "site")).name, "Site 3 - Example");
  hits.length = 0;
  await runTick(backup, { limits: CLOUDFLARE_LIMITS, now: H + 9 * MIN, fetch: web });
  assert.ok(hits.some((url) => url.startsWith("https://wiki.example.test")));
  assert.ok(!hits.some((url) => url.startsWith(NAMED)));
  assert.equal((await byMain(backup, "nas")).own_message, ROUTE_GONE);

  // Once every name is looked up, nothing is held any more.
  await main.prepare("UPDATE monitors SET name = 'Site 4 - Example' WHERE id = 'site'").run();
  assert.equal((await copy(main, backup, {}, H + 10 * MIN, async () => ["203.0.113.7"])).status, 200);
  assert.deepEqual(await seenByOldVersion(backup), []);
});

both("the copy: the main one keeps at most 100 routes from the backup, and only origins", async (main) => {
  await insertDevice(main);
  const many = Array.from({ length: 150 }, (_, i) => `http://10.0.1.${i}`);
  const bad = ["not a url", "ftp://10.0.0.1", "http://10.0.0.1/path", `http://${"a".repeat(300)}.test`, 7];
  const fetch: FetchLike = async (_url, init) =>
    Response.json({ ok: true, version: 1, fingerprint: (JSON.parse(String(init.body)) as { fingerprint: string }).fingerprint, at: H, monitors: 0, windows: 0, skipped: [], unheard_push: [], keep: [], changed: false, home_routes: [...bad, ...many] });
  const options = { ...SYNC, now: H, fetch };
  await runPreparedSync(main, await prepareSync(main, options), options);
  assert.deepEqual((await readSyncOut(main))?.home_routes, many.slice(0, 100));
});

both("the silent message counts home checks whose route tells nothing", async (adapter) => {
  await insertMonitor(adapter, { id: "main", name: "Home Canary - Example", push_token: "push-token-main-0001", notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/a" });
  await setStandbyForStatement(adapter, "main").run();
  for (const id of ["a", "b"]) await insertDevice(adapter, { id, name: `Device ${id} - Example`, copied_from: id });
  const home = new Home();
  home.tunnel = false;
  const messages: string[] = [];
  // The main one is heard once, then silent.
  for (const minute of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
    if (minute === 1) assert.ok((await applyPush(adapter, "main", { status: "up", at: H + 30_000 }, await readSchedulerContext(adapter))).ok);
    await runScheduledTick(adapter, {
      limits: CLOUDFLARE_LIMITS,
      alertLimits: CLOUDFLARE_ALERT_LIMITS,
      subrequestLimit: 50,
      now: H + minute * MIN,
      homeRoutes: homeRoutes(home.env()),
      fetch: async (_url, init) => (messages.push(String(init.body)), new Response("ok")),
    });
  }
  assert.match(messages.join("\n"), /2 checks at home aren't being watched\./);
});

both("the copy: a backup put back to a version without routes gets none after one refused copy", async (backup, main) => {
  await copySetup(main, backup);
  const env = new Home().env();
  await copy(main, backup, env, H);
  await main.prepare("UPDATE monitors SET name = 'Site 2 - Example' WHERE id = 'site'").run();
  const sent: string[] = [];
  const old: FetchLike = async (_url, init) => {
    sent.push(String(init.body));
    return Response.json({ ok: false, error: "unsupported_field", message: "This backup does not understand the field: home_routes." }, { status: 400 });
  };
  for (const minute of [2, 3]) {
    const options = { ...SYNC, now: H + minute * MIN, fetch: old };
    await runPreparedSync(main, await prepareSync(main, options), options);
  }
  assert.match(sent[0], /"home_routes"/);
  assert.doesNotMatch(sent[1], /"home_routes"|10\.0\.0\./);
});

both("the copy: a backup without routes, old or new, gets no home monitor, also after it had some", async (backup, main) => {
  await copySetup(main, backup);
  // Such a backup answers without the list, as every version before this one does.
  assert.equal((await copy(main, backup, {}, H)).status, 200);
  assert.deepEqual((await copy(main, backup, {}, H + MIN)).sent, []);

  await main.prepare("UPDATE monitors SET name = 'Site 2 - Example' WHERE id = 'site'").run();
  const env = new Home().env();
  await copy(main, backup, env, H + 2 * MIN);
  await copy(main, backup, env, H + 3 * MIN);
  assert.deepEqual(await copied(backup), ["photos", "site"]);
  await main.prepare("UPDATE monitors SET name = 'Site 3 - Example' WHERE id = 'site'").run();
  assert.equal((await copy(main, backup, {}, H + 4 * MIN)).status, 400);
  assert.equal((await copy(main, backup, {}, H + 5 * MIN)).status, 200);
  assert.deepEqual(await copied(backup), ["site"]);
});

both("the copy: a backup that cannot be reached for a moment does not lose its home monitors", async (backup, main) => {
  await copySetup(main, backup);
  const env = new Home().env();
  await copy(main, backup, env, H);
  await copy(main, backup, env, H + MIN);
  await main.prepare("UPDATE monitors SET name = 'Site 2 - Example' WHERE id = 'site'").run();
  for (const [i, answer] of [new Response("busy", { status: 503 }), Response.json({ ok: false, error: "busy", message: "Busy" }, { status: 409 })].entries()) {
    const options = { ...SYNC, now: H + (2 + i) * MIN, fetch: async () => answer };
    await runPreparedSync(main, await prepareSync(main, options), options);
  }
  assert.deepEqual((await readSyncOut(main))?.home_routes, [ORIGIN]);
});

// ------------------------------------------------------------- who sees an address

both("only the signed-in admin and the copy see a route's address", async (adapter) => {
  const env = { DB: adapter, ADMIN_TOKEN, SYNC_TOKEN, ...new Home({ [ORIGIN]: GONE }).env() } as ApiBindings;
  await insertDevice(adapter);
  await setVisibility(adapter, "details");
  const home = new Home({ [ORIGIN]: GONE });
  await tick(adapter, home, 0);
  await tick(adapter, home, 1);
  const get = async (path: string, token?: string) => {
    const response = await app.fetch(new Request(`https://canary.example.com${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), env);
    return { status: response.status, text: await response.text() };
  };
  const status = await get("/api/status");
  assert.equal(status.status, 200);
  assert.match(status.text, /host unreachable/);
  assert.doesNotMatch(status.text, /10\.0\.0\.5|HOME_/);
  assert.equal((await get("/api/v1/installation")).status, 401);
  assert.doesNotMatch((await get("/api/v1/sync", ADMIN_TOKEN)).text, /10\.0\.0\.5/);
  const installation = JSON.parse((await get("/api/v1/installation", ADMIN_TOKEN)).text) as { home_routes?: string[] };
  assert.deepEqual(installation.home_routes, [ORIGIN]);
});

// ------------------------------------------------------------- the build variable

test("HOME_ROUTES: unset or empty is off; a good list becomes bindings", () => {
  assert.equal(parseHomeRoutes(undefined), null);
  assert.equal(parseHomeRoutes(" "), null);
  assert.deepEqual(
    parseHomeRoutes('[{"origin":"http://10.0.0.5:80/","service":"a-1"},{"check":true,"service":"c-1"},{"origin":"https://nas.home.example:8443","service":"b-1"}]'),
    {
      services: { HOME_ROUTE_1: "a-1", HOME_CHECK: "c-1", HOME_ROUTE_3: "b-1" },
      origins: { "http://10.0.0.5": "HOME_ROUTE_1", "https://nas.home.example:8443": "HOME_ROUTE_3" },
    },
  );
});

test("HOME_ROUTES: each broken list has its own message, which quotes nothing from the list", () => {
  const device = { origin: "http://10.0.0.5:8080", service: "secret-id" };
  const tunnel = { check: true, service: "secret-id" };
  const cases: [unknown, RegExp][] = [
    ["[{10.0.0.5", /is not valid JSON/],
    [{ ...device }, /must be a JSON list/],
    [["10.0.0.5"], /entry 1 must be an object/],
    [[tunnel, { ...device, name: "10.0.0.5" }], /entry 2 has a field other than/],
    [[{ origin: device.origin }], /entry 1 needs the id/],
    [[{ ...device, service: "" }], /entry 1 needs the id/],
    [[device], /has no tunnel check/],
    [[], /has no tunnel check/],
    [[tunnel], /lists no device/],
    [[device, tunnel, tunnel], /entry 3 is a second tunnel check/],
    [[{ ...device, check: true }], /entry 1 must have either/],
    [[{ service: "secret-id", check: false }], /entry 1 must have either/],
    [[tunnel, device, { ...device, origin: "http://10.0.0.5:8080/" }], /entry 3 repeats the origin/],
    ...["10.0.0.5:8080", "ftp://10.0.0.5", "http://10.0.0.5/path", "http://10.0.0.5/?a", "http://10.0.0.5/#a", "http://u:p@10.0.0.5", 5, undefined].map(
      (origin): [unknown, RegExp] => [[tunnel, { ...device, origin }], /entry 2 needs an "origin"/],
    ),
  ];
  for (const [list, message] of cases) {
    const raw = typeof list === "string" ? list : JSON.stringify(list);
    assert.throws(() => parseHomeRoutes(raw), (error: Error) => {
      assert.match(error.message, message, raw);
      assert.doesNotMatch(error.message, /10\.0\.0|secret-id/);
      return true;
    });
  }
});
