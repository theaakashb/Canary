-- Migration number: 0002
-- Key-value settings table. Public visibility is the first setting; an absent
-- row means visibility 'off'. The table holds no per-check writes.

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
