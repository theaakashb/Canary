// Keeping copied monitors on the backup's own alert channel: the one set on
// its Home Canary monitor (standby_for). The tick does this after the checks
// and right before alerts are sent, so a channel change reaches copies and
// that tick's alerts while the copy is on; it writes nothing when every copy
// already matches, and nothing at all when the copy is off or this is a main.

import type { DbAdapter } from "../db/types.ts";
import { getStandbyFor } from "../api/settings.ts";
import { copiedAlertsEnabled } from "./active.ts";

interface ChannelRow {
  notify_type: string | null;
  notify_service: string | null;
  notify_ntfy_token: string | null;
  notify_webhook_url: string | null;
  notify_telegram_bot_token: string | null;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: number;
}

const CHANNEL_COLUMNS =
  "notify_type, notify_service, notify_ntfy_token, notify_webhook_url, notify_telegram_bot_token, notify_telegram_chat_id, notify_telegram_thread_id, notify_telegram_silent";

/**
 * Give every copied monitor that alerts the channel of the standby_for
 * monitor, when its own differs. If standby_for is unset, its monitor is
 * gone or it has no channel, nothing changes. Only differing rows are written.
 */
export async function syncCopiedChannels(adapter: DbAdapter, copyOn = true): Promise<void> {
  if (!copyOn) return;
  const standbyFor = await getStandbyFor(adapter);
  if (standbyFor === null) return;
  const standby = await adapter
    .prepare(`SELECT ${CHANNEL_COLUMNS} FROM monitors WHERE id = ?`)
    .bind(standbyFor)
    .first<ChannelRow>();
  if (standby === null || standby.notify_type === null) return;
  const values = [
    standby.notify_type,
    standby.notify_service,
    standby.notify_ntfy_token,
    standby.notify_webhook_url,
    standby.notify_telegram_bot_token,
    standby.notify_telegram_chat_id,
    standby.notify_telegram_thread_id,
    standby.notify_telegram_silent,
  ] as const;
  const differs =
    "notify_type IS NOT ? OR notify_service IS NOT ? OR notify_ntfy_token IS NOT ? OR notify_webhook_url IS NOT ? OR notify_telegram_bot_token IS NOT ? " +
    "OR notify_telegram_chat_id IS NOT ? OR notify_telegram_thread_id IS NOT ? OR notify_telegram_silent IS NOT ?";
  const rows = await adapter
    .prepare(
      `SELECT id, copied_from, sync_alerts FROM monitors WHERE copied_from IS NOT NULL AND (${differs})`,
    )
    .bind(...values)
    .all<{ id: string; copied_from: string | null; sync_alerts: number }>();
  const changing = rows.results.filter((row) => copiedAlertsEnabled(row, copyOn));
  if (changing.length === 0) return;
  await adapter.batch(
    changing.map((row) =>
      adapter
        .prepare(
          `UPDATE monitors SET
             notify_type = ?, notify_service = ?, notify_ntfy_token = ?, notify_webhook_url = ?, notify_telegram_bot_token = ?,
             notify_telegram_chat_id = ?, notify_telegram_thread_id = ?, notify_telegram_silent = ?
           WHERE id = ? AND (${differs})`,
        )
        .bind(...values, row.id, ...values),
    ),
  );
}
