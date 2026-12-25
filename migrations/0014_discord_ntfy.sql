-- Migration number: 0014
-- Discord and ntfy alerts. Both are stored as notify_type 'webhook' (the
-- column's CHECK allows only 'telegram' and 'webhook', and rebuilding monitors
-- would cascade into its history), with the address in notify_webhook_url.
-- notify_service: 'discord' or 'ntfy'; NULL means a plain webhook.
-- notify_ntfy_token: the optional ntfy access token, a secret.
-- Written only when a monitor is created or changed, never per check.

ALTER TABLE monitors ADD COLUMN notify_service TEXT;
ALTER TABLE monitors ADD COLUMN notify_ntfy_token TEXT;
