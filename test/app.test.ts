import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import worker from "../src/cloudflare.ts";
import { HEALTH_MAX_FUTURE_MS, HEALTH_MAX_TICK_AGE_MS, HEALTH_READ_TIMEOUT_MS, HEALTH_START_GRACE_MS } from "../src/api/health.ts";
import { applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter, type SqliteAdapter } from "../src/db/sqlite.ts";
import { createNodeApp } from "../src/node.ts";

let staticRoot: string;

before(async () => {
  staticRoot = await mkdtemp(join(tmpdir(), "canary-static-"));
  await writeFile(join(staticRoot, "index.html"), "<h1>Canary</h1>");
  await mkdir(join(staticRoot, "assets"), { recursive: true });
  await writeFile(join(staticRoot, "assets", "sql-wasm-test.wasm"), "\\0asm");
});

after(async () => {
  await rm(staticRoot, { recursive: true, force: true });
});

async function migrated(lastRunAt: number | null): Promise<SqliteAdapter> {
  const adapter = createSqliteAdapter(":memory:");
  await applyMigrations(adapter);
  await adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(lastRunAt).run();
  return adapter;
}

async function health(app: { request(path: string, init?: RequestInit, env?: unknown): Response | Promise<Response> }, env: unknown) {
  const response = await app.request("/api/health", {}, env);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return { status: response.status, body: await response.json() };
}

const OK = { status: 200, body: { status: "ok" } };
const UNAVAILABLE = { status: 503, body: { status: "unavailable" } };

test("health: ok while the last tick is at most 4 minutes old, and only says so", async () => {
  const nodeApp = createNodeApp(staticRoot);
  const now = Date.now();
  for (const [lastRunAt, expected] of [
    [now - 30_000, OK],
    [now - HEALTH_MAX_TICK_AGE_MS + 5_000, OK],
    [now - HEALTH_MAX_TICK_AGE_MS - 5_000, UNAVAILABLE],
    // A last tick slightly ahead (clock skew) is still fine; far ahead is not.
    [now + 30_000, OK],
    [now + HEALTH_MAX_FUTURE_MS - 5_000, OK],
    [now + HEALTH_MAX_FUTURE_MS + 5_000, UNAVAILABLE],
    [now + 3_600_000, UNAVAILABLE],
    [null, UNAVAILABLE],
  ] as const) {
    const db = await migrated(lastRunAt);
    // A process that started long ago, and a Worker, which has no start.
    for (const env of [{ DB: db, TARGET: "node", STARTED_AT: now - 3_600_000 }, { DB: db }]) {
      assert.deepEqual(await health(nodeApp, env), expected, `${lastRunAt} ${JSON.stringify(Object.keys(env))}`);
    }
    db.close();
  }
});

test("health: a Node process that just started is ok before its first tick, but not without a database or after a failed tick", async () => {
  const nodeApp = createNodeApp(staticRoot);
  const now = Date.now();
  for (const lastRunAt of [null, now - 3_600_000]) {
    const db = await migrated(lastRunAt);
    assert.deepEqual(await health(nodeApp, { DB: db, TARGET: "node", STARTED_AT: now - 10_000 }), OK);
    // Past its first minute without a tick: not ok.
    assert.deepEqual(await health(nodeApp, { DB: db, TARGET: "node", STARTED_AT: now - HEALTH_START_GRACE_MS - 5_000 }), UNAVAILABLE);
    // A tick that failed since the start: the grace does not apply.
    assert.deepEqual(
      await health(nodeApp, { DB: db, TARGET: "node", STARTED_AT: now - 10_000, TICK_FAILED_AT: now - 5_000 }),
      UNAVAILABLE,
    );
    // A failure before this start does not count against it.
    assert.deepEqual(
      await health(nodeApp, { DB: db, TARGET: "node", STARTED_AT: now - 10_000, TICK_FAILED_AT: now - 60_000 }),
      OK,
    );
    db.close();
  }
  assert.deepEqual(await health(nodeApp, { TARGET: "node", STARTED_AT: now }), UNAVAILABLE);
  assert.deepEqual(await health(nodeApp, undefined), UNAVAILABLE);
});

test("health: a database that fails or hangs is unavailable", async () => {
  const nodeApp = createNodeApp(staticRoot);
  const failing = {
    prepare: () => {
      throw new Error("D1_ERROR: daily limit exceeded");
    },
    batch: () => Promise.reject(new Error("no")),
  };
  assert.deepEqual(await health(nodeApp, { DB: failing, TARGET: "node", STARTED_AT: Date.now() }), UNAVAILABLE);
  const hanging = {
    prepare: () => ({ bind: () => hanging.prepare(), first: () => new Promise(() => undefined) }),
    batch: () => new Promise(() => undefined),
  };
  const started = Date.now();
  assert.deepEqual(await health(nodeApp, { DB: hanging }), UNAVAILABLE);
  assert.ok(Date.now() - started < HEALTH_READ_TIMEOUT_MS + 1_000);
});

test("cloudflare entrypoint serves the health route", async () => {
  const request = () => new Request("https://example.com/api/health") as Parameters<typeof worker.fetch>[0];
  const db = await migrated(Date.now() - 60_000);
  const response = await worker.fetch(request(), { ALLOWED_CLIENTS: "*", DB: db } as unknown as Env, {} as ExecutionContext);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
  db.close();
  // Without a database, or before the first tick: unavailable.
  const missing = await worker.fetch(request(), { ALLOWED_CLIENTS: "*" } as Env, {} as ExecutionContext);
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), { status: "unavailable" });
});

test("node entrypoint serves the SPA page", async () => {
  const nodeApp = createNodeApp(staticRoot);
  const response = await nodeApp.request("/");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "<h1>Canary</h1>");
});

test("node entrypoint serves the SPA page for deep links", async () => {
  const nodeApp = createNodeApp(staticRoot);
  const response = await nodeApp.request("/monitors/example");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "<h1>Canary</h1>");
});

test("node entrypoint serves the import WASM as application/wasm with the admin policy", async () => {
  const nodeApp = createNodeApp(staticRoot);
  const wasm = await nodeApp.request("/assets/sql-wasm-test.wasm");
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get("content-type"), "application/wasm");
  const page = await nodeApp.request("/import");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self' 'wasm-unsafe-eval'/);
});

test("node entrypoint keeps unknown api paths as 404", async () => {
  const nodeApp = createNodeApp(staticRoot);
  for (const path of ["/api/unknown", "/api/unknown/nested"]) {
    const response = await nodeApp.request(path);
    assert.equal(response.status, 404, path);
  }
});

test("node entrypoint exits cleanly on SIGTERM", async () => {
  await assertServerExitsOnSigterm(async () => undefined);
});

test("node entrypoint exits on SIGTERM with an unfinished request", async () => {
  await assertServerExitsOnSigterm(async (port) => {
    const socket = connect({ port, host: "127.0.0.1" });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    // Send only part of a request so the connection stays active and unfinished.
    socket.write("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    await delay(100);
    return socket;
  });
});

async function assertServerExitsOnSigterm(
  openConnection: (port: number) => Promise<{ destroy(): void } | undefined>,
): Promise<void> {
  const port = await freePort();
  const entry = join(import.meta.dirname, "..", "src", "node.ts");
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), DATABASE_PATH: join(staticRoot, `canary-${port}.db`) },
    stdio: "ignore",
  });
  let connection: { destroy(): void } | undefined;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 40 && !ready; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`);
        ready = response.ok;
      } catch {
        await delay(100);
      }
    }
    assert.ok(ready, "server did not start");
    connection = await openConnection(port);
    const exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    child.kill("SIGTERM");
    const result = await raceWithTimeout(exited, 5000);
    if (result === null) {
      child.kill("SIGKILL");
      assert.fail("server did not exit after SIGTERM");
    }
    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
  } finally {
    connection?.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
}

async function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(ms, null, { signal: controller.signal }).then(
        () => null,
        () => null,
      ),
    ]);
  } finally {
    controller.abort();
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        probe.close();
        reject(new Error("no port assigned"));
        return;
      }
      const { port } = address;
      probe.close(() => resolve(port));
    });
  });
}
