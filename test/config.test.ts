import assert from "node:assert/strict";
import { test } from "node:test";
import config from "../cloudflare.config.ts";

test("cloudflare config declares the scaffold targets", () => {
  const workerConfig = config({ isPreview: false, mode: "production" }).worker;
  assert.deepEqual(workerConfig.triggers, [
    { type: "scheduled", schedule: "* * * * *" },
  ]);
  assert.equal(workerConfig.assets?.notFoundHandling, "single-page-application");
  assert.equal(workerConfig.assets?.runWorkerFirst, true);
  assert.deepEqual(workerConfig.env.DB, { type: "d1", name: "canary" });
  assert.deepEqual(workerConfig.env.ASSETS, { type: "assets" });
  assert.deepEqual(workerConfig.env.ALLOWED_CLIENTS, { type: "secret" });
  assert.deepEqual(workerConfig.env.ADMIN_TOKEN, { type: "secret" });
});

test("Worker Previews bind their own database, never production's", () => {
  const preview = config({ isPreview: true, mode: "production" }).worker;
  assert.deepEqual(preview.env.DB, { type: "d1", name: "canary-preview" });
  // cf previews deploy refuses Build Output with triggers.
  assert.deepEqual(preview.triggers, []);
  assert.deepEqual(preview.env.ALLOWED_CLIENTS, { type: "secret" });
});

test("HOME_ROUTES adds bindings to production and none to Previews; without it the config is as before", () => {
  const before = config({ isPreview: false, mode: "production" }).worker.env;
  assert.deepEqual(Object.keys(before), ["ASSETS", "DB", "ALLOWED_CLIENTS", "ADMIN_TOKEN"]);
  process.env.HOME_ROUTES = '[{"origin":"http://10.0.0.5","service":"a-1"},{"check":true,"service":"c-1"}]';
  try {
    assert.deepEqual(config({ isPreview: false, mode: "production" }).worker.env, {
      ...before,
      HOME_ROUTES: { type: "json", value: { "http://10.0.0.5": "HOME_ROUTE_1" } },
      HOME_ROUTE_1: { type: "vpc-service", id: "a-1" },
      HOME_CHECK: { type: "vpc-service", id: "c-1" },
    });
    const preview = config({ isPreview: true, mode: "production" }).worker.env;
    assert.deepEqual(Object.keys(preview), Object.keys(before));
    process.env.HOME_ROUTES = "[";
    assert.throws(() => config({ isPreview: false, mode: "production" }), /HOME_ROUTES is not valid JSON/);
  } finally {
    delete process.env.HOME_ROUTES;
  }
});

test("PLACEMENT_REGION places production and binds the Worker to itself; without it, and in Previews, nothing changes", () => {
  const production = () => config({ isPreview: false, mode: "production" }).worker;
  const preview = () => config({ isPreview: true, mode: "production" }).worker;
  const [before, previewBefore] = [production(), preview()];
  assert.ok(!("placement" in before));
  assert.ok(!("SELF" in before.env) && !("SELF_NAME" in before.env));
  try {
    process.env.PLACEMENT_REGION = " ";
    assert.deepEqual(production(), before);
    process.env.PLACEMENT_REGION = "aws:us-east-1";
    assert.deepEqual(production(), {
      ...before,
      placement: { region: "aws:us-east-1" },
      env: { ...before.env, SELF: { type: "worker", worker: before.name }, SELF_NAME: { type: "text", value: before.name } },
    });
    assert.deepEqual(preview(), previewBefore);
    process.env.PLACEMENT_REGION = "us-east-1";
    assert.throws(production, /PLACEMENT_REGION must be a cloud region such as/);
    assert.deepEqual(preview(), previewBefore);
  } finally {
    delete process.env.PLACEMENT_REGION;
  }
});
