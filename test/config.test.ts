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
