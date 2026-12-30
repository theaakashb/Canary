import type { DbAdapter, DbStatement } from "../db/types.ts";
import { HOUR_MS, type MonitorRecord, type MonitorState } from "../state/engine.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import { parseSyncIn } from "../sync/state.ts";
import { destinationOf, sendToDestination, type Destination } from "./channels.ts";
import { applyCopiedChannels, isEmail, runPool, type ChannelRow } from "./deliver.ts";
import { reminderContent } from "./format.ts";
import { lastHeard, telegramReminder } from "./telegram.ts";
import { CANARY_URL_KEY } from "../canary-url.ts";
import { MAX_ATTEMPTS, type AlertLimits } from "./limits.ts";
import type { MailConnect } from "./smtp.ts";
import { backupHold, darkAnnounced, holdDecision, standbyView, type StandbyMonitor } from "./standby.ts";

/*
 * Reminders: one message every `remind_hours` while a monitor stays down.
 *
 * `alert_status.claimed_at` is when the monitor's last message was claimed,
 * alert or reminder, so the interval counts from it and there is nothing else
 * to store. A reminder is claimed before it is sent, guarded on the value
 * read, and it is sent once: after a lost answer a second try could be a
 * second message, and the next reminder says the same. A failed one is
 * recorded as the monitor's last failure with 0 alerts, unless an alert that
 * was given up is on show there. Only a Telegram message refused for its look
 * is followed by its plain text at once, when a request is left: it is certain
 * that nothing arrived.
 *
 * Nothing is sent while an alert of the monitor still waits, so a reminder
 * never overtakes the first alert. A paused monitor, by hand or by a
 * maintenance window, has no state, so it has no reminders either. After the
 * pause an overdue one waits for the next result.
 */

export interface ReminderOptions {
  limits: AlertLimits;
  /** What the tick's alerts left of their cap. */
  maxSends: number;
  /** An alert's email failed for now, so no reminder goes by email in this tick. */
  mailStopped?: boolean;
  /** The tick's start, so the times between reminders do not drift. */
  now: number;
  fetch: FetchLike;
  connectMail?: MailConnect;
  signal?: AbortSignal;
  telegramApi?: string;
  log: (message: string) => void;
  copyOn: boolean;
  syncUrlSet: boolean;
}

export interface ReminderReport {
  sent: number;
  failed: number;
  /** Due, but left for the next tick. */
  deferred: number;
  /** Requests made. */
  subrequests: number;
}

/** A tick can start a little early; the interval is a matter of hours. */
const DUE_SLACK_MS = 10_000;
/** An alert's claim can be a minute later than its tick's start. One further ahead is from before the clock went back. */
const CLOCK_WENT_BACK_MS = 300_000;

type Row = StandbyMonitor &
  ChannelRow &
  Pick<MonitorRecord, "remind_hours" | "deadline_at" | "evaluated_at"> & {
    /** When it last went down; null when that event is no longer stored. */
    since: number | null;
    /** The text stored with that event. */
    reason: string | null;
    claimed_at: number | null;
    skipped: number | null;
    sent_state: MonitorState | null;
  };

/**
 * For a Canary with a backup that comes back after a gap: the backup may have
 * reminded meanwhile, so an interval that ran out in the gap starts again. A
 * shorter gap needs nothing: a backup waits a full interval first. Runs in the
 * tick's write batch, so a tick that fails leaves the gap for the next one.
 */
export function restartRemindersStatement(adapter: DbAdapter, gap: { from: number; to: number }): DbStatement {
  return adapter
    .prepare(
      `INSERT INTO alert_status (monitor_id, claimed_at)
       SELECT id, ? FROM monitors WHERE remind_hours * ${HOUR_MS} <= ? AND last_state = 'down'
       ON CONFLICT (monitor_id) DO UPDATE SET claimed_at = excluded.claimed_at`,
    )
    .bind(gap.to, gap.to - gap.from);
}

/** Whether `down` rests on a result or a missed push from after the last pause, not on the state from before it. */
function isFresh(row: Row, now: number): boolean {
  const full = row.own_at === null ? null : row.own_at + (row.interval_seconds + row.grace_seconds) * 1000;
  if (row.type === "pull") return full !== null && row.deadline_at === full && full > now;
  return row.deadline_at === null || row.deadline_at <= now || row.deadline_at === full;
}

/**
 * Since when this backup has been the one that alerts, so its first reminder
 * comes a full interval after the main Canary could last have sent one. Null
 * when it cannot know yet: after its own gap it waits for the main one's
 * push or deadline.
 */
function dutySince(main: Row | undefined, spellStart: number | null): number | null {
  if (main === undefined || main.type !== "push") return 0;
  if (main.paused) return main.evaluated_at ?? 0;
  if (main.state === "up" || (main.state === null && main.own_at !== null)) return null;
  return spellStart ?? 0;
}

/** Send the reminders that are due. Database errors are thrown; send errors are recorded. */
export async function sendReminders(adapter: DbAdapter, options: ReminderOptions): Promise<ReminderReport> {
  const { now, copyOn } = options;
  const report: ReminderReport = { sent: 0, failed: 0, deferred: 0, subrequests: 0 };
  const [monitorRows, statusRows, alertRows, standbyRows, syncRows, spellRows, urlRows] = await adapter.batch<Record<string, unknown>>([
    adapter.prepare(
      `SELECT m.id, m.name, m.type, m.paused, m.state, m.own_state, m.own_message, m.own_at, m.interval_seconds, m.grace_seconds,
              m.up_since, m.deadline_at, m.evaluated_at, m.remind_hours, m.copied_from, m.sync_alerts,
              m.notify_type, m.notify_service, m.notify_ntfy_token, m.notify_webhook_url, m.notify_telegram_bot_token,
              m.notify_telegram_chat_id, m.notify_telegram_thread_id, m.notify_telegram_silent,
              s.claimed_at, s.skipped, s.sent_state,
              CASE WHEN m.state = 'down' AND m.remind_hours IS NOT NULL THEN
                (SELECT created_at FROM events WHERE monitor_id = m.id AND to_state = 'down' ORDER BY created_at DESC LIMIT 1)
              END AS since,
              CASE WHEN m.state = 'down' AND m.remind_hours IS NOT NULL THEN
                (SELECT message FROM events WHERE monitor_id = m.id AND to_state = 'down' ORDER BY created_at DESC, id DESC LIMIT 1)
              END AS reason
       FROM monitors m LEFT JOIN alert_status s ON s.monitor_id = m.id`,
    ),
    adapter.prepare("SELECT monitor_id, attempts, tried_upto, sent_note FROM alert_status"),
    adapter.prepare("SELECT monitor_id, to_state FROM alerts WHERE sent_at IS NULL"),
    adapter.prepare("SELECT value FROM settings WHERE key = 'standby_for'"),
    adapter.prepare("SELECT value FROM settings WHERE key = 'sync_in'"),
    adapter.prepare(
      `SELECT created_at FROM events
       WHERE monitor_id = (SELECT value FROM settings WHERE key = 'standby_for')
         AND to_state <> 'up' AND (from_state IS NULL OR from_state = 'up')
       ORDER BY created_at DESC LIMIT 1`,
    ),
    adapter.prepare("SELECT value FROM settings WHERE key = ?").bind(CANARY_URL_KEY),
  ]);
  const canaryUrl = (urlRows?.results[0] as { value: string } | undefined)?.value ?? null;
  const monitors = new Map(((monitorRows?.results ?? []) as unknown as Row[]).map((row) => [row.id, { ...row }]));
  const states = new Map(
    ((statusRows?.results ?? []) as unknown as { monitor_id: string; attempts: number; tried_upto: number | null; sent_note: string | null }[]).map(
      (row) => [row.monitor_id, row],
    ),
  );
  const waiting = (alertRows?.results ?? []) as unknown as { monitor_id: string; to_state: MonitorState }[];
  const undelivered = new Set(waiting.map((row) => row.monitor_id));

  const standbyFor = (standbyRows?.results[0] as { value: string } | undefined)?.value ?? null;
  const view = standbyView(standbyFor, monitors, now);
  const main = view === null ? undefined : monitors.get(view.mainId);
  const sync = parseSyncIn((syncRows?.results[0] as { value: string } | undefined)?.value ?? null);
  const hold = backupHold({
    standbyFor,
    syncUrlSet: options.syncUrlSet,
    pendingConfirm: sync.pending_confirm !== null,
    confirmedAwaitingCopy: sync.confirmed_awaiting_copy !== null,
    copyOn,
    receivedCopy: sync.last_success_at !== null,
  });
  applyCopiedChannels(monitors.values(), copyOn, main);
  const mainDestination = main === undefined ? null : destinationOf(main);
  const announced =
    view !== null &&
    view.dark &&
    darkAnnounced(view, states, waiting, MAX_ATTEMPTS, mainDestination !== null && !("error" in mainDestination));
  const duty = dutySince(main, (spellRows?.results[0] as { created_at: number } | undefined)?.created_at ?? null);

  const due: { row: Row; hours: number; at: number; destination: Destination | { error: string } }[] = [];
  for (const row of monitors.values()) {
    if (row.state !== "down" || row.paused || row.remind_hours === null || undelivered.has(row.id)) continue;
    const destination = destinationOf(row);
    if (destination === null || !isFresh(row, now)) continue;
    let from = 0;
    if (view !== null && row.id !== view.mainId) {
      // The rule alerts follow, asked about a change made now: whatever this
      // backup told before, a main one that is back does the reminding.
      const decision = holdDecision({
        view,
        hold,
        monitor: row,
        rows: [{ id: 0, created_at: now, to_state: "down" }],
        open: false,
        sentState: null,
        aliveSince: null,
        now,
        darkAnnounced: announced,
      });
      if (!decision.send) continue;
      if (hold === (row.copied_from === null ? "main" : "copy")) {
        if (duty === null) continue;
        from = duty;
      }
    }
    for (const at of [row.claimed_at, row.since]) {
      if (at !== null && at <= now + CLOCK_WENT_BACK_MS) from = Math.max(from, at);
    }
    const at = from + row.remind_hours * HOUR_MS;
    if (at - DUE_SLACK_MS <= now) due.push({ row, hours: row.remind_hours, at, destination });
  }
  due.sort((a, b) => a.at - b.at || (a.row.id < b.row.id ? -1 : 1));
  let places = options.mailStopped ? 0 : options.limits.mailConnections;
  const chosen = due.filter((item) => !isEmail(item) || places-- > 0).slice(0, Math.max(0, options.maxSends));
  report.deferred = due.length - chosen.length;
  if (chosen.length === 0) return report;

  const claims = await adapter.batch(
    chosen.map(({ row, hours }) =>
      adapter
        .prepare(
          `INSERT INTO alert_status (monitor_id, claimed_at)
           SELECT id, ? FROM monitors WHERE id = ? AND state = 'down' AND paused = 0 AND remind_hours = ?
             AND NOT EXISTS (SELECT 1 FROM alerts WHERE monitor_id = monitors.id AND sent_at IS NULL)
           ON CONFLICT (monitor_id) DO UPDATE SET claimed_at = excluded.claimed_at
           WHERE alert_status.claimed_at IS ?`,
        )
        .bind(now, row.id, hours, row.claimed_at),
    ),
  );
  const claimed = chosen.filter((_, index) => (claims[index]?.meta.changes ?? 0) === 1);

  const finish: DbStatement[] = [];
  /** Requests left for a second, plain try. */
  let spare = options.maxSends - claimed.length;
  await runPool(claimed, options.limits.concurrency, async ({ row, hours, destination }) => {
    const skipped = row.skipped ?? 0;
    let error: string | null = null;
    if ("error" in destination) error = destination.error;
    else {
      const content = reminderContent(row, row.since, hours, now, skipped, view !== null);
      const outage = row.since === null ? null : { start: row.since, at: row.since, reason: row.reason, heard: lastHeard(row, row.since) };
      const sending = {
        fetch: options.fetch,
        connectMail: options.connectMail,
        timeoutMs: options.limits.timeoutMs,
        allowPrivateTargets: options.limits.allowPrivateTargets,
        telegramApi: options.telegramApi,
        signal: options.signal,
      };
      let outcome = await sendToDestination(
        destination,
        destination.kind === "telegram" ? { ...content, telegram: telegramReminder(row, outage, now, skipped, view !== null, canaryUrl) } : content,
        sending,
      );
      report.subrequests += outcome.subrequests;
      if (!outcome.ok && outcome.lookRefused && spare > 0) {
        spare -= 1;
        outcome = await sendToDestination(destination, content, sending);
        report.subrequests += outcome.subrequests;
      }
      if (!outcome.ok) error = outcome.error;
    }
    if (error !== null) {
      report.failed += 1;
      options.log(`reminder for monitor ${row.id} failed: ${error}`);
      finish.push(
        adapter
          .prepare(
            `UPDATE alert_status SET failed_at = ?, failed_alerts = 0, error = ?
             WHERE monitor_id = ? AND claimed_at = ? AND (failed_at IS NULL OR failed_alerts = 0)`,
          )
          .bind(now, error, row.id, now),
      );
      return;
    }
    report.sent += 1;
    // Only after a first alert that never arrived: this message told it.
    if (skipped > 0 || row.sent_state !== "down") {
      finish.push(
        adapter
          .prepare("UPDATE alert_status SET skipped = MAX(0, skipped - ?), sent_state = 'down' WHERE monitor_id = ? AND claimed_at = ?")
          .bind(skipped, row.id, now),
      );
    }
  });
  if (finish.length > 0) await adapter.batch(finish);
  return report;
}
