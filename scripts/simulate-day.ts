// One simulated day of the Cloudflare target on local D1, run by hand:
//
//   node scripts/simulate-day.ts                  (all scenarios in parallel, about 5 minutes)
//   node scripts/simulate-day.ts --minutes=360    (about 1 minute; rates scaled to 24 h)
//   node scripts/simulate-day.ts --json           (machine-readable results)
//
// Each scenario runs 1,440 one-minute ticks through the real scheduled tick
// with Cloudflare's limits, and between ticks 10 pushes through the real push
// routes, at the supported budget of 40 pull checks and 10 pushes a minute.
// Time is injected; nothing waits for the clock. The database starts with the
// history of an instance that has run for 90 days, so the hourly cleanup has
// real rows to delete. Every failure pattern repeats within 6 hours, so
// `--minutes=360` gives the same daily rates within 2% (a little higher: it
// counts the midnight hour and the bad day's onset four times).
//
// Rows are counted from D1's own result metadata (`rows_read`,
// `rows_written`), on Miniflare's local D1. Production D1 may count
// differently. CPU is the Node process's CPU time during each tick, less the
// time inside D1 calls: a rough local figure, not Workers CPU time.
// No request leaves the machine: check targets, the alert webhooks and the
// self-heartbeat are answered in-process, under names that look public, so
// Cloudflare's refusal of private targets stays on.
// See "Simulated day" in docs/SPEC.md. This is not part of the tests.

import { spawn } from "node:child_process";
import { PerformanceObserver } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { CLOUDFLARE_ALERT_LIMITS } from "../src/alerts/limits.ts";
import { runScheduledTick } from "../src/alerts/run.ts";
import { applyMigrations } from "../src/db/schema.ts";
import type { DbAdapter, DbResult, DbStatement } from "../src/db/types.ts";
import { createPushRoutes } from "../src/push/routes.ts";
import type { FetchLike } from "../src/scheduler/http-check.ts";
import { CLOUDFLARE_LIMITS, CLOUDFLARE_SUBREQUESTS } from "../src/scheduler/limits.ts";
import { insertMonitor } from "../test/helpers/backends.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY_MS = 24 * HOUR;
/** 2026-12-01T00:00:00Z, the start of the simulated day. */
const DAY = Date.UTC(2026, 11, 1);
const PULL = 40;
const PUSH = 10;
/** Unmetered ticks before the day starts, so states and the open hour are real. */
const WARM_UP = 10;
const HISTORY_DAYS = 90;
const HOOKS = "hooks.example.com";

/**
 * A Worker that runs statements on its D1 binding and returns D1's own
 * results and metadata. Miniflare's direct D1 proxy blocks the Node thread
 * on every call, which makes a day take an hour and hides the tick's CPU.
 */
const D1_WORKER = `export default {
  async fetch(request, env) {
    const { op, statements } = await request.json();
    const prepared = statements.map((s) => env.DB.prepare(s.sql).bind(...s.params));
    try {
      const results = op === "batch" ? await env.DB.batch(prepared) : [await prepared[0][op]()];
      return Response.json({ results });
    } catch (error) {
      return Response.json({ error: String(error && error.message ? error.message : error) });
    }
  },
};`;

interface Pending {
  sql: string;
  params: unknown[];
}

/** Local D1 inside workerd, one HTTP round trip a query. Statements are built in Node and sent when run. */
async function createLocalD1(): Promise<{ adapter: DbAdapter; close(): Promise<void> }> {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: D1_WORKER,
      compatibilityDate: "2026-12-22",
      d1Databases: { DB: "canary-simulation" },
    }),
  );
  const send = async (op: "batch" | "all" | "run", statements: Pending[]): Promise<DbResult[]> => {
    const response = await mf.dispatchFetch("http://d1.local/", { method: "POST", body: JSON.stringify({ op, statements }) });
    const body = (await response.json()) as { results?: DbResult[]; error?: string };
    if (body.error !== undefined) throw new Error(body.error);
    return body.results ?? [];
  };
  const pending = new WeakMap<DbStatement, Pending>();
  const statement = (sql: string, params: unknown[]): DbStatement => {
    const made: DbStatement = {
      bind: (...values: unknown[]) => statement(sql, values),
      first: (async (column?: string) => {
        const [result] = await send("all", [{ sql, params }]);
        const row = (result.results[0] ?? null) as Record<string, unknown> | null;
        return column === undefined || row === null ? row : (row[column] ?? null);
      }) as DbStatement["first"],
      all: async <T>() => (await send("all", [{ sql, params }]))[0] as DbResult<T>,
      run: async <T>() => (await send("run", [{ sql, params }]))[0] as DbResult<T>,
    };
    pending.set(made, { sql, params });
    return made;
  };
  const adapter: DbAdapter = {
    prepare: (sql) => statement(sql, []),
    batch: async <T>(statements: DbStatement[]) => {
      const list = statements.map((s) => {
        const p = pending.get(s);
        if (!p) throw new Error("statement from another adapter");
        return p;
      });
      return (await send("batch", list)) as DbResult<T>[];
    },
  };
  await applyMigrations(adapter);
  return { adapter, close: () => mf.dispose() };
}

type Scenario = "healthy" | "ordinary" | "bad";
const SCENARIOS: readonly Scenario[] = ["healthy", "ordinary", "bad"];

interface Behaviour {
  /** The HTTP status a check of pull monitor `i` gets at `minute` of the day, or "error" for a network error. */
  pull(i: number, minute: number): number | "error";
  /** What push monitor `i` sends at `minute`: a status, or null for nothing. */
  push(i: number, minute: number): "up" | "down" | null;
  /** The local stand-in's answer to every alert webhook. */
  hook: "ok" | "fail";
}

/**
 * Three pull monitors down for 5 minutes every 2 hours, one push sender
 * silent for 5 minutes every 6 hours, one pushing `down` for 3 minutes every
 * 3 hours. Every period divides 6 hours, so a run of 6 hours holds whole
 * periods.
 */
const flapping: Behaviour = {
  pull: (i, minute) => (i < 3 && (minute + i * 40) % 120 < 5 ? 503 : 200),
  push: (i, minute) => {
    if (i === 0 && (minute + 30) % 360 < 5) return null;
    if (i === 1 && (minute + 90) % 180 < 3) return "down";
    return "up";
  },
  hook: "ok",
};

const BEHAVIOURS: Record<Scenario, Behaviour> = {
  healthy: { pull: () => 200, push: () => "up", hook: "ok" },
  ordinary: flapping,
  // From 00:30 a third of the monitors are down for the rest of the day
  // (13 pull monitors, half with errors and half with 500; two push senders
  // silent and one pushing `down`), the flapping goes on, and every alert
  // webhook answers 500.
  bad: {
    pull: (i, minute) => (i >= PULL - 13 && minute >= 30 ? (i % 2 === 0 ? "error" : 500) : flapping.pull(i, minute)),
    push: (i, minute) => {
      if (i >= PUSH - 3 && minute >= 30) return i === PUSH - 1 ? "down" : null;
      return flapping.push(i, minute);
    },
    hook: "fail",
  },
};

type Source = "tick" | "send" | "push" | "other";

interface Totals {
  read: number;
  written: number;
}

/** Statements of alert delivery, which runs in the scheduled invocation after the tick itself. */
const SENDING_SQL = /alert_status|FROM alerts|UPDATE alerts|notify_type/;

/**
 * Counts every statement's `rows_read` and `rows_written` from D1's result
 * metadata, by source. `invocation(source)` gives an adapter for one Worker
 * invocation that also counts its queries: each `first`, `all`, `run` and
 * `batch()` call is one. Statements of alert delivery in a tick are counted
 * as sending. Node CPU spent inside D1 calls is summed, so the tick's CPU
 * can leave it out.
 */
function meter(inner: DbAdapter) {
  const totals: Record<Source, Totals> = {
    tick: { read: 0, written: 0 },
    send: { read: 0, written: 0 },
    push: { read: 0, written: 0 },
    other: { read: 0, written: 0 },
  };
  let on = false;
  let dbCpuUs = 0;

  const invocation = (source: Source): { adapter: DbAdapter; queries(): number } => {
    let queries = 0;
    const count = (sql: string, result: DbResult<unknown>): void => {
      if (!on) return;
      const bucket = source === "tick" && SENDING_SQL.test(sql) ? totals.send : totals[source];
      bucket.read += result.meta.rows_read ?? 0;
      bucket.written += result.meta.rows_written ?? 0;
    };
    const timed = async <R>(call: () => Promise<R>): Promise<R> => {
      queries += 1;
      const cpu = process.cpuUsage();
      try {
        return await call();
      } finally {
        const used = process.cpuUsage(cpu);
        dbCpuUs += used.user + used.system;
      }
    };
    const sqlOf = new WeakMap<DbStatement, string>();
    const originals = new WeakMap<DbStatement, DbStatement>();
    const wrap = (sql: string, statement: DbStatement): DbStatement => {
      const wrapped: DbStatement = {
        bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
        first: (async (column?: string) => {
          const result = await timed(() => statement.all<Record<string, unknown>>());
          count(sql, result);
          const row = result.results[0] ?? null;
          return column === undefined || row === null ? row : (row[column] ?? null);
        }) as DbStatement["first"],
        all: async <T = Record<string, unknown>>() => {
          const result = await timed(() => statement.all<T>());
          count(sql, result);
          return result;
        },
        run: async <T = Record<string, unknown>>() => {
          const result = await timed(() => statement.run<T>());
          count(sql, result);
          return result;
        },
      };
      sqlOf.set(wrapped, sql);
      originals.set(wrapped, statement);
      return wrapped;
    };
    const adapter: DbAdapter = {
      prepare: (query) => wrap(query, inner.prepare(query)),
      async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
        const results = await timed(() => inner.batch<T>(statements.map((s) => originals.get(s) ?? s)));
        results.forEach((result, index) => count(sqlOf.get(statements[index]) ?? "", result));
        return results;
      },
    };
    return { adapter, queries: () => queries };
  };

  return {
    totals,
    invocation,
    start: () => void (on = true),
    dbCpuUs: () => dbCpuUs,
  };
}

/** Insert in one statement what 90 days of running leave: 7 days of hourly rollups, 90 of daily ones, one event a monitor a day. */
async function seedHistory(adapter: DbAdapter, from: number): Promise<void> {
  const series = (start: number, step: number, end: number) =>
    `WITH RECURSIVE t(x) AS (SELECT ${start} UNION ALL SELECT x + ${step} FROM t WHERE x + ${step} < ${end})`;
  await adapter.batch([
    adapter.prepare(
      `${series(from - 7 * DAY_MS, HOUR, from)} INSERT INTO rollup_hourly (monitor_id, hour, up_ms) SELECT m.id, x, ${HOUR} FROM monitors m, t`,
    ),
    adapter.prepare(
      `${series(from - HISTORY_DAYS * DAY_MS, DAY_MS, from)} INSERT INTO rollup_daily (monitor_id, day, up_ms) SELECT m.id, x, ${DAY_MS} FROM monitors m, t`,
    ),
    adapter.prepare(
      `${series(from - HISTORY_DAYS * DAY_MS + 7 * MIN, DAY_MS, from)}
       INSERT INTO events (monitor_id, from_state, to_state, message, created_at) SELECT m.id, 'down', 'up', 'OK', x FROM monitors m, t`,
    ),
  ]);
}

interface Peak {
  sum: number;
  max: number;
  n: number;
}
const peak = (): Peak => ({ sum: 0, max: 0, n: 0 });
const add = (p: Peak, value: number): void => {
  p.sum += value;
  p.n += 1;
  if (value > p.max) p.max = value;
};

export interface ScenarioResult {
  scenario: Scenario;
  minutes: number;
  rows: Record<Source, Totals>;
  tables: Record<string, number>;
  perTick: { subrequests: Peak; queries: Peak; cpuMs: Peak; wallMs: Peak };
  /** Local CPU of every tick, in ms, by minute of the day. */
  cpuByMinute: number[];
  /** Garbage collection during every tick, in ms of wall time, by minute of the day. */
  gcByMinute: number[];
  perPush: { queries: Peak };
  pushes: Record<string, number>;
  tickTotals: { checks: number; deferred: number; conflicts: number; evaluations: number; evaluationsDeferred: number };
  alerts: { webhookRequests: number; heartbeats: number };
  seconds: number;
}

async function runScenario(scenario: Scenario, minutes: number): Promise<ScenarioResult> {
  const began = Date.now();
  const behaviour = BEHAVIOURS[scenario];
  const backend = await createLocalD1();
  let gcMs = 0;
  const gc = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gcMs += entry.duration;
  });
  gc.observe({ entryTypes: ["gc"] });
  /** Requests the in-process stand-in for the alert webhooks and the heartbeat answered, by path. */
  const standIn = new Map<string, number>();
  try {
    const m = meter(backend.adapter);
    const createdAt = DAY - HISTORY_DAYS * DAY_MS;
    const notify = { notify_type: "webhook", notify_webhook_url: `https://${HOOKS}/hook/${behaviour.hook}` } as const;
    for (let i = 0; i < PULL; i++) {
      await insertMonitor(backend.adapter, {
        id: `pull-${String(i).padStart(2, "0")}`,
        name: `Website ${i} - Example`,
        type: "pull",
        url: `https://site-${i}.example.com/`,
        created_at: createdAt,
        ...notify,
      });
    }
    for (let i = 0; i < PUSH; i++) {
      await insertMonitor(backend.adapter, {
        id: `push-${String(i).padStart(2, "0")}`,
        name: `Watchdog ${i} - Example`,
        type: "push",
        push_token: `push-token-example-${i}`,
        created_at: createdAt,
        ...notify,
      });
    }
    const warmFrom = DAY - WARM_UP * MIN;
    await seedHistory(backend.adapter, warmFrom);
    await backend.adapter.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(warmFrom - MIN).run();

    let minute = 0;
    const doFetch: FetchLike = async (input) => {
      const url = new URL(input);
      if (url.hostname === HOOKS) {
        if (minute >= 0) standIn.set(url.pathname, (standIn.get(url.pathname) ?? 0) + 1);
        const ok = url.pathname === "/beat" || url.pathname === "/hook/ok";
        return new Response("{}", { status: ok ? 200 : 500, headers: { "content-type": "application/json" } });
      }
      const site = /^site-(\d+)\./.exec(url.hostname);
      if (!site) throw new TypeError(`unexpected request to ${url.hostname}`);
      const status = behaviour.pull(Number(site[1]), minute);
      if (status === "error") throw new TypeError("fetch failed");
      return new Response(null, { status });
    };
    let clock = warmFrom;
    const routes = new Hono().route("/api/push", createPushRoutes({ now: () => clock }));
    const result: ScenarioResult = {
      scenario,
      minutes,
      rows: m.totals,
      tables: {},
      perTick: { subrequests: peak(), queries: peak(), cpuMs: peak(), wallMs: peak() },
      cpuByMinute: [],
      gcByMinute: [],
      perPush: { queries: peak() },
      pushes: {},
      tickTotals: { checks: 0, deferred: 0, conflicts: 0, evaluations: 0, evaluationsDeferred: 0 },
      alerts: { webhookRequests: 0, heartbeats: 0 },
      seconds: 0,
    };

    for (let step = -WARM_UP; step < minutes; step++) {
      const metered = step >= 0;
      if (step === 0) m.start();
      minute = step;
      const tickAt = DAY + step * MIN;
      clock = tickAt;
      const tick = m.invocation("tick");
      const cpu = process.cpuUsage();
      const dbCpu = m.dbCpuUs();
      const gcBefore = gcMs;
      const wall = performance.now();
      const report = await runScheduledTick(tick.adapter, {
        limits: CLOUDFLARE_LIMITS,
        alertLimits: CLOUDFLARE_ALERT_LIMITS,
        subrequestLimit: CLOUDFLARE_SUBREQUESTS,
        heartbeatUrl: `https://${HOOKS}/beat`,
        now: tickAt,
        fetch: doFetch,
        log: () => undefined,
      });
      const used = process.cpuUsage(cpu);
      const wallMs = performance.now() - wall;
      const queries = tick.queries();
      if (!report.tick.ran) throw new Error(`tick at minute ${step} did not get the lease`);
      if (metered) {
        const cpuMs = (used.user + used.system - (m.dbCpuUs() - dbCpu)) / 1000;
        add(result.perTick.cpuMs, cpuMs);
        result.cpuByMinute.push(Math.round(cpuMs * 100) / 100);
        // GC entries arrive after the pause; read them once the tick's own work is done.
        await new Promise((resolve) => setImmediate(resolve));
        result.gcByMinute.push(Math.round((gcMs - gcBefore) * 100) / 100);
        add(result.perTick.wallMs, wallMs);
        add(result.perTick.queries, queries);
        add(result.perTick.subrequests, report.subrequests);
        result.tickTotals.checks += report.tick.checks;
        result.tickTotals.deferred += report.tick.deferred;
        result.tickTotals.conflicts += report.tick.conflicts;
        result.tickTotals.evaluations += report.tick.evaluations;
        result.tickTotals.evaluationsDeferred += report.tick.evaluationsDeferred;
      }

      // The senders push at the same second, half-way between ticks, all at
      // once: each push is its own invocation, so its queries are counted
      // per request.
      clock = tickAt + 30_000;
      await Promise.all(
        Array.from({ length: PUSH }, async (_, i) => {
          const status = behaviour.push(i, step);
          if (status === null) return;
          const push = m.invocation("push");
          const response = await routes.request(`/api/push/push-token-example-${i}?status=${status}&msg=OK`, undefined, {
            DB: push.adapter,
          });
          await response.arrayBuffer();
          if (step >= 0) {
            add(result.perPush.queries, push.queries());
            result.pushes[response.status] = (result.pushes[response.status] ?? 0) + 1;
          }
        }),
      );
    }

    for (const table of ["monitors", "rollup_hourly", "rollup_daily", "events", "alerts", "alert_status"]) {
      const row = await backend.adapter.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
      result.tables[table] = row?.n ?? 0;
    }
    result.alerts.webhookRequests = [...standIn].filter(([path]) => path.startsWith("/hook/")).reduce((n, [, c]) => n + c, 0);
    result.alerts.heartbeats = standIn.get("/beat") ?? 0;
    result.seconds = (Date.now() - began) / 1000;
    return result;
  } finally {
    gc.disconnect();
    await backend.close();
  }
}

// ------------------------------------------------------------------ report

const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const avg = (p: Peak): string => (p.n === 0 ? "-" : (p.sum / p.n).toFixed(1));

function printReport(results: ScenarioResult[]): void {
  const day = (r: ScenarioResult, n: number): number => (n * 1440) / r.minutes;
  const head = `| | ${results.map((r) => r.scenario).join(" | ")} |`;
  const rule = `|---|${results.map(() => "---:").join("|")}|`;
  const row = (label: string, value: (r: ScenarioResult) => string): string =>
    `| ${label} | ${results.map(value).join(" | ")} |`;
  const lines = [
    `Simulated on local D1 (Miniflare), ${results[0].minutes} ticks a scenario${results[0].minutes === 1440 ? "" : ", scaled to 24 h"}. Not measured on Cloudflare.`,
    "",
    head,
    rule,
    row("Rows written: ticks", (r) => fmt(day(r, r.rows.tick.written))),
    row("Rows written: alert sending", (r) => fmt(day(r, r.rows.send.written))),
    row("Rows written: pushes", (r) => fmt(day(r, r.rows.push.written))),
    row("Rows written: other", (r) => fmt(day(r, r.rows.other.written))),
    row("**Rows written a day**", (r) => `**${fmt(day(r, r.rows.tick.written + r.rows.send.written + r.rows.push.written + r.rows.other.written))}**`),
    row("Rows read: ticks", (r) => fmt(day(r, r.rows.tick.read))),
    row("Rows read: alert sending", (r) => fmt(day(r, r.rows.send.read))),
    row("Rows read: pushes", (r) => fmt(day(r, r.rows.push.read))),
    row("Rows read: other", (r) => fmt(day(r, r.rows.other.read))),
    row("**Rows read a day**", (r) => `**${fmt(day(r, r.rows.tick.read + r.rows.send.read + r.rows.push.read + r.rows.other.read))}**`),
    row("Subrequests a tick, average / highest", (r) => `${avg(r.perTick.subrequests)} / ${r.perTick.subrequests.max}`),
    row("Queries a tick, average / highest", (r) => `${avg(r.perTick.queries)} / ${r.perTick.queries.max}`),
    row("Queries a push, average / highest", (r) => `${avg(r.perPush.queries)} / ${r.perPush.queries.max}`),
    row("Local Node CPU a tick, ms, average / p99 / highest (rough)", (r) => {
      const sorted = [...r.cpuByMinute].sort((a, b) => a - b);
      const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))];
      return `${avg(r.perTick.cpuMs)} / ${p99.toFixed(1)} / ${r.perTick.cpuMs.max.toFixed(1)}`;
    }),
    row("Ticks over 10 ms local CPU, and of them with GC", (r) => {
      const over = r.cpuByMinute.map((cpu, i) => [cpu, r.gcByMinute[i]]).filter(([cpu]) => cpu > 10);
      return `${over.length} / ${over.filter(([, gc]) => gc > 0).length}`;
    }),
    row("Checks / deferred / conflicts", (r) => `${fmt(r.tickTotals.checks)} / ${r.tickTotals.deferred} / ${r.tickTotals.conflicts}`),
    row("Evaluations / deferred", (r) => `${fmt(r.tickTotals.evaluations)} / ${r.tickTotals.evaluationsDeferred}`),
    row("Push answers", (r) => Object.entries(r.pushes).map(([s, n]) => `${s}: ${fmt(n)}`).join(", ")),
    row("Webhook requests / heartbeats", (r) => `${r.alerts.webhookRequests} / ${r.alerts.heartbeats}`),
    row("Rows at the end: hourly / daily / events / alerts", (r) =>
      `${fmt(r.tables.rollup_hourly)} / ${fmt(r.tables.rollup_daily)} / ${fmt(r.tables.events)} / ${r.tables.alerts}`),
    row("Seconds to run", (r) => r.seconds.toFixed(0)),
  ];
  console.log(lines.join("\n"));
}

function runChild(scenario: Scenario, minutes: number): Promise<ScenarioResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), `--scenario=${scenario}`, `--minutes=${minutes}`], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`${scenario} exited with ${code}`));
      resolve(JSON.parse(out) as ScenarioResult);
    });
  });
}

async function main(): Promise<void> {
  const arg = (name: string): string | undefined =>
    process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const minutes = Number(arg("minutes") ?? 1440);
  if (!Number.isInteger(minutes) || minutes < 60 || minutes > 1440) throw new Error("--minutes must be 60 to 1440");
  const one = arg("scenario");
  if (one !== undefined) {
    if (!SCENARIOS.includes(one as Scenario)) throw new Error(`unknown scenario ${one}`);
    process.stdout.write(JSON.stringify(await runScenario(one as Scenario, minutes)));
    return;
  }
  const results = await Promise.all(SCENARIOS.map((s) => runChild(s, minutes)));
  if (process.argv.includes("--json")) console.log(JSON.stringify(results));
  else printReport(results);
}

await main();
