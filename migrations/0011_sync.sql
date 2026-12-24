-- Migration number: 0011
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
