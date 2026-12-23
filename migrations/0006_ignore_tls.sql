-- Migration number: 0006
-- Per-monitor switch to skip TLS certificate verification, off by default.
-- Only the Docker/Node target honours it; the API refuses it on Cloudflare.
-- Written only when a monitor is created or changed, never per check.

ALTER TABLE monitors ADD COLUMN ignore_tls INTEGER NOT NULL DEFAULT 0;
