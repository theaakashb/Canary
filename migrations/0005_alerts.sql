-- Migration number: 0005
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
