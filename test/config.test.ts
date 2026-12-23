import assert from "node:assert/strict";
import { test } from "node:test";
import config from "../cloudflare.config.ts";

test("cloudflare config declares the scaffold targets", () => {
  const workerConfig = config.worker;
  assert.deepEqual(workerConfig.triggers, [
    { type: "scheduled", schedule: "* * * * *" },
  ]);
  assert.equal(workerConfig.assets?.notFoundHandling, "single-page-application");
  assert.deepEqual(workerConfig.assets?.runWorkerFirst, ["/api/*"]);
  assert.deepEqual(workerConfig.env.DB, { type: "d1", name: "canary" });
});
