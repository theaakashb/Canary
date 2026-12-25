-- A login and request headers for web checks. Both are secrets.
-- basic_auth: the origin it belongs to, a space, and the base64 credentials.
-- request_headers: the origin, a space, and a JSON list of [name, value].
-- Null means none. The previous version ignores both columns, so it checks
-- without them. Written only when a monitor is changed, never per check.

ALTER TABLE monitors ADD COLUMN basic_auth TEXT;
ALTER TABLE monitors ADD COLUMN request_headers TEXT;
