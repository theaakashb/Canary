import type { DbAdapter } from "../db/types.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import type { MonitorRecord } from "../state/engine.ts";
import { destinationOf, sendToDestination } from "./channels.ts";
import { testContent } from "./format.ts";
import { TEST_ALERT_INTERVAL_MS, type AlertLimits } from "./limits.ts";

export type TestAlertResult =
  | { ok: true }
  | { ok: false; reason: "not_found" | "not_configured" | "invalid_settings" | "failed"; error: string }
  | { ok: false; reason: "rate_limited"; error: string; retryAfterSeconds: number };

/**
 * The "send test alert" action for one monitor's notification channel: one
 * request with the stored settings, no redirects, the alert timeout. At most
 * one per monitor every `TEST_ALERT_INTERVAL_MS`, kept in `alert_status` so
 * every isolate shares it (1 row written per test, 2 the first time). The
 * result says what went wrong without the bot token or the webhook URL.
 *
 * On Cloudflare it uses one subrequest of the request that calls it, and
 * none when it is refused before sending.
 */
export async function sendTestAlert(
  adapter: DbAdapter,
  monitorId: string,
  options: { limits: AlertLimits; now?: number; fetch?: FetchLike; telegramApi?: string; signal?: AbortSignal },
): Promise<TestAlertResult> {
  const now = options.now ?? Date.now();
  const row = await adapter
    .prepare(
      `SELECT id, name, notify_type, notify_webhook_url, notify_telegram_bot_token, notify_telegram_chat_id,
              notify_telegram_thread_id, notify_telegram_silent FROM monitors WHERE id = ?`,
    )
    .bind(monitorId)
    .first<Pick<MonitorRecord, "id" | "name" | "notify_type" | "notify_webhook_url" | "notify_telegram_bot_token" | "notify_telegram_chat_id" | "notify_telegram_thread_id" | "notify_telegram_silent">>();
  if (row === null) return { ok: false, reason: "not_found", error: "no such monitor" };
  const destination = destinationOf(row);
  if (destination === null) return { ok: false, reason: "not_configured", error: "this monitor has no notification channel" };
  if ("error" in destination) return { ok: false, reason: "invalid_settings", error: destination.error };

  const [taken, status] = await adapter.batch<{ test_at: number | null }>([
    adapter
      .prepare(
        `INSERT INTO alert_status (monitor_id, test_at)
         SELECT ?, ? WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ?)
         ON CONFLICT (monitor_id) DO UPDATE SET test_at = excluded.test_at
         WHERE alert_status.test_at IS NULL OR alert_status.test_at <= ?`,
      )
      .bind(monitorId, now, monitorId, now - TEST_ALERT_INTERVAL_MS),
    adapter.prepare("SELECT test_at FROM alert_status WHERE monitor_id = ?").bind(monitorId),
  ]);
  if ((taken?.meta.changes ?? 0) === 0) {
    const last = status?.results[0]?.test_at;
    if (last === undefined || last === null) return { ok: false, reason: "not_found", error: "no such monitor" };
    const waitMs = last + TEST_ALERT_INTERVAL_MS - now;
    return {
      ok: false,
      reason: "rate_limited",
      error: "a test alert was sent for this monitor moments ago",
      retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
    };
  }

  const outcome = await sendToDestination(destination, testContent(row, now), {
    fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    timeoutMs: options.limits.timeoutMs,
    allowPrivateTargets: options.limits.allowPrivateTargets,
    telegramApi: options.telegramApi,
    signal: options.signal,
  });
  return outcome.ok ? { ok: true } : { ok: false, reason: "failed", error: outcome.error };
}
