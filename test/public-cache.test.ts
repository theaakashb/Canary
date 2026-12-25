import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import {
  PUBLIC_CLAIM_MS,
  PUBLIC_CLOCK_TOLERANCE_MS,
  PUBLIC_FAILURE_HOLD_MS,
  PUBLIC_MAX_STALENESS_MS,
  PUBLIC_MEMORY_MS,
  PUBLIC_REBUILD_AFTER_MS,
  PUBLIC_RECENT_MS,
  PublicStatusCache,
  publicMaxStalenessMs,
  publicRebuildAfterMs,
  PublicUnavailable,
  SNAPSHOT_KEY,
  markPublicSnapshotDirty,
  resetPublicStatusCache,
  type PublicAnswer,
  type StoredSnapshot,
} from "../src/api/public-cache.ts";
import { setPublicHistoryDaysStatement, setPublicRefreshSecondsStatement, setVisibility } from "../src/api/settings.ts";
import type { PublicRefreshSeconds } from "../src/public-refresh.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import type { DbAdapter, DbResult, DbStatement } from "../src/db/types.ts";
import { DAY_MS } from "../src/state/engine.ts";
import {
  createD1Backend,
  createSqliteBackend,
  insertMonitor,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
/** 2023-11-15 00:00 UTC. */
const MIDNIGHT = 1_700_006_400_000;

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

/**
 * Counts queries by kind and, on D1, the rows each one read (`rows_read`).
 * `first()` is served through `all()` so its rows are counted too.
 */
function meteredAdapter(adapter: DbAdapter): {
  adapter: DbAdapter;
  rowsRead(): number;
  queries(match: RegExp): number;
  rowsWritten(): number;
  reset(): void;
} {
  let rows = 0;
  let written = 0;
  const seen: string[] = [];
  const originals = new WeakMap<DbStatement, DbStatement>();
  const count = (sql: string, result: DbResult<unknown>): void => {
    seen.push(sql);
    rows += result.meta.rows_read ?? 0;
    written += result.meta.rows_written ?? 0;
  };
  const wrap = (sql: string, statement: DbStatement): DbStatement => {
    const wrapped: DbStatement = {
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: (async () => {
        const result = await statement.all();
        count(sql, result);
        return result.results[0] ?? null;
      }) as DbStatement["first"],
      all: async <T = Record<string, unknown>>() => {
        const result = await statement.all<T>();
        count(sql, result);
        return result;
      },
      run: async <T = Record<string, unknown>>() => {
        const result = await statement.run<T>();
        count(sql, result);
        return result;
      },
    };
    originals.set(wrapped, statement);
    return wrapped;
  };
  return {
    adapter: {
      prepare: (sql: string) => wrap(sql, adapter.prepare(sql)),
      async batch<T = unknown>(statements: DbStatement[]) {
        const results = await adapter.batch<T>(statements.map((s) => originals.get(s) ?? s));
        for (const result of results) count("batch", result);
        return results;
      },
    },
    rowsRead: () => rows,
    rowsWritten: () => written,
    queries: (match) => seen.filter((sql) => match.test(sql)).length,
    reset() {
      rows = 0;
      written = 0;
      seen.length = 0;
    },
  };
}

const HISTORY_QUERY = /FROM rollup_daily WHERE day </;
const WINDOW_HISTORY_QUERY = /COUNT\(\*\) AS days/;
const CURRENT_QUERY = /FROM monitors ORDER BY/;
const RECENT_QUERY = /AS monitor_id,/;
const CLAIM_QUERY = /json_set\(value, '\$\.claimed_at'|ON CONFLICT \(key\) DO NOTHING/;

async function seedLarge(backend: TestBackend, monitors: number, days: number): Promise<void> {
  for (let index = 0; index < monitors; index += 1) {
    await insertMonitor(backend.adapter, {
      name: `Public ${index} - Example`,
      state: "up",
      up_ms: 1000,
      created_at: MIDNIGHT + index,
    });
  }
  await backend.adapter
    .prepare(
      `INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms)
       SELECT m.id, ? - c.n * ?, 3_600_000, 0, 0
       FROM monitors m,
            (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?) SELECT n FROM c) c`.replace(
        "3_600_000",
        "3600000",
      ),
    )
    .bind(MIDNIGHT, DAY_MS, days)
    .run();
}

function envFor(backend: TestBackend, db: DbAdapter = backend.adapter): ApiBindings {
  return { DB: db, ADMIN_TOKEN, TARGET: backend.name === "d1" ? "cloudflare" : "node" };
}

async function getStatus(env: ApiBindings, query = ""): Promise<Response> {
  return app.fetch(new Request(`https://canary.example/api/status${query}`), env);
}

async function admin(env: ApiBindings, method: string, path: string, body?: unknown): Promise<Response> {
  const response = await app.fetch(
    new Request(`https://canary.example${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  return response;
}

async function stored(adapter: DbAdapter): Promise<StoredSnapshot | null> {
  const row = await adapter
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(SNAPSHOT_KEY)
    .first<{ value: string }>();
  return row === null ? null : (JSON.parse(row.value) as StoredSnapshot);
}

function names(answer: PublicAnswer): string[] {
  assert.equal(answer.kind, "ok");
  return (answer.payload.monitors as { name: string }[]).map((monitor) => monitor.name);
}

// ------------------------------------------------------------ the bound

both("a burst of 300 cold requests at 50 monitors and 400 days rebuilds once", async (backend) => {
  await seedLarge(backend, 50, 400);
  await setVisibility(backend.adapter, "details");
  const meter = meteredAdapter(backend.adapter);
  const now = MIDNIGHT + 12 * 3_600_000;

  // 300 concurrent requests, each in its own cold isolate, no snapshot yet.
  // The local emulator runs them one after another, so the time limits are
  // raised here; they are not what is measured.
  const burst = async (at: number): Promise<PromiseSettledResult<PublicAnswer>[]> =>
    Promise.allSettled(
      Array.from({ length: 300 }, () =>
        new PublicStatusCache({ now: () => at, dbTimeoutMs: 60_000, rebuildTimeoutMs: 60_000 }).get(meter.adapter, {
          sharePending: false,
        }),
      ),
    );
  const first = await burst(now);
  const served = first.filter((result) => result.status === "fulfilled").length;
  assert.ok(served >= 1);
  for (const result of first) {
    if (result.status === "rejected") {
      assert.ok(result.reason instanceof PublicUnavailable, String(result.reason));
    }
  }
  assert.equal(meter.queries(HISTORY_QUERY), 1, "the expensive aggregation ran once");
  assert.equal(meter.queries(CURRENT_QUERY), 1);
  const coldRows = meter.rowsRead();
  if (backend.name === "d1") {
    // 300 reads of 2 rows, at most 300 claim attempts, one history scan of
    // 20,000 rollups and one read of 50 monitors with 2 recent days each.
    assert.ok(coldRows <= 300 * 3 + 21_000, `cold burst read ${coldRows} rows`);
  }
  assert.equal((await stored(backend.adapter))?.monitors.length, 50);

  // The same burst after the snapshot went stale: no history scan, one rebuild,
  // and everyone else is served the old snapshot.
  meter.reset();
  const later = now + PUBLIC_REBUILD_AFTER_MS + 1000;
  const second = await burst(later);
  assert.equal(second.filter((result) => result.status === "fulfilled").length, 300);
  assert.equal(meter.queries(HISTORY_QUERY), 0);
  assert.equal(meter.queries(RECENT_QUERY), 0, "recent days are kept for 10 minutes");
  assert.equal(meter.queries(CURRENT_QUERY), 1);
  if (backend.name === "d1") {
    assert.ok(meter.rowsRead() <= 300 * 3 + 200, `stale burst read ${meter.rowsRead()} rows`);
    // One claim and one snapshot write (both single-row updates).
    assert.ok(meter.rowsWritten() <= 2, `stale burst wrote ${meter.rowsWritten()} rows`);
  }
});

both("steady traffic over many isolates stays inside 1 million rows read a day", async (backend) => {
  await seedLarge(backend, 50, 400);
  await setVisibility(backend.adapter, "status");
  const meter = meteredAdapter(backend.adapter);
  // 100,000 requests a day is one every 864 ms. Simulate one hour across
  // midnight, round-robin over 200 isolates, so the day change is included.
  const isolates = Array.from({ length: 200 }, () => {
    const clock = { now: 0 };
    return { clock, cache: new PublicStatusCache({ now: () => clock.now, dbTimeoutMs: 60_000, rebuildTimeoutMs: 60_000 }) };
  });
  const start = MIDNIGHT + DAY_MS - 30 * 60_000;
  const requests = Math.floor(3_600_000 / 864);
  let refused = 0;
  for (let index = 0; index < requests; index += 1) {
    const isolate = isolates[index % isolates.length];
    isolate.clock.now = start + index * 864;
    try {
      await isolate.cache.get(meter.adapter, { sharePending: false });
    } catch (error) {
      assert.ok(error instanceof PublicUnavailable);
      refused += 1;
    }
  }
  assert.equal(refused, 0, "with traffic the snapshot never got too old to serve");
  const rebuilds = meter.queries(CURRENT_QUERY);
  const historyScans = meter.queries(HISTORY_QUERY);
  assert.ok(rebuilds <= 3_600_000 / PUBLIC_REBUILD_AFTER_MS + 1, `${rebuilds} rebuilds in an hour`);
  assert.ok(historyScans <= 2, `${historyScans} history scans (first build and the day change)`);
  assert.ok(meter.queries(RECENT_QUERY) <= 3_600_000 / PUBLIC_RECENT_MS + 2);
  assert.ok(meter.queries(CLAIM_QUERY) <= 3_600_000 / PUBLIC_CLAIM_MS + 1);
  if (backend.name === "d1") {
    const rows = meter.rowsRead();
    // A day has 24 such hours, with the history scan at most 5 times a day
    // (day change plus every 6 h), not 24.
    const historyRows = 20_000 + 2_000;
    const perDay = (rows - historyScans * historyRows) * 24 + 5 * historyRows;
    assert.ok(perDay <= 1_000_000, `about ${perDay} rows a day (${rows} in the hour)`);
    // The history's own write happens with each history scan, at most 5 a day.
    const writtenPerDay = (meter.rowsWritten() - historyScans) * 24 + 5;
    assert.ok(writtenPerDay <= 5_765 + 48, `about ${writtenPerDay} rows written a day`);
  }
});

// ------------------------------------------------------------ freshness

both("states and visibility are never served more than 60 s old", async (backend) => {
  await seedLarge(backend, 2, 3);
  await setVisibility(backend.adapter, "details");
  let now = MIDNIGHT + 3_600_000;
  const a = new PublicStatusCache({ now: () => now });
  const b = new PublicStatusCache({ now: () => now });
  const share = { sharePending: backend.name === "sqlite" };

  const first = await a.get(backend.adapter, share);
  assert.equal(first.kind, "ok");
  assert.equal(a.cacheControl(first), "public, max-age=60");

  // Lowering the level without the API (as another process would): the
  // detailed answer may be served only while its age plus max-age stays
  // within 60 s, and the next rebuild carries the new level.
  await setVisibility(backend.adapter, "status");
  now += PUBLIC_REBUILD_AFTER_MS - 1;
  const stillDetailed = await a.get(backend.adapter, share);
  const detailedAge = now - stillDetailed.builtAt;
  assert.ok(detailedAge + Number(/max-age=(\d+)/.exec(a.cacheControl(stillDetailed))![1]) * 1000 <= PUBLIC_MAX_STALENESS_MS);
  now += 1;
  const lowered = await a.get(backend.adapter, share);
  assert.equal(lowered.kind, "ok");
  if (lowered.kind === "ok") {
    assert.equal(lowered.payload.visibility, "status");
    assert.deepEqual(Object.keys(lowered.payload.monitors[0] as object).sort(), [
      "maintenance",
      "name",
      "state",
      "uptime",
    ]);
  }

  // A state change is in the next rebuild; a served snapshot plus its max-age
  // never passes 60 s.
  const base = now;
  await backend.adapter.prepare("UPDATE monitors SET state = 'down'").run();
  for (const step of [5_000, 10_000, 14_000, 20_000, PUBLIC_REBUILD_AFTER_MS - 1]) {
    now = base + step;
    const answer = await b.get(backend.adapter, share);
    assert.equal(answer.kind, "ok");
    const maxAge = Number(/max-age=(\d+)/.exec(b.cacheControl(answer))![1]);
    assert.ok(now - answer.builtAt + maxAge * 1000 <= PUBLIC_MAX_STALENESS_MS, `step ${step}`);
  }
  now = base + PUBLIC_REBUILD_AFTER_MS;
  const rebuilt = await b.get(backend.adapter, share);
  assert.equal(rebuilt.kind === "ok" && (rebuilt.payload.monitors[0] as { state: string }).state, "down");

  // Turning visibility off without the API: nothing is served once the
  // snapshot is rebuilt, within 60 s in all.
  await setVisibility(backend.adapter, "off");
  now += PUBLIC_REBUILD_AFTER_MS;
  assert.equal((await a.get(backend.adapter, share)).kind, "off");
  now += PUBLIC_MEMORY_MS;
  assert.equal((await b.get(backend.adapter, share)).kind, "off");
});

both("a request that loses the claim on a too-old snapshot is refused, not served stale", async (backend) => {
  await seedLarge(backend, 1, 1);
  await setVisibility(backend.adapter, "status");
  const now = MIDNIGHT;
  await new PublicStatusCache({ now: () => now }).get(backend.adapter, { sharePending: false });
  // Another isolate claims at +61 s and has not finished.
  const later = now + PUBLIC_MAX_STALENESS_MS + 1000;
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.claimed_at', ?) WHERE key = ?")
    .bind(later, SNAPSHOT_KEY)
    .run();
  await assert.rejects(
    new PublicStatusCache({ now: () => later + 1 }).get(backend.adapter, { sharePending: false }),
    (error: unknown) => error instanceof PublicUnavailable && error.retryAfterSeconds > 0,
  );
  // Once the claim has run out, the next request rebuilds.
  const answer = await new PublicStatusCache({ now: () => later + PUBLIC_CLAIM_MS }).get(backend.adapter, {
    sharePending: false,
  });
  assert.equal(answer.kind, "ok");
});

// ------------------------------------------------------------ endpoint

both("repeated requests in one isolate read nothing more, whatever the query string", async (backend) => {
  await seedLarge(backend, 3, 3);
  await setVisibility(backend.adapter, "details");
  const meter = meteredAdapter(backend.adapter);
  const env = envFor(backend, meter.adapter);
  const first = await getStatus(env);
  assert.equal(first.status, 200);
  const body = await first.text();
  const queries = meter.queries(/./);
  for (const query of ["", "?a=1", "?cache-bust=3", "?"]) {
    const again = await getStatus(env, query);
    assert.equal(again.status, 200);
    assert.equal(await again.text(), body);
  }
  assert.equal(meter.queries(/./), queries, "served from the isolate's copy");
});

both("concurrent requests share one read on Node and each read for itself on Workers", async (backend) => {
  await seedLarge(backend, 3, 3);
  await setVisibility(backend.adapter, "status");
  await getStatus(envFor(backend)); // build the stored snapshot
  for (const [target, expected] of [
    ["node", 1],
    ["cloudflare", 10],
  ] as const) {
    resetPublicStatusCache();
    const meter = meteredAdapter(backend.adapter);
    const env: ApiBindings = { DB: meter.adapter, ADMIN_TOKEN, TARGET: target };
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => getStatus(env, `?${i}`)));
    for (const response of responses) assert.equal(response.status, 200);
    assert.equal(meter.queries(/SELECT value FROM settings WHERE key = \?/), expected, target);
  }
});

both("monitor changes through the admin API show on the next public request", async (backend) => {
  const env = envFor(backend);
  await admin(env, "PATCH", "/api/v1/settings", { visibility: "status" });
  const created = (await (
    await admin(env, "POST", "/api/v1/monitors", { name: "First - Example", type: "push", interval_seconds: 60 })
  ).json()) as { id: string };
  const first = (await (await getStatus(env)).json()) as { monitors: { name: string }[] };
  assert.deepEqual(first.monitors.map((m) => m.name), ["First - Example"]);

  await admin(env, "POST", "/api/v1/monitors", { name: "Second - Example", type: "push", interval_seconds: 60 });
  const second = (await (await getStatus(env)).json()) as { monitors: { name: string }[] };
  assert.deepEqual(second.monitors.map((m) => m.name), ["First - Example", "Second - Example"]);

  await admin(env, "PATCH", `/api/v1/monitors/${created.id}`, { name: "Renamed - Example" });
  const renamed = (await (await getStatus(env)).json()) as { monitors: { name: string }[] };
  assert.deepEqual(renamed.monitors.map((m) => m.name), ["Renamed - Example", "Second - Example"]);

  await admin(env, "DELETE", `/api/v1/monitors/${created.id}`);
  const deleted = (await (await getStatus(env)).json()) as { monitors: { name: string }[] };
  assert.deepEqual(deleted.monitors.map((m) => m.name), ["Second - Example"]);
});

both("visibility changes through the API take effect at once in the same isolate", async (backend) => {
  await seedLarge(backend, 1, 1);
  const env = envFor(backend);
  await admin(env, "PATCH", "/api/v1/settings", { visibility: "details" });
  assert.equal(((await (await getStatus(env)).json()) as { visibility: string }).visibility, "details");
  await admin(env, "PATCH", "/api/v1/settings", { visibility: "status" });
  assert.equal(((await (await getStatus(env)).json()) as { visibility: string }).visibility, "status");
  await admin(env, "PATCH", "/api/v1/settings", { visibility: "off" });
  assert.equal((await getStatus(env)).status, 404);
});

both("a failed read is not cached, holds the isolate back briefly, then recovers", async (backend) => {
  await seedLarge(backend, 2, 2);
  await setVisibility(backend.adapter, "status");
  let failing = true;
  let reads = 0;
  const flaky: DbAdapter = {
    prepare(query: string): DbStatement {
      if (query.includes("FROM monitors ORDER BY")) {
        reads += 1;
        if (failing) {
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
      }
      return backend.adapter.prepare(query);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  let now = MIDNIGHT;
  const cache = new PublicStatusCache({ now: () => now });
  await assert.rejects(cache.get(flaky, { sharePending: false }), PublicUnavailable);
  // Held back: no further reads for the hold time.
  for (let i = 0; i < 100; i += 1) {
    await assert.rejects(cache.get(flaky, { sharePending: false }), PublicUnavailable);
  }
  assert.equal(reads, 1);
  failing = false;
  now += PUBLIC_FAILURE_HOLD_MS + PUBLIC_CLAIM_MS;
  const recovered = await cache.get(flaky, { sharePending: false });
  assert.deepEqual(names(recovered), ["Public 0 - Example", "Public 1 - Example"]);

  // Through the endpoint: 503 no-store with Retry-After.
  failing = true;
  resetPublicStatusCache();
  await flaky.prepare("UPDATE settings SET value = json_set(value, '$.dirty', 1, '$.claimed_at', 0) WHERE key = ?")
    .bind(SNAPSHOT_KEY)
    .run();
  const refused = await getStatus(envFor(backend, flaky));
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.get("cache-control"), "no-store");
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
});

test("a hung database is refused within the time limit", async () => {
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
  const cache = new PublicStatusCache({ dbTimeoutMs: 50 });
  const started = Date.now();
  await assert.rejects(cache.get(hung, { sharePending: false }), PublicUnavailable);
  assert.ok(Date.now() - started < 1000);
});

// ------------------------------------------------- rebuilds that stop partway

/**
 * An adapter whose first query matching `match` never settles, like a request cancelled mid-rebuild.
 * `stop` can end it another way: `failNow` ends it at once, so a test does not wait for a time limit.
 */
function stoppingAdapter(adapter: DbAdapter, match: RegExp, stop = () => new Promise<never>(() => {})): DbAdapter {
  let stopped = false;
  return {
    prepare(query: string): DbStatement {
      if (!stopped && match.test(query)) {
        stopped = true;
        const statement: DbStatement = {
          bind: () => statement,
          first: stop,
          all: stop,
          run: stop,
        };
        return statement;
      }
      return adapter.prepare(query);
    },
    batch: (statements) => adapter.batch(statements),
  };
}

const failNow = () => Promise.reject(new Error("stopped"));

both("a rebuild that stops after the history scan keeps the history, so the next claim does not scan again", async (backend) => {
  await seedLarge(backend, 3, 30);
  await setVisibility(backend.adapter, "status");
  const now = MIDNIGHT + 12 * 3_600_000;
  // Fails at once rather than by a time limit, so a slow machine cannot end the rebuild before the history is stored.
  const stops = stoppingAdapter(backend.adapter, CURRENT_QUERY, failNow);
  await assert.rejects(new PublicStatusCache({ now: () => now }).get(stops, { sharePending: false }), PublicUnavailable);
  const partial = await stored(backend.adapter);
  assert.equal(partial?.built_at, 0, "no snapshot was written");
  assert.ok((partial?.history_built_at ?? 0) > 0, "the history was stored on its own");

  // Within the claim, others are refused; after it, one rebuild without a history scan.
  await assert.rejects(
    new PublicStatusCache({ now: () => now + 1000 }).get(backend.adapter, { sharePending: false }),
    PublicUnavailable,
  );
  const meter = meteredAdapter(backend.adapter);
  const answer = await new PublicStatusCache({ now: () => now + PUBLIC_CLAIM_MS }).get(meter.adapter, {
    sharePending: false,
  });
  assert.equal(answer.kind, "ok");
  assert.equal(meter.queries(HISTORY_QUERY), 0);
  assert.equal(meter.queries(CURRENT_QUERY), 1);
});

both("a rebuild that stops right after its claim is taken over once the claim runs out", async (backend) => {
  await seedLarge(backend, 2, 2);
  await setVisibility(backend.adapter, "status");
  const now = MIDNIGHT + 3_600_000;
  const stops = stoppingAdapter(backend.adapter, /WHERE key = 'visibility'/);
  // The first step of the rebuild never settles, so only the time limit ends it, however busy the machine.
  await assert.rejects(
    new PublicStatusCache({ now: () => now, rebuildTimeoutMs: 50 }).get(stops, { sharePending: false }),
    PublicUnavailable,
  );
  await assert.rejects(
    new PublicStatusCache({ now: () => now + PUBLIC_CLAIM_MS - 1 }).get(backend.adapter, { sharePending: false }),
    PublicUnavailable,
  );
  const answer = await new PublicStatusCache({ now: () => now + PUBLIC_CLAIM_MS }).get(backend.adapter, {
    sharePending: false,
  });
  assert.deepEqual(names(answer), ["Public 0 - Example", "Public 1 - Example"]);
});

both("a build that finishes late does not overwrite a newer snapshot", async (backend) => {
  await seedLarge(backend, 1, 1);
  await setVisibility(backend.adapter, "status");
  const T = MIDNIGHT + 3_600_000;
  let reachedWrite: () => void = () => {};
  const atWrite = new Promise<void>((resolve) => (reachedWrite = resolve));
  let releaseWrite: () => void = () => {};
  const held = new Promise<void>((resolve) => (releaseWrite = resolve));
  let heldOnce = false;
  const racing: DbAdapter = {
    prepare(query: string): DbStatement {
      const statement = backend.adapter.prepare(query);
      if (heldOnce || !/^UPDATE settings SET value = \?/.test(query)) return statement;
      heldOnce = true;
      const wrap = (inner: DbStatement): DbStatement => ({
        bind: (...values: unknown[]) => wrap(inner.bind(...values)),
        first: inner.first.bind(inner) as DbStatement["first"],
        all: inner.all.bind(inner) as DbStatement["all"],
        run: (async () => {
          reachedWrite();
          await held;
          return inner.run();
        }) as DbStatement["run"],
      });
      return wrap(statement);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const older = new PublicStatusCache({ now: () => T }).get(racing, { sharePending: false });
  await atWrite;
  // The monitor changes and the claim runs out; a newer build stores the new state.
  await backend.adapter.prepare("UPDATE monitors SET state = 'down'").run();
  const newer = await new PublicStatusCache({ now: () => T + PUBLIC_CLAIM_MS }).get(backend.adapter, {
    sharePending: false,
  });
  assert.equal(newer.kind === "ok" && (newer.payload.monitors[0] as { state: string }).state, "down");
  releaseWrite();
  await older;
  const row = await stored(backend.adapter);
  assert.equal(row?.built_at, T + PUBLIC_CLAIM_MS, "the newer snapshot is kept");
  assert.equal((row?.monitors[0] as { state: string } | undefined)?.state, "down", "the late older build did not overwrite it");
});

both("the endpoint runs its read, claim and rebuild under the request's waitUntil", async (backend) => {
  await seedLarge(backend, 2, 2);
  await setVisibility(backend.adapter, "status");
  const kept: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => kept.push(promise), passThroughOnException() {} };
  const env: ApiBindings = { DB: backend.adapter, ADMIN_TOKEN, TARGET: "cloudflare" };
  // The visitor goes away: its response is never read.
  void app.fetch(new Request("https://canary.example/api/status"), env, ctx as unknown as ExecutionContext);
  assert.equal(kept.length, 1, "the work is handed to waitUntil()");
  await Promise.all(kept);
  assert.equal((await stored(backend.adapter))?.monitors.length, 2, "the snapshot is stored");
  // Node has no execution context and needs none.
  resetPublicStatusCache();
  assert.equal((await getStatus({ ...env, TARGET: "node" })).status, 200);
});

both("a rebuild that races a change to off cannot store the old level", async (backend) => {
  await seedLarge(backend, 2, 2);
  const env = envFor(backend);
  await admin(env, "PATCH", "/api/v1/settings", { visibility: "details" });
  // A rebuild that read `details` is held before its write while an admin
  // turns visibility off; its write must then be refused.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let reachedWrite: () => void = () => {};
  const atWrite = new Promise<void>((resolve) => (reachedWrite = resolve));
  const racing: DbAdapter = {
    prepare(query: string): DbStatement {
      const statement = backend.adapter.prepare(query);
      if (!/^UPDATE settings SET value = \?/.test(query)) return statement;
      const wrap = (inner: DbStatement): DbStatement => ({
        bind: (...values: unknown[]) => wrap(inner.bind(...values)),
        first: inner.first.bind(inner) as DbStatement["first"],
        all: inner.all.bind(inner) as DbStatement["all"],
        run: (async () => {
          reachedWrite();
          await held;
          return inner.run();
        }) as DbStatement["run"],
      });
      return wrap(statement);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const building = new PublicStatusCache().get(racing, { sharePending: false });
  await atWrite;
  await admin(env, "PATCH", "/api/v1/settings", { visibility: "off" });
  release();
  await building;
  const row = await stored(backend.adapter);
  assert.equal(row?.visibility, "off", "the racing write did not restore details");
  assert.equal(row?.dirty, 1);
  resetPublicStatusCache();
  assert.equal((await getStatus(env)).status, 404);
});

both("a snapshot or claim dated in the future, after the clock was set back, is not served or honoured", async (backend) => {
  await seedLarge(backend, 1, 1);
  await setVisibility(backend.adapter, "status");
  const ahead = MIDNIGHT + 3_600_000;
  await new PublicStatusCache({ now: () => ahead }).get(backend.adapter, { sharePending: false });
  await backend.adapter.prepare("UPDATE monitors SET state = 'down'").run();
  // The clock is corrected one hour back.
  const meter = meteredAdapter(backend.adapter);
  const answer = await new PublicStatusCache({ now: () => MIDNIGHT }).get(meter.adapter, { sharePending: false });
  assert.equal(meter.queries(CURRENT_QUERY), 1, "rebuilt at once");
  assert.equal(answer.kind === "ok" && (answer.payload.monitors[0] as { state: string }).state, "down");
  assert.equal(answer.builtAt, MIDNIGHT);
});

// ------------------------------------------------- overlapping requests

/** An adapter whose next snapshot read waits for `release()`, like a request far from the database. */
function slowReadAdapter(adapter: DbAdapter): { adapter: DbAdapter; release(): void; reading: Promise<void> } {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started: () => void = () => {};
  const reading = new Promise<void>((resolve) => (started = resolve));
  let held = false;
  return {
    adapter: {
      prepare(query: string): DbStatement {
        const statement = adapter.prepare(query);
        if (held || !/^SELECT value FROM settings WHERE key = \?$/.test(query)) return statement;
        held = true;
        const wrap = (inner: DbStatement): DbStatement => ({
          bind: (...values: unknown[]) => wrap(inner.bind(...values)),
          first: inner.first.bind(inner) as DbStatement["first"],
          run: inner.run.bind(inner) as DbStatement["run"],
          all: (async () => {
            started();
            await gate;
            return inner.all();
          }) as DbStatement["all"],
        });
        return wrap(statement);
      },
      batch: (statements) => adapter.batch(statements),
    },
    release: () => release(),
    reading,
  };
}

for (const withSnapshot of [false, true]) {
  both(`a request that started earlier and reads after another's claim does not claim again (${withSnapshot ? "stale snapshot" : "no snapshot"})`, async (backend) => {
    await seedLarge(backend, 3, 30);
    await setVisibility(backend.adapter, "status");
    const T = MIDNIGHT + 12 * 3_600_000;
    if (withSnapshot) {
      await new PublicStatusCache({ now: () => T - PUBLIC_REBUILD_AFTER_MS - 5_000 }).get(backend.adapter, {
        sharePending: false,
      });
    }
    const meter = meteredAdapter(backend.adapter);
    // X starts 50 ms before Y, but its read is slow and only returns after Y
    // has claimed (and, in the second step, finished).
    const slow = slowReadAdapter(meter.adapter);
    const x = new PublicStatusCache({ now: () => T - 50 }).get(slow.adapter, { sharePending: false });
    await slow.reading;
    // Y claims, and stops right after its claim: the claim is 50 ms ahead of X.
    const yHeld = stoppingAdapter(meter.adapter, CURRENT_QUERY, failNow);
    const y = new PublicStatusCache({ now: () => T }).get(yHeld, { sharePending: false });
    await assert.rejects(y, PublicUnavailable);
    slow.release();
    const xResult = await x.then(
      (answer) => answer.kind,
      (error: unknown) => (error instanceof PublicUnavailable ? "refused" : String(error)),
    );
    assert.equal(xResult, withSnapshot ? "ok" : "refused", "X served the old snapshot or was refused, without claiming");
    assert.equal(meter.queries(CLAIM_QUERY), 1, "one claim");
    assert.ok(meter.queries(HISTORY_QUERY) <= 1, "at most one history scan");

    // A finished snapshot 50 ms ahead of an earlier request is fresh for it.
    const finished = new PublicStatusCache({ now: () => T + PUBLIC_CLAIM_MS }).get(meter.adapter, { sharePending: false });
    assert.equal((await finished).kind, "ok");
    meter.reset();
    const earlier = await new PublicStatusCache({ now: () => T + PUBLIC_CLAIM_MS - 50 }).get(meter.adapter, {
      sharePending: false,
    });
    assert.equal(earlier.kind, "ok");
    assert.equal(meter.queries(CLAIM_QUERY), 0, "no claim for a snapshot built just after the request started");
    assert.equal(meter.queries(HISTORY_QUERY), 0);
  });
}

both("a clock set back by more than the tolerance recovers at the next request", async (backend) => {
  await seedLarge(backend, 1, 1);
  await setVisibility(backend.adapter, "status");
  const ahead = MIDNIGHT + 3_600_000;
  await new PublicStatusCache({ now: () => ahead }).get(backend.adapter, { sharePending: false });
  // Within the tolerance the dates count as now; just past it they are not trusted.
  const meter = meteredAdapter(backend.adapter);
  await new PublicStatusCache({ now: () => ahead - PUBLIC_CLOCK_TOLERANCE_MS }).get(meter.adapter, { sharePending: false });
  assert.equal(meter.queries(CLAIM_QUERY), 0);
  const back = await new PublicStatusCache({ now: () => ahead - PUBLIC_CLOCK_TOLERANCE_MS - 1 }).get(meter.adapter, {
    sharePending: false,
  });
  assert.equal(meter.queries(CLAIM_QUERY), 1, "the snapshot and its claim are not trusted and are rebuilt at once");
  assert.equal(back.builtAt, ahead - PUBLIC_CLOCK_TOLERANCE_MS - 1);
});

both("after midnight a stopped rebuild does not count yesterday twice", async (backend) => {
  // One hour down two days ago, one hour up yesterday (relative to the second day).
  const monitor = await insertMonitor(backend.adapter, { name: "Midnight - Example", state: "up" });
  const dayN = MIDNIGHT;
  await backend.adapter
    .prepare("INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms) VALUES (?, ?, 0, 0, 3600000), (?, ?, 3600000, 0, 0)")
    .bind(monitor.id, dayN - DAY_MS, monitor.id, dayN)
    .run();
  await setVisibility(backend.adapter, "status");
  const up = (answer: PublicAnswer): number =>
    answer.kind === "ok" ? (answer.payload.monitors[0] as { uptime: { up: number } }).uptime.up : -1;

  // 23:55 on day N: both days are recent.
  const before = MIDNIGHT + DAY_MS - 5 * 60_000;
  assert.equal(up(await new PublicStatusCache({ now: () => before }).get(backend.adapter, { sharePending: false })), 0.5);
  // 00:01 on day N+1: the day N-1 moves into the history, and that rebuild stops
  // before its snapshot write.
  const after = MIDNIGHT + DAY_MS + 60_000;
  await assert.rejects(
    new PublicStatusCache({ now: () => after }).get(
      stoppingAdapter(backend.adapter, CURRENT_QUERY, failNow),
      { sharePending: false },
    ),
    PublicUnavailable,
  );
  const next = await new PublicStatusCache({ now: () => after + PUBLIC_CLAIM_MS }).get(backend.adapter, {
    sharePending: false,
  });
  assert.equal(up(next), 0.5, "day N-1 is counted once");
});

// ------------------------------------------------------ refresh setting

async function setRefresh(adapter: DbAdapter, seconds: PublicRefreshSeconds): Promise<void> {
  await setPublicRefreshSecondsStatement(adapter, seconds).run();
}

both("the refresh setting drives staleness, rebuild interval and browser cache time", async (backend) => {
  await seedLarge(backend, 2, 3);
  await setVisibility(backend.adapter, "details");
  for (const refresh of [300, 900] as const) {
    await backend.adapter.prepare("DELETE FROM settings WHERE key = ?").bind(SNAPSHOT_KEY).run();
    await setRefresh(backend.adapter, refresh);
    let now = MIDNIGHT + 3_600_000 + refresh * 1000;
    const cache = new PublicStatusCache({ now: () => now });
    const first = await cache.get(backend.adapter, { sharePending: false });
    assert.equal(first.kind, "ok");
    if (first.kind === "ok") {
      assert.equal(first.payload.refresh_seconds, refresh);
      assert.equal(first.payload.updated_at, now);
    }
    assert.equal(cache.cacheControl(first), `public, max-age=${refresh}`);
    assert.equal(publicMaxStalenessMs(refresh), refresh * 1000);
    assert.equal(publicRebuildAfterMs(refresh), refresh * 500);

    // Served without a rebuild until half the setting has passed.
    const meter = meteredAdapter(backend.adapter);
    now += publicRebuildAfterMs(refresh) - 1;
    const served = await cache.get(meter.adapter, { sharePending: false });
    assert.equal(served.kind, "ok");
    assert.equal(meter.queries(CURRENT_QUERY), 0, `${refresh}: not rebuilt before half the setting`);
    assert.equal(
      cache.cacheControl(served),
      `public, max-age=${Math.floor((refresh * 1000 - (publicRebuildAfterMs(refresh) - 1)) / 1000)}`,
    );

    // At half the setting the next request rebuilds.
    now += 1;
    const rebuilt = await cache.get(meter.adapter, { sharePending: false });
    assert.equal(rebuilt.kind, "ok");
    assert.equal(meter.queries(CURRENT_QUERY), 1, `${refresh}: rebuilt at half the setting`);
    if (rebuilt.kind === "ok") assert.equal(rebuilt.payload.updated_at, now);
    assert.equal(cache.cacheControl(rebuilt), `public, max-age=${refresh}`);
  }
});

both("an old snapshot without a refresh setting is served as 60 s", async (backend) => {
  await seedLarge(backend, 1, 1);
  await setVisibility(backend.adapter, "status");
  const now = MIDNIGHT + 3_600_000;
  await new PublicStatusCache({ now: () => now }).get(backend.adapter, { sharePending: false });
  await backend.adapter
    .prepare("UPDATE settings SET value = json_remove(value, '$.refresh_seconds') WHERE key = ?")
    .bind(SNAPSHOT_KEY)
    .run();
  const answer = await new PublicStatusCache({ now: () => now + 1000 }).get(backend.adapter, { sharePending: false });
  assert.equal(answer.kind, "ok");
  if (answer.kind === "ok") assert.equal(answer.payload.refresh_seconds, 60);
  assert.equal(new PublicStatusCache({ now: () => now + 1000 }).cacheControl(answer), "public, max-age=59");
});

/** The route reads the real clock, so max-age may be short by the time the request took, and no more. */
function assertMaxAge(response: Response, limit: number, started: number): void {
  const header = response.headers.get("cache-control") ?? "";
  const seconds = Number(/^public, max-age=(\d+)$/.exec(header)?.[1]);
  const least = Math.floor(limit - (Date.now() - started) / 1000);
  assert.ok(seconds >= least && seconds <= limit, `${header}: expected ${least} to ${limit}`);
}

both("a changed refresh setting applies at once, and turning the page off takes effect at once at 900", async (backend) => {
  const env = envFor(backend);
  await admin(env, "PATCH", "/api/v1/settings", { visibility: "status", public_refresh_seconds: 900 });
  const created = (await (
    await admin(env, "POST", "/api/v1/monitors", { name: "First - Example", type: "push", interval_seconds: 60 })
  ).json()) as { id: string };
  let started = Date.now();
  const first = await getStatus(env);
  assert.equal(first.status, 200);
  assertMaxAge(first, 900, started);
  const firstBody = (await first.json()) as { refresh_seconds: number; monitors: { name: string }[] };
  assert.equal(firstBody.refresh_seconds, 900);
  assert.deepEqual(firstBody.monitors.map((m) => m.name), ["First - Example"]);

  // A monitor change by the admin still shows on the next public request, not 450 s later.
  await admin(env, "POST", "/api/v1/monitors", { name: "Second - Example", type: "push", interval_seconds: 60 });
  const second = (await (await getStatus(env)).json()) as { monitors: { name: string }[] };
  assert.deepEqual(second.monitors.map((m) => m.name), ["First - Example", "Second - Example"]);
  await admin(env, "DELETE", `/api/v1/monitors/${created.id}`);
  assert.deepEqual(
    ((await (await getStatus(env)).json()) as { monitors: { name: string }[] }).monitors.map((m) => m.name),
    ["Second - Example"],
  );

  // Changing the setting back to 60 applies at once in this isolate and in another.
  const changed = await admin(env, "PATCH", "/api/v1/settings", { public_refresh_seconds: 60, public_history_days: null });
  assert.deepEqual(await changed.json(), { visibility: "status", standby_for: null, public_refresh_seconds: 60, public_history_days: null, public_notice: null });
  started = Date.now();
  const after = await getStatus(env);
  assertMaxAge(after, 60, started);
  assert.equal(((await after.json()) as { refresh_seconds: number }).refresh_seconds, 60);
  const other = await new PublicStatusCache().get(backend.adapter, { sharePending: false });
  assert.equal(other.kind === "ok" && other.payload.refresh_seconds, 60);

  // Turning the page off through the API answers 404 on the next request, whatever the setting.
  await admin(env, "PATCH", "/api/v1/settings", { public_refresh_seconds: 900 });
  assert.equal((await getStatus(env)).status, 200);
  await admin(env, "PATCH", "/api/v1/settings", { visibility: "off" });
  assert.equal((await getStatus(env)).status, 404);
  const elsewhere = await new PublicStatusCache().get(backend.adapter, { sharePending: false });
  assert.equal(elsewhere.kind, "off");
});

// ------------------------------------------------------ measured cost per choice

test("steady traffic reads and writes fewer rows at 300 and 900, measured on local D1", async () => {
  await seedLarge(d1, 50, 400);
  await setVisibility(d1.adapter, "status");
  const results: Record<number, { rowsRead: number; rowsWritten: number; rebuilds: number }> = {};
  for (const refresh of [60, 300, 900] as const) {
    resetPublicStatusCache();
    await d1.adapter.prepare("DELETE FROM settings WHERE key = ?").bind(SNAPSHOT_KEY).run();
    await setRefresh(d1.adapter, refresh);
    const meter = meteredAdapter(d1.adapter);
    const isolates = Array.from({ length: 200 }, () => {
      const clock = { now: 0 };
      return { clock, cache: new PublicStatusCache({ now: () => clock.now, dbTimeoutMs: 60_000, rebuildTimeoutMs: 60_000 }) };
    });
    const start = MIDNIGHT + DAY_MS - 30 * 60_000;
    const requests = Math.floor(3_600_000 / 864);
    for (let index = 0; index < requests; index += 1) {
      const isolate = isolates[index % isolates.length];
      isolate.clock.now = start + index * 864;
      const answer = await isolate.cache.get(meter.adapter, { sharePending: false });
      assert.ok(answer.kind === "ok" || answer.kind === "off");
    }
    const rebuilds = meter.queries(CURRENT_QUERY);
    const historyScans = meter.queries(HISTORY_QUERY);
    assert.ok(rebuilds <= 3_600_000 / publicRebuildAfterMs(refresh) + 1, `${refresh}: ${rebuilds} rebuilds in an hour`);
    assert.ok(meter.queries(RECENT_QUERY) <= 3_600_000 / PUBLIC_RECENT_MS + 2);
    const historyRows = 20_000 + 2_000;
    const rowsRead = (meter.rowsRead() - historyScans * historyRows) * 24 + 5 * historyRows;
    const rowsWritten = (meter.rowsWritten() - historyScans) * 24 + 5;
    results[refresh] = { rowsRead, rowsWritten, rebuilds };
    const rebuildsPerDay = 86_400_000 / publicRebuildAfterMs(refresh);
    const recentEvery = Math.ceil(PUBLIC_RECENT_MS / publicRebuildAfterMs(refresh)) * publicRebuildAfterMs(refresh);
    const readBound = 300_000 + rebuildsPerDay * 102 + (86_400_000 / recentEvery) * 500 + 100_000;
    assert.ok(rowsRead <= readBound, `${refresh}: about ${rowsRead} rows read a day, bound ${readBound}`);
    assert.ok(rowsWritten <= 2 * rebuildsPerDay + 5 + 48, `${refresh}: about ${rowsWritten} rows written a day`);
  }
  assert.ok(results[300].rowsRead < results[60].rowsRead, "300 reads fewer rows than 60");
  assert.ok(results[900].rowsRead < results[300].rowsRead, "900 reads fewer rows than 300");
  assert.ok(results[300].rowsWritten < results[60].rowsWritten, "300 writes fewer rows than 60");
  assert.ok(results[900].rowsWritten < results[300].rowsWritten, "900 writes fewer rows than 300");
});

// ------------------------------------------- after an admin change, at every setting

const maxAge = (cache: PublicStatusCache, answer: PublicAnswer): number =>
  Number(/max-age=(\d+)/.exec(cache.cacheControl(answer))![1]);

async function changeSetup(backend: TestBackend, refresh: PublicRefreshSeconds, T: number): Promise<string> {
  await backend.adapter.prepare("DELETE FROM settings WHERE key = ?").bind(SNAPSHOT_KEY).run();
  await backend.adapter.prepare("DELETE FROM monitors").run();
  await seedLarge(backend, 2, 2);
  await setVisibility(backend.adapter, "status");
  await setRefresh(backend.adapter, refresh);
  const built = await new PublicStatusCache({ now: () => T }).get(backend.adapter, { sharePending: false });
  assert.deepEqual(names(built), ["Public 0 - Example", "Public 1 - Example"]);
  // The admin deletes a monitor; the route marks the snapshot in the same way.
  const row = await backend.adapter.prepare("SELECT id FROM monitors ORDER BY created_at DESC LIMIT 1").first<{ id: string }>();
  await backend.adapter.prepare("DELETE FROM monitors WHERE id = ?").bind(row!.id).run();
  await markPublicSnapshotDirty(backend.adapter).run();
  return row!.id;
}

for (const refresh of [60, 300, 900] as const) {
  both(`after an admin change a failed rebuild never brings the old answer back as fresh (${refresh} s)`, async (backend) => {
    const T = MIDNIGHT + 3_600_000;
    await changeSetup(backend, refresh, T);
    // The first rebuild after the change fails.
    await assert.rejects(
      new PublicStatusCache({ now: () => T + 26_000 }).get(stoppingAdapter(backend.adapter, CURRENT_QUERY, failNow), {
        sharePending: false,
      }),
      PublicUnavailable,
    );
    // While that claim holds, another request gets the old answer only under the 60-second rules.
    for (const at of [27_000, 40_000]) {
      const cache = new PublicStatusCache({ now: () => T + at });
      const old = await cache.get(backend.adapter, { sharePending: false });
      assert.deepEqual(names(old), ["Public 0 - Example", "Public 1 - Example"]);
      assert.equal(old.kind === "ok" && old.payload.refresh_seconds, 60, `${refresh}: sent as 60`);
      assert.equal(maxAge(cache, old), Math.floor((60_000 - at) / 1000), `${refresh}: max-age counted from 60`);
    }
    // Once 60 s old it is never served, even at 900 and with another claim holding.
    await backend.adapter
      .prepare("UPDATE settings SET value = json_set(value, '$.claimed_at', ?) WHERE key = ?")
      .bind(T + 60_000, SNAPSHOT_KEY)
      .run();
    await assert.rejects(new PublicStatusCache({ now: () => T + 61_000 }).get(backend.adapter, { sharePending: false }), PublicUnavailable);
    // The claim runs out: the next request rebuilds, and the setting applies again.
    const later = T + 60_000 + PUBLIC_CLAIM_MS;
    const cache = new PublicStatusCache({ now: () => later });
    const rebuilt = await cache.get(backend.adapter, { sharePending: false });
    assert.deepEqual(names(rebuilt), ["Public 0 - Example"]);
    assert.equal(rebuilt.kind === "ok" && rebuilt.payload.refresh_seconds, refresh);
    assert.equal(maxAge(cache, rebuilt), refresh);
    // Stored: a fresh request elsewhere serves it without rebuilding.
    const meter = meteredAdapter(backend.adapter);
    const elsewhere = await new PublicStatusCache({ now: () => later + 1_000 }).get(meter.adapter, { sharePending: false });
    assert.deepEqual(names(elsewhere), ["Public 0 - Example"]);
    assert.equal(meter.queries(CURRENT_QUERY), 0);
  });

  both(`after an admin change a second request at the same time gets the old answer only under the 60-second rules (${refresh} s)`, async (backend) => {
    const T = MIDNIGHT + 3_600_000;
    await changeSetup(backend, refresh, T);
    // X claims and is still rebuilding; Y arrives at the same time and loses the claim.
    let claimed: () => void = () => {};
    const xClaimed = new Promise<void>((resolve) => (claimed = resolve));
    let stopX: () => void = () => {};
    const held = new Promise<never>((_, reject) => (stopX = () => reject(new Error("stopped"))));
    const xAdapter = stoppingAdapter(backend.adapter, CURRENT_QUERY, () => {
      claimed();
      return held;
    });
    const x = new PublicStatusCache({ now: () => T + 20_000, dbTimeoutMs: 60_000, rebuildTimeoutMs: 60_000 })
      .get(xAdapter, { sharePending: false })
      .then(() => "served", (error: unknown) => error);
    await xClaimed;
    const yCache = new PublicStatusCache({ now: () => T + 20_000 });
    const y = await yCache.get(backend.adapter, { sharePending: false });
    assert.deepEqual(names(y), ["Public 0 - Example", "Public 1 - Example"]);
    assert.equal(y.kind === "ok" && y.payload.refresh_seconds, 60);
    assert.equal(maxAge(yCache, y), 40);
    // A badge at the same moment follows the same rule.
    const badge = await new PublicStatusCache({ now: () => T + 20_000 }).badge(backend.adapter);
    assert.equal(badge.kind, "ok");
    if (badge.kind === "ok") {
      assert.equal(badge.payload.refresh_seconds, 60);
      assert.equal(maxAge(yCache, badge), 40);
    }
    stopX();
    assert.ok((await x) instanceof PublicUnavailable, "X's rebuild never finished");
    // Past 60 s the badge is grey, whatever the setting.
    await backend.adapter
      .prepare("UPDATE settings SET value = json_set(value, '$.claimed_at', ?) WHERE key = ?")
      .bind(T + 61_000, SNAPSHOT_KEY)
      .run();
    assert.equal((await new PublicStatusCache({ now: () => T + 61_000 }).badge(backend.adapter)).kind, "unknown");
  });

  both(`a rebuild that started before an admin change does not count (${refresh} s)`, async (backend) => {
    const T = MIDNIGHT + 3_600_000;
    await changeSetup(backend, refresh, T);
    // A first rebuild after the change is stored: the change is in it.
    const first = await new PublicStatusCache({ now: () => T + 1_000 }).get(backend.adapter, { sharePending: false });
    assert.deepEqual(names(first), ["Public 0 - Example"]);

    // A rebuild is due (past half the setting) and is held right before its write while another change comes in.
    const due = T + 1_000 + (refresh * 1000) / 2;
    let reachedWrite: () => void = () => {};
    const atWrite = new Promise<void>((resolve) => (reachedWrite = resolve));
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const racing: DbAdapter = {
      prepare(query: string): DbStatement {
        const statement = backend.adapter.prepare(query);
        if (!/^UPDATE settings SET value = \?/.test(query)) return statement;
        const wrap = (inner: DbStatement): DbStatement => ({
          bind: (...values: unknown[]) => wrap(inner.bind(...values)),
          first: inner.first.bind(inner) as DbStatement["first"],
          all: inner.all.bind(inner) as DbStatement["all"],
          run: (async () => {
            reachedWrite();
            await held;
            return inner.run();
          }) as DbStatement["run"],
        });
        return wrap(statement);
      },
      batch: (statements) => backend.adapter.batch(statements),
    };
    const lateCache = new PublicStatusCache({ now: () => due });
    const late = lateCache.get(racing, { sharePending: false });
    await atWrite;
    await backend.adapter.prepare("UPDATE monitors SET name = 'Renamed - Example'").run();
    await markPublicSnapshotDirty(backend.adapter).run();
    release();
    const lateAnswer = await late;
    // That request gets what it built, but only under the 60-second rules.
    assert.equal(lateAnswer.kind === "ok" && lateAnswer.payload.refresh_seconds, 60);
    assert.ok(maxAge(lateCache, lateAnswer) <= 60);
    // Its isolate does not reuse it as fresh, and the next request elsewhere rebuilds with the change.
    const meter = meteredAdapter(backend.adapter);
    const again = await lateCache.get(meter.adapter, { sharePending: false });
    assert.deepEqual(names(again), ["Renamed - Example"]);
    assert.equal(meter.queries(CURRENT_QUERY), 1);
  });

  both(`a change between a rebuild's read and its claim leaves the stored answer due (${refresh} s)`, async (backend) => {
    const T = MIDNIGHT + 3_600_000;
    await changeSetup(backend, refresh, T);
    await new PublicStatusCache({ now: () => T + 1_000 }).get(backend.adapter, { sharePending: false });
    const due = T + 1_000 + (refresh * 1000) / 2;
    // X reads the row, then waits before its claim while the admin changes something.
    let readDone: () => void = () => {};
    const xRead = new Promise<void>((resolve) => (readDone = resolve));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    const afterRead: DbAdapter = {
      prepare(query: string): DbStatement {
        const statement = backend.adapter.prepare(query);
        if (held || !/^SELECT value FROM settings WHERE key = \?$/.test(query)) return statement;
        held = true;
        const wrap = (inner: DbStatement): DbStatement => ({
          bind: (...values: unknown[]) => wrap(inner.bind(...values)),
          first: inner.first.bind(inner) as DbStatement["first"],
          run: inner.run.bind(inner) as DbStatement["run"],
          all: (async () => {
            const result = await inner.all();
            readDone();
            await gate;
            return result;
          }) as DbStatement["all"],
        });
        return wrap(statement);
      },
      batch: (statements) => backend.adapter.batch(statements),
    };
    const x = new PublicStatusCache({ now: () => due }).get(afterRead, { sharePending: false });
    await xRead;
    await markPublicSnapshotDirty(backend.adapter).run();
    release();
    await x;
    const row = await stored(backend.adapter);
    assert.ok((row?.change_seq ?? 0) > (row?.built_seq ?? 0), "still behind the change");
    // X's write was refused, so the older stored answer stays. While X's claim holds, others
    // get that answer only under the 60-second rules: served while under 60 s old, else refused.
    const holdCache = new PublicStatusCache({ now: () => due + 1_000 });
    const oldAge = due + 1_000 - (T + 1_000);
    if (oldAge < 60_000) {
      const meanwhile = await holdCache.get(backend.adapter, { sharePending: false });
      assert.equal(meanwhile.kind === "ok" && meanwhile.payload.refresh_seconds, 60);
      assert.equal(maxAge(holdCache, meanwhile), Math.floor((60_000 - oldAge) / 1000));
    } else {
      await assert.rejects(holdCache.get(backend.adapter, { sharePending: false }), PublicUnavailable);
    }
    const meter = meteredAdapter(backend.adapter);
    const next = await new PublicStatusCache({ now: () => due + PUBLIC_CLAIM_MS }).get(meter.adapter, { sharePending: false });
    assert.equal(next.kind, "ok");
    assert.equal(meter.queries(CURRENT_QUERY), 1, "rebuilt again");
    const settled = await stored(backend.adapter);
    assert.equal(settled?.change_seq, settled?.built_seq);
  });
}

// ------------------------------------------------------- history length

interface Shown {
  uptime: { up: number; down: number };
  no_data_days?: number;
}

both("a chosen history length limits the shares and counts days without data", async (backend) => {
  const env = envFor(backend);
  const today = MIDNIGHT;
  const now = today + 12 * 3_600_000;
  // Data on 3 days: today's open hour, 2 days ago (up) and 40 days ago (down). A second monitor has none.
  const seen = await insertMonitor(backend.adapter, { name: "A - Example", state: "up", open_hour: today, up_ms: 1000 });
  // Stopped 100 days ago: its old open hour is outside every chosen length.
  await insertMonitor(backend.adapter, { name: "B - Example", created_at: MIDNIGHT + 1, open_hour: today - 100 * DAY_MS, up_ms: 1000 });
  for (const [ago, up, down] of [[2, 1000, 0], [40, 0, 6000]]) {
    await backend.adapter
      .prepare("INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms) VALUES (?, ?, ?, 0, ?)")
      .bind(seen.id, today - ago * DAY_MS, up, down)
      .run();
  }
  await setVisibility(backend.adapter, "status");
  const read = async (): Promise<{ history_days?: number; monitors: Shown[] }> => {
    const answer = await new PublicStatusCache({ now: () => now }).get(backend.adapter, { sharePending: false });
    assert.equal(answer.kind, "ok");
    return (answer.kind === "ok" ? answer.payload : undefined) as unknown as { history_days?: number; monitors: Shown[] };
  };

  const all = await read();
  assert.equal("history_days" in all, false);
  assert.equal("no_data_days" in all.monitors[0], false);
  assert.equal(all.monitors[0].uptime.down, 0.75);
  assert.equal(all.monitors[1].uptime.up, 1, "with every day shown, the open hour counts as before");

  for (const [days, down, noData] of [[7, 0, 5], [30, 0, 28], [90, 0.75, 87]] as const) {
    await admin(env, "PATCH", "/api/v1/settings", { public_history_days: days });
    const shown = await read();
    assert.equal(shown.history_days, days);
    assert.equal(shown.monitors[0].uptime.down, down, `${days}: shares`);
    assert.equal(shown.monitors[0].no_data_days, noData, `${days}: days without data`);
    assert.deepEqual(shown.monitors[1].uptime, { up: 0, degraded: 0, down: 0 });
    assert.equal(shown.monitors[1].no_data_days, days);
  }

  // A request parameter does not choose the length.
  const asked = (await (await getStatus(env, "?public_history_days=7&history_days=7")).json()) as { history_days?: number };
  assert.equal(asked.history_days, 90);

  await admin(env, "PATCH", "/api/v1/settings", { public_history_days: null });
  // A changed length shows at once on the route, not after its in-memory copy expires.
  const cleared = await getStatus(env);
  assert.equal(cleared.status, 200);
  assert.equal("history_days" in ((await cleared.json()) as object), false);
  assert.deepEqual((await read()).monitors, all.monitors);
});

test("a chosen history length reads only its own days of rollups, measured on local D1", async (t) => {
  await seedLarge(d1, 50, 400);
  await setVisibility(d1.adapter, "details");
  for (const days of [null, 7, 30, 90] as const) {
    await d1.adapter.prepare("DELETE FROM settings WHERE key = ?").bind(SNAPSHOT_KEY).run();
    await setPublicHistoryDaysStatement(d1.adapter, days).run();
    const meter = meteredAdapter(d1.adapter);
    await new PublicStatusCache({ now: () => MIDNIGHT + 3_600_000 }).get(meter.adapter, { sharePending: false });
    t.diagnostic(`${days ?? "all"}: ${meter.rowsRead()} rows for a cold rebuild`);
    // Every stored day is 20,000 rows; a chosen length is about 50 rows a day.
    if (days !== null) assert.ok(meter.rowsRead() < 60 * days + 500, `${days}: ${meter.rowsRead()} rows`);
  }
});

both("a chosen history length ends exactly there and reads its history once", async (backend) => {
  const env = envFor(backend);
  const today = MIDNIGHT;
  const now = today + 12 * 3_600_000;
  const seen = await insertMonitor(backend.adapter, { name: "A - Example" });
  // For each length, its oldest day is up and the day before that is down.
  for (const days of [7, 30, 90]) {
    for (const [ago, up, down] of [[days - 1, 1000, 0], [days, 0, 1000]]) {
      await backend.adapter
        .prepare("INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms) VALUES (?, ?, ?, 0, ?)")
        .bind(seen.id, today - ago * DAY_MS, up, down)
        .run();
    }
  }
  await setVisibility(backend.adapter, "status");
  for (const [days, downDays] of [[7, 0], [30, 1], [90, 2]] as const) {
    await admin(env, "PATCH", "/api/v1/settings", { public_history_days: days });
    const answer = await new PublicStatusCache({ now: () => now }).get(backend.adapter, { sharePending: false });
    assert.equal(answer.kind, "ok");
    const shown = (answer.kind === "ok" ? answer.payload : undefined) as unknown as { monitors: Shown[] };
    const upDays = downDays + 1;
    assert.equal(shown.monitors[0].uptime.down, downDays / (upDays + downDays), `${days}: shares`);
    assert.equal(shown.monitors[0].no_data_days, days - upDays - downDays, `${days}: days without data`);
  }

  // The next rebuild keeps the history it has.
  const meter = meteredAdapter(backend.adapter);
  const later = now + 40_000;
  await new PublicStatusCache({ now: () => later }).get(meter.adapter, { sharePending: false });
  assert.equal(meter.queries(CURRENT_QUERY), 1, "rebuilt");
  assert.equal(meter.queries(WINDOW_HISTORY_QUERY), 0, "history not read again");

  // Unless it holds every-day totals, as the version before this setting writes them: those have no `days`.
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.history', json(?)) WHERE key = ?")
    .bind(JSON.stringify({ [seen.id]: { up_ms: 0, degraded_ms: 0, down_ms: 1000 } }), SNAPSHOT_KEY)
    .run();
  meter.reset();
  await new PublicStatusCache({ now: () => later + 40_000 }).get(meter.adapter, { sharePending: false });
  assert.equal(meter.queries(WINDOW_HISTORY_QUERY), 2, "history and recent totals read again");

  // And the other way round: back at every stored day, a chosen length's totals left unlabelled are read again.
  await admin(env, "PATCH", "/api/v1/settings", { public_history_days: null });
  await new PublicStatusCache({ now: () => later + 80_000 }).get(backend.adapter, { sharePending: false });
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.history', json(?)) WHERE key = ?")
    .bind(JSON.stringify({ [seen.id]: { up_ms: 1000, degraded_ms: 0, down_ms: 0, days: 1 } }), SNAPSHOT_KEY)
    .run();
  meter.reset();
  await new PublicStatusCache({ now: () => later + 120_000 }).get(meter.adapter, { sharePending: false });
  assert.equal(meter.queries(HISTORY_QUERY), 1, "every stored day read again");
});
