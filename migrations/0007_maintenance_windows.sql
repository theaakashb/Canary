-- Migration number: 0007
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
