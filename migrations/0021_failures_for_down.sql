-- Migration number: 0021
-- How many failed checks in a row make a pull monitor down, 1 to 10. 2 is
-- what every monitor had before this. The previous version ignores the
-- column, so it goes on using 2. Written only when a monitor is created or
-- changed, never per check. Recorded by id, so it applies with or without
-- 0016 to 0020.

ALTER TABLE monitors ADD COLUMN failures_for_down INTEGER NOT NULL DEFAULT 2;
