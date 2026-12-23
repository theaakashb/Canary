import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { DbAdapter } from "../src/db/types.ts";
import {
  MAX_WRITE_ATTEMPTS,
  ROW_COST,
  SUBCHECK_LIMIT,
  SUBCHECK_ROWS_PER_HOUR,
  applyPullResult,
  applyPush,
  commitOperations,
  evaluateMonitor,
  hourStart,
  isEvaluationDue,
  nextEvaluationAt,
  pruneRetention,
  pushAllowancePerHour,
  readMonitors,
  subcheckRowsPerHour,
  subcheckRowsUsed,
  truncateMessage,
  type EngineContext,
  type MonitorRecord,
  type PushInput,
  type ResultEntry,
  type SubCheck,
} from "../src/state/engine.ts";
import {
  alwaysConflictAdapter,
  createD1Backend,
  createSqliteBackend,
  getAlerts,
  getDailyRollups,
  getEvents,
  getHourlyRollups,
  getMonitor,
  insertMonitor,
  losingAdapter,
  racingAdapter,
  recordingAdapter,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";

const SEC = 1000;
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** 2023-11-15T00:00:00Z: aligned to both an hour and a day boundary. */
const H = 1_700_006_400_000;
/** The scheduler kept running (no record of a gap). */
const RUNNING: EngineContext = { lastRunAt: null };
const WEBHOOK = { notify_type: "webhook", notify_webhook_url: "https://example.invalid/hook" } as const;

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
  await resetBackend(d1.adapter);
  await resetBackend(sqlite.adapter);
});

function both(name: string, fn: (adapter: DbAdapter) => Promise<void>): void {
  test(`${name} [d1]`, async () => {
    await fn(d1.adapter);
  });
  test(`${name} [sqlite]`, async () => {
    await fn(sqlite.adapter);
  });
}

function parseSubchecks(row: MonitorRecord): SubCheck[] {
  return JSON.parse(row.subchecks) as SubCheck[];
}

function parseResults(row: MonitorRecord): ResultEntry[] {
  return JSON.parse(row.results) as ResultEntry[];
}

function push(
  adapter: DbAdapter,
  id: string,
  at: number,
  extra: Partial<Omit<PushInput, "at">> = {},
  context: EngineContext = RUNNING,
) {
  return applyPush(adapter, id, { status: "up", message: "", ...extra, at }, context);
}

function hourly(rows: Awaited<ReturnType<typeof getHourlyRollups>>) {
  return rows.map((row) => ({ hour: row.hour, up: row.up_ms, degraded: row.degraded_ms, down: row.down_ms }));
}

// ---------------------------------------------------------------- writes

both("an ordinary check writes one row (D1 rows_written)", async (adapter) => {
  const recorder = recordingAdapter(adapter);
  const monitor = await insertMonitor(adapter, { id: "ordinary-check" });

  const first = await push(recorder.adapter, monitor.id, H + 10 * SEC);
  assert.equal(first.ok, true);
  assert.equal(first.written, true);

  recorder.reset();
  const second = await push(recorder.adapter, monitor.id, H + 70 * SEC);
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
  assert.equal(recorder.readCount(), 1);
  assert.equal(recorder.batchCount(), 1);
  assert.equal(recorder.rowsWritten(), 1);

  recorder.reset();
  const subcheck = await push(recorder.adapter, monitor.id, H + 75 * SEC, { check: "db" });
  assert.equal(subcheck.ok, true);
  assert.equal(subcheck.changed, false);
  assert.equal(recorder.batchCount(), 1);
  assert.equal(recorder.rowsWritten(), 1);
});

both("two results arriving together keep both counter updates", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "concurrent-results" });
  await push(adapter, monitor.id, H + 5 * SEC, { message: "first" });

  let outcomeB: Awaited<ReturnType<typeof applyPush>> | undefined;
  const racer = racingAdapter(adapter, async () => {
    outcomeB = await push(adapter, monitor.id, H + 30 * SEC, { status: "down", message: "boom" });
  });
  const outcomeA = await push(racer.adapter, monitor.id, H + 30 * SEC, {
    status: "degraded",
    message: "slow",
  });

  assert.equal(racer.triggered(), true);
  assert.equal(outcomeB?.ok, true);
  assert.equal(outcomeB?.attempts, 1);
  assert.equal(outcomeA.ok, true);
  assert.equal(outcomeA.attempts, 2);

  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.up_ms, 25 * SEC);
  assert.equal(row.degraded_ms, 0);
  assert.deepEqual(
    parseResults(row).map((entry) => entry.message),
    ["first", "boom", "slow"],
  );
});

both("a lost race leaves no rollup, event or alert behind", async (adapter) => {
  const at = H + 3_610_000; // 00:00:10 in the next hour
  const monitor = await insertMonitor(adapter, {
    id: "overlap-writes",
    own_state: "up",
    state: "up",
    own_at: H + 3_500_000, // 00:58:20
    deadline_at: H + 3_570_000, // 00:59:30
    evaluated_at: H + 3_500_000,
    open_hour: H,
    ...WEBHOOK,
  });

  let subcheckOutcome: Awaited<ReturnType<typeof applyPush>> | undefined;
  const racer = racingAdapter(adapter, async () => {
    subcheckOutcome = await push(adapter, monitor.id, at, {
      status: "down",
      message: "broken",
      check: "worker",
    });
  });
  const mainOutcome = await push(racer.adapter, monitor.id, at, { status: "down", message: "manual" });

  assert.equal(subcheckOutcome?.ok, true);
  assert.equal(subcheckOutcome?.attempts, 1);
  assert.equal(mainOutcome.ok, true);
  assert.equal(mainOutcome.attempts, 2);

  assert.deepEqual(hourly(await getHourlyRollups(adapter, monitor.id)), [
    { hour: H, up: 70 * SEC, degraded: 0, down: 30 * SEC },
  ]);
  const daily = await getDailyRollups(adapter, monitor.id);
  assert.equal(daily.length, 1);
  assert.deepEqual(
    { day: daily[0].day, up: daily[0].up_ms, down: daily[0].down_ms },
    { day: H, up: 70 * SEC, down: 30 * SEC },
  );

  const events = await getEvents(adapter, monitor.id);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].from_state, events[0].to_state, events[0].created_at], ["up", "down", H + 3_570_000]);

  const alerts = await getAlerts(adapter, monitor.id);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].message, "Watchdog - Example: up to down");
  assert.equal(alerts[0].created_at, at);

  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_state, "down");
  assert.equal(row.down_ms, 10 * SEC);
  assert.equal(parseSubchecks(row)[0].name, "worker");
  assert.deepEqual(
    parseResults(row).map((entry) => entry.message),
    ["manual"],
  );
});

both("a write that keeps losing the race gives up after 4 attempts without side effects", async (adapter) => {
  assert.equal(MAX_WRITE_ATTEMPTS, 4);
  const monitor = await insertMonitor(adapter, { id: "conflict" });
  await push(adapter, monitor.id, H + 10 * SEC);
  const beforeRow = await getMonitor(adapter, monitor.id);

  const losing = losingAdapter(adapter, Number.POSITIVE_INFINITY);
  const outcome = await push(losing.adapter, monitor.id, H + 20 * SEC, {
    status: "down",
    message: "never lands",
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "conflict");
  assert.equal(outcome.attempts, 4);
  assert.equal(losing.batchCount(), 4);
  assert.deepEqual(await getMonitor(adapter, monitor.id), beforeRow);
  assert.equal((await getEvents(adapter, monitor.id)).length, 1);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
  assert.equal((await getHourlyRollups(adapter, monitor.id)).length, 0);

  const alwaysLoses = await push(alwaysConflictAdapter(adapter), monitor.id, H + 20 * SEC, { status: "down" });
  assert.equal(alwaysLoses.reason, "conflict");
});

both("a write that loses three races lands on the fourth attempt", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "fourth-attempt" });
  await push(adapter, monitor.id, H + 10 * SEC);
  const losing = losingAdapter(adapter, 3);
  const outcome = await push(losing.adapter, monitor.id, H + 20 * SEC, { status: "down", message: "late" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.attempts, 4);
  assert.equal((await getMonitor(adapter, monitor.id)).own_message, "late");
});

// ---------------------------------------------------------------- batching

async function insertPullMonitors(adapter: DbAdapter, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    const monitor = await insertMonitor(adapter, {
      id: `pull-${String(index).padStart(2, "0")}`,
      type: "pull",
      url: "https://example.invalid/health",
      own_state: "up",
      state: "up",
      own_at: H,
      deadline_at: H + 70 * SEC,
      evaluated_at: H,
      open_hour: H,
      ...WEBHOOK,
    });
    ids.push(monitor.id);
  }
  return ids;
}

both("40 pull results take one read and one batch", async (adapter) => {
  const ids = await insertPullMonitors(adapter, 40);
  const recorder = recordingAdapter(adapter);
  const outcomes = await commitOperations(
    recorder.adapter,
    ids.map((monitorId) => ({
      monitorId,
      operation: { kind: "pull", input: { status: "up", message: "", at: H + 60 * SEC, latencyMs: 12 } },
    })),
    RUNNING,
  );

  assert.equal(recorder.readCount(), 1);
  assert.equal(recorder.batchCount(), 1);
  assert.equal(recorder.rowsWritten(), 40);
  assert.equal(outcomes.length, 40);
  for (const outcome of outcomes) {
    assert.equal(outcome.ok, true);
    assert.equal(outcome.written, true);
    assert.equal(outcome.attempts, 1);
  }
  for (const id of ids) {
    const row = await getMonitor(adapter, id);
    assert.equal(row.up_ms, 60 * SEC);
    assert.deepEqual(parseResults(row), [{ at: H + 60 * SEC, status: "up", message: "", latency_ms: 12 }]);
  }
});

both("one monitor losing its race in a batch does not affect the others", async (adapter) => {
  const ids = await insertPullMonitors(adapter, 40);
  const loserId = ids[7];
  const recorder = recordingAdapter(adapter);
  const rows = await readMonitors(recorder.adapter, ids);
  assert.equal(rows.size, 40);

  const racer = racingAdapter(recorder.adapter, async () => {
    const outcome = await applyPullResult(
      adapter,
      loserId,
      { status: "degraded", message: "slow", at: H + 30 * SEC },
      RUNNING,
    );
    assert.equal(outcome.written, true);
  });
  const outcomes = await commitOperations(
    racer.adapter,
    ids.map((monitorId) => ({
      monitorId,
      operation: { kind: "pull", input: { status: "up", message: "ok", at: H + 60 * SEC } },
    })),
    RUNNING,
    { rows },
  );

  assert.equal(recorder.readCount(), 2); // the caller's read, then one re-read for the loser
  assert.equal(recorder.batchCount(), 2);
  outcomes.forEach((outcome, index) => {
    assert.equal(outcome.ok, true);
    assert.equal(outcome.attempts, index === 7 ? 2 : 1);
  });

  const loser = await getMonitor(adapter, loserId);
  assert.deepEqual(
    parseResults(loser).map((entry) => entry.message),
    ["slow", "ok"],
  );
  assert.equal(loser.up_ms, 30 * SEC);
  assert.equal(loser.degraded_ms, 30 * SEC);
  assert.equal((await getEvents(adapter, loserId)).length, 2);

  for (const id of ids.filter((value) => value !== loserId)) {
    const row = await getMonitor(adapter, id);
    assert.equal(row.up_ms, 60 * SEC);
    assert.deepEqual(
      parseResults(row).map((entry) => entry.message),
      ["ok"],
    );
    assert.equal((await getEvents(adapter, id)).length, 0);
  }
});

both("commitOperations refuses the same monitor twice and reports unknown monitors", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "twice" });
  const operation = { kind: "evaluate", at: H } as const;
  await assert.rejects(
    commitOperations(
      adapter,
      [
        { monitorId: monitor.id, operation },
        { monitorId: monitor.id, operation },
      ],
      RUNNING,
    ),
  );
  const [missing] = await commitOperations(adapter, [{ monitorId: "missing", operation }], RUNNING);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "not_found");
});

both("nextEvaluationAt names the next deadline, expiry or hour end", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "next-evaluation" });
  assert.equal(nextEvaluationAt(await getMonitor(adapter, monitor.id)), null);

  await push(adapter, monitor.id, H + 10 * SEC);
  assert.equal(nextEvaluationAt(await getMonitor(adapter, monitor.id)), H + 80 * SEC);

  await push(adapter, monitor.id, H + 20 * SEC, { check: "db", ttlSeconds: 30 });
  assert.equal(nextEvaluationAt(await getMonitor(adapter, monitor.id)), H + 50 * SEC);

  const recorder = recordingAdapter(adapter);
  const early = await evaluateMonitor(recorder.adapter, monitor.id, H + 49 * SEC, RUNNING);
  assert.equal(early.written, false);
  assert.equal(recorder.batchCount(), 0);

  await evaluateMonitor(adapter, monitor.id, H + 50 * SEC, RUNNING);
  assert.equal(nextEvaluationAt(await getMonitor(adapter, monitor.id)), H + 80 * SEC);
  await evaluateMonitor(adapter, monitor.id, H + 80 * SEC, RUNNING);
  // Quietly down: only the hour end is left.
  assert.equal(nextEvaluationAt(await getMonitor(adapter, monitor.id)), H + HOUR);

  const paused = await insertMonitor(adapter, {
    id: "next-evaluation-paused",
    paused: 1,
    state: "up",
    own_state: "up",
    evaluated_at: H,
    deadline_at: H + 70 * SEC,
  });
  assert.equal(nextEvaluationAt(paused), null);
});

// ---------------------------------------------------------------- time accounting

both("a state change across an hour boundary splits the counters", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "hour-boundary", interval_seconds: 600, grace_seconds: 60 });
  await push(adapter, monitor.id, H + 50 * MIN, { message: "start" });
  await push(adapter, monitor.id, H + 58 * MIN, { status: "down", message: "broken" });
  await evaluateMonitor(adapter, monitor.id, H + HOUR, RUNNING);
  await push(adapter, monitor.id, H + 65 * MIN, { message: "ok" });
  await evaluateMonitor(adapter, monitor.id, H + 76 * MIN, RUNNING);
  await evaluateMonitor(adapter, monitor.id, H + 2 * HOUR, RUNNING);

  assert.deepEqual(hourly(await getHourlyRollups(adapter, monitor.id)), [
    { hour: H, up: 8 * MIN, degraded: 0, down: 2 * MIN },
    { hour: H + HOUR, up: 660 * SEC, degraded: 0, down: 2_940 * SEC },
  ]);
  const events = await getEvents(adapter, monitor.id);
  assert.deepEqual(
    events.map((event) => [event.from_state, event.to_state, event.created_at]),
    [
      [null, "up", H + 50 * MIN],
      ["up", "down", H + 58 * MIN],
      ["down", "up", H + 65 * MIN],
      ["up", "down", H + 76 * MIN],
    ],
  );
});

both("the daily rollup adds up hours closed in separate writes", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "daily-sum", interval_seconds: 7200, grace_seconds: 0 });
  await push(adapter, monitor.id, H + 10 * MIN);
  await evaluateMonitor(adapter, monitor.id, H + HOUR, RUNNING);
  assert.equal((await getDailyRollups(adapter, monitor.id))[0].up_ms, 50 * MIN);
  await evaluateMonitor(adapter, monitor.id, H + 2 * HOUR, RUNNING);

  const daily = await getDailyRollups(adapter, monitor.id);
  assert.equal(daily.length, 1);
  assert.deepEqual({ day: daily[0].day, up: daily[0].up_ms }, { day: H, up: 110 * MIN });
  assert.equal((await getHourlyRollups(adapter, monitor.id)).length, 2);
});

both("1-minute and 15-minute monitors weigh the same", async (adapter) => {
  const oneMinute = await insertMonitor(adapter, { id: "one-minute", interval_seconds: 60, grace_seconds: 10 });
  for (let second = 0; second <= 3600; second += 60) {
    assert.equal((await push(adapter, oneMinute.id, H + second * SEC)).written, true);
  }
  const fifteenMinutes = await insertMonitor(adapter, {
    id: "fifteen-minutes",
    interval_seconds: 900,
    grace_seconds: 10,
  });
  for (let second = 0; second <= 3600; second += 900) {
    assert.equal((await push(adapter, fifteenMinutes.id, H + second * SEC)).written, true);
  }

  for (const monitor of [oneMinute, fifteenMinutes]) {
    assert.deepEqual(hourly(await getHourlyRollups(adapter, monitor.id)), [
      { hour: H, up: 3600 * SEC, degraded: 0, down: 0 },
    ]);
  }
  assert.equal(parseResults(await getMonitor(adapter, oneMinute.id)).length, 60);
  assert.equal(parseResults(await getMonitor(adapter, fifteenMinutes.id)).length, 5);
});

both("a monitor that stays quietly down still accrues time", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "quietly-down" });
  await push(adapter, monitor.id, H + 10 * SEC);
  await evaluateMonitor(adapter, monitor.id, H + 80 * SEC, RUNNING);
  await evaluateMonitor(adapter, monitor.id, H + HOUR, RUNNING);
  await evaluateMonitor(adapter, monitor.id, H + 2 * HOUR, RUNNING);

  assert.deepEqual(hourly(await getHourlyRollups(adapter, monitor.id)), [
    { hour: H, up: 70 * SEC, degraded: 0, down: 3_520 * SEC },
    { hour: H + HOUR, up: 0, degraded: 0, down: 3600 * SEC },
  ]);
  const events = await getEvents(adapter, monitor.id);
  assert.equal(events.length, 2);
  assert.deepEqual([events[1].to_state, events[1].message, events[1].created_at], ["down", "missed push", H + 80 * SEC]);
});

both("a pull state is credited at most until its deadline", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "pull-deadline",
    type: "pull",
    url: "https://example.invalid/health",
  });
  await applyPullResult(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC }, RUNNING);
  await evaluateMonitor(adapter, monitor.id, H + HOUR, RUNNING);
  await evaluateMonitor(adapter, monitor.id, H + 2 * HOUR, RUNNING);

  assert.deepEqual(hourly(await getHourlyRollups(adapter, monitor.id)), [
    { hour: H, up: 70 * SEC, degraded: 0, down: 0 },
  ]);
  assert.equal((await getMonitor(adapter, monitor.id)).evaluated_at, H + 2 * HOUR);
});

both("the hour before midnight goes to that day's rollup", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "before-midnight", interval_seconds: 7200, grace_seconds: 0 });
  await push(adapter, monitor.id, H + DAY - 30 * MIN);
  await evaluateMonitor(adapter, monitor.id, H + DAY, RUNNING);
  await evaluateMonitor(adapter, monitor.id, H + DAY + HOUR, RUNNING);

  assert.deepEqual(
    (await getDailyRollups(adapter, monitor.id)).map((row) => ({ day: row.day, up: row.up_ms })),
    [
      { day: H, up: 30 * MIN },
      { day: H + DAY, up: HOUR },
    ],
  );
});

both("an hourly rollup that already exists gets the counters added", async (adapter) => {
  const planted = await insertMonitor(adapter, {
    id: "hourly-planted",
    own_state: "up",
    state: "up",
    own_at: H,
    deadline_at: H + 2 * HOUR,
    interval_seconds: 7200,
    evaluated_at: H,
    open_hour: H,
  });
  const other = await insertMonitor(adapter, { ...planted, id: "hourly-other", rev: crypto.randomUUID() });
  await adapter
    .prepare("INSERT INTO rollup_hourly (monitor_id, hour, up_ms, degraded_ms, down_ms) VALUES (?, ?, ?, 0, 0)")
    .bind(planted.id, H, 1000)
    .run();

  const outcomes = await commitOperations(
    adapter,
    [planted, other].map((monitor) => ({ monitorId: monitor.id, operation: { kind: "evaluate", at: H + HOUR } })),
    RUNNING,
  );
  assert.deepEqual(
    outcomes.map((outcome) => outcome.written),
    [true, true],
  );
  assert.deepEqual(hourly(await getHourlyRollups(adapter, planted.id)), [
    { hour: H, up: HOUR + 1000, degraded: 0, down: 0 },
  ]);
  assert.deepEqual(hourly(await getHourlyRollups(adapter, other.id)), [{ hour: H, up: HOUR, degraded: 0, down: 0 }]);
});

// ---------------------------------------------------------------- Canary not running

both("a state is credited up to its deadline whatever the gap", async (adapter) => {
  // Interval 24 h; Canary stops a minute after the push and is back at 03:30.
  const monitor = await insertMonitor(adapter, { id: "long-interval", interval_seconds: 86_400, grace_seconds: 0 });
  await push(adapter, monitor.id, H);
  await evaluateMonitor(adapter, monitor.id, H + 3.5 * HOUR, { lastRunAt: H + MIN });

  assert.deepEqual(hourly(await getHourlyRollups(adapter, monitor.id)), [
    { hour: H, up: HOUR, degraded: 0, down: 0 },
    { hour: H + HOUR, up: HOUR, degraded: 0, down: 0 },
    { hour: H + 2 * HOUR, up: HOUR, degraded: 0, down: 0 },
  ]);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.up_ms, 30 * MIN);
  assert.equal(row.state, "up");
});

both("down time after the deadline is no data only while Canary was not running", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "outage-after-miss", ...WEBHOOK });
  await push(adapter, monitor.id, H);
  // Running: the missed push at 70 s is seen at 80 s.
  await evaluateMonitor(adapter, monitor.id, H + 80 * SEC, { lastRunAt: H + 20 * SEC });
  // Not running from 80 s until 59 min. Nothing else is due, but the gap is.
  const quiet = await getMonitor(adapter, monitor.id);
  assert.equal(isEvaluationDue(quiet, H + 59 * MIN, RUNNING), false);
  assert.equal(isEvaluationDue(quiet, H + 59 * MIN, { lastRunAt: H + 80 * SEC }), true);
  await evaluateMonitor(adapter, monitor.id, H + 59 * MIN, { lastRunAt: H + 80 * SEC });
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.down_ms, 10 * SEC);
  // Running again for the last minute.
  await evaluateMonitor(adapter, monitor.id, H + HOUR, { lastRunAt: H + 59 * MIN });

  assert.deepEqual(hourly(await getHourlyRollups(adapter, monitor.id)), [
    { hour: H, up: 70 * SEC, degraded: 0, down: 70 * SEC },
  ]);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  // Already down before the gap: no second alert.
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
});

both("a gap counts as not running only when the last run is more than 240 s ago", async (adapter) => {
  const running = await insertMonitor(adapter, { id: "gap-240" });
  const stopped = await insertMonitor(adapter, { id: "gap-241" });
  for (const monitor of [running, stopped]) await push(adapter, monitor.id, H);
  // Both deadlines (70 s) pass before the last run, so both go down normally.
  await evaluateMonitor(adapter, running.id, H + 320 * SEC, { lastRunAt: H + 80 * SEC });
  await evaluateMonitor(adapter, stopped.id, H + 320 * SEC, { lastRunAt: H + 79 * SEC });

  assert.equal((await getMonitor(adapter, running.id)).down_ms, 250 * SEC);
  assert.equal((await getMonitor(adapter, stopped.id)).down_ms, 9 * SEC);
});

both("an overdue push monitor goes to no data after an outage and gets interval + grace", async (adapter) => {
  // Interval 60 s, grace 10 s; Canary stops at 30 s and is back at 10 min.
  const back = H + 10 * MIN;
  const sender = await insertMonitor(adapter, { id: "outage-sender-kept-pushing", ...WEBHOOK });
  const stopped = await insertMonitor(adapter, { id: "outage-sender-stopped", ...WEBHOOK });
  for (const monitor of [sender, stopped]) {
    await push(adapter, monitor.id, H);
    const outcome = await evaluateMonitor(adapter, monitor.id, back, { lastRunAt: H + 30 * SEC });
    assert.equal(outcome.written, true);
    const row = await getMonitor(adapter, monitor.id);
    assert.equal(row.state, null);
    assert.equal(row.own_state, null);
    assert.equal(row.deadline_at, back + 70 * SEC);
    assert.equal(row.up_ms, 70 * SEC);
    assert.equal(row.down_ms, 0);
    assert.equal(nextEvaluationAt(row), back + 70 * SEC);
  }

  // A sender that never stopped: back to up, compared with the last known up,
  // so no new event and no alert.
  await push(adapter, sender.id, back + 30 * SEC, {}, { lastRunAt: back });
  assert.equal((await getMonitor(adapter, sender.id)).state, "up");
  assert.deepEqual(
    (await getEvents(adapter, sender.id)).map((event) => [event.from_state, event.to_state]),
    [[null, "up"]],
  );
  assert.equal((await getAlerts(adapter, sender.id)).length, 0);

  // A sender that did stop: missed push one interval + grace after Canary is back.
  await evaluateMonitor(adapter, stopped.id, back + 69 * SEC, { lastRunAt: back + 60 * SEC });
  assert.equal((await getMonitor(adapter, stopped.id)).state, null);
  await evaluateMonitor(adapter, stopped.id, back + 70 * SEC, { lastRunAt: back + 60 * SEC });
  const row = await getMonitor(adapter, stopped.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_message, "missed push");
  assert.equal(row.up_ms, 70 * SEC); // still the open hour: only the time before the first deadline
  assert.equal(row.down_ms, 0);
  const alerts = await getAlerts(adapter, stopped.id);
  assert.deepEqual(
    alerts.map((alert) => [alert.from_state, alert.to_state, alert.message]),
    [["up", "down", "Watchdog - Example: up to down"]],
  );
});

both("a sub-check that expires while Canary was not running gets its TTL again", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "outage-subcheck", interval_seconds: 86_400, ...WEBHOOK });
  await push(adapter, monitor.id, H);
  await push(adapter, monitor.id, H + 10 * SEC, { check: "db", ttlSeconds: 60 });
  const back = H + 30 * MIN;
  await evaluateMonitor(adapter, monitor.id, back, { lastRunAt: H + 20 * SEC });

  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  const [check] = parseSubchecks(row);
  assert.equal(check.state, "up");
  assert.equal(check.expires_at, back + 60 * SEC);
  assert.equal(row.up_ms, 70 * SEC);
  assert.equal(row.degraded_ms, 0);

  await evaluateMonitor(adapter, monitor.id, back + 60 * SEC, { lastRunAt: back + 30 * SEC });
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "degraded");
  assert.equal(parseSubchecks(row)[0].message, "expired");
  assert.equal(row.up_ms, 130 * SEC);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
});

both("a deadline that falls in a second outage gets a new deadline and later goes down", async (adapter) => {
  // Interval 60 s, grace 10 s, one push. Off from 30 s to 600 s, one tick, then off until 1,200 s.
  const monitor = await insertMonitor(adapter, { id: "two-outages", ...WEBHOOK });
  await push(adapter, monitor.id, H);
  await evaluateMonitor(adapter, monitor.id, H + 600 * SEC, { lastRunAt: H + 30 * SEC });
  let row = await getMonitor(adapter, monitor.id);
  assert.deepEqual([row.state, row.deadline_at], [null, H + 670 * SEC]);

  assert.equal(isEvaluationDue(row, H + 1200 * SEC, { lastRunAt: H + 600 * SEC }), true);
  await evaluateMonitor(adapter, monitor.id, H + 1200 * SEC, { lastRunAt: H + 600 * SEC });
  row = await getMonitor(adapter, monitor.id);
  assert.deepEqual([row.state, row.deadline_at], [null, H + 1270 * SEC]);
  assert.equal(nextEvaluationAt(row), H + 1270 * SEC);

  await evaluateMonitor(adapter, monitor.id, H + 1270 * SEC, { lastRunAt: H + 1260 * SEC });
  row = await getMonitor(adapter, monitor.id);
  assert.deepEqual([row.state, row.own_message], ["down", "missed push"]);
  assert.deepEqual(
    (await getAlerts(adapter, monitor.id)).map((alert) => [alert.from_state, alert.to_state, alert.message]),
    [["up", "down", "Watchdog - Example: up to down"]],
  );
  assert.equal(row.up_ms, 70 * SEC);
  assert.equal(row.down_ms, 0); // the missed push is at the end of this evaluation

  // Interval 24 h, grace 1 h: off for 5 minutes at the first deadline and 10 minutes at the second.
  const daily = await insertMonitor(adapter, { id: "two-outages-daily", interval_seconds: 86_400, grace_seconds: 3600, ...WEBHOOK });
  await push(adapter, daily.id, H);
  const first = H + 25 * HOUR;
  await evaluateMonitor(adapter, daily.id, first + 3 * MIN, { lastRunAt: first - 2 * MIN });
  const second = first + 3 * MIN + 25 * HOUR;
  assert.equal((await getMonitor(adapter, daily.id)).deadline_at, second);
  await evaluateMonitor(adapter, daily.id, second + 5 * MIN, { lastRunAt: second - 5 * MIN });
  assert.equal((await getMonitor(adapter, daily.id)).deadline_at, second + 5 * MIN + 25 * HOUR);
  const weekLater = H + 7 * DAY;
  await evaluateMonitor(adapter, daily.id, weekLater, { lastRunAt: weekLater - MIN });
  assert.equal((await getMonitor(adapter, daily.id)).state, "down");
  assert.equal((await getAlerts(adapter, daily.id)).length, 1);
});

both("a monitor pushed down stays down across an outage", async (adapter) => {
  const back = H + 10 * MIN;
  const recovers = await insertMonitor(adapter, { id: "pushed-down-recovers", ...WEBHOOK });
  const stillDown = await insertMonitor(adapter, { id: "pushed-down-still-down", ...WEBHOOK });
  for (const monitor of [recovers, stillDown]) {
    await push(adapter, monitor.id, H, { status: "down", message: "broken" });
    await evaluateMonitor(adapter, monitor.id, back, { lastRunAt: H + 30 * SEC });
    const row = await getMonitor(adapter, monitor.id);
    assert.deepEqual([row.state, row.own_state, row.own_message], ["down", "down", "broken"]);
    // Reported until its deadline; the rest of the gap is no data.
    assert.equal(row.down_ms, 70 * SEC);
  }

  // Back up: the recovery alert is sent.
  await push(adapter, recovers.id, back + 30 * SEC, {}, { lastRunAt: back });
  assert.deepEqual(
    (await getAlerts(adapter, recovers.id)).map((alert) => [alert.from_state, alert.to_state, alert.message]),
    [
      [null, "down", "Watchdog - Example: no data to down"],
      ["down", "up", "Watchdog - Example: recovered (down to up)"],
    ],
  );

  // Still down: no second alert.
  await push(adapter, stillDown.id, back + 30 * SEC, { status: "down", message: "broken" }, { lastRunAt: back });
  assert.equal((await getMonitor(adapter, stillDown.id)).state, "down");
  assert.equal((await getAlerts(adapter, stillDown.id)).length, 1);
  assert.equal((await getEvents(adapter, stillDown.id)).length, 1);
});

both("alerts after an outage compare with the last known state", async (adapter) => {
  const back = H + 10 * MIN;
  const outage = { lastRunAt: H + 30 * SEC };

  // Up, outage, then degraded: one alert, up to degraded.
  const degrades = await insertMonitor(adapter, { id: "outage-then-degraded", ...WEBHOOK });
  await push(adapter, degrades.id, H);
  await evaluateMonitor(adapter, degrades.id, back, outage);
  assert.equal((await getMonitor(adapter, degrades.id)).state, null);
  await push(adapter, degrades.id, back + 30 * SEC, { status: "degraded", message: "slow" }, { lastRunAt: back });
  assert.deepEqual(
    (await getAlerts(adapter, degrades.id)).map((alert) => [alert.from_state, alert.to_state, alert.message]),
    [["up", "degraded", "Watchdog - Example: up to degraded"]],
  );

  // Down because of a sub-check, outage, then the main push: no second alert.
  const subDown = await insertMonitor(adapter, { id: "outage-subcheck-down", ...WEBHOOK });
  await push(adapter, subDown.id, H);
  await push(adapter, subDown.id, H + 5 * SEC, { status: "down", message: "db down", check: "db" });
  await evaluateMonitor(adapter, subDown.id, back, outage);
  let row = await getMonitor(adapter, subDown.id);
  assert.deepEqual([row.state, row.last_state], [null, "down"]);
  // The monitor was pushed before, so it is not awaiting its first push.
  const subOutcome = await push(adapter, subDown.id, back + 10 * SEC, { status: "down", message: "db down", check: "db" }, { lastRunAt: back });
  assert.equal(subOutcome.duplicate, undefined);
  assert.deepEqual([subOutcome.state, subOutcome.awaitingMainPush], [null, false]);
  const subDuplicate = await push(adapter, subDown.id, back + 15 * SEC, { status: "down", message: "db down", check: "db" }, { lastRunAt: back });
  assert.deepEqual([subDuplicate.duplicate, subDuplicate.awaitingMainPush], [true, false]);
  await push(adapter, subDown.id, back + 30 * SEC, {}, { lastRunAt: back });
  row = await getMonitor(adapter, subDown.id);
  assert.equal(row.state, "down");
  assert.deepEqual(
    (await getAlerts(adapter, subDown.id)).map((alert) => [alert.from_state, alert.to_state]),
    [["up", "down"]],
  );
});

both("a reported down still within its deadline counts in a gap", async (adapter) => {
  // The monitor itself is pushed down with a 24 h deadline; an unrelated sub-check expired earlier.
  const monitor = await insertMonitor(adapter, { id: "reported-down-gap", interval_seconds: 86_400, grace_seconds: 0 });
  await push(adapter, monitor.id, H, { status: "down", message: "broken" });
  await push(adapter, monitor.id, H + 10 * SEC, { check: "db", ttlSeconds: 60 });
  await evaluateMonitor(adapter, monitor.id, H + 70 * SEC, RUNNING);
  assert.equal(parseSubchecks(await getMonitor(adapter, monitor.id))[0].message, "expired");

  // Not running from 120 s to 1,080 s.
  await evaluateMonitor(adapter, monitor.id, H + 1080 * SEC, { lastRunAt: H + 120 * SEC });
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.down_ms, 1080 * SEC);

  // An `up` still within its deadline next to an expired sub-check is not certain: no data in the gap.
  const up = await insertMonitor(adapter, { id: "reported-up-gap", interval_seconds: 86_400, grace_seconds: 0 });
  await push(adapter, up.id, H);
  await push(adapter, up.id, H + 10 * SEC, { check: "db", ttlSeconds: 60 });
  await evaluateMonitor(adapter, up.id, H + 70 * SEC, RUNNING);
  await evaluateMonitor(adapter, up.id, H + 1080 * SEC, { lastRunAt: H + 120 * SEC });
  const upRow = await getMonitor(adapter, up.id);
  assert.deepEqual([upRow.up_ms, upRow.degraded_ms], [70 * SEC, 50 * SEC]);

  // A sub-check reported down until its TTL runs out inside the gap counts only until then.
  const partly = await insertMonitor(adapter, { id: "reported-down-ttl-gap", interval_seconds: 86_400, grace_seconds: 0 });
  await push(adapter, partly.id, H);
  await push(adapter, partly.id, H + 10 * SEC, { check: "db", ttlSeconds: 60 });
  await evaluateMonitor(adapter, partly.id, H + 70 * SEC, RUNNING);
  await push(adapter, partly.id, H + 100 * SEC, { status: "down", message: "queue stuck", check: "queue", ttlSeconds: 600 });
  await evaluateMonitor(adapter, partly.id, H + 1080 * SEC, { lastRunAt: H + 120 * SEC });
  const partlyRow = await getMonitor(adapter, partly.id);
  assert.deepEqual([partlyRow.degraded_ms, partlyRow.down_ms], [30 * SEC, 600 * SEC]);
});

// ---------------------------------------------------------------- sub-checks

both("a sub-check with ttl expires to degraded/expired", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "subcheck-expiry" });
  await push(adapter, monitor.id, H + 10 * SEC);
  await push(adapter, monitor.id, H + 20 * SEC, { check: "db", ttlSeconds: 30 });

  await evaluateMonitor(adapter, monitor.id, H + 50 * SEC, RUNNING);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "degraded");
  assert.equal(row.own_state, "up");
  const [subcheck] = parseSubchecks(row);
  assert.deepEqual(
    [subcheck.state, subcheck.message, subcheck.expires_at, subcheck.ttl_seconds],
    ["degraded", "expired", H + 50 * SEC, 30],
  );
  assert.equal(row.up_ms, 40 * SEC);
  assert.equal(row.degraded_ms, 0);

  await evaluateMonitor(adapter, monitor.id, H + 100 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_message, "missed push");
  assert.equal(row.up_ms, 40 * SEC);
  assert.equal(row.degraded_ms, 30 * SEC);
  assert.equal(row.down_ms, 20 * SEC);

  assert.deepEqual(
    (await getEvents(adapter, monitor.id)).map((event) => [event.from_state, event.to_state, event.message]),
    [
      [null, "up", "up"],
      ["up", "degraded", "expired"],
      ["degraded", "down", "missed push"],
    ],
  );
});

both("a sub-check without ttl never expires and does not keep the monitor up", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "subcheck-no-ttl" });
  await push(adapter, monitor.id, H + 10 * SEC);
  await push(adapter, monitor.id, H + 20 * SEC, { check: "db" });

  await evaluateMonitor(adapter, monitor.id, H + 70 * SEC, RUNNING);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(parseSubchecks(row)[0].expires_at, null);

  await evaluateMonitor(adapter, monitor.id, H + 90 * SEC, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_message, "missed push");
  const [subcheck] = parseSubchecks(row);
  assert.equal(subcheck.state, "up");
  assert.equal(subcheck.expires_at, null);
  assert.equal(row.own_at, H + 10 * SEC);
});

both("worst-of combines the monitor and its sub-checks", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "worst-of" });
  const stateAfter = async (at: number, extra: Partial<PushInput>) => {
    await push(adapter, monitor.id, at, extra);
    return (await getMonitor(adapter, monitor.id)).state;
  };
  await push(adapter, monitor.id, H + 10 * SEC);
  assert.equal(await stateAfter(H + 20 * SEC, { status: "down", message: "db down", check: "db" }), "down");
  assert.equal(await stateAfter(H + 40 * SEC, { status: "degraded", message: "db slow", check: "db" }), "degraded");
  assert.equal(await stateAfter(H + 50 * SEC, { status: "degraded", message: "api slow", check: "api" }), "degraded");
  assert.equal(await stateAfter(H + 60 * SEC, { message: "ok", check: "db" }), "degraded");
  assert.equal(await stateAfter(H + 70 * SEC, { message: "ok", check: "api" }), "up");
  assert.equal((await getMonitor(adapter, monitor.id)).own_at, H + 10 * SEC);
});

both("a sub-check that is down before the monitor's own first push stays no data", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "subcheck-first", ...WEBHOOK });
  const subcheck = await push(adapter, monitor.id, H + 10 * SEC, { status: "down", message: "db down", check: "db" });
  assert.equal(subcheck.written, true);
  assert.equal(subcheck.state, null);
  assert.equal(subcheck.awaitingMainPush, true);
  assert.equal((await getEvents(adapter, monitor.id)).length, 0);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  const main = await push(adapter, monitor.id, H + 20 * SEC);
  assert.equal(main.state, "down");
  assert.equal(main.awaitingMainPush, undefined);
  assert.deepEqual(
    (await getAlerts(adapter, monitor.id)).map((alert) => [alert.from_state, alert.to_state]),
    [[null, "down"]],
  );

  const later = await push(adapter, monitor.id, H + 30 * SEC, { check: "db" });
  assert.equal(later.awaitingMainPush, false);
  assert.equal(later.state, "up");
});

both("at most 20 sub-checks per monitor", async (adapter) => {
  const existing: SubCheck[] = Array.from({ length: 20 }, (_, index) => ({
    name: `check-${index}`,
    state: "up",
    message: "",
    updated_at: H,
    ttl_seconds: null,
    expires_at: null,
  }));
  const monitor = await insertMonitor(adapter, {
    id: "subcheck-limit",
    own_state: "up",
    state: "up",
    own_at: H,
    deadline_at: H + 70 * SEC,
    evaluated_at: H,
    open_hour: H,
    subchecks: JSON.stringify(existing),
  });

  const tooMany = await push(adapter, monitor.id, H + 40 * SEC, { check: "check-20" });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.reason, "invalid");
  assert.equal(parseSubchecks(await getMonitor(adapter, monitor.id)).length, 20);

  const updateExisting = await push(adapter, monitor.id, H + 40 * SEC, { check: "check-0" });
  assert.equal(updateExisting.ok, true);
  assert.equal(updateExisting.written, true);
});

// ---------------------------------------------------------------- pull

both("one pull failure keeps the state; two in a row make it down", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "pull-retry",
    type: "pull",
    url: "https://example.invalid/health",
    ...WEBHOOK,
  });
  const pull = (status: "up" | "degraded" | "down", at: number, message = "") =>
    applyPullResult(adapter, monitor.id, { status, message, at }, RUNNING);

  await pull("up", H);
  await pull("down", H + 60 * SEC, "HTTP 500");
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(row.own_message, "");
  assert.equal(row.fail_count, 1);
  assert.equal(row.deadline_at, H + 130 * SEC);
  assert.equal((await getEvents(adapter, monitor.id)).length, 1);

  await pull("up", H + 120 * SEC);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.fail_count, 0);
  assert.equal(row.up_ms, 120 * SEC);

  await pull("down", H + 180 * SEC, "HTTP 500");
  await pull("down", H + 240 * SEC, "timeout");
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_message, "timeout");
  assert.equal(row.fail_count, 2);

  await pull("up", H + 300 * SEC);
  assert.deepEqual(
    parseResults(await getMonitor(adapter, monitor.id)).map((entry) => entry.status),
    ["up", "down", "up", "down", "down", "up"],
  );
  assert.deepEqual(
    (await getAlerts(adapter, monitor.id)).map((alert) => [alert.from_state, alert.to_state]),
    [
      ["up", "down"],
      ["down", "up"],
    ],
  );
});

both("a pull monitor that is dead from its first check alerts once it is down", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "pull-dead",
    type: "pull",
    url: "https://example.invalid/health",
    ...WEBHOOK,
  });
  await applyPullResult(adapter, monitor.id, { status: "down", message: "refused", at: H }, RUNNING);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, null);
  assert.equal((await getEvents(adapter, monitor.id)).length, 0);

  await applyPullResult(adapter, monitor.id, { status: "down", message: "refused", at: H + 60 * SEC }, RUNNING);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.deepEqual(
    (await getAlerts(adapter, monitor.id)).map((alert) => [alert.from_state, alert.to_state, alert.message]),
    [[null, "down", "Watchdog - Example: no data to down"]],
  );
});

// ---------------------------------------------------------------- push controls

both("identical pushes on a short interval are never dropped", async (adapter) => {
  // Interval 20 s, grace 5 s, up every 20 s for 2 minutes, a scheduler every 10 s.
  const monitor = await insertMonitor(adapter, { id: "short-interval", interval_seconds: 20, grace_seconds: 5, ...WEBHOOK });
  for (let second = 0; second <= 120; second += 10) {
    if (second % 20 === 0) {
      const outcome = await push(adapter, monitor.id, H + second * SEC);
      assert.equal(outcome.written, true, `push at ${second} s`);
    } else {
      await evaluateMonitor(adapter, monitor.id, H + second * SEC, RUNNING);
    }
  }
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(row.down_ms, 0);
  assert.equal((await getEvents(adapter, monitor.id)).length, 1);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
});

both("a jittery sender within its interval never misses", async (adapter) => {
  // Interval 60 s, grace 10 s, pushes at 0, 29 and 89 s.
  const monitor = await insertMonitor(adapter, { id: "jitter", ...WEBHOOK });
  await push(adapter, monitor.id, H);
  assert.equal((await push(adapter, monitor.id, H + 29 * SEC)).written, true);
  await evaluateMonitor(adapter, monitor.id, H + 70 * SEC, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).state, "up");
  await push(adapter, monitor.id, H + 89 * SEC);
  await evaluateMonitor(adapter, monitor.id, H + 99 * SEC, RUNNING);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(row.down_ms, 0);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
});

both("a sub-check pushed with a ttl is never dropped", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "ttl-pushes", interval_seconds: 300, ...WEBHOOK });
  await push(adapter, monitor.id, H);
  for (const second of [5, 25, 45, 65]) {
    const outcome = await push(adapter, monitor.id, H + second * SEC, { check: "db", ttlSeconds: 25 });
    assert.equal(outcome.written, true, `sub-check push at ${second} s`);
    await evaluateMonitor(adapter, monitor.id, H + (second + 10) * SEC, RUNNING);
  }
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(parseSubchecks(row)[0].message, "");
  assert.equal(row.degraded_ms, 0);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  // The same push with a new ttl within 30 s takes the new ttl.
  await push(adapter, monitor.id, H + 80 * SEC, { check: "db", ttlSeconds: 5 });
  assert.equal(parseSubchecks(await getMonitor(adapter, monitor.id))[0].expires_at, H + 85 * SEC);
  await evaluateMonitor(adapter, monitor.id, H + 85 * SEC, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).state, "degraded");
});

both("a matching push after a missed push is written and recovers", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "recover-after-miss", interval_seconds: 20, grace_seconds: 5 });
  await push(adapter, monitor.id, H);
  await evaluateMonitor(adapter, monitor.id, H + 26 * SEC, RUNNING);
  assert.equal((await getMonitor(adapter, monitor.id)).state, "down");
  const outcome = await push(adapter, monitor.id, H + 28 * SEC);
  assert.equal(outcome.written, true);
  assert.equal(outcome.state, "up");
});

both("an identical push is dropped within the smaller of 30 s and the grace", async (adapter) => {
  const recorder = recordingAdapter(adapter);
  // Grace 20 s: the window is 20 s.
  const short = await insertMonitor(adapter, { id: "dedupe-grace", interval_seconds: 60, grace_seconds: 20 });
  await push(adapter, short.id, H);
  const dropped = await push(recorder.adapter, short.id, H + 19 * SEC);
  assert.deepEqual([dropped.ok, dropped.duplicate, dropped.written], [true, true, false]);
  assert.equal(recorder.batchCount(), 0);
  assert.equal((await push(adapter, short.id, H + 20 * SEC)).written, true);
  // A sender back on its interval after a dropped push still lands in time.
  assert.equal((await push(adapter, short.id, H + 39 * SEC)).duplicate, true);
  await evaluateMonitor(adapter, short.id, H + 99 * SEC, RUNNING);
  assert.equal((await getMonitor(adapter, short.id)).state, "up");

  // Grace 60 s: the window is capped at 30 s.
  const long = await insertMonitor(adapter, { id: "dedupe-cap", interval_seconds: 60, grace_seconds: 60 });
  await push(adapter, long.id, H);
  assert.equal((await push(adapter, long.id, H + 29 * SEC)).duplicate, true);
  assert.equal((await push(adapter, long.id, H + 30 * SEC)).written, true);
  // A different message or status is not a duplicate.
  assert.equal((await push(adapter, long.id, H + 31 * SEC, { message: "other" })).written, true);
  assert.equal((await push(adapter, long.id, H + 32 * SEC, { status: "degraded", message: "other" })).written, true);

  // Grace 0: nothing is dropped.
  const none = await insertMonitor(adapter, { id: "dedupe-none", interval_seconds: 60, grace_seconds: 0 });
  await push(adapter, none.id, H);
  assert.equal((await push(adapter, none.id, H + 1 * SEC)).written, true);

  // A sub-check push without ttl is dropped within 30 s.
  await push(adapter, long.id, H + 40 * SEC, { check: "db" });
  assert.equal((await push(adapter, long.id, H + 69 * SEC, { check: "db" })).duplicate, true);
  assert.equal((await push(adapter, long.id, H + 70 * SEC, { check: "db" })).written, true);
  assert.equal((await push(adapter, long.id, H + 71 * SEC, { check: "db", message: "x" })).written, true);
});

both("a sub-check push with a new status is not a duplicate", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "subcheck-status-change", ...WEBHOOK });
  await push(adapter, monitor.id, H);
  await push(adapter, monitor.id, H + 5 * SEC, { check: "db" });
  const outcome = await push(adapter, monitor.id, H + 10 * SEC, { status: "down", check: "db" });
  assert.deepEqual([outcome.written, outcome.state], [true, "down"]);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
});

both("a dropped sub-check duplicate reports whether the monitor was ever pushed", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "dedupe-awaiting" });
  await push(adapter, monitor.id, H, { check: "db" });
  const before = await push(adapter, monitor.id, H + 5 * SEC, { check: "db" });
  assert.deepEqual([before.duplicate, before.awaitingMainPush], [true, true]);
  await push(adapter, monitor.id, H + 10 * SEC);
  const after = await push(adapter, monitor.id, H + 15 * SEC, { check: "db" });
  assert.deepEqual([after.duplicate, after.awaitingMainPush], [true, false]);
});

both("senders that keep to their interval are never refused in a full hour", async (adapter) => {
  // The three senders from the review, at the default cap of 120, from 00:00 to 01:05.
  const fast = await insertMonitor(adapter, { id: "cap-fast", interval_seconds: 20, grace_seconds: 5, ...WEBHOOK });
  const shortTtl = await insertMonitor(adapter, { id: "cap-short-ttl", ...WEBHOOK });
  const twoChecks = await insertMonitor(adapter, { id: "cap-two-checks", ...WEBHOOK });
  let pushes = 0;
  for (let second = 0; second <= 65 * 60; second += 20) {
    const at = H + second * SEC;
    const sent = [
      push(adapter, fast.id, at),
      push(adapter, shortTtl.id, at + 1 * SEC, { check: "db", ttlSeconds: 25 }),
    ];
    if (second % 60 === 0) {
      sent.push(
        push(adapter, shortTtl.id, at),
        push(adapter, twoChecks.id, at),
        push(adapter, twoChecks.id, at + 1 * SEC, { check: "db", ttlSeconds: 90 }),
        push(adapter, twoChecks.id, at + 2 * SEC, { check: "queue", ttlSeconds: 90 }),
      );
    }
    for (const outcome of await Promise.all(sent)) {
      assert.equal(outcome.ok, true, `push at ${second} s: ${outcome.reason ?? ""}`);
      pushes += 1;
    }
  }
  assert.equal(pushes, 196 + 196 + 66 + 66 * 3);
  for (const monitor of [fast, shortTtl, twoChecks]) {
    const row = await getMonitor(adapter, monitor.id);
    assert.equal(row.state, "up", monitor.id);
    assert.deepEqual(
      hourly(await getHourlyRollups(adapter, monitor.id)).map((entry) => [entry.degraded, entry.down]),
      [[0, 0]],
      monitor.id,
    );
    assert.equal((await getEvents(adapter, monitor.id)).length, 1, monitor.id);
    assert.equal((await getAlerts(adapter, monitor.id)).length, 0, monitor.id);
  }
  const fastRow = await getMonitor(adapter, fast.id);
  assert.equal(fastRow.push_hour_count, 16); // 01:00:00 to 01:05:00
});

// ---------------------------------------------------------------- clock corrections

both("a push deadline before evaluated_at still fires after a large clock jump ahead", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "clock-large-push", ...WEBHOOK });
  // The host clock runs 5.5 h ahead; two pushes land inside one period there.
  const ahead = H + 5.5 * HOUR;
  await push(adapter, monitor.id, ahead - 30 * SEC);
  await push(adapter, monitor.id, ahead);
  // The clock is corrected back, a push lands, and then the sender dies.
  const corrected = H + 10 * MIN;
  await push(adapter, monitor.id, corrected);
  assert.ok(corrected + 70 * SEC < ahead);

  // At the hour end of evaluated_at the missed push is applied, once.
  await evaluateMonitor(adapter, monitor.id, H + 6 * HOUR, RUNNING);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_message, "missed push");
  assert.deepEqual(
    (await getAlerts(adapter, monitor.id)).map((alert) => [alert.from_state, alert.to_state, alert.message]),
    [["up", "down", "Watchdog - Example: up to down"]],
  );
  const daily = await getDailyRollups(adapter, monitor.id);
  assert.equal(daily.length, 1);
  assert.deepEqual([daily[0].up_ms, daily[0].degraded_ms, daily[0].down_ms], [30 * SEC, 0, 30 * MIN]);
  // Every millisecond from the first push to 06:00 is credited once.
  assert.equal(daily[0].up_ms + daily[0].degraded_ms + daily[0].down_ms, 30 * SEC + 30 * MIN);

  // Later evaluations stay down without a second alert.
  await evaluateMonitor(adapter, monitor.id, H + 7 * HOUR, RUNNING);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
  assert.equal((await getDailyRollups(adapter, monitor.id))[0].down_ms, 90 * MIN);
});

both("a push deadline before evaluated_at still fires after a small clock jump ahead", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "clock-small-push", ...WEBHOOK });
  const ahead = H + 2 * MIN;
  await push(adapter, monitor.id, ahead - 20 * SEC);
  await push(adapter, monitor.id, ahead);
  const corrected = H + 30 * SEC;
  await push(adapter, monitor.id, corrected);
  assert.ok(corrected + 70 * SEC < ahead);

  await evaluateMonitor(adapter, monitor.id, H + HOUR, RUNNING);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
  const daily = await getDailyRollups(adapter, monitor.id);
  assert.deepEqual([daily[0].up_ms, daily[0].degraded_ms, daily[0].down_ms], [20 * SEC, 0, 58 * MIN]);
  assert.equal(daily[0].up_ms + daily[0].degraded_ms + daily[0].down_ms, 58 * MIN + 20 * SEC);
});

both("a push deadline before evaluated_at still fires after the clock jumps back", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "clock-back-push", ...WEBHOOK });
  await push(adapter, monitor.id, H + 9 * MIN);
  await push(adapter, monitor.id, H + 10 * MIN);
  // The clock goes back 5 min; a push lands at 00:05 and the sender dies.
  const back = H + 5 * MIN;
  await push(adapter, monitor.id, back);
  assert.ok(back + 70 * SEC < H + 10 * MIN);

  await evaluateMonitor(adapter, monitor.id, H + HOUR, RUNNING);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 1);
  const daily = await getDailyRollups(adapter, monitor.id);
  assert.deepEqual([daily[0].up_ms, daily[0].degraded_ms, daily[0].down_ms], [60 * SEC, 0, 50 * MIN]);
  assert.equal(daily[0].up_ms + daily[0].degraded_ms + daily[0].down_ms, 51 * MIN);
});

both("a sub-check expiry before evaluated_at still fires on a pull monitor after a clock jump ahead", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "clock-pull-expiry",
    type: "pull",
    url: "https://example.invalid/health",
    ...WEBHOOK,
  });
  await applyPullResult(adapter, monitor.id, { status: "up", message: "", at: H }, RUNNING);
  const ahead = H + 5.5 * HOUR;
  await applyPullResult(adapter, monitor.id, { status: "up", message: "", at: ahead }, RUNNING);
  await push(adapter, monitor.id, ahead, { check: "db", ttlSeconds: 3600 });
  // After the clock is corrected, a sub-check push sets a TTL that ends before evaluated_at.
  const corrected = H + 10 * MIN;
  await push(adapter, monitor.id, corrected, { check: "db", ttlSeconds: 60 });
  assert.ok(corrected + 60 * SEC < ahead);

  await evaluateMonitor(adapter, monitor.id, H + 6 * HOUR, RUNNING);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "degraded");
  const [check] = parseSubchecks(row);
  assert.deepEqual([check.state, check.message], ["degraded", "expired"]);
  assert.deepEqual(
    (await getAlerts(adapter, monitor.id)).map((alert) => [alert.from_state, alert.to_state, alert.message]),
    [["up", "degraded", "Watchdog - Example: up to degraded"]],
  );
  // Pull time after each result's deadline is no data, and no span is credited twice.
  const daily = await getDailyRollups(adapter, monitor.id);
  assert.deepEqual([daily[0].up_ms, daily[0].degraded_ms, daily[0].down_ms], [70 * SEC, 70 * SEC, 0]);
});

both("a clock jump ahead does not keep counters in a future hour", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "clock-future-hour", ...WEBHOOK });
  await push(adapter, monitor.id, H);
  await push(adapter, monitor.id, H + 24 * HOUR);
  const corrected = H + 10 * MIN;
  await push(adapter, monitor.id, corrected);
  await push(adapter, monitor.id, corrected + 1 * SEC, { check: "db" });
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.push_hour_start, H);
  assert.equal(parseSubchecks(row)[0].rows_hour_start, H);

  // A small jump across an hour end is ignored the same way once corrected.
  const small = await insertMonitor(adapter, { id: "clock-future-hour-small", ...WEBHOOK });
  await push(adapter, small.id, H + 50 * MIN);
  await push(adapter, small.id, H + HOUR + 1 * MIN);
  const back = H + 55 * MIN;
  await push(adapter, small.id, back);
  await push(adapter, small.id, back + 1 * SEC, { check: "db" });
  const smallRow = await getMonitor(adapter, small.id);
  assert.equal(smallRow.push_hour_start, H);
  assert.equal(parseSubchecks(smallRow)[0].rows_hour_start, H);
});

test("healthy sub-checks are not refused after a large clock jump ahead is corrected [sqlite]", async () => {
  const adapter = sqlite.adapter;
  const monitor = await insertMonitor(adapter, {
    id: "clock-budget",
    interval_seconds: 86_400,
    grace_seconds: 10,
    ...WEBHOOK,
  });
  const names = ["check 0", "check 1", "check 2", "check 3", "check 4"];
  await push(adapter, monitor.id, H);
  // The host clock runs a day ahead; one round of pushes is stamped there.
  const ahead = H + 24 * HOUR;
  await push(adapter, monitor.id, ahead);
  for (const check of names) await push(adapter, monitor.id, ahead, { check, ttlSeconds: 180 });

  // Corrected back to H: a healthy sender pushes every minute for 7 h.
  for (let minute = 1; minute <= 7 * 60; minute++) {
    const at = H + minute * MIN;
    const outcomes = [await push(adapter, monitor.id, at)];
    for (const check of names) outcomes.push(await push(adapter, monitor.id, at, { check, ttlSeconds: 180 }));
    for (const outcome of outcomes) {
      assert.equal(outcome.ok, true, `minute ${minute}: ${outcome.reason ?? ""}`);
    }
  }
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
  for (const check of parseSubchecks(row)) assert.equal(check.state, "up");
});

// ---------------------------------------------------------------- write budget

interface ScheduledPush {
  at: number;
  input: Partial<Omit<PushInput, "at">>;
}

interface SimulationResult {
  /** D1 rows_written per clock hour, by the hour's start. */
  rowsByHour: Map<number, number>;
  accepted: number;
  refused: number;
  /** Refused pushes to the monitor itself, not to a sub-check. */
  refusedOwn: number;
}

/**
 * Run pushes in time order with a scheduler tick (an evaluation) every
 * minute, and count D1 rows_written per clock hour of the write.
 */
async function simulate(
  adapter: DbAdapter,
  monitorId: string,
  from: number,
  to: number,
  pushesAt: (at: number) => Partial<Omit<PushInput, "at">>[],
  stepMs = 1 * SEC,
): Promise<SimulationResult> {
  const recorder = recordingAdapter(adapter);
  const result: SimulationResult = { rowsByHour: new Map(), accepted: 0, refused: 0, refusedOwn: 0 };
  const count = (at: number, before: number) => {
    const hour = hourStart(at);
    result.rowsByHour.set(hour, (result.rowsByHour.get(hour) ?? 0) + recorder.rowsWritten() - before);
  };
  const queue: ScheduledPush[] = [];
  for (let at = from; at < to; at += stepMs) {
    for (const input of pushesAt(at)) queue.push({ at, input });
  }
  let next = 0;
  for (let tick = from; tick < to; tick += MIN) {
    while (next < queue.length && queue[next].at < tick + MIN) {
      const { at, input } = queue[next++];
      const before = recorder.rowsWritten();
      const outcome = await push(recorder.adapter, monitorId, at, input);
      if (outcome.ok) result.accepted += 1;
      else {
        assert.equal(outcome.reason, "rate_limited");
        result.refused += 1;
        if (input.check === undefined) result.refusedOwn += 1;
      }
      count(at, before);
    }
    const before = recorder.rowsWritten();
    await evaluateMonitor(recorder.adapter, monitorId, tick + MIN, RUNNING);
    count(tick + MIN, before);
  }
  return result;
}

/** The analytic bound from the spec, for a 1-minute monitor at the default limit of 120. */
const OWN_ROWS_PER_HOUR = (120 + 120) * (ROW_COST.monitor + ROW_COST.event + ROW_COST.alert);
const SUBCHECK_ROWS_BOUND =
  SUBCHECK_ROWS_PER_HOUR + SUBCHECK_LIMIT * (ROW_COST.monitor + ROW_COST.event + ROW_COST.alert);
const MONITOR_ROWS_PER_HOUR = OWN_ROWS_PER_HOUR + SUBCHECK_ROWS_BOUND + 1 + 2 * ROW_COST.rollup;

test("the write budget bound for one 1-minute monitor", () => {
  assert.equal(OWN_ROWS_PER_HOUR, 1920);
  assert.equal(SUBCHECK_ROWS_BOUND, 1660);
  assert.equal(MONITOR_ROWS_PER_HOUR, 3585);
  assert.equal(MONITOR_ROWS_PER_HOUR * 24, 86_040);
  assert.equal(pushAllowancePerHour(120, 60), 120);
  assert.equal(pushAllowancePerHour(120, 20), 360);
  assert.equal(pushAllowancePerHour(3, 3600), 3);
  assert.equal(subcheckRowsPerHour(60), SUBCHECK_ROWS_PER_HOUR);
  assert.equal(subcheckRowsPerHour(3600), SUBCHECK_ROWS_PER_HOUR);
  assert.equal(subcheckRowsPerHour(30), 3000);
  assert.equal(subcheckRowsPerHour(10), 9000);
});

test("a sub-check with a TTL shorter than its push interval stays within the row budget [d1]", async (t) => {
  // The review's failing case: one sub-check, ttl=5, pushed `up` every 10 s,
  // and the monitor itself every 60 s, from 23:55 to 01:05.
  const monitor = await insertMonitor(d1.adapter, { id: "budget-short-ttl", ...WEBHOOK });
  const result = await simulate(d1.adapter, monitor.id, H - 5 * MIN, H + 65 * MIN, (at) => {
    const second = (at - H) / SEC;
    const pushes: Partial<Omit<PushInput, "at">>[] = [];
    if (second % 60 === 0) pushes.push({});
    if (((second % 10) + 10) % 10 === 1) pushes.push({ check: "db", ttlSeconds: 5 });
    return pushes;
  });
  const fullHour = result.rowsByHour.get(H) ?? 0;
  t.diagnostic(`rows in 00:00-01:00: ${fullHour}; accepted ${result.accepted}, refused ${result.refused}`);
  assert.equal(result.refusedOwn, 0);
  // Without the budget this sender wrote 5,509 rows an hour.
  assert.ok(fullHour <= SUBCHECK_ROWS_BOUND + 60 + 5, `${fullHour} rows`);
  assert.ok(result.refused > 0);
  const row = await getMonitor(d1.adapter, monitor.id);
  assert.equal(row.own_state, "up");
  assert.equal(
    (await getEvents(d1.adapter, monitor.id)).some((event) => event.to_state === "down"),
    false,
  );
});

test("a sender that changes state on every push stays within the bound [d1]", async (t) => {
  // From 23:58 to 01:02, alerts on. 20 sub-checks, each pushed every 60 s
  // with ttl=10 and the opposite status, so every push follows an expiry and
  // changes the state. The monitor itself pushed every 5 s for the first
  // 10 minutes of the hour and every 15 s after, its status alternating on
  // every push that can be written: its 120, then one per 30 s.
  const monitor = await insertMonitor(d1.adapter, { id: "budget-flapping", ...WEBHOOK });
  const names = Array.from({ length: SUBCHECK_LIMIT }, (_, index) => `check ${index}`);
  const result = await simulate(d1.adapter, monitor.id, H - 2 * MIN, H + 62 * MIN, (at) => {
    const second = (at - H) / SEC;
    const flip = (period: number) => (Math.floor(second / period) % 2 === 0 ? "up" : "down");
    const inHour = ((second % 3600) + 3600) % 3600;
    const pushes: Partial<Omit<PushInput, "at">>[] = [];
    if (inHour < 600 ? second % 5 === 0 : second % 15 === 0) {
      pushes.push({ status: inHour < 600 ? flip(5) : flip(30) });
    }
    names.forEach((check, index) => {
      if (((second - index) % 60 + 60) % 60 === 0) pushes.push({ status: flip(60), check, ttlSeconds: 10 });
    });
    return pushes;
  });
  const fullHour = result.rowsByHour.get(H) ?? 0;
  const worst = Math.max(...result.rowsByHour.values());
  t.diagnostic(`rows in 00:00-01:00: ${fullHour}; worst clock hour ${worst}; refused ${result.refused}`);
  // Without the budget a sender like this wrote 57,672 rows an hour.
  assert.ok(worst <= MONITOR_ROWS_PER_HOUR, `${worst} rows`);
  assert.ok(result.refused > result.refusedOwn);
  // Refused pushes to the monitor itself never made it miss its deadline.
  assert.ok(result.refusedOwn > 0);
  assert.equal(
    (await getEvents(d1.adapter, monitor.id)).some((event) => event.message === "missed push"),
    false,
  );
});

async function assertHealthy(adapter: DbAdapter, cadences: readonly number[], from: number, to: number) {
  // Interval 60 s, grace 10 s, with a tick every minute.
  for (const cadence of cadences) {
    const monitor = await insertMonitor(adapter, { id: `healthy-${cadence}`, ...WEBHOOK });
    const result = await simulate(adapter, monitor.id, from, to, (at) =>
      ((at - from) / SEC) % cadence === 0 ? [{}] : [],
    );
    const label = `every ${cadence} s`;
    const row = await getMonitor(adapter, monitor.id);
    assert.equal(row.state, "up", label);
    assert.equal(row.down_ms + row.degraded_ms, 0, label);
    const rollups = hourly(await getHourlyRollups(adapter, monitor.id));
    assert.equal(rollups.length, 2, label);
    assert.deepEqual(
      rollups.map((entry) => [entry.degraded, entry.down]),
      [
        [0, 0],
        [0, 0],
      ],
      label,
    );
    assert.equal((await getEvents(adapter, monitor.id)).length, 1, label);
    assert.equal((await getAlerts(adapter, monitor.id)).length, 0, label);
    // Pushing more than twice per interval goes over the allowance; at most twice never does.
    if (cadence >= 30) assert.equal(result.refused, 0, label);
    else assert.ok(result.refused > 0, label);
  }
}

both("senders that push more than twice per interval never go down across two hour boundaries", async (adapter) => {
  // The review's cadences, from 00:50 to 02:10: the full hour 01:00 to 02:00
  // goes over the allowance of 120.
  await assertHealthy(adapter, [20, 25, 29], H + 50 * MIN, H + 130 * MIN);
});

test("healthy senders at any cadence up to their interval never go down across two hour boundaries [sqlite]", async () => {
  await assertHealthy(sqlite.adapter, [10, 20, 25, 29, 30, 45, 59, 60], H, H + 130 * MIN);
});

test("20 sub-checks pushed every minute are never refused [sqlite]", async () => {
  const adapter = sqlite.adapter;
  const monitor = await insertMonitor(adapter, { id: "budget-twenty", ...WEBHOOK });
  const names = Array.from({ length: SUBCHECK_LIMIT }, (_, index) => `check ${index}`);
  const result = await simulate(
    adapter,
    monitor.id,
    H - 5 * MIN,
    H + 65 * MIN,
    (at) => (((at - H) / SEC) % 60 === 0 ? [{}, ...names.map((check) => ({ check, ttlSeconds: 90 }))] : []),
  );
  assert.equal(result.refused, 0);
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(subcheckRowsUsed(parseSubchecks(row), H + HOUR), 5 * SUBCHECK_LIMIT);
  assert.equal((await getEvents(adapter, monitor.id)).length, 1);
});

test("a sender that obeys Retry-After never goes down across two hour boundaries [sqlite]", async () => {
  // Interval 60 s, grace 10 s, from 00:30 to 02:10 (closed hours 00:00 and 01:00). The sender pushes every
  // `cadence` seconds and, when refused, waits as Retry-After says.
  const adapter = sqlite.adapter;
  const from = H + 30 * MIN;
  const to = H + 130 * MIN;
  for (const cadence of [20, 25, 29]) {
    const label = `every ${cadence} s`;
    const monitor = await insertMonitor(adapter, { id: `obeys-${cadence}`, ...WEBHOOK });
    let refused = 0;
    let nextPush = from;
    for (let tick = from; tick < to; tick += MIN) {
      while (nextPush < tick + MIN) {
        const outcome = await push(adapter, monitor.id, nextPush, { message: `${nextPush}` });
        if (outcome.ok) nextPush += cadence * SEC;
        else {
          assert.equal(outcome.reason, "rate_limited", label);
          assert.ok(outcome.retryAfterSeconds !== undefined && outcome.retryAfterSeconds <= 30, label);
          refused += 1;
          nextPush += outcome.retryAfterSeconds * SEC;
        }
      }
      await evaluateMonitor(adapter, monitor.id, tick + MIN, RUNNING);
    }
    assert.ok(refused > 0, label);
    const row = await getMonitor(adapter, monitor.id);
    assert.equal(row.state, "up", label);
    assert.equal(row.down_ms + row.degraded_ms, 0, label);
    assert.deepEqual(
      hourly(await getHourlyRollups(adapter, monitor.id)).map((entry) => [entry.degraded, entry.down]),
      [
        [0, 0],
        [0, 0],
      ],
      label,
    );
    assert.equal((await getEvents(adapter, monitor.id)).length, 1, label);
    assert.equal((await getAlerts(adapter, monitor.id)).length, 0, label);
  }
});

test("sub-checks pushed once per short interval are never refused across an hour boundary [sqlite]", async () => {
  // The review's cases: everything pushed once per interval, TTL 3 intervals,
  // from 00:00 to 01:10.
  const adapter = sqlite.adapter;
  for (const [interval, count] of [
    [10, 5],
    [30, 13],
  ] as const) {
    const label = `interval ${interval} s, ${count} sub-checks`;
    const monitor = await insertMonitor(adapter, {
      id: `budget-${interval}-${count}`,
      interval_seconds: interval,
      grace_seconds: 5,
      ...WEBHOOK,
    });
    const names = Array.from({ length: count }, (_, index) => `check ${index}`);
    const result = await simulate(adapter, monitor.id, H, H + 70 * MIN, (at) =>
      ((at - H) / SEC) % interval === 0 ? [{}, ...names.map((check) => ({ check, ttlSeconds: 3 * interval }))] : [],
    );
    assert.equal(result.refused, 0, label);
    const row = await getMonitor(adapter, monitor.id);
    assert.equal(row.state, "up", label);
    assert.equal(row.down_ms + row.degraded_ms, 0, label);
    assert.deepEqual(
      hourly(await getHourlyRollups(adapter, monitor.id)).map((entry) => [entry.degraded, entry.down]),
      [[0, 0]],
      label,
    );
    assert.equal((await getEvents(adapter, monitor.id)).length, 1, label);
  }
});

both("a sub-check push that closes an hour is charged its rollup rows", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "budget-rollup", interval_seconds: 3600, grace_seconds: 600 });
  await push(adapter, monitor.id, H);
  await push(adapter, monitor.id, H + 1 * SEC, { check: "db" });
  const before = parseSubchecks(await getMonitor(adapter, monitor.id))[0];
  assert.deepEqual([before.rows_hour_start, before.rows_hour_count], [H, 1]);
  // This push closes 00:00 to 01:00: the monitor row, a new hourly and a new daily rollup.
  const recorder = recordingAdapter(adapter);
  await push(recorder.adapter, monitor.id, H + HOUR + 1 * SEC, { check: "db", message: "next hour" });
  const after = parseSubchecks(await getMonitor(adapter, monitor.id))[0];
  assert.deepEqual([after.rows_hour_start, after.rows_hour_count], [H + HOUR, ROW_COST.monitor + 2 * ROW_COST.rollup]);
  if (adapter === d1.adapter) assert.equal(recorder.rowsWritten(), after.rows_hour_count);
});

both("a push stamped before a newer counted hour does not reset its counters", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "budget-late", interval_seconds: 3600, grace_seconds: 0 });
  await push(adapter, monitor.id, H + HOUR + 1 * SEC);
  await push(adapter, monitor.id, H + HOUR + 2 * SEC, { check: "db" });
  // Two requests overlapping the hour end: these were stamped just before it.
  await push(adapter, monitor.id, H + HOUR - 1 * SEC, { message: "late" });
  await push(adapter, monitor.id, H + HOUR - 1 * SEC, { check: "db", message: "late" });
  const row = await getMonitor(adapter, monitor.id);
  assert.deepEqual([row.push_hour_start, row.push_hour_count], [H + HOUR, 2]);
  const entry = parseSubchecks(row)[0];
  assert.equal(entry.rows_hour_start, H + HOUR);
  assert.ok((entry.rows_hour_count ?? 0) >= 2, `${entry.rows_hour_count}`);
});

both("a late push to a monitor without sub-checks does not reset the newer hour's counters", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "budget-late-own", interval_seconds: 3600, grace_seconds: 0 });
  await push(adapter, monitor.id, H + HOUR + 1 * SEC, { message: "new" });
  await push(adapter, monitor.id, H + HOUR - 1 * SEC, { message: "late" });
  const row = await getMonitor(adapter, monitor.id);
  assert.deepEqual([row.push_hour_start, row.push_hour_count], [H + HOUR, 2]);
});

both("a late own push keeps a newer hour counted only by sub-checks", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "budget-late-subcheck-hour",
    interval_seconds: 3600,
    grace_seconds: 0,
  });
  await push(adapter, monitor.id, H);
  await push(adapter, monitor.id, H + HOUR + 1 * SEC, { check: "db" });
  await push(adapter, monitor.id, H + HOUR - 1 * SEC, { message: "late" });
  const row = await getMonitor(adapter, monitor.id);
  assert.deepEqual([row.push_hour_start, row.push_hour_count], [H + HOUR, 1]);
});

both("the monitor's own push is never refused because of its sub-checks", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "budget-own-push",
    interval_seconds: 3600,
    grace_seconds: 0,
    ...WEBHOOK,
  });
  await push(adapter, monitor.id, H);
  // One looping sub-check that changes state on every push (8 rows each)...
  let second = 1;
  for (; second < 3600; second++) {
    const outcome = await push(adapter, monitor.id, H + second * SEC, {
      check: "loop",
      status: second % 2 === 0 ? "up" : "down",
    });
    if (!outcome.ok) {
      assert.equal(outcome.reason, "rate_limited");
      assert.equal(outcome.retryAfterSeconds, 3600 - second);
      break;
    }
  }
  assert.equal(second, Math.floor(SUBCHECK_ROWS_PER_HOUR / 8) + 1);
  // ...and then without a change (1 row each) uses up the shared budget,
  const last = second % 2 === 0 ? "down" : "up";
  for (; ; second++) {
    const outcome = await push(adapter, monitor.id, H + second * SEC, {
      check: "loop",
      status: last,
      message: `${second}`,
    });
    if (!outcome.ok) break;
  }
  assert.equal(subcheckRowsUsed(parseSubchecks(await getMonitor(adapter, monitor.id)), H), SUBCHECK_ROWS_PER_HOUR);
  // so another sub-check of the same monitor is refused too,
  const other = await push(adapter, monitor.id, H + (second + 1) * SEC, { check: "other" });
  assert.deepEqual([other.ok, other.reason], [false, "rate_limited"]);
  // but the monitor's own push is written every minute for the rest of the hour.
  for (let at = H + 5 * MIN; at < H + HOUR; at += MIN) {
    const own = await push(adapter, monitor.id, at, { message: `${at}` });
    assert.equal(own.written, true);
  }
  // The budget starts again with the next clock hour.
  assert.equal((await push(adapter, monitor.id, H + HOUR + 1 * SEC, { check: "other" })).written, true);
});

both("a TTL expiry is charged to the sub-check budget", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "budget-expiry", ...WEBHOOK });
  await push(adapter, monitor.id, H);
  await push(adapter, monitor.id, H + 1 * SEC, { check: "db", ttlSeconds: 5 });
  const pushed = parseSubchecks(await getMonitor(adapter, monitor.id))[0];
  assert.equal(pushed.rows_hour_count, 1);
  // The expiry writes the monitor row, an event and an alert: 8 rows charged.
  await evaluateMonitor(adapter, monitor.id, H + 10 * SEC, RUNNING);
  const expired = parseSubchecks(await getMonitor(adapter, monitor.id))[0];
  assert.deepEqual([expired.message, expired.rows_hour_count], ["expired", 1 + 8]);
  // The recovery push costs its row, an event and an alert.
  await push(adapter, monitor.id, H + 20 * SEC, { check: "db", ttlSeconds: 5 });
  const recovered = parseSubchecks(await getMonitor(adapter, monitor.id))[0];
  assert.deepEqual([recovered.state, recovered.rows_hour_count], ["up", 1 + 8 + 8]);
  // An expiry inside the push itself is not charged twice.
  await push(adapter, monitor.id, H + 30 * SEC, { check: "db", ttlSeconds: 5 });
  const again = parseSubchecks(await getMonitor(adapter, monitor.id))[0];
  assert.equal(again.rows_hour_count, 1 + 8 + 8 + 15);
});

both("above its allowance the monitor's own push is accepted every half interval", async (adapter) => {
  // Interval 1 h and a limit of 3: after 3 pushes, one more every 30 min.
  const monitor = await insertMonitor(adapter, {
    id: "cap-half-interval",
    interval_seconds: 3600,
    grace_seconds: 0,
    push_limit_per_hour: 3,
  });
  const at = (second: number) => H + second * SEC;
  for (const second of [1, 2, 3]) {
    assert.equal((await push(adapter, monitor.id, at(second), { message: `${second}` })).written, true);
  }
  const early = await push(adapter, monitor.id, at(1802) - 400, { message: "early" });
  // Rounded up: 1.4 s until half an interval after the push at 00:00:03.
  assert.deepEqual([early.reason, early.retryAfterSeconds], ["rate_limited", 2]);
  assert.equal((await push(adapter, monitor.id, at(1803), { message: "half" })).written, true);
  const late = await push(adapter, monitor.id, at(3402), { message: "early" });
  // The hour ends before half an interval after 00:30:03.
  assert.deepEqual([late.reason, late.retryAfterSeconds], ["rate_limited", 198]);
  const row = await getMonitor(adapter, monitor.id);
  assert.deepEqual([row.push_hour_count, row.own_message], [4, "half"]);
});

both("push validation and the hourly cap write nothing when refused", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "push-controls" });
  await push(adapter, monitor.id, H + 10 * SEC);
  for (const extra of [
    { check: "bad/name" },
    { check: "db", ttlSeconds: 0 },
    { latencyMs: -1 },
    { status: "sideways" as never },
  ] satisfies Partial<PushInput>[]) {
    const outcome = await push(adapter, monitor.id, H + 50 * SEC, extra);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, "invalid");
  }
  assert.equal((await getMonitor(adapter, monitor.id)).evaluated_at, H + 10 * SEC);

  // Interval 1 h: twice the expected pushes is 2, so the per-monitor limit of 3 applies.
  const capped = await insertMonitor(adapter, {
    id: "push-cap",
    interval_seconds: 3600,
    grace_seconds: 0,
    push_limit_per_hour: 3,
  });
  for (const [offset, message] of [
    [1, "a"],
    [40, "b"],
    [80, "c"],
  ] as const) {
    assert.equal((await push(adapter, capped.id, H + offset * SEC, { message })).written, true);
  }
  const refused = await push(adapter, capped.id, H + 120 * SEC, { message: "d" });
  assert.deepEqual(
    [refused.ok, refused.reason, refused.written, refused.retryAfterSeconds],
    // Half an interval after the last written push (00:01:20), before the hour ends.
    [false, "rate_limited", false, 1760],
  );
  const cappedRow = await getMonitor(adapter, capped.id);
  assert.equal(cappedRow.evaluated_at, H + 80 * SEC);
  assert.equal(cappedRow.push_hour_count, 3);

  const nextHour = await push(adapter, capped.id, H + HOUR + 1 * SEC, { message: "e" });
  assert.equal(nextHour.written, true);
  const resetRow = await getMonitor(adapter, capped.id);
  assert.equal(resetRow.push_hour_start, H + HOUR);
  assert.equal(resetRow.push_hour_count, 1);
});

both("a push stores its optional latency", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "push-ping" });
  await push(adapter, monitor.id, H, { latencyMs: 42.5 });
  await push(adapter, monitor.id, H + 60 * SEC);
  assert.deepEqual(
    parseResults(await getMonitor(adapter, monitor.id)).map((entry) => entry.latency_ms),
    [42.5, null],
  );
});

both("messages are cut to 512 characters without splitting a character", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "long-message", grace_seconds: 30 });
  await push(adapter, monitor.id, H, { message: "a".repeat(600) });
  assert.equal((await getMonitor(adapter, monitor.id)).own_message, "a".repeat(512));

  const emoji = `${"a".repeat(511)}\u{1F600}tail`;
  await push(adapter, monitor.id, H + 40 * SEC, { message: emoji });
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.own_message, `${"a".repeat(511)}\u{1F600}`);
  assert.equal(row.own_message?.includes("\uFFFD"), false);
  // The stored message matches, so a repeat is still a duplicate.
  assert.equal((await push(adapter, monitor.id, H + 50 * SEC, { message: emoji })).duplicate, true);
});

test("truncateMessage counts characters, not UTF-16 units, and repairs lone surrogates", () => {
  assert.equal(truncateMessage("\u{1F600}".repeat(600)), "\u{1F600}".repeat(512));
  assert.equal(truncateMessage("ok\uD83D"), "ok\uFFFD");
  assert.equal(truncateMessage(undefined), "");
});

both("a paused monitor ignores results and evaluations", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "paused",
    paused: 1,
    state: "up",
    own_state: "up",
    own_at: H,
    deadline_at: H + 70 * SEC,
    evaluated_at: H,
    open_hour: H,
  });
  const recorder = recordingAdapter(adapter);
  for (const outcome of [
    await push(recorder.adapter, monitor.id, H + 10 * SEC, { status: "down" }),
    await applyPullResult(recorder.adapter, monitor.id, { status: "down", at: H + 20 * SEC }, RUNNING),
    await evaluateMonitor(recorder.adapter, monitor.id, H + 2 * HOUR, RUNNING),
  ]) {
    assert.equal(outcome.ok, true);
    assert.equal(outcome.written, false);
  }
  assert.equal(recorder.batchCount(), 0);
  assert.deepEqual(await getMonitor(adapter, monitor.id), monitor);
});

// ---------------------------------------------------------------- alerts and retention

both("alerts are stored on state changes and name both states", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "alerts", interval_seconds: 300, grace_seconds: 0, ...WEBHOOK });
  await push(adapter, monitor.id, H + 10 * SEC);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  await push(adapter, monitor.id, H + 20 * SEC, { status: "down", message: "x" });
  await push(adapter, monitor.id, H + 30 * SEC, { status: "degraded", message: "y" });
  await push(adapter, monitor.id, H + 40 * SEC, { message: "z" });

  const alerts = await getAlerts(adapter, monitor.id);
  assert.deepEqual(
    alerts.map((alert) => [alert.from_state, alert.to_state, alert.message]),
    [
      ["up", "down", "Watchdog - Example: up to down"],
      ["down", "degraded", "Watchdog - Example: partially recovered, still degraded (down to degraded)"],
      ["degraded", "up", "Watchdog - Example: recovered (degraded to up)"],
    ],
  );
  for (const alert of alerts) {
    assert.equal(alert.sent_at, null);
    assert.equal(alert.attempts, 0);
    assert.equal(alert.next_attempt_at, alert.created_at);
  }
  const events = await getEvents(adapter, monitor.id);
  assert.equal(events.length, 4);
  assert.deepEqual([events[0].from_state, events[0].to_state], [null, "up"]);
});

both("a first known state of down alerts", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "first-down", ...WEBHOOK });
  await push(adapter, monitor.id, H, { status: "down", message: "broken" });
  assert.deepEqual(
    (await getAlerts(adapter, monitor.id)).map((alert) => [alert.from_state, alert.to_state, alert.message]),
    [[null, "down", "Watchdog - Example: no data to down"]],
  );
  const quiet = await insertMonitor(adapter, { id: "first-degraded", ...WEBHOOK });
  await push(adapter, quiet.id, H, { status: "degraded" });
  assert.equal((await getAlerts(adapter, quiet.id)).length, 0);
});

both("retention prunes old rollups and events only", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "retention" });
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
    insertHourly.bind(monitor.id, now - 7 * DAY - HOUR, 1),
    insertHourly.bind(monitor.id, now - 7 * DAY, 1),
    insertDaily.bind(monitor.id, now - 365 * DAY - DAY, 1),
    insertDaily.bind(monitor.id, now - 365 * DAY, 1),
    insertEvent.bind(monitor.id, now - 90 * DAY - 1),
    insertEvent.bind(monitor.id, now - 90 * DAY),
  ]);

  assert.deepEqual(await pruneRetention(adapter, now), { hourly: 1, daily: 1, events: 1 });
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

test("hourStart rounds down to a UTC hour", () => {
  assert.equal(hourStart(H + 59 * MIN + 59 * SEC), H);
  assert.equal(hourStart(H + HOUR), H + HOUR);
});
