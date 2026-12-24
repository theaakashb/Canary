-- Migration number: 0010
-- Optional keyword check for pull monitors: a text that must appear in the
-- response body. NULL means no keyword and the body is not read. Written only
-- when a monitor is created or changed, never per check. Numbered 0010 and
-- recorded by id, so it applies with or without 0008.

ALTER TABLE monitors ADD COLUMN keyword TEXT;
