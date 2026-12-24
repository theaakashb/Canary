import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { cloudflareGate } from "../src/access/cloudflare.ts";
import { nodeGatePolicy, withNodeGate } from "../src/access/node.ts";
import { app } from "../src/app.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import {
  VISIBILITY_CACHE_TTL_MS,
  VISIBILITY_ERROR_CACHE_TTL_MS,
  isPublicStatusVisible,
  resetVisibilityCache,
} from "../src/api/visibility.ts";
import { setVisibility } from "../src/api/settings.ts";
import worker from "../src/cloudflare.ts";
import type { DbAdapter, DbStatement } from "../src/db/types.ts";
import { createNodeApp } from "../src/node.ts";
import {
  createD1Backend,
  createSqliteBackend,
  insertMonitor,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const ALLOWED_CLIENT = "203.0.113.5";
const OUTSIDER = "198.51.100.7";

let d1: TestBackend;
let sqlite: TestBackend;
let staticRoot: string;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  staticRoot = await mkdtemp(join(tmpdir(), "canary-public-"));
  await writeFile(join(staticRoot, "index.html"), "<h1>Canary</h1>");
  // The public page's own files, except its stylesheet, to show that a missing
  // file answers 404 and never falls back to the admin page.
  await writeFile(join(staticRoot, "status.html"), "<html>public page</html>");
  await mkdir(join(staticRoot, "status", "fonts"), { recursive: true });
  await writeFile(join(staticRoot, "status", "app.js"), "/* public page script */");
  await writeFile(join(staticRoot, "status", "shared.js"), "/* shared script */");
  await writeFile(join(staticRoot, "status", "fonts", "Geist.woff2"), "wOF2");
  await mkdir(join(staticRoot, "assets"), { recursive: true });
  await writeFile(join(staticRoot, "assets", "index-abc123.js"), "/* hashed admin script */");
  await writeFile(join(staticRoot, "assets", "sql-wasm-abc123.wasm"), "\\0asm");
});

/** The page's built files, as the Cloudflare asset store would answer them: [body, type, etag]. */
const PUBLIC_ASSETS: Record<string, [string, string, string]> = {
  "/status": ["<html>public page</html>", "text/html; charset=utf-8", '"etag-status"'],
  "/status/app.js": ["/* public page script */", "text/javascript", '"etag-app"'],
  "/status/shared.js": ["/* shared script */", "text/javascript", '"etag-shared"'],
  "/status/fonts/Geist.woff2": ["wOF2", "font/woff2", '"etag-font"'],
  "/assets/index-abc123.js": ["/* hashed admin script */", "text/javascript", '"etag-admin"'],
  "/assets/sql-wasm-abc123.wasm": ["\\0asm", "application/octet-stream", '"etag-wasm"'],
  "/": ["<h1>Canary</h1>", "text/html; charset=utf-8", '"etag-index"'],
};

after(async () => {
  await d1.close();
  await sqlite.close();
  await rm(staticRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  resetVisibilityCache();
  resetPublicStatusCache();
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter.prepare("DELETE FROM settings").run();
  }
});

function both(name: string, fn: (backend: TestBackend) => Promise<void>): void {
  test(`${name} [d1]`, async () => {
    await fn(d1);
  });
  test(`${name} [sqlite]`, async () => {
    await fn(sqlite);
  });
}

/** Server cache age plus browser max-age stays within 60 s. */
function assertPublicCacheControl(response: Response): void {
  assert.match(response.headers.get("cache-control") ?? "", /^public, max-age=(59|60)$/);
}

function envFor(backend: TestBackend, overrides: Partial<ApiBindings> = {}): ApiBindings {
  return {
    DB: backend.adapter,
    ADMIN_TOKEN,
    TARGET: backend.name === "d1" ? "cloudflare" : "node",
    ...overrides,
  };
}

async function setVisibilityThroughApi(backend: TestBackend, visibility: string): Promise<void> {
  const response = await app.fetch(
    new Request("https://canary.example/api/v1/settings", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ visibility }),
    }),
    envFor(backend),
  );
  assert.equal(response.status, 200);
}

interface GateCaller {
  fetch(request: Request): Promise<Response>;
}

/** The Cloudflare entrypoint with an allowed list and a fake asset store. */
function cloudflareCaller(adapter: DbAdapter): GateCaller {
  const env = {
    ALLOWED_CLIENTS: ALLOWED_CLIENT,
    DB: adapter,
    ADMIN_TOKEN,
    ASSETS: {
      // Unknown paths fall back to the admin page, like single-page-application handling.
      // Like the real asset store, an If-None-Match that matches the ETag answers 304,
      // and the store sets its own Cache-Control, which the Worker replaces.
      fetch: async (request: Request) => {
        const [body, type, etag] = PUBLIC_ASSETS[new URL(request.url).pathname] ?? ["<h1>Canary</h1>", "text/html; charset=utf-8", '"etag-index"'];
        if (request.headers.get("If-None-Match") === etag) {
          return new Response(null, { status: 304, headers: { etag, "cache-control": "public, max-age=0, must-revalidate" } });
        }
        return new Response(body, { status: 200, headers: { "content-type": type, etag, "cache-control": "public, max-age=0, must-revalidate" } });
      },
    },
  } as unknown as Env;
  return {
    fetch: (request) =>
      worker.fetch(request as Parameters<typeof worker.fetch>[0], env, {} as ExecutionContext),
  };
}

function request(
  backend: TestBackend,
  path: string,
  options: { method?: string; as?: "outsider" | "allowed"; headers?: Record<string, string>; body?: string } = {},
): Request {
  const headers: Record<string, string> = { ...options.headers };
  const address = options.as === "allowed" ? ALLOWED_CLIENT : OUTSIDER;
  const base = backend.name === "d1" ? "https://canary.example" : "http://canary.example";
  if (backend.name === "d1") headers["CF-Connecting-IP"] = address;
  else headers["x-test-address"] = address;
  return new Request(`${base}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body,
  });
}

function nodeCallerForAddress(backend: TestBackend, adapter: DbAdapter): (request: Request) => Promise<Response> {
  const nodeApp = createNodeApp(staticRoot);
  const env = envFor(backend, { DB: adapter });
  const policy = {
    ...nodeGatePolicy({ ALLOWED_CLIENTS: ALLOWED_CLIENT }),
    publicStatusVisible: () => isPublicStatusVisible(adapter),
  };
  const gated = withNodeGate((req: Request) => nodeApp.fetch(req, env), policy);
  return (req: Request) => {
    const address = req.headers.get("x-test-address") ?? OUTSIDER;
    return gated(req, { incoming: { socket: { remoteAddress: address } } });
  };
}

async function callGate(
  backend: TestBackend,
  adapter: DbAdapter,
  path: string,
  options: Parameters<typeof request>[2] = {},
): Promise<Response> {
  const req = request(backend, path, options);
  if (backend.name === "d1") return cloudflareCaller(adapter).fetch(req);
  return nodeCallerForAddress(backend, adapter)(req);
}

both("public status paths pass the gate only while visible, and only as exact GET paths", async (backend) => {
  const adapter = backend.adapter;
  const publicPaths = [
    "/api/status",
    "/api/badge/some-id.svg",
    "/status",
    "/status/app.js",
    "/status/shared.js",
    "/status/app.css",
    "/status/fonts/Doto.woff2",
    "/status/fonts/Geist.woff2",
    "/status/fonts/GeistMono.woff2",
  ];

  // Default off: the gate applies as today and the response does not reveal the page.
  for (const path of publicPaths) {
    const response = await callGate(backend, adapter, path);
    assert.equal(response.status, 403, `off ${path}`);
    const body = await response.text();
    assert.match(body, /ALLOWED_CLIENTS/);
    assert.ok(!body.includes("public page"), `off ${path} revealed the page`);
  }
  const allowedOff = await callGate(backend, adapter, "/api/status", { as: "allowed" });
  assert.equal(allowedOff.status, 404, "allowed clients get the off endpoint as before");

  await setVisibilityThroughApi(backend, "status");

  // Outsiders get the endpoint and the page paths while visibility is not off.
  const status = await callGate(backend, adapter, "/api/status");
  assert.equal(status.status, 200);
  assertPublicCacheControl(status);
  const statusBody = (await status.json()) as Record<string, unknown>;
  assert.equal(typeof statusBody.updated_at, "number");
  delete statusBody.updated_at;
  assert.deepEqual(statusBody, { visibility: "status", refresh_seconds: 60, monitors: [] });
  // The page paths pass the gate and serve the public page's own files, with
  // the page headers, to outsiders and allowed clients alike.
  for (const [path, expected] of [
    ["/status", "public page"],
    ["/status/app.js", "public page script"],
    ["/status/shared.js", "shared script"],
    ["/status/fonts/Geist.woff2", "wOF2"],
  ]) {
    for (const as of ["outsider", "allowed"] as const) {
      const response = await callGate(backend, adapter, path, { as });
      assert.equal(response.status, 200, `visible ${as} ${path}`);
      assert.ok((await response.text()).includes(expected), `${as} ${path}`);
      assert.match(response.headers.get("content-security-policy") ?? "", /script-src 'self'/, `${as} ${path} policy`);
      assert.ok(!(response.headers.get("content-security-policy") ?? "").includes("wasm-unsafe-eval"), `${as} ${path} keeps the stricter public policy`);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    }
  }
  // A public page file that is missing answers 404 and never the admin page.
  for (const path of ["/status/app.css", "/status/fonts/Doto.woff2"]) {
    for (const as of ["outsider", "allowed"] as const) {
      const response = await callGate(backend, adapter, path, { as });
      assert.equal(response.status, 404, `missing ${as} ${path}`);
      const body = await response.text();
      assert.ok(!body.includes("<h1>Canary</h1>"), `${as} ${path} served the admin page`);
    }
  }
  // The status badge passes the gate for outsiders while visibility is on, by its exact shape only:
  // an unknown id gets the badge's own 404 (never a 403), to outsiders and allowed clients alike.
  for (const as of ["outsider", "allowed"] as const) {
    const response = await callGate(backend, adapter, "/api/badge/some-id.svg", { as });
    assert.equal(response.status, 404, `badge visible ${as}`);
    assert.equal(await response.text(), "Not Found", `badge visible ${as} body`);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  // The admin page is still served to allowed clients elsewhere.
  const adminPage = await callGate(backend, adapter, "/", { as: "allowed" });
  assert.equal(adminPage.status, 200);
  // With the page's security headers, on both targets.
  assert.match(adminPage.headers.get("content-security-policy") ?? "", /default-src 'self'.*frame-ancestors 'none'/);
  assert.match(adminPage.headers.get("content-security-policy") ?? "", /script-src 'self' 'wasm-unsafe-eval'/);
  assert.equal(adminPage.headers.get("x-content-type-options"), "nosniff");
  assert.equal(adminPage.headers.get("referrer-policy"), "no-referrer");
  const deepLink = await callGate(backend, adapter, "/monitors/some-id", { as: "allowed" });
  assert.equal(deepLink.status, 200);
  assert.match(await deepLink.text(), /<h1>Canary<\/h1>/);
  assert.match(deepLink.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  // The API keeps its own headers: no page policy, and no-store.
  const api = await callGate(backend, adapter, "/api/v1/monitors", { as: "allowed", headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  assert.equal(api.headers.get("cache-control"), "no-store");
  // Fixed file names are always revalidated; a hashed script may be kept for ever.
  for (const path of ["/", "/monitors/some-id", "/status", "/status/app.js", "/status/shared.js", "/status/fonts/Geist.woff2"]) {
    const response = await callGate(backend, adapter, path, { as: "allowed" });
    assert.equal(response.status, 200, `cache ${path}`);
    assert.equal(response.headers.get("cache-control"), "no-cache", `cache ${path}`);
  }
  const hashed = await callGate(backend, adapter, "/assets/index-abc123.js", { as: "allowed" });
  assert.equal(hashed.status, 200);
  assert.equal(hashed.headers.get("cache-control"), "public, max-age=31536000, immutable");
  // The import page's WASM is served by Canary itself as application/wasm on both targets.
  const wasm = await callGate(backend, adapter, "/assets/sql-wasm-abc123.wasm", { as: "allowed" });
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get("content-type"), "application/wasm");
  assert.equal(wasm.headers.get("cache-control"), "public, max-age=31536000, immutable");
  // The import page itself is an admin deep link with the admin policy.
  const importPage = await callGate(backend, adapter, "/import", { as: "allowed" });
  assert.equal(importPage.status, 200);
  assert.match(importPage.headers.get("content-security-policy") ?? "", /script-src 'self' 'wasm-unsafe-eval'/);
  // A hashed file that does not exist is a 404 and is never cached, not the admin page kept for a year.
  for (const path of ["/assets/index-missing.js", "/assets/other-12345678.css"]) {
    const missing = await callGate(backend, adapter, path, { as: "allowed" });
    assert.equal(missing.status, 404, `missing asset ${path}`);
    assert.equal(missing.headers.get("cache-control"), "no-store", `missing asset cache ${path}`);
    assert.ok(!(await missing.text()).includes("<h1>Canary</h1>"), `missing asset ${path} served the admin page`);
  }
  // On Cloudflare, a returning browser asks with If-None-Match and the asset
  // store answers 304: it passes with the same headers and access rules, for
  // every page and file the page loads.
  if (backend.name === "d1") {
    for (const path of ["/", "/status", "/status/app.js", "/status/shared.js", "/status/fonts/Geist.woff2", "/assets/index-abc123.js"]) {
      const first = await callGate(backend, adapter, path, { as: "allowed" });
      const etag = first.headers.get("etag");
      assert.ok(etag, `etag ${path}`);
      const again = await callGate(backend, adapter, path, { as: "allowed", headers: { "If-None-Match": etag } });
      assert.equal(again.status, 304, `304 ${path}`);
      assert.equal(await again.text(), "", `304 body ${path}`);
      assert.equal(again.headers.get("etag"), etag, `304 etag ${path}`);
      assert.match(again.headers.get("content-security-policy") ?? "", /default-src 'self'/, `304 policy ${path}`);
      assert.equal(again.headers.get("x-content-type-options"), "nosniff", `304 nosniff ${path}`);
      assert.equal(again.headers.get("cache-control"), path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache", `304 cache ${path}`);
    }
  }

  // Exact paths only: no trailing slash, prefix, encoding or case bypass.
  const bypasses = [
    "/status/",
    "/status/app.js/",
    "/status/app.css/",
    "/status/app.js/extra",
    "/status/fonts",
    "/status/fonts/",
    "/status/fonts/Doto-OFL.txt",
    "/status/fonts/doto.woff2",
    "/status/shared.css",
    "/status.html",
    "/index.html",
    "/api/badge/some-id.svg/",
    "/api/badge/some-id.SVG",
    "/api/badge/some-id.svg/extra",
    "/api/badge/some-id.png",
    "/api/badge/some-id",
    "/api/badge/",
    "/api/badge",
    "/api/badge/%73ome-id.svg",
    "/api/badge/some%2Did.svg",
    "/api/badge/some-id.svg%2F",
    "/api/badge/" + "a".repeat(65) + ".svg",
    "/api/status/",
    "/api/%73tatus",
    "/api/status%2F",
    "/api/statusx",
    "/statusx",
    "//status",
    "/STATUS",
    "/status/../api/v1/monitors",
    "/api/status/../api/v1/monitors",
    "/api/v1/monitors",
    "/api/v1/settings",
    "/api/v1/session",
    "/import",
    "/assets/sql-wasm-abc123.wasm",
    "/api/v1/maintenance-windows",
    "/api/v1/maintenance-windows/w1",
    "/api/v1/maintenance-windows/w1/end",
  ];
  for (const path of bypasses) {
    const response = await callGate(backend, adapter, path);
    assert.equal(response.status, 403, `bypass ${path}`);
  }
  for (const [method, path] of [
    ["POST", "/api/status"],
    ["DELETE", "/api/status"],
    ["POST", "/status"],
    ["HEAD", "/api/status"],
    ["POST", "/api/badge/some-id.svg"],
    ["HEAD", "/api/badge/some-id.svg"],
  ]) {
    const response = await callGate(backend, adapter, path, { method });
    assert.equal(response.status, 403, `${method} ${path}`);
  }

  // Everything else stays behind the gate for outsiders, including admin and sign-in.
  for (const [method, path] of [
    ["GET", "/api/v1/monitors"],
    ["POST", "/api/v1/monitors"],
    ["GET", "/api/v1/settings"],
    ["PATCH", "/api/v1/settings"],
    ["POST", "/api/v1/session"],
    ["GET", "/api/v1/maintenance-windows"],
    ["POST", "/api/v1/maintenance-windows"],
    ["GET", "/api/v1/maintenance-windows/w1"],
    ["PATCH", "/api/v1/maintenance-windows/w1"],
    ["DELETE", "/api/v1/maintenance-windows/w1"],
    ["POST", "/api/v1/maintenance-windows/w1/end"],
    ["GET", "/"],
  ] as [string, string][]) {
    const response = await callGate(backend, adapter, path, {
      method,
      body: method === "GET" ? undefined : "{}",
    });
    assert.equal(response.status, 403, `outsider ${method} ${path}`);
  }

  // Allowed clients reach the admin API and sign-in through the gate.
  const authHeaders = { authorization: `Bearer ${ADMIN_TOKEN}` };
  const listed = await callGate(backend, adapter, "/api/v1/monitors", {
    as: "allowed",
    headers: authHeaders,
  });
  assert.equal(listed.status, 200);
  const unauthenticated = await callGate(backend, adapter, "/api/v1/monitors", { as: "allowed" });
  assert.equal(unauthenticated.status, 401, "the gate passed and the token check refused");
  const signIn = await callGate(backend, adapter, "/api/v1/session", {
    as: "allowed",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: ADMIN_TOKEN }),
  });
  assert.equal(signIn.status, 200);

  // Turning visibility off closes the exemption again.
  await setVisibilityThroughApi(backend, "off");
  for (const path of publicPaths) {
    const response = await callGate(backend, adapter, path);
    assert.equal(response.status, 403, `off again ${path}`);
  }
  // A conditional request from a browser that is not allowed is refused too.
  const off304 = await callGate(backend, adapter, "/status/app.js", { headers: { "If-None-Match": '"etag-app"' } });
  assert.equal(off304.status, 403, "conditional outsider refused");
});

both("reading visibility failures refuse public paths and return 503 to allowed clients", async (backend) => {
  let settingsReads = 0;
  const failing: DbAdapter = {
    prepare(query: string): DbStatement {
      if (query.includes("settings")) {
        settingsReads += 1;
        const failingStatement: DbStatement = {
          bind: () => failingStatement,
          first: async () => {
            throw new Error("database unavailable");
          },
          all: async () => {
            throw new Error("database unavailable");
          },
          run: async () => {
            throw new Error("database unavailable");
          },
        };
        return failingStatement;
      }
      return backend.adapter.prepare(query);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  resetVisibilityCache();

  // Outsiders are refused by the gate, as if visibility were off.
  for (const path of ["/api/status", "/status", "/status/app.js"]) {
    const response = await callGate(backend, failing, path);
    assert.equal(response.status, 403, path);
  }
  // An allowed client reaches the endpoint, which refuses with 503 and no-store.
  const allowed = await callGate(backend, failing, "/api/status", { as: "allowed" });
  assert.equal(allowed.status, 503);
  assert.equal(allowed.headers.get("cache-control"), "no-store");
  assert.equal(((await allowed.json()) as { error: string }).error, "unavailable");

  // The failed visibility read is cached briefly, so hammering the path cannot
  // cause unbounded reads.
  resetVisibilityCache();
  settingsReads = 0;
  const t0 = 1_700_000_000_000;
  assert.equal(await isPublicStatusVisible(failing, t0), false);
  assert.equal(await isPublicStatusVisible(failing, t0 + 1), false);
  assert.equal(settingsReads, 1);
  assert.equal(await isPublicStatusVisible(failing, t0 + VISIBILITY_ERROR_CACHE_TTL_MS), false);
  assert.equal(settingsReads, 2);
  resetVisibilityCache();
});

both("the visibility cache bounds gate reads and expires within the documented cache time", async (backend) => {
  let settingsReads = 0;
  const counting: DbAdapter = {
    prepare(query: string): DbStatement {
      if (query.includes("settings")) settingsReads += 1;
      return backend.adapter.prepare(query);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  resetVisibilityCache();
  await setVisibility(backend.adapter, "status");

  const t0 = 1_700_000_000_000;
  assert.equal(await isPublicStatusVisible(counting, t0), true);
  assert.equal(settingsReads, 1);
  assert.equal(await isPublicStatusVisible(counting, t0 + 1), true);
  assert.equal(await isPublicStatusVisible(counting, t0 + VISIBILITY_CACHE_TTL_MS - 1), true);
  assert.equal(settingsReads, 1, "the cached value serves requests within its lifetime");

  await setVisibility(backend.adapter, "off");
  assert.equal(await isPublicStatusVisible(counting, t0 + VISIBILITY_CACHE_TTL_MS - 1), true);
  assert.equal(settingsReads, 1, "still the cached value just before expiry");
  assert.equal(await isPublicStatusVisible(counting, t0 + VISIBILITY_CACHE_TTL_MS), false);
  assert.equal(settingsReads, 2, "after the cache time the new value is read");
  assert.equal(VISIBILITY_CACHE_TTL_MS, 60_000);

  // A missing database refuses without reading anything.
  resetVisibilityCache();
  assert.equal(await isPublicStatusVisible(undefined, t0), false);
  assert.equal(settingsReads, 2);
  resetVisibilityCache();
});

both("with both routes mounted, push stays outside the gate and everything else inside", async (backend) => {
  const token = "gate-push-token-example";
  await insertMonitor(backend.adapter, { push_token: token });
  const push = await callGate(backend, backend.adapter, `/api/push/${token}?status=up&msg=OK`);
  assert.equal(push.status, 200, "an outsider can push");
  const bearer = await callGate(backend, backend.adapter, "/api/push", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(bearer.status, 200, "an outsider can push with a Bearer token");
  const bearerSlash = await callGate(backend, backend.adapter, "/api/push/", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(bearerSlash.status, 200, "an outsider can push with a Bearer token and one trailing slash");
  const trailingSlash = await callGate(backend, backend.adapter, `/api/push/${token}/?status=up&msg=OK`);
  assert.equal(trailingSlash.status, 200, "an outsider can push with one trailing slash after the token");
  for (const [method, path] of [
    ["GET", "/api/health"],
    ["GET", "/api/v1/monitors"],
    ["POST", "/api/v1/session"],
    ["GET", "/"],
    ["GET", "/api/PUSH/x"],
    ["GET", "/api/pushx"],
    ["GET", "/api/status"],
    ["GET", `/api/push/${token}//`],
    ["GET", `/api/push/${token}/extra`],
    ["GET", `/api/push/${token}/extra/`],
    ["POST", `/api/push/${token}/extra`],
    ["POST", "/api/push//"],
    ["GET", `/api/push/${token}%2Fextra`],
  ] as [string, string][]) {
    const response = await callGate(backend, backend.adapter, path, { method });
    assert.equal(response.status, 403, `outsider ${method} ${path}`);
  }
});

test("the Cloudflare gate refuses public paths when the visibility check throws or rejects", async () => {
  for (const publicStatusVisible of [
    (): Promise<boolean> => {
      throw new Error("database unavailable");
    },
    () => Promise.reject(new Error("database unavailable")),
  ]) {
    for (const path of ["/api/status", "/status", "/status/app.js", "/status/app.css", "/api/badge/some-id.svg"]) {
      const refused = await cloudflareGate(
        new Request(`https://canary.example${path}`, { headers: { "CF-Connecting-IP": OUTSIDER } }),
        ALLOWED_CLIENT,
        { publicStatusVisible },
      );
      assert.ok(refused !== null, path);
      assert.equal(refused.status, 403, path);
    }
  }
  // The same check that answers true lets an outsider through.
  const passed = await cloudflareGate(
    new Request("https://canary.example/api/status", { headers: { "CF-Connecting-IP": OUTSIDER } }),
    ALLOWED_CLIENT,
    { publicStatusVisible: async () => true },
  );
  assert.equal(passed, null);
});

test("a hung visibility read is refused within its time limit", async () => {
  const hung: DbAdapter = {
    prepare(): DbStatement {
      const statement: DbStatement = {
        bind: () => statement,
        first: () => new Promise(() => {}),
        all: () => new Promise(() => {}),
        run: () => new Promise(() => {}),
      };
      return statement;
    },
    batch: () => new Promise(() => {}),
  };
  resetVisibilityCache();
  const started = Date.now();
  assert.equal(await isPublicStatusVisible(hung, Date.now(), 50), false);
  assert.ok(Date.now() - started < 1000);
  // The failure is cached briefly like any failed read.
  assert.equal(await isPublicStatusVisible(hung, Date.now(), 50), false);
  assert.ok(Date.now() - started < 1000);
  resetVisibilityCache();
});
