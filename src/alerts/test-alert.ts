import type { DbAdapter } from "../db/types.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import type { MonitorRecord } from "../state/engine.ts";
import { destinationOf, sendToDestination } from "./channels.ts";
import { FALLBACK_KEY, fallbackDestination, parseFallback, parseFallbackState } from "./fallback.ts";
import { testContent, utc } from "./format.ts";
import { TEST_ALERT_INTERVAL_MS, type AlertLimits } from "./limits.ts";
import type { MailConnect } from "./smtp.ts";
import { telegramTest } from "./telegram.ts";
import { CANARY_URL_KEY } from "../canary-url.ts";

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
  options: { limits: AlertLimits; now?: number; fetch?: FetchLike; connectMail?: MailConnect; telegramApi?: string; signal?: AbortSignal },
): Promise<TestAlertResult> {
  const now = options.now ?? Date.now();
  const row = await adapter
    .prepare(
      `SELECT id, name, type, notify_type, notify_service, notify_ntfy_token, notify_webhook_url, notify_telegram_bot_token, notify_telegram_chat_id,
              notify_telegram_thread_id, notify_telegram_silent FROM monitors WHERE id = ?`,
    )
    .bind(monitorId)
    .first<Pick<MonitorRecord, "id" | "name" | "type" | "notify_type" | "notify_service" | "notify_ntfy_token" | "notify_webhook_url" | "notify_telegram_bot_token" | "notify_telegram_chat_id" | "notify_telegram_thread_id" | "notify_telegram_silent">>();
  if (row === null) return { ok: false, reason: "not_found", error: "no such monitor" };
  const destination = destinationOf(row);
  if (destination === null) return { ok: false, reason: "not_configured", error: "this monitor has no notification channel" };
  if ("error" in destination) return { ok: false, reason: "invalid_settings", error: destination.error };

  const [taken, status, address] = await adapter.batch<{ test_at: number | null; value: string }>([
    adapter
      .prepare(
        `INSERT INTO alert_status (monitor_id, test_at)
         SELECT ?, ? WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ?)
         ON CONFLICT (monitor_id) DO UPDATE SET test_at = excluded.test_at
         WHERE alert_status.test_at IS NULL OR alert_status.test_at <= ? OR alert_status.test_at > ?`,
      )
      // A last test in the future means the clock went back: it does not block.
      .bind(monitorId, now, monitorId, now - TEST_ALERT_INTERVAL_MS, now),
    adapter.prepare("SELECT test_at FROM alert_status WHERE monitor_id = ?").bind(monitorId),
    adapter.prepare("SELECT value FROM settings WHERE key = ?").bind(CANARY_URL_KEY),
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

  const content = testContent(row, now);
  if (destination.kind === "telegram") content.telegram = telegramTest(row, now, address?.results[0]?.value ?? null);
  const outcome = await sendToDestination(destination, content, {
    fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    connectMail: options.connectMail,
    timeoutMs: options.limits.timeoutMs,
    allowPrivateTargets: options.limits.allowPrivateTargets,
    telegramApi: options.telegramApi,
    signal: options.signal,
  });
  return outcome.ok ? { ok: true } : { ok: false, reason: "failed", error: outcome.error };
}

/** The test of the fallback email: the saved settings, one message, at most one every `TEST_ALERT_INTERVAL_MS`. */
export async function sendFallbackTest(
  adapter: DbAdapter,
  options: { limits: AlertLimits; now?: number; connectMail?: MailConnect; signal?: AbortSignal },
): Promise<TestAlertResult> {
  const now = options.now ?? Date.now();
  const read = async () => parseFallback((await adapter.prepare("SELECT value FROM settings WHERE key = ?").bind(FALLBACK_KEY).first<{ value: string }>())?.value);
  const stored = await read();
  const destination = fallbackDestination(stored);
  if (destination === null) return { ok: false, reason: "not_configured", error: "the fallback email is off" };
  if ("error" in destination) return { ok: false, reason: "invalid_settings", error: destination.error };
  const taken = await adapter
    .prepare(
      `UPDATE settings SET value = json_set(value, '$.test_at', ?1) WHERE key = ?2
       AND (json_extract(value, '$.test_at') IS NULL OR json_extract(value, '$.test_at') <= ?3 OR json_extract(value, '$.test_at') > ?1)`,
    )
    .bind(now, FALLBACK_KEY, now - TEST_ALERT_INTERVAL_MS)
    .run();
  if ((taken.meta.changes ?? 0) === 0) {
    const last = (await read())?.test_at ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((last + TEST_ALERT_INTERVAL_MS - now) / 1000));
    return { ok: false, reason: "rate_limited", error: "a test of the fallback email was sent moments ago", retryAfterSeconds };
  }
  const content = {
    subject: "Canary: test of the fallback email",
    text: `Test from Canary, ${utc(now)}. If a monitor's own alert channel fails, its alert arrives here.`,
    payload: { event: "test", at: now },
  };
  const outcome = await sendToDestination(destination, content, {
    fetch: (input, init) => fetch(input, init),
    connectMail: options.connectMail,
    timeoutMs: options.limits.timeoutMs,
    allowPrivateTargets: options.limits.allowPrivateTargets,
    signal: options.signal,
  });
  return outcome.ok ? { ok: true } : { ok: false, reason: "failed", error: outcome.error };
}

/** A monitor's last given-up delivery or failed reminder, as the admin API shows it. Never holds a secret. */
export interface AlertFailure {
  /** When the alerts were given up (epoch ms). */
  at: number;
  /** How many alerts were given up; 0 when it was a reminder that failed. */
  alerts: number;
  error: string;
  /** How many of them went out through the fallback email; missing when none did. */
  emailed?: number;
}

/** The last given-up delivery of each of `ids` that has one: one query. */
export async function readAlertFailures(adapter: DbAdapter, ids: readonly string[]): Promise<Map<string, AlertFailure>> {
  const failures = new Map<string, AlertFailure>();
  if (ids.length === 0) return failures;
  const query =
    ids.length === 1
      ? adapter
          .prepare("SELECT monitor_id, failed_at, failed_alerts, error, fallback FROM alert_status WHERE monitor_id = ? AND failed_at IS NOT NULL")
          .bind(ids[0])
      : adapter.prepare("SELECT monitor_id, failed_at, failed_alerts, error, fallback FROM alert_status WHERE failed_at IS NOT NULL");
  const wanted = new Set(ids);
  const rows = await query.all<{ monitor_id: string; failed_at: number; failed_alerts: number; error: string | null; fallback: string | null }>();
  for (const row of rows.results) {
    if (wanted.has(row.monitor_id)) {
      const { failed, left } = parseFallbackState(row.fallback);
      const emailed = failed === row.failed_at ? row.failed_alerts - (left?.length ?? 0) : 0;
      failures.set(row.monitor_id, { at: row.failed_at, alerts: row.failed_alerts, error: row.error ?? "", ...(emailed > 0 ? { emailed } : {}) });
    }
  }
  return failures;
}
