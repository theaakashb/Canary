-- Migration number: 0008
-- Backup mode: the last state this Canary delivered for each monitor, so a
-- backup that reported a failure also reports the recovery. Written in the
-- same row update that ends a delivered batch, so it adds no rows.
-- Numbered 0008 and recorded by id, so it applies with or without 0007.

ALTER TABLE alert_status ADD COLUMN sent_state TEXT;
