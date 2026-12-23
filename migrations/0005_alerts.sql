-- Migration number: 0005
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
