import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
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
