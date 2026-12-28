-- Migration number: 0022
-- Whether the public status page and the badges show a monitor. 1 (the
-- default, and every monitor stored before this) shows it; 0 hides it. The
-- previous version ignores the column, so it shows every monitor. Written only
-- when a monitor is created or changed, never per check. Recorded by id, so it
-- applies with or without 0016 to 0021.

ALTER TABLE monitors ADD COLUMN on_public_page INTEGER NOT NULL DEFAULT 1;
