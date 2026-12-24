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
  assert.equal(Array.from(badgeName(long)).length, 26);
  assert.ok(badgeName(long).endsWith("…"));
  const svg = badgeSvg({ name: "Example", state: null, paused: true, maintenance: null });
  assert.ok(svg.includes(">Paused</text>"));
  assert.ok(svg.includes('aria-label="Example: Paused"'));
  assert.ok(svg.includes(">No data</text>") === false);
  const noData = badgeSvg({ name: "Example", state: null, paused: false, maintenance: null });
  assert.ok(noData.includes(">No data</text>"));
});
