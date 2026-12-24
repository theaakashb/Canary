// Keeping copied monitors on the backup's own alert channel: the one set on
// its Home Canary monitor (standby_for). A change there applies at once
// instead of waiting for the next copy from the main Canary.

import type { DbAdapter } from "../db/types.ts";
import type { MonitorRecord } from "../state/engine.ts";

export async function propagateStandbyChannel(db: DbAdapter, standby: MonitorRecord | null): Promise<void> {
  const channel =
    standby !== null && standby.notify_type !== null
      ? {
          type: standby.notify_type,
          webhook: standby.notify_webhook_url,
          token: standby.notify_telegram_bot_token,
          chat: standby.notify_telegram_chat_id,
          thread: standby.notify_telegram_thread_id,
          silent: standby.notify_telegram_silent,
        }
      : { type: null, webhook: null, token: null, chat: null, thread: null, silent: 0 };
  await db
    .prepare(
      `UPDATE monitors SET
         notify_type = ?, notify_webhook_url = ?, notify_telegram_bot_token = ?,
         notify_telegram_chat_id = ?, notify_telegram_thread_id = ?, notify_telegram_silent = ?
       WHERE copied_from IS NOT NULL AND sync_alerts = 1`,
    )
    .bind(channel.type, channel.webhook, channel.token, channel.chat, channel.thread, channel.silent)
    .run();
}
