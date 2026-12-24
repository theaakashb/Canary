// The status badge: /api/badge/<id>.svg from the stored public snapshot, with
// the same visibility rules and cache time as /api/status.

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import { badgeName, badgeSvg, escapeXml } from "../src/api/badge.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import { setVisibility } from "../src/api/settings.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import type { DbAdapter, DbResult, DbStatement } from "../src/db/types.ts";
import { createD1Backend, createSqliteBackend, insertMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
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

function envFor(backend: TestBackend, db: DbAdapter = backend.adapter): ApiBindings {
  return { DB: db, ADMIN_TOKEN, TARGET: backend.name === "d1" ? "cloudflare" : "node" };
}

function badge(env: ApiBindings, id: string): Promise<Response> {
  return Promise.resolve(app.fetch(new Request(`https://canary.example/api/badge/${id}.svg`), env));
}

function metered(adapter: DbAdapter): { adapter: DbAdapter; queries(): number; reset(): void } {
  let count = 0;
  const originals = new WeakMap<DbStatement, DbStatement>();
  const wrap = (statement: DbStatement): DbStatement => {
    const wrapped: DbStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: (async () => {
        count++;
        return statement.first();
      }) as DbStatement["first"],
      all: (async () => {
        count++;
        return statement.all();
      }) as DbStatement["all"],
      run: (async () => {
        count++;
        return statement.run();
      }) as DbStatement["run"],
    };
    originals.set(wrapped, statement);
    return wrapped;
  };
  return {
    adapter: {
      prepare: (sql: string) => wrap(adapter.prepare(sql)),
      async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
        count++;
        return adapter.batch<T>(statements.map((s) => originals.get(s) ?? s));
      },
    },
    queries: () => count,
    reset() {
      count = 0;
    },
  };
}

both("the badge has the monitor's name and state word, escaped, with safe headers and the public cache time", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-up", name: `Example <script>alert("x")</script> & 'quoted'`, state: "up" });
  await setVisibility(backend.adapter, "status");
  const response = await badge(env, m.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  const csp = response.headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'none'/);
  assert.match(csp, /style-src 'none'/);
  const cache = response.headers.get("cache-control") ?? "";
  assert.match(cache, /^public, max-age=(59|60)$/);
  const body = await response.text();
  assert.ok(body.startsWith("<svg "), "SVG document");
  assert.ok(body.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &apos;quoted&apos;"), "name escaped");
  assert.ok(!body.includes("<script"), "no script element");
  assert.ok(!body.includes("alert(\"x\")"), "no raw markup");
  assert.ok(body.includes(">Up</text>"), "state word");
  assert.ok(!/<script|onload=|onerror=|href=|xlink|foreignObject|<style|<image/i.test(body), "plain SVG only");
  // Same cache time as /api/status: both come from the same snapshot.
  const status = await app.fetch(new Request("https://canary.example/api/status"), env);
  const statusMax = Number(/max-age=(\d+)/.exec(status.headers.get("cache-control") ?? "")?.[1] ?? -1);
  const badgeMax = Number(/max-age=(\d+)/.exec(cache)?.[1] ?? -2);
  assert.ok(Math.abs(statusMax - badgeMax) <= 1, `badge max-age ${badgeMax} vs status ${statusMax}`);
  // The public status answer itself reveals no id or paused flag.
  const json = (await status.json()) as { monitors: Record<string, unknown>[] };
  assert.deepEqual(Object.keys(json.monitors[0]).sort(), ["maintenance", "name", "state", "uptime"]);
});

both("badge words: degraded, down, paused, maintenance and no data each have their own", async (backend) => {
  const env = envFor(backend);
  const degraded = await insertMonitor(backend.adapter, { id: "mon-deg", name: "Degraded one", state: "degraded" });
  const down = await insertMonitor(backend.adapter, { id: "mon-down", name: "Down one", state: "down" });
  const paused = await insertMonitor(backend.adapter, { id: "mon-paused", name: "Paused one", state: null, paused: 1, pause_reason: "manual" });
  const nodata = await insertMonitor(backend.adapter, { id: "mon-nodata", name: "No data one", state: null });
  const maintained = await insertMonitor(backend.adapter, { id: "mon-maint", name: "Maintained one", state: null, paused: 1, pause_reason: "maintenance" });
  const now = Date.now();
  await backend.adapter
    .prepare(
      `INSERT INTO maintenance_windows (id, name, monitor_ids, mode, starts_at, ends_at, created_at, updated_at)
       VALUES (?, ?, ?, 'once', ?, ?, ?, ?)`,
    )
    .bind("win-1", "Window - Example", JSON.stringify([maintained.id]), now - 60_000, now + 3_600_000, now, now)
    .run();
  await setVisibility(backend.adapter, "details");
  for (const [id, word] of [[degraded.id, "Degraded"], [down.id, "Down"], [paused.id, "Paused"], [nodata.id, "No data"], [maintained.id, "Maintenance"]] as const) {
    const response = await badge(env, id);
    assert.equal(response.status, 200, id);
    const body = await response.text();
    assert.ok(body.includes(`>${word}</text>`), `${id} says ${word}: ${body}`);
  }
  // Details visibility gives the same badge as status visibility.
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const again = await badge(env, down.id);
  assert.equal(again.status, 200);
  assert.ok((await again.text()).includes(">Down</text>"));
});

both("badge visibility: off answers the same 404 as an unknown id, and nothing is cached from a 404", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-off", name: "Hidden one", state: "up" });
  // Visibility is off by default.
  const off = await badge(env, m.id);
  const unknown = await badge(env, "no-such-monitor");
  assert.equal(off.status, 404);
  assert.equal(unknown.status, 404);
  const offBody = await off.text();
  const unknownBody = await unknown.text();
  assert.equal(offBody, unknownBody, "the off 404 and the unknown-id 404 are identical");
  assert.equal(off.headers.get("cache-control"), "no-store");
  assert.equal(unknown.headers.get("cache-control"), "no-store");
  // With visibility on, an unknown id is still the same 404.
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const unknownOn = await badge(env, "no-such-monitor");
  assert.equal(unknownOn.status, 404);
  assert.equal(await unknownOn.text(), unknownBody);
  // Odd spellings never answer with a badge.
  for (const path of ["/api/badge/mon-off.SVG", "/api/badge/mon-off.svg/", "/api/badge/mon-off.png", "/api/badge/%6don-off.svg", "/api/badge/mon-off.svg/extra"]) {
    const response = await app.fetch(new Request(`https://canary.example${path}`), env);
    assert.equal(response.status, 404, path);
  }
});

both("the badge reads only the stored public snapshot, at most one row", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-rows", name: "Rows one", state: "up" });
  await setVisibility(backend.adapter, "status");
  // Prime the snapshot through the public endpoint.
  const first = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(first.status, 200);
  const meter = metered(backend.adapter);
  const meteredEnv = envFor(backend, meter.adapter);
  // From this isolate's memory copy: no database read at all.
  const cached = await badge(meteredEnv, m.id);
  assert.equal(cached.status, 200);
  assert.equal(meter.queries(), 0, "served from the snapshot already in memory");
  // After the memory copy is forgotten: one snapshot row, no monitor query.
  resetPublicStatusCache();
  const response = await badge(meteredEnv, m.id);
  assert.equal(response.status, 200);
  assert.equal(meter.queries(), 1, "one snapshot read, no monitor query");
  meter.reset();
  resetPublicStatusCache();
  const unknown = await badge(meteredEnv, "no-such-monitor");
  assert.equal(unknown.status, 404);
  assert.equal(meter.queries(), 1, "unknown id also reads only the snapshot");
  meter.reset();
  resetPublicStatusCache();
  const status = await app.fetch(new Request("https://canary.example/api/status"), meteredEnv);
  assert.equal(status.status, 200);
  assert.equal(meter.queries(), 1, "the public answer costs the same one read");
});

both("a badge answers 503 with Retry-After, never cached, when the snapshot cannot be read", async (backend) => {
  const failing: DbAdapter = {
    prepare(): DbStatement {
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
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const response = await badge(envFor(backend, failing), "mon-any");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(Number(response.headers.get("retry-after")) >= 1);
});

test("badge SVG helpers: escaping, truncation and state words", () => {
  assert.equal(escapeXml(`<&>"'`), "&lt;&amp;&gt;&quot;&apos;");
  // Control characters and lone surrogates cannot appear in XML.
  assert.equal(escapeXml("a\u0000b\u0007c\uD800d\uFFFFe"), "abcde");
  assert.equal(escapeXml("ok 😀"), "ok 😀");
  assert.equal(badgeName("short"), "short");
  const long = "x".repeat(40);
  assert.ok(badgeName(long).endsWith("…") && badgeName(long).length < 40);
  // Wide characters and wide letters are measured by width, not by count, so the name stays inside the badge.
  assert.equal(badgeName("x".repeat(25)), "x".repeat(25), "25 narrow letters fit");
  assert.equal(badgeName("W".repeat(26)).endsWith("…"), true, "26 wide letters are cut");
  assert.ok(Array.from(badgeName("W".repeat(26))).length < 20);
  const chinese = "测".repeat(13);
  assert.equal(badgeName(chinese), chinese, "13 wide characters fit");
  const chinese15 = "测".repeat(15);
  assert.ok(badgeName(chinese15).endsWith("…") && Array.from(badgeName(chinese15)).length <= 14);
  const svgWide = badgeSvg({ name: "W".repeat(26), state: "up", paused: false, maintenance: null });
  assert.ok(svgWide.includes("…</text>"), "the badge text ends with an ellipsis");
  const svg = badgeSvg({ name: "Example", state: null, paused: true, maintenance: null });
  assert.ok(svg.includes(">Paused</text>"));
  assert.ok(svg.includes('aria-label="Example: Paused"'));
  assert.ok(svg.includes(">No data</text>") === false);
  const noData = badgeSvg({ name: "Example", state: null, paused: false, maintenance: null });
  assert.ok(noData.includes(">No data</text>"));
});


both("badge headers keep shared caches from holding a badge: CDN-Cache-Control no-store on answers and 404s", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-cdn", name: "CDN one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const ok = await badge(env, m.id);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cdn-cache-control"), "no-store");
  assert.equal(ok.headers.get("cloudflare-cdn-cache-control"), "no-store");
  const missing = await badge(env, "no-such-monitor");
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cdn-cache-control"), "no-store");
  assert.equal(missing.headers.get("cloudflare-cdn-cache-control"), "no-store");
  const patch = await app.fetch(
    new Request("https://canary.example/api/v1/settings", {
      method: "PATCH",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ visibility: "off" }),
    }),
    env,
  );
  assert.equal(patch.status, 200);
  const off = await badge(env, m.id);
  assert.equal(off.status, 404);
  assert.equal(off.headers.get("cache-control"), "no-store");
  assert.equal(off.headers.get("cdn-cache-control"), "no-store");
  assert.equal(off.headers.get("cloudflare-cdn-cache-control"), "no-store");
});

function slowAdapter(adapter: DbAdapter, delayMs: number, failMonitors = false): DbAdapter {
  const slow = async (run: () => Promise<DbResult<never>>): Promise<DbResult<never>> => {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return run();
  };
  const wrap = (sql: string, statement: DbStatement): DbStatement => {
    const wrapped: DbStatement = {
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: (() => slow(() => statement.all() as Promise<DbResult<never>>).then((r) => (r.results[0] ?? null) as never)) as DbStatement["first"],
      all: () => slow(() => statement.all() as Promise<DbResult<never>>),
      run: () => slow(() => statement.run() as Promise<DbResult<never>>),
    };
    if (failMonitors && /FROM monitors ORDER BY/.test(sql)) {
      return {
        bind: () => wrapped,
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
    }
    return wrapped;
  };
  return { prepare: (sql: string) => wrap(sql, adapter.prepare(sql)), batch: (statements) => adapter.batch(statements) };
}

both("5 and 20 badges at once with an old snapshot all load: one rebuilds, the rest wait and read the fresh snapshot", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-burst", name: "Burst one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const primed = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(primed.status, 200);
  // The snapshot is now older than the 60 s staleness limit, and the monitor changed to down since.
  await backend.adapter.prepare("UPDATE monitors SET state = 'down' WHERE id = ?").bind(m.id).run();
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', 0) WHERE key = 'public_snapshot'")
    .bind(Date.now() - 120_000)
    .run();
  for (const count of [5, 20]) {
    resetPublicStatusCache();
    const slow = slowAdapter(backend.adapter, 4);
    const slowEnv = envFor(backend, slow);
    const responses = await Promise.all(Array.from({ length: count }, () => badge(slowEnv, m.id)));
    const statuses = responses.map((r) => r.status);
    assert.deepEqual(statuses, Array(count).fill(200), `${count} badges at once: ${statuses}`);
    for (const response of responses) {
      const body = await response.text();
      assert.ok(body.includes(">Down</text>"), "every badge shows the rebuilt state");
      assert.match(response.headers.get("cache-control") ?? "", /^public, max-age=(59|60)$/);
    }
    // Age the snapshot again for the next round.
    await backend.adapter
      .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', 0) WHERE key = 'public_snapshot'")
      .bind(Date.now() - 120_000)
      .run();
  }
});

both("when a rebuild cannot finish, a badge answers from the last stored snapshot without caching, and only no snapshot at all is a 503", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-stale", name: "Stale one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const primed = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(primed.status, 200);
  // Old snapshot, monitor now down, and the monitor read fails during the rebuild.
  await backend.adapter.prepare("UPDATE monitors SET state = 'down' WHERE id = ?").bind(m.id).run();
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', 0) WHERE key = 'public_snapshot'")
    .bind(Date.now() - 120_000)
    .run();
  resetPublicStatusCache();
  const failing = slowAdapter(backend.adapter, 1, true);
  const stale = await badge(envFor(backend, failing), m.id);
  assert.equal(stale.status, 200, "last stored snapshot answers");
  assert.equal(stale.headers.get("cache-control"), "no-store", "a stale badge is never cached");
  assert.ok((await stale.text()).includes(">Up</text>"), "it is the last stored state");
  // With no snapshot to answer from at all (nothing stored and the database cannot be read), it is a 503.
  await backend.adapter.prepare("DELETE FROM settings").run();
  resetPublicStatusCache();
  const broken: DbAdapter = {
    prepare(): DbStatement {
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
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const none = await badge(envFor(backend, broken), m.id);
  assert.equal(none.status, 503);
  assert.equal(none.headers.get("cache-control"), "no-store");
});

both("switching public status off is written into the stored snapshot at once, so an old snapshot cannot keep a badge visible", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-switch", name: "Switch one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const primed = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(primed.status, 200);
  // The admin change goes through the API, as it does in the app.
  const patch = await app.fetch(
    new Request("https://canary.example/api/v1/settings", {
      method: "PATCH",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ visibility: "off" }),
    }),
    env,
  );
  assert.equal(patch.status, 200);
  // Even with a rebuild that cannot finish, the stored snapshot now says off.
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', 0) WHERE key = 'public_snapshot'")
    .bind(Date.now() - 120_000)
    .run();
  resetPublicStatusCache();
  const response = await badge(envFor(backend, slowAdapter(backend.adapter, 1, true)), m.id);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not Found");
  assert.equal(response.headers.get("cache-control"), "no-store");
});
