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
 * Apply the schema. Every statement is idempotent (`IF NOT EXISTS`), so this
 * is safe to run at Node startup and from tests on either target.
 */
export async function applyMigrations(
  db: DbAdapter,
  sql: string = INITIAL_SCHEMA_SQL,
): Promise<void> {
  for (const statement of splitStatements(sql)) {
    await db.prepare(statement).run();
  }
}
