import { after, before, test, type TestContext } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyMigrations } from "../../src/db/schema.ts";
import { createSqliteAdapter, type SqliteAdapter } from "../../src/db/sqlite.ts";
import type {
  DbAdapter,
  DbResult,
  DbStatement,
} from "../../src/db/types.ts";
import type { MonitorRecord } from "../../src/state/engine.ts";

export interface TestBackend {
  name: "d1" | "sqlite";
  adapter: DbAdapter;
  close(): Promise<void>;
}

const MINIFLARE_SCRIPT = `export default { fetch() { return new Response("ok"); } };`;

export async function createD1Backend(options: { migrate?: boolean } = {}): Promise<TestBackend> {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: MINIFLARE_SCRIPT,
      compatibilityDate: "2026-12-22",
      d1Databases: { DB: "canary-test" },
    }),
  );
  const db = await mf.getD1Database("DB");
  const adapter: DbAdapter = db;
  if (options.migrate !== false) await applyMigrations(adapter);
  return {
    name: "d1",
    adapter,
    async close() {
      await mf.dispose();
    },
  };
}

export async function createSqliteBackend(): Promise<TestBackend> {
  const adapter: SqliteAdapter = createSqliteAdapter(":memory:");
  await applyMigrations(adapter);
  return {
    name: "sqlite",
    adapter,
    async close() {
      adapter.close();
    },
  };
}

// node --test runs each file in its own process, so these belong to one test file.
export let d1: TestBackend;
export let sqlite: TestBackend;

// A file's own servers would keep the process alive after a database failed, so end it.
async function orExit(step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    console.error(error);
    // Unref'd: it fires only if something else still holds the process open.
    setTimeout(() => process.exit(1), 2000).unref();
    throw error;
  }
}

/** Open `d1` and `sqlite` before the file's tests and close them after. */
export function useBackends(): void {
  before(() =>
    orExit(async () => {
      d1 = await createD1Backend();
      sqlite = await createSqliteBackend();
    }),
  );
  after(() =>
    orExit(async () => {
      await d1?.close();
      await sqlite?.close();
    }),
  );
}

/** Register one test for D1 and one for SQLite, handing each its backend. */
export function bothBackends(name: string, fn: (backend: TestBackend, t: TestContext) => Promise<void>): void {
  test(`${name} [d1]`, async (t) => fn(d1, t));
  test(`${name} [sqlite]`, async (t) => fn(sqlite, t));
}

/** The same, handing each test the database and its name. */
export function bothAdapters(name: string, fn: (adapter: DbAdapter, backend: TestBackend["name"]) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1.adapter, "d1"));
  test(`${name} [sqlite]`, async () => fn(sqlite.adapter, "sqlite"));
}

export async function resetScheduler(adapter: DbAdapter): Promise<void> {
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1")
    .run();
}

export async function resetBackend(adapter: DbAdapter): Promise<void> {
  await adapter.batch([
    adapter.prepare("DELETE FROM alerts"),
    adapter.prepare("DELETE FROM alert_status"),
    adapter.prepare("DELETE FROM events"),
    adapter.prepare("DELETE FROM rollup_daily"),
    adapter.prepare("DELETE FROM rollup_hourly"),
    adapter.prepare("DELETE FROM maintenance_windows"),
    adapter.prepare("DELETE FROM monitors"),
  ]);
}

/**
 * Wrap an adapter and count queries: `first`/`all`/`run` calls outside a
 * batch, `batch()` calls, and the rows_written reported by batch results.
 * On D1 rows_written includes index entries; on node:sqlite it is the number
 * of changed rows.
 */
export function recordingAdapter(adapter: DbAdapter): {
  adapter: DbAdapter;
  rowsWritten(): number;
  batchCount(): number;
  readCount(): number;
  reset(): void;
} {
  let rows = 0;
  let batches = 0;
  let reads = 0;
  const originals = new WeakMap<DbStatement, DbStatement>();

  const wrapStatement = (statement: DbStatement): DbStatement => {
    const wrappedStatement: DbStatement = {
      bind(...values: unknown[]) {
        return wrapStatement(statement.bind(...values));
      },
      first: ((colName?: string) => {
        reads += 1;
        return colName === undefined ? statement.first() : statement.first(colName);
      }) as DbStatement["first"],
      all: <T = Record<string, unknown>>() => {
        reads += 1;
        return statement.all<T>();
      },
      run: <T = Record<string, unknown>>() => {
        reads += 1;
        return statement.run<T>();
      },
    };
    originals.set(wrappedStatement, statement);
    return wrappedStatement;
  };
  const unwrap = (statement: DbStatement): DbStatement => originals.get(statement) ?? statement;

  const wrapped: DbAdapter = {
    prepare(query: string) {
      return wrapStatement(adapter.prepare(query));
    },
    async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
      batches += 1;
      const results = await adapter.batch<T>(statements.map(unwrap));
      for (const result of results) rows += result.meta.rows_written;
      return results;
    },
  };

  return {
    adapter: wrapped,
    rowsWritten: () => rows,
    batchCount: () => batches,
    readCount: () => reads,
    reset() {
      rows = 0;
      batches = 0;
      reads = 0;
    },
  };
}

/**
 * Wrap an adapter so the first batch() call runs `beforeFirstBatch` first and
 * then executes the now-stale batch. This simulates another writer winning the
 * race between this write's read and its conditional batch.
 */
export function racingAdapter(
  adapter: DbAdapter,
  beforeFirstBatch: () => Promise<void>,
): { adapter: DbAdapter; triggered(): boolean } {
  let fired = false;
  const originals = new WeakMap<DbStatement, DbStatement>();
  const wrapStatement = (statement: DbStatement): DbStatement => {
    const wrappedStatement: DbStatement = {
      bind(...values: unknown[]) {
        return wrapStatement(statement.bind(...values));
      },
      first: ((colName?: string) =>
        colName === undefined ? statement.first() : statement.first(colName)) as DbStatement["first"],
      all: <T = Record<string, unknown>>() => statement.all<T>(),
      run: <T = Record<string, unknown>>() => statement.run<T>(),
    };
    originals.set(wrappedStatement, statement);
    return wrappedStatement;
  };
  const unwrap = (statement: DbStatement): DbStatement => originals.get(statement) ?? statement;
  const wrapped: DbAdapter = {
    prepare(query: string) {
      return wrapStatement(adapter.prepare(query));
    },
    async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
      if (!fired) {
        fired = true;
        await beforeFirstBatch();
      }
      return adapter.batch<T>(statements.map(unwrap));
    },
  };
  return { adapter: wrapped, triggered: () => fired };
}

/**
 * Wrap an adapter so the first `losses` batches report a lost race without
 * writing anything; later batches run normally. Counts every batch call.
 */
export function losingAdapter(
  adapter: DbAdapter,
  losses: number,
): { adapter: DbAdapter; batchCount(): number } {
  let batches = 0;
  const lose = alwaysConflictAdapter(adapter);
  return {
    adapter: {
      prepare: (query: string) => adapter.prepare(query),
      async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
        batches += 1;
        return batches <= losses ? lose.batch<T>(statements) : adapter.batch<T>(statements);
      },
    },
    batchCount: () => batches,
  };
}

/** Wrap an adapter so every batch reports a lost race without writing anything. */
export function alwaysConflictAdapter(adapter: DbAdapter): DbAdapter {
  const wrapStatement = (statement: DbStatement): DbStatement => ({
    bind(...values: unknown[]) {
      return wrapStatement(statement.bind(...values));
    },
    first: ((colName?: string) =>
      colName === undefined ? statement.first() : statement.first(colName)) as DbStatement["first"],
    all: <T = Record<string, unknown>>() => statement.all<T>(),
    run: <T = Record<string, unknown>>() => statement.run<T>(),
  });
  return {
    prepare(query: string) {
      return wrapStatement(adapter.prepare(query));
    },
    async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
      return statements.map(() => ({
        success: true as const,
        results: [] as T[],
        meta: { changes: 0, rows_written: 0, rows_read: 0, last_row_id: 0 },
      }));
    },
  };
}

type MonitorSeed = Partial<Omit<MonitorRecord, "id">> & { id?: string };

let monitorCounter = 0;

export async function insertMonitor(
  adapter: DbAdapter,
  seed: MonitorSeed = {},
): Promise<MonitorRecord> {
  monitorCounter += 1;
  const now = seed.created_at ?? 1_700_006_400_000;
  const row: MonitorRecord = {
    id: seed.id ?? `monitor-${monitorCounter}`,
    name: "Watchdog - Example",
    type: "push",
    interval_seconds: 60,
    grace_seconds: 10,
    url: null,
    method: "GET",
    expected_status: null,
    timeout_ms: 8000,
    latency_threshold_ms: null,
    follow_redirects: 0,
    ignore_tls: 0,
    basic_auth: null,
    request_headers: null,
    keyword: null,
    keyword_inverted: 0,
    json_path: null,
    json_value: null,
    failures_for_down: 2,
    on_public_page: 1,
    group_name: null,
    copied_from: null,
    sync_alerts: 0,
    push_token: null,
    notify_type: null,
    notify_service: null,
    notify_ntfy_token: null,
    notify_webhook_url: null,
    notify_telegram_bot_token: null,
    notify_telegram_chat_id: null,
    notify_telegram_thread_id: null,
    notify_telegram_silent: 0,
    remind_hours: null,
    visibility: "off",
    paused: 0,
    paused_until: null,
    up_since: null,
    pause_reason: null,
    state: null,
    last_state: null,
    own_state: null,
    own_message: null,
    own_at: null,
    fail_count: 0,
    subchecks: "[]",
    results: "[]",
    evaluated_at: null,
    deadline_at: null,
    open_hour: 0,
    up_ms: 0,
    degraded_ms: 0,
    down_ms: 0,
    push_hour_start: 0,
    push_hour_count: 0,
    push_limit_per_hour: 120,
    rev: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    ...seed,
  };
  const columns = Object.keys(row);
  const placeholders = columns.map(() => "?").join(", ");
  await adapter
    .prepare(`INSERT INTO monitors (${columns.join(", ")}) VALUES (${placeholders})`)
    .bind(...columns.map((column) => row[column as keyof MonitorRecord]))
    .run();
  return row;
}

export async function getMonitor(adapter: DbAdapter, id: string): Promise<MonitorRecord> {
  const row = await adapter
    .prepare("SELECT * FROM monitors WHERE id = ?")
    .bind(id)
    .first<MonitorRecord>();
  if (row === null) throw new Error(`monitor ${id} not found`);
  return { ...row };
}

export async function getHourlyRollups(adapter: DbAdapter, monitorId: string) {
  const result = await adapter
    .prepare("SELECT * FROM rollup_hourly WHERE monitor_id = ? ORDER BY hour")
    .bind(monitorId)
    .all<{ monitor_id: string; hour: number; up_ms: number; degraded_ms: number; down_ms: number }>();
  return result.results;
}

export async function getDailyRollups(adapter: DbAdapter, monitorId: string) {
  const result = await adapter
    .prepare("SELECT * FROM rollup_daily WHERE monitor_id = ? ORDER BY day")
    .bind(monitorId)
    .all<{ monitor_id: string; day: number; up_ms: number; degraded_ms: number; down_ms: number }>();
  return result.results;
}

export async function getEvents(adapter: DbAdapter, monitorId: string) {
  const result = await adapter
    .prepare("SELECT * FROM events WHERE monitor_id = ? ORDER BY id")
    .bind(monitorId)
    .all<{
      id: number;
      monitor_id: string;
      from_state: string | null;
      to_state: string;
      message: string | null;
      created_at: number;
    }>();
  return result.results;
}

export async function getAlerts(adapter: DbAdapter, monitorId: string) {
  const result = await adapter
    .prepare("SELECT * FROM alerts WHERE monitor_id = ? ORDER BY id")
    .bind(monitorId)
    .all<{
      id: number;
      monitor_id: string;
      from_state: string | null;
      to_state: string;
      message: string;
      created_at: number;
      sent_at: number | null;
      attempts: number;
      next_attempt_at: number;
    }>();
  return result.results;
}
