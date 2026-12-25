import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { INITIAL_SCHEMA_SQL, applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter } from "../src/db/sqlite.ts";
import type { DbAdapter, DbResult, DbStatement } from "../src/db/types.ts";
import { HOUR_MS, OUTAGE_GAP_MS, RETENTION, applyPush, type MonitorRecord, type ResultEntry } from "../src/state/engine.ts";
import { runHttpCheck, type FetchLike } from "../src/scheduler/http-check.ts";
import { readSchedulerContext, readSchedulerLastRunAt } from "../src/scheduler/last-run.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS, type TickLimits } from "../src/scheduler/limits.ts";
import { startNodeScheduler } from "../src/scheduler/node-timer.ts";
import { checkTarget, isPrivateHostname } from "../src/scheduler/target.ts";
import { planChecks, retentionBatch, runTick, type TickReport } from "../src/scheduler/tick.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  getDailyRollups,
  getEvents,
  getHourlyRollups,
  getMonitor,
  insertMonitor,
  recordingAdapter,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";
import { startTargets, type FakeTargets } from "./helpers/targets.ts";

const SEC = 1000;
const MIN = 60_000;
const DAY = 86_400_000;
/** 2023-11-15T00:00:00Z, aligned to an hour and a day. */
const H = 1_700_006_400_000;
/** Short fake timeouts keep the suite fast; the ratios match the real limits. */
const TIMEOUT = 200;

/** Cloudflare's limits with short timeouts, and local targets allowed so the fake targets can be reached. */
const CF: TickLimits = {
  ...CLOUDFLARE_LIMITS,
  maxTimeoutMs: TIMEOUT,
  // Room for local D1's latency before the checks start.
  deadlineMs: 7 * TIMEOUT + 1000,
  allowPrivateTargets: true,
};
const NODE: TickLimits = { ...NODE_LIMITS, maxTimeoutMs: TIMEOUT, deadlineMs: 10 * TIMEOUT };

let d1: TestBackend;
let sqlite: TestBackend;
let targets: FakeTargets;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
  targets = await startTargets();
});

after(async () => {
  await d1.close();
  await sqlite.close();
  await targets.close();
});

beforeEach(async () => {
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter
      .prepare(
        "UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1",
      )
      .run();
  }
  targets.reset();
});

function both(name: string, fn: (adapter: DbAdapter, backend: "d1" | "sqlite") => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter, "d1"));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter, "sqlite"));
}

async function setLastRun(adapter: DbAdapter, at: number | null): Promise<void> {
  await adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(at).run();
}

async function schedulerRow(adapter: DbAdapter) {
  const row = await adapter
    .prepare("SELECT * FROM scheduler_state WHERE id = 1")
    .first<{ last_run_at: number | null; lease_id: string | null; lease_until: number }>();
  assert.ok(row);
  return row;
}

/** A pull monitor that was up at `checkedAt` (or never checked when null). */
async function insertPull(
  adapter: DbAdapter,
  id: string,
  url: string,
  checkedAt: number | null,
  seed: Partial<MonitorRecord> = {},
): Promise<MonitorRecord> {
  const checked =
    checkedAt === null
      ? {}
      : {
          own_state: "up" as const,
          state: "up" as const,
          last_state: "up" as const,
          own_at: checkedAt,
          deadline_at: checkedAt + 70 * SEC,
          evaluated_at: checkedAt,
          open_hour: Math.floor(checkedAt / HOUR_MS) * HOUR_MS,
        };
  return insertMonitor(adapter, {
    id,
    type: "pull",
    url,
    interval_seconds: 60,
    grace_seconds: 10,
    timeout_ms: TIMEOUT,
    ...checked,
    ...seed,
  });
}

function results(row: MonitorRecord): ResultEntry[] {
  return JSON.parse(row.results) as ResultEntry[];
}

function hitsFor(tag: string): number {
  let count = 0;
  for (const [key, value] of targets.hits) if (key.includes(`m=${tag}&`) || key.endsWith(`m=${tag}`)) count += value;
  return count;
}

async function tick(adapter: DbAdapter, now: number, limits: TickLimits, extra: { fetch?: FetchLike } = {}): Promise<TickReport> {
  return runTick(adapter, { limits, now, ...extra });
}

// ------------------------------------------------------------ the cap

both("a tick with 100 due monitors runs 40 on Cloudflare, and the rest on later ticks, oldest first", async (adapter) => {
  const order: string[] = [];
  for (let index = 0; index < 100; index++) {
    const id = `m${String(index).padStart(3, "0")}`;
    // Shuffled ages: the oldest result is not the first id.
    const age = (index * 37) % 100;
    await insertPull(adapter, id, targets.url(`/ok?m=${id}`), H - 10 * MIN - age * SEC);
    order.push(id);
  }
  const byAge = [...order].sort((a, b) => ((Number(b.slice(1)) * 37) % 100) - ((Number(a.slice(1)) * 37) % 100));
  await setLastRun(adapter, H - MIN);

  const first = await tick(adapter, H, CF);
  assert.equal(first.due, 100);
  assert.equal(first.checks, 40);
  assert.equal(first.deferred, 60);
  assert.equal(first.subrequests, 40);
  assert.equal(targets.total(), 40);
  for (const id of byAge.slice(0, 40)) assert.equal(hitsFor(id), 1, `${id} is among the 40 oldest`);
  for (const id of byAge.slice(40)) assert.equal(hitsFor(id), 0, `${id} waits`);

  const second = await tick(adapter, H + MIN, CF);
  assert.equal(second.checks, 40);
  for (const id of byAge.slice(0, 80)) assert.equal(hitsFor(id), 1, `${id} checked once after two ticks`);
  for (const id of byAge.slice(80)) assert.equal(hitsFor(id), 0);

  const third = await tick(adapter, H + 2 * MIN, CF);
  assert.equal(third.checks, 40);
  for (const id of byAge.slice(80)) assert.equal(hitsFor(id), 1, `${id} goes before monitors checked later`);
  // The other 20 places go to the monitors with the oldest results: those
  // checked by the first tick, which share its start time, by id.
  const again = byAge.slice(0, 40).sort().slice(0, 20);
  for (const id of byAge.slice(0, 80)) assert.equal(hitsFor(id), again.includes(id) ? 2 : 1, id);
  assert.equal(targets.total(), 120);
});

test("planChecks reserves the redirect hops and stops at the first monitor that does not fit", () => {
  const row = (id: string, ownAt: number, follow: number): MonitorRecord =>
    ({ id, type: "pull", url: "https://example.com/", paused: 0, own_at: ownAt, interval_seconds: 60, follow_redirects: follow }) as MonitorRecord;
  const rows = [
    ...Array.from({ length: 37 }, (_, index) => row(`a${String(index).padStart(2, "0")}`, H - 10 * MIN + index, 0)),
    row("follows", H - 5 * MIN, 1),
    row("later", H - 4 * MIN, 0),
  ];
  const plan = planChecks(rows, H, CLOUDFLARE_LIMITS);
  assert.equal(plan.checks.length, 37);
  assert.equal(plan.reserved, 37);
  assert.deepEqual(
    plan.deferred.map((entry) => entry.id),
    ["follows", "later"],
  );
  // The next tick: the redirecting monitor is oldest and reserves 1 + 3.
  const next = planChecks(rows.slice(37), H + MIN, CLOUDFLARE_LIMITS);
  assert.deepEqual(
    next.checks.map((entry) => entry.id),
    ["follows", "later"],
  );
  assert.equal(next.reserved, 5);
});

// ------------------------------------------------------- reads and writes

both("a tick uses one read and one batched write, and writes one row per check", async (adapter, backend) => {
  for (let index = 0; index < 40; index++) {
    await insertPull(adapter, `w${index}`, targets.url(`/ok?m=w${index}`), H + 9 * MIN);
  }
  // Same clock hour as the last run, so the hourly retention does not run.
  await setLastRun(adapter, H + 10 * MIN);
  const recorder = recordingAdapter(adapter);
  const report = await tick(recorder.adapter, H + 11 * MIN, CF);
  assert.equal(report.checks, 40);
  assert.equal(report.written, 40);
  assert.equal(report.retention, false);
  assert.equal(recorder.readCount(), 0, "no query outside the two batches");
  assert.equal(recorder.batchCount(), 2, "one read batch (with the lease) and one write batch");
  // 40 monitor rows, the lease and the last-run time: the same on D1 and SQLite
  // because none of these statements touches an index.
  if (backend === "d1") assert.equal(recorder.rowsWritten(), 42);
});

both("a tick passes its start time to the engine and stores it as the last run only after its batch", async (adapter) => {
  await insertPull(adapter, "start", targets.url("/ok?m=start"), H - MIN);
  await setLastRun(adapter, H - 30 * SEC);
  const report = await tick(adapter, H + 30 * SEC, CF);
  assert.equal(report.lastRunAt, H - 30 * SEC);
  const row = await getMonitor(adapter, "start");
  assert.equal(row.evaluated_at, H + 30 * SEC);
  assert.equal(row.own_at, H + 30 * SEC);
  assert.equal(results(row).at(-1)?.at, H + 30 * SEC);
  const state = await schedulerRow(adapter);
  assert.equal(state.last_run_at, H + 30 * SEC);
  assert.equal(state.lease_id, null);
  assert.equal(state.lease_until, 0);
  assert.equal(await readSchedulerLastRunAt(adapter), H + 30 * SEC);
});

/** Fails the second batch (the tick's write), passes everything else through. */
function failingWriteAdapter(adapter: DbAdapter): DbAdapter {
  let batches = 0;
  return {
    prepare: (query: string) => adapter.prepare(query),
    async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
      batches += 1;
      if (batches === 2) throw new Error("D1 is out of writes");
      return adapter.batch<T>(statements);
    },
  };
}

both("a tick whose write fails leaves the last run for the next tick, and frees the lease", async (adapter) => {
  await insertPull(adapter, "gap", targets.url("/ok?m=gap"), H - MIN);
  await insertMonitor(adapter, {
    id: "quiet",
    type: "push",
    own_state: "up",
    state: "up",
    last_state: "up",
    own_at: H,
    deadline_at: H + 10 * MIN,
    evaluated_at: H,
    open_hour: H,
  });
  await setLastRun(adapter, H - MIN);
  await assert.rejects(tick(failingWriteAdapter(adapter), H, CF), /out of writes/);
  const state = await schedulerRow(adapter);
  assert.equal(state.last_run_at, H - MIN);
  assert.equal(state.lease_id, null, "the lease is released after the failed write");
  assert.equal((await getMonitor(adapter, "gap")).own_at, H - MIN);

  // If Canary then stops for longer than the gap limit, the next tick sees the
  // gap since the last stored run and evaluates every monitor, including one
  // that is not otherwise due.
  const report = await tick(adapter, H + 5 * MIN, CF);
  assert.equal(report.lastRunAt, H - MIN);
  assert.equal(report.results, 1);
  assert.equal(report.evaluations, 1);
  assert.equal((await getMonitor(adapter, "quiet")).evaluated_at, H + 5 * MIN);
});

both("monitors that are not due are not written; deadlines, expiries and hour ends are", async (adapter) => {
  const base = { type: "push" as const, own_state: "up" as const, state: "up" as const, last_state: "up" as const };
  await insertMonitor(adapter, { ...base, id: "not-due", own_at: H + 50 * SEC, deadline_at: H + 5 * MIN, evaluated_at: H + 50 * SEC, open_hour: H });
  await insertMonitor(adapter, { ...base, id: "missed", own_at: H, deadline_at: H + 70 * SEC, evaluated_at: H, open_hour: H, notify_type: "webhook", notify_webhook_url: "https://example.invalid/hook" });
  await insertMonitor(adapter, {
    ...base,
    id: "expiring",
    own_at: H + 50 * SEC,
    deadline_at: H + 10 * MIN,
    evaluated_at: H + 50 * SEC,
    open_hour: H,
    subchecks: JSON.stringify([{ name: "disk", state: "up", message: "", updated_at: H, ttl_seconds: 60, expires_at: H + 60 * SEC }]),
  });
  await insertMonitor(adapter, {
    ...base,
    id: "hour-end",
    own_at: H - MIN,
    deadline_at: H + 30 * MIN,
    evaluated_at: H - MIN,
    open_hour: H - HOUR_MS,
    up_ms: 59 * MIN,
  });
  await setLastRun(adapter, H + 90 * SEC);
  const report = await tick(adapter, H + 2 * MIN, CF);
  assert.equal(report.evaluations, 3);
  assert.equal((await getMonitor(adapter, "not-due")).evaluated_at, H + 50 * SEC, "not written");
  const missed = await getMonitor(adapter, "missed");
  assert.equal(missed.state, "down");
  assert.equal((await getEvents(adapter, "missed")).length, 1);
  assert.equal((await getAlerts(adapter, "missed")).length, 1);
  const expiring = await getMonitor(adapter, "expiring");
  assert.equal(expiring.state, "degraded");
  const hourEnd = await getHourlyRollups(adapter, "hour-end");
  assert.equal(hourEnd.length, 1);
});

// ---------------------------------------------------------------- overlap

both("overlapping ticks do not run a check twice", async (adapter) => {
  for (let index = 0; index < 6; index++) {
    await insertPull(adapter, `o${index}`, targets.url(`/slow?ms=100&m=o${index}`), H - MIN);
  }
  await setLastRun(adapter, H - MIN);
  const [a, b] = await Promise.all([tick(adapter, H, CF), tick(adapter, H + 1, CF)]);
  assert.equal([a, b].filter((report) => report.ran).length, 1, "exactly one tick takes the lease");
  for (let index = 0; index < 6; index++) assert.equal(hitsFor(`o${index}`), 1);
  // A tick that starts while another still runs does nothing at all.
  const loser = a.ran ? b : a;
  assert.equal(loser.checks, 0);
  assert.equal(loser.written, 0);
});

both("a lease left by a tick that died expires, and a later tick runs", async (adapter) => {
  await insertPull(adapter, "stale", targets.url("/ok?m=stale"), H - MIN);
  await adapter
    .prepare("UPDATE scheduler_state SET lease_id = 'dead-tick', lease_until = ? WHERE id = 1")
    .bind(H + 30 * SEC)
    .run();
  assert.equal((await tick(adapter, H, CF)).ran, false);
  assert.equal(hitsFor("stale"), 0);
  const later = await tick(adapter, H + MIN, CF);
  assert.equal(later.ran, true);
  assert.equal(hitsFor("stale"), 1);
});

// ------------------------------------------------------ results and state

both("one failure does not mark a monitor down; two in a row do", async (adapter, backend) => {
  // Same clock hour throughout, so no rollup or retention adds rows.
  await insertPull(adapter, "flaky", targets.url("/status?code=503&m=flaky"), H + MIN, {
    notify_type: "webhook",
    notify_webhook_url: "https://example.invalid/hook",
  });
  await setLastRun(adapter, H + MIN);
  const recorder = recordingAdapter(adapter);
  await tick(recorder.adapter, H + 2 * MIN, CF);
  let row = await getMonitor(adapter, "flaky");
  assert.equal(row.state, "up");
  assert.equal(row.fail_count, 1);
  assert.equal(results(row).at(-1)?.status, "down");
  assert.match(results(row).at(-1)?.message ?? "", /HTTP 503, expected 2xx/);
  assert.equal((await getEvents(adapter, "flaky")).length, 0);
  if (backend === "d1") assert.equal(recorder.rowsWritten(), 3, "lease, monitor row, last run");

  recorder.reset();
  await tick(recorder.adapter, H + 3 * MIN, CF);
  row = await getMonitor(adapter, "flaky");
  assert.equal(row.state, "down");
  assert.equal(row.fail_count, 2);
  const events = await getEvents(adapter, "flaky");
  assert.equal(events.length, 1);
  assert.equal(events[0].to_state, "down");
  assert.equal((await getAlerts(adapter, "flaky")).length, 1);
  // The alert costs 2 rows to insert; its claim and delete come with its send.
  if (backend === "d1") assert.equal(recorder.rowsWritten(), 2 + 1 + 4 + 2, "lease, last run, monitor, event, alert");
});

both("a success slower than the threshold is degraded; an expected non-2xx status is up", async (adapter) => {
  // A long timeout, so a loaded machine cannot turn the slow success into a timeout.
  const roomy: TickLimits = { ...CF, maxTimeoutMs: 5000, deadlineMs: 10_000 };
  await insertPull(adapter, "slow", targets.url("/slow?ms=80&m=slow"), H - MIN, { latency_threshold_ms: 20, timeout_ms: 5000 });
  await insertPull(adapter, "gone", targets.url("/status?code=404&m=gone"), H - MIN, { expected_status: 404, timeout_ms: 5000 });
  await tick(adapter, H, roomy);
  const slow = await getMonitor(adapter, "slow");
  assert.equal(slow.state, "degraded");
  assert.ok((results(slow).at(-1)?.latency_ms ?? 0) >= 80);
  assert.equal((await getMonitor(adapter, "gone")).state, "up");
});

both("paused monitors and monitors checked within their interval are not checked", async (adapter) => {
  await insertPull(adapter, "paused", targets.url("/ok?m=paused"), H - 5 * MIN, { paused: 1 });
  await insertPull(adapter, "recent", targets.url("/ok?m=recent"), H - 20 * SEC);
  await insertPull(adapter, "due", targets.url("/ok?m=due"), H - 55 * SEC);
  await setLastRun(adapter, H - MIN);
  const report = await tick(adapter, H, CF);
  assert.equal(report.checks, 1, "a 1-minute monitor is due within the 10 s slack");
  assert.equal(hitsFor("due"), 1);
  assert.equal(hitsFor("paused"), 0);
  assert.equal(hitsFor("recent"), 0);
});

// ------------------------------------------------------ timeouts and pool

both("at most 6 checks run at once, and 40 dead targets finish inside one tick", async (adapter) => {
  for (let index = 0; index < 40; index++) {
    await insertPull(adapter, `dead${index}`, targets.url(`/dead?m=dead${index}`), H - MIN);
  }
  await setLastRun(adapter, H - MIN);
  let active = 0;
  let maxActive = 0;
  let first = Number.POSITIVE_INFINITY;
  let last = 0;
  const counting: FetchLike = async (input, init) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    first = Math.min(first, Date.now());
    try {
      return await fetch(input, init);
    } finally {
      active -= 1;
      last = Math.max(last, Date.now());
    }
  };
  const report = await tick(adapter, H, CF, { fetch: counting });
  // The checks themselves; local D1's own latency is not part of the budget.
  const elapsed = last - first;
  assert.equal(report.checks, 40);
  assert.equal(report.results, 40);
  assert.equal(report.deferred, 0);
  assert.equal(maxActive, 6);
  assert.equal(targets.total(), 40);
  // ⌈40 / 6⌉ = 7 rounds of one timeout each: 7 × 8 s = 56 s on Cloudflare.
  assert.ok(elapsed >= 7 * TIMEOUT - 20, `took ${elapsed} ms`);
  assert.ok(elapsed < 8 * TIMEOUT, `took ${elapsed} ms: more than 7 rounds`);
  for (let index = 0; index < 40; index++) {
    const row = await getMonitor(adapter, `dead${index}`);
    assert.match(results(row).at(-1)?.message ?? "", new RegExp(`timeout after ${TIMEOUT} ms`));
  }
});

both("a slow target does not use up the timeout of a queued check", async (adapter) => {
  const timeout = 1000;
  const one: TickLimits = { ...CF, concurrency: 1, maxTimeoutMs: timeout, deadlineMs: 10_000 };
  // Each takes 60% of its timeout: if the second check's timeout had started
  // with the tick, it would run out while the second waited for the first.
  await insertPull(adapter, "q1", targets.url(`/slow?ms=${timeout * 0.6}&m=q1`), H - 2 * MIN, { timeout_ms: timeout });
  await insertPull(adapter, "q2", targets.url(`/slow?ms=${timeout * 0.6}&m=q2`), H - MIN, { timeout_ms: timeout });
  await tick(adapter, H, one);
  assert.equal((await getMonitor(adapter, "q1")).fail_count, 0);
  const q2 = await getMonitor(adapter, "q2");
  assert.equal(results(q2).at(-1)?.status, "up", results(q2).at(-1)?.message);
});

both("a check that cannot finish before the tick's deadline waits for the next tick", async (adapter) => {
  const tight: TickLimits = { ...CF, concurrency: 1, deadlineMs: TIMEOUT + 50 };
  await insertPull(adapter, "first", targets.url("/ok?m=first"), H - 2 * MIN);
  await insertPull(adapter, "second", targets.url("/ok?m=second"), H - MIN);
  // A virtual clock: only the first check takes time (100 ms), so the
  // database's own latency cannot move the deadline.
  let virtual = 0;
  const report = await runTick(adapter, {
    limits: tight,
    now: H,
    clock: () => virtual,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      virtual += 100;
      return response;
    },
  });
  assert.equal(report.checks, 1);
  assert.equal(report.deferred, 1);
  assert.equal(hitsFor("second"), 0);
  assert.equal((await getMonitor(adapter, "second")).own_at, H - MIN, "no result: still due and oldest");
});

test("a huge response body is not read", async () => {
  const row = (await insertPull(sqlite.adapter, "huge", targets.url("/huge?m=huge"), H - MIN)) as MonitorRecord;
  const started = Date.now();
  const outcome = await runHttpCheck(row, NODE, { fetch });
  assert.equal(outcome.result?.status, "up");
  assert.ok(Date.now() - started < TIMEOUT, "answered at the headers");
  await new Promise((resolve) => setTimeout(resolve, 100));
  // The server keeps writing until the client goes away; socket buffers hold a few MB at most.
  assert.ok(targets.hugeBytesWritten() < 16 * 1024 * 1024, `${targets.hugeBytesWritten()} bytes sent`);
});

// ------------------------------------------------------------ redirects

both("redirects are not followed unless enabled, and then count against the subrequests", async (adapter) => {
  const to = encodeURIComponent(targets.url("/ok?m=final"));
  await insertPull(adapter, "nofollow", targets.url(`/redirect?to=${to}&m=nofollow`), H - MIN);
  await insertPull(adapter, "follow", targets.url(`/redirect?to=${to}&m=follow`), H - MIN, { follow_redirects: 1 });
  await insertPull(adapter, "loop", targets.url("/loop?n=0"), H - MIN, { follow_redirects: 1 });
  const report = await tick(adapter, H, CF);
  const nofollow = await getMonitor(adapter, "nofollow");
  assert.match(results(nofollow).at(-1)?.message ?? "", /HTTP 302, expected 2xx/);
  assert.equal((await getMonitor(adapter, "follow")).fail_count, 0);
  assert.equal(hitsFor("final"), 1, "only the monitor that follows reaches the target");
  const loop = await getMonitor(adapter, "loop");
  assert.match(results(loop).at(-1)?.message ?? "", /more than 3 redirects/);
  // 1 + 2 + (1 + 3 hops) requests.
  assert.equal(report.subrequests, 7);
});

// ------------------------------------------------------------- targets

test("Cloudflare refuses private-network and local targets without a request", async () => {
  const refused = [
    "http://127.0.0.1/",
    "http://10.1.2.3/",
    "http://172.20.0.1:8080/",
    "http://192.168.1.10/",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:192.168.0.1]/",
    "http://[64:ff9b::a00:1]/",
    "http://[2002:c0a8:101::1]/",
    "http://0x7f.1/",
    "http://2130706433/",
    "http://localhost:3000/",
    "http://app.localhost/",
    "http://nas/",
    "http://printer.local/",
    "http://router.lan/",
    "http://db.internal/",
    "http://box.home.arpa/",
    "file:///etc/passwd",
    "ftp://example.com/",
    "javascript:alert(1)",
    "data:text/plain,hi",
    "http://user:secret@example.com/",
    "not a url",
  ];
  let calls = 0;
  const counting: FetchLike = async () => {
    calls += 1;
    return new Response("unexpected");
  };
  for (const url of refused) {
    const outcome = await runHttpCheck({ ...baseRow(), url }, CLOUDFLARE_LIMITS, { fetch: counting });
    assert.equal(outcome.result?.status, "down", url);
    assert.match(outcome.result?.message ?? "", /target refused/, url);
    assert.equal(outcome.subrequests, 0, url);
  }
  assert.equal(calls, 0);
  for (const url of ["https://example.com/health", "http://203.0.113.9/", "https://[2606:4700::1]/"]) {
    assert.equal(checkTarget(url, false).ok, true, url);
  }
  assert.equal(isPrivateHostname("example.com"), false);
});

test("Node allows private and local targets, still only over http and https", async () => {
  const outcome = await runHttpCheck({ ...baseRow(), url: targets.url("/ok?m=node-local") }, NODE, { fetch });
  assert.equal(outcome.result?.status, "up");
  assert.equal(checkTarget("http://192.168.1.10/", true).ok, true);
  assert.equal(checkTarget("file:///etc/passwd", true).ok, false);
  assert.equal(checkTarget("http://user:pw@nas/", true).ok, false);
});

test("Cloudflare refuses a redirect to a private target, and only GET and HEAD are sent", async () => {
  const urls: string[] = [];
  const redirecting: FetchLike = async (input) => {
    urls.push(input);
    return new Response(null, { status: 302, headers: { location: "http://10.0.0.5/admin" } });
  };
  const outcome = await runHttpCheck(
    { ...baseRow(), url: "https://example.com/", follow_redirects: 1 },
    CLOUDFLARE_LIMITS,
    { fetch: redirecting },
  );
  assert.match(outcome.result?.message ?? "", /redirect refused/);
  assert.deepEqual(urls, ["https://example.com/"]);

  const post = await runHttpCheck({ ...baseRow(), url: "https://example.com/", method: "POST" }, CLOUDFLARE_LIMITS, {
    fetch: redirecting,
  });
  assert.match(post.result?.message ?? "", /method POST is not supported/);
  assert.equal(urls.length, 1);
});

test("Cloudflare cuts timeouts to 8 s", async () => {
  let signal: AbortSignal | undefined;
  const started = Date.now();
  const hanging: FetchLike = (_input, init) =>
    new Promise((_resolve, reject) => {
      signal = init.signal ?? undefined;
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const limits = { ...CLOUDFLARE_LIMITS, maxTimeoutMs: 50 };
  const outcome = await runHttpCheck({ ...baseRow(), url: "https://example.com/", timeout_ms: 60_000 }, limits, {
    fetch: hanging,
  });
  assert.ok(signal?.aborted);
  assert.ok(Date.now() - started < 1000);
  assert.equal(outcome.result?.message, "timeout after 50 ms");
  assert.equal(CLOUDFLARE_LIMITS.maxTimeoutMs, 8000);
  assert.equal(CLOUDFLARE_LIMITS.concurrency, 6);
  assert.equal(CLOUDFLARE_LIMITS.maxChecks, 40);
  assert.equal(CLOUDFLARE_LIMITS.subrequests, 40);
  // Every check of a full tick starts and finishes before the deadline.
  assert.ok(Math.ceil(40 / 6) * 8000 <= CLOUDFLARE_LIMITS.deadlineMs);
  assert.ok(CLOUDFLARE_LIMITS.deadlineMs < 60_000);
});

function baseRow(): MonitorRecord {
  return {
    id: "unit",
    name: "Watchdog - Example",
    type: "pull",
    interval_seconds: 60,
    grace_seconds: 10,
    url: "https://example.com/",
    method: "GET",
    expected_status: null,
    timeout_ms: TIMEOUT,
    latency_threshold_ms: null,
    follow_redirects: 0,
    paused: 0,
    own_at: null,
  } as MonitorRecord;
}

// ------------------------------------------------------------- retention

both("retention deletes run once an hour, bounded, and keep recent rows", async (adapter, backend) => {
  // One monitor: 2 × 1 + 20 hourly, ⌈1 / 12⌉ + 5 daily and 30 events per run.
  const RETENTION_BATCH = retentionBatch(1);
  await insertMonitor(adapter, { id: "kept", type: "push" });
  const now = H + 30 * DAY;
  const statements: DbStatement[] = [];
  for (let index = 0; index < RETENTION_BATCH.hourly + 20; index++) {
    statements.push(
      adapter
        .prepare("INSERT INTO rollup_hourly (monitor_id, hour, up_ms) VALUES ('kept', ?, 1)")
        .bind(now - RETENTION.hourlyMs - (index + 1) * HOUR_MS),
    );
  }
  statements.push(adapter.prepare("INSERT INTO rollup_hourly (monitor_id, hour, up_ms) VALUES ('kept', ?, 1)").bind(now - HOUR_MS));
  for (let index = 0; index < RETENTION_BATCH.events + 5; index++) {
    statements.push(
      adapter
        .prepare("INSERT INTO events (monitor_id, from_state, to_state, created_at) VALUES ('kept', 'up', 'down', ?)")
        .bind(now - RETENTION.eventsMs - (index + 1) * SEC),
    );
  }
  statements.push(
    adapter.prepare("INSERT INTO events (monitor_id, from_state, to_state, created_at) VALUES ('kept', 'up', 'down', ?)").bind(now - DAY),
  );
  for (let index = 0; index < RETENTION_BATCH.daily + 2; index++) {
    statements.push(
      adapter
        .prepare("INSERT INTO rollup_daily (monitor_id, day, up_ms) VALUES ('kept', ?, 1)")
        .bind(now - RETENTION.dailyMs - (index + 1) * DAY),
    );
  }
  await adapter.batch(statements);
  const count = async (table: string) =>
    (await adapter.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0;

  // In the same hour as the last run: nothing is deleted.
  await setLastRun(adapter, now + MIN);
  let report = await tick(adapter, now + 2 * MIN, CF);
  assert.equal(report.retention, false);
  assert.equal(await count("rollup_hourly"), RETENTION_BATCH.hourly + 21);

  // The first tick of the next hour deletes up to the per-run bound.
  const recorder = recordingAdapter(adapter);
  report = await tick(recorder.adapter, now + HOUR_MS, CF);
  assert.equal(report.retention, true);
  assert.equal(await count("rollup_hourly"), 21, "20 old rows beyond the bound, and the recent row");
  assert.equal(await count("events"), 6);
  assert.equal(await count("rollup_daily"), 2);
  if (backend === "d1") {
    // Lease and last run (2), then one row written per deleted row: local D1
    // does not count the index entries of a delete.
    const deleted = RETENTION_BATCH.hourly + RETENTION_BATCH.daily + RETENTION_BATCH.events;
    assert.equal(recorder.rowsWritten(), 2 + deleted);
    assert.equal(deleted, 58);
  }
});

both("retention keeps a row exactly at its age limit and deletes the next older one", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "retention", paused: 1 });
  const now = H + 500 * DAY;
  const insertHourly = adapter.prepare(
    "INSERT INTO rollup_hourly (monitor_id, hour, up_ms, degraded_ms, down_ms) VALUES (?, ?, ?, 0, 0)",
  );
  const insertDaily = adapter.prepare(
    "INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms) VALUES (?, ?, ?, 0, 0)",
  );
  const insertEvent = adapter.prepare(
    "INSERT INTO events (monitor_id, from_state, to_state, message, created_at) VALUES (?, 'up', 'down', 'old', ?)",
  );

  await adapter.batch([
    insertHourly.bind(monitor.id, now - 7 * DAY - HOUR_MS, 1),
    insertHourly.bind(monitor.id, now - 7 * DAY, 1),
    insertDaily.bind(monitor.id, now - 365 * DAY - DAY, 1),
    insertDaily.bind(monitor.id, now - 365 * DAY, 1),
    insertEvent.bind(monitor.id, now - 90 * DAY - 1),
    insertEvent.bind(monitor.id, now - 90 * DAY),
  ]);

  assert.equal((await tick(adapter, now, CF)).retention, true);
  assert.deepEqual(
    (await getHourlyRollups(adapter, monitor.id)).map((row) => row.hour),
    [now - 7 * DAY],
  );
  assert.deepEqual(
    (await getDailyRollups(adapter, monitor.id)).map((row) => row.day),
    [now - 365 * DAY],
  );
  assert.deepEqual(
    (await getEvents(adapter, monitor.id)).map((row) => row.created_at),
    [now - 90 * DAY],
  );
});

// ------------------------------------------------------------- last run

test("readSchedulerLastRunAt is null before the first tick and when the table does not exist yet", async () => {
  assert.equal(await readSchedulerLastRunAt(sqlite.adapter), null);
  const bare = createSqliteAdapter(":memory:");
  try {
    await applyMigrations(bare, INITIAL_SCHEMA_SQL);
    assert.equal(await readSchedulerLastRunAt(bare), null);
  } finally {
    bare.close();
  }
});

// ------------------------------------------------------------- Node timer

test("the Node timer ticks without overlapping and stops cleanly with a check in flight", async () => {
  const adapter = sqlite.adapter;
  await insertPull(adapter, "timer-ok", targets.url("/ok?m=timer-ok"), null, { interval_seconds: 10 });
  await insertPull(adapter, "timer-dead", targets.url("/dead?m=timer-dead"), null, { interval_seconds: 10, timeout_ms: 5000 });
  const reports: TickReport[] = [];
  const scheduler = startNodeScheduler(adapter, {
    periodMs: 30,
    limits: { ...NODE_LIMITS, maxTimeoutMs: 5000, deadlineMs: 10_000 },
    onTick: (report) => reports.push(report),
    onError: (error) => assert.fail(String(error)),
  });
  // The first tick is stuck on the dead target; later timer firings must wait for it.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(hitsFor("timer-dead"), 1, "the dead check is not started again by an overlapping tick");
  const stopping = Date.now();
  await scheduler.stop();
  assert.ok(Date.now() - stopping < 1000, "stop() does not wait for the 5 s timeout");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].checks, 2);
  assert.equal(reports[0].results, 1, "the dropped check records nothing");
  const dead = await getMonitor(adapter, "timer-dead");
  assert.equal(dead.own_at, null, "no failure recorded for a check cut short by shutdown");
  assert.equal((await getMonitor(adapter, "timer-ok")).own_state, "up");
  const state = await schedulerRow(adapter);
  assert.equal(state.lease_id, null);
  assert.equal(state.last_run_at, reports[0].startedAt);
});

test("the Node timer starts ticks one period apart", async () => {
  const reports: TickReport[] = [];
  const scheduler = startNodeScheduler(sqlite.adapter, {
    periodMs: 60,
    limits: NODE,
    onTick: (report) => reports.push(report),
    onError: (error) => assert.fail(String(error)),
  });
  await new Promise((resolve) => setTimeout(resolve, 400));
  await scheduler.stop();
  assert.ok(reports.length >= 3 && reports.length <= 8, `${reports.length} ticks`);
  for (let index = 1; index < reports.length; index++) {
    assert.ok(reports[index].startedAt - reports[index - 1].startedAt >= 55);
  }
});

// ------------------------------------------------------------- the budget

test("one 1-minute pull monitor across a clock hour, in D1 rows written [d1]", async () => {
  const adapter = d1.adapter;
  await insertPull(adapter, "budget", "https://example.com/health", H);
  await setLastRun(adapter, H);
  const ok: FetchLike = async () => new Response("ok");
  const recorder = recordingAdapter(adapter);
  // 60 ticks, H+1 min to H+60 min: the last one closes hour H.
  for (let minute = 1; minute <= 60; minute++) {
    const report = await tick(recorder.adapter, H + minute * MIN, CLOUDFLARE_LIMITS, { fetch: ok });
    assert.equal(report.results, 1);
  }
  // Per tick: the lease, the last run and the monitor row (3 × 60), plus the
  // hour's rollups when it closes: hourly and daily, both new (2 + 2). The
  // retention run at the new hour has nothing to delete.
  assert.equal(recorder.rowsWritten(), 3 * 60 + 4);
  assert.equal(recorder.batchCount(), 2 * 60);
});

// ------------------------------------------------- one failed tick is not an outage

/** A daily push job, pushed at `pushedAt`, whose next push is due 30 s after `base`. */
async function insertDailyPush(adapter: DbAdapter, id: string, base: number): Promise<void> {
  const deadline = base + 30 * SEC;
  const period = (86_400 + 60) * SEC;
  await insertMonitor(adapter, {
    id,
    type: "push",
    interval_seconds: 86_400,
    grace_seconds: 60,
    own_state: "up",
    state: "up",
    last_state: "up",
    own_at: deadline - period,
    deadline_at: deadline,
    evaluated_at: base - MIN,
    open_hour: Math.floor((base - MIN) / HOUR_MS) * HOUR_MS,
    notify_type: "webhook",
    notify_webhook_url: "https://example.invalid/hook",
  });
}

both("a tick killed while holding its lease does not make Canary think it was down", async (adapter) => {
  const T = H + 10 * MIN;
  await insertDailyPush(adapter, "daily", T);
  await setLastRun(adapter, T - MIN);
  // The tick at T took its lease and died: the lease outlives the next minute.
  await adapter
    .prepare("UPDATE scheduler_state SET lease_id = 'killed', lease_until = ? WHERE id = 1")
    .bind(T + CLOUDFLARE_LIMITS.leaseMs)
    .run();
  assert.equal((await tick(adapter, T + MIN, CF)).ran, false, "the next tick is blocked by the lease");
  // The one after runs late by cron jitter, 180.3 s after the last stored run.
  const report = await tick(adapter, T + 2 * MIN + 300, CF);
  assert.equal(report.ran, true);
  const row = await getMonitor(adapter, "daily");
  assert.equal(row.state, "down", "the missed push is reported now, not a day later");
  assert.equal(row.own_message, "missed push");
  assert.equal((await getAlerts(adapter, "daily")).length, 1);
});

both("a failed write followed by a late tick does not make Canary think it was down", async (adapter) => {
  const T = H + 10 * MIN;
  await insertDailyPush(adapter, "daily", T);
  await setLastRun(adapter, T - MIN);
  await assert.rejects(tick(failingWriteAdapter(adapter), T, CF), /out of writes/);
  await tick(adapter, T + MIN + 300, CF);
  const row = await getMonitor(adapter, "daily");
  assert.equal(row.state, "down");
  assert.equal((await getAlerts(adapter, "daily")).length, 1);
});

both("a real outage longer than the gap limit still turns a missed deadline into no data", async (adapter) => {
  const T = H + 10 * MIN;
  await insertDailyPush(adapter, "daily", T);
  await setLastRun(adapter, T - MIN);
  const now = T - MIN + OUTAGE_GAP_MS + 10 * SEC;
  const report = await tick(adapter, now, CF);
  assert.equal(report.evaluations, 1);
  const row = await getMonitor(adapter, "daily");
  assert.equal(row.state, null, "no data: the sender may have been refused while Canary was down");
  assert.equal(row.deadline_at, now + (86_400 + 60) * SEC);
  assert.equal((await getEvents(adapter, "daily")).length, 0);
  assert.equal(OUTAGE_GAP_MS, 240_000);
  // Lease, plus one blocked tick, plus one tick, plus 60 s of jitter.
  assert.ok(MIN + CLOUDFLARE_LIMITS.leaseMs + MIN <= OUTAGE_GAP_MS - MIN + 30 * SEC);
});

// ------------------------------------------------------------- caching

test("checks are never answered from a cache", async () => {
  const seen: RequestInit[] = [];
  const recording: FetchLike = async (_input, init) => {
    seen.push(init);
    return new Response("ok");
  };
  await runHttpCheck({ ...baseRow(), url: "https://example.com/robots.txt" }, CLOUDFLARE_LIMITS, { fetch: recording });
  await runHttpCheck(
    { ...baseRow(), url: "https://example.com/a", follow_redirects: 1 },
    CLOUDFLARE_LIMITS,
    {
      fetch: async (input, init) => {
        seen.push(init);
        return input.endsWith("/a")
          ? new Response(null, { status: 302, headers: { location: "/b.js" } })
          : new Response("ok");
      },
    },
  );
  assert.equal(seen.length, 3);
  for (const init of seen) assert.equal(init.cache, "no-store");
  // Node's fetch accepts the option too.
  const outcome = await runHttpCheck({ ...baseRow(), url: targets.url("/ok?m=no-store") }, NODE, { fetch });
  assert.equal(outcome.result?.status, "up");
});

// ---------------------------------------------- writes racing a tick

both("a monitor edited during its check does not get the old target's result", async (adapter) => {
  await insertPull(adapter, "edited", "https://old.example.com/", H - MIN, { fail_count: 1 });
  await setLastRun(adapter, H - 30 * SEC);
  const report = await tick(adapter, H, CF, {
    fetch: async () => {
      // The API changes the URL (and the row's rev) while the old one is checked.
      await adapter
        .prepare("UPDATE monitors SET url = 'https://new.example.com/', rev = 'edited' WHERE id = 'edited'")
        .run();
      return new Response(null, { status: 500 });
    },
  });
  assert.equal(report.stale, 1);
  const row = await getMonitor(adapter, "edited");
  assert.equal(row.state, "up", "the second failure from the old URL is not recorded");
  assert.equal(row.fail_count, 1);
  assert.equal(row.own_at, H - MIN, "still due, so the new URL is checked next tick");
  assert.equal((await getEvents(adapter, "edited")).length, 0);
});

both("a result older than the stored one is dropped", async (adapter) => {
  await insertPull(adapter, "newer", "https://example.com/", H - MIN);
  await setLastRun(adapter, H - 30 * SEC);
  const report = await tick(adapter, H, CF, {
    fetch: async () => {
      // A newer tick recorded a result while this one was still checking.
      await adapter
        .prepare("UPDATE monitors SET own_at = ?, own_state = 'down', state = 'down', rev = 'newer' WHERE id = 'newer'")
        .bind(H + MIN)
        .run();
      return new Response("ok");
    },
  });
  assert.equal(report.stale, 1);
  const row = await getMonitor(adapter, "newer");
  assert.equal(row.own_at, H + MIN);
  assert.equal(row.state, "down");
});

both("a push during a tick is kept, and the tick's evaluation is retried on top of it", async (adapter) => {
  await insertMonitor(adapter, {
    id: "pushed",
    type: "push",
    own_state: "up",
    state: "up",
    last_state: "up",
    own_at: H - 2 * MIN,
    deadline_at: H - 50 * SEC,
    evaluated_at: H - MIN,
    open_hour: H - HOUR_MS,
    notify_type: "webhook",
    notify_webhook_url: "https://example.invalid/hook",
  });
  await insertPull(adapter, "puller", "https://example.com/", H - MIN);
  await setLastRun(adapter, H - 30 * SEC);
  const report = await tick(adapter, H, CF, {
    fetch: async () => {
      await applyPush(adapter, "pushed", { status: "up", message: "late but here", at: H - SEC }, { lastRunAt: H - 30 * SEC });
      return new Response("ok");
    },
  });
  assert.equal(report.conflicts, 0);
  const row = await getMonitor(adapter, "pushed");
  assert.equal(row.own_message, "late but here");
  assert.equal(row.evaluated_at, H, "the tick's evaluation landed after the push");
  // The push itself records the deadline it missed, then its recovery; the
  // retried evaluation adds nothing on top.
  const events = await getEvents(adapter, "pushed");
  assert.deepEqual(events.map((event) => event.to_state), ["down", "up"]);
});

both("finishing a tick never frees a lease taken by a newer tick, nor moves the last run back", async (adapter) => {
  await insertPull(adapter, "slowpoke", "https://example.com/", H - MIN);
  await setLastRun(adapter, H - 30 * SEC);
  await tick(adapter, H, CF, {
    fetch: async () => {
      // This tick outlived its lease; a newer tick took it and stored a later run.
      await adapter
        .prepare("UPDATE scheduler_state SET lease_id = 'newer', lease_until = ?, last_run_at = ? WHERE id = 1")
        .bind(H + 3 * MIN, H + 2 * MIN)
        .run();
      return new Response("ok");
    },
  });
  const state = await schedulerRow(adapter);
  assert.equal(state.lease_id, "newer");
  assert.equal(state.lease_until, H + 3 * MIN);
  assert.equal(state.last_run_at, H + 2 * MIN);
});

test("the response body is cancelled, not left open", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const outcome = await runHttpCheck({ ...baseRow() }, CLOUDFLARE_LIMITS, { fetch: async () => new Response(body) });
  assert.equal(outcome.result?.status, "up");
  assert.equal(cancelled, true);
});

// ------------------------------------------------------ bounded evaluations

async function insertPushAtHourEnd(adapter: DbAdapter, count: number): Promise<string[]> {
  const ids: string[] = [];
  const statements: DbStatement[] = [];
  for (let index = 0; index < count; index++) {
    const id = `p${String(index).padStart(3, "0")}`;
    ids.push(id);
    statements.push(
      adapter
        .prepare(
          `INSERT INTO monitors (id, name, type, interval_seconds, grace_seconds, own_state, state, last_state, own_at,
             deadline_at, evaluated_at, open_hour, up_ms, rev, created_at, updated_at)
           VALUES (?, 'Watchdog - Example', 'push', 3600, 60, 'up', 'up', 'up', ?, ?, ?, ?, ?, 'r', 0, 0)`,
        )
        // Shuffled ages within the hour, so "oldest first" is not id order.
        .bind(id, H - 40 * MIN, H + 30 * MIN, H - 30 * MIN + ((index * 37) % count) * SEC, H - HOUR_MS, MIN),
    );
  }
  await adapter.batch(statements);
  return ids;
}

both("a tick evaluates at most 60 monitors on Cloudflare, oldest first, and the rest next tick", async (adapter) => {
  const ids = await insertPushAtHourEnd(adapter, 100);
  await setLastRun(adapter, H - 30 * SEC);
  const first = await tick(adapter, H + 5 * SEC, CF);
  assert.equal(first.evaluations, 60);
  assert.equal(first.evaluationsDeferred, 40);
  const rows = await Promise.all(ids.map((id) => getMonitor(adapter, id)));
  const done = rows.filter((row) => row.evaluated_at === H + 5 * SEC);
  const waiting = rows.filter((row) => row.evaluated_at !== H + 5 * SEC);
  assert.equal(done.length, 60);
  // The oldest 60 went first: every waiting monitor was evaluated later than every done one.
  const before = (id: string) => H - 30 * MIN + ((Number(id.slice(1)) * 37) % 100) * SEC;
  const doneAges = done.map((row) => before(row.id));
  const waitingAges = waiting.map((row) => before(row.id));
  assert.ok(Math.max(...doneAges) < Math.min(...waitingAges));

  const second = await tick(adapter, H + MIN + 5 * SEC, CF);
  assert.equal(second.evaluations, 40);
  assert.equal(second.evaluationsDeferred, 0);
  for (const id of ids) assert.equal((await getHourlyRollups(adapter, id)).length, 1, `${id} closed its hour`);
});

both("a gap is closed for every monitor when one tick cannot evaluate them all", async (adapter) => {
  // 100 push monitors whose deadlines passed while Canary was not running.
  const statements: DbStatement[] = [];
  for (let index = 0; index < 100; index++) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO monitors (id, name, type, interval_seconds, grace_seconds, own_state, state, last_state, own_at,
             deadline_at, evaluated_at, open_hour, rev, created_at, updated_at)
           VALUES (?, 'Watchdog - Example', 'push', 60, 10, 'up', 'up', 'up', ?, ?, ?, ?, 'r', 0, 0)`,
        )
        .bind(`g${String(index).padStart(3, "0")}`, H + 9 * MIN + index * 100, H + 10 * MIN + index * 100, H + 9 * MIN + index * 100, H),
    );
  }
  await adapter.batch(statements);
  await setLastRun(adapter, H + 9 * MIN + 30 * SEC);
  const back = H + 30 * MIN;
  const first = await tick(adapter, back, CF);
  assert.equal(first.evaluations, 60);
  let context = await readSchedulerContext(adapter);
  assert.deepEqual(context.pendingOutage, { from: H + 9 * MIN + 30 * SEC, to: back });
  assert.equal(context.lastRunAt, back);

  const second = await tick(adapter, back + MIN, CF);
  assert.equal(second.evaluations, 40);
  context = await readSchedulerContext(adapter);
  assert.equal(context.pendingOutage, null);
  for (let index = 0; index < 100; index++) {
    const id = `g${String(index).padStart(3, "0")}`;
    const row = await getMonitor(adapter, id);
    assert.equal(row.state, null, `${id}: its deadline fell in the gap, so no data`);
    assert.equal((await getEvents(adapter, id)).length, 0, `${id}: no missed push`);
  }
});

// --------------------------------------------------- retention keeps up

both("retention keeps up with 150 monitors, oldest rows first", async (adapter) => {
  const now = H + 30 * DAY;
  const statements: DbStatement[] = [];
  for (let index = 0; index < 150; index++) {
    const id = `r${String(index).padStart(3, "0")}`;
    statements.push(
      adapter
        .prepare("INSERT INTO monitors (id, name, type, interval_seconds, rev, created_at, updated_at) VALUES (?, 'Watchdog - Example', 'push', 3600, 'r', 0, 0)")
        .bind(id),
    );
    // Three hours past retention each: 450 rows, more than one run's 320.
    for (let hour = 1; hour <= 3; hour++) {
      statements.push(
        adapter
          .prepare("INSERT INTO rollup_hourly (monitor_id, hour, up_ms) VALUES (?, ?, 1)")
          .bind(id, now - RETENTION.hourlyMs - hour * HOUR_MS),
      );
    }
  }
  await adapter.batch(statements);
  assert.equal(retentionBatch(150).hourly, 320);
  await setLastRun(adapter, now - MIN);
  await tick(adapter, now, CF);
  const left = await adapter
    .prepare("SELECT COUNT(*) AS n, MIN(hour) AS oldest FROM rollup_hourly")
    .first<{ n: number; oldest: number }>();
  assert.equal(left?.n, 130);
  // Oldest first: both older hours went entirely (300 rows), then 20 of the newest.
  assert.equal(left?.oldest, now - RETENTION.hourlyMs - HOUR_MS);
  await tick(adapter, now + HOUR_MS, CF);
  assert.equal((await adapter.prepare("SELECT COUNT(*) AS n FROM rollup_hourly").first<{ n: number }>())?.n, 0);
});

// ------------------------------------------------------------- timed pauses

both("a tick resumes timed pauses that ended, in its write batch, without an alert", async (adapter) => {
  const webhook = { notify_type: "webhook" as const, notify_webhook_url: "https://hooks.example.invalid/hook" };
  await insertMonitor(adapter, {
    id: "resume-due",
    ...webhook,
    paused: 1,
    paused_until: H + 30 * SEC,
    own_state: "up",
    last_state: "up",
    own_at: H - 10 * MIN,
    evaluated_at: H - 5 * MIN,
  });
  await insertMonitor(adapter, { id: "resume-later", paused: 1, paused_until: H + 10 * MIN });
  await insertMonitor(adapter, { id: "resume-open", paused: 1, paused_until: null });
  await setLastRun(adapter, H);

  const recorder = recordingAdapter(adapter);
  const report = await runTick(recorder.adapter, { limits: CF, now: H + MIN });
  assert.equal(report.ran, true);
  assert.equal(report.resumed, 1);
  // One read batch and one write batch, as without the resume.
  assert.equal(recorder.batchCount(), 2);

  const resumed = await getMonitor(adapter, "resume-due");
  assert.equal(resumed.paused, 0);
  assert.equal(resumed.paused_until, null);
  assert.equal(resumed.state, "up");
  assert.equal(resumed.deadline_at, H + MIN + 70 * SEC, "a fresh deadline from the tick");
  assert.equal((await getAlerts(adapter, "resume-due")).length, 0);
  assert.equal((await getMonitor(adapter, "resume-later")).paused, 1);
  assert.equal((await getMonitor(adapter, "resume-open")).paused, 1);

  // The next tick has nothing to resume.
  const next = await runTick(adapter, { limits: CF, now: H + 2 * MIN });
  assert.equal(next.resumed, 0);
});
