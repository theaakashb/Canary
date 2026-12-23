import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { insertMaintenanceWindow, parseCreateWindowBody } from "../src/api/maintenance.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { createPushRoutes } from "../src/push/routes.ts";
import { NODE_LIMITS } from "../src/scheduler/limits.ts";
import { runTick } from "../src/scheduler/tick.ts";
import { applyPush, commitOperations, setMonitorPaused } from "../src/state/engine.ts";
import { activeMaintenanceFor, maintenancePause } from "../src/state/maintenance.ts";
import { createD1Backend, createSqliteBackend, getMonitor, insertMonitor, type TestBackend } from "./helpers/backends.ts";

/*
 * Randomized runs of push monitors behind a daily maintenance window, through
 * the push route and the scheduler tick, with fixed seeds. Canary is off at
 * times: over deadlines and over a window's start, end or whole. Senders are
 * healthy, die, miss one run, or push `down` for a run or two; some only run
 * inside the window, and some are first pushed in it.
 *
 * Checked as properties, not by copying the engine's rules:
 * 1. a sender that stopped is reported `down` within 2 periods + 2 ticks of
 *    running time (time Canary was on and outside a window) after its last
 *    accepted push, plus one period for each later time Canary was off;
 * 2. a sender that pushes `up` on time is never reported down, except after
 *    a push refused while Canary was off (the existing gap rule);
 * 3. after a missed run or a `down` push that was reported, the next good
 *    push makes it `up` again, at the latest when its window ends, with
 *    exactly one recovery;
 * 4. no event or alert inside a window, and no uptime counted in its hours
 *    (except a window that began and ended while Canary was off);
 * 5. the state a monitor ends in is the state of its last event: a status
 *    change remembered in a window is recorded, also when the owner paused
 *    by hand in that window.
 *
 * Owners pause and resume by hand too, inside, across and outside windows,
 * as timed pauses, open-ended pauses and resumes before a timed pause ends.
 *
 * `CANARY_RANDOM_SEEDS=n` runs n seeds on node:sqlite instead of 10, from
 * `CANARY_RANDOM_FIRST` (1).
 */

const SEC = 1000;
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const H = 1_700_006_400_000;
const TICK = 5 * MIN;
const ORIGIN = "https://canary.example";
const RUNNING = { lastRunAt: null };

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Kind = "healthy" | "dies" | "misses" | "downs" | "flips";
interface Sender {
  id: string;
  kind: Kind;
  interval: number;
  grace: number;
  /** Scheduled push times and the status each one sends. */
  pushes: { at: number; status: "up" | "down" }[];
  /** Index of the run that is missed or pushed `down` (misses, downs). */
  episode: number;
  pushedBefore: boolean;
  /** Manual pauses: a start, a timed end (or null for open-ended), a manual resume (or null). */
  pauses: { at: number; until: number | null; resumeAt: number | null }[];
}

type Span = { from: number; to: number };

function union(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const span of sorted) {
    const last = out.at(-1);
    if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else out.push({ ...span });
  }
  return out;
}

function overlap(a: number, b: number, spans: Span[]): number {
  let total = 0;
  for (const span of spans) total += Math.max(0, Math.min(b, span.to) - Math.max(a, span.from));
  return total;
}

async function runScenario(adapter: DbAdapter, seed: number, days: number, count: number): Promise<void> {
  const random = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
  const end = H + days * DAY;
  const windowHour = 1 + Math.floor(random() * 20);
  const windowLength = pick([HOUR, 2 * HOUR]);
  const windows: Span[] = [];
  for (let day = 0; day < days; day += 1) {
    const from = H + day * DAY + windowHour * HOUR;
    windows.push({ from, to: from + windowLength });
  }
  // Canary off over a window's start, over its end, over all of it, and at
  // a random time (often over deadlines). The last day is kept free of
  // outages for the sender that changes status in its window and is paused
  // by hand there.
  const offs: Span[] = [];
  const near = (day: number) => windows[Math.min(days - 2, day)];
  const w1 = near(1 + Math.floor(random() * Math.max(0, days - 2)));
  offs.push({ from: w1.from - (10 + Math.floor(random() * 90)) * MIN, to: w1.from + (5 + Math.floor(random() * 20)) * MIN });
  const w2 = near(Math.floor(random() * (days - 1)));
  offs.push({ from: w2.to - (5 + Math.floor(random() * 20)) * MIN, to: w2.to + (10 + Math.floor(random() * 120)) * MIN });
  if (random() < 0.5) {
    const w3 = near(Math.floor(random() * (days - 1)));
    offs.push({ from: w3.from - 20 * MIN, to: w3.to + 20 * MIN });
  }
  const randomFrom = H + Math.floor(random() * ((days - 1) * DAY - 8 * HOUR));
  offs.push({ from: randomFrom, to: randomFrom + (10 + Math.floor(random() * 360)) * MIN });
  const off = union(offs);
  const isOff = (at: number) => off.some((span) => at >= span.from && at < span.to);
  const windowAt = (at: number) => windows.find((span) => at >= span.from && at < span.to) ?? null;

  const senders: Sender[] = [];
  for (let index = 0; index < count; index += 1) {
    const kind = pick(["healthy", "dies", "misses", "downs"] as const);
    const inside = random() < 0.3;
    const interval = inside ? DAY : pick([HOUR, 3 * HOUR, DAY]);
    const grace = interval === HOUR ? 5 * MIN : interval === DAY ? 30 * MIN : 15 * MIN;
    const phase = inside
      ? windowHour * HOUR + Math.floor(random() * (windowLength / MIN - 10)) * MIN + 5 * MIN
      : Math.floor(random() * (interval / MIN)) * MIN;
    const times: number[] = [];
    for (let at = H + phase; at < end; at += interval) times.push(at);
    const episode = 1 + Math.floor(random() * Math.max(1, times.length - 2));
    const death = H + Math.floor(random() * (days * DAY * 0.6));
    const pushes: Sender["pushes"] = [];
    times.forEach((at, run) => {
      if (kind === "dies" && at > death && run > 0) return;
      if (kind === "misses" && run === episode) return;
      pushes.push({ at, status: kind === "downs" && run >= episode && run <= episode + (seed % 2) ? "down" : "up" });
    });
    senders.push({
      id: `m${index}-${kind}${inside ? "-in" : ""}`,
      kind,
      interval,
      grace,
      pushes,
      episode: times[episode] ?? end,
      pushedBefore: random() < 0.5,
      pauses: [],
    });
  }
  // A job that changes status inside its window, while its owner pauses it
  // by hand in that same window: the change must still be recorded when the
  // pause ends. Even seeds lose a failure, odd seeds lose a recovery.
  const flipDayStart = H + (days - 1) * DAY;
  const flipInitialAt = flipDayStart + Math.floor((windowHour * HOUR) / 2);
  const flipWindowStart = flipDayStart + windowHour * HOUR;
  const flipResumeAt = flipWindowStart + windowLength + 30 * MIN;
  const initialStatus = seed % 2 === 0 ? ("up" as const) : ("down" as const);
  const flipStatus = seed % 2 === 0 ? ("down" as const) : ("up" as const);
  senders.push({
    id: `m${count}-flips`,
    kind: "flips",
    interval: DAY,
    grace: 30 * MIN,
    pushes: [
      { at: flipInitialAt, status: initialStatus },
      { at: flipWindowStart + 10 * MIN, status: flipStatus },
    ],
    episode: end,
    pushedBefore: false,
    pauses: [{ at: flipWindowStart + 30 * MIN, until: null, resumeAt: flipResumeAt }],
  });
  const flipExpected = [
    { state: initialStatus, at: flipInitialAt },
    { state: flipStatus, at: flipResumeAt },
  ];
  for (const sender of senders) {
    if (sender.kind === "flips") continue;
    for (let k = 0; k < 2; k += 1) {
      const at = H + 30 * MIN + Math.floor(random() * (days * DAY - 14 * HOUR));
      if (isOff(at)) continue;
      const mode = pick(["open", "timed", "early"] as const);
      let until: number | null = null;
      let resumeAt: number | null = null;
      if (mode === "open") resumeAt = at + (1 + Math.floor(random() * 5)) * HOUR;
      else if (mode === "timed") until = at + (1 + Math.floor(random() * 3)) * HOUR;
      else {
        until = at + (3 + Math.floor(random() * 3)) * HOUR;
        resumeAt = at + (1 + Math.floor(random() * 2)) * HOUR;
      }
      if (resumeAt !== null) {
        const away = off.find((span) => resumeAt! >= span.from && resumeAt! < span.to);
        if (away) resumeAt = away.to;
        if (resumeAt >= end) continue;
      }
      sender.pauses.push({ at, until, resumeAt });
    }
  }

  for (const sender of senders) {
    await insertMonitor(adapter, {
      id: sender.id,
      interval_seconds: sender.interval / SEC,
      grace_seconds: sender.grace / SEC,
      push_token: `tok-${seed}-${sender.id}`,
      notify_type: "webhook",
      notify_webhook_url: "https://hooks.example.invalid/hook",
    });
    // Half were pushed before the run; the others are first pushed in it,
    // maybe inside the window.
    if (sender.pushedBefore) await applyPush(adapter, sender.id, { status: "up", at: H - MIN }, { lastRunAt: null });
  }
  const parsed = parseCreateWindowBody({
    name: "Nightly",
    mode: "repeating",
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    local_start: `${String(windowHour).padStart(2, "0")}:00`,
    duration_seconds: windowLength / SEC,
    timezone: "UTC",
  });
  assert.ok(parsed.ok);
  const inserted = await insertMaintenanceWindow(adapter, parsed.value, H);
  assert.ok(inserted.ok);
  const window = inserted.window;

  type Event = { at: number; sender?: Sender; status?: "up" | "down"; pause?: boolean; resume?: boolean; until?: number | null };
  const events: Event[] = [];
  for (let at = H; at <= end; at += TICK) events.push({ at });
  for (const sender of senders) {
    for (const push of sender.pushes) events.push({ at: push.at, sender, status: push.status });
    for (const pause of sender.pauses) {
      events.push({ at: pause.at, sender, pause: true, until: pause.until });
      if (pause.resumeAt !== null) events.push({ at: pause.resumeAt, sender, resume: true });
    }
  }
  const order = (event: Event): number => (event.pause || event.resume ? 0 : event.sender ? 1 : 2);
  events.sort((a, b) => a.at - b.at || order(a) - order(b));

  let now = H;
  const app = new Hono().route("/api/push", createPushRoutes({ now: () => now }));
  const accepted = new Map<string, number[]>(senders.map((sender) => [sender.id, []]));
  const refused = new Map<string, number[]>(senders.map((sender) => [sender.id, []]));
  let gap = false;
  for (const event of events) {
    if (isOff(event.at)) {
      gap = true;
      if (event.sender) refused.get(event.sender.id)!.push(event.at);
      continue;
    }
    now = event.at;
    // The ticks between the simulated ones ran, except while Canary was off.
    if (!gap) await adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(now - MIN).run();
    if (event.sender && event.pause) {
      await setMonitorPaused(adapter, event.sender.id, true, now, RUNNING, event.until ?? null);
    } else if (event.sender && event.resume) {
      // As the resume route does: inside a window the monitor stays paused
      // for maintenance until it ends.
      const active = activeMaintenanceFor([window], event.sender.id, now);
      const operation = active
        ? maintenancePause(active, now, true)
        : { kind: "set_paused" as const, paused: false, at: now };
      await commitOperations(adapter, [{ monitorId: event.sender.id, operation }], RUNNING);
    } else if (event.sender) {
      const response = await app.fetch(
        new Request(`${ORIGIN}/api/push/tok-${seed}-${event.sender.id}?status=${event.status}`),
        { DB: adapter, TARGET: "node" },
      );
      assert.equal(response.status, 200, await response.clone().text());
      const manual = event.sender.pauses.some((pause) => {
        const pausedEnd = pause.resumeAt ?? pause.until ?? end;
        return event.at >= pause.at && event.at < pausedEnd;
      });
      if (event.status === "up" && !manual) accepted.get(event.sender.id)!.push(event.at);
    } else {
      await runTick(adapter, { limits: NODE_LIMITS, now });
      gap = false;
    }
  }

  const label = (sender: Sender) => `seed ${seed}, ${sender.id}`;
  const inWindow = (at: number) => windows.some((span) => at > span.from && at < span.to);
  for (const sender of senders) {
    const period = sender.interval + sender.grace;
    const pauseSpans = sender.pauses.map((pause) => ({
      from: pause.at,
      to: pause.resumeAt ?? pause.until ?? end,
    }));
    const senderStopped = union([...off, ...windows, ...pauseSpans]);
    const runningFor = (from: number, to: number) => to - from - overlap(from, to, senderStopped);
    const rows = await adapter
      .prepare("SELECT from_state, to_state, created_at FROM events WHERE monitor_id = ? ORDER BY id")
      .bind(sender.id)
      .all<{ from_state: string | null; to_state: string; created_at: number }>();
    const history = rows.results;
    const alerts = await adapter
      .prepare("SELECT created_at FROM alerts WHERE monitor_id = ?")
      .bind(sender.id)
      .all<{ created_at: number }>();
    const hourly = await adapter
      .prepare("SELECT hour, up_ms + degraded_ms + down_ms AS ms FROM rollup_hourly WHERE monitor_id = ?")
      .bind(sender.id)
      .all<{ hour: number; ms: number }>();
    if (process.env.CANARY_RANDOM_DEBUG === `${seed}/${sender.id}`) {
      const m = (at: number) => (at - H) / MIN;
      console.log(JSON.stringify({
        interval: sender.interval / MIN, grace: sender.grace / MIN, episode: m(sender.episode),
        windows: windows.map((w) => [m(w.from), m(w.to)]), off: off.map((o) => [m(o.from), m(o.to)]),
        pushes: sender.pushes.map((p) => `${m(p.at)}${p.status === "down" ? "D" : ""}`).join(" "),
        refused: refused.get(sender.id)!.map(m), history: history.map((e) => `${e.from_state}>${e.to_state}@${m(e.created_at)}`),
        pauses: sender.pauses.map((p) => `${m(p.at)}-${p.resumeAt !== null ? m(p.resumeAt) : "open"}-${p.until !== null ? m(p.until) : "x"}`),
        hourly: hourly.results.map((h) => `${(h.hour - H) / HOUR}:${h.ms}`).join(" "),
        row: await adapter.prepare("SELECT state, own_state, own_at, deadline_at, paused, evaluated_at FROM monitors WHERE id = ?").bind(sender.id).first(),
      }));
    }
    if (sender.kind === "flips") {
      assert.deepEqual(
        history.map((entry) => ({ state: entry.to_state, at: entry.created_at })),
        flipExpected,
        `${label(sender)}: the status change in the window is recorded once, when the pause ends`,
      );
    }
    // 5. The final state is the state of the last event.
    const finalRow = await getMonitor(adapter, sender.id);
    if (finalRow.paused === 0 && finalRow.state !== null) {
      const last = history.at(-1);
      assert.equal(
        last?.to_state,
        finalRow.state,
        `${label(sender)}: state ${finalRow.state} with no event (last ${last?.to_state ?? "none"})`,
      );
    }
    // 4. Nothing happens inside a window.
    for (const entry of [...history, ...alerts.results]) {
      assert.ok(!inWindow(entry.created_at), `${label(sender)}: event or alert inside a window at ${entry.created_at - H}`);
    }
    for (const hour of hourly.results) {
      // A window that began and ended while Canary was off is not applied:
      // the gap rule covers that time (documented).
      // A window that began while Canary was off is applied at the first
      // tick after it returns; a manual action before that tick can still
      // count the time between the return and the tick.
      const covered = windows.some(
        (span) =>
          hour.hour >= span.from &&
          hour.hour + HOUR <= span.to &&
          !off.some((o) => o.from <= span.from && o.to > span.from),
      );
      assert.ok(
        !covered || hour.ms === 0,
        `${label(sender)}: uptime counted in a window hour ${(hour.hour - H) / HOUR} h: ${hour.ms} ms, windows ${JSON.stringify(windows.map((w) => (w.from - H) / HOUR))}`,
      );
    }

    const downs = history.filter((entry) => entry.to_state === "down");
    const pushedDown = new Set(sender.pushes.filter((push) => push.status === "down").map((push) => push.at));
    // 2. Down only with a cause: a refused push, the sender's own episode or death.
    for (const entry of downs) {
      const refusedBefore = refused.get(sender.id)!.some((at) => at <= entry.created_at && entry.created_at <= at + 3 * period);
      const episode =
        (sender.kind === "misses" || sender.kind === "downs") &&
        entry.created_at >= sender.episode &&
        entry.created_at <= sender.episode + 3 * period + 2 * DAY;
      const lastUp = accepted.get(sender.id)!.at(-1) ?? H;
      const died = sender.kind === "dies" && entry.created_at >= lastUp;
      const pausedRecently = sender.pauses.some((pause) => {
        const ended = pause.resumeAt ?? pause.until ?? end;
        return ended <= entry.created_at && entry.created_at <= ended + 3 * period;
      });
      const saidDown = [...pushedDown].some((at) => at <= entry.created_at && entry.created_at <= at + 3 * period);
      assert.ok(
        refusedBefore || episode || died || pausedRecently || saidDown,
        `${label(sender)}: down without a cause at ${(entry.created_at - H) / MIN} min`,
      );
    }

    // 1. A stopped sender is reported within a bounded running time.
    // A sender never pushed at all has nothing to be reported from.
    if (sender.kind === "dies" && (sender.pushedBefore || accepted.get(sender.id)!.length > 0)) {
      const last = accepted.get(sender.id)!.at(-1) ?? H - MIN;
      // Each time Canary was off over a deadline it restarts a full period
      // (the existing gap rule), so each later outage may add one.
      const pausesAfter = sender.pauses.filter((pause) => pause.at > last).length;
      const bound = (2 + off.filter((span) => span.to > last).length + pausesAfter) * period + 2 * TICK;
      const reported = downs.find((entry) => entry.created_at >= last);
      if (reported) {
        assert.ok(runningFor(last, reported.created_at) <= bound, `${label(sender)}: reported after ${runningFor(last, reported.created_at) / MIN} running min`);
      } else {
        assert.ok(runningFor(last, end) <= bound, `${label(sender)}: dead and never reported (${runningFor(last, end) / MIN} running min)`);
      }
    }

    // 3. After a reported miss or down push, the next good push recovers it once.
    if (sender.kind === "misses" || sender.kind === "downs") {
      const down = downs.find((entry) => entry.created_at >= sender.episode);
      const good = accepted
        .get(sender.id)!
        .find((at) => at > sender.episode && !pushedDown.has(at) && (!down || at >= down.created_at));
      if (down && good !== undefined) {
        const window = windowAt(good);
        // At the window's end, or when Canary is back if it was off then.
        const resumed = window ? (off.find((o) => window.to >= o.from && window.to < o.to)?.to ?? window.to) : good;
        const by = window ? resumed + TICK : good;
        const nextDown = downs.find((entry) => entry.created_at > down.created_at);
        const recoveries = history.filter(
          (entry) =>
            entry.to_state === "up" &&
            entry.created_at >= down.created_at &&
            (nextDown === undefined || entry.created_at < nextDown.created_at),
        );
        // A refused push may have given Canary nothing to recover from yet.
        const refusedAfter = refused.get(sender.id)!.some((at) => at > down.created_at && at < by);
        const pausedBetween = sender.pauses.some((pause) => pause.at <= by && (pause.resumeAt ?? pause.until ?? end) >= down.created_at);
        if (!refusedAfter && !pausedBetween && by <= end) {
          assert.equal(recoveries.length, 1, `${label(sender)}: recoveries after the down at ${(down.created_at - H) / MIN} min`);
          assert.ok(recoveries[0].created_at <= by, `${label(sender)}: recovered at ${(recoveries[0].created_at - H) / MIN} min, due by ${(by - H) / MIN}`);
        }
      }
    }
  }
}

async function scenario(backend: TestBackend, seed: number, days: number, count: number): Promise<void> {
  try {
    await runScenario(backend.adapter, seed, days, count);
  } finally {
    await backend.close();
  }
}

const seeds = Number(process.env.CANARY_RANDOM_SEEDS ?? 10);

test("random runs behind a daily window keep the four properties [sqlite]", async () => {
  // `CANARY_RANDOM_REPORT=1` lists the first failure of every seed instead of stopping.
  const failures: string[] = [];
  const first = Number(process.env.CANARY_RANDOM_FIRST ?? 1);
  for (let seed = first; seed < first + seeds; seed += 1) {
    try {
      await scenario(await createSqliteBackend(), seed, 3, 10);
    } catch (error) {
      if (!process.env.CANARY_RANDOM_REPORT) throw error;
      failures.push(error instanceof Error ? error.message.split("\n")[0] : String(error));
    }
  }
  if (process.env.CANARY_RANDOM_REPORT) console.log(`${seeds} seeds, ${failures.length} failed\n${failures.join("\n")}`);
  assert.deepEqual(failures, []);
});

test("random runs behind a daily window keep the four properties, a small sample [d1]", async () => {
  await scenario(await createD1Backend(), 7, 2, 5);
});
