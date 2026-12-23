import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import {
  PUBLIC_FRESH_MS,
  PUBLIC_LOAD_TIMEOUT_MS,
  PUBLIC_MAX_STALENESS_MS,
  PUBLIC_SERVER_CACHE_MS,
  PublicStatusCache,
  resetPublicStatusCache,
  type PublicLoader,
  type PublicSnapshot,
} from "../src/api/public-cache.ts";
import { setVisibility } from "../src/api/settings.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import type { DbAdapter, DbStatement } from "../src/db/types.ts";
import {
  createD1Backend,
  createSqliteBackend,
  insertMonitor,
  recordingAdapter,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const T0 = 1_700_006_400_000;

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

function both(name: string, fn: (backend: TestBackend) => Promise<void>): void {
  test(`${name} [d1]`, async () => {
    await fn(d1);
  });
  test(`${name} [sqlite]`, async () => {
    await fn(sqlite);
  });
}

function envFor(backend: TestBackend, db: DbAdapter): ApiBindings {
  return { DB: db, ADMIN_TOKEN, TARGET: backend.name === "d1" ? "cloudflare" : "node" };
}

async function getStatus(env: ApiBindings, query = ""): Promise<Response> {
  return app.fetch(new Request(`https://canary.example/api/status${query}`), env);
}

async function seed(backend: TestBackend): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    const row = await insertMonitor(backend.adapter, { name: `Public ${index} - Example`, state: "up", up_ms: 1000 });
    await backend.adapter
      .prepare("INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms) VALUES (?, ?, ?, 0, 0)")
      .bind(row.id, T0 - 86_400_000, 5000)
      .run();
  }
}

function maxAge(response: Response): number {
  const match = /^public, max-age=(\d+)$/.exec(response.headers.get("cache-control") ?? "");
  assert.ok(match, response.headers.get("cache-control") ?? "no cache-control");
  return Number(match[1]);
}

both("repeated public status requests do not repeat the database reads", async (backend) => {
  await seed(backend);
  await setVisibility(backend.adapter, "details");
  const recorder = recordingAdapter(backend.adapter);
  const env = envFor(backend, recorder.adapter);

  const first = await getStatus(env);
  assert.equal(first.status, 200);
  const body = await first.text();
  const reads = recorder.readCount();
  assert.ok(reads > 0);
  // A changing query string is served the same cached payload.
  for (const query of ["", "?a=1", "?b=2", "?cache-bust=3", "?"]) {
    const again = await getStatus(env, query);
    assert.equal(again.status, 200);
    assert.equal(await again.text(), body);
    assert.ok(maxAge(again) <= 60);
  }
  assert.equal(recorder.readCount(), reads, "served from the cache");

  // The off answer is cached too.
  await call(env, "PATCH", "/api/v1/settings", { visibility: "off" });
  recorder.reset();
  for (let index = 0; index < 5; index += 1) {
    assert.equal((await getStatus(env, `?n=${index}`)).status, 404);
  }
  assert.equal(recorder.readCount(), 1, "one settings read for all five");
});

both("concurrent public status requests share one load on Node and not on Workers", async (backend) => {
  await seed(backend);
  await setVisibility(backend.adapter, "status");
  const recorder = recordingAdapter(backend.adapter);
  const nodeEnv: ApiBindings = { DB: recorder.adapter, ADMIN_TOKEN, TARGET: "node" };
  const responses = await Promise.all(Array.from({ length: 10 }, (_, index) => getStatus(nodeEnv, `?${index}`)));
  for (const response of responses) assert.equal(response.status, 200);
  // One load is the settings read, the monitors and the daily rollups.
  assert.equal(recorder.readCount(), 3);

  // On Workers a pending load is never awaited by another request: in a cold
  // isolate each concurrent request loads for itself.
  resetPublicStatusCache();
  recorder.reset();
  const workersEnv: ApiBindings = { DB: recorder.adapter, ADMIN_TOKEN, TARGET: "cloudflare" };
  const cold = await Promise.all(Array.from({ length: 4 }, () => getStatus(workersEnv)));
  for (const response of cold) assert.equal(response.status, 200);
  assert.equal(recorder.readCount(), 12);
  // Once a payload is cached, further requests read nothing.
  await getStatus(workersEnv);
  assert.equal(recorder.readCount(), 12);
});

both("a failed public status load is not cached", async (backend) => {
  await seed(backend);
  await setVisibility(backend.adapter, "status");
  let failures = 1;
  const flaky: DbAdapter = {
    prepare(query: string): DbStatement {
      if (query.includes("rollup_daily") && failures > 0) {
        failures -= 1;
        const statement: DbStatement = {
          bind: () => statement,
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
        return statement;
      }
      return backend.adapter.prepare(query);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const env = envFor(backend, flaky);
  const failed = await getStatus(env);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get("cache-control"), "no-store");
  const recovered = await getStatus(env);
  assert.equal(recovered.status, 200);
  assert.equal(((await recovered.json()) as { monitors: unknown[] }).monitors.length, 3);
});

async function call(env: ApiBindings, method: string, path: string, body: unknown): Promise<Response> {
  const response = await app.fetch(
    new Request(`https://canary.example${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );
  assert.equal(response.status, 200, await response.clone().text());
  return response;
}

both("a visibility change made elsewhere never serves an older, more detailed payload beyond 60 s", async (backend) => {
  await seed(backend);
  await setVisibility(backend.adapter, "details");
  let now = T0;
  // A cache in another isolate, which is not told about the change.
  const cache = new PublicStatusCache({ now: () => now });
  const share = { sharePending: backend.name === "sqlite" };

  const details = await cache.get(backend.adapter, share);
  assert.equal(details.visibility, "details");
  assert.equal(cache.cacheControl(details), "public, max-age=60");

  await setVisibility(backend.adapter, "status");
  now = T0 + PUBLIC_FRESH_MS - 1;
  const stale = await cache.get(backend.adapter, share);
  assert.equal(stale.visibility, "details", "still within the fresh time");
  const staleAge = now - stale.readAt;
  const staleMaxAge = Number(/max-age=(\d+)/.exec(cache.cacheControl(stale))![1]);
  assert.ok(staleAge + staleMaxAge * 1000 <= PUBLIC_MAX_STALENESS_MS, "server age plus max-age within 60 s");

  now = T0 + PUBLIC_FRESH_MS;
  const lowered = await cache.get(backend.adapter, share);
  assert.equal(lowered.visibility, "status");
  assert.deepEqual(Object.keys(lowered.payload!.monitors[0] as object).sort(), ["name", "state", "uptime"]);

  await setVisibility(backend.adapter, "off");
  now = T0 + 2 * PUBLIC_FRESH_MS;
  const off = await cache.get(backend.adapter, share);
  assert.equal(off.visibility, "off");
  assert.equal(off.payload, null);
});

both("changing visibility through the API takes effect at once in the same isolate", async (backend) => {
  await seed(backend);
  const env = envFor(backend, backend.adapter);
  await call(env, "PATCH", "/api/v1/settings", { visibility: "details" });
  const details = (await (await getStatus(env)).json()) as { visibility: string };
  assert.equal(details.visibility, "details");
  await call(env, "PATCH", "/api/v1/settings", { visibility: "status" });
  const status = (await (await getStatus(env)).json()) as { visibility: string };
  assert.equal(status.visibility, "status");
  await call(env, "PATCH", "/api/v1/settings", { visibility: "off" });
  assert.equal((await getStatus(env)).status, 404);
});

// ----------------------------------------------------- cache logic, no database

function deferredLoader(): {
  load: PublicLoader;
  calls(): number;
  resolve(index: number, visibility?: "status" | "details"): void;
} {
  const pending: ((value: Omit<PublicSnapshot, "readAt">) => void)[] = [];
  return {
    load: () =>
      new Promise((resolve) => {
        pending.push(resolve);
      }),
    calls: () => pending.length,
    resolve(index, visibility = "status") {
      pending[index]({ visibility, payload: { visibility, monitors: [] } });
    },
  };
}

const NO_DB = {} as DbAdapter;

test("on Workers a refresh is never shared, and the previous payload covers it within 30 s", async () => {
  let now = T0;
  const loader = deferredLoader();
  const cache = new PublicStatusCache({ load: loader.load, now: () => now });
  const workers = { sharePending: false };

  // A cold isolate: each request does its own load, none waits for another.
  const first = cache.get(NO_DB, workers);
  const second = cache.get(NO_DB, workers);
  assert.equal(loader.calls(), 2);
  loader.resolve(1);
  assert.equal((await second).visibility, "status", "the second request did not wait for the first");
  loader.resolve(0);
  await first;

  // Fresh: no load.
  now = T0 + PUBLIC_FRESH_MS - 1;
  await cache.get(NO_DB, workers);
  assert.equal(loader.calls(), 2);

  // Past the fresh time: one request refreshes; others meanwhile get the
  // previous payload instead of starting more loads.
  now = T0 + PUBLIC_FRESH_MS;
  const refresh = cache.get(NO_DB, workers);
  assert.equal(loader.calls(), 3);
  for (let index = 0; index < 5; index += 1) {
    const served = await cache.get(NO_DB, workers);
    assert.equal(served.readAt, T0);
  }
  assert.equal(loader.calls(), 3);

  // Never older than 30 s, even while the refresh is still running.
  now = T0 + PUBLIC_SERVER_CACHE_MS;
  const ownLoad = cache.get(NO_DB, workers);
  assert.equal(loader.calls(), 4);
  loader.resolve(3, "details");
  assert.equal((await ownLoad).readAt, now);
  loader.resolve(2);
  assert.equal((await refresh).readAt, T0 + PUBLIC_FRESH_MS);
  // The older refresh finishing late does not replace the newer payload.
  assert.equal((await cache.get(NO_DB, workers)).visibility, "details");
});

test("on Workers a refresh left hanging stops holding other requests back after its timeout", async () => {
  let now = T0;
  const loader = deferredLoader();
  const cache = new PublicStatusCache({ load: loader.load, now: () => now });
  const workers = { sharePending: false };
  const first = cache.get(NO_DB, workers);
  loader.resolve(0);
  await first;
  now = T0 + PUBLIC_FRESH_MS;
  void cache.get(NO_DB, workers); // never settles, like a cancelled request
  assert.equal(loader.calls(), 2);
  now = T0 + PUBLIC_FRESH_MS + PUBLIC_LOAD_TIMEOUT_MS - 1;
  await cache.get(NO_DB, workers);
  assert.equal(loader.calls(), 2, "the previous payload covers the refresh");
  now = T0 + PUBLIC_FRESH_MS + PUBLIC_LOAD_TIMEOUT_MS;
  void cache.get(NO_DB, workers);
  assert.equal(loader.calls(), 3, "after the timeout a request loads again");
});

test("on Node concurrent requests share one in-flight load, and a reset starts a new one", async () => {
  const now = T0;
  const loader = deferredLoader();
  const cache = new PublicStatusCache({ load: loader.load, now: () => now });
  const node = { sharePending: true };
  const requests = [cache.get(NO_DB, node), cache.get(NO_DB, node), cache.get(NO_DB, node)];
  assert.equal(loader.calls(), 1);

  // A settings change while the load is in flight: later requests do not join
  // the old load, and the old load does not fill the cache.
  cache.reset();
  const afterReset = cache.get(NO_DB, node);
  assert.equal(loader.calls(), 2);
  loader.resolve(1, "status");
  assert.equal((await afterReset).visibility, "status");
  // The load from before the change finishes last and must not replace it.
  loader.resolve(0, "details");
  for (const request of requests) assert.equal((await request).visibility, "details");
  assert.equal((await cache.get(NO_DB, node)).visibility, "status");
  assert.equal(loader.calls(), 2);
});

test("a failed load is never cached and the next request loads again", async () => {
  let calls = 0;
  const cache = new PublicStatusCache({
    now: () => T0,
    load: async () => {
      calls += 1;
      if (calls === 1) throw new Error("database unavailable");
      return { visibility: "status", payload: { visibility: "status", monitors: [] } };
    },
  });
  for (const sharePending of [true, false]) {
    calls = 0;
    cache.reset();
    await assert.rejects(cache.get(NO_DB, { sharePending }));
    assert.equal((await cache.get(NO_DB, { sharePending })).visibility, "status");
    assert.equal(calls, 2);
  }
});

test("max-age plus the payload's age stays within 60 s", () => {
  let now = T0;
  const cache = new PublicStatusCache({ now: () => now });
  const snapshot: PublicSnapshot = { visibility: "status", payload: null, readAt: T0 };
  for (const age of [0, 1, 999, 1000, 19_999, 29_999, 30_000, 59_999, 60_000, 90_000]) {
    now = T0 + age;
    const seconds = Number(/max-age=(\d+)/.exec(cache.cacheControl(snapshot))![1]);
    assert.ok(age + seconds * 1000 <= Math.max(PUBLIC_MAX_STALENESS_MS, age), `age ${age}`);
  }
  assert.equal(PUBLIC_MAX_STALENESS_MS, 60_000);
  assert.ok(PUBLIC_FRESH_MS < PUBLIC_SERVER_CACHE_MS && PUBLIC_SERVER_CACHE_MS <= PUBLIC_MAX_STALENESS_MS);
});
