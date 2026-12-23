-- Migration number: 0009
-- An optional group name per monitor, for the admin list. NULL means no
-- group. There is no groups table: a group exists while a monitor has it.
-- Admin only: the public status endpoint never returns it. Not indexed and
-- written only when a monitor is created or changed, never per check.

ALTER TABLE monitors ADD COLUMN group_name TEXT;
