-- Migration number: 0007
-- A one-time clock correction in progress: the tick start time that stored
-- future times are clamped to, or NULL when there is none. Written only by
-- the scheduler tick, once per correction.

ALTER TABLE scheduler_state ADD COLUMN clock_reset_at INTEGER;
