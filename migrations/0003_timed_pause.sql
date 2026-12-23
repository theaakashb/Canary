-- Migration number: 0003
-- Timed pause: when a paused monitor resumes by itself (epoch milliseconds).
-- NULL while paused means an open-ended pause. Not indexed and only written
-- by the pause, resume and scheduled-resume paths, never per check.

ALTER TABLE monitors ADD COLUMN paused_until INTEGER;
