import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import worker from "../src/cloudflare.ts";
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

test("health route responds with ok", async () => {
  const nodeApp = createNodeApp(staticRoot);
  const response = await nodeApp.request("/api/health");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("cloudflare entrypoint serves the health route", async () => {
  const response = await worker.fetch(
    new Request("https://example.com/api/health"),
    { ALLOWED_CLIENTS: "*" } as Env,
    {} as ExecutionContext,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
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
