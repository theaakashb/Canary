import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import {
  DAYS_SNAPSHOT_KEY,
  getMonitorWithDays,
  listMonitorsWithDays,
  monitorHistory,
  monitorUptime,
  type MonitorDays,
} from "../src/api/history.ts";
import { listMonitorRows } from "../src/api/monitors.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import { readAlertFailures } from "../src/alerts/test-alert.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import type { DbAdapter, DbResult, DbStatement } from "../src/db/types.ts";
import {
  DAY_MS,
  HOUR_MS,
  applyPush,
  dayStart,
  evaluateMonitor,
  hourStart,
  setMonitorPaused,
} from "../src/state/engine.ts";
import { createD1Backend, createSqliteBackend, insertMonitor, resetBackend, type TestBackend } from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const ORIGIN = "https://canary.example";
/** 12:30 UTC, away from the hour after midnight. */
const NOON = Date.UTC(2026, 11, 20, 12, 30);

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

function envFor(backend: TestBackend, overrides: Partial<ApiBindings> = {}): ApiBindings {
  return { DB: backend.adapter, ADMIN_TOKEN, TARGET: backend.name === "d1" ? "cloudflare" : "node", ...overrides };
}

async function call(env: ApiBindings, method: string, path: string, body?: unknown, token: string | null = ADMIN_TOKEN) {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
  );
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

/** Insert rollups as literal rows, 400 at a time (no bound parameters). */
async function insertRollups(
  adapter: DbAdapter,
  table: "rollup_daily" | "rollup_hourly",
  rows: readonly [string, number, number, number, number][],
): Promise<void> {
  const column = table === "rollup_daily" ? "day" : "hour";
  const statements: DbStatement[] = [];
  for (let index = 0; index < rows.length; index += 400) {
    const values = rows
      .slice(index, index + 400)
      .map(([id, bucket, up, degraded, down]) => `('${id}', ${bucket}, ${up}, ${degraded}, ${down})`)
      .join(", ");
    statements.push(
      adapter.prepare(`INSERT INTO ${table} (monitor_id, ${column}, up_ms, degraded_ms, down_ms) VALUES ${values}`),
    );
  }
  if (statements.length > 0) await adapter.batch(statements);
}

async function insertEvent(adapter: DbAdapter, id: string, from: string | null, to: string, at: number, message: string) {
  await adapter
    .prepare("INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, from, to, message, at)
    .run();
}

/** Counts the rows each query read and wrote, as D1 reports them. */
function meteredAdapter(adapter: DbAdapter): { adapter: DbAdapter; rowsRead(): number; rowsWritten(): number; reset(): void } {
  let read = 0;
  let written = 0;
  const originals = new WeakMap<DbStatement, DbStatement>();
  const count = (result: DbResult<unknown>): void => {
    read += result.meta.rows_read ?? 0;
    written += result.meta.rows_written ?? 0;
  };
  const wrap = (statement: DbStatement): DbStatement => {
    const wrapped: DbStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: (async () => {
        const result = await statement.all();
        count(result);
        return result.results[0] ?? null;
      }) as DbStatement["first"],
      all: async <T = Record<string, unknown>>() => {
        const result = await statement.all<T>();
        count(result);
        return result;
      },
      run: async <T = Record<string, unknown>>() => {
        const result = await statement.run<T>();
        count(result);
        return result;
      },
    };
    originals.set(wrapped, statement);
    return wrapped;
  };
  return {
    adapter: {
      prepare: (sql: string) => wrap(adapter.prepare(sql)),
      async batch<T = unknown>(statements: DbStatement[]) {
        const results = await adapter.batch<T>(statements.map((statement) => originals.get(statement) ?? statement));
        for (const result of results) count(result);
        return results;
      },
    },
    rowsRead: () => read,
    rowsWritten: () => written,
    reset() {
      read = 0;
      written = 0;
    },
  };
}

// ------------------------------------------------------------------- groups

both("a group name is tidied, joins an existing group ignoring case, and is never public", async (backend) => {
  const env = envFor(backend);
  const base = { type: "push", interval_seconds: 60 };
  const first = await call(env, "POST", "/api/v1/monitors", { ...base, name: "Watchdog - One", group: "  Web \t servers " });
  assert.equal(first.status, 201);
  const one = await json(first);
  assert.equal(one.group, "Web servers");

  const second = await json(await call(env, "POST", "/api/v1/monitors", { ...base, name: "Watchdog - Two", group: "web SERVERS" }));
  assert.equal(second.group, "Web servers");

  const none = await json(await call(env, "POST", "/api/v1/monitors", { ...base, name: "Watchdog - Three" }));
  assert.equal(none.group, null);
  const blank = await json(await call(env, "POST", "/api/v1/monitors", { ...base, name: "Watchdog - Four", group: "   " }));
  assert.equal(blank.group, null);

  for (const group of ["x".repeat(65), "bad\u0000name", "bidi\u202Ename", "half\uD800", "\u200D \u200D", 5]) {
    const refused = await call(env, "POST", "/api/v1/monitors", { ...base, name: "Watchdog - Bad", group });
    assert.equal(refused.status, 400, JSON.stringify(group));
  }
  assert.equal((await call(env, "POST", "/api/v1/monitors", { ...base, name: "Watchdog - Long", group: "é".repeat(64) })).status, 201);
  const emoji = await call(env, "POST", "/api/v1/monitors", { ...base, name: "Watchdog - Emoji", group: "Team \u{1F469}\u200D\u{1F4BB}" });
  assert.equal(emoji.status, 201);
  assert.equal((await json(emoji)).group, "Team \u{1F469}\u200D\u{1F4BB}");

  // Omitted on update keeps it; null clears it; the only member may change its case.
  const renamed = await json(await call(env, "PATCH", `/api/v1/monitors/${String(one.id)}`, { name: "Watchdog - Uno" }));
  assert.equal(renamed.group, "Web servers");
  const cleared = await json(await call(env, "PATCH", `/api/v1/monitors/${String(second.id)}`, { group: null }));
  assert.equal(cleared.group, null);
  const recased = await json(await call(env, "PATCH", `/api/v1/monitors/${String(one.id)}`, { group: "WEB servers" }));
  assert.equal(recased.group, "WEB servers");
  const joined = await json(await call(env, "PATCH", `/api/v1/monitors/${String(none.id)}`, { group: "web servers" }));
  assert.equal(joined.group, "WEB servers");

  // Monitors created in the same millisecond are listed in id order, so compare by name.
  const list = await json(await call(env, "GET", "/api/v1/monitors"));
  const byName = (a: [string, string | null], b: [string, string | null]) => a[0].localeCompare(b[0]);
  assert.deepEqual(
    (list.monitors as { name: string; group: string | null }[])
      .map((monitor): [string, string | null] => [monitor.name, monitor.group])
      .sort(byName),
    ([
      ["Watchdog - Uno", "WEB servers"],
      ["Watchdog - Two", null],
      ["Watchdog - Three", "WEB servers"],
      ["Watchdog - Four", null],
      ["Watchdog - Long", "é".repeat(64)],
      ["Watchdog - Emoji", "Team \u{1F469}\u200D\u{1F4BB}"],
    ] as [string, string | null][]).sort(byName),
  );

  assert.equal((await call(env, "PATCH", "/api/v1/settings", { visibility: "details" })).status, 200);
  const publicAnswer = await call(env, "GET", "/api/status", undefined, null);
  assert.equal(publicAnswer.status, 200);
  const text = await publicAnswer.text();
  assert.doesNotMatch(text, /group|WEB servers|days|uptime_30d/);
});

// --------------------------------------------------------- 30 days, list

/** A monitor with 3 days of rollups, some downtime, and an open hour. */
async function seedMonitor(adapter: DbAdapter, now: number, id: string, created: number) {
  const today = dayStart(now);
  await insertMonitor(adapter, {
    id,
    created_at: created,
    state: "up",
    open_hour: hourStart(now),
    up_ms: 60_000,
    degraded_ms: 0,
    down_ms: 30_000,
  });
  await insertRollups(adapter, "rollup_daily", [
    [id, today - 40 * DAY_MS, 1000, 0, 0], // outside the 30 days
    [id, today - 29 * DAY_MS, 3_600_000, 0, 0], // first of the 30
    [id, today - 5 * DAY_MS, 80_000_000, 400_000, 6_000_000],
    [id, today - DAY_MS, 86_400_000, 0, 0],
    [id, today, 40_000_000, 0, 0],
  ]);
}

both("the list gives 30 days, no data as null, the open hour in today, and the same as one monitor", async (backend) => {
  const now = NOON;
  const today = dayStart(now);
  await seedMonitor(backend.adapter, now, "m-a", 1);
  await insertMonitor(backend.adapter, { id: "m-empty", created_at: 2 });

  const { rows, days } = await listMonitorsWithDays(backend.adapter, now);
  assert.deepEqual(rows.map((row) => row.id), ["m-a", "m-empty"]);
  const a = days.get("m-a")!;
  assert.equal(a.days_start, today - 29 * DAY_MS);
  assert.equal(a.days.length, 30);
  assert.deepEqual(a.days[0], { up_ms: 3_600_000, degraded_ms: 0, down_ms: 0 });
  assert.deepEqual(a.days[24], { up_ms: 80_000_000, degraded_ms: 400_000, down_ms: 6_000_000 });
  assert.deepEqual(a.days[28], { up_ms: 86_400_000, degraded_ms: 0, down_ms: 0 });
  assert.deepEqual(a.days[29], { up_ms: 40_060_000, degraded_ms: 0, down_ms: 30_000 });
  assert.equal(a.days.filter((day) => day === null).length, 26);
  const up = 3_600_000 + 80_000_000 + 86_400_000 + 40_060_000;
  const total = up + 400_000 + 6_000_000 + 30_000;
  assert.ok(a.uptime_30d !== null);
  assert.ok(Math.abs(a.uptime_30d.up - up / total) < 1e-12);
  assert.ok(Math.abs(a.uptime_30d.down - 6_030_000 / total) < 1e-12);

  // No data is never uptime.
  const empty = days.get("m-empty")!;
  assert.equal(empty.uptime_30d, null);
  assert.ok(empty.days.every((day) => day === null));

  // One monitor, read directly, gives the same.
  const single = await getMonitorWithDays(backend.adapter, "m-a", now);
  assert.deepEqual(single?.days, a);
  assert.equal(await getMonitorWithDays(backend.adapter, "missing", now), null);

  // A second list uses the stored copy and writes nothing.
  const meter = meteredAdapter(backend.adapter);
  const again = await listMonitorsWithDays(meter.adapter, now + 60_000);
  assert.deepEqual(again.days.get("m-a"), a);
  assert.equal(meter.rowsWritten(), 0);
});

both("days settle an hour after midnight and the copy is rebuilt when the day changes or after 6 h", async (backend) => {
  const midnight = Date.UTC(2026, 11, 21);
  const id = "m-night";
  await insertMonitor(backend.adapter, { id, created_at: 1, open_hour: midnight - HOUR_MS, up_ms: 3_600_000 });
  await insertRollups(backend.adapter, "rollup_daily", [[id, midnight - DAY_MS, 82_800_000, 0, 0]]);

  // 00:10: yesterday's last hour is still in the monitor row, and counts.
  const early = await listMonitorsWithDays(backend.adapter, midnight + 10 * 60_000);
  assert.deepEqual(early.days.get(id)!.days[28], { up_ms: 86_400_000, degraded_ms: 0, down_ms: 0 });
  assert.equal(early.days.get(id)!.days[29], null);

  // The tick closes the hour: rollup in, row counters out. Yesterday is read live, so it is right.
  await backend.adapter.batch([
    backend.adapter.prepare("UPDATE rollup_daily SET up_ms = 86400000 WHERE monitor_id = ?").bind(id),
    backend.adapter.prepare("UPDATE monitors SET open_hour = ?, up_ms = 600000 WHERE id = ?").bind(midnight, id),
  ]);
  const later = await listMonitorsWithDays(backend.adapter, midnight + 20 * 60_000);
  assert.deepEqual(later.days.get(id)!.days[28], { up_ms: 86_400_000, degraded_ms: 0, down_ms: 0 });
  assert.deepEqual(later.days.get(id)!.days[29], { up_ms: 600_000, degraded_ms: 0, down_ms: 0 });

  const stored = async () =>
    JSON.parse(
      (await backend.adapter.prepare("SELECT value FROM settings WHERE key = ?").bind(DAYS_SNAPSHOT_KEY).first<{ value: string }>())!.value,
    ) as { cutoff: number; built_at: number };
  assert.equal((await stored()).cutoff, midnight - DAY_MS);

  // After 01:00 the copy holds yesterday.
  const settled = await listMonitorsWithDays(backend.adapter, midnight + 2 * HOUR_MS);
  assert.deepEqual(settled.days.get(id)!.days[28], { up_ms: 86_400_000, degraded_ms: 0, down_ms: 0 });
  assert.equal((await stored()).cutoff, midnight);
  const builtAt = (await stored()).built_at;

  // A gap closed late changes a settled day; the copy catches up within 6 h.
  await backend.adapter.prepare("UPDATE rollup_daily SET down_ms = 1000 WHERE monitor_id = ?").bind(id).run();
  const before6h = await listMonitorsWithDays(backend.adapter, builtAt + 5 * HOUR_MS);
  assert.equal(before6h.days.get(id)!.days[28]!.down_ms, 0);
  const after6h = await listMonitorsWithDays(backend.adapter, builtAt + 6 * HOUR_MS);
  assert.equal(after6h.days.get(id)!.days[28]!.down_ms, 1000);

  // A copy from the future (clock set back) is not trusted.
  await backend.adapter
    .prepare("UPDATE settings SET value = json_set(value, '$.built_at', ?) WHERE key = ?")
    .bind(builtAt + 7 * DAY_MS, DAYS_SNAPSHOT_KEY)
    .run();
  await listMonitorsWithDays(backend.adapter, builtAt + 6 * HOUR_MS + 60_000);
  assert.equal((await stored()).built_at, builtAt + 6 * HOUR_MS + 60_000);
});

// -------------------------------------------- a settled day written late

/** Running scheduler at `at`, so no time counts as Canary not running. */
const running = (at: number) => ({ lastRunAt: at });

async function assertListMatchesOne(adapter: DbAdapter, now: number, id: string): Promise<MonitorDays> {
  const list = (await listMonitorsWithDays(adapter, now)).days.get(id)!;
  const one = (await getMonitorWithDays(adapter, id, now))!.days;
  assert.deepEqual(list, one);
  return list;
}

both("a pause across midnight that ends the next morning shows its outage in the list at once", async (backend) => {
  const midnight = Date.UTC(2026, 11, 21);
  const id = "m-pause";
  const MIN = 60_000;
  await insertMonitor(backend.adapter, { id, created_at: 1, interval_seconds: 7_200, grace_seconds: 7_200 });
  await applyPush(backend.adapter, id, { status: "up", at: midnight - 120 * MIN }, running(midnight - 120 * MIN));
  await applyPush(backend.adapter, id, { status: "down", message: "HTTP 503", at: midnight - 60 * MIN }, running(midnight - 60 * MIN));
  assert.ok((await setMonitorPaused(backend.adapter, id, true, midnight - 20 * MIN, running(midnight - 20 * MIN))).ok);

  // 08:00, still paused: the 23:00 hour is in the monitor row, and counts.
  const paused = await assertListMatchesOne(backend.adapter, midnight + 8 * HOUR_MS, id);
  assert.deepEqual(paused.days[28], { up_ms: 60 * MIN, degraded_ms: 0, down_ms: 40 * MIN });

  // 08:01, resumed: the hour moves into yesterday's rollup, which the stored copy did not have.
  assert.ok((await setMonitorPaused(backend.adapter, id, false, midnight + 8 * HOUR_MS + MIN, running(midnight + 8 * HOUR_MS + MIN))).ok);
  // A push or tick after the resume closes the hour that was open since 23:00.
  assert.ok((await applyPush(backend.adapter, id, { status: "up", at: midnight + 8 * HOUR_MS + 2 * MIN }, running(midnight + 8 * HOUR_MS + 2 * MIN))).ok);
  assert.equal((await backend.adapter.prepare("SELECT open_hour FROM monitors WHERE id = ?").bind(id).first<{ open_hour: number }>())?.open_hour, midnight + 8 * HOUR_MS);
  const resumed = await assertListMatchesOne(backend.adapter, midnight + 8 * HOUR_MS + 6 * MIN, id);
  assert.deepEqual(resumed.days[28], { up_ms: 60 * MIN, degraded_ms: 0, down_ms: 40 * MIN });
  assert.ok(resumed.uptime_30d !== null && resumed.uptime_30d.down > 0);
});

both("an hour closed after Canary was not running past midnight reaches the list at once", async (backend) => {
  const midnight = Date.UTC(2026, 11, 21);
  const id = "m-gap";
  const MIN = 60_000;
  await insertMonitor(backend.adapter, { id, created_at: 1, interval_seconds: 7_200, grace_seconds: 7_200 });
  await applyPush(backend.adapter, id, { status: "down", at: midnight - 30 * MIN }, running(midnight - 30 * MIN));
  // 03:00: a list builds the copy; nothing of the 23:00 hour is credited yet.
  const before = await assertListMatchesOne(backend.adapter, midnight + 3 * HOUR_MS, id);
  assert.equal(before.days[28], null);
  // 03:05: Canary is back; its first evaluation closes the hours since 23:30.
  assert.ok((await evaluateMonitor(backend.adapter, id, midnight + 3 * HOUR_MS + 5 * MIN, running(midnight - 29 * MIN))).ok);
  const after = await assertListMatchesOne(backend.adapter, midnight + 3 * HOUR_MS + 6 * MIN, id);
  assert.deepEqual(after.days[28], { up_ms: 0, degraded_ms: 0, down_ms: 30 * MIN });
});

for (const stored of ["missing", "stale", "from the day before", "current but 6 h old"] as const) {
  both(`a late write while the list rebuilds a copy that is ${stored} is not lost`, async (backend) => {
    const midnight = Date.UTC(2026, 11, 21);
    const MIN = 60_000;
    const id = "m-race";
    const now = midnight + 8 * HOUR_MS + 6 * MIN;
    await insertMonitor(backend.adapter, { id, created_at: 1, interval_seconds: 7_200, grace_seconds: 7_200 });
    await applyPush(backend.adapter, id, { status: "down", at: midnight - 60 * MIN }, running(midnight - 60 * MIN));
    assert.ok((await setMonitorPaused(backend.adapter, id, true, midnight - 20 * MIN, running(midnight - 20 * MIN))).ok);
    if (stored !== "missing") {
      const builtAt = stored === "from the day before" ? midnight - 2 * HOUR_MS : stored === "stale" ? now - MIN : now - 6 * HOUR_MS;
      await listMonitorsWithDays(backend.adapter, builtAt);
      if (stored === "stale") {
        await backend.adapter
          .prepare("UPDATE settings SET value = json_set(value, '$.stale', 1) WHERE key = ?")
          .bind(DAYS_SNAPSHOT_KEY)
          .run();
      }
    }
    // The 23:00 hour is closed (a resume and a push) right after the list's
    // rebuild has read the database, before anything else happens.
    let landed = false;
    const racing: DbAdapter = {
      prepare: (sql) => backend.adapter.prepare(sql),
      async batch<T = unknown>(statements: DbStatement[]) {
        const results = await backend.adapter.batch<T>(statements);
        if (statements.length === 3 && !landed) {
          landed = true;
          assert.ok((await setMonitorPaused(backend.adapter, id, false, now - 5 * MIN, running(now - 5 * MIN))).ok);
          assert.ok((await applyPush(backend.adapter, id, { status: "up", at: now - 4 * MIN }, running(now - 4 * MIN))).ok);
        }
        return results;
      },
    };
    await listMonitorsWithDays(racing, now);
    assert.ok(landed, "the list rebuilt its copy");
    const after = await assertListMatchesOne(backend.adapter, now + MIN, id);
    assert.deepEqual(after.days[28], { up_ms: 0, degraded_ms: 0, down_ms: 40 * MIN });
  });
}

both("the list answers when the copy cannot be stored, and ignores a damaged copy", async (backend) => {
  const now = NOON;
  const id = "m-store";
  await insertMonitor(backend.adapter, { id, created_at: 1 });
  await insertRollups(backend.adapter, "rollup_daily", [[id, dayStart(now) - 2 * DAY_MS, 1_000, 0, 0]]);
  const readOnly: DbAdapter = {
    prepare: (sql) => {
      if (/^\s*(INSERT INTO|UPDATE) settings/.test(sql)) throw new Error("attempt to write a readonly database");
      return backend.adapter.prepare(sql);
    },
    batch: (statements) => backend.adapter.batch(statements),
  };
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    const answer = await listMonitorsWithDays(readOnly, now);
    assert.deepEqual(answer.days.get(id)!.days[27], { up_ms: 1_000, degraded_ms: 0, down_ms: 0 });
    const viaApi = await call(envFor(backend, { DB: readOnly }), "GET", "/api/v1/monitors");
    assert.equal(viaApi.status, 200);
  } finally {
    console.error = original;
  }
  assert.ok(errors.length >= 1);

  const cutoff = dayStart(now);
  for (const damaged of [{ [id]: 5 }, { [id]: [null] }, { [id]: null }, { [id]: [[1, 2, "3", 4]] }, []]) {
    await backend.adapter
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .bind(DAYS_SNAPSHOT_KEY, JSON.stringify({ v: 1, cutoff, built_at: now, monitors: damaged }))
      .run();
    const answer = await listMonitorsWithDays(backend.adapter, now + 1_000);
    assert.deepEqual(answer.days.get(id)!.days[27], { up_ms: 1_000, degraded_ms: 0, down_ms: 0 }, JSON.stringify(damaged));
  }
});

// --------------------------------------------------- one monitor: uptime

both("uptime over 24 hours, 7 and 30 days, and the latest changes with the recovery's spell", async (backend) => {
  const now = NOON;
  const hour = hourStart(now);
  const id = "m-u";
  await insertMonitor(backend.adapter, { id, open_hour: hour, up_ms: 1_000, degraded_ms: 0, down_ms: 0 });
  await insertRollups(backend.adapter, "rollup_hourly", [
    [id, hour - HOUR_MS, 3_000, 0, 1_000], // in 24 h
    [id, hour - 23 * HOUR_MS, 0, 500, 0], // the oldest hour in 24 h: the open hour plus the 23 before it
    [id, hour - 24 * HOUR_MS, 0, 0, 2_000], // a 25th hour: in 7 d only
    [id, hour - 30 * HOUR_MS, 0, 0, 4_000], // in 7 d only
    [id, hour - 200 * HOUR_MS, 0, 0, 99_000], // too old
  ]);
  await insertRollups(backend.adapter, "rollup_daily", [[id, dayStart(now) - 3 * DAY_MS, 6_000, 2_000, 0]]);
  const t0 = now - 5 * HOUR_MS;
  await insertEvent(backend.adapter, id, null, "up", t0, "");
  await insertEvent(backend.adapter, id, "up", "down", t0 + 60_000, "HTTP 503");
  await insertEvent(backend.adapter, id, "down", "degraded", t0 + 120_000, "slow");
  await insertEvent(backend.adapter, id, "degraded", "up", t0 + 3_960_000, "");

  const answer = await monitorUptime(backend.adapter, id, now);
  assert.ok(answer !== null);
  assert.deepEqual(answer.uptime["24h"], { up: 4_000 / 5_500, degraded: 500 / 5_500, down: 1_000 / 5_500 });
  assert.deepEqual(answer.uptime["7d"], { up: 4_000 / 11_500, degraded: 500 / 11_500, down: 7_000 / 11_500 });
  assert.deepEqual(answer.uptime["30d"], { up: 7_000 / 9_000, degraded: 2_000 / 9_000, down: 0 });
  assert.deepEqual(answer.changes, [
    { at: t0 + 3_960_000, from: "degraded", to: "up", message: "", since_change_ms: 3_900_000 },
    { at: t0 + 120_000, from: "down", to: "degraded", message: "slow", since_change_ms: null },
    { at: t0 + 60_000, from: "up", to: "down", message: "HTTP 503", since_change_ms: null },
    { at: t0, from: null, to: "up", message: "", since_change_ms: null },
  ]);

  await insertMonitor(backend.adapter, { id: "m-new" });
  assert.deepEqual(await monitorUptime(backend.adapter, "m-new", now), {
    uptime: { "24h": null, "7d": null, "30d": null },
    changes: [],
  });
  assert.equal(await monitorUptime(backend.adapter, "missing", now), null);
});

both("history gives 168 hours and 365 days, oldest first, the open hour last", async (backend) => {
  const now = NOON;
  const hour = hourStart(now);
  const id = "m-h";
  await insertMonitor(backend.adapter, { id, open_hour: hour, up_ms: 500, degraded_ms: 0, down_ms: 0 });
  await insertRollups(backend.adapter, "rollup_hourly", [[id, hour - 167 * HOUR_MS, 1, 2, 3]]);
  await insertRollups(backend.adapter, "rollup_daily", [
    [id, dayStart(now) - 364 * DAY_MS, 7, 8, 9],
    [id, dayStart(now) - 365 * DAY_MS, 1, 1, 1],
  ]);
  const answer = await monitorHistory(backend.adapter, id, now);
  assert.ok(answer !== null);
  assert.equal(answer.hours.length, 168);
  assert.equal(answer.hours_start, hour - 167 * HOUR_MS);
  assert.deepEqual(answer.hours[0], { up_ms: 1, degraded_ms: 2, down_ms: 3 });
  assert.deepEqual(answer.hours[167], { up_ms: 500, degraded_ms: 0, down_ms: 0 });
  assert.equal(answer.days.length, 365);
  assert.equal(answer.days_start, dayStart(now) - 364 * DAY_MS);
  assert.deepEqual(answer.days[0], { up_ms: 7, degraded_ms: 8, down_ms: 9 });
  assert.deepEqual(answer.days[364], { up_ms: 500, degraded_ms: 0, down_ms: 0 });
  assert.equal(answer.days.filter((day) => day !== null).length, 2);
  assert.equal(await monitorHistory(backend.adapter, "missing", now), null);
});

// ------------------------------------------------------------------ routes

both("the new routes need the admin token and answer through the API", async (backend) => {
  const env = envFor(backend);
  const created = await json(
    await call(env, "POST", "/api/v1/monitors", { name: "Watchdog - Example", type: "push", interval_seconds: 60 }),
  );
  const id = String(created.id);
  assert.equal((created.days as unknown[]).length, 30);
  assert.equal(created.uptime_30d, null);
  for (const path of [`/api/v1/monitors/${id}/uptime`, `/api/v1/monitors/${id}/history`, "/api/v1/installation"]) {
    assert.equal((await call(env, "GET", path, undefined, null)).status, 401, path);
    const answer = await call(env, "GET", path);
    assert.equal(answer.status, 200, path);
    assert.equal(answer.headers.get("cache-control"), "no-store");
  }
  assert.equal((await call(env, "GET", "/api/v1/monitors/missing/uptime")).status, 404);
  assert.equal((await call(env, "GET", "/api/v1/monitors/missing/history")).status, 404);
  const one = await json(await call(env, "GET", `/api/v1/monitors/${id}`));
  const list = await json(await call(env, "GET", "/api/v1/monitors"));
  assert.deepEqual((list.monitors as unknown[])[0], one);
  const paused = await json(await call(env, "POST", "/api/v1/monitors/pause"));
  assert.equal(((paused.monitors as Record<string, unknown>[])[0].days as unknown[]).length, 30);
});

both("the installation's facts and limits, without the heartbeat's URL", async (backend) => {
  const heartbeat = "https://heartbeat.example.com/ping/secret-part";
  await insertMonitor(backend.adapter, { type: "pull", url: "https://example.com", interval_seconds: 60 });
  await insertMonitor(backend.adapter, { type: "pull", url: "https://example.com", interval_seconds: 120, follow_redirects: 1 });
  await insertMonitor(backend.adapter, { type: "push", interval_seconds: 30 });
  await insertMonitor(backend.adapter, { type: "pull", url: "https://example.com", interval_seconds: 60, paused: 1 });
  await insertMonitor(backend.adapter, { type: "pull", url: "https://example.com", interval_seconds: 60, paused: 1, paused_until: NOON });

  const cloudflare = await call(envFor(backend, { TARGET: "cloudflare", HEARTBEAT_URL: heartbeat }), "GET", "/api/v1/installation");
  const text = await cloudflare.text();
  assert.doesNotMatch(text, /heartbeat\.example|secret-part/);
  assert.deepEqual(JSON.parse(text), {
    platform: "cloudflare",
    min_interval_seconds: 60,
    max_timeout_ms: 8000,
    max_push_limit_per_hour: 120,
    web_checks_per_minute: { used: 4, allowed: 40 },
    results_per_minute: { used: 6, allowed: 50 },
    keyword_checks_per_minute: { used: 0, allowed: 4 },
    keyword_body_limit_bytes: 65536,
    unverified_certificates: false,
    heartbeat_configured: true,
  });
  // Many unrelated intervals: the figure stays a number.
  const primes: number[] = [];
  for (let candidate = 10_000_001; primes.length < 45; candidate += 2) {
    let prime = true;
    for (let divisor = 3; divisor * divisor <= candidate; divisor += 2) {
      if (candidate % divisor === 0) {
        prime = false;
        break;
      }
    }
    if (prime) primes.push(candidate);
  }
  for (const interval of primes) await insertMonitor(backend.adapter, { type: "push", interval_seconds: interval });
  const many = await json(await call(envFor(backend, { TARGET: "node" }), "GET", "/api/v1/installation"));
  assert.ok(Number.isFinite((many.results_per_minute as { used: number }).used));
  await backend.adapter.prepare("DELETE FROM monitors WHERE interval_seconds > 7000000").run();
  const node = await json(await call(envFor(backend, { TARGET: "node", HEARTBEAT_URL: "  " }), "GET", "/api/v1/installation"));
  assert.deepEqual(node, {
    platform: "node",
    min_interval_seconds: 10,
    max_timeout_ms: 30000,
    max_push_limit_per_hour: 86400,
    web_checks_per_minute: { used: 4, allowed: null },
    results_per_minute: { used: 6, allowed: null },
    keyword_checks_per_minute: { used: 0, allowed: null },
    keyword_body_limit_bytes: 1048576,
    unverified_certificates: true,
    heartbeat_configured: false,
  });
});

// -------------------------------------------------------------- rows read

test("rows read on D1 with 50 monitors and 400 days of history", async () => {
  // A fixed clock for every measured call, and history up to it, so today's
  // rollups exist and are read, whatever the time of day the test runs.
  const now = NOON;
  const today = dayStart(now);
  const hour = hourStart(now);
  const ids: string[] = [];
  for (let index = 0; index < 50; index += 1) {
    const id = `m-${String(index).padStart(2, "0")}`;
    ids.push(id);
    await insertMonitor(d1.adapter, { id, created_at: index, state: "up", open_hour: hour, up_ms: 60_000 });
  }
  const daily: [string, number, number, number, number][] = [];
  const hourly: [string, number, number, number, number][] = [];
  for (const id of ids) {
    for (let day = 0; day < 400; day += 1) daily.push([id, today - day * DAY_MS, 86_000_000, 300_000, 100_000]);
    for (let back = 1; back <= 168; back += 1) hourly.push([id, hour - back * HOUR_MS, 3_590_000, 10_000, 0]);
  }
  await insertRollups(d1.adapter, "rollup_daily", daily);
  await insertRollups(d1.adapter, "rollup_hourly", hourly);
  for (let index = 0; index < 100; index += 1) {
    await insertEvent(d1.adapter, ids[0], index % 2 ? "up" : "down", index % 2 ? "down" : "up", now - (100 - index) * 60_000, "");
  }

  const meter = meteredAdapter(d1.adapter);
  const measure = async (run: () => Promise<unknown>) => {
    meter.reset();
    await run();
    return { read: meter.rowsRead(), written: meter.rowsWritten() };
  };
  // What `GET /api/v1/monitors` does at a given time: the monitors with their days, then their alert status.
  const list = async (at: number) => {
    const { rows, days } = await listMonitorsWithDays(meter.adapter, at);
    await readAlertFailures(meter.adapter, rows.map((row) => row.id));
    return days;
  };
  // What the list read before the 30 days: the monitor rows and their alert status.
  const without = await measure(async () => {
    await listMonitorRows(meter.adapter);
    await readAlertFailures(meter.adapter, ids);
  });
  let days = new Map<string, MonitorDays>();
  const rebuild = await measure(async () => {
    days = await list(now);
  });
  const refresh = await measure(() => list(now + 30_000));
  const one = await measure(async () => {
    await getMonitorWithDays(meter.adapter, ids[0], now);
    await readAlertFailures(meter.adapter, [ids[0]]);
  });
  const uptime = await measure(() => monitorUptime(meter.adapter, ids[0], now));
  const history = await measure(() => monitorHistory(meter.adapter, ids[0], now));
  const installation = await measure(() => call(envFor(d1, { DB: meter.adapter }), "GET", "/api/v1/installation"));
  // The hour after midnight, when yesterday is read live too.
  const afterMidnight = await measure(() => list(today + 30 * 60_000));
  const afterMidnightWarm = await measure(() => list(today + 31 * 60_000));
  console.log(
    JSON.stringify({ without, rebuild, refresh, afterMidnight, afterMidnightWarm, one, uptime, history, installation }),
  );

  // The data was really there: every monitor has all 30 days, today included.
  for (const id of ids) assert.ok(days.get(id)!.days.every((day) => day !== null));
  assert.equal(refresh.written, 0);
  assert.equal(afterMidnightWarm.written, 0);
  // A refresh reads the monitors with today's rollup each, the stored copy and the alert status, never 30 days.
  assert.ok(refresh.read >= 140 && refresh.read <= 165, `a refresh read ${refresh.read} rows`);
  assert.ok(afterMidnightWarm.read >= 190 && afterMidnightWarm.read <= 215, `after midnight ${afterMidnightWarm.read} rows`);
  // A rebuild reads 29 settled days of every monitor and the monitor rows twice.
  assert.ok(rebuild.read >= 1_800 && rebuild.read <= 1_900, `a rebuild read ${rebuild.read} rows`);
  assert.ok(afterMidnight.read >= 1_850 && afterMidnight.read <= 2_000, `a rebuild after midnight read ${afterMidnight.read} rows`);
  assert.equal(rebuild.written, 2); // the stored copy's first write: the row and its key
  assert.equal(afterMidnight.written, 1);
  assert.ok(one.read >= 30 && one.read <= 40, `one monitor read ${one.read} rows`);
  assert.ok(uptime.read >= 230 && uptime.read <= 250, `uptime read ${uptime.read} rows`);
  assert.ok(history.read >= 525 && history.read <= 545, `history read ${history.read} rows`);
  assert.ok(installation.read <= 60, `installation read ${installation.read} rows`);
});
