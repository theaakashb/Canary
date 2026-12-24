// The status badge: /api/badge/<id>.svg from the stored public snapshot, with
// the same visibility rules and cache time as /api/status.

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import { badgeName, badgeSvg, escapeXml } from "../src/api/badge.ts";
import { BADGE_READS, PUBLIC_CLAIM_MS, PublicStatusCache, resetPublicStatusCache } from "../src/api/public-cache.ts";
import { setPublicRefreshSecondsStatement, setVisibility } from "../src/api/settings.ts";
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

both("a badge answers 200 with the grey unknown badge, never cached and without a name, when the snapshot cannot be read", async (backend) => {
  const m = await insertMonitor(backend.adapter, { id: "mon-hidden", name: "Secret Name Example", state: "up" });
  await setVisibility(backend.adapter, "status");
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
  const response = await badge(envFor(backend, failing), m.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("cdn-cache-control"), "no-store");
  assert.match(response.headers.get("content-security-policy") ?? "", /script-src 'none'/);
  const body = await response.text();
  assert.ok(body.includes(">unknown</text>"), "says unknown");
  assert.ok(!body.includes("Secret Name Example"), "carries no monitor name");
  assert.ok(!body.includes(">Up</text>") && !body.includes(">Down</text>"), "shows no state");
  // An unknown id is still a 404 when the snapshot can be read; only a state that cannot be known is grey.
  resetPublicStatusCache();
  const unknownId = await badge(envFor(backend), "no-such-monitor");
  assert.equal(unknownId.status, 404);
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

/** An adapter that serves only the stored-snapshot read and fails every other query, like a dead database mid-rebuild. */
function failAfterRead(adapter: DbAdapter): DbAdapter {
  const fail = (): Promise<never> => Promise.reject(new Error("database unavailable"));
  return {
    prepare(sql: string): DbStatement {
      if (/^SELECT value FROM settings WHERE key = \?$/.test(sql)) return adapter.prepare(sql);
      const statement: DbStatement = {
        bind: () => statement,
        first: fail as DbStatement["first"],
        all: fail as DbStatement["all"],
        run: fail as DbStatement["run"],
      };
      return statement;
    },
    batch: fail,
  };
}

both("5 and 20 badges at once with an old snapshot all load: one rebuilds, the rest wait and read the fresh snapshot", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-burst", name: "Burst one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const primed = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(primed.status, 200);
  // The cache's clock stands still at T, so its cache time does not depend on how fast the machine is.
  // The waits between badge reads are real timers.
  const T = Date.now();
  // The snapshot is now older than the 60 s staleness limit, and the monitor changed to down since.
  await backend.adapter.prepare("UPDATE monitors SET state = 'down' WHERE id = ?").bind(m.id).run();
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', 0) WHERE key = 'public_snapshot'")
    .bind(T - 120_000)
    .run();
  for (const count of [5, 20]) {
    // One cache for all of them, as in one isolate. No artificial delay here: twenty waiting badges each
    // re-reading the row would queue behind it on D1.
    const cache = new PublicStatusCache({ now: () => T });
    const answers = await Promise.all(Array.from({ length: count }, () => cache.badge(backend.adapter)));
    const kinds = answers.map((a) => a.kind);
    assert.deepEqual(kinds, Array(count).fill("ok"), `${count} badges at once: ${kinds}`);
    for (const answer of answers) {
      assert.ok(answer.kind === "ok");
      const monitor = answer.monitors.find((entry) => entry.id === m.id);
      assert.ok(monitor, "every badge finds its monitor");
      assert.ok(badgeSvg(monitor).includes(">Down</text>"), "every badge shows the rebuilt state");
      assert.equal(cache.cacheControl(answer), "public, max-age=60");
    }
    // Age the snapshot again for the next round.
    await backend.adapter
      .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', 0) WHERE key = 'public_snapshot'")
      .bind(T - 120_000)
      .run();
  }
});

both("a snapshot older than the public limit is never shown: a failed rebuild gives the grey unknown badge, and /api/status says 503", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-stale", name: "Stale one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const primed = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(primed.status, 200);
  // The snapshot is three days old, the monitor is now down, and the monitor read fails during the rebuild.
  await backend.adapter.prepare("UPDATE monitors SET state = 'down' WHERE id = ?").bind(m.id).run();
  const threeDaysAgo = Date.now() - 3 * 86_400_000;
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', 0) WHERE key = 'public_snapshot'")
    .bind(threeDaysAgo)
    .run();
  resetPublicStatusCache();
  const failing = slowAdapter(backend.adapter, 1, true);
  const grey = await badge(envFor(backend, failing), m.id);
  assert.equal(grey.status, 200, "200 so a page shows no broken image");
  assert.equal(grey.headers.get("cache-control"), "no-store");
  const body = await grey.text();
  assert.ok(body.includes(">unknown</text>"), "grey unknown badge");
  assert.ok(!body.includes(">Up</text>"), "never the old Up state");
  assert.ok(!body.includes("Stale one"), "no monitor name");
  // At the same moment the public endpoint answers 503, not the old state either.
  resetPublicStatusCache();
  const status = await app.fetch(new Request("https://canary.example/api/status"), envFor(backend, failing));
  assert.equal(status.status, 503);
});

both("while someone else rebuilds, a badge reads the stored row at most 5 times with a growing pause, then uses a snapshot within the limit or goes grey", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-wait", name: "Wait one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const primed = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(primed.status, 200);
  // Another request holds the claim just now; the snapshot is older than the rebuild interval (45 s) but within the 60 s limit.
  const age45 = Date.now() - 45_000;
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', ?) WHERE key = 'public_snapshot'")
    .bind(age45, Date.now())
    .run();
  resetPublicStatusCache();
  const meter = metered(backend.adapter);
  const started = Date.now();
  const within = await badge(envFor(backend, meter.adapter), m.id);
  const elapsed = Date.now() - started;
  assert.equal(within.status, 200);
  assert.ok((await within.text()).includes(">Up</text>"), "a snapshot within the public limit is served as /api/status would serve it");
  assert.match(within.headers.get("cache-control") ?? "", /^public, max-age=(\d+)$/);
  assert.equal(meter.queries(), 5, "at most five reads of the stored row");
  assert.ok(elapsed >= 450, `pauses grew between the reads (${elapsed} ms)`);
  // Now older than the limit: after the same five reads the badge is grey unknown, never the old state.
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', ?) WHERE key = 'public_snapshot'")
    .bind(Date.now() - 3 * 86_400_000, Date.now())
    .run();
  resetPublicStatusCache();
  const meter2 = metered(backend.adapter);
  const old = await badge(envFor(backend, meter2.adapter), m.id);
  assert.equal(old.status, 200);
  assert.equal(old.headers.get("cache-control"), "no-store");
  const oldBody = await old.text();
  assert.ok(oldBody.includes(">unknown</text>") && !oldBody.includes(">Up</text>") && !oldBody.includes("Wait one"));
  assert.equal(meter2.queries(), 5, "five reads, then the grey badge");
});

both("a badge at 300 or 900 s keeps the setting's cache time and never shows a state older than the setting allows", async (backend) => {
  for (const refresh of [300, 900] as const) {
    const env = envFor(backend);
    await backend.adapter.prepare("DELETE FROM settings WHERE key = 'public_snapshot'").run();
    const m = await insertMonitor(backend.adapter, { id: `mon-${refresh}`, name: "Setting one", state: "up" });
    await setVisibility(backend.adapter, "status");
    await setPublicRefreshSecondsStatement(backend.adapter, refresh).run();
    resetPublicStatusCache();
    resetVisibilityCache();
    const primed = await app.fetch(new Request("https://canary.example/api/status"), env);
    assert.equal(primed.status, 200);
    assert.match(primed.headers.get("cache-control") ?? "", new RegExp(`^public, max-age=(${refresh - 1}|${refresh})$`));
    const fresh = await badge(env, m.id);
    assert.equal(fresh.status, 200);
    assert.ok((await fresh.text()).includes(">Up</text>"));
    assert.match(fresh.headers.get("cache-control") ?? "", new RegExp(`^public, max-age=(${refresh - 1}|${refresh})$`));

    // Another request holds the claim: an answer just inside the setting is served, one past it is not.
    const within = Date.now() - (refresh - 5) * 1000;
    await backend.adapter
      .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', ?) WHERE key = 'public_snapshot'")
      .bind(within, Date.now())
      .run();
    resetPublicStatusCache();
    const served = await badge(env, m.id);
    assert.equal(served.status, 200);
    assert.ok((await served.text()).includes(">Up</text>"), `${refresh}: served within the setting`);
    assert.match(served.headers.get("cache-control") ?? "", /^public, max-age=(4|5)$/);

    const past = Date.now() - (refresh + 1) * 1000;
    await backend.adapter
      .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', ?) WHERE key = 'public_snapshot'")
      .bind(past, Date.now())
      .run();
    resetPublicStatusCache();
    const grey = await badge(env, m.id);
    assert.equal(grey.status, 200);
    assert.equal(grey.headers.get("cache-control"), "no-store");
    const greyBody = await grey.text();
    assert.ok(greyBody.includes(">unknown</text>") && !greyBody.includes(">Up</text>") && !greyBody.includes("Setting one"));
  }
});

both("a failed read or rebuild holds off both badges and /api/status for a few seconds, the same rule for both", async (backend) => {
  const m = await insertMonitor(backend.adapter, { id: "mon-hold", name: "Hold one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  // A failed badge rebuild sets the hold.
  const failing = slowAdapter(backend.adapter, 1, true);
  const grey = await badge(envFor(backend, failing), m.id);
  assert.equal(grey.status, 200);
  // The next badge request does not read the database at all and is grey.
  const meter = metered(backend.adapter);
  const again = await badge(envFor(backend, meter.adapter), m.id);
  assert.equal(again.status, 200);
  assert.ok((await again.text()).includes(">unknown</text>"));
  assert.equal(meter.queries(), 0, "no reads while the failure hold lasts");
  // /api/status obeys the same hold: 503 without reading.
  const status = await app.fetch(new Request("https://canary.example/api/status"), envFor(backend, meter.adapter));
  assert.equal(status.status, 503);
  assert.equal(meter.queries(), 0, "/api/status makes no reads during the hold");
  // The other way round: a failed /api/status rebuild holds off badges too.
  // (Start from no stored snapshot, so the public request rebuilds and fails rather than waiting for a claim.)
  await backend.adapter.prepare("DELETE FROM settings WHERE key = 'public_snapshot'").run();
  resetPublicStatusCache();
  const statusFail = await app.fetch(new Request("https://canary.example/api/status"), envFor(backend, failing));
  assert.equal(statusFail.status, 503);
  const meter2 = metered(backend.adapter);
  const held = await badge(envFor(backend, meter2.adapter), m.id);
  assert.equal(held.status, 200);
  assert.ok((await held.text()).includes(">unknown</text>"));
  assert.equal(meter2.queries(), 0, "badge makes no reads during the public failure hold");
});

both("a waiting badge reads the clock again on every try, so a newer claim by another request is not taken over", async (backend) => {
  await insertMonitor(backend.adapter, { id: "mon-claim", name: "Claim one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const primed = await app.fetch(new Request("https://canary.example/api/status"), envFor(backend));
  assert.equal(primed.status, 200);
  const stored = JSON.parse(
    (await backend.adapter.prepare("SELECT value FROM settings WHERE key = 'public_snapshot'").first<{ value: string }>())!.value,
  );
  const t0 = Date.now();
  stored.built_at = t0 - 3 * 86_400_000;
  stored.claimed_at = t0;
  let reads = 0;
  let updates = 0;
  // The cache clock reads t0 at the start and on the first try; from the second try on it is six seconds later,
  // as it would be after a slow database round trip. Another request claimed the rebuild at that later time.
  let clockCalls = 0;
  const cache = new PublicStatusCache({
    now: () => {
      clockCalls++;
      return clockCalls <= 2 ? t0 : t0 + 6_000;
    },
  });
  const adapter: DbAdapter = {
    prepare(sql: string): DbStatement {
      const statement: DbStatement = {
        bind: () => statement,
        first: async () => null,
        all: async () => {
          if (/SELECT value FROM settings/.test(sql)) {
            reads++;
            if (reads >= 2) stored.claimed_at = t0 + 6_000;
            return { results: [{ value: JSON.stringify(stored) }], meta: {} } as never;
          }
          return { results: [], meta: {} } as never;
        },
        run: async () => {
          if (/UPDATE settings/.test(sql)) updates++;
          return { meta: { changes: 1 }, results: [] } as never;
        },
      };
      return statement;
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const answer = await cache.badge(adapter);
  assert.equal(updates, 0, "the newer claim was not taken over");
  assert.equal(reads, BADGE_READS, "it read at most five times");
  assert.equal(answer.kind, "unknown", "the old snapshot is not shown, so the badge is grey");
});

both("a badge rebuild runs under the Worker's waitUntil()", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-keep", name: "Keep one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const primed = await app.fetch(new Request("https://canary.example/api/status"), env);
  assert.equal(primed.status, 200);
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', 0) WHERE key = 'public_snapshot'")
    .bind(Date.now() - 120_000)
    .run();
  resetPublicStatusCache();
  let kept: Promise<unknown> | undefined;
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      kept = promise;
    },
    passThroughOnException() {},
  };
  const response = await app.fetch(new Request(`https://canary.example/api/badge/${m.id}.svg`), env, ctx as never);
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes(">Up</text>"));
  assert.ok(kept instanceof Promise, "waitUntil was given the rebuild");
  await kept;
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
  // Even when every query after the snapshot read fails, the badge trusts the stored off at once.
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', 0) WHERE key = 'public_snapshot'")
    .bind(Date.now() - 120_000)
    .run();
  resetPublicStatusCache();
  const response = await badge(envFor(backend, failAfterRead(backend.adapter)), m.id);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not Found");
  assert.equal(response.headers.get("cache-control"), "no-store");
});


both("a stored off that was never built is not trusted: the first build can be claimed once the claim runs out, and never answers 404", async (backend) => {
  await insertMonitor(backend.adapter, { id: "mon-first", name: "First one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  // The placeholder a first claim leaves when its build fails: visibility off, never built (built_at 0).
  const t0 = Date.now();
  const placeholder = { built_at: 0, claimed_at: t0, dirty: 0, visibility: "off", history_day: 0, history_built_at: 0, history: {}, recent_built_at: 0, recent: {}, monitors: [] };
  await backend.adapter
    .prepare("INSERT INTO settings (key, value) VALUES ('public_snapshot', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(placeholder))
    .run();
  let now = t0 + 1000;
  const cache = new PublicStatusCache({ now: () => now });
  const waiting = await cache.badge(backend.adapter);
  assert.equal(waiting.kind, "unknown", "within the hold it is grey, never 404 from a placeholder that was never built");
  // Once the 15-second claim runs out the badge starts the first build itself.
  now = t0 + PUBLIC_CLAIM_MS + 1;
  const fresh = await cache.badge(backend.adapter);
  assert.equal(fresh.kind, "ok");
  assert.equal(fresh.kind === "ok" && fresh.monitors[0].name, "First one");
});

both("after a failed first build the badge recovers by itself once the database works again", async (backend) => {
  const m = await insertMonitor(backend.adapter, { id: "mon-recover", name: "Recover one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const t0 = Date.now();
  let now = t0;
  const cache = new PublicStatusCache({ now: () => now });
  // The first build fails while writing the monitor rows; the claim placeholder stays behind.
  const failing = slowAdapter(backend.adapter, 0, true);
  const failed = await cache.badge(failing);
  assert.equal(failed.kind, "unknown", "grey while the first build fails");
  // The database works again: once the claim runs out the next badge builds the snapshot and finds the monitor.
  now = t0 + PUBLIC_CLAIM_MS + 1;
  const recovered = await cache.badge(backend.adapter);
  assert.equal(recovered.kind, "ok", "the badge recovers without the public page being opened");
  assert.equal(recovered.kind === "ok" && recovered.monitors.some((entry) => entry.id === m.id), true);
});

both("the first badges on a fresh database never answer 404: fresh or grey, never not found", async (backend) => {
  const env = envFor(backend);
  const m = await insertMonitor(backend.adapter, { id: "mon-firstburst", name: "First burst", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const responses = await Promise.all(Array.from({ length: 5 }, () => badge(env, m.id)));
  assert.deepEqual(responses.map((r) => r.status), [200, 200, 200, 200, 200]);
  const bodies = await Promise.all(responses.map((r) => r.text()));
  for (const body of bodies) assert.ok(body.includes("First burst") || body.includes(">unknown</text>"), "fresh or grey, never 404");
  assert.ok(bodies.some((body) => body.includes("First burst")), "at least one badge built the first snapshot");
});

both("a claim on a built snapshot is held for 15 s, not 5 s", async (backend) => {
  await insertMonitor(backend.adapter, { id: "mon-hold15", name: "Hold one", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const T = Date.now();
  const primed = await new PublicStatusCache({ now: () => T }).get(backend.adapter, { sharePending: false });
  assert.equal(primed.kind, "ok");
  // Another request claimed 6 s ago; the snapshot is older than the 60 s limit.
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?, '$.claimed_at', ?) WHERE key = 'public_snapshot'")
    .bind(T - 120_000, T - 6_000)
    .run();
  const readRow = async (): Promise<{ built_at: number; claimed_at: number }> =>
    JSON.parse((await backend.adapter.prepare("SELECT value FROM settings WHERE key = 'public_snapshot'").first<{ value: string }>())!.value) as {
      built_at: number;
      claimed_at: number;
    };
  const before = await readRow();
  const answer = await new PublicStatusCache({ now: () => T }).badge(backend.adapter);
  assert.equal(answer.kind, "unknown", "6 s after another claim the badge does not take it over");
  const after = await readRow();
  assert.equal(after.claimed_at, before.claimed_at, "no new claim");
  assert.equal(after.built_at, before.built_at, "no rebuild");
});

both("a slow first build keeps its claim and is stored while badges ask during it", async (backend) => {
  const m = await insertMonitor(backend.adapter, { id: "mon-slowfirst", name: "Slow first", state: "up" });
  await setVisibility(backend.adapter, "status");
  resetPublicStatusCache();
  resetVisibilityCache();
  const T = Date.now();
  let now = T;
  let reached: () => void = () => {};
  const atMonitorRead = new Promise<void>((resolve) => (reached = resolve));
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let delayed = false;
  const slowFirst: DbAdapter = {
    prepare(query: string): DbStatement {
      const statement = backend.adapter.prepare(query);
      if (delayed || !/FROM monitors ORDER BY/.test(query)) return statement;
      delayed = true;
      const wrap = (inner: DbStatement): DbStatement => ({
        bind: (...values: unknown[]) => wrap(inner.bind(...values)),
        first: inner.first.bind(inner) as DbStatement["first"],
        all: (async () => {
          reached();
          await held;
          return inner.all();
        }) as DbStatement["all"],
        run: inner.run.bind(inner) as DbStatement["run"],
      });
      return wrap(statement);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const cache = new PublicStatusCache({ now: () => now });
  const first = cache.badge(slowFirst);
  await atMonitorRead;
  // The build has run 6 s, past the old 5 s first hold, and is still inside the 10 s limit.
  now = T + 6_000;
  const during = await cache.badge(slowAdapter(backend.adapter, 0, true));
  assert.equal(during.kind, "unknown", "a badge asking during the first build loses the claim");
  release();
  const built = await first;
  assert.equal(built.kind, "ok");
  const row = await backend.adapter.prepare("SELECT value FROM settings WHERE key = 'public_snapshot'").first<{ value: string }>();
  const saved = JSON.parse(row!.value) as { built_at: number; monitors: { id: string }[] };
  assert.ok(saved.built_at > 0, "the slow first build was stored");
  assert.equal(saved.monitors[0]?.id, m.id);
});
