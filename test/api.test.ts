import assert from "node:assert/strict";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { app } from "../src/app.ts";
import { createSessionValue, SESSION_COOKIE_NAME } from "../src/api/auth.ts";
import {
  CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR,
  CLOUDFLARE_ROW_RESERVE_PER_DAY,
  cloudflareRunawayRowsPerDay,
} from "../src/api/limits.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import { startFakeAlerts, type FakeAlerts } from "./helpers/fake-alerts.ts";
import worker from "../src/cloudflare.ts";
import type { DbAdapter, DbStatement } from "../src/db/types.ts";
import { applyPush, evaluateMonitor, resumeDueMonitors } from "../src/state/engine.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  getEvents,
  getMonitor,
  insertMonitor,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const ORIGIN = "https://canary.example";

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
  resetVisibilityCache();
  resetPublicStatusCache();
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter.prepare("DELETE FROM settings").run();
  }
});

/** Stop the clock, so an answer's cache age does not depend on how fast the test runs. */
function stopClock(t: TestContext): void {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
}

/** Built at this same moment: the browser may keep it for the whole 60 s. */
function assertPublicCacheControl(response: Response): void {
  assert.equal(response.headers.get("cache-control"), "public, max-age=60");
}

function envFor(backend: TestBackend, overrides: Partial<ApiBindings> = {}): ApiBindings {
  return {
    DB: backend.adapter,
    ADMIN_TOKEN,
    TARGET: backend.name === "d1" ? "cloudflare" : "node",
    ...overrides,
  };
}

interface CallOptions {
  token?: string | null;
  cookie?: string;
  origin?: string;
  body?: unknown;
  base?: string;
  headers?: Record<string, string>;
}

async function call(
  env: ApiBindings,
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${options.cookie}`;
  if (options.origin) headers.origin = options.origin;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const base = options.base ?? ORIGIN;
  return app.fetch(new Request(`${base}${path}`, { method, headers, body }), env);
}

function sessionFrom(response: Response): { value: string; header: string } {
  const header = response.headers.get("set-cookie");
  assert.ok(header, "expected a Set-Cookie header");
  const match = /canary_session=([^;]*)/.exec(header);
  assert.ok(match, `unexpected cookie: ${header}`);
  return { value: match[1], header };
}

function both(name: string, fn: (backend: TestBackend, t: TestContext) => Promise<void>): void {
  test(`${name} [d1]`, async (t) => {
    await fn(d1, t);
  });
  test(`${name} [sqlite]`, async (t) => {
    await fn(sqlite, t);
  });
}

async function createMonitor(
  env: ApiBindings,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await call(env, "POST", "/api/v1/monitors", { token: ADMIN_TOKEN, body });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()) as Record<string, unknown>;
}

// -------------------------------------------------------------- authentication

/**
 * What each route answers to no sign-in, a wrong token and the right one:
 * without a database, then with an empty one. The routes come from the router,
 * so a new route fails here until its answers are written down.
 */
const ROUTE_ANSWERS: Record<string, string> = {
  "GET /api/health": "503 503 503, 503 503 503",
  "GET /api/status": "503 503 503, 404 404 404",
  "GET /api/badge/:file": "503 503 503, 404 404 404",
  "POST /api/v1/session": "401 401 200, 401 401 200",
  "POST /api/v1/sync": "503 503 503, 503 503 503",
  "DELETE /api/v1/session": "401 401 204, 401 401 204",
  "GET /api/v1/monitors": "401 401 503, 401 401 200",
  "POST /api/v1/monitors": "401 401 503, 401 401 400",
  "POST /api/v1/monitors/pause": "401 401 503, 401 401 200",
  "POST /api/v1/monitors/resume": "401 401 503, 401 401 200",
  "POST /api/v1/monitors/bulk": "401 401 503, 401 401 400",
  "GET /api/v1/monitors/:id": "401 401 503, 401 401 404",
  "PATCH /api/v1/monitors/:id": "401 401 503, 401 401 400",
  "DELETE /api/v1/monitors/:id": "401 401 503, 401 401 404",
  "POST /api/v1/monitors/:id/pause": "401 401 503, 401 401 404",
  "POST /api/v1/monitors/:id/resume": "401 401 503, 401 401 404",
  "POST /api/v1/monitors/:id/test-alert": "401 401 503, 401 401 404",
  "GET /api/v1/maintenance-windows": "401 401 503, 401 401 200",
  "POST /api/v1/maintenance-windows": "401 401 503, 401 401 400",
  "GET /api/v1/maintenance-windows/:id": "401 401 503, 401 401 404",
  "PATCH /api/v1/maintenance-windows/:id": "401 401 503, 401 401 404",
  "DELETE /api/v1/maintenance-windows/:id": "401 401 503, 401 401 404",
  "POST /api/v1/maintenance-windows/:id/end": "401 401 503, 401 401 404",
  "GET /api/v1/monitors/:id/uptime": "401 401 503, 401 401 404",
  "GET /api/v1/monitors/:id/history": "401 401 503, 401 401 404",
  "GET /api/v1/installation": "401 401 503, 401 401 200",
  "GET /api/v1/settings": "401 401 503, 401 401 200",
  "PATCH /api/v1/settings": "401 401 503, 401 401 400",
  "GET /api/v1/agent": "401 401 503, 401 401 200",
  "PATCH /api/v1/agent": "401 401 503, 401 401 400",
  "POST /api/v1/agent/secret": "401 401 503, 401 401 201",
  "GET /api/v1/agent/preview": "401 401 503, 401 401 404",
  "POST /api/v1/agent/test": "401 401 503, 401 401 400",
  "GET /api/v1/sync": "401 401 503, 401 401 200",
  "POST /api/v1/sync/confirm": "401 401 503, 401 401 400",
  "GET /api/push/:token": "404 404 404, 404 404 404",
  "GET /api/push/:token/": "404 404 404, 404 404 404",
  "POST /api/push/:token": "404 404 404, 404 404 404",
  "POST /api/push/:token/": "404 404 404, 404 404 404",
  "POST /api/push": "404 404 404, 404 404 404",
  "POST /api/push/": "404 404 404, 404 404 404",
  "GET /api/v1/unknown": "401 401 404, 401 401 404",
  "PUT /api/v1/monitors": "401 401 404, 401 401 404",
  "GET /api/v1/monitors/some-id/unknown": "401 401 404, 401 401 404",
};

test("every route keeps its answer without a sign-in and without a database", async () => {
  // Middleware is registered as ALL on a path that ends in "*"; a route made with `.all()` counts.
  const routes = app.routes.filter((route) => route.method !== "ALL" || !route.path.endsWith("*")).map((route) => `${route.method} ${route.path}`);
  const answers: Record<string, string> = {};
  for (const route of new Set([...routes, ...Object.keys(ROUTE_ANSWERS)])) {
    const [method, path] = route.split(" ");
    const seen: string[] = [];
    const signedOut: string[] = [];
    for (const DB of [undefined, sqlite.adapter]) {
      const env = envFor(sqlite, { DB });
      for (const token of [null, "wrong-token", ADMIN_TOKEN]) {
        const response = await call(env, method, path, { token });
        const text = await response.text();
        seen.push(String(response.status));
        if (token !== ADMIN_TOKEN) signedOut.push(text);
        else if (DB === undefined && response.status === 503 && path.startsWith("/api/v1/") && path !== "/api/v1/sync") {
          assert.equal((JSON.parse(text) as { error: string }).error, "database_unavailable", route);
        }
      }
    }
    answers[route] = `${seen.slice(0, 3).join(" ")}, ${seen.slice(3).join(" ")}`;
    // Signed out, neither the route nor the database shows: an unknown path answers the same.
    if (path.startsWith("/api/v1/") && route !== "POST /api/v1/session" && route !== "POST /api/v1/sync") {
      const unknown = await (await call(envFor(sqlite), "GET", "/api/v1/unknown")).text();
      assert.deepEqual(signedOut, Array(4).fill(unknown), route);
    }
  }
  assert.deepEqual(answers, ROUTE_ANSWERS);
});

both("every /api/v1 route rejects a missing or wrong token", async (backend) => {
  const env = envFor(backend);
  const routes: [string, string][] = [
    ["GET", "/api/v1/monitors"],
    ["POST", "/api/v1/monitors"],
    ["GET", "/api/v1/monitors/some-id"],
    ["PATCH", "/api/v1/monitors/some-id"],
    ["DELETE", "/api/v1/monitors/some-id"],
    ["POST", "/api/v1/monitors/some-id/pause"],
    ["POST", "/api/v1/monitors/some-id/resume"],
    ["GET", "/api/v1/maintenance-windows"],
    ["POST", "/api/v1/maintenance-windows"],
    ["GET", "/api/v1/maintenance-windows/some-id"],
    ["PATCH", "/api/v1/maintenance-windows/some-id"],
    ["DELETE", "/api/v1/maintenance-windows/some-id"],
    ["POST", "/api/v1/maintenance-windows/some-id/end"],
    ["GET", "/api/v1/settings"],
    ["PATCH", "/api/v1/settings"],
    ["GET", "/api/v1/agent"],
    ["PATCH", "/api/v1/agent"],
    ["POST", "/api/v1/agent/secret"],
    ["POST", "/api/v1/session"],
    ["DELETE", "/api/v1/session"],
    ["GET", "/api/v1/unknown"],
  ];
  for (const [method, path] of routes) {
    for (const token of [null, "wrong-token", `${ADMIN_TOKEN}x`]) {
      const response = await call(env, method, path, {
        token,
        body: method === "GET" || method === "DELETE" ? undefined : {},
      });
      assert.equal(response.status, 401, `${method} ${path} token=${String(token)}`);
      assert.equal(response.headers.get("cache-control"), "no-store", `${method} ${path}`);
      const body = (await response.json()) as { error: string };
      assert.equal(body.error, "unauthorized", `${method} ${path}`);
    }
  }
});

both("admin routes are disabled when ADMIN_TOKEN is missing or shorter than 32 characters", async (backend) => {
  for (const [overrides, label] of [
    [{ ADMIN_TOKEN: undefined }, "missing"],
    [{ ADMIN_TOKEN: "" }, "empty"],
    [{ ADMIN_TOKEN: "a".repeat(31) }, "31 characters"],
    [{ ADMIN_TOKEN: "a".repeat(32).replace("a", " ") }, "whitespace"],
  ] as [Partial<ApiBindings>, string][]) {
    const env = envFor(backend, overrides);
    for (const [method, path, token] of [
      ["GET", "/api/v1/monitors", undefined],
      ["GET", "/api/v1/monitors", "a".repeat(32)],
      ["POST", "/api/v1/session", undefined],
      ["GET", "/api/v1/settings", undefined],
    ] as [string, string, string | undefined][]) {
      const response = await call(env, method, path, {
        token,
        body: method === "POST" ? { token: "a".repeat(32) } : undefined,
      });
      assert.equal(response.status, 503, `${label}: ${method} ${path}`);
      const body = (await response.json()) as { error: string; message: string };
      assert.equal(body.error, "admin_disabled", label);
      assert.match(body.message, /ADMIN_TOKEN/);
    }
  }
  // A 32-character token is accepted.
  const env = envFor(backend, { ADMIN_TOKEN: "b".repeat(32) });
  const response = await call(env, "GET", "/api/v1/settings", { token: "b".repeat(32) });
  assert.equal(response.status, 200);
});

both("the health route still answers when ADMIN_TOKEN is missing", async (backend) => {
  const env = envFor(backend, { ADMIN_TOKEN: undefined });
  await backend.adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(Date.now()).run();
  const response = await call(env, "GET", "/api/health");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

// ------------------------------------------------------------- session cookie

both("sign-in sets the session cookie and the cookie authenticates requests", async (backend) => {
  const env = envFor(backend);
  const response = await call(env, "POST", "/api/v1/session", {
    body: { token: ADMIN_TOKEN },
    base: ORIGIN,
  });
  assert.equal(response.status, 200);
  const { value, header } = sessionFrom(response);
  assert.match(header, /; HttpOnly/);
  assert.match(header, /; SameSite=Strict/);
  assert.match(header, /; Secure/);
  assert.match(header, /; Path=\//);
  assert.match(header, /; Max-Age=604800/);
  assert.ok(!value.includes(ADMIN_TOKEN), "cookie must not contain the admin token");
  assert.ok(!header.includes(ADMIN_TOKEN), "Set-Cookie must not contain the admin token");
  const body = (await response.json()) as { expires_at: number };
  assert.ok(body.expires_at > Date.now());

  const listed = await call(env, "GET", "/api/v1/monitors", { cookie: value });
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), { monitors: [] });

  // Over plain HTTP the cookie is not marked Secure.
  const plain = await call(env, "POST", "/api/v1/session", {
    body: { token: ADMIN_TOKEN },
    base: "http://127.0.0.1:3000",
  });
  assert.equal(plain.status, 200);
  assert.doesNotMatch(sessionFrom(plain).header, /; Secure/);

  // The token may also be sent as a Bearer token to sign in.
  const bearer = await call(env, "POST", "/api/v1/session", { token: ADMIN_TOKEN });
  assert.equal(bearer.status, 200);
  sessionFrom(bearer);

  // A wrong token sets no cookie.
  const wrong = await call(env, "POST", "/api/v1/session", { body: { token: "wrong" } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("set-cookie"), null);
});

both("tampered, expired and foreign-signed cookies are rejected", async (backend) => {
  const env = envFor(backend);
  const valid = await createSessionValue(Date.now() + 60_000, ADMIN_TOKEN);
  const [payload, signature] = valid.split(".");
  // Replace the first signature character with one that always differs, so
  // the tampered value can never equal the valid one.
  const tampered = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
  assert.notEqual(tampered, signature);
  for (const cookie of [
    `${payload}.${tampered}`,
    `${payload}x.${signature}`,
    "not-a-cookie",
    "",
    await createSessionValue(Date.now() - 1000, ADMIN_TOKEN),
    await createSessionValue(Date.now() + 60_000, `${ADMIN_TOKEN}-other`),
  ]) {
    const response = await call(env, "GET", "/api/v1/monitors", { cookie });
    assert.equal(response.status, 401, cookie);
  }
  // A valid cookie alongside a wrong Authorization header is still refused.
  const response = await call(env, "GET", "/api/v1/monitors", {
    cookie: valid,
    token: "wrong",
  });
  assert.equal(response.status, 401);
});

both("cookie requests that change data need a matching Origin", async (backend) => {
  const env = envFor(backend);
  const signed = await call(env, "POST", "/api/v1/session", { body: { token: ADMIN_TOKEN } });
  const { value: cookie } = sessionFrom(signed);
  const createBody = { name: "Watchdog - Example", type: "push", interval_seconds: 60 };

  // Bearer requests do not need Origin.
  const bearer = await call(env, "POST", "/api/v1/monitors", { token: ADMIN_TOKEN, body: createBody });
  assert.equal(bearer.status, 201);
  const monitor = (await bearer.json()) as { id: string };

  for (const origin of [undefined, "https://evil.example", "null", "http://canary.example"]) {
    const created = await call(env, "POST", "/api/v1/monitors", {
      cookie,
      origin,
      body: createBody,
    });
    assert.equal(created.status, 403, `POST origin=${String(origin)}`);
    assert.equal(((await created.json()) as { error: string }).error, "forbidden_origin");

    const patched = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, {
      cookie,
      origin,
      body: { name: "Renamed" },
    });
    assert.equal(patched.status, 403, `PATCH origin=${String(origin)}`);

    const deleted = await call(env, "DELETE", `/api/v1/monitors/${monitor.id}`, {
      cookie,
      origin,
    });
    assert.equal(deleted.status, 403, `DELETE origin=${String(origin)}`);

    const settings = await call(env, "PATCH", "/api/v1/settings", {
      cookie,
      origin,
      body: { visibility: "status" },
    });
    assert.equal(settings.status, 403, `PATCH settings origin=${String(origin)}`);

    const signOut = await call(env, "DELETE", "/api/v1/session", { cookie, origin });
    assert.equal(signOut.status, 403, `sign-out origin=${String(origin)}`);
  }

  // Matching Origin is accepted, including behind a trusted proxy.
  const created = await call(env, "POST", "/api/v1/monitors", {
    cookie,
    origin: ORIGIN,
    body: createBody,
  });
  assert.equal(created.status, 201);
  const createdId = ((await created.json()) as { id: string }).id;
  const patched = await call(env, "PATCH", `/api/v1/monitors/${createdId}`, {
    cookie,
    origin: ORIGIN,
    body: { name: "Renamed" },
  });
  assert.equal(patched.status, 200);
  const proxied = await call(env, "PATCH", `/api/v1/monitors/${createdId}`, {
    cookie,
    origin: "https://canary.example.com",
    base: "http://127.0.0.1:3000",
    headers: { "x-forwarded-proto": "https", "x-forwarded-host": "canary.example.com" },
    body: { name: "Renamed Again" },
  });
  assert.equal(proxied.status, 200);
  const settings = await call(env, "PATCH", "/api/v1/settings", {
    cookie,
    origin: ORIGIN,
    body: { visibility: "details" },
  });
  assert.equal(settings.status, 200);

  // Safe requests with the cookie need no Origin.
  const list = await call(env, "GET", "/api/v1/monitors", { cookie });
  assert.equal(list.status, 200);

  // Sign-out clears the cookie and needs the Origin.
  const signOut = await call(env, "DELETE", "/api/v1/session", { cookie, origin: ORIGIN });
  assert.equal(signOut.status, 204);
  const cleared = signOut.headers.get("set-cookie");
  assert.ok(cleared);
  assert.match(cleared, /canary_session=;/);
  assert.match(cleared, /Max-Age=0/);
});

// ------------------------------------------------------------------ monitors

both("monitor CRUD round trip and secrets are never returned", async (backend) => {
  const env = envFor(backend);
  const botToken = "222222:telegram-secret-bot-token-xyz";
  const webhookUrl = "https://hooks.example.invalid/secret-path";
  const created = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: {
      name: "  Watchdog - Example  ",
      type: "push",
      interval_seconds: 60,
      grace_seconds: 10,
      notify_type: "telegram",
      notify_telegram_bot_token: botToken,
      notify_telegram_chat_id: "12345",
      notify_telegram_silent: true,
    },
  });
  assert.equal(created.status, 201);
  const createdText = await created.clone().text();
  assert.ok(!createdText.includes(botToken), "create response leaked the bot token");
  assert.ok(!createdText.includes("notify_telegram_bot_token\""), "secret field returned");
  const monitor = JSON.parse(createdText) as Record<string, unknown>;
  assert.equal(monitor.name, "Watchdog - Example");
  assert.equal(monitor.type, "push");
  assert.equal(monitor.interval_seconds, 60);
  assert.equal(monitor.grace_seconds, 10);
  assert.equal(monitor.paused, false);
  assert.equal(monitor.follow_redirects, false);
  assert.equal(monitor.state, null);
  assert.equal(monitor.notify_type, "telegram");
  assert.equal(monitor.notify_telegram_bot_token_set, true);
  assert.equal(monitor.notify_webhook_url_set, false);
  assert.equal(monitor.notify_telegram_silent, true);
  assert.equal(typeof monitor.push_token, "string");
  assert.ok((monitor.push_token as string).length >= 32);
  const id = monitor.id as string;

  const listed = await call(env, "GET", "/api/v1/monitors", { token: ADMIN_TOKEN });
  assert.equal(listed.status, 200);
  const listedText = await listed.text();
  assert.ok(!listedText.includes(botToken));
  const listBody = JSON.parse(listedText) as { monitors: Record<string, unknown>[] };
  assert.equal(listBody.monitors.length, 1);
  assert.equal(listBody.monitors[0].id, id);

  const fetched = await call(env, "GET", `/api/v1/monitors/${id}`, { token: ADMIN_TOKEN });
  assert.equal(fetched.status, 200);
  const fetchedText = await fetched.text();
  assert.ok(!fetchedText.includes(botToken));
  assert.equal((JSON.parse(fetchedText) as { id: string }).id, id);

  // Updating without the secret keeps it stored.
  const renamed = await call(env, "PATCH", `/api/v1/monitors/${id}`, {
    token: ADMIN_TOKEN,
    body: { name: "Watchdog - Renamed", notify_telegram_silent: false },
  });
  assert.equal(renamed.status, 200);
  const renamedText = await renamed.text();
  assert.ok(!renamedText.includes(botToken));
  assert.equal((JSON.parse(renamedText) as { notify_telegram_bot_token_set: boolean }).notify_telegram_bot_token_set, true);
  let row = await getMonitor(backend.adapter, id);
  assert.equal(row.notify_telegram_bot_token, botToken);
  assert.equal(row.name, "Watchdog - Renamed");

  // A new secret replaces it, still never returned.
  const rotated = await call(env, "PATCH", `/api/v1/monitors/${id}`, {
    token: ADMIN_TOKEN,
    body: { notify_telegram_bot_token: "333333:rotated-secret-token-000000" },
  });
  assert.equal(rotated.status, 200);
  assert.ok(!(await rotated.text()).includes("333333:rotated-secret-token-000000"));
  row = await getMonitor(backend.adapter, id);
  assert.equal(row.notify_telegram_bot_token, "333333:rotated-secret-token-000000");

  // Switching to webhook and then clearing notifications.
  const webhook = await call(env, "PATCH", `/api/v1/monitors/${id}`, {
    token: ADMIN_TOKEN,
    body: { notify_type: "webhook", notify_webhook_url: webhookUrl },
  });
  assert.equal(webhook.status, 200);
  const webhookText = await webhook.text();
  assert.ok(!webhookText.includes(webhookUrl));
  assert.equal((JSON.parse(webhookText) as { notify_webhook_url_set: boolean }).notify_webhook_url_set, true);
  row = await getMonitor(backend.adapter, id);
  assert.equal(row.notify_webhook_url, webhookUrl);

  const cleared = await call(env, "PATCH", `/api/v1/monitors/${id}`, {
    token: ADMIN_TOKEN,
    body: { notify_type: null },
  });
  assert.equal(cleared.status, 200);
  const clearedBody = (await cleared.json()) as Record<string, unknown>;
  assert.equal(clearedBody.notify_type, null);
  assert.equal(clearedBody.notify_webhook_url_set, false);
  assert.equal(clearedBody.notify_telegram_bot_token_set, false);
  row = await getMonitor(backend.adapter, id);
  assert.equal(row.notify_webhook_url, null);
  assert.equal(row.notify_telegram_bot_token, null);

  // Pull monitor with its own configuration.
  const pull = await createMonitor(env, {
    name: "API - Example",
    type: "pull",
    interval_seconds: 60,
    url: "https://example.invalid/health",
    method: "head",
    expected_status: 204,
    timeout_ms: 5000,
    latency_threshold_ms: 800,
    follow_redirects: true,
  });
  assert.equal(pull.type, "pull");
  assert.equal(pull.push_token, null);
  assert.equal(pull.method, "HEAD");
  assert.equal(pull.expected_status, 204);
  assert.equal(pull.timeout_ms, 5000);
  assert.equal(pull.latency_threshold_ms, 800);
  assert.equal(pull.follow_redirects, true);

  const removed = await call(env, "DELETE", `/api/v1/monitors/${id}`, { token: ADMIN_TOKEN });
  assert.equal(removed.status, 204);
  const gone = await call(env, "GET", `/api/v1/monitors/${id}`, { token: ADMIN_TOKEN });
  assert.equal(gone.status, 404);
  const again = await call(env, "DELETE", `/api/v1/monitors/${id}`, { token: ADMIN_TOKEN });
  assert.equal(again.status, 404);
  const missing = await call(env, "PATCH", "/api/v1/monitors/no-such-id", {
    token: ADMIN_TOKEN,
    body: { name: "x" },
  });
  assert.equal(missing.status, 404);
});

both("monitor validation rejects malformed and type-mismatched fields", async (backend) => {
  const env = envFor(backend);
  const base = { name: "Watchdog - Example", type: "push", interval_seconds: 60 };
  const invalid: [Record<string, unknown>, RegExp][] = [
    [{ ...base, extra: 1 }, /unknown field: extra/],
    [{ type: "push", interval_seconds: 60 }, /name is required/],
    [{ name: "x", interval_seconds: 60 }, /type is required/],
    [{ name: "x", type: "push" }, /interval_seconds is required/],
    [{ ...base, name: "" }, /name must not be empty/],
    [{ ...base, name: "x".repeat(201) }, /at most 200/],
    [{ ...base, type: "tcp" }, /type must be/],
    [{ ...base, interval_seconds: 1.5 }, /integer/],
    [{ ...base, grace_seconds: -1 }, /non-negative integer/],
    [{ ...base, url: "https://example.invalid" }, /url is only allowed for pull/],
    [{ ...base, method: "POST" }, /method is only configurable for pull/],
    [{ ...base, follow_redirects: true }, /follow_redirects is only allowed for pull/],
    [{ name: "x", type: "pull", interval_seconds: 60 }, /pull monitors need a url/],
    [{ ...base, type: "pull", url: "ftp://example.invalid" }, /http or https/],
    [{ ...base, type: "pull", url: "not a url" }, /valid URL/],
    [{ ...base, type: "pull", url: "https://example.invalid", method: "TRACE" }, /method is not supported/],
    [{ ...base, type: "pull", url: "https://example.invalid", expected_status: 99 }, /expected_status/],
    [{ ...base, type: "pull", url: "https://example.invalid", timeout_ms: backend.name === "d1" ? 8001 : 30_001 }, /timeout_ms/],
    [{ ...base, type: "pull", url: "https://example.invalid", latency_threshold_ms: -1 }, /latency_threshold_ms/],
    [{ ...base, follow_redirects: "yes" }, /boolean/],
    [{ ...base, notify_type: "email" }, /notify_type/],
    [{ ...base, notify_type: "telegram" }, /bot_token is required/],
    [{ ...base, notify_type: "telegram", notify_telegram_bot_token: "s" }, /chat_id is required/],
    [{ ...base, notify_type: "webhook" }, /webhook_url is required/],
    [{ ...base, notify_type: "webhook", notify_webhook_url: "ftp://example.invalid" }, /http or https/],
    [{ ...base, notify_telegram_bot_token: "" }, /must not be empty/],
    [{ ...base, push_token: "short" }, /push_token must be 10 to 32/],
    [{ ...base, push_token: "a".repeat(33) }, /push_token must be 10 to 32/],
    [{ ...base, push_token: "has space 123" }, /push_token must be 10 to 32/],
    [{ ...base, push_token: "token/with/slash" }, /push_token must be 10 to 32/],
    [{ ...base, push_token: "token.with.dot" }, /push_token must be 10 to 32/],
    [{ ...base, push_token: 1234567890 }, /push_token must be a string/],
    [{ ...base, push_token: null }, /push_token must be a string/],
    [
      { ...base, type: "pull", url: "https://example.invalid", push_token: "ValidToken123" },
      /push_token is only allowed for push/,
    ],
  ];
  for (const [body, pattern] of invalid) {
    const response = await call(env, "POST", "/api/v1/monitors", { token: ADMIN_TOKEN, body });
    assert.equal(response.status, 400, JSON.stringify(body));
    const text = await response.text();
    assert.match(text, pattern, JSON.stringify(body));
  }

  const monitor = await createMonitor(env, base);
  const id = monitor.id as string;
  const unknown = await call(env, "PATCH", `/api/v1/monitors/${id}`, {
    token: ADMIN_TOKEN,
    body: { visibility: "details" },
  });
  assert.equal(unknown.status, 400);
  assert.match(await unknown.text(), /unknown field: visibility/);
  const typeChange = await call(env, "PATCH", `/api/v1/monitors/${id}`, {
    token: ADMIN_TOKEN,
    body: { type: "pull" },
  });
  assert.equal(typeChange.status, 400);
  assert.match(await typeChange.text(), /type cannot be changed/);
  const empty = await call(env, "PATCH", `/api/v1/monitors/${id}`, {
    token: ADMIN_TOKEN,
    body: {},
  });
  assert.equal(empty.status, 400);
  const badJson = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    headers: { "content-type": "application/json" },
  });
  assert.equal(badJson.status, 400);
});

both("a push monitor can be created with its own push token", async (backend) => {
  const env = envFor(backend);
  const token = "ExistingKumaToken123";
  const created = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: { name: "Watchdog - Own Token", type: "push", interval_seconds: 60, push_token: token },
  });
  assert.equal(created.status, 201);
  const monitor = (await created.json()) as Record<string, unknown>;
  assert.equal(monitor.push_token, token);
  assert.equal((await getMonitor(backend.adapter, monitor.id as string)).push_token, token);

  // The token authorises pushes and is shown by the admin API, never publicly.
  const push = await call(env, "GET", `/api/push/${token}?status=up&msg=OK`);
  assert.equal(push.status, 200);
  assert.equal((await getMonitor(backend.adapter, monitor.id as string)).state, "up");
  const fetched = await call(env, "GET", `/api/v1/monitors/${monitor.id as string}`, { token: ADMIN_TOKEN });
  assert.equal(((await fetched.json()) as { push_token: string }).push_token, token);
  await call(env, "PATCH", "/api/v1/settings", { token: ADMIN_TOKEN, body: { visibility: "details" } });
  const publicText = await (await call(env, "GET", "/api/status")).text();
  assert.ok(!publicText.includes(token), "the push token is never public");

  // 10-character (Uptime Kuma 1.x) and 32-character (2.x) tokens are accepted.
  for (const accepted of ["abcdefghij", "Z".repeat(32), "token_with-dashes_1"]) {
    const response = await call(env, "POST", "/api/v1/monitors", {
      token: ADMIN_TOKEN,
      body: { name: `Watchdog - ${accepted.length}`, type: "push", interval_seconds: 60, push_token: accepted },
    });
    assert.equal(response.status, 201, accepted);
    assert.equal(((await response.json()) as { push_token: string }).push_token, accepted);
  }

  // A token already in use is refused without naming the monitor or echoing
  // the token.
  const duplicate = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: { name: "Watchdog - Duplicate", type: "push", interval_seconds: 60, push_token: token },
  });
  assert.equal(duplicate.status, 409);
  const duplicateText = await duplicate.text();
  assert.deepEqual(JSON.parse(duplicateText), {
    error: "push_token_in_use",
    message: "push_token is already in use",
  });
  assert.ok(!duplicateText.includes(token));
  assert.ok(!duplicateText.includes(monitor.id as string));
  assert.ok(!duplicateText.includes("Watchdog - Own Token"));
  const rows = await backend.adapter
    .prepare("SELECT id FROM monitors WHERE push_token = ?")
    .bind(token)
    .all<{ id: string }>();
  assert.equal(rows.results.length, 1);
  // The token is found taken before the create is tried: no insert is attempted.
  const prepared: string[] = [];
  const watching: DbAdapter = {
    prepare(query: string): DbStatement {
      prepared.push(query);
      return backend.adapter.prepare(query);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const checked = await call({ ...env, DB: watching }, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: { name: "Watchdog - Duplicate", type: "push", interval_seconds: 60, push_token: token },
  });
  assert.equal(checked.status, 409);
  assert.ok(prepared.some((query) => query.includes("SELECT 1 AS found FROM monitors")), "the token is looked up");
  assert.ok(!prepared.some((query) => /INSERT INTO monitors/i.test(query)), "no insert is tried");

  // Two creates racing: one wins, the other gets the same generic 409. The
  // unique constraint decides when both pass the existence check.
  const raceToken = "RaceToken1234567890";
  const raced = await Promise.all([
    call(env, "POST", "/api/v1/monitors", {
      token: ADMIN_TOKEN,
      body: { name: "Watchdog - Race A", type: "push", interval_seconds: 60, push_token: raceToken },
    }),
    call(env, "POST", "/api/v1/monitors", {
      token: ADMIN_TOKEN,
      body: { name: "Watchdog - Race B", type: "push", interval_seconds: 60, push_token: raceToken },
    }),
  ]);
  assert.deepEqual(raced.map((response) => response.status).sort(), [201, 409]);
  const raceRows = await backend.adapter
    .prepare("SELECT id FROM monitors WHERE push_token = ?")
    .bind(raceToken)
    .all<{ id: string }>();
  assert.equal(raceRows.results.length, 1);
  // Force the race branch deterministically: the pre-check says the token is
  // free, and the insert's UNIQUE constraint refuses it.
  const optimistic: DbAdapter = {
    prepare(query: string): DbStatement {
      if (query.includes("SELECT 1 AS found FROM monitors")) {
        const statement: DbStatement = {
          bind: () => statement,
          first: () => Promise.resolve(null),
          all: () => Promise.resolve({ success: true, results: [], meta: { changes: 0, rows_written: 0, rows_read: 0, last_row_id: 0 } }),
          run: () => Promise.resolve({ success: true, results: [], meta: { changes: 0, rows_written: 0, rows_read: 0, last_row_id: 0 } }),
        };
        return statement;
      }
      return backend.adapter.prepare(query);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const racedUnique = await call({ ...env, DB: optimistic }, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: { name: "Watchdog - Race C", type: "push", interval_seconds: 60, push_token: raceToken },
  });
  assert.equal(racedUnique.status, 409);
  assert.deepEqual(await racedUnique.json(), {
    error: "push_token_in_use",
    message: "push_token is already in use",
  });

  // The token is create-only and never logged.
  const patched = await call(env, "PATCH", `/api/v1/monitors/${monitor.id as string}`, {
    token: ADMIN_TOKEN,
    body: { push_token: "NewToken123456" },
  });
  assert.equal(patched.status, 400);
  assert.match(await patched.text(), /unknown field: push_token/);

  const logged: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  const capture = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  console.info = capture;
  try {
    const again = await call(env, "POST", "/api/v1/monitors", {
      token: ADMIN_TOKEN,
      body: { name: "Watchdog - Log Check", type: "push", interval_seconds: 60, push_token: token },
    });
    assert.equal(again.status, 409);
    await again.text();
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
    console.info = original.info;
  }
  for (const line of logged) assert.ok(!line.includes(token), line);
});

// -------------------------------------------------------------------- limits

test("the Cloudflare push limit keeps one runaway monitor and the reserve inside the D1 write quota", () => {
  // From docs/SPEC.md: 192 x limit + 65,880 rows a day for one monitor at a
  // 60 s interval, sending its alerts included, plus the scheduler's 2,880
  // rows a day, retention's 1,680 and at most 5,765 for the public snapshot.
  const rowsPerDay = (limit: number): number => 192 * limit + 65_880 + 2_880 + 1_680 + 5_765;
  for (const limit of [120, 121, 200]) assert.equal(cloudflareRunawayRowsPerDay(limit), rowsPerDay(limit));
  assert.equal(cloudflareRunawayRowsPerDay(1), rowsPerDay(120), "the 60 s floor of 120 pushes");
  assert.equal(CLOUDFLARE_ROW_RESERVE_PER_DAY, 700);
  assert.equal(CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR, 120);
  assert.equal(rowsPerDay(120), 99_245);
  assert.ok(rowsPerDay(CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR) + CLOUDFLARE_ROW_RESERVE_PER_DAY <= 100_000);
  assert.ok(rowsPerDay(CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR + 1) + CLOUDFLARE_ROW_RESERVE_PER_DAY > 100_000);
});

both("intervals and push limits follow the target", async (backend) => {
  const env = envFor(backend);
  const cloudflare = backend.name === "d1";
  const minInterval = cloudflare ? 60 : 10;
  const tooShort = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: { name: "Short", type: "push", interval_seconds: minInterval - 1 },
  });
  assert.equal(tooShort.status, 400);
  assert.match(await tooShort.text(), new RegExp(`at least ${minInterval}`));
  await createMonitor(env, { name: "Shortest", type: "push", interval_seconds: minInterval });

  if (cloudflare) {
    const tooHigh = await call(env, "POST", "/api/v1/monitors", {
      token: ADMIN_TOKEN,
      body: { name: "Loud", type: "push", interval_seconds: 60, push_limit_per_hour: 121 },
    });
    assert.equal(tooHigh.status, 400);
    const text = await tooHigh.text();
    assert.match(text, /120/);
    assert.match(text, /daily D1 write quota/);
    await createMonitor(env, {
      name: "At Limit",
      type: "push",
      interval_seconds: 60,
      push_limit_per_hour: 120,
    });
  } else {
    const high = await createMonitor(env, {
      name: "Loud",
      type: "push",
      interval_seconds: 10,
      push_limit_per_hour: 1000,
    });
    assert.equal(high.push_limit_per_hour, 1000);
    const tooHigh = await call(env, "POST", "/api/v1/monitors", {
      token: ADMIN_TOKEN,
      body: { name: "Too Loud", type: "push", interval_seconds: 10, push_limit_per_hour: 86_401 },
    });
    assert.equal(tooHigh.status, 400);
    assert.match(await tooHigh.text(), /86400/);
  }
  const zero = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: { name: "Zero", type: "push", interval_seconds: minInterval, push_limit_per_hour: 0 },
  });
  assert.equal(zero.status, 400);
});

both("pull configurations over the Cloudflare budget are refused with the reason", async (backend) => {
  const env = envFor(backend);
  const cloudflare = backend.name === "d1";
  const pull = (index: number) => ({
    name: `Pull ${index}`,
    type: "pull",
    interval_seconds: 60,
    url: `https://example.invalid/${index}`,
  });
  if (!cloudflare) {
    // Docker has no Cloudflare budget; 41 pull monitors are accepted.
    for (let index = 0; index < 41; index += 1) {
      await createMonitor(env, pull(index));
    }
    return;
  }
  const ids: string[] = [];
  for (let index = 0; index < 40; index += 1) {
    ids.push((await createMonitor(env, pull(index))).id as string);
  }
  const overPull = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: pull(40),
  });
  assert.equal(overPull.status, 400);
  const pullText = await overPull.text();
  assert.match(pullText, /over_budget/);
  assert.match(pullText, /40 pull checks per minute/);
  assert.match(pullText, /41/);

  // Pausing one frees its place; resuming it again is refused.
  const paused = await call(env, "POST", `/api/v1/monitors/${ids[0]}/pause`, { token: ADMIN_TOKEN });
  assert.equal(paused.status, 200);
  await createMonitor(env, { ...pull(40), interval_seconds: 120 });
  const resume = await call(env, "POST", `/api/v1/monitors/${ids[0]}/resume`, { token: ADMIN_TOKEN });
  assert.equal(resume.status, 400);
  const resumeText = await resume.text();
  assert.match(resumeText, /over_budget/);
  assert.match(resumeText, /40 pull checks per minute/);

  // Updating an existing monitor's interval is checked too.
  const extra = await createMonitor(env, { ...pull(41), interval_seconds: 120 });
  const faster = await call(env, "PATCH", `/api/v1/monitors/${extra.id as string}`, {
    token: ADMIN_TOKEN,
    body: { interval_seconds: 60 },
  });
  assert.equal(faster.status, 400);
  assert.match(await faster.text(), /over_budget/);
  // Paused monitors do not count towards the budget, including when a change
  // pauses the monitor in the same request.
  const pausedExtra = await call(env, "PATCH", `/api/v1/monitors/${extra.id as string}`, {
    token: ADMIN_TOKEN,
    body: { paused: true, interval_seconds: 60 },
  });
  assert.equal(pausedExtra.status, 200);

  // Ten push monitors fill the total of 50 results a minute; an 11th is refused.
  for (let index = 0; index < 10; index += 1) {
    await createMonitor(env, {
      name: `Push ${index}`,
      type: "push",
      interval_seconds: 60,
    });
  }
  const overTotal = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: { name: "Push 10", type: "push", interval_seconds: 60 },
  });
  assert.equal(overTotal.status, 400);
  const totalText = await overTotal.text();
  assert.match(totalText, /over_budget/);
  assert.match(totalText, /50 results per minute/);
  assert.match(totalText, /50\.5/);
});

// ------------------------------------------------------------ pause and resume

both("pause and resume through the API keep counters and raise no alert", async (backend) => {
  const env = envFor(backend);
  const H = 1_700_006_400_000;
  const monitor = await createMonitor(env, {
    name: "Watchdog - Pause",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 10,
    notify_type: "webhook",
    notify_webhook_url: "https://hooks.example.invalid/hook",
  });
  const id = monitor.id as string;
  const adapter: DbAdapter = backend.adapter;
  await applyPush(adapter, id, { status: "up", message: "ok", at: H + 10_000 }, { lastRunAt: null });
  await adapter
    .prepare("UPDATE monitors SET up_ms = 12345, open_hour = ? WHERE id = ?")
    .bind(H, id)
    .run();
  const before = await getMonitor(adapter, id);
  assert.equal(before.state, "up");
  const eventsBefore = (await getEvents(adapter, id)).length;

  const paused = await call(env, "POST", `/api/v1/monitors/${id}/pause`, { token: ADMIN_TOKEN });
  assert.equal(paused.status, 200);
  const pausedBody = (await paused.json()) as { paused: boolean; state: string | null };
  assert.equal(pausedBody.paused, true);
  assert.equal(pausedBody.state, null);
  const row = await getMonitor(adapter, id);
  assert.equal(row.paused, 1);
  assert.equal(row.state, null);
  assert.ok(row.up_ms >= before.up_ms, "open hour counters are kept");
  assert.equal(row.open_hour, H);

  const resumed = await call(env, "POST", `/api/v1/monitors/${id}/resume`, { token: ADMIN_TOKEN });
  assert.equal(resumed.status, 200);
  const resumedBody = (await resumed.json()) as { paused: boolean; state: string | null };
  assert.equal(resumedBody.paused, false);
  assert.equal(resumedBody.state, "up");
  assert.equal((await getEvents(adapter, id)).length, eventsBefore);
  assert.equal((await getAlerts(adapter, id)).length, 0);

  // Pausing and resuming an already-paused or active monitor is a no-op.
  const again = await call(env, "POST", `/api/v1/monitors/${id}/resume`, { token: ADMIN_TOKEN });
  assert.equal(again.status, 200);
  const missing = await call(env, "POST", "/api/v1/monitors/nope/pause", { token: ADMIN_TOKEN });
  assert.equal(missing.status, 404);
  const missingResume = await call(env, "POST", "/api/v1/monitors/nope/resume", { token: ADMIN_TOKEN });
  assert.equal(missingResume.status, 404);
});

// ------------------------------------------------------------ public visibility

both("the public status endpoint is off by default and shows exact fields per level", async (backend, t) => {
  stopClock(t);
  const env = envFor(backend);
  const H = 1_700_006_400_000;
  const adapter: DbAdapter = backend.adapter;
  const monitor = await createMonitor(env, {
    name: "Watchdog - Public",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 10,
    notify_type: "telegram",
    notify_telegram_bot_token: "444444:public-test-bot-secret-00000",
    notify_telegram_chat_id: "999",
  });
  const id = monitor.id as string;
  const pushToken = monitor.push_token as string;

  // Default is off: 404, no monitor data, cached.
  const off = await call(env, "GET", "/api/status");
  assert.equal(off.status, 404);
  assert.deepEqual(await off.json(), { error: "not_found" });
  assertPublicCacheControl(off);

  // Settings are admin-only.
  assert.equal((await call(env, "GET", "/api/v1/settings")).status, 401);
  const initial = await call(env, "GET", "/api/v1/settings", { token: ADMIN_TOKEN });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { visibility: "off", standby_for: null, public_refresh_seconds: 60, public_history_days: null, public_notice: null });
  assert.equal(initial.headers.get("cache-control"), "no-store");

  // Seed state, a sub-check, and rollups for uptime.
  await applyPush(adapter, id, { status: "up", message: "main ok", at: H + 10_000 }, { lastRunAt: null });
  await applyPush(
    adapter,
    id,
    { status: "degraded", message: "slow check", check: "API Health", at: H + 20_000 },
    { lastRunAt: null },
  );
  await adapter
    .prepare("UPDATE monitors SET up_ms = 400, degraded_ms = 100, down_ms = 500 WHERE id = ?")
    .bind(id)
    .run();
  await adapter
    .prepare(
      "INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(id, 1_700_006_400_000, 3600, 100, 400)
    .run();

  const badVisibility = await call(env, "PATCH", "/api/v1/settings", {
    token: ADMIN_TOKEN,
    body: { visibility: "everything" },
  });
  assert.equal(badVisibility.status, 400);
  const extraField = await call(env, "PATCH", "/api/v1/settings", {
    token: ADMIN_TOKEN,
    body: { visibility: "status", other: true },
  });
  assert.equal(extraField.status, 400);

  const toStatus = await call(env, "PATCH", "/api/v1/settings", {
    token: ADMIN_TOKEN,
    body: { visibility: "status" },
  });
  assert.equal(toStatus.status, 200);
  assert.deepEqual(await toStatus.json(), { visibility: "status", standby_for: null, public_refresh_seconds: 60, public_history_days: null, public_notice: null });

  const statusResponse = await call(env, "GET", "/api/status");
  assert.equal(statusResponse.status, 200);
  assertPublicCacheControl(statusResponse);
  const statusText = await statusResponse.clone().text();
  const statusJson = JSON.parse(statusText) as Record<string, unknown>;
  assert.equal(typeof statusJson.updated_at, "number", "the answer says when it was built");
  delete statusJson.updated_at;
  assert.deepEqual(statusJson, {
    visibility: "status",
    refresh_seconds: 60,
    monitors: [
      {
        name: "Watchdog - Public",
        state: "degraded",
        uptime: { up: 4000 / 5100, degraded: 200 / 5100, down: 900 / 5100 },
        maintenance: null,
      },
    ],
  });
  assert.ok(!statusText.includes("https://"), "no target URLs");
  assert.ok(!statusText.includes(pushToken), "no push token");
  assert.ok(!statusText.includes("444444:public-test-bot-secret-00000"), "no notification secret");
  assert.ok(!statusText.includes("main ok"));
  assert.ok(!statusText.includes("slow check"));
  assert.ok(!statusText.includes("API Health"));

  const toDetails = await call(env, "PATCH", "/api/v1/settings", {
    token: ADMIN_TOKEN,
    body: { visibility: "details" },
  });
  assert.equal(toDetails.status, 200);
  const detailsResponse = await call(env, "GET", "/api/status");
  assert.equal(detailsResponse.status, 200);
  assertPublicCacheControl(detailsResponse);
  const detailsText = await detailsResponse.clone().text();
  const detailsJson = JSON.parse(detailsText) as Record<string, unknown>;
  assert.equal(typeof detailsJson.updated_at, "number", "the answer says when it was built");
  delete detailsJson.updated_at;
  assert.deepEqual(detailsJson, {
    visibility: "details",
    refresh_seconds: 60,
    monitors: [
      {
        name: "Watchdog - Public",
        state: "degraded",
        uptime: { up: 4000 / 5100, degraded: 200 / 5100, down: 900 / 5100 },
        message: "main ok",
        checks: [{ name: "API Health", state: "degraded", message: "slow check" }],
        maintenance: null,
      },
    ],
  });
  for (const secret of [pushToken, "444444:public-test-bot-secret-00000", "notify_telegram", "url", "https://"]) {
    assert.ok(!detailsText.includes(secret), `details leaked ${secret}`);
  }

  // Turning visibility off takes effect on the next request; the cache header
  // documents how long a cached copy may last.
  const toOff = await call(env, "PATCH", "/api/v1/settings", {
    token: ADMIN_TOKEN,
    body: { visibility: "off" },
  });
  assert.equal(toOff.status, 200);
  const afterOff = await call(env, "GET", "/api/status");
  assert.equal(afterOff.status, 404);
  assert.deepEqual(await afterOff.json(), { error: "not_found" });
  assertPublicCacheControl(afterOff);
});

both("public_refresh_seconds accepts 60, 300 or 900 only and drives the answer's cache time", async (backend, t) => {
  stopClock(t);
  const env = envFor(backend);
  await call(env, "PATCH", "/api/v1/settings", { token: ADMIN_TOKEN, body: { visibility: "status" } });
  for (const bad of [0, 30, 59, 120, 600, 1800, "60", null, true]) {
    const refused = await call(env, "PATCH", "/api/v1/settings", {
      token: ADMIN_TOKEN,
      body: { public_refresh_seconds: bad },
    });
    assert.equal(refused.status, 400, String(bad));
    const answer = (await refused.json()) as { error: string; message: string };
    assert.equal(answer.error, "invalid_request");
    assert.match(answer.message, /public_refresh_seconds/);
  }
  const unchanged = await call(env, "GET", "/api/v1/settings", { token: ADMIN_TOKEN });
  assert.deepEqual(await unchanged.json(), { visibility: "status", standby_for: null, public_refresh_seconds: 60, public_history_days: null, public_notice: null });
  for (const value of [60, 300, 900] as const) {
    const saved = await call(env, "PATCH", "/api/v1/settings", {
      token: ADMIN_TOKEN,
      body: { public_refresh_seconds: value },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { visibility: "status", standby_for: null, public_refresh_seconds: value, public_history_days: null, public_notice: null });
    const status = await call(env, "GET", "/api/status");
    assert.equal(status.status, 200);
    assert.equal(status.headers.get("cache-control"), `public, max-age=${value}`);
    assert.equal(((await status.json()) as { refresh_seconds: number }).refresh_seconds, value);
  }
  const row = await backend.adapter
    .prepare("SELECT value FROM settings WHERE key = 'public_refresh_seconds'")
    .first<{ value: string }>();
  assert.equal(row?.value, "900");
});

both("public_history_days accepts 7, 30, 90 or null only", async (backend) => {
  const env = envFor(backend);
  for (const bad of [0, 8, 365, "30", true]) {
    const refused = await call(env, "PATCH", "/api/v1/settings", { token: ADMIN_TOKEN, body: { public_history_days: bad } });
    assert.equal(refused.status, 400, String(bad));
  }
  for (const value of [30, null]) {
    const saved = await call(env, "PATCH", "/api/v1/settings", { token: ADMIN_TOKEN, body: { public_history_days: value } });
    assert.equal(((await saved.json()) as { public_history_days: unknown }).public_history_days, value);
  }
});

both("paused and no-data monitors show a null state publicly", async (backend) => {
  const env = envFor(backend);
  const monitor = await createMonitor(env, {
    name: "Watchdog - Idle",
    type: "push",
    interval_seconds: 60,
  });
  await call(env, "PATCH", "/api/v1/settings", { token: ADMIN_TOKEN, body: { visibility: "details" } });
  const response = await call(env, "GET", "/api/status");
  assert.equal(response.status, 200);
  const idleJson = (await response.json()) as Record<string, unknown>;
  assert.equal(typeof idleJson.updated_at, "number");
  delete idleJson.updated_at;
  assert.deepEqual(idleJson, {
    visibility: "details",
    refresh_seconds: 60,
    monitors: [
      {
        name: "Watchdog - Idle",
        state: null,
        uptime: { up: 0, degraded: 0, down: 0 },
        message: null,
        checks: [],
        maintenance: null,
      },
    ],
  });
  await call(env, "POST", `/api/v1/monitors/${monitor.id as string}/pause`, { token: ADMIN_TOKEN });
  const paused = await call(env, "GET", "/api/status");
  assert.equal(paused.status, 200);
  const body = (await paused.json()) as { monitors: { state: string | null }[] };
  assert.equal(body.monitors[0].state, null);
});

// -------------------------------------------------------------- network gate

test("the public status endpoint stays behind the network gate on Cloudflare", async () => {
  const env = { ALLOWED_CLIENTS: "203.0.113.5", DB: d1.adapter, ADMIN_TOKEN } as unknown as Env;
  for (const path of ["/api/status", "/api/v1/monitors"]) {
    const refused = await worker.fetch(
      new Request(`https://canary.example${path}`),
      env,
      {} as ExecutionContext,
    );
    assert.equal(refused.status, 403, path);
    const allowed = await worker.fetch(
      new Request(`https://canary.example${path}`, { headers: { "CF-Connecting-IP": "203.0.113.5" } }),
      env,
      {} as ExecutionContext,
    );
    assert.notEqual(allowed.status, 403, path);
  }
  // Push stays outside the gate.
  const push = await worker.fetch(
    new Request("https://canary.example/api/push/anything"),
    env,
    {} as ExecutionContext,
  );
  assert.notEqual(push.status, 403);
});

// ------------------------------------------------------------- timed pause

both("timed pause, pause-all and resume-all through the API", async (backend) => {
  const env = envFor(backend);
  const first = await createMonitor(env, { name: "Timed One", type: "push", interval_seconds: 60 });
  const second = await createMonitor(env, { name: "Timed Two", type: "push", interval_seconds: 60 });
  const adapter: DbAdapter = backend.adapter;

  for (const body of [
    { duration_seconds: 0 },
    { duration_seconds: -5 },
    { duration_seconds: 1.5 },
    { duration_seconds: "60" },
    { duration_seconds: 60, extra: true },
  ]) {
    const response = await call(env, "POST", `/api/v1/monitors/${first.id as string}/pause`, {
      token: ADMIN_TOKEN,
      body,
    });
    assert.equal(response.status, 400, JSON.stringify(body));
  }

  const before = Date.now();
  const timed = await call(env, "POST", `/api/v1/monitors/${first.id as string}/pause`, {
    token: ADMIN_TOKEN,
    body: { duration_seconds: 3600 },
  });
  const after = Date.now();
  assert.equal(timed.status, 200);
  const timedBody = (await timed.json()) as { paused: boolean; paused_until: number | null; state: string | null };
  assert.equal(timedBody.paused, true);
  assert.ok(timedBody.paused_until !== null);
  assert.ok(timedBody.paused_until! >= before + 3_600_000);
  assert.ok(timedBody.paused_until! <= after + 3_600_000);
  assert.equal(timedBody.state, null);

  // No body means an open-ended pause.
  const open = await call(env, "POST", `/api/v1/monitors/${second.id as string}/pause`, {
    token: ADMIN_TOKEN,
  });
  assert.equal(open.status, 200);
  const openBody = (await open.json()) as { paused: boolean; paused_until: number | null };
  assert.equal(openBody.paused, true);
  assert.equal(openBody.paused_until, null);

  // Pause all with a duration updates the running and timed-paused monitors in
  // one call, and leaves the open-ended pause open-ended.
  const beforeAll = Date.now();
  const all = await call(env, "POST", "/api/v1/monitors/pause", {
    token: ADMIN_TOKEN,
    body: { duration_seconds: 600 },
  });
  const afterAll = Date.now();
  assert.equal(all.status, 200);
  const allBody = (await all.json()) as {
    monitors: { id: string; paused: boolean; paused_until: number | null }[];
  };
  assert.equal(allBody.monitors.length, 2);
  for (const monitor of allBody.monitors) {
    assert.equal(monitor.paused, true);
    if (monitor.id === second.id) {
      assert.equal(monitor.paused_until, null, "an open-ended pause stays open-ended");
      continue;
    }
    assert.ok(monitor.paused_until !== null);
    assert.ok(monitor.paused_until! >= beforeAll + 600_000);
    assert.ok(monitor.paused_until! <= afterAll + 600_000);
  }

  // Resume all clears the pause and the end time.
  const resumed = await call(env, "POST", "/api/v1/monitors/resume", { token: ADMIN_TOKEN });
  assert.equal(resumed.status, 200);
  const resumedBody = (await resumed.json()) as {
    monitors: { paused: boolean; paused_until: number | null }[];
  };
  assert.equal(resumedBody.monitors.length, 2);
  for (const monitor of resumedBody.monitors) {
    assert.equal(monitor.paused, false);
    assert.equal(monitor.paused_until, null);
  }

  // The scheduler's resume operation resumes a timed pause by itself.
  await call(env, "POST", `/api/v1/monitors/${first.id as string}/pause`, {
    token: ADMIN_TOKEN,
    body: { duration_seconds: 60 },
  });
  const outcomes = await resumeDueMonitors(adapter, Date.now() + 60_000, { lastRunAt: null });
  assert.equal(outcomes.length, 1);
  const fetched = await call(env, "GET", `/api/v1/monitors/${first.id as string}`, {
    token: ADMIN_TOKEN,
  });
  const fetchedBody = (await fetched.json()) as { paused: boolean; paused_until: number | null };
  assert.equal(fetchedBody.paused, false);
  assert.equal(fetchedBody.paused_until, null);
});

both("timed pauses count towards the Cloudflare budget while open-ended pauses do not", async (backend) => {
  if (backend.name !== "d1") return;
  const env = envFor(backend);
  const pull = (index: number) => ({
    name: `Budget ${index}`,
    type: "pull",
    interval_seconds: 60,
    url: `https://example.invalid/${index}`,
  });
  const ids: string[] = [];
  for (let index = 0; index < 40; index += 1) {
    ids.push((await createMonitor(env, pull(index))).id as string);
  }
  // A timed pause still resumes by itself, so its place is not free.
  await call(env, "POST", `/api/v1/monitors/${ids[0]}/pause`, {
    token: ADMIN_TOKEN,
    body: { duration_seconds: 3600 },
  });
  const overTimed = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: pull(40),
  });
  assert.equal(overTimed.status, 400);
  assert.match(await overTimed.text(), /over_budget/);

  // An open-ended pause frees the place.
  await call(env, "POST", `/api/v1/monitors/${ids[0]}/pause`, { token: ADMIN_TOKEN });
  const extra = await createMonitor(env, pull(40));

  // Resuming all would put 41 pull monitors over the budget.
  const resumeAll = await call(env, "POST", "/api/v1/monitors/resume", { token: ADMIN_TOKEN });
  assert.equal(resumeAll.status, 400);
  assert.match(await resumeAll.text(), /over_budget/);

  // Removing the extra monitor lets resume-all succeed.
  await call(env, "DELETE", `/api/v1/monitors/${extra.id as string}`, { token: ADMIN_TOKEN });
  const resumed = await call(env, "POST", "/api/v1/monitors/resume", { token: ADMIN_TOKEN });
  assert.equal(resumed.status, 200);
});

test("changing a timed-paused monitor still counts it towards the budget [d1]", async () => {
  const env = envFor(d1);
  const pull = (name: string, interval: number) => ({
    name,
    type: "pull",
    interval_seconds: interval,
    url: `https://example.invalid/${name}`,
  });
  for (let index = 0; index < 39; index += 1) {
    await createMonitor(env, pull(`Active ${index}`, 60));
  }
  const slow = await createMonitor(env, pull("Slow", 120));
  await call(env, "POST", `/api/v1/monitors/${slow.id as string}/pause`, {
    token: ADMIN_TOKEN,
    body: { duration_seconds: 3600 },
  });
  // 39 + 0.5 (timed-paused) + 0.5 = 40 pull checks a minute.
  await createMonitor(env, pull("Second Slow", 120));
  // Speeding up the timed-paused monitor would make 40.5, even though it is paused.
  const faster = await call(env, "PATCH", `/api/v1/monitors/${slow.id as string}`, {
    token: ADMIN_TOKEN,
    body: { interval_seconds: 60 },
  });
  assert.equal(faster.status, 400);
  assert.match(await faster.text(), /over_budget/);
});

both("a timed pause cannot bring an open-ended pause back into the budget", async (backend) => {
  const env = envFor(backend);
  const cloudflare = backend.name === "d1";
  // Six pull monitors at 6 s (10 a minute each), seeded directly. Two are
  // paused open-ended, so 40 pull checks a minute are active.
  const ids: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    const row = await insertMonitor(backend.adapter, {
      name: `Fast ${index} - Example`,
      type: "pull",
      interval_seconds: 6,
      url: `https://example.invalid/${index}`,
      paused: index < 2 ? 1 : 0,
    });
    ids.push(row.id);
  }

  // Pause all for one second: the open-ended pauses stay open-ended.
  const all = await call(env, "POST", "/api/v1/monitors/pause", {
    token: ADMIN_TOKEN,
    body: { duration_seconds: 1 },
  });
  assert.equal(all.status, 200);
  for (const id of ids.slice(0, 2)) {
    const row = await getMonitor(backend.adapter, id);
    assert.equal(row.paused, 1);
    assert.equal(row.paused_until, null, "an open-ended pause stays open-ended");
  }
  // After the automatic resume only the four monitors that were running are back.
  await resumeDueMonitors(backend.adapter, Date.now() + 2000, { lastRunAt: null });
  let running = 0;
  for (const id of ids) running += (await getMonitor(backend.adapter, id)).paused === 0 ? 1 : 0;
  assert.equal(running, 4);

  // Turning one open-ended pause into a timed one runs the budget check.
  const timed = await call(env, "POST", `/api/v1/monitors/${ids[0]}/pause`, {
    token: ADMIN_TOKEN,
    body: { duration_seconds: 60 },
  });
  if (cloudflare) {
    assert.equal(timed.status, 400);
    assert.match(await timed.text(), /over_budget/);
    assert.equal((await getMonitor(backend.adapter, ids[0])).paused_until, null);
  } else {
    assert.equal(timed.status, 200, "Docker/Node has no budget");
    assert.notEqual((await getMonitor(backend.adapter, ids[0])).paused_until, null);
  }
  // Pausing it open-ended again needs no budget.
  const open = await call(env, "POST", `/api/v1/monitors/${ids[0]}/pause`, { token: ADMIN_TOKEN });
  assert.equal(open.status, 200);
});

both("changing the interval through the API moves the pending deadline", async (backend) => {
  const env = envFor(backend);
  const created = await createMonitor(env, { name: "Edit - Example", type: "push", interval_seconds: 60 });
  const id = created.id as string;
  const pushedAt = Date.now();
  await applyPush(backend.adapter, id, { status: "up", message: "ok", at: pushedAt }, { lastRunAt: null });
  const before = Date.now();
  const response = await call(env, "PATCH", `/api/v1/monitors/${id}`, {
    token: ADMIN_TOKEN,
    body: { interval_seconds: 3600, name: "Edited - Example" },
  });
  const after = Date.now();
  assert.equal(response.status, 200, await response.clone().text());
  const row = await getMonitor(backend.adapter, id);
  assert.equal(row.name, "Edited - Example");
  assert.equal(row.interval_seconds, 3600);
  const period = (3600 + row.grace_seconds) * 1000;
  assert.ok(row.deadline_at! >= before + period && row.deadline_at! <= after + period, String(row.deadline_at));
  // Past the old deadline (60 s + grace): still up.
  await evaluateMonitor(backend.adapter, id, pushedAt + (65 + row.grace_seconds) * 1000, { lastRunAt: null });
  assert.equal((await getMonitor(backend.adapter, id)).state, "up");
});

// ------------------------------------------------- scheduler's last run

async function withSchedulerLastRun(
  adapter: DbAdapter,
  lastRunAt: number,
  fn: () => Promise<void>,
  pending: { from: number; to: number } | null = null,
): Promise<void> {
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = ?, gap_from = ?, gap_to = ? WHERE id = 1")
    .bind(lastRunAt, pending?.from ?? null, pending?.to ?? null)
    .run();
  try {
    await fn();
  } finally {
    await adapter
      .prepare("UPDATE scheduler_state SET last_run_at = NULL, gap_from = NULL, gap_to = NULL WHERE id = 1")
      .run();
  }
}

both("admin edits and pauses after an outage use the scheduler's last run and raise no false down", async (backend) => {
  const env = envFor(backend);
  const now = Date.now();
  const lastRun = now - 590_000;
  const seed = {
    type: "push" as const,
    interval_seconds: 60,
    grace_seconds: 10,
    notify_type: "webhook" as const,
    notify_webhook_url: "https://hooks.example.invalid/hook",
    state: "up" as const,
    last_state: "up" as const,
    own_state: "up" as const,
    own_message: "ok",
    own_at: now - 600_000,
    evaluated_at: now - 600_000,
    deadline_at: now - 530_000,
    open_hour: now - 600_000 - ((now - 600_000) % 3_600_000),
  };
  const edited = await insertMonitor(backend.adapter, { ...seed, name: "Edited - Example" });
  const paused = await insertMonitor(backend.adapter, { ...seed, name: "Paused - Example" });

  await withSchedulerLastRun(backend.adapter, lastRun, async () => {
    // The deadline passed while Canary was not running: not a missed push.
    const patch = await call(env, "PATCH", `/api/v1/monitors/${edited.id}`, {
      token: ADMIN_TOKEN,
      body: { interval_seconds: 120 },
    });
    assert.equal(patch.status, 200, await patch.clone().text());
    const row = await getMonitor(backend.adapter, edited.id);
    assert.notEqual(row.state, "down");
    assert.equal((await getAlerts(backend.adapter, edited.id)).length, 0);
    assert.equal((await getEvents(backend.adapter, edited.id)).length, 0);

    const pause = await call(env, "POST", `/api/v1/monitors/${paused.id}/pause`, { token: ADMIN_TOKEN });
    assert.equal(pause.status, 200);
    assert.equal((await getAlerts(backend.adapter, paused.id)).length, 0);
    const pausedRow = await getMonitor(backend.adapter, paused.id);
    assert.equal(pausedRow.down_ms, 0);
  });

  // Without the last run the same edit would record a missed push: the
  // context really comes from the table.
  const control = await insertMonitor(backend.adapter, { ...seed, name: "Control - Example" });
  const patch = await call(env, "PATCH", `/api/v1/monitors/${control.id}`, {
    token: ADMIN_TOKEN,
    body: { interval_seconds: 120 },
  });
  assert.equal(patch.status, 200);
  assert.equal((await getMonitor(backend.adapter, control.id)).state, "down");
});

// ------------------------------------------------------------- end to end

both("end to end: create a push monitor, push with its token, read it back and see it publicly", async (backend) => {
  const env = envFor(backend);
  const created = await createMonitor(env, { name: "Nightly - Example", type: "push", interval_seconds: 3600 });
  const token = created.push_token as string;
  assert.equal(typeof token, "string");

  const push = await app.fetch(new Request(`${ORIGIN}/api/push/${token}?status=up&msg=OK&ping=12`), env);
  assert.equal(push.status, 200, await push.clone().text());

  const read = await call(env, "GET", `/api/v1/monitors/${created.id as string}`, { token: ADMIN_TOKEN });
  assert.equal(read.status, 200);
  const monitor = (await read.json()) as { state: string | null };
  assert.equal(monitor.state, "up");

  const off = await call(env, "GET", "/api/status");
  assert.equal(off.status, 404);
  const visible = await call(env, "PATCH", "/api/v1/settings", { token: ADMIN_TOKEN, body: { visibility: "details" } });
  assert.equal(visible.status, 200);
  const status = await call(env, "GET", "/api/status");
  assert.equal(status.status, 200);
  const body = (await status.json()) as { monitors: { name: string; state: string; message: string }[] };
  assert.deepEqual(
    body.monitors.map(({ name, state, message }) => ({ name, state, message })),
    [{ name: "Nightly - Example", state: "up", message: "OK" }],
  );
  assert.ok(!JSON.stringify(body).includes(token), "the push token is never public");
});

both("an edit after a gap the scheduler has not closed yet uses the open gap and raises no false down", async (backend) => {
  const env = envFor(backend);
  const now = Date.now();
  // The scheduler already ran again (last run 30 s ago), but recorded a gap
  // from 10 to 1 min ago that this monitor has not been evaluated through.
  const seed = {
    type: "push" as const,
    interval_seconds: 60,
    grace_seconds: 10,
    notify_type: "webhook" as const,
    notify_webhook_url: "https://hooks.example.invalid/hook",
    state: "up" as const,
    last_state: "up" as const,
    own_state: "up" as const,
    own_message: "ok",
    own_at: now - 660_000,
    evaluated_at: now - 660_000,
    deadline_at: now - 590_000,
    open_hour: now - 660_000 - ((now - 660_000) % 3_600_000),
  };
  const monitor = await insertMonitor(backend.adapter, { ...seed, name: "Gap - Example" });
  await withSchedulerLastRun(
    backend.adapter,
    now - 30_000,
    async () => {
      const patch = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, {
        token: ADMIN_TOKEN,
        body: { interval_seconds: 120 },
      });
      assert.equal(patch.status, 200, await patch.clone().text());
      assert.notEqual((await getMonitor(backend.adapter, monitor.id)).state, "down");
      assert.equal((await getAlerts(backend.adapter, monitor.id)).length, 0);
    },
    { from: now - 600_000, to: now - 60_000 },
  );
});

both("changing a pull monitor's check settings resets its failure count", async (backend) => {
  const env = envFor(backend);
  const monitor = await insertMonitor(backend.adapter, {
    name: "Failing - Example",
    type: "pull",
    url: "https://old.example.invalid/health",
    interval_seconds: 60,
    fail_count: 1,
  });
  // A rename keeps the count; a new URL starts again.
  await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { token: ADMIN_TOKEN, body: { name: "Renamed - Example" } });
  assert.equal((await getMonitor(backend.adapter, monitor.id)).fail_count, 1);
  const changed = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, {
    token: ADMIN_TOKEN,
    body: { url: "https://new.example.invalid/health" },
  });
  assert.equal(changed.status, 200, await changed.clone().text());
  assert.equal((await getMonitor(backend.adapter, monitor.id)).fail_count, 0);
  // Also through the interval path, which writes in one batch with the engine.
  await backend.adapter.prepare("UPDATE monitors SET fail_count = 1 WHERE id = ?").bind(monitor.id).run();
  await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, {
    token: ADMIN_TOKEN,
    body: { interval_seconds: 120, timeout_ms: 5000 },
  });
  assert.equal((await getMonitor(backend.adapter, monitor.id)).fail_count, 0);
});

both("a pull monitor that follows redirects counts as 4 checks in the Cloudflare budget", async (backend) => {
  const env = envFor(backend);
  const pull = (name: string, follow: boolean) => ({
    name,
    type: "pull",
    interval_seconds: 60,
    url: `https://example.invalid/${name}`,
    follow_redirects: follow,
  });
  // 9 redirecting monitors are 36 checks a minute; one more would be 40, a
  // tenth would be 40 + 4.
  for (let index = 0; index < 9; index += 1) await createMonitor(env, pull(`Redirect-${index}`, true));
  await createMonitor(env, pull("Plain-0", false));
  await createMonitor(env, pull("Plain-1", false));
  await createMonitor(env, pull("Plain-2", false));
  await createMonitor(env, pull("Plain-3", false));
  const over = await call(env, "POST", "/api/v1/monitors", { token: ADMIN_TOKEN, body: pull("Redirect-9", true) });
  if (backend.name === "d1") {
    assert.equal(over.status, 400);
    assert.match(await over.text(), /over_budget/);
  } else {
    assert.equal(over.status, 201, "Docker/Node has no budget");
  }
});

both("the API allows the scheduler's check timeout on each target", async (backend) => {
  const env = envFor(backend);
  const max = backend.name === "d1" ? 8000 : 30_000;
  await createMonitor(env, {
    name: "Slow - Example",
    type: "pull",
    interval_seconds: 60,
    url: "https://example.invalid/slow",
    timeout_ms: max,
  });
  const over = await call(env, "POST", "/api/v1/monitors", {
    token: ADMIN_TOKEN,
    body: { name: "Slower - Example", type: "pull", interval_seconds: 60, url: "https://example.invalid/slower", timeout_ms: max + 1 },
  });
  assert.equal(over.status, 400);
  assert.match(await over.text(), new RegExp(String(max)));
});

// -------------------------------------------------------------------- test alerts

const BOT_TOKEN = "123456:TEST-not-a-real-token-0000000000";

/** Send Telegram's API calls to the fake server for the length of `fn`. */
async function withFakeTelegram<T>(fake: FakeAlerts, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    return real(url.startsWith("https://api.telegram.org/") ? url.replace("https://api.telegram.org", fake.base) : input, init);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

both("a signed-in admin can send a test alert; it is rate limited and never shows the secret", async (backend) => {
  const fake = await startFakeAlerts();
  try {
    const env = envFor(backend);
    const signIn = await call(env, "POST", "/api/v1/session", { body: { token: ADMIN_TOKEN }, origin: ORIGIN });
    assert.equal(signIn.status, 200);
    const session = sessionFrom(signIn).value;
    const monitor = await createMonitor(env, {
      name: "Watchdog - Example",
      type: "push",
      interval_seconds: 60,
      notify_type: "telegram",
      notify_telegram_bot_token: BOT_TOKEN,
      notify_telegram_chat_id: "ok",
    });
    const path = `/api/v1/monitors/${String(monitor.id)}/test-alert`;
    // Unauthenticated, and a cookie without a matching Origin, are refused before anything is sent.
    assert.equal((await call(env, "POST", path)).status, 401);
    assert.equal((await call(env, "POST", path, { cookie: session })).status, 403);
    assert.equal(fake.requests.length, 0);

    // A test alert is no monitor change: the public snapshot is not marked for a rebuild.
    await backend.adapter
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('public_snapshot', '{\"dirty\":0}')")
      .run();
    const sent = await withFakeTelegram(fake, () => call(env, "POST", path, { cookie: session, origin: ORIGIN }));
    assert.equal(sent.status, 200);
    const snapshot = await backend.adapter.prepare("SELECT value FROM settings WHERE key = 'public_snapshot'").first<{ value: string }>();
    assert.equal(JSON.parse(snapshot?.value ?? "{}").dirty, 0);
    assert.deepEqual(await sent.json(), { ok: true });
    assert.equal(sent.headers.get("cache-control"), "no-store");
    assert.equal(fake.telegram().length, 1);
    assert.match(String(fake.telegram()[0].text), /Test alert from Canary/);

    const limited = await withFakeTelegram(fake, () => call(env, "POST", path, { cookie: session, origin: ORIGIN }));
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
    assert.equal(fake.telegram().length, 1, "a refused test sends nothing");

    // A failure names the error, not the token.
    const failing = await createMonitor(env, {
      name: "Failing",
      type: "push",
      interval_seconds: 60,
      notify_type: "telegram",
      notify_telegram_bot_token: BOT_TOKEN,
      notify_telegram_chat_id: "echo",
    });
    const failed = await withFakeTelegram(fake, () =>
      call(env, "POST", `/api/v1/monitors/${String(failing.id)}/test-alert`, { token: ADMIN_TOKEN }),
    );
    assert.equal(failed.status, 502);
    const text = await failed.text();
    assert.match(text, /delivery_failed/);
    assert.match(text, /\[secret\]/);
    assert.doesNotMatch(text, /TEST-not-a-real-token/);

    // No channel, and no monitor.
    const plain = await createMonitor(env, { name: "Plain", type: "push", interval_seconds: 60 });
    assert.equal((await call(env, "POST", `/api/v1/monitors/${String(plain.id)}/test-alert`, { token: ADMIN_TOKEN })).status, 409);
    assert.equal((await call(env, "POST", "/api/v1/monitors/nope/test-alert", { token: ADMIN_TOKEN })).status, 404);

  } finally {
    await fake.close();
  }
});

both("on Cloudflare a test webhook to a private address is refused without a request; on Docker it is sent", async (backend) => {
  const fake = await startFakeAlerts();
  try {
    const env = envFor(backend);
    const monitor = await createMonitor(env, {
      name: "Hook",
      type: "push",
      interval_seconds: 60,
      notify_type: "webhook",
      notify_webhook_url: "https://example.invalid/hook",
    });
    // Stored directly: the API itself refuses a private address on Cloudflare,
    // and an earlier version may have stored one.
    await backend.adapter
      .prepare("UPDATE monitors SET notify_webhook_url = ? WHERE id = ?")
      .bind(fake.url("/hook/ok?secret=hook-secret"), String(monitor.id))
      .run();
    const response = await call(env, "POST", `/api/v1/monitors/${String(monitor.id)}/test-alert`, { token: ADMIN_TOKEN });
    const text = await response.text();
    assert.doesNotMatch(text, /hook-secret|127\.0\.0\.1/);
    if (backend.name === "d1") {
      assert.equal(response.status, 502);
      assert.match(text, /webhook URL refused/);
      assert.equal(fake.requests.length, 0);
    } else {
      assert.equal(response.status, 200);
      assert.equal(fake.hooks()[0].event, "test");
    }
  } finally {
    await fake.close();
  }
});

both("the monitor answer shows the last given-up delivery, without secrets", async (backend) => {
  const env = envFor(backend);
  const monitor = await createMonitor(env, {
    name: "Hook",
    type: "push",
    interval_seconds: 60,
    notify_type: "webhook",
    notify_webhook_url: "https://example.invalid/hook?secret=hook-secret",
  });
  const id = String(monitor.id);
  assert.equal(monitor.alert_failure, null);
  await backend.adapter
    .prepare("INSERT INTO alert_status (monitor_id, failed_at, failed_alerts, error) VALUES (?, 1700000000000, 3, 'webhook answered HTTP 500')")
    .bind(id)
    .run();
  const one = (await (await call(env, "GET", `/api/v1/monitors/${id}`, { token: ADMIN_TOKEN })).json()) as Record<string, unknown>;
  assert.deepEqual(one.alert_failure, { at: 1700000000000, alerts: 3, error: "webhook answered HTTP 500" });
  const list = (await (await call(env, "GET", "/api/v1/monitors", { token: ADMIN_TOKEN })).json()) as { monitors: Record<string, unknown>[] };
  assert.deepEqual(list.monitors[0].alert_failure, one.alert_failure);
  assert.doesNotMatch(JSON.stringify([one, list]), /hook-secret/);
});

both("channel settings that delivery would always refuse are refused by the API", async (backend) => {
  const env = envFor(backend);
  const base = { name: "Channel", type: "push", interval_seconds: 60 };
  const refused = async (body: Record<string, unknown>, pattern: RegExp): Promise<void> => {
    const response = await call(env, "POST", "/api/v1/monitors", { token: ADMIN_TOKEN, body: { ...base, ...body } });
    const text = await response.text();
    assert.equal(response.status, 400, text);
    assert.match(text, pattern);
    assert.doesNotMatch(text, /hook-secret|TEST-not-a-real/);
  };
  await refused({ notify_type: "telegram", notify_telegram_bot_token: ` ${BOT_TOKEN}`, notify_telegram_chat_id: "1" }, /not a bot token/);
  await refused({ notify_type: "telegram", notify_telegram_bot_token: "123:abc/../getMe", notify_telegram_chat_id: "1" }, /not a bot token/);
  await refused({ notify_type: "telegram", notify_telegram_bot_token: BOT_TOKEN, notify_telegram_chat_id: "1", notify_telegram_thread_id: "general" }, /thread is not a number/);
  await refused({ notify_type: "webhook", notify_webhook_url: "https://user:hook-secret@example.invalid/hook" }, /credentials/);
  const local = { notify_type: "webhook", notify_webhook_url: "http://127.0.0.1:9/hook?secret=hook-secret" };
  if (backend.name === "d1") await refused(local, /private-network/);
  else await createMonitor(env, { ...base, name: "Local hook", ...local });
  // A valid channel is accepted, and an edit that breaks it is refused.
  const ok = await createMonitor(env, { ...base, notify_type: "telegram", notify_telegram_bot_token: BOT_TOKEN, notify_telegram_chat_id: "1" });
  const patch = await call(env, "PATCH", `/api/v1/monitors/${String(ok.id)}`, {
    token: ADMIN_TOKEN,
    body: { notify_telegram_bot_token: "not-a-token" },
  });
  assert.equal(patch.status, 400);
});

// ------------------------------------------------------------- backup mode

both("standby_for is a setting naming a push monitor, and null turns it off", async (backend) => {
  const env = envFor(backend);
  const main = await createMonitor(env, { name: "Home Canary - Example", type: "push", interval_seconds: 60, grace_seconds: 240 });
  const pull = await createMonitor(env, { name: "Site - Example", type: "pull", interval_seconds: 60, url: "https://example.com/" });
  const patch = (body: unknown) => call(env, "PATCH", "/api/v1/settings", { token: ADMIN_TOKEN, body });

  for (const bad of [pull.id, "no-such-monitor", 42, ""]) {
    const refused = await patch({ standby_for: bad });
    assert.equal(refused.status, 400, String(bad));
    assert.equal(((await refused.json()) as { error: string }).error, "invalid_request");
  }
  assert.equal((await patch({})).status, 400, "an empty change is refused");

  const set = await patch({ standby_for: main.id });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { visibility: "off", standby_for: main.id, public_refresh_seconds: 60, public_history_days: null, public_notice: null });
  // Changing the visibility keeps it, and both may change together.
  const both = await patch({ visibility: "status" });
  assert.deepEqual(await both.json(), { visibility: "status", standby_for: main.id, public_refresh_seconds: 60, public_history_days: null, public_notice: null });
  const read = await call(env, "GET", "/api/v1/settings", { token: ADMIN_TOKEN });
  assert.deepEqual(await read.json(), { visibility: "status", standby_for: main.id, public_refresh_seconds: 60, public_history_days: null, public_notice: null });

  const off = await patch({ standby_for: null, visibility: "off" });
  assert.deepEqual(await off.json(), { visibility: "off", standby_for: null, public_refresh_seconds: 60, public_history_days: null, public_notice: null });
  const row = await backend.adapter.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'standby_for'").first<{ n: number }>();
  assert.equal(row?.n, 0, "unset leaves no row");
});
