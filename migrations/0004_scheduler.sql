-- Migration number: 0004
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
