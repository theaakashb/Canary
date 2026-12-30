-- Migration number: 0024
-- The fallback email: what went out by email for a monitor whose own channel
-- failed, and the tries of an email that is still owed. JSON, NULL while the
-- fallback was never used. An alert the channel gave up on and whose email is
-- still owed stays in alerts with sent_at set to when it was given up. The
-- previous version ignores the column and deletes those alerts, so going back
-- loses at most that email. Recorded by id, so it applies with or without
-- 0016 to 0023.

ALTER TABLE alert_status ADD COLUMN fallback TEXT;
