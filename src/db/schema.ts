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

/**
 * The settings table. `migrations/0002_settings.sql` holds the same SQL for
 * Cloudflare D1 migrations; a test asserts the two stay identical.
 */
export const SETTINGS_SCHEMA_SQL = `-- Migration number: 0002
-- Key-value settings table. Public visibility is the first setting; an absent
-- row means visibility 'off'. The table holds no per-check writes.

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/**
 * Timed pause: the time a paused monitor resumes by itself. NULL while paused
 * means an open-ended pause. `migrations/0003_timed_pause.sql` holds the same
 * SQL for Cloudflare D1 migrations.
 */
export const TIMED_PAUSE_SCHEMA_SQL = `-- Migration number: 0003
-- Timed pause: when a paused monitor resumes by itself (epoch milliseconds).
-- NULL while paused means an open-ended pause. Not indexed and only written
-- by the pause, resume and scheduled-resume paths, never per check.

ALTER TABLE monitors ADD COLUMN paused_until INTEGER;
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
-- The alerts table now holds the alerts waiting to be sent (sent_at NULL).
-- An alert is deleted once delivered or given up, and the sender reads the
-- table in rowid order. Without this index, measured on local D1, an alert
-- costs 2 rows written to insert and 1 to delete; with it, 3 and 1. The
-- version deployed before this one only inserts alerts, so it keeps working
-- without the index, and its new alerts (sent_at NULL) are sent once this
-- version runs.
DROP INDEX IF EXISTS idx_alerts_pending;

-- No version before this one sent alerts, so those already stored are old
-- news: mark them as never to be sent (sent_at 0). The first sender that
-- sees them deletes them. The changes themselves stay in events.
UPDATE alerts SET sent_at = 0 WHERE sent_at IS NULL;

-- Per monitor: the delivery state of its waiting alerts, the earlier changes
-- dropped without delivery and not yet told, its last give-up, and its last
-- test alert, for the rate limit. Written only while alerts are sent, given
-- up or tested, never per check. Deleted with its monitor.
CREATE TABLE IF NOT EXISTS alert_status (
  monitor_id TEXT PRIMARY KEY REFERENCES monitors (id) ON DELETE CASCADE,
  -- Sends of the current batch, and when the next may start (epoch ms).
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  -- The newest alert id in the open batch's first send; NULL when no batch
  -- is open. A batch ends only when delivered or given up.
  tried_upto INTEGER,
  -- A digest of the destination the open batch is sent to; a new one starts
  -- without the old one's wait.
  dest TEXT,
  -- When the last send was claimed: a batch claimed less than 50 s ago may
  -- still be in flight, and is not brought forward for another sender.
  claimed_at INTEGER,
  skipped INTEGER NOT NULL DEFAULT 0,
  failed_at INTEGER,
  failed_alerts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  test_at INTEGER
);
`;

/**
 * `migrations/0006_ignore_tls.sql`; a test asserts the two stay identical.
 * Numbered 0006 and recorded by id, so it applies with or without 0005.
 */
export const IGNORE_TLS_SCHEMA_SQL = `-- Migration number: 0006
-- Per-monitor switch to skip TLS certificate verification, off by default.
-- Only the Docker/Node target honours it; the API refuses it on Cloudflare.
-- Written only when a monitor is created or changed, never per check.

ALTER TABLE monitors ADD COLUMN ignore_tls INTEGER NOT NULL DEFAULT 0;
`;

/**
 * `migrations/0008_standby.sql`; a test asserts the two stay identical.
 * Numbered 0008 and recorded by id, so it applies with or without 0007 and 0009.
 */
export const STANDBY_SCHEMA_SQL = `-- Migration number: 0008
-- Backup mode.
-- monitors.up_since: when a monitor's state last became \`up\` (from down,
-- degraded or no data), read as when the main Canary last became alive.
-- Written in the row update of the change itself, so no extra row.
-- alert_status.sent_state and sent_note: what the last delivered message told
-- for each monitor: the newest state it carried, and for the main-watching
-- monitor which note came with it (dark, alerting, ...), so a backup can tell
-- whether it announced that missed pushes wait. Written in the same row
-- update that ends a delivered batch, so it adds no rows.
-- Numbered 0008 and recorded by id, so it applies with or without 0007 and 0009.

ALTER TABLE monitors ADD COLUMN up_since INTEGER;
ALTER TABLE alert_status ADD COLUMN sent_state TEXT;
ALTER TABLE alert_status ADD COLUMN sent_note TEXT;
`;

/** `migrations/0007_maintenance_windows.sql`; a test asserts the two stay identical. */
export const MAINTENANCE_WINDOWS_SCHEMA_SQL = `-- Migration number: 0007
-- Maintenance windows and the reason a monitor is paused.
--
-- A window is stored once, not per occurrence or per monitor: the scheduler
-- works out from these rows whether a window is active at each tick, and
-- pauses affected monitors through the existing timed pause with
-- pause_reason 'maintenance'. NULL monitor_ids means every monitor; otherwise
-- monitor_ids is a JSON array of monitor ids. Repeating windows are local
-- wall-clock times in an IANA time zone, with duration in seconds.
-- early_end_at ends the current occurrence of a repeating window early: any
-- occurrence that started before then ends at that time, and later occurrences
-- are unchanged.
-- pause_reason is NULL while unpaused and for manual pauses made before this
-- migration; the previous version ignores the column and keeps working.

CREATE TABLE IF NOT EXISTS maintenance_windows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  monitor_ids TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('once', 'repeating')),
  starts_at INTEGER,
  ends_at INTEGER,
  weekdays TEXT,
  local_start TEXT,
  duration_seconds INTEGER,
  timezone TEXT,
  early_end_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

ALTER TABLE monitors ADD COLUMN pause_reason TEXT;
`;

/**
 * `migrations/0011_sync.sql`; a test asserts the two stay identical.
 * Numbered 0011 and recorded by id, so it applies with or without 0010.
 */
export const SYNC_SCHEMA_SQL = `-- Migration number: 0011
-- Copying settings from the main Canary to a backup.
-- monitors.copied_from: the id of the main Canary's monitor this row is a copy
-- of. NULL means a monitor made on this Canary by hand; a copy never changes
-- or deletes such a row. monitors.sync_alerts: 1 when the copied monitor
-- alerts through this Canary's own channel (the one on its Home Canary
-- monitor), as the main monitor does; 0 when the main monitor has no alerts.
-- maintenance_windows.copied_from: the id of the main Canary's window this row
-- is a copy of; NULL means a window made here by hand.
-- No new indexes: a copy compares whole tables (a few dozen rows) and runs
-- only when something changed or once a day.

ALTER TABLE monitors ADD COLUMN copied_from TEXT;
ALTER TABLE monitors ADD COLUMN sync_alerts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE maintenance_windows ADD COLUMN copied_from TEXT;
`;

/** `migrations/0009_monitor_group.sql`; a test asserts the two stay identical. */
export const MONITOR_GROUP_SCHEMA_SQL = `-- Migration number: 0009
-- An optional group name per monitor, for the admin list. NULL means no
-- group. There is no groups table: a group exists while a monitor has it.
-- Admin only: the public status endpoint never returns it. Not indexed and
-- written only when a monitor is created or changed, never per check.

ALTER TABLE monitors ADD COLUMN group_name TEXT;
`;

/**
 * `migrations/0010_keyword.sql`; a test asserts the two stay identical.
 * Numbered 0010 and recorded by id, so it applies with or without 0008.
 */
export const KEYWORD_SCHEMA_SQL = `-- Migration number: 0010
-- Optional keyword check for pull monitors: a text that must appear in the
-- response body. NULL means no keyword and the body is not read. Written only
-- when a monitor is created or changed, never per check. Numbered 0010 and
-- recorded by id, so it applies with or without 0008.

ALTER TABLE monitors ADD COLUMN keyword TEXT;
`;

/** `migrations/0015_body_checks.sql`; a test asserts the two stay identical. */
export const BODY_CHECKS_SCHEMA_SQL = `-- Migration number: 0015
-- More ways to check a pull monitor's body. keyword_inverted: 1 makes the
-- keyword a text that must not appear. json_path and json_value: the body is
-- JSON and the value at the dotted path must equal json_value; both NULL or
-- both set. Written only when a monitor is created or changed, never per
-- check. Recorded by id, so it applies with or without 0013 and 0014.

ALTER TABLE monitors ADD COLUMN keyword_inverted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE monitors ADD COLUMN json_path TEXT;
ALTER TABLE monitors ADD COLUMN json_value TEXT;
`;

/** `migrations/0016_down_reminders.sql`; a test asserts the two stay identical. */
export const DOWN_REMINDERS_SCHEMA_SQL = `-- Migration number: 0016
-- An optional reminder while a monitor stays down: every 1, 3, 6, 12 or 24
-- hours, or NULL for none. Written only when a monitor is created or changed.
-- When the last message went out is in alert_status.claimed_at already.
-- Recorded by id, so it applies before or after any later migration.

ALTER TABLE monitors ADD COLUMN remind_hours INTEGER;
`;

/** `migrations/0012_agent.sql`; a test asserts the two stay identical. */
export const AGENT_SCHEMA_SQL = `-- Migration number: 0012
-- Asking the owner's own agent about an outage.
-- alert_status.asked_at: when the agent was last asked about this monitor
-- (epoch ms); NULL means never. It limits the requests to one per outage and
-- one an hour for each monitor. Written only when the agent is asked, never
-- per check. The agent's address, secret and switch are one settings row.

ALTER TABLE alert_status ADD COLUMN asked_at INTEGER;
`;

/** `migrations/0014_discord_ntfy.sql`; a test asserts the two stay identical. */
export const DISCORD_NTFY_SCHEMA_SQL = `-- Migration number: 0014
-- Discord and ntfy alerts. Both are stored as notify_type 'webhook' (the
-- column's CHECK allows only 'telegram' and 'webhook', and rebuilding monitors
-- would cascade into its history), with the address in notify_webhook_url.
-- notify_service: 'discord' or 'ntfy'; NULL means a plain webhook.
-- notify_ntfy_token: the optional ntfy access token, a secret.
-- Written only when a monitor is created or changed, never per check.

ALTER TABLE monitors ADD COLUMN notify_service TEXT;
ALTER TABLE monitors ADD COLUMN notify_ntfy_token TEXT;
`;

/** `migrations/0018_maintenance_switch.sql`; a test asserts the two stay identical. */
export const MAINTENANCE_SWITCH_SCHEMA_SQL = `-- Migration number: 0018
-- The on/off switch of a maintenance window. 1 (the default, and every
-- window stored before this) is on; 0 is off: the window pauses nothing. The
-- previous version ignores the column, so it treats every window as on.
-- Written only when a window is created or changed, never per check.

ALTER TABLE maintenance_windows ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
`;

/**
 * The login and request headers of web checks. The same SQL is in
 * `migrations/0019_request_headers.sql`; a test asserts the two stay identical.
 */
export const REQUEST_HEADERS_SCHEMA_SQL = `\
-- A login and request headers for web checks. Both are secrets.
-- basic_auth: the origin it belongs to, a space, and the base64 credentials.
-- request_headers: the origin, a space, and a JSON list of [name, value].
-- Null means none. The previous version ignores both columns, so it checks
-- without them. Written only when a monitor is changed, never per check.

ALTER TABLE monitors ADD COLUMN basic_auth TEXT;
ALTER TABLE monitors ADD COLUMN request_headers TEXT;
`;

/** `migrations/0021_failures_for_down.sql`; a test asserts the two stay identical. */
export const FAILURES_FOR_DOWN_SCHEMA_SQL = `-- Migration number: 0021
-- How many failed checks in a row make a pull monitor down, 1 to 10. 2 is
-- what every monitor had before this. The previous version ignores the
-- column, so it goes on using 2. Written only when a monitor is created or
-- changed, never per check. Recorded by id, so it applies with or without
-- 0016 to 0020.

ALTER TABLE monitors ADD COLUMN failures_for_down INTEGER NOT NULL DEFAULT 2;
`;

/** `migrations/0022_on_public_page.sql`; a test asserts the two stay identical. */
export const ON_PUBLIC_PAGE_SCHEMA_SQL = `-- Migration number: 0022
-- Whether the public status page and the badges show a monitor. 1 (the
-- default, and every monitor stored before this) shows it; 0 hides it. The
-- previous version ignores the column, so it shows every monitor. Written only
-- when a monitor is created or changed, never per check. Recorded by id, so it
-- applies with or without 0016 to 0021.

ALTER TABLE monitors ADD COLUMN on_public_page INTEGER NOT NULL DEFAULT 1;
`;

/** `migrations/0023_telegram_message.sql`; a test asserts the two stay identical. */
export const TELEGRAM_MESSAGE_SCHEMA_SQL = `-- Migration number: 0023
-- The Telegram message that told a monitor's outage, so its recovery can
-- answer it and change it: JSON with the message's number, a digest of its
-- bot, chat and topic, and when the outage began. NULL when there is none.
-- Written in the same row update that ends a delivered batch, so it adds no
-- rows. The previous version ignores the column. Recorded by id, so it applies
-- with or without 0016 to 0022.

ALTER TABLE alert_status ADD COLUMN telegram_message TEXT;
`;

/** `migrations/0024_fallback_email.sql`; a test asserts the two stay identical. */
export const FALLBACK_EMAIL_SCHEMA_SQL = `-- Migration number: 0024
-- The fallback email: what went out by email for a monitor whose own channel
-- failed, and the tries of an email that is still owed. JSON, NULL while the
-- fallback was never used. An alert the channel gave up on and whose email is
-- still owed stays in alerts with sent_at set to when it was given up. The
-- previous version ignores the column and deletes those alerts, so going back
-- loses at most that email. Recorded by id, so it applies with or without
-- 0016 to 0023.

ALTER TABLE alert_status ADD COLUMN fallback TEXT;
`;

export interface Migration {
  /** Also the D1 file name without `.sql`. */
  id: string;
  sql: string;
}

/** The file in `migrations/` that holds a migration for D1. */
export function migrationFile(migration: Migration): string {
  return `${migration.id}.sql`;
}

/** Every migration, in order. Add new ones at the end; never edit an old one. */
export const MIGRATIONS: readonly Migration[] = [
  { id: "0001_init", sql: INITIAL_SCHEMA_SQL },
  { id: "0002_settings", sql: SETTINGS_SCHEMA_SQL },
  { id: "0003_timed_pause", sql: TIMED_PAUSE_SCHEMA_SQL },
  { id: "0004_scheduler", sql: SCHEDULER_SCHEMA_SQL },
  { id: "0005_alerts", sql: ALERTS_SCHEMA_SQL },
  { id: "0006_ignore_tls", sql: IGNORE_TLS_SCHEMA_SQL },
  { id: "0007_maintenance_windows", sql: MAINTENANCE_WINDOWS_SCHEMA_SQL },
  { id: "0008_standby", sql: STANDBY_SCHEMA_SQL },
  { id: "0009_monitor_group", sql: MONITOR_GROUP_SCHEMA_SQL },
  { id: "0010_keyword", sql: KEYWORD_SCHEMA_SQL },
  { id: "0011_sync", sql: SYNC_SCHEMA_SQL },
  { id: "0012_agent", sql: AGENT_SCHEMA_SQL },
  { id: "0014_discord_ntfy", sql: DISCORD_NTFY_SCHEMA_SQL },
  { id: "0015_body_checks", sql: BODY_CHECKS_SCHEMA_SQL },
  { id: "0016_down_reminders", sql: DOWN_REMINDERS_SCHEMA_SQL },
  { id: "0018_maintenance_switch", sql: MAINTENANCE_SWITCH_SCHEMA_SQL },
  { id: "0019_request_headers", sql: REQUEST_HEADERS_SCHEMA_SQL },
  { id: "0021_failures_for_down", sql: FAILURES_FOR_DOWN_SCHEMA_SQL },
  { id: "0022_on_public_page", sql: ON_PUBLIC_PAGE_SCHEMA_SQL },
  { id: "0023_telegram_message", sql: TELEGRAM_MESSAGE_SCHEMA_SQL },
  { id: "0024_fallback_email", sql: FALLBACK_EMAIL_SCHEMA_SQL },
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
 * Apply migrations that are not recorded yet, each in one `batch()` together
 * with its `schema_migrations` row, so a failed migration leaves no partial
 * record. A database created before migration tracking existed (it has the
 * first migration's tables but no `schema_migrations` rows) is upgraded by
 * running the idempotent first migration and recording it, then applying the
 * rest. Returns the ids applied by this call.
 */
export async function applyMigrations(
  db: DbAdapter,
  migrations: readonly Migration[] | string = MIGRATIONS,
): Promise<string[]> {
  if (typeof migrations === "string") {
    // One migration's SQL, run as is and not recorded: for tests that build a
    // partial schema. Every statement is idempotent.
    for (const statement of splitStatements(migrations)) await db.prepare(statement).run();
    return [];
  }
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
    )
    .run();
  const appliedResult = await db
    .prepare("SELECT id FROM schema_migrations")
    .all<{ id: string }>();
  const applied = new Set(appliedResult.results.map((row) => row.id));
  const newlyApplied: string[] = [];
  for (const migration of migrations) {
    if (applied.has(migration.id)) continue;
    const statements = splitStatements(migration.sql).map((statement) => db.prepare(statement));
    statements.push(
      db
        .prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)")
        .bind(migration.id, Date.now()),
    );
    await db.batch(statements);
    newlyApplied.push(migration.id);
  }
  return newlyApplied;
}
