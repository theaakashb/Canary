// Port checks: a pull monitor whose address is `tcp://host:port`.

import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import { apiProblem, buildBody, emptyForm, formFrom } from "../src/client/lib/form.ts";
import { kindName, where } from "../src/client/lib/monitor.ts";
import type { ApiInstallation, ApiMonitor } from "../src/client/lib/types.ts";
import type { DbAdapter } from "../src/db/types.ts";
import type { MonitorRecord } from "../src/state/engine.ts";
import { homeRoutes } from "../src/home-routes.ts";
import { HOME_UNREACHABLE, type FetchLike } from "../src/scheduler/http-check.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import { nodeConnect } from "../src/scheduler/node-connect.ts";
import { runPortCheck, type ConnectLike } from "../src/scheduler/port-check.ts";
import { checkPortTarget, checkTarget, isPortUrl } from "../src/scheduler/target.ts";
import { HOME_FIRST_EVERY, HOME_FIRST_MINUTES, planChecks, runTick } from "../src/scheduler/tick.ts";
import { prepareSync, runPreparedSync } from "../src/sync/client.ts";
import { readSyncOut } from "../src/sync/state.ts";
import { createD1Backend, createSqliteBackend, getAlerts, getMonitor, insertMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";

const MIN = 60_000;
const H = 1_700_006_400_000;
const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const SYNC_TOKEN = "unit-test-sync-token-bbbbbbbbbbbbbbbbbb";
const CF: TickLimits = { ...CLOUDFLARE_LIMITS, maxTimeoutMs: 100 };

let d1: TestBackend;
let sqlite: TestBackend;
let server: Server;
let open: number;
let shut: number;
const accepted = new Set<Socket>();
const received: Buffer[] = [];

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  server = createServer((socket) => {
    accepted.add(socket);
    socket.on("data", (data) => received.push(data));
    socket.on("error", () => undefined);
    socket.on("close", () => accepted.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open = (server.address() as AddressInfo).port;
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  shut = (other.address() as AddressInfo).port;
  await new Promise((resolve) => other.close(resolve));
});
after(async () => {
  await d1.close();
  await sqlite.close();
  for (const socket of accepted) socket.destroy();
  server.close();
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

type Answer = "open" | "silent" | Error;

/** The Workers `connect()`, as measured: a refusal rejects `opened` and `closed`, and `close()` waits for `opened`. */
function fakeConnect(answers: Record<string, Answer>) {
  const log = { asked: [] as string[], closed: [] as string[] };
  const connect: ConnectLike = ({ hostname, port }) => {
    const key = `${hostname}:${port}`;
    log.asked.push(key);
    const answer = answers[key] ?? "open";
    const opened =
      answer === "silent" ? new Promise<never>(() => undefined) : answer === "open" ? Promise.resolve({ remoteAddress: key }) : Promise.reject(answer);
    return {
      opened,
      closed: answer instanceof Error ? Promise.reject(answer) : new Promise<never>(() => undefined),
      close: () => {
        log.closed.push(key);
        return opened.then(() => undefined);
      },
    };
  };
  return { connect, log };
}

const REFUSED = new Error("proxy request failed, cannot connect to the specified address");
const pull = (id: string, url: string, more = {}) => ({ id, name: `${id} - Example`, type: "pull" as const, url, ...more });
const row = (url: string, more = {}) => insertMonitor(sqlite.adapter, pull("one", url, more));

test("a port target is read as hostile input", () => {
  for (const [raw, url] of [
    ["tcp://DB.example.com:5432", "tcp://db.example.com:5432"],
    ["tcp://db.example.com:80", "tcp://db.example.com:80"],
    ["tcp://[2001:DB8::1]:22", "tcp://[2001:db8::1]:22"],
    ["TCP://203.0.113.7:00022", "tcp://203.0.113.7:22"],
  ]) {
    const target = checkPortTarget(raw, false);
    assert.equal(target.ok && target.url, url, raw);
  }
  for (const raw of [
    "tcp://db.example.com", "tcp://db.example.com:", "tcp://:22", "tcp://a@b.example.com:22", "tcp://a:b@c.example.com:22",
    "tcp://db.example.com:22/", "tcp://db.example.com:22/x", "tcp://db.example.com:22?x", "tcp://db.example.com:22#x", "tcp://db.example.com:+22",
    "tcp://db.example.com:0", "tcp://db.example.com:65536", "tcp://db example.com:22", "tcp://db.example.com\n:22", "tcp:db.example.com:22", "https://db.example.com:22", "tcp://[::1:22",
  ]) {
    assert.equal(checkPortTarget(raw, true).ok, false, raw);
  }
  // On Cloudflare: every spelling of a private address, local names, port 25 and Cloudflare's own addresses.
  for (const host of ["127.0.0.1", "0x7f.1", "2130706433", "10.0.0.5", "169.254.169.254", "[::1]", "[::ffff:10.0.0.5]", "[fd00::1]", "[64:ff9b::a00:5]", "localhost", "nas", "nas.local", "%31%30.0.0.5"]) {
    const target = checkPortTarget(`tcp://${host}:22`, false);
    assert.match(target.ok ? "" : target.reason, /private-network/, host);
    assert.equal(checkPortTarget(`tcp://${host}:22`, true).ok, true, host);
  }
  const reason = (raw: string) => { const t = checkPortTarget(raw, false); return t.ok ? "" : t.reason; };
  assert.match(reason("tcp://mail.example.com:25"), /port 25/);
  assert.match(reason("tcp://104.16.1.1:443"), /its own addresses/);
  assert.match(reason("tcp://[2606:4700::1111]:443"), /its own addresses/);
  // Webhooks and the agent keep refusing it.
  assert.equal(checkTarget("tcp://db.example.com:22", true).ok, false);
});

test("Node: an open port is up with a latency, sends nothing and is closed again", async () => {
  received.length = 0;
  const outcome = await runPortCheck(await row(`tcp://127.0.0.1:${open}`), NODE_LIMITS, { connect: nodeConnect });
  assert.equal(outcome.result?.status, "up");
  assert.equal(outcome.result?.message, "port open");
  assert.ok(outcome.result!.latencyMs! >= 0);
  assert.equal(outcome.subrequests, 1);
  for (let i = 0; i < 100 && accepted.size > 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(accepted.size, 0, "closed");
  assert.equal(received.length, 0, "nothing sent");
});

test("Node: a closed port and an unknown name are down, in fixed words without the address", async () => {
  const closed = await runPortCheck(await row(`tcp://127.0.0.1:${shut}`), NODE_LIMITS, { connect: nodeConnect });
  assert.deepEqual(closed.result, { status: "down", message: "connection refused", latencyMs: null });
  const failed: ConnectLike = () => ({ opened: Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND db.example.com"), { code: "ENOTFOUND" })), close: () => undefined });
  await resetBackend(sqlite.adapter);
  assert.equal((await runPortCheck(await row("tcp://db.example.com:22"), NODE_LIMITS, { connect: failed })).result?.message, "could not resolve the name");
});

test("the address really connected to is checked too, where private ones are not allowed", async () => {
  // A public name that leads to this machine, through Node's real socket.
  const rebound: ConnectLike = ({ port }) => nodeConnect({ hostname: "127.0.0.1", port });
  const outcome = await runPortCheck(await row(`tcp://db.example.com:${open}`), CF, { connect: rebound });
  assert.equal(outcome.result?.status, "down");
  assert.match(outcome.result!.message, /^target refused/);
});

test("a refused target makes no connection; no connector is a clear failure", async () => {
  const { connect, log } = fakeConnect({});
  const refused = await runPortCheck(await row("tcp://10.0.0.5:22"), CF, { connect });
  assert.match(refused.result!.message, /^target refused: private-network/);
  assert.equal(refused.subrequests, 0);
  assert.deepEqual(log.asked, []);
  assert.equal((await runPortCheck(await getMonitor(sqlite.adapter, "one"), NODE_LIMITS, {})).result?.message, "this check is not supported on this target");
});

test("the socket is closed after success, refusal, timeout and a stopped tick", async () => {
  const { connect, log } = fakeConnect({ "shut.example.com:22": REFUSED, "web.example.com:80": new Error(`${REFUSED.message}. It looks like`), "quiet.example.com:22": "silent" });
  const check = async (url: string, signal?: AbortSignal) => {
    await resetBackend(sqlite.adapter);
    return runPortCheck(await row(url), CF, { connect, signal });
  };
  assert.equal((await check("tcp://db.example.com:22")).result?.status, "up");
  for (const url of ["tcp://shut.example.com:22", "tcp://web.example.com:80"]) {
    assert.equal((await check(url)).result?.message, "could not connect: the port is closed, the name does not exist, or Cloudflare does not allow this address");
  }
  const quiet = await check("tcp://quiet.example.com:22");
  assert.equal(quiet.result?.message, "timeout after 100 ms");
  assert.equal(quiet.silent, true);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  assert.equal((await check("tcp://quiet.example.com:22", controller.signal)).result, null);
  assert.deepEqual(log.closed, log.asked);
  assert.equal(log.closed.length, 5);
});

test("an open port slower than the threshold is degraded", async () => {
  let at = 0;
  const outcome = await runPortCheck(await row("tcp://db.example.com:22", { latency_threshold_ms: 50 }), CF, { connect: fakeConnect({}).connect, now: () => (at += 80) });
  assert.deepEqual(outcome.result, { status: "degraded", message: "port open in 80 ms, over 50 ms", latencyMs: 80 });
});

for (const [target, limits] of [["Cloudflare", CF], ["Node", { ...NODE_LIMITS, maxTimeoutMs: 100 }]] as const) {
  both(`${target}: two failures in a row make a closed or silent port down, with one alert`, async (adapter) => {
    const alert = { notify_type: "webhook" as const, notify_webhook_url: "https://hooks.example.com/a" };
    for (const id of ["fine", "shut", "quiet"]) await insertMonitor(adapter, pull(id, `tcp://${id}.example.com:22`, alert));
    const answers: Record<string, Answer> = {};
    const { connect } = fakeConnect(answers);
    const run = (minute: number) => runTick(adapter, { limits, now: H + minute * MIN, connect });
    const states = async () => Promise.all(["fine", "shut", "quiet"].map(async (id) => (await getMonitor(adapter, id)).state));
    const report = await run(0);
    assert.deepEqual([report.checks, report.subrequests, report.results], [3, 3, 3]);
    assert.deepEqual(await states(), ["up", "up", "up"]);
    answers["shut.example.com:22"] = REFUSED;
    answers["quiet.example.com:22"] = "silent";
    await run(1);
    assert.deepEqual(await states(), ["up", "up", "up"]);
    await run(2);
    assert.deepEqual(await states(), ["up", "down", "down"]);
    await run(3);
    assert.equal((await getAlerts(adapter, "shut")).filter((a) => a.to_state === "down").length, 1);
    assert.equal((await getAlerts(adapter, "fine")).length, 0);
  });
}

both("Cloudflare: silent ports never take a connection from web checks or alerts, and none starves", async (adapter) => {
  const answers: Record<string, Answer> = {};
  // Six silent ports, all due before the web check and the port that works.
  for (let i = 0; i < 6; i += 1) {
    await insertMonitor(adapter, pull(`a${i}`, `tcp://quiet${i}.example.com:22`));
    answers[`quiet${i}.example.com:22`] = "silent";
  }
  await insertMonitor(adapter, pull("port", "tcp://fine.example.com:22"));
  await insertMonitor(adapter, pull("web", "https://site.example.com/"));
  const { connect, log } = fakeConnect(answers);
  let atWeb = -1;
  const fetch: FetchLike = async () => {
    atWeb = log.asked.length;
    return new Response("ok");
  };
  const run = (minute: number) => runTick(adapter, { limits: CF, now: H + minute * MIN, connect, fetch });
  const first = await run(0);
  assert.equal(atWeb, 0, "the web check started first");
  assert.equal(log.asked.length, 3, "three connections stay free");
  assert.equal(first.deferred, 4);
  await run(1);
  await run(2);
  assert.equal((await getMonitor(adapter, "port")).state, "up");
  assert.equal(new Set(log.asked).size, 7, "every port had its turn");
});

/** Runs `minutes` ticks on SQLite with Cloudflare's limits and gives the minutes in which each monitor was checked. */
async function simulate(
  minutes: number,
  silent: (id: string, minute: number) => boolean,
  tunnelUp: (minute: number) => boolean = () => true,
  missed: (minute: number) => boolean = () => false,
) {
  const { adapter } = sqlite;
  const ran = new Map<string, number[]>();
  let minute = 0;
  const seen = (url: string): string => {
    const id = new URL(url).hostname.split(".")[0];
    ran.set(id, [...(ran.get(id) ?? []), minute]);
    return id;
  };
  const connect: ConnectLike = ({ hostname }) => ({
    opened: silent(seen(`tcp://${hostname}`), minute) ? new Promise<never>(() => undefined) : Promise.resolve({}),
    close: () => undefined,
  });
  const fetch: FetchLike = async (url) => (seen(url), new Response("ok"));
  // Two devices at home, `home0` and `home1`, behind one tunnel.
  const device = (id: string) => ({
    fetch: async () => {
      seen(`tcp://${id}`);
      if (!tunnelUp(minute)) throw new Error("ProxyError: destination_unavailable");
      return new Response("ok");
    },
  });
  const routes = homeRoutes({
    HOME_ROUTES: { [home("home0")]: "HOME_ROUTE_1", [home("home1")]: "HOME_ROUTE_2" },
    HOME_ROUTE_1: device("home0"),
    HOME_ROUTE_2: device("home1"),
    HOME_CHECK: { fetch: async () => { throw new Error(tunnelUp(minute) ? "ProxyError: connection_refused" : "ProxyError: destination_unavailable"); } },
  });
  for (; minute < minutes; minute += 1) {
    if (missed(minute)) continue;
    const report = await runTick(adapter, { limits: { ...CLOUDFLARE_LIMITS, maxTimeoutMs: 5 }, now: H + minute * MIN, connect, fetch, homeRoutes: routes });
    // The tunnel check is one more.
    assert.ok(report.checks <= 40 && report.subrequests <= 41);
  }
  return ran;
}

/** The longest wait between two checks of a monitor, the start and the end included. */
const longestGap = (minutes: number[] = [], end: number): number =>
  Math.max(...[...minutes, end].map((at, i) => at - (i === 0 ? 0 : minutes[i - 1])));

const many = async (count: number, id: string, url: (id: string) => string, more: object) => {
  for (let i = 0; i < count; i += 1) await insertMonitor(sqlite.adapter, pull(`${id}${i}`, url(`${id}${i}`), more));
};
const web = (id: string) => `https://${id}.example.com/`;
const home = (id: string) => `http://10.0.0.${id.slice(4)}:8080`;
const port = (id: string) => `tcp://${id}.example.com:22`;

test("Cloudflare: with 75 checks due, every web check runs on time, and a silent port is still seen recovering", async () => {
  await many(30, "web", web, {});
  await many(45, "port", port, { interval_seconds: 300 });
  // All ports are silent; one works again from minute 30.
  const ran = await simulate(50, (id, minute) => id !== "port7" || minute < 30);
  for (let i = 0; i < 30; i += 1) assert.equal(ran.get(`web${i}`)?.length, 50, `web${i}`);
  // Three silent ports a minute: 45 of them take 15 minutes.
  for (let i = 0; i < 45; i += 1) assert.ok(longestGap(ran.get(`port${i}`), 50) <= 16, `port${i}: ${ran.get(`port${i}`)}`);
  assert.equal((await getMonitor(sqlite.adapter, "port7")).state, "up");
  assert.equal((await getMonitor(sqlite.adapter, "port8")).state, "down");
});

test("Cloudflare: ports that work go before failing ones", async () => {
  await many(15, "quiet", port, {});
  await many(5, "work", port, {});
  const ran = await simulate(20, (id) => id.startsWith("quiet"));
  // The first minutes find out which ports are silent.
  for (let i = 0; i < 5; i += 1) assert.ok(ran.get(`work${i}`)!.filter((at) => at >= 6).length === 14, `work${i}`);
  for (let i = 0; i < 15; i += 1) assert.ok(longestGap(ran.get(`quiet${i}`), 20) <= 6, `quiet${i}`);
});

test("Cloudflare: a full load of web checks does not keep a port from running", async () => {
  // 195 web checks every 5 minutes are 39 a minute, all due at once.
  await many(195, "web", web, { interval_seconds: 300 });
  await many(1, "port", port, {});
  assert.ok(longestGap((await simulate(30, () => true)).get("port0"), 30) <= 5);

  // Redirecting monitors that never catch up, because 4 places each leave some empty: the port takes one of those.
  await resetBackend(sqlite.adapter);
  await sqlite.adapter.prepare("UPDATE scheduler_state SET last_run_at = NULL").run();
  await many(1, "one", web, {});
  await many(47, "hop", web, { interval_seconds: 300, follow_redirects: 1 });
  await many(1, "port", port, { interval_seconds: 300 });
  assert.ok(longestGap((await simulate(30, () => false)).get("port0"), 30) <= 5);
});

/** The first minute from `from` on in which the monitor was checked. */
const nextCheck = (minutes: number[] = [], from: number): number => minutes.find((at) => at >= from) ?? Infinity;
/** Whether home checks go before all ports in this minute after `H`. */
const homeFirst = (minute: number): boolean => (H / MIN + minute) % HOME_FIRST_EVERY < HOME_FIRST_MINUTES;
/** The tunnel is down from minute 10 to 19. */
const outage = (minute: number): boolean => minute < 10 || minute >= 20;

test("Cloudflare: waiting ports do not keep home devices on no data once the tunnel is back", async () => {
  await many(30, "web", web, {});
  await many(2, "home", home, { interval_seconds: 300 });
  await many(25, "port", port, { interval_seconds: 300 });
  // The turn before all ports ends at minute 4 and comes back at 24, so it is not what helps here.
  const ran = await simulate(24, () => true, (minute) => minute < 10 || minute >= 21);
  for (const id of ["home0", "home1"]) {
    assert.equal(nextCheck(ran.get(id), 21), 21, `${id}: ${ran.get(id)}`);
    assert.equal((await getMonitor(sqlite.adapter, id)).state, "up");
  }
  for (let i = 0; i < 30; i += 1) assert.equal(ran.get(`web${i}`)?.length, 24, `web${i}`);
});

test("Cloudflare: a home device that follows redirects recovers while ports fill the places it needs", async () => {
  // 36 web checks and 3 ports leave one place; the home check needs four.
  await many(36, "web", web, {});
  await many(1, "home", home, { interval_seconds: 300, follow_redirects: 1 });
  await many(15, "port", port, { interval_seconds: 300 });
  const ran = await simulate(30, () => true, outage);
  assert.ok(nextCheck(ran.get("home0"), 20) <= 20 + HOME_FIRST_EVERY, `${ran.get("home0")}`);
  assert.equal((await getMonitor(sqlite.adapter, "home0")).state, "up");
});

test("Cloudflare: many ports going silent at once do not hold up a home device for long", async () => {
  await many(30, "web", web, {});
  await many(1, "home", home, { interval_seconds: 300 });
  await many(45, "port", port, { interval_seconds: 300 });
  const ran = await simulate(48, (_, minute) => minute >= 17, (minute) => minute < 10 || minute >= 18);
  assert.ok(nextCheck(ran.get("home0"), 18) <= 18 + HOME_FIRST_EVERY, `${ran.get("home0")}`);
});

test("Cloudflare: a tunnel that stays down does not stop port checks", async () => {
  await many(30, "web", web, {});
  // All use the first device's route, and fill every place left.
  await many(15, "home", () => home("home0"), {});
  await many(2, "work", port, {});
  await many(12, "quiet", port, {});
  const ran = await simulate(60, (id) => id.startsWith("quiet"), () => false);
  // The first minutes find out which ports are silent. After them the working ports miss only the home checks' turn.
  const usual = Array.from({ length: 48 }, (_, i) => i + 12).filter((minute) => !homeFirst(minute));
  for (const id of ["work0", "work1"]) assert.deepEqual(ran.get(id)!.filter((at) => at >= 12), usual, id);
  for (let i = 0; i < 12; i += 1) assert.ok(longestGap(ran.get(`quiet${i}`), 60) <= 16, `quiet${i}: ${ran.get(`quiet${i}`)}`);
});

test("Cloudflare: web monitors that fall due together do not keep a home device waiting", async () => {
  // 38.4 of the 40 a minute. Six web monitors fall due in the same minute of every five.
  await many(31, "web", web, {});
  await many(6, "slow", web, { interval_seconds: 300 });
  await many(3, "work", port, {});
  await many(12, "quiet", port, { interval_seconds: 300 });
  await many(1, "home", home, { interval_seconds: 300, follow_redirects: 1 });
  const ran = await simulate(60, (id) => id.startsWith("quiet"), outage);
  assert.ok(nextCheck(ran.get("home0"), 20) <= 20 + HOME_FIRST_EVERY, `${ran.get("home0")}`);
  assert.equal((await getMonitor(sqlite.adapter, "home0")).state, "up");
});

test("Cloudflare: a home device that can wait 8 minutes without ports may wait longer than 29 with them, but recovers", async () => {
  // The home check's own turn, once in its 2 hours, comes after the end.
  // 36 web monitors every minute and 8 every 9 minutes leave the 4 places it needs in one minute of nine.
  const setup = async () => {
    await many(36, "web", web, {});
    for (const i of [0, 1, 2, 3, 4, 5, 6, 8]) await many(1, `nine${i}-`, web, { interval_seconds: 540, own_at: H + (i - 9) * MIN, own_state: "up" });
    await many(1, "home", home, { interval_seconds: 7200, follow_redirects: 1, own_at: H - 107 * MIN, own_state: "up" });
  };
  const up = (minute: number): boolean => minute < 12 || minute >= 26;
  await setup();
  assert.equal(nextCheck((await simulate(35, () => false, up)).get("home0"), 26), 26 + 8);

  await resetBackend(sqlite.adapter);
  await sqlite.adapter.prepare("UPDATE scheduler_state SET last_run_at = NULL").run();
  await setup();
  await many(1, "work", port, {});
  assert.equal(nextCheck((await simulate(62, () => false, up)).get("home0"), 26), 26 + 35);
  assert.equal((await getMonitor(sqlite.adapter, "home0")).state, "up");
});

test("Cloudflare: in random mixes near the limit, a home check that waits 5 minutes at most without ports waits 29 at most with them", () => {
  let seed = 53;
  const below = (n: number): number => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const copyOf = (rows: MonitorRecord[]): MonitorRecord[] => rows.map((row) => ({ ...row }));
  /** One minute in memory: plans it, stores the results in `rows` and gives the ids checked. */
  const step = (rows: MonitorRecord[], minute: number, tunnel: boolean): string[] => {
    const now = H + minute * MIN;
    let silent = 0;
    return planChecks(rows, now, CLOUDFLARE_LIMITS).checks.flatMap((row) => {
      if (row.url!.startsWith("tcp:") && silent >= CLOUDFLARE_LIMITS.maxSilentPorts) return [];
      if (row.id.startsWith("home") && !tunnel) {
        if (now - row.own_at! >= row.interval_seconds * 1000 + 30_000) Object.assign(row, { own_state: null, own_message: HOME_UNREACHABLE });
        return [row.id];
      }
      const down = row.id.startsWith("quiet");
      if (down) silent += 1;
      Object.assign(row, { own_at: now, own_state: "up", own_message: "ok", fail_count: down ? row.fail_count + 1 : 0 });
      return [row.id];
    });
  };
  /** Minutes until each home device is checked when the tunnel comes back at `from`; more than `most` counts as Infinity. */
  const waits = (state: MonitorRecord[], from: number, most: number): Map<string, number> => {
    const rows = copyOf(state);
    const left = new Map(rows.filter((row) => row.id.startsWith("home")).map((row) => [row.id, Infinity]));
    for (let wait = 0; wait <= most && [...left.values()].includes(Infinity); wait += 1) {
      for (const id of step(rows, from + wait, true)) if (left.get(id) === Infinity) left.set(id, wait);
    }
    return left;
  };
  const DOWN = 40;
  const FIRST = 60;
  const seen = { met: 0, late: 0, longest: 0 };
  for (let mix = 0; mix < 300; mix += 1) {
    const offset = below(HOME_FIRST_EVERY * 60);
    const rows: MonitorRecord[] = [];
    let load = 0;
    const add = (id: string, url: string, interval: number, phase: number, more: object = {}): void => {
      const row = { id, url, type: "pull", paused: 0, interval_seconds: interval * 60, own_at: H + (offset + phase - interval) * MIN, own_state: "up", own_message: "ok", fail_count: 0, follow_redirects: 0, keyword: null, json_path: null, ...more } as MonitorRecord;
      const cost = (row.follow_redirects ? 4 : 1) / interval;
      if (load + cost > 40) return;
      load += cost;
      rows.push(row);
    };
    // Every other mix leaves the 4 places a redirecting home check needs only in some minutes of each cycle.
    const tight = mix % 2 === 1;
    if (tight) {
      add("home0", home("home0"), 60, below(60), { follow_redirects: 1 });
      for (let i = 36; i > 0; i -= 1) add(`web${i}`, web(`web${i}`), 1, 0);
      const cycle = 2 + below(12);
      const free = below(cycle);
      for (let phase = 0; phase < cycle; phase += 1) if (phase !== free && below(12) > 0) add(`group${phase}`, web(`g${phase}`), cycle, phase);
    }
    for (let i = tight ? -1 : below(3); i >= 0; i -= 1) add(`home${i}`, home(`home${i}`), [1, 5, 10][below(3)], below(5), { follow_redirects: below(2) });
    for (let i = tight ? 0 : 26 + below(11); i > 0; i -= 1) add(`web${i}`, web(`web${i}`), 1, 0);
    // Groups that fall due together, at intervals that divide the turn's cycle or not.
    for (let group = tight ? 0 : 1 + below(3); group > 0; group -= 1) {
      const interval = [2, 3, 5, 5, 7, 9, 10, 15, 29, 30, 58, 60][below(12)];
      const phase = below(interval);
      for (let i = 1 + below(12); i > 0; i -= 1) add(`group${group}-${i}`, web(`g${i}`), interval, phase, { follow_redirects: below(8) === 0 ? 1 : 0 });
    }
    const without = copyOf(rows);
    for (let i = 0; i < 60; i += 1) add(`${below(3) ? "quiet" : "work"}${i}`, port(`p${i}`), [1, 5, 5, 10][below(4)], below(5));
    const ports = new Set(rows.map((row) => row.id).filter((id) => /^(quiet|work)/.test(id)));

    // The tunnel goes down at DOWN. From FIRST on, every minute is tried as the one in which it comes back.
    const alone = new Map<string, number>();
    const withPorts: Map<string, number>[] = [];
    for (let minute = 0; minute < FIRST + 2 * HOME_FIRST_EVERY; minute += 1) {
      const at = offset + minute;
      if (minute >= FIRST) {
        for (const [id, wait] of waits(without, at, 5)) alone.set(id, Math.max(alone.get(id) ?? 0, wait));
        if (minute < FIRST + HOME_FIRST_EVERY) withPorts.push(waits(rows, at, HOME_FIRST_EVERY));
      }
      const onlyWeb = (ids: string[]): string[] => ids.filter((id) => /^(web|group)/.test(id));
      const checked = step(rows, at, minute < DOWN);
      for (const id of checked) ports.delete(id);
      const plain = step(without, at, minute < DOWN);
      assert.deepEqual(onlyWeb(checked), onlyWeb(plain), `mix ${mix}, minute ${minute}: ports change no web check`);
    }
    assert.equal(ports.size, 0, `mix ${mix}: never checked: ${[...ports]}`);
    for (const [id, most] of alone) {
      // Waits longer than 5 minutes without ports: the bound does not cover it.
      if (most === Infinity) continue;
      seen.met += 1;
      const longest = Math.max(...withPorts.map((wait) => wait.get(id)!));
      assert.ok(longest <= HOME_FIRST_EVERY, `mix ${mix}, ${id}: ${longest} minutes, ${most} without ports`);
      if (longest > most) seen.late += 1;
      seen.longest = Math.max(seen.longest, longest);
    }
  }
  // The mixes must reach the case this is about.
  assert.ok(seen.met > 100 && seen.late > 20 && seen.longest > 20, JSON.stringify(seen));
});

test("Cloudflare: a home device that follows redirects is checked within its interval while web checks nearly fill the minute", async () => {
  // 38.8 of the 40 a minute. The web checks leave 2 places, the home check needs 4.
  await many(38, "web", web, {});
  await many(1, "home", home, { interval_seconds: 300, follow_redirects: 1 });
  const ran = await simulate(60, () => false, outage);
  assert.ok(nextCheck(ran.get("home0"), 20) <= 25, `${ran.get("home0")}`);
  assert.equal((await getMonitor(sqlite.adapter, "home0")).state, "up");
  // Two web checks wait a minute for each home check.
  for (let i = 0; i < 38; i += 1) assert.ok(longestGap(ran.get(`web${i}`), 60) <= 2, `web${i}: ${ran.get(`web${i}`)}`);
});

test("Cloudflare: a home device whose turn is always in a missed minute takes it a minute later", async () => {
  // The first minute of each hour is missed, and an hourly check that is first in the list has its turn in it.
  await many(38, "web", web, {});
  await many(1, "home", home, { interval_seconds: 3600, follow_redirects: 1 });
  const ran = await simulate(125, () => false, (minute) => minute >= 70, (minute) => minute % 60 === 0);
  assert.equal(nextCheck(ran.get("home0"), 70), 121, `${ran.get("home0")}`);
  assert.equal((await getMonitor(sqlite.adapter, "home0")).state, "up");
});

test("Cloudflare: turns missed in an outage of Canary do not all come at once", () => {
  // 100 hourly devices, one turn a minute: 6.7 of the 40 checks. After an hour without ticks, 5 minutes of turns come back.
  const base = { type: "pull", paused: 0, fail_count: 0, keyword: null, json_path: null };
  const rows = [
    ...Array.from({ length: 100 }, (_, i) => ({ ...base, id: `home${i}`, url: home(`home${i}`), interval_seconds: 3600, follow_redirects: 1, own_at: H - 180 * MIN, own_state: null, own_message: HOME_UNREACHABLE })),
    ...Array.from({ length: 33 }, (_, i) => ({ ...base, id: `web${i}`, url: web(`web${i}`), interval_seconds: 60, follow_redirects: 0, own_at: H - 60 * MIN, own_state: "up", own_message: "ok" })),
  ] as MonitorRecord[];
  const homes = (lastRunAt: number | null) => planChecks(rows, H, CLOUDFLARE_LIMITS, lastRunAt).checks.filter((row) => row.id.startsWith("home")).length;
  // Without turns, the 7 places that 33 web checks leave are enough for one. Places 0 and 60 have their turn at H.
  assert.equal(homes(H - MIN), 2);
  assert.equal(homes(H - 60 * MIN), 10);
  // A clock set back is not a gap, and a second tick in the same minute brings no turn again.
  assert.equal(homes(H + 60 * MIN), 2);
  assert.equal(homes(H), 1);
});

test("Cloudflare: five waiting home checks with a keyword can share a minute, so one waits longer than its interval", () => {
  // 14.8 of the 40 checks and 3.7 of the 4 keyword checks a minute, but 5 devices with a keyword: outside the stated condition.
  const rows = [1, 1, 1, 2, 5].map((minutes, i) => ({ id: `home${i}`, url: home(`home${i}`), type: "pull", paused: 0, interval_seconds: minutes * 60, own_at: H - 60 * MIN, own_state: null, own_message: HOME_UNREACHABLE, fail_count: 0, follow_redirects: 1, keyword: "ok", json_path: null }) as MonitorRecord);
  for (let i = 0; i < 25; i += 1) rows.push({ ...rows[0], id: `web${i}`, url: web(`web${i}`), own_state: "up", follow_redirects: 0, keyword: null });
  const left = Array.from({ length: 10 }, (_, minute) => {
    const { checks, deferred } = planChecks(rows, H + minute * MIN, CLOUDFLARE_LIMITS);
    assert.ok(checks.filter((row) => row.keyword !== null).length <= 4);
    return deferred.filter((row) => row.id.startsWith("home") && row.interval_seconds === 60).length;
  });
  assert.ok(left.includes(1), `${left}`);
});

test("Cloudflare: a home device that never comes back does not keep the ones behind it waiting", async () => {
  const add = (id: string, more: object) =>
    insertMonitor(sqlite.adapter, pull(id, `${home("home0")}/${id}`, { interval_seconds: 300, own_message: HOME_UNREACHABLE, own_at: H - 60 * MIN, ...more }));
  const rows = [await add("dead", { follow_redirects: 1, own_at: H - 90 * MIN }), await add("other", {})];
  for (let i = 0; i < 38; i += 1) rows.push(await insertMonitor(sqlite.adapter, pull(`web${i}`, web(`web${i}`), { own_state: "up", own_at: H - MIN })));
  const homes = (minute: number) => planChecks(rows, H + minute * MIN, CLOUDFLARE_LIMITS).checks.map((row) => row.id).filter((id) => !id.startsWith("web"));
  const turn = [0, 1, 2, 3, 4].find((minute) => (H / MIN + minute) % 5 === 0)!;
  assert.deepEqual(homes(turn), ["dead"]);
  assert.deepEqual(homes(turn + 1), ["other"]);
});

for (const seedStart of [71, 72, 73]) {
  test(`Cloudflare: in random mixes up to the limit, a home check that follows redirects is tried once an interval, also for a day without the tunnel and with missed ticks (seed ${seedStart})`, () => {
    let seed = seedStart;
    const below = (n: number): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const minutesOf = (row: MonitorRecord): number => Math.ceil(row.interval_seconds / 60);
    let waited = 0;
    for (let mix = 0; mix < 24; mix += 1) {
      const rows: MonitorRecord[] = [];
      const load = { all: 0, body: 0, home: 0, homeBody: 0 };
      const add = (id: string, url: string, seconds: number, more: Partial<MonitorRecord> = {}): void => {
        const row = { id, url, type: "pull", paused: 0, interval_seconds: seconds, own_at: H - below(seconds) * 1000, own_state: "up", own_message: "ok", fail_count: 0, follow_redirects: 0, keyword: null, json_path: null, ...more } as MonitorRecord;
        const rate = 60 / seconds;
        const cost = (row.follow_redirects ? 4 : 1) * rate;
        const redirectingHome = id.startsWith("home") && row.follow_redirects ? cost : 0;
        const homeBody = redirectingHome > 0 && row.keyword !== null ? 1 : 0;
        // The condition in the guide: home checks that follow redirects take half of the 40 at most, and at most 4 of them read the body.
        if (load.all + cost > 40 || (row.keyword !== null && load.body + rate > 4) || load.home + redirectingHome > 20 || load.homeBody + homeBody > 4) return;
        load.all += cost;
        load.home += redirectingHome;
        load.homeBody += homeBody;
        if (row.keyword !== null) load.body += rate;
        rows.push(row);
      };
      const body = (oneIn: number) => ({ keyword: below(oneIn) === 0 ? "ok" : null });
      for (let i = 1 + below(mix % 4 === 0 ? 40 : 5); i > 0; i -= 1) {
        const never = below(3) === 0 ? { own_at: null, own_state: null, own_message: HOME_UNREACHABLE } : {};
        add(`home${i}`, home(`home${i}`), [60, 90, 120, 300, 300, 600, 900, 3600][below(8)], { follow_redirects: below(4) === 0 ? 0 : 1, ...body(4), ...never });
      }
      for (let i = 28 + below(12); i > 0; i -= 1) add(`web${i}`, web(`web${i}`), 60, body(12));
      for (let i = mix % 2 === 0 ? 0 : 20; i > 0; i -= 1) add(`${below(2) === 0 ? "quiet" : "work"}${i}`, port(`p${i}`), [60, 300, 600][below(3)]);
      for (let i = below(200); i > 0; i -= 1) add(`web-${i}`, web(`s${i}`), [120, 180, 300, 420, 600, 900, 3600][below(7)], { follow_redirects: below(10) === 0 ? 1 : 0, ...body(10) });

      // Every third mix has no tunnel for a day. In the others each device comes and goes by itself, and some never come back.
      const day = mix % 3 === 0;
      const minutes = day ? 1440 : 300;
      const awake = new Map(rows.map((row) => [row.id, below(4) > 0]));
      // No tick is missed, one is now and then, or the first of every hour.
      const misses = [() => false, () => below(30) === 0, (minute: number) => minute % 60 === 0][mix % 4 === 3 ? 0 : mix % 4]!;
      let lastRunAt: number | null = null;
      const tried = new Map<string, number>();
      const checkGap = (row: MonitorRecord, minute: number): void => {
        if (row.own_state !== null || !row.follow_redirects) return;
        const gap = minute - (tried.get(row.id) ?? -1);
        waited += gap > 1 ? 1 : 0;
        // A turn in a missed minute comes with the next tick.
        const late = lastRunAt === null ? 0 : minute - 1 - (lastRunAt - H) / MIN;
        assert.ok(gap <= minutesOf(row) + late, `mix ${mix}, minute ${minute}, ${row.id}: ${gap} minutes, interval ${minutesOf(row)}`);
      };
      const checkLate = (row: MonitorRecord, now: number, minute: number): void => {
        if (row.id.startsWith("home") || minute < 60) return;
        const late = (now - row.own_at!) / MIN - row.interval_seconds / 60;
        assert.ok(late <= (isPortUrl(row.url) ? 30 : 10), `mix ${mix}, minute ${minute}: ${row.id} is ${late} minutes late`);
      };
      for (let minute = 0; minute < minutes; minute += 1) {
        const now = H + minute * MIN;
        if (!day && minute % 40 === 0) for (const id of awake.keys()) if (id !== "home1") awake.set(id, below(4) > 0);
        if (lastRunAt === now - MIN && misses(minute)) continue;
        const plan = planChecks(rows, now, CLOUDFLARE_LIMITS, lastRunAt);
        assert.ok(plan.checks.length <= 40 && plan.reserved <= 40);
        let silent = 0;
        for (const row of plan.checks) {
          if (isPortUrl(row.url) && silent >= CLOUDFLARE_LIMITS.maxSilentPorts) continue;
          checkGap(row, minute);
          checkLate(row, now, minute);
          tried.set(row.id, minute);
          if (row.id.startsWith("home") && (day || !awake.get(row.id))) {
            if (row.own_at !== null && now - row.own_at >= row.interval_seconds * 1000 + 30_000) Object.assign(row, { own_state: null, own_message: HOME_UNREACHABLE });
            continue;
          }
          const down = row.id.startsWith("quiet");
          if (down) silent += 1;
          Object.assign(row, { own_at: now, own_state: "up", own_message: "ok", fail_count: down ? row.fail_count + 1 : 0 });
        }
        lastRunAt = now;
      }
      for (const row of rows) {
        checkGap(row, minutes - 1);
        checkLate(row, H + (minutes - 1) * MIN, minutes);
      }
    }
    // The mixes must reach the case this is about.
    assert.ok(waited > 1000, `${waited}`);
  });
}

test("the order of a tick on Cloudflare, as in the spec's table", async () => {
  const add = (id: string, url: string, age: number, more: object = {}) =>
    insertMonitor(sqlite.adapter, pull(id, url, { own_state: "up", own_message: "ok", own_at: H - age * MIN, ...more }));
  const failing = { own_state: "down", own_message: "no connection", fail_count: 2 };
  const rows = [
    ...(await Promise.all([1, 2, 3, 4, 5].map((n) => add(`bad${n}`, port(`bad${n}`), 90 - n, failing)))),
    await add("nodata", `${home("home0")}/`, 80, { own_state: null, own_message: HOME_UNREACHABLE }),
    await add("open", port("open"), 70),
    await add("fresh", port("fresh"), 0, { own_state: null, own_message: null, own_at: null }),
    // Was a home device; now a port.
    await add("moved", port("moved"), 60, { own_state: null, own_message: HOME_UNREACHABLE }),
    await add("late", web("late"), 50),
    await add("text", web("text"), 40, { keyword: "ok" }),
    await add("device", `${home("home1")}/`, 30),
    await add("site", web("site"), 5),
  ];
  const order = (minute: number, limits = CLOUDFLARE_LIMITS) => planChecks(rows, H + minute * MIN, limits).checks.map((row) => row.id).join(" ");
  assert.ok(!homeFirst(5) && homeFirst(24));
  assert.equal(order(5), "late text device site fresh open moved bad1 bad2 bad3 nodata bad4 bad5");
  assert.equal(order(24), "late text device site nodata fresh open moved bad1 bad2 bad3 bad4 bad5");
});

// ------------------------------------------------------------------- API

async function call(adapter: DbAdapter, target: "node" | "cloudflare", method: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await app.fetch(
    new Request(`https://canary.example.com/api/v1${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
    { DB: adapter, ADMIN_TOKEN, TARGET: target },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

both("the API stores a port check in its plain spelling and refuses what cannot work", async (adapter) => {
  const base = { name: "Database - Example", type: "pull", interval_seconds: 60 };
  const made = await call(adapter, "cloudflare", "POST", "/monitors", { ...base, url: " tcp://DB.example.com:5432 " });
  assert.equal(made.status, 201);
  assert.equal(made.body.url, "tcp://db.example.com:5432");
  for (const [more, message] of [
    [{ url: "tcp://db.example.com:25" }, /port 25/],
    [{ url: "tcp://10.0.0.5:22" }, /private-network/],
    [{ url: "tcp://1.1.1.1:53/x" }, /tcp:\/\/host:port/],
    [{ url: "tcp://db.example.com:22", keyword: "x" }, /^keyword is only for web checks/],
    [{ url: "tcp://db.example.com:22", keyword: "x", keyword_inverted: true }, /^keyword is only for web checks/],
    [{ url: "tcp://db.example.com:22", json_path: "state", json_value: "ok" }, /^json_path is only for web checks/],
    [{ url: "tcp://db.example.com:22", method: "HEAD" }, /^method is only for web checks/],
    [{ url: "tcp://db.example.com:22", expected_status: 200 }, /^expected_status is only/],
    [{ url: "tcp://db.example.com:22", follow_redirects: true }, /^follow_redirects is only/],
    [{ url: "https://a.example.com/", notify_type: "webhook", notify_webhook_url: "tcp://db.example.com:22" }, /notify_webhook_url/],
  ] as const) {
    const refused = await call(adapter, "cloudflare", "POST", "/monitors", { ...base, ...more });
    assert.equal(refused.status, 400, JSON.stringify(more));
    assert.match(String(refused.body.message), message);
  }
  // Nor can a web monitor with a JSON check become a port check that keeps it.
  const json = await call(adapter, "cloudflare", "POST", "/monitors", { ...base, url: "https://a.example.com/", json_path: "state", json_value: "ok" });
  const edit = (more: object) => call(adapter, "cloudflare", "PATCH", `/monitors/${String(json.body.id)}`, { url: "tcp://db.example.com:22", ...more });
  assert.match(String((await edit({})).body.message), /^json_path is only for web checks/);
  assert.equal((await edit({ json_path: null, json_value: null })).status, 200);
  for (const url of ["tcp://10.0.0.5:22", "tcp://nas:25"]) assert.equal((await call(adapter, "node", "POST", "/monitors", { ...base, url })).status, 201, url);
  assert.equal((await call(adapter, "node", "PATCH", `/monitors/${String(made.body.id)}`, { url: "tcp://db.example.com:5433" })).body.url, "tcp://db.example.com:5433");
});

// ------------------------------------------------------------------ the form

const CLOUDFLARE = { platform: "cloudflare", min_interval_seconds: 60, max_timeout_ms: 8000 } as ApiInstallation;
const DOCKER = { platform: "node", min_interval_seconds: 10, max_timeout_ms: 30_000 } as ApiInstallation;

test("the form: a port monitor is sent as a pull monitor with a tcp address and no web settings", () => {
  const v = { ...emptyForm("port"), name: "Database - Example", host: " db.example.com ", port: "5432" };
  assert.deepEqual(buildBody(v, { installation: CLOUDFLARE, groups: false }), {
    body: { name: "Database - Example", type: "pull", url: "tcp://db.example.com:5432", interval_seconds: 60, latency_threshold_ms: null, timeout_ms: 8000, notify_type: null },
  });
  // What was typed for a web monitor before the switch to Port is neither checked nor sent.
  const typed = { ...v, keyword: "x", inverted: true, jsonPath: "a[0]", jsonValue: "", expected: "abc" };
  assert.deepEqual(buildBody(typed, { installation: CLOUDFLARE, groups: false }), buildBody(v, { installation: CLOUDFLARE, groups: false }));
  const url = (host: string, port = "22", installation = DOCKER) => {
    const built = buildBody({ ...v, host, port }, { installation, groups: false });
    return "body" in built ? built.body.url : built.problems;
  };
  assert.equal(url("2001:db8::1"), "tcp://[2001:db8::1]:22");
  assert.equal(url("nas", "25"), "tcp://nas:25");
  assert.deepEqual(Object.keys(url("", "0") as object), ["host", "port"]);
  for (const host of ["https://db.example.com", "db.example.com:22", "a b"]) assert.deepEqual(Object.keys(url(host) as object), ["host"], host);
  assert.match((url("mail.example.com", "25", CLOUDFLARE) as { port: string }).port, /port 25/);
  assert.match((url("nas", "22", CLOUDFLARE) as { host: string }).host, /private network/);
  assert.match((url("104.16.1.1", "22", CLOUDFLARE) as { host: string }).host, /belongs to Cloudflare/);
  assert.equal(apiProblem("invalid_request", "url is refused: Cloudflare does not allow connections to port 25", "port").field, "port");
});

test("the form opens a stored port monitor and sends only what was touched", () => {
  const m = { id: "a", name: "Database - Example", type: "pull", url: "tcp://[2001:db8::1]:5432", method: "GET", interval_seconds: 60, grace_seconds: 0, timeout_ms: 8000, latency_threshold_ms: null, expected_status: null, follow_redirects: false, ignore_tls: false, keyword: null, notify_type: null } as unknown as ApiMonitor;
  const v = formFrom(m);
  assert.deepEqual([v.kind, v.host, v.port, v.url], ["port", "[2001:db8::1]", "5432", ""]);
  assert.deepEqual(buildBody(v, { existing: m, initial: v, groups: false }), { body: {} });
  assert.deepEqual(buildBody({ ...v, port: "22" }, { existing: m, initial: v, groups: false }), { body: { url: "tcp://[2001:db8::1]:22" } });
  assert.equal(kindName(m), "Port");
  assert.equal(where(m), "[2001:db8::1]:5432");
  assert.equal(kindName({ type: "pull", url: "https://a.example.com/" }), "Web");
});

// ---------------------------------------------------------- the settings copy

const SYNC = { token: SYNC_TOKEN, syncUrl: "https://backup.example.com", timeoutMs: 1000, allowPrivateTargets: false };
const copiedNames = async (backup: DbAdapter) =>
  (await backup.prepare("SELECT copied_from FROM monitors WHERE copied_from IS NOT NULL ORDER BY copied_from").all<{ copied_from: string }>()).results.map((r) => r.copied_from);

/** One copy from main to backup. `old` makes the backup one that does not know port checks. */
async function copy(main: DbAdapter, backup: DbAdapter, minute: number, old = false): Promise<string[]> {
  const sent: string[] = [];
  const options = {
    ...SYNC,
    now: H + minute * MIN,
    resolveHost: async (host: string) => [host === "home.example.com" ? "10.0.0.5" : host === "proxied.example.com" ? "104.16.1.1" : "203.0.113.7"],
    fetch: (async (_url, init) => {
      const text = String(init.body);
      sent.push(text);
      // What the version before port checks answers to an address it cannot read.
      if (old && text.includes("tcp://")) return Response.json({ ok: false, error: "invalid_copy", message: "monitor 0 has an invalid field: url" }, { status: 400 });
      const response = await app.fetch(new Request("https://backup.example.com/api/v1/sync", { method: "POST", headers: init.headers, body: text }), { DB: backup, SYNC_TOKEN, ADMIN_TOKEN, TARGET: "cloudflare" });
      const body = (await response.json()) as Record<string, unknown>;
      if (old) delete body.port_checks;
      return Response.json(body, { status: response.status });
    }) as FetchLike,
  };
  await runPreparedSync(main, await prepareSync(main, options), options);
  return sent;
}

both("the copy: port checks follow once the backup said it knows them; what Cloudflare blocks stays", async (main, backup) => {
  await insertMonitor(main, pull("site", "https://site.example.com/"));
  await insertMonitor(main, pull("db", "tcp://db.example.com:5432"));
  await insertMonitor(main, pull("mail", "tcp://mail.example.com:25"));
  await insertMonitor(main, pull("proxied", "tcp://proxied.example.com:443"));
  await insertMonitor(main, pull("home", "tcp://home.example.com:22"));
  await insertMonitor(main, pull("lan", "tcp://192.168.1.5:22"));
  await insertMonitor(main, pull("self", "tcp://backup.example.com:443"));
  assert.doesNotMatch((await copy(main, backup, 0))[0], /tcp:/);
  assert.equal((await copy(main, backup, 1)).length, 1);
  assert.deepEqual(await copiedNames(backup), ["db", "site"]);
  assert.deepEqual(await copy(main, backup, 2), [], "then it is quiet");
  const reasons = Object.fromEntries((await readSyncOut(main))!.last_copy!.skipped.map((s) => [s.name.split(" ")[0], s.reason]));
  assert.deepEqual(reasons, { mail: "port", proxied: "port", home: "home", lan: "home", self: "backup" });
  const copy1 = (await backup.prepare("SELECT id FROM monitors WHERE copied_from = 'db'").first<{ id: string }>())!;
  await runTick(backup, { limits: CF, now: H + 3 * MIN, connect: fakeConnect({}).connect, fetch: async () => new Response("ok") });
  assert.equal((await getMonitor(backup, copy1.id)).state, "up");
});

both("the copy: an older backup keeps getting everything else, also when it was put back to an older version", async (main, backup) => {
  await insertMonitor(main, pull("site", "https://site.example.com/"));
  await copy(main, backup, 0, true);
  await insertMonitor(main, pull("db", "tcp://db.example.com:5432"));
  // Listed on the main one at once, and the old backup accepts the copy.
  assert.doesNotMatch((await copy(main, backup, 1, true))[0], /tcp:|old-backup/);
  assert.equal((await readSyncOut(main))?.last_error, null);
  assert.deepEqual((await readSyncOut(main))?.last_copy?.skipped, [{ name: "db - Example", reason: "old-backup" }]);
  assert.deepEqual(await copiedNames(backup), ["site"]);

  // The daily copy finds out about an update.
  await copy(main, backup, 24 * 60 + 1);
  await copy(main, backup, 24 * 60 + 2);
  assert.deepEqual(await copiedNames(backup), ["db", "site"]);
  // Put back: one refused copy, then the rest goes through again.
  await main.prepare("UPDATE monitors SET name = 'Site 2 - Example' WHERE id = 'site'").run();
  await copy(main, backup, 24 * 60 + 3, true);
  assert.equal((await readSyncOut(main))?.last_error?.code, "invalid_copy");
  await copy(main, backup, 24 * 60 + 4, true);
  assert.equal((await readSyncOut(main))?.last_error, null);
  assert.deepEqual(await copiedNames(backup), ["site"]);
});

both("the copy: a port check with a keyword or JSON check is refused", async (main, backup) => {
  await insertMonitor(main, pull("db", "tcp://db.example.com:5432"));
  await copy(main, backup, 0);
  await copy(main, backup, 1);
  assert.deepEqual(await copiedNames(backup), ["db"]);
  for (const [i, [set, field]] of ([["keyword = 'x', keyword_inverted = 1", "keyword"], ["keyword = NULL, keyword_inverted = 0, json_path = 'state', json_value = 'ok'", "json_path"]] as const).entries()) {
    await main.prepare(`UPDATE monitors SET ${set} WHERE id = 'db'`).run();
    await copy(main, backup, 60 * (i + 1));
    const error = (await readSyncOut(main))?.last_error;
    assert.equal(error?.code, "invalid_copy");
    assert.match(String(error?.message), new RegExp(`invalid field: ${field}$`));
  }
  assert.equal((await backup.prepare("SELECT json_path FROM monitors WHERE copied_from = 'db'").first<{ json_path: string | null }>())!.json_path, null);
});

both("bulk changes on Cloudflare: port monitors count toward the budget and keep the target's rules", async (adapter) => {
  const row = (i: number, more: object = {}) => insertMonitor(adapter, pull(`p${i}`, `tcp://p${i}.example.com:22`, more));
  for (let i = 0; i < 39; i += 1) await row(i);
  for (const i of [39, 40]) await row(i, { paused: 1 });
  const bulk = async (body: object) => (await call(adapter, "cloudflare", "POST", "/monitors/bulk", body)).body.refused as { id: string; message: string }[];
  // One place is free and two ports want it: neither is picked.
  assert.deepEqual((await bulk({ action: "resume", ids: ["p39", "p40"] })).map((entry) => entry.id), ["p39", "p40"]);
  assert.deepEqual(await bulk({ action: "resume", ids: ["p39"] }), []);
  assert.equal((await getMonitor(adapter, "p39")).paused, 0);
  const alerts = { notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/a" };
  assert.deepEqual(await bulk({ action: "alerts", ids: ["p0", "p1"], alerts }), []);
  assert.deepEqual(await bulk({ action: "group", ids: ["p0", "p1"], group: "Ports" }), []);
  assert.deepEqual(await bulk({ action: "pause", ids: ["p0"] }), []);
  const after = await getMonitor(adapter, "p0");
  assert.deepEqual([after.url, after.group_name, after.notify_type, after.paused], ["tcp://p0.example.com:22", "Ports", "webhook", 1]);
});
