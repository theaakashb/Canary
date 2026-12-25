// The login and request headers of web checks: made-up values and local servers only.

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { bindToken } from "../src/alerts/address.ts";
import { changeAgentConfig, newAgentSecret } from "../src/alerts/agent.ts";
import { NODE_ALERT_LIMITS } from "../src/alerts/limits.ts";
import { runScheduledTick } from "../src/alerts/run.ts";
import { limitsFor } from "../src/api/limits.ts";
import { getMonitorRow, parseCreateBody, parseUpdateBody } from "../src/api/monitors.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import { app } from "../src/app.ts";
import { apiProblem, buildBody, emptyForm, formFrom, typedByPerson, type FormValues } from "../src/client/lib/form.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { runHttpCheck, type FetchLike } from "../src/scheduler/http-check.ts";
import { insecureFetch } from "../src/scheduler/insecure-fetch.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import { nodeFetch } from "../src/scheduler/node-fetch.ts";
import { MAX_REQUEST_HEADERS, MAX_REQUEST_HEADER_BYTES, parseLogin, parseRequestHeaders, type HeaderPair } from "../src/scheduler/request-headers.ts";
import { countingFetch } from "../src/scheduler/worker-fetch.ts";
import type { MonitorRecord } from "../src/state/engine.ts";
import { applySync } from "../src/sync/apply.ts";
import { buildSnapshot, payloadOf } from "../src/sync/snapshot.ts";
import { createD1Backend, createSqliteBackend, insertMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";
import { startFakeAlerts, type FakeAlerts } from "./helpers/fake-alerts.ts";
import { makeCertificate } from "./helpers/tls.ts";
import { startWorkerd } from "./helpers/workerd.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const USER = "marker-user";
const PASS = "marker-päss:word";
const KEY = "marker-header-value";
const LOGIN = Buffer.from(`${USER}:${PASS}`, "utf8").toString("base64");
const NODE = limitsFor("node");

let d1: TestBackend;
let sqlite: TestBackend;
let alerts: FakeAlerts;
const stops: (() => void)[] = [];

interface Site {
  origin: string;
  seen: { path: string; authorization?: string; key?: string }[];
}

/** `/r?to=<url>` redirects there; `/private` needs the login and the header; anything else answers 200. */
async function site(tls?: { key: string; cert: string }, host = "127.0.0.1"): Promise<Site> {
  const seen: Site["seen"] = [];
  const handle: RequestListener = (request: IncomingMessage, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const { authorization, "x-key": key } = request.headers;
    seen.push({ path: url.pathname, authorization, key: key as string | undefined });
    if (url.pathname === "/r") return void response.writeHead(302, { location: url.searchParams.get("to")! }).end();
    const ok = url.pathname !== "/private" || (authorization === `Basic ${LOGIN}` && key === KEY);
    response.writeHead(ok ? 200 : 401).end(ok ? "ok" : `refused ${authorization} ${key}`);
  };
  const server = tls ? createTlsServer(tls, handle) : createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  stops.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { origin: `${tls ? "https" : "http"}://${host}:${(server.address() as AddressInfo).port}`, seen };
}

let a: Site;
let b: Site;
let secureA: Site;
let secureB: Site;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  alerts = await startFakeAlerts();
  const certificate = makeCertificate();
  [a, b, secureA, secureB] = await Promise.all([site(), site(), site(certificate), site(certificate)]);
});
after(async () => {
  for (const stop of stops) stop();
  await d1.close();
  await sqlite.close();
  await alerts.close();
});
beforeEach(async () => {
  resetVisibilityCache();
  resetPublicStatusCache();
  alerts.reset();
  for (const each of [a, b, secureA, secureB]) each.seen.length = 0;
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter.prepare("DELETE FROM settings").run();
  }
});

function both(name: string, fn: (backend: TestBackend) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1));
  test(`${name} [sqlite]`, async () => fn(sqlite));
}

const secretsFor = (url: string): Partial<MonitorRecord> => ({
  basic_auth: bindToken(url, LOGIN),
  request_headers: bindToken(url, JSON.stringify([["X-Key", KEY]])),
});
const row = (url: string, seed: Partial<MonitorRecord> = {}): Promise<MonitorRecord> =>
  insertMonitor(sqlite.adapter, { type: "pull", url, follow_redirects: 1, ...secretsFor(url), ...seed });

function assertNoMarker(text: string): void {
  for (const secret of [USER, PASS, "marker-p", KEY, LOGIN, "marker-"]) assert.ok(!text.includes(secret), text);
}

// ---------------------------------------------------------------- validation

test("a login is encoded as UTF-8, and what a header cannot carry is refused without quoting it", () => {
  assert.deepEqual(parseLogin({ username: USER, password: PASS }), { ok: true, value: LOGIN });
  assert.deepEqual(parseLogin(null), { ok: true, value: null });
  assert.equal(parseLogin({ username: "", password: "key" }).ok, true);
  for (const bad of [
    "marker-x", [], {}, { username: "marker-x" }, { username: "", password: "" }, { username: "marker:x", password: "y" },
    { username: "marker-x\r\nX-Evil: 1", password: "y" }, { username: "x", password: "marker\0" }, { username: "x", password: "marker\u0085" },
    { username: "x", password: "marker\ud800" }, { username: "x", password: "marker-".repeat(100) }, { username: "x", password: "y", realm: "marker-z" },
  ]) {
    const result = parseLogin(bad);
    assert.ok(!result.ok, JSON.stringify(bad));
    assert.ok(!result.message.includes("marker"), result.message);
  }
});

test("unsafe headers, duplicates and values with control characters are refused without quoting them", () => {
  const good = parseRequestHeaders([{ name: "X-Key", value: KEY }, { name: "Cookie", value: "a=1; b=2" }], []);
  assert.deepEqual(good, { ok: true, value: [["X-Key", KEY], ["Cookie", "a=1; b=2"]] });
  const names = [
    "Host", "content-length", "Transfer-Encoding", "Connection", "Keep-Alive", "TE", "Trailer", "Upgrade", "Expect", "Proxy-Authorization",
    "Proxy-Connection", "Accept-Encoding", "Range", "User-Agent", "Accept", "Cache-Control", "CF-Connecting-IP", "cf-access-client-secret",
    "X-Forwarded-For", "Sec-Fetch-Mode", "Set-Cookie", "X-HTTP-Method-Override", "", " X-Key", "X Key", "X-Key:", "marker-x: y", "X-K\u00e9y", "X-Key\r\nHost",
  ];
  const lists: unknown[] = [
    ...names.map((name) => [{ name, value: "marker-v" }]),
    ...["", " marker", "marker ", "mar\r\nker", "marker\n", "mar\tker", "mar\0ker", "mar\x7fker", "markér", "marker\u2028", 5, null].map((value) => [{ name: "X-Key", value }]),
    [{ name: "X-Key", value: "marker-1" }, { name: "x-kEY", value: "marker-2" }],
    [{ name: "X-Key" }],
    [{ name: "X-Key", value: "marker", extra: "marker" }],
    ["marker"],
    "marker",
    { "X-Key": "marker" },
    Array.from({ length: MAX_REQUEST_HEADERS + 1 }, (_, i) => ({ name: `X-${i}`, value: "marker" })),
    [{ name: "X-Key", value: "m".repeat(MAX_REQUEST_HEADER_BYTES) }],
  ];
  for (const list of lists) {
    const result = parseRequestHeaders(list, []);
    assert.ok(!result.ok, JSON.stringify(list));
    assert.ok(!result.message.includes("mar"), result.message);
  }
  assert.equal(parseRequestHeaders([{ name: "X", value: "m".repeat(MAX_REQUEST_HEADER_BYTES - 1) }], []).ok, true);
});

test("an update keeps what it leaves out, and another origin drops all of it", () => {
  const created = parseCreateBody(
    { name: "Example", type: "pull", interval_seconds: 60, url: "https://a.example/x", basic_auth: { username: USER, password: PASS }, request_headers: [{ name: "X-Key", value: KEY }, { name: "X-Two", value: "two" }] },
    NODE,
  );
  assert.ok(created.ok);
  const existing = { ...created.value } as unknown as MonitorRecord;
  const update = (body: Record<string, unknown>) => parseUpdateBody(body, existing, NODE);
  const headersOf = (body: Record<string, unknown>): HeaderPair[] | null => {
    const parsed = update(body);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    const stored = parsed.value.config.request_headers;
    return stored === null ? null : (JSON.parse(stored.slice(stored.indexOf(" ") + 1)) as HeaderPair[]);
  };

  for (const body of [{ name: "Other" }, { url: "https://A.example:443/other" }]) {
    const kept = update(body);
    assert.ok(kept.ok);
    assert.equal(kept.value.config.basic_auth, existing.basic_auth);
    assert.equal(kept.value.config.request_headers, existing.request_headers);
  }
  assert.deepEqual(headersOf({ request_headers: [{ name: "x-key" }, { name: "X-Three", value: "3" }] }), [["x-key", KEY], ["X-Three", "3"]]);
  assert.equal(headersOf({ request_headers: [] }), null);
  assert.equal(headersOf({ request_headers: null }), null);

  for (const url of ["https://b.example/x", "http://a.example/x", "https://a.example:8443/x", "https://a.example./x", "tcp://a.example:443"]) {
    const moved = update({ url });
    assert.ok(moved.ok, url);
    assert.equal(moved.value.config.basic_auth, null, url);
    assert.equal(moved.value.config.request_headers, null, url);
  }
  const kept = update({ url: "https://b.example/x", request_headers: [{ name: "X-Key" }] });
  assert.ok(!kept.ok && /^request_headers: Header 1: type its value/.test(kept.message));

  const twice = update({ request_headers: [{ name: "authorization", value: "Bearer x" }] });
  assert.ok(!twice.ok && /not both/.test(twice.message));
  assert.ok(update({ basic_auth: null, request_headers: [{ name: "authorization", value: "Bearer x" }] }).ok);
  const push = parseCreateBody({ name: "P", type: "push", interval_seconds: 60, basic_auth: { username: "x", password: "y" } }, NODE);
  assert.ok(!push.ok && /only for web checks/.test(push.message));
  const port = parseCreateBody({ name: "P", type: "pull", interval_seconds: 60, url: "tcp://a.example:1", request_headers: [{ name: "X", value: "y" }] }, NODE);
  assert.ok(!port.ok && /only for web checks/.test(port.message));
});

// ------------------------------------------------------------------ requests

const PATHS: [string, FetchLike, () => [Site, Site], Partial<MonitorRecord>][] = [
  ["fetch on Docker", nodeFetch, () => [a, b], {}],
  ["fetch on Cloudflare", countingFetch((input, init) => fetch(input, init)), () => [a, b], { keyword: "ok" }],
  ["the unverified path", nodeFetch, () => [secureA, secureB], { ignore_tls: 1 }],
];

for (const [name, fetch, sites, seed] of PATHS) {
  test(`only the monitor's own origin gets the login and headers: ${name}`, async () => {
    const [own, other] = sites();
    const run = async (path: string) => {
      const outcome = await runHttpCheck(await row(`${own.origin}${path}`, seed), NODE_LIMITS, { fetch, insecureFetch });
      return outcome.result!.message;
    };
    const to = (url: string) => `/r?to=${encodeURIComponent(url)}`;
    assert.equal(await run("/private"), "HTTP 200");
    assert.equal(await run(to("/private")), "HTTP 200", "the same origin after a redirect");
    assert.deepEqual(own.seen.map((r) => r.authorization), Array(3).fill(`Basic ${LOGIN}`));

    own.seen.length = 0;
    // Another port is another origin, also where the unverified path covers every port of the host.
    assert.equal(await run(to(`${other.origin}/open`)), "HTTP 200");
    assert.deepEqual(other.seen, [{ path: "/open", authorization: undefined, key: undefined }]);
    // Back at the first origin, at an address the other site chose.
    own.seen.length = 0;
    assert.equal(await run(to(`${other.origin}${to(`${own.origin}/private`)}`)), "HTTP 401, expected 2xx");
    assert.deepEqual(own.seen.map((r) => [r.path, r.authorization, r.key]), [["/r", `Basic ${LOGIN}`, KEY], ["/private", undefined, undefined]]);
    assert.ok(other.seen.every((r) => r.authorization === undefined && r.key === undefined));
  });
}

test("a home route gets them for its own origin, and neither a route nor the network after a redirect elsewhere", async () => {
  const sent: [string, string, string | null, string | null][] = [];
  const answer = (via: string): FetchLike => async (input, init) => {
    const headers = new Headers(init.headers);
    sent.push([via, input, headers.get("authorization"), headers.get("x-key")]);
    const to = new URL(input).searchParams.get("to");
    return to === null ? new Response("ok") : new Response(null, { status: 302, headers: { location: to } });
  };
  const homeRoutes = { routes: new Map([["http://192.168.1.10", answer("nas")], ["http://192.168.1.11", answer("other")]]), check: null };
  for (const next of ["http://192.168.1.11/", "https://example.com/"]) {
    const outcome = await runHttpCheck(await row(`http://192.168.1.10/?to=${next}`), CLOUDFLARE_LIMITS, { fetch: answer("network"), homeRoutes });
    assert.equal(outcome.result!.message, "HTTP 200");
  }
  assert.deepEqual(sent.map(([via, , login, key]) => [via, login, key]), [
    ["nas", `Basic ${LOGIN}`, KEY], ["other", null, null], ["nas", `Basic ${LOGIN}`, KEY], ["network", null, null],
  ]);
});

test("the real Workers runtime sends them and drops them on a redirect elsewhere", async () => {
  const worker = await startWorkerd(
    `import { runHttpCheck } from "./scheduler/http-check.ts";
     import { workerFetch } from "./scheduler/worker-fetch.ts";
     export default { async fetch(request) {
       const { row, limits } = await request.json();
       return Response.json(await runHttpCheck(row, { ...limits, allowPrivateTargets: true }, { fetch: workerFetch }));
     } };`,
    ["scheduler/http-check.ts", "scheduler/worker-fetch.ts", "scheduler/certificate.ts", "scheduler/failure.ts", "scheduler/keyword.ts", "scheduler/limits.ts", "scheduler/target.ts", "scheduler/request-headers.ts", "state/engine.ts", "access/ip.ts", "alerts/address.ts"],
  );
  try {
    const check = async (path: string) =>
      ((await worker.post({ row: await row(`${a.origin}${path}`), limits: CLOUDFLARE_LIMITS })) as { result: { message: string } }).result.message;
    assert.equal(await check("/private"), "HTTP 200");
    assert.equal(await check(`/r?to=${encodeURIComponent(`${b.origin}/open`)}`), "HTTP 200");
    assert.deepEqual(b.seen, [{ path: "/open", authorization: undefined, key: undefined }]);
  } finally {
    await worker.stop();
  }
});

test("values left behind by an older version's address change are not sent, and an error text never holds one", async () => {
  // An older version changes the address and does not know the columns.
  const moved = await row(`${a.origin}/x`, secretsFor("https://elsewhere.example/"));
  assert.equal((await runHttpCheck(moved, NODE_LIMITS, { fetch: nodeFetch, insecureFetch })).result!.message, "HTTP 200");
  assert.deepEqual(a.seen, [{ path: "/x", authorization: undefined, key: undefined }]);

  const quoting: FetchLike = async (_input, init) => {
    throw new TypeError(`${"x".repeat(190)} bad header: ${new Headers(init.headers).get("authorization")} ${new Headers(init.headers).get("x-key")}`);
  };
  const failed = await runHttpCheck(await row("https://example.com/"), CLOUDFLARE_LIMITS, { fetch: quoting });
  assertNoMarker(failed.result!.message);
});

// ------------------------------------------------------------------- outputs

both("no value shows in any answer, message, log, alert or copy", async (backend) => {
  const outputs: string[] = [];
  const env: ApiBindings = { DB: backend.adapter, ADMIN_TOKEN, TARGET: "node" };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.fetch(
      new Request(`https://canary.example${path}`, {
        method,
        headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );
    const text = await response.text();
    outputs.push(`${method} ${path} ${text}`, JSON.stringify([...response.headers]));
    return { status: response.status, json: text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };
  assert.equal((await call("PATCH", "/api/v1/settings", { visibility: "details" })).status, 200);
  const created = await call("POST", "/api/v1/monitors", {
    name: "Private - Example", type: "pull", interval_seconds: 60, url: `${a.origin}/private`,
    basic_auth: { username: USER, password: PASS }, request_headers: [{ name: "X-Key", value: KEY }],
    notify_type: "webhook", notify_webhook_url: alerts.url("/hook/ok"), remind_hours: 1,
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.basic_auth_set, true);
  assert.deepEqual(created.json.request_header_names, ["X-Key"]);
  const id = created.json.id as string;
  await changeAgentConfig(backend.adapter, () => ({ url: alerts.url("/hook/agent"), secret: newAgentSecret(), enabled: true, daily_limit: 20 }));

  const logs: string[] = [];
  const warn = console.warn;
  const error = console.error;
  console.warn = console.error = (...parts: unknown[]) => void logs.push(parts.map(String).join(" "));
  try {
    const start = Date.now();
    const tick = (at: number) =>
      runScheduledTick(backend.adapter, { limits: NODE_LIMITS, fetch: nodeFetch, insecureFetch, alertLimits: NODE_ALERT_LIMITS, subrequestLimit: 50, now: at, log: (line) => logs.push(line) });
    await tick(start);
    assert.equal((await getMonitorRow(backend.adapter, id))?.state, "up");
    assert.equal(a.seen[0].authorization, `Basic ${LOGIN}`);
    // The page now refuses the login, and repeats it in its answer.
    assert.equal((await call("PATCH", `/api/v1/monitors/${id}`, { request_headers: [{ name: "X-Key", value: "marker-old-key" }] })).status, 200);
    await tick(start + 60_000);
    await tick(start + 120_000);
    assert.equal((await getMonitorRow(backend.adapter, id))?.state, "down");
    await tick(start + 120_000 + 3_600_000);
    assert.equal((await call("GET", `/api/v1/agent/preview?monitor_id=${id}`)).status, 200);
    for (const path of ["/api/v1/monitors", `/api/v1/monitors/${id}`, `/api/v1/monitors/${id}/history`, "/api/v1/settings", "/api/v1/sync", "/api/v1/installation", "/api/status"]) {
      assert.equal((await call("GET", path)).status, 200, path);
    }
    await call("GET", "/api/health");
    for (const body of [
      { basic_auth: { username: "marker:x", password: "marker-y" } },
      { basic_auth: "marker-x" },
      { request_headers: [{ name: "marker-x: marker-y", value: "" }] },
      { request_headers: [{ name: "X-Key", value: "marker\nx" }] },
      { request_headers: [{ name: "Authorization", value: "marker-x" }] },
    ]) assert.equal((await call("PATCH", `/api/v1/monitors/${id}`, body)).status, 400);
    assert.equal((await call("POST", "/api/v1/monitors/bulk", { action: "group", ids: [id], group: "Web" })).status, 200);
    assert.equal((await call("POST", `/api/v1/monitors/${id}/test-alert`)).status, 200);
  } finally {
    console.warn = warn;
    console.error = error;
  }
  assert.ok(alerts.hooks("/hook/ok").length >= 2, "an alert and a reminder went out");
  assert.ok(alerts.hooks("/hook/agent").length >= 1, "the agent was asked");
  const snapshot = await buildSnapshot(backend.adapter, "main");
  outputs.push(JSON.stringify(snapshot), ...logs, ...alerts.requests.map((r) => r.body + JSON.stringify(r.headers) + r.path));
  // Everything stored except the two columns themselves.
  for (const table of ["events", "alerts", "alert_status", "settings", "monitors"]) {
    const rows = await backend.adapter.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
    outputs.push(JSON.stringify(rows.results.map((r) => ({ ...r, basic_auth: "", request_headers: "" }))));
  }
  for (const output of outputs) assertNoMarker(output);

  // A bulk change left the values alone; a new address drops them and the answer says so.
  assert.ok((await getMonitorRow(backend.adapter, id))?.basic_auth?.endsWith(LOGIN));
  const moved = await call("PATCH", `/api/v1/monitors/${id}`, { url: `${b.origin}/open` });
  assert.equal(moved.json.basic_auth_set, false);
  assert.deepEqual(moved.json.request_header_names, []);
  const stored = await getMonitorRow(backend.adapter, id);
  assert.deepEqual([stored?.basic_auth, stored?.request_headers], [null, null]);
});

test("changing a login resets the failure count, and a result from before the change is dropped", async () => {
  const id = (await row(`${a.origin}/private`, { fail_count: 1 })).id;
  const env: ApiBindings = { DB: sqlite.adapter, ADMIN_TOKEN, TARGET: "node" };
  const patch = (login: unknown) =>
    app.fetch(new Request(`https://canary.example/api/v1/monitors/${id}`, { method: "PATCH", headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: JSON.stringify({ basic_auth: login }) }), env);
  assert.equal((await patch({ username: "x", password: "y" })).status, 200);
  assert.equal((await getMonitorRow(sqlite.adapter, id))?.fail_count, 0);
  const tick = await runScheduledTick(sqlite.adapter, {
    limits: NODE_LIMITS, alertLimits: NODE_ALERT_LIMITS, subrequestLimit: 50, insecureFetch,
    fetch: async (...args) => {
      const response = await nodeFetch(...args);
      await patch({ username: USER, password: PASS });
      return response;
    },
  });
  assert.equal(tick.tick.stale, 1);
});

// ------------------------------------------------------------- settings copy

both("the settings copy leaves such a monitor out, takes back an earlier copy, and tells only this Canary", async (backend) => {
  const main = backend.adapter;
  const backup = await createSqliteBackend();
  const apply = async (adapter: DbAdapter) => {
    const snapshot = await buildSnapshot(main, "main");
    const result = await applySync(adapter, payloadOf(snapshot), { target: "cloudflare", now: Date.now() });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return snapshot;
  };
  const names = async () => (await backup.adapter.prepare("SELECT name FROM monitors ORDER BY name").all<{ name: string }>()).results.map((r) => r.name);
  try {
    await insertMonitor(main, { id: "open", name: "Open", type: "pull", url: "https://example.com/" });
    await insertMonitor(main, { id: "private", name: "Private", type: "pull", url: "https://example.org/" });
    await apply(backup.adapter);
    assert.deepEqual(await names(), ["Open", "Private"]);

    const { basic_auth } = secretsFor("https://example.org/");
    await main.prepare("UPDATE monitors SET basic_auth = ? WHERE id = 'private'").bind(basic_auth).run();
    // Typed on the backup while the copy was off.
    await backup.adapter.prepare("UPDATE monitors SET basic_auth = ? WHERE name = 'Open'").bind(bindToken("https://example.com/", LOGIN)).run();
    const snapshot = await apply(backup.adapter);
    assert.deepEqual(snapshot.unsent, [{ name: "Private", reason: "login" }]);
    assert.ok(!JSON.stringify(payloadOf(snapshot)).includes("Private"), "an older backup would refuse a reason it does not know");
    assert.deepEqual(await names(), ["Open"]);
    assert.equal((await backup.adapter.prepare("SELECT basic_auth FROM monitors").first<{ basic_auth: string | null }>())?.basic_auth, null);
  } finally {
    await backup.close();
  }
});

// ---------------------------------------------------------------------- form

test("the form sends only what was typed and never needs a saved value", () => {
  const existing = {
    ...(formless as object), url: "https://a.example/", basic_auth_set: true, request_header_names: ["X-Key", "X-Two"],
  } as unknown as ApiMonitor;
  const initial = formFrom(existing);
  const build = (change: Partial<FormValues>) => buildBody({ ...initial, ...change }, { existing, initial, groups: true });
  assert.deepEqual(initial.headers, [{ name: "X-Key", value: "" }, { name: "X-Two", value: "" }]);
  assert.deepEqual(build({}), { body: {} });
  assert.deepEqual(build({ user: "u", pass: "p" }), { body: { basic_auth: { username: "u", password: "p" }, secrets_url: "https://a.example/" } });
  assert.deepEqual(build({ dropLogin: true }), { body: { basic_auth: null, secrets_url: "https://a.example/" } });
  assert.deepEqual(build({ headers: [{ name: "X-Key", value: "" }, { name: " X-New ", value: " v " }, { name: "", value: "" }] }), {
    body: { request_headers: [{ name: "X-Key" }, { name: "X-New", value: "v" }], secrets_url: "https://a.example/" },
  });
  assert.deepEqual(build({ headers: [] }), { body: { request_headers: [], secrets_url: "https://a.example/" } });
  assert.deepEqual(build({ url: "https://b.example/" }), { body: { url: "https://b.example/" } });
  assert.deepEqual(build({ user: "u" }), { problems: { pass: "Type the password too." } });
  assert.deepEqual(build({ pass: "p" }), { problems: { user: "Type the user name too." } });
  assert.deepEqual(build({ headers: [{ name: "Host", value: "x" }] }), {
    problems: { headers: "Header 1: this header cannot be set. Canary, Cloudflare or the connection decides it." },
  });
  assert.deepEqual(build({ headers: [{ name: "Authorization", value: "x" }] }), { problems: { headers: "Use a login or an Authorization header, not both." } });
  assert.deepEqual(build({ url: "https://b.example/", headers: [{ name: "X-Key", value: "" }] }), { problems: { headers: "Header 1: type its value." } });
  const blank = { name: "", value: "" };
  assert.deepEqual(build({ headers: [{ name: "X-Key", value: "" }, blank, { name: "Host", value: "x" }] }), {
    problems: { headers: "Header 3: this header cannot be set. Canary, Cloudflare or the connection decides it." },
  }, "the row as the form shows it, empty rows counted");
  const added = buildBody({ ...emptyForm(), name: "N", url: "https://a.example/" }, { groups: true });
  assert.ok("body" in added && !("basic_auth" in added.body) && !("request_headers" in added.body));
});

test("a login typed for an address that changed in the meantime is refused", () => {
  const stored = { ...formless, follow_redirects: 0, ignore_tls: 0, notify_telegram_silent: 0, failures_for_down: 2, url: "https://b.example/x", basic_auth: null, request_headers: null } as unknown as MonitorRecord;
  const update = (body: Record<string, unknown>) => parseUpdateBody(body, stored, NODE);
  const basic_auth = { username: USER, password: PASS };
  const request_headers = [{ name: "X-Key", value: KEY }];
  for (const secrets of [{ basic_auth }, { request_headers }]) {
    for (const secrets_url of ["https://a.example/x", "http://b.example/x", "https://b.example:444/x", "marker-x", null, 1]) {
      const refused = update({ ...secrets, secrets_url });
      assert.ok(!refused.ok && refused.message.startsWith("secrets_url"), String(secrets_url));
      assertNoMarker(refused.message);
      assert.match(apiProblem("invalid", refused.message, "pull").text, /^The address was changed/);
    }
    assert.ok(update({ ...secrets, secrets_url: "https://b.example/other" }).ok);
    assert.ok(update({ ...secrets, url: "https://a.example/", secrets_url: "https://a.example/" }).ok, "a new address with a new login");
    assert.ok(update(secrets).ok, "optional for scripts");
  }
});

test("a secret field takes only what the person puts in", () => {
  const field = (autofilled: boolean) => ({ matches: (selector: string) => selector === ":autofill" && autofilled });
  const typed = field(false);
  assert.equal(typedByPerson(typed, typed), true);
  assert.equal(typedByPerson(typed, field(false)), false, "filled while the person is elsewhere");
  const filled = field(true);
  assert.equal(typedByPerson(filled, filled), false, "filled by the browser");
});

const formless = {
  id: "m", name: "Example", type: "pull", interval_seconds: 60, grace_seconds: 0, method: "GET", expected_status: null, timeout_ms: 8000,
  latency_threshold_ms: null, follow_redirects: false, ignore_tls: false, push_token: null, notify_type: null, notify_webhook_url_set: false,
  notify_telegram_bot_token_set: false, notify_telegram_chat_id: null, notify_telegram_thread_id: null, notify_telegram_silent: false,
};
