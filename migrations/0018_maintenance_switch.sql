-- Migration number: 0018
-- The on/off switch of a maintenance window. 1 (the default, and every
-- window stored before this) is on; 0 is off: the window pauses nothing. The
-- previous version ignores the column, so it treats every window as on.
-- Written only when a window is created or changed, never per check.

ALTER TABLE maintenance_windows ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
