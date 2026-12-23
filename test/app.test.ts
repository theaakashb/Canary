import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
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
    {} as Env,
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

test("node entrypoint keeps unknown api paths as 404", async () => {
  const nodeApp = createNodeApp(staticRoot);
  for (const path of ["/api/unknown", "/api/unknown/nested"]) {
    const response = await nodeApp.request(path);
    assert.equal(response.status, 404, path);
  }
});

test("node entrypoint exits cleanly on SIGTERM", async () => {
  const port = await freePort();
  const entry = join(import.meta.dirname, "..", "src", "node.ts");
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port) },
    stdio: "ignore",
  });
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
    const exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    child.kill("SIGTERM");
    const result = await Promise.race([exited, delay(5000).then(() => null)]);
    if (result === null) {
      child.kill("SIGKILL");
      assert.fail("server did not exit after SIGTERM");
    }
    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
});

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
