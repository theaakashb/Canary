-- Migration number: 0015
-- More ways to check a pull monitor's body. keyword_inverted: 1 makes the
-- keyword a text that must not appear. json_path and json_value: the body is
-- JSON and the value at the dotted path must equal json_value; both NULL or
-- both set. Written only when a monitor is created or changed, never per
-- check. Recorded by id, so it applies with or without 0013 and 0014.

ALTER TABLE monitors ADD COLUMN keyword_inverted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE monitors ADD COLUMN json_path TEXT;
ALTER TABLE monitors ADD COLUMN json_value TEXT;
