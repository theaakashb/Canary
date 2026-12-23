import type { DbAdapter } from "./types.ts";

/**
 * The initial schema. `migrations/0001_init.sql` holds the same SQL for
 * Cloudflare D1 migrations; a test asserts the two stay identical.
 */
export const INITIAL_SCHEMA_SQL = `-- Migration number: 0001
-- Initial schema for Canary v1.
--
-- There is no raw heartbeat table: the monitor row holds the current state,
-- the open hour's counters and, as JSON, the last 60 results and sub-checks.
-- Columns that change on every check are not indexed.

CREATE TABLE IF NOT EXISTS monitors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('push', 'pull')),
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds > 0),
  grace_seconds INTEGER NOT NULL DEFAULT 0 CHECK (grace_seconds >= 0),

  -- Pull configuration (NULL for push monitors).
  url TEXT,
  method TEXT NOT NULL DEFAULT 'GET',
  expected_status INTEGER,
  timeout_ms INTEGER NOT NULL DEFAULT 8000,
  latency_threshold_ms INTEGER,
  follow_redirects INTEGER NOT NULL DEFAULT 0,

  -- Push token; one random token per push monitor.
  push_token TEXT UNIQUE,

  -- Notification configuration. Secrets are write-only in the API.
  notify_type TEXT CHECK (notify_type IN ('telegram', 'webhook')),
  notify_webhook_url TEXT,
  notify_telegram_bot_token TEXT,
  notify_telegram_chat_id TEXT,
  notify_telegram_thread_id TEXT,
  notify_telegram_silent INTEGER NOT NULL DEFAULT 0,

  visibility TEXT NOT NULL DEFAULT 'off' CHECK (visibility IN ('off', 'status', 'details')),
  paused INTEGER NOT NULL DEFAULT 0,

  -- Current state. NULL means "no data", which is not a state.
  state TEXT CHECK (state IN ('up', 'degraded', 'down')),
  -- The last state before "no data" after an outage; alerts compare with it.
  last_state TEXT CHECK (last_state IN ('up', 'degraded', 'down')),
  own_state TEXT CHECK (own_state IN ('up', 'degraded', 'down')),
  own_message TEXT,
  own_at INTEGER,
  fail_count INTEGER NOT NULL DEFAULT 0,
  subchecks TEXT NOT NULL DEFAULT '[]',
  results TEXT NOT NULL DEFAULT '[]',

  -- Time accounting. Timestamps and counters are epoch milliseconds.
  evaluated_at INTEGER,
  deadline_at INTEGER,
  open_hour INTEGER NOT NULL DEFAULT 0,
  up_ms INTEGER NOT NULL DEFAULT 0,
  degraded_ms INTEGER NOT NULL DEFAULT 0,
  down_ms INTEGER NOT NULL DEFAULT 0,

  -- Hourly cap on written pushes.
  push_hour_start INTEGER NOT NULL DEFAULT 0,
  push_hour_count INTEGER NOT NULL DEFAULT 0,
  push_limit_per_hour INTEGER NOT NULL DEFAULT 120,

  -- Optimistic concurrency token; a random value, never a counter.
  rev TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rollup_hourly (
  monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  hour INTEGER NOT NULL,
  up_ms INTEGER NOT NULL DEFAULT 0,
  degraded_ms INTEGER NOT NULL DEFAULT 0,
  down_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (monitor_id, hour)
);

CREATE TABLE IF NOT EXISTS rollup_daily (
  monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  up_ms INTEGER NOT NULL DEFAULT 0,
  degraded_ms INTEGER NOT NULL DEFAULT 0,
  down_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (monitor_id, day)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  from_state TEXT,
  to_state TEXT NOT NULL,
  message TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_monitor_created
  ON events (monitor_id, created_at);

CREATE INDEX IF NOT EXISTS idx_events_created
  ON events (created_at);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  from_state TEXT,
  to_state TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_alerts_pending
  ON alerts (sent_at, next_attempt_at);
`;

/** `migrations/0004_scheduler.sql`; a test asserts the two stay identical. */
export const SCHEDULER_SCHEMA_SQL = `-- Migration number: 0004
-- The scheduler's own row: the time of its last completed tick and the lease
-- that stops overlapping ticks from running the same checks twice.
--
-- One row, updated in place: a tick writes it twice (taking the lease, then
-- storing the last-run time and releasing the lease), 2 rows written on D1.
-- No index besides the rowid.

CREATE TABLE IF NOT EXISTS scheduler_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- Start time of the last tick whose write batch succeeded; NULL before the first.
  last_run_at INTEGER,
  -- The tick holding the lease, and until when (epoch ms). 0 means free.
  lease_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  -- A not-running window not yet closed for every monitor, because a tick
  -- evaluates a bounded number; NULL when there is none.
  gap_from INTEGER,
  gap_to INTEGER
);

INSERT OR IGNORE INTO scheduler_state (id, last_run_at, lease_id, lease_until, gap_from, gap_to)
  VALUES (1, NULL, NULL, 0, NULL, NULL);
`;

/** `migrations/0005_alerts.sql`; a test asserts the two stay identical. */
export const ALERTS_SCHEMA_SQL = `-- Migration number: 0005
-- Alert delivery.
--
-- The alerts table now holds only alerts waiting to be sent: an alert is
-- deleted once delivered or given up, and the sender reads it in rowid order.
-- Without this index, measured on local D1, an alert costs 2 rows written to
-- insert, 1 to claim before a send and 1 to delete; with it, 3, 2 and 1.
-- The version deployed before this one only inserts alerts, so it keeps
-- working without the index.
DROP INDEX IF EXISTS idx_alerts_pending;

-- The last delivery a monitor gave up on, and the last test alert, for the
-- rate limit. Written only when a delivery is given up or a test is sent,
-- never per check. Deleted with its monitor.
CREATE TABLE IF NOT EXISTS alert_status (
  monitor_id TEXT PRIMARY KEY REFERENCES monitors (id) ON DELETE CASCADE,
  failed_at INTEGER,
  failed_alerts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  test_at INTEGER
);
`;

/** Every migration, in order, with the file that holds it for D1. */
export const MIGRATIONS: readonly { file: string; sql: string }[] = [
  { file: "0001_init.sql", sql: INITIAL_SCHEMA_SQL },
  { file: "0004_scheduler.sql", sql: SCHEDULER_SCHEMA_SQL },
  { file: "0005_alerts.sql", sql: ALERTS_SCHEMA_SQL },
];

/** Split a migration file into individual SQL statements. */
export function splitStatements(sql: string): string[] {
  const withoutComments = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  return withoutComments
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/**
 * Apply the schema: every migration, or only `sql` when given. Every
 * statement is idempotent (`IF NOT EXISTS`, `INSERT OR IGNORE`), so this is
 * safe to run at Node startup and from tests on either target.
 */
export async function applyMigrations(db: DbAdapter, sql?: string): Promise<void> {
  const sources = sql === undefined ? MIGRATIONS.map((migration) => migration.sql) : [sql];
  for (const source of sources) {
    for (const statement of splitStatements(source)) {
      await db.prepare(statement).run();
    }
  }
}
