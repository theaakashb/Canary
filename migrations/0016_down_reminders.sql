-- Migration number: 0016
-- An optional reminder while a monitor stays down: every 1, 3, 6, 12 or 24
-- hours, or NULL for none. Written only when a monitor is created or changed.
-- When the last message went out is in alert_status.claimed_at already.
-- Recorded by id, so it applies before or after any later migration.

ALTER TABLE monitors ADD COLUMN remind_hours INTEGER;
