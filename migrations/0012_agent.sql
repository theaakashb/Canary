-- Migration number: 0012
-- Asking the owner's own agent about an outage.
-- alert_status.asked_at: when the agent was last asked about this monitor
-- (epoch ms); NULL means never. It limits the requests to one per outage and
-- one an hour for each monitor. Written only when the agent is asked, never
-- per check. The agent's address, secret and switch are one settings row.

ALTER TABLE alert_status ADD COLUMN asked_at INTEGER;
