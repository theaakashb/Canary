-- Migration number: 0023
-- The Telegram message that told a monitor's outage, so its recovery can
-- answer it and change it: JSON with the message's number, a digest of its
-- bot, chat and topic, and when the outage began. NULL when there is none.
-- Written in the same row update that ends a delivered batch, so it adds no
-- rows. The previous version ignores the column. Recorded by id, so it applies
-- with or without 0016 to 0022.

ALTER TABLE alert_status ADD COLUMN telegram_message TEXT;
