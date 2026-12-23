import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { DbAdapter } from "../src/db/types.ts";
import {
  MAX_WRITE_ATTEMPTS,
  applyPullResult,
  applyPush,
  evaluateMonitor,
  hourStart,
  pruneRetention,
  type MonitorRecord,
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

both("an ordinary check writes one row (D1 rows_written)", async (adapter) => {
  const recorder = recordingAdapter(adapter);
  const monitor = await insertMonitor(adapter, { id: "ordinary-check" });

  const first = await applyPush(recorder.adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 10 * SEC,
  });
  assert.equal(first.ok, true);
  assert.equal(first.written, true);

  recorder.reset();
  const second = await applyPush(recorder.adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 70 * SEC,
  });
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
  assert.equal(recorder.batchCount(), 1);
  assert.equal(recorder.rowsWritten(), 1);

  recorder.reset();
  const subcheck = await applyPush(recorder.adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 75 * SEC,
    check: "db",
  });
  assert.equal(subcheck.ok, true);
  assert.equal(subcheck.changed, false);
  assert.equal(recorder.batchCount(), 1);
  assert.equal(recorder.rowsWritten(), 1);
});

both("two results arriving together keep both counter updates", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "concurrent-results" });
  await applyPush(adapter, monitor.id, {
    status: "up",
    message: "first",
    at: H + 5 * SEC,
  });

  let outcomeB: Awaited<ReturnType<typeof applyPush>> | undefined;
  const racer = racingAdapter(adapter, async () => {
    outcomeB = await applyPush(adapter, monitor.id, {
      status: "down",
      message: "boom",
      at: H + 30 * SEC,
    });
  });
  const outcomeA = await applyPush(racer.adapter, monitor.id, {
    status: "degraded",
    message: "slow",
    at: H + 30 * SEC,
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
    notify_type: "webhook",
    notify_webhook_url: "https://example.invalid/hook",
  });

  let subcheckOutcome: Awaited<ReturnType<typeof applyPush>> | undefined;
  const racer = racingAdapter(adapter, async () => {
    subcheckOutcome = await applyPush(adapter, monitor.id, {
      status: "down",
      message: "broken",
      at,
      check: "worker",
    });
  });
  const mainOutcome = await applyPush(racer.adapter, monitor.id, {
    status: "down",
    message: "manual",
    at,
  });

  assert.equal(subcheckOutcome?.ok, true);
  assert.equal(subcheckOutcome?.attempts, 1);
  assert.equal(mainOutcome.ok, true);
  assert.equal(mainOutcome.attempts, 2);

  const hourly = await getHourlyRollups(adapter, monitor.id);
  assert.equal(hourly.length, 1);
  assert.deepEqual(
    { hour: hourly[0].hour, up: hourly[0].up_ms, down: hourly[0].down_ms },
    { hour: H, up: 70 * SEC, down: 30 * SEC },
  );

  const daily = await getDailyRollups(adapter, monitor.id);
  assert.equal(daily.length, 1);
  assert.deepEqual(
    { day: daily[0].day, up: daily[0].up_ms, down: daily[0].down_ms },
    { day: H, up: 70 * SEC, down: 30 * SEC },
  );

  const events = await getEvents(adapter, monitor.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].from_state, "up");
  assert.equal(events[0].to_state, "down");
  assert.equal(events[0].created_at, H + 3_570_000);

  const alerts = await getAlerts(adapter, monitor.id);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].from_state, "up");
  assert.equal(alerts[0].to_state, "down");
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

both("a write that keeps losing the race gives up without side effects", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "conflict" });
  await applyPush(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC });
  const beforeRow = await getMonitor(adapter, monitor.id);

  const outcome = await applyPush(alwaysConflictAdapter(adapter), monitor.id, {
    status: "down",
    message: "never lands",
    at: H + 20 * SEC,
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "conflict");
  assert.equal(outcome.attempts, MAX_WRITE_ATTEMPTS);
  assert.deepEqual(await getMonitor(adapter, monitor.id), beforeRow);
  assert.equal((await getEvents(adapter, monitor.id)).length, 1);
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);
  assert.equal((await getHourlyRollups(adapter, monitor.id)).length, 0);
});

both("a state change across an hour boundary splits the counters", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "hour-boundary",
    interval_seconds: 600,
    grace_seconds: 60,
  });
  await applyPush(adapter, monitor.id, { status: "up", message: "start", at: H + 50 * MIN });
  await applyPush(adapter, monitor.id, { status: "down", message: "broken", at: H + 58 * MIN });
  await evaluateMonitor(adapter, monitor.id, H + HOUR);
  await applyPush(adapter, monitor.id, { status: "up", message: "ok", at: H + 65 * MIN });
  await evaluateMonitor(adapter, monitor.id, H + 76 * MIN);
  await evaluateMonitor(adapter, monitor.id, H + 2 * HOUR);

  const hourly = await getHourlyRollups(adapter, monitor.id);
  assert.equal(hourly.length, 2);
  assert.deepEqual(
    {
      hour: hourly[0].hour,
      up: hourly[0].up_ms,
      degraded: hourly[0].degraded_ms,
      down: hourly[0].down_ms,
    },
    { hour: H, up: 8 * MIN, degraded: 0, down: 2 * MIN },
  );
  assert.deepEqual(
    {
      hour: hourly[1].hour,
      up: hourly[1].up_ms,
      degraded: hourly[1].degraded_ms,
      down: hourly[1].down_ms,
    },
    { hour: H + HOUR, up: 660 * SEC, degraded: 0, down: 2_940 * SEC },
  );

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

both("1-minute and 15-minute monitors weigh the same", async (adapter) => {
  const oneMinute = await insertMonitor(adapter, {
    id: "one-minute",
    interval_seconds: 60,
    grace_seconds: 10,
  });
  for (let second = 0; second <= 3600; second += 60) {
    const outcome = await applyPush(adapter, oneMinute.id, {
      status: "up",
      message: "",
      at: H + second * SEC,
    });
    assert.equal(outcome.ok, true);
  }

  const fifteenMinutes = await insertMonitor(adapter, {
    id: "fifteen-minutes",
    interval_seconds: 900,
    grace_seconds: 10,
  });
  for (let second = 0; second <= 3600; second += 900) {
    const outcome = await applyPush(adapter, fifteenMinutes.id, {
      status: "up",
      message: "",
      at: H + second * SEC,
    });
    assert.equal(outcome.ok, true);
  }

  for (const monitor of [oneMinute, fifteenMinutes]) {
    const hourly = await getHourlyRollups(adapter, monitor.id);
    assert.equal(hourly.length, 1);
    assert.deepEqual(
      { hour: hourly[0].hour, up: hourly[0].up_ms, degraded: hourly[0].degraded_ms, down: hourly[0].down_ms },
      { hour: H, up: 3600 * SEC, degraded: 0, down: 0 },
    );
  }
  assert.equal(parseResults(await getMonitor(adapter, oneMinute.id)).length, 60);
  assert.equal(parseResults(await getMonitor(adapter, fifteenMinutes.id)).length, 5);
});

both("a monitor that stays quietly down still accrues time", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "quietly-down" });
  await applyPush(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC });
  await evaluateMonitor(adapter, monitor.id, H + 80 * SEC);
  await evaluateMonitor(adapter, monitor.id, H + HOUR);
  await evaluateMonitor(adapter, monitor.id, H + 2 * HOUR);

  const hourly = await getHourlyRollups(adapter, monitor.id);
  assert.equal(hourly.length, 2);
  assert.deepEqual(
    { hour: hourly[0].hour, up: hourly[0].up_ms, down: hourly[0].down_ms },
    { hour: H, up: 70 * SEC, down: 3_520 * SEC },
  );
  assert.deepEqual(
    { hour: hourly[1].hour, up: hourly[1].up_ms, down: hourly[1].down_ms },
    { hour: H + HOUR, up: 0, down: 3600 * SEC },
  );
  const events = await getEvents(adapter, monitor.id);
  assert.equal(events.length, 2);
  assert.equal(events[1].to_state, "down");
  assert.equal(events[1].message, "missed push");
  assert.equal(events[1].created_at, H + 80 * SEC);
});

both("a gap while Canary was not running is no data after the deadline", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "gap" });
  await applyPush(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC });
  await evaluateMonitor(adapter, monitor.id, H + 2 * HOUR + 10 * SEC);

  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_state, "down");
  assert.equal(row.down_ms, 0);
  assert.equal(row.evaluated_at, H + 2 * HOUR + 10 * SEC);

  const hourly = await getHourlyRollups(adapter, monitor.id);
  assert.equal(hourly.length, 1);
  assert.deepEqual(
    { hour: hourly[0].hour, up: hourly[0].up_ms, degraded: hourly[0].degraded_ms, down: hourly[0].down_ms },
    { hour: H, up: 70 * SEC, degraded: 0, down: 0 },
  );
  const daily = await getDailyRollups(adapter, monitor.id);
  assert.equal(daily.length, 1);
  assert.equal(daily[0].up_ms, 70 * SEC);
  assert.equal(daily[0].down_ms, 0);

  await evaluateMonitor(adapter, monitor.id, H + 3 * HOUR);
  const afterRestart = await getHourlyRollups(adapter, monitor.id);
  assert.equal(afterRestart.length, 2);
  assert.deepEqual(
    { hour: afterRestart[1].hour, up: afterRestart[1].up_ms, down: afterRestart[1].down_ms },
    { hour: H + 2 * HOUR, up: 0, down: 3_590 * SEC },
  );
});

both("a sub-check with ttl expires to degraded/expired", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "subcheck-expiry" });
  await applyPush(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC });
  await applyPush(adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 20 * SEC,
    check: "db",
    ttlSeconds: 30,
  });

  await evaluateMonitor(adapter, monitor.id, H + 50 * SEC);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "degraded");
  assert.equal(row.own_state, "up");
  const [subcheck] = parseSubchecks(row);
  assert.equal(subcheck.state, "degraded");
  assert.equal(subcheck.message, "expired");
  assert.equal(subcheck.expires_at, null);
  assert.equal(row.up_ms, 40 * SEC);
  assert.equal(row.degraded_ms, 0);

  await evaluateMonitor(adapter, monitor.id, H + 100 * SEC);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_message, "missed push");
  assert.equal(row.up_ms, 40 * SEC);
  assert.equal(row.degraded_ms, 30 * SEC);
  assert.equal(row.down_ms, 20 * SEC);

  const events = await getEvents(adapter, monitor.id);
  assert.deepEqual(
    events.map((event) => [event.from_state, event.to_state, event.message]),
    [
      [null, "up", "up"],
      ["up", "degraded", "expired"],
      ["degraded", "down", "missed push"],
    ],
  );
});

both("a sub-check without ttl never expires and does not keep the monitor up", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "subcheck-no-ttl" });
  await applyPush(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC });
  await applyPush(adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 20 * SEC,
    check: "db",
  });

  await evaluateMonitor(adapter, monitor.id, H + 70 * SEC);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(parseSubchecks(row)[0].expires_at, null);

  await evaluateMonitor(adapter, monitor.id, H + 90 * SEC);
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_state, "down");
  assert.equal(row.own_message, "missed push");
  const [subcheck] = parseSubchecks(row);
  assert.equal(subcheck.state, "up");
  assert.equal(subcheck.expires_at, null);
  assert.equal(row.own_at, H + 10 * SEC);
});

both("worst-of combines the monitor and its sub-checks", async (adapter) => {
  const monitor = await insertMonitor(adapter, { id: "worst-of" });
  await applyPush(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC });
  await applyPush(adapter, monitor.id, {
    status: "down",
    message: "db down",
    at: H + 20 * SEC,
    check: "db",
  });
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.own_state, "up");

  await applyPush(adapter, monitor.id, {
    status: "degraded",
    message: "db slow",
    at: H + 40 * SEC,
    check: "db",
  });
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "degraded");

  await applyPush(adapter, monitor.id, {
    status: "degraded",
    message: "api slow",
    at: H + 50 * SEC,
    check: "api",
  });
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "degraded");

  await applyPush(adapter, monitor.id, {
    status: "up",
    message: "ok",
    at: H + 60 * SEC,
    check: "db",
  });
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "degraded");

  await applyPush(adapter, monitor.id, {
    status: "up",
    message: "ok",
    at: H + 70 * SEC,
    check: "api",
  });
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(row.own_at, H + 10 * SEC);
});

both("pull failures need two in a row and reset on success", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "pull-retry",
    type: "pull",
    url: "https://example.invalid/health",
    interval_seconds: 60,
    grace_seconds: 10,
  });

  await applyPullResult(adapter, monitor.id, {
    status: "down",
    message: "HTTP 500",
    at: H + 10 * SEC,
  });
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "degraded");
  assert.equal(row.fail_count, 1);

  await applyPullResult(adapter, monitor.id, {
    status: "down",
    message: "HTTP 500",
    at: H + 70 * SEC,
  });
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "down");
  assert.equal(row.fail_count, 2);

  await applyPullResult(adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 130 * SEC,
  });
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.state, "up");
  assert.equal(row.fail_count, 0);

  assert.deepEqual(
    parseResults(row).map((entry) => entry.status),
    ["degraded", "down", "up"],
  );
  const events = await getEvents(adapter, monitor.id);
  assert.deepEqual(
    events.map((event) => [event.from_state, event.to_state]),
    [
      [null, "degraded"],
      ["degraded", "down"],
      ["down", "up"],
    ],
  );
});

both("a pull state is credited at most until its deadline", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "pull-deadline",
    type: "pull",
    url: "https://example.invalid/health",
    interval_seconds: 60,
    grace_seconds: 10,
  });
  await applyPullResult(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC });
  await evaluateMonitor(adapter, monitor.id, H + HOUR);
  await evaluateMonitor(adapter, monitor.id, H + 2 * HOUR);

  const hourly = await getHourlyRollups(adapter, monitor.id);
  assert.equal(hourly.length, 1);
  assert.deepEqual(
    { hour: hourly[0].hour, up: hourly[0].up_ms, degraded: hourly[0].degraded_ms, down: hourly[0].down_ms },
    { hour: H, up: 70 * SEC, degraded: 0, down: 0 },
  );
  const row = await getMonitor(adapter, monitor.id);
  assert.equal(row.evaluated_at, H + 2 * HOUR);
});

both("push dedupe, validation and the hourly cap write nothing when refused", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "push-controls",
    interval_seconds: 300,
    grace_seconds: 0,
    notify_type: "webhook",
    notify_webhook_url: "https://example.invalid/hook",
  });

  await applyPush(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC });
  const duplicate = await applyPush(adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 20 * SEC,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.written, false);
  let row = await getMonitor(adapter, monitor.id);
  assert.equal(row.evaluated_at, H + 10 * SEC);
  assert.equal(row.push_hour_count, 1);

  const later = await applyPush(adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 45 * SEC,
  });
  assert.equal(later.written, true);
  assert.equal((await getEvents(adapter, monitor.id)).length, 1);

  const badName = await applyPush(adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 50 * SEC,
    check: "bad/name",
  });
  assert.equal(badName.ok, false);
  assert.equal(badName.reason, "invalid");

  const badTtl = await applyPush(adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 50 * SEC,
    check: "db",
    ttlSeconds: 0,
  });
  assert.equal(badTtl.ok, false);
  assert.equal(badTtl.reason, "invalid");
  row = await getMonitor(adapter, monitor.id);
  assert.equal(row.evaluated_at, H + 45 * SEC);

  const capped = await insertMonitor(adapter, {
    id: "push-cap",
    interval_seconds: 300,
    grace_seconds: 0,
    push_limit_per_hour: 3,
  });
  for (const [offset, message] of [
    [1, "a"],
    [40, "b"],
    [80, "c"],
  ] as const) {
    const outcome = await applyPush(adapter, capped.id, {
      status: "up",
      message,
      at: H + offset * SEC,
    });
    assert.equal(outcome.written, true);
  }
  const refused = await applyPush(adapter, capped.id, {
    status: "up",
    message: "d",
    at: H + 120 * SEC,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "rate_limited");
  assert.equal(refused.written, false);
  assert.equal(refused.retryAfterSeconds, 3480);
  const cappedRow = await getMonitor(adapter, capped.id);
  assert.equal(cappedRow.evaluated_at, H + 80 * SEC);
  assert.equal(cappedRow.push_hour_count, 3);

  const nextHour = await applyPush(adapter, capped.id, {
    status: "up",
    message: "e",
    at: H + HOUR + 1 * SEC,
  });
  assert.equal(nextHour.ok, true);
  assert.equal(nextHour.written, true);
  const resetRow = await getMonitor(adapter, capped.id);
  assert.equal(resetRow.push_hour_start, H + HOUR);
  assert.equal(resetRow.push_hour_count, 1);
});

both("at most 20 sub-checks per monitor", async (adapter) => {
  const existing: SubCheck[] = Array.from({ length: 20 }, (_, index) => ({
    name: `check-${index}`,
    state: "up",
    message: "",
    updated_at: H,
    expires_at: null,
    last_push_status: "up",
    last_push_message: "",
    last_push_at: H,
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

  const tooMany = await applyPush(adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 10 * SEC,
    check: "check-20",
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.reason, "invalid");
  assert.equal(parseSubchecks(await getMonitor(adapter, monitor.id)).length, 20);

  const updateExisting = await applyPush(adapter, monitor.id, {
    status: "up",
    message: "",
    at: H + 10 * SEC,
    check: "check-0",
  });
  assert.equal(updateExisting.ok, true);
  assert.equal(updateExisting.written, true);
});

both("alerts are stored on state changes and name both states", async (adapter) => {
  const monitor = await insertMonitor(adapter, {
    id: "alerts",
    interval_seconds: 300,
    grace_seconds: 0,
    notify_type: "webhook",
    notify_webhook_url: "https://example.invalid/hook",
  });

  await applyPush(adapter, monitor.id, { status: "up", message: "", at: H + 10 * SEC });
  assert.equal((await getAlerts(adapter, monitor.id)).length, 0);

  await applyPush(adapter, monitor.id, { status: "down", message: "x", at: H + 20 * SEC });
  await applyPush(adapter, monitor.id, { status: "degraded", message: "y", at: H + 30 * SEC });
  await applyPush(adapter, monitor.id, { status: "up", message: "z", at: H + 40 * SEC });

  const alerts = await getAlerts(adapter, monitor.id);
  assert.equal(alerts.length, 3);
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
  assert.equal(events[0].from_state, null);
  assert.equal(events[0].to_state, "up");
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

  const pruned = await pruneRetention(adapter, now);
  assert.deepEqual(pruned, { hourly: 1, daily: 1, events: 1 });

  const hourly = await getHourlyRollups(adapter, monitor.id);
  assert.deepEqual(
    hourly.map((row) => row.hour),
    [now - 7 * DAY],
  );
  const daily = await getDailyRollups(adapter, monitor.id);
  assert.deepEqual(
    daily.map((row) => row.day),
    [now - 365 * DAY],
  );
  const events = await getEvents(adapter, monitor.id);
  assert.deepEqual(
    events.map((row) => row.created_at),
    [now - 90 * DAY],
  );
});

test("hourStart rounds down to a UTC hour", () => {
  assert.equal(hourStart(H + 59 * MIN + 59 * SEC), H);
  assert.equal(hourStart(H + HOUR), H + HOUR);
});
