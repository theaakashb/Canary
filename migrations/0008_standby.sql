-- Migration number: 0008
-- Backup mode.
-- monitors.up_since: when a monitor's state last became `up` (from down,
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
