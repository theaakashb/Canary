// Keeping copied monitors on the backup's own alert channel: the one set on
// its Home Canary monitor (standby_for). A change there applies at once
// instead of waiting for the next copy from the main Canary.

import type { DbAdapter } from "../db/types.ts";
import type { MonitorRecord } from "../state/engine.ts";

export async function propagateStandbyChannel(db: DbAdapter, standby: MonitorRecord | null): Promise<void> {
  // No channel on the standby monitor (or no standby monitor): keep the
  // channel the copies already have, so they never go silent.
  if (standby === null || standby.notify_type === null) return;
  await db
    .prepare(
      `UPDATE monitors SET
         notify_type = ?, notify_webhook_url = ?, notify_telegram_bot_token = ?,
         notify_telegram_chat_id = ?, notify_telegram_thread_id = ?, notify_telegram_silent = ?
       WHERE copied_from IS NOT NULL AND sync_alerts = 1`,
    )
    .bind(
      standby.notify_type,
      standby.notify_webhook_url,
      standby.notify_telegram_bot_token,
      standby.notify_telegram_chat_id,
      standby.notify_telegram_thread_id,
      standby.notify_telegram_silent,
    )
    .run();
}
