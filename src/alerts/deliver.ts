import type { DbAdapter, DbStatement } from "../db/types.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import type { MonitorRecord, MonitorState } from "../state/engine.ts";
import { destinationOf, sendToDestination, type Destination, type SendOutcome } from "./channels.ts";
import { alertContent, type AlertItem } from "./format.ts";
import {
  MAX_ALERTS_PER_SEND,
  MAX_ALERTS_READ,
  MAX_ATTEMPTS,
  RETRY_DELAYS_MS,
  type AlertLimits,
} from "./limits.ts";

/*
 * Alert delivery, after a tick's write batch has succeeded.
 *
 * The alerts table holds only alerts waiting to be sent. Each monitor's
 * alerts form a queue, oldest first; one request sends all of them that were
 * read (one Telegram message or one webhook call), so a flapping monitor
 * takes one send a tick and cannot starve the others. Queues are served by
 * their oldest alert, oldest first, at most `maxSends` a tick.
 *
 * Before a send, the queue's oldest alert is claimed: `attempts` goes up and
 * `next_attempt_at` moves ahead (`RETRY_DELAYS_MS`), guarded on the old
 * `attempts`. So two senders never send one queue at once, and a send whose
 * tick is cut off still counts. A delivered queue is deleted. A failed one
 * waits for its next attempt, or longer when the destination says so; after
 * `MAX_ATTEMPTS`, or at once when retrying cannot help, it is given up:
 * deleted, with the time, the number of alerts and the error kept in
 * `alert_status`.
 *
 * The guarantee is at least once. An alert is resent when a send reached the
 * destination but Canary did not learn it (a lost answer, a timeout, a tick
 * cut off, or a failed delete), at most `MAX_ATTEMPTS` sends in all. It is
 * lost only when given up, when the monitor's alerts are turned off or the
 * monitor is deleted before it is sent, or when it was never stored.
 *
 * Rows written on D1: 1 per claim, 1 per alert deleted, and, when a queue is
 * given up, 1 for its `alert_status` row (2 the first time); 1 more when a
 * destination asks for a longer wait than the claim gave.
 */

export interface DeliveryOptions {
  limits: AlertLimits;
  /** Sends allowed this time, when fewer than `limits.maxSends` (the tick's remaining subrequests). */
  maxSends?: number;
  /** Time used for due checks and claims. Defaults to the clock. */
  now?: number;
  fetch?: FetchLike;
  signal?: AbortSignal;
  telegramApi?: string;
  /** Where failures are reported. Never given a secret. */
  log?: (message: string) => void;
}

export interface DeliveryReport {
  /** Waiting alerts read. */
  waiting: number;
  /** Requests made, which is also the subrequests used. */
  subrequests: number;
  /** Queues sent successfully, and the alerts they held. */
  sent: number;
  delivered: number;
  /** Sends that failed and will be retried. */
  retrying: number;
  /** Queues given up, and the alerts they held. */
  gaveUp: number;
  dropped: number;
  /** Alerts deleted unsent because the monitor's alerts are now off. */
  disabled: number;
  /** Queues that were due but left for a later tick by the send cap. */
  deferred: number;
  /** Queues another sender had already claimed. */
  lostClaims: number;
}

interface WaitingRow {
  id: number;
  monitor_id: string;
  from_state: MonitorState | null;
  to_state: MonitorState;
  created_at: number;
  attempts: number;
  next_attempt_at: number;
  name: string;
  notify_type: MonitorRecord["notify_type"];
  notify_webhook_url: string | null;
  notify_telegram_bot_token: string | null;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: number;
}

interface Queue {
  monitorId: string;
  head: WaitingRow;
  rows: WaitingRow[];
  /** The newest alert read; deletes take every alert of the monitor up to it. */
  lastId: number;
}

function readQueues(rows: readonly WaitingRow[]): Queue[] {
  const queues = new Map<string, Queue>();
  for (const row of rows) {
    const queue = queues.get(row.monitor_id);
    if (queue) {
      queue.rows.push(row);
      queue.lastId = row.id;
    } else {
      queues.set(row.monitor_id, { monitorId: row.monitor_id, head: row, rows: [row], lastId: row.id });
    }
  }
  // Rows come in id order, so queues are already ordered by their oldest alert.
  return [...queues.values()];
}

function deleteQueue(adapter: DbAdapter, queue: Queue): DbStatement {
  // Every alert of the monitor up to the newest one read: ids only grow, so
  // an alert raised after the read is kept for the next send.
  return adapter.prepare("DELETE FROM alerts WHERE monitor_id = ? AND id <= ?").bind(queue.monitorId, queue.lastId);
}

function recordGiveUp(adapter: DbAdapter, queue: Queue, at: number, error: string): DbStatement {
  // Only while the monitor exists, so a monitor deleted meanwhile cannot fail the batch.
  return adapter
    .prepare(
      `INSERT INTO alert_status (monitor_id, failed_at, failed_alerts, error)
       SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ?)
       ON CONFLICT (monitor_id) DO UPDATE SET
         failed_at = excluded.failed_at, failed_alerts = excluded.failed_alerts, error = excluded.error`,
    )
    .bind(queue.monitorId, at, queue.rows.length, error, queue.monitorId);
}

/**
 * The start of the spell a recovery ends: the last change away from `up` (or
 * the first known state) at or before it, and the states the monitor was in
 * since then. Read through the events index.
 */
function spellStatement(adapter: DbAdapter, alert: WaitingRow): DbStatement {
  return adapter
    .prepare(
      `SELECT s.start AS start, GROUP_CONCAT(DISTINCT e.to_state) AS states
       FROM (SELECT MAX(created_at) AS start FROM events
             WHERE monitor_id = ? AND created_at <= ? AND (from_state IS NULL OR from_state = 'up') AND to_state <> 'up') s
       LEFT JOIN events e
         ON e.monitor_id = ? AND e.created_at >= s.start AND e.created_at <= ? AND e.to_state <> 'up'`,
    )
    .bind(alert.monitor_id, alert.created_at, alert.monitor_id, alert.created_at);
}

function isRecovery(row: WaitingRow): boolean {
  return row.to_state === "up" && row.from_state !== null;
}

async function runPool<T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runner = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner));
}

/** Send what is waiting. Database errors are thrown; send errors are handled and reported. */
export async function deliverAlerts(adapter: DbAdapter, options: DeliveryOptions): Promise<DeliveryReport> {
  const limits = options.limits;
  const now = options.now ?? Date.now();
  const log = options.log ?? ((message: string) => console.warn(message));
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const maxSends = Math.max(0, Math.min(limits.maxSends, options.maxSends ?? limits.maxSends));
  const report: DeliveryReport = {
    waiting: 0,
    subrequests: 0,
    sent: 0,
    delivered: 0,
    retrying: 0,
    gaveUp: 0,
    dropped: 0,
    disabled: 0,
    deferred: 0,
    lostClaims: 0,
  };

  const waiting = await adapter
    .prepare(
      `SELECT a.id, a.monitor_id, a.from_state, a.to_state, a.created_at, a.attempts, a.next_attempt_at,
              m.name, m.notify_type, m.notify_webhook_url, m.notify_telegram_bot_token,
              m.notify_telegram_chat_id, m.notify_telegram_thread_id, m.notify_telegram_silent
       FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY monitor_id ORDER BY id) AS place FROM alerts) a
       JOIN monitors m ON m.id = a.monitor_id
       WHERE a.place <= ?
       ORDER BY a.id
       LIMIT ?`,
    )
    .bind(MAX_ALERTS_PER_SEND, MAX_ALERTS_READ)
    .all<WaitingRow>();
  report.waiting = waiting.results.length;
  if (report.waiting === 0) return report;

  const finish: DbStatement[] = [];
  const giveUp = (queue: Queue, error: string): void => {
    finish.push(deleteQueue(adapter, queue), recordGiveUp(adapter, queue, now, error));
    report.gaveUp += 1;
    report.dropped += queue.rows.length;
    log(`alerts for monitor ${queue.monitorId} given up after ${queue.head.attempts} attempts: ${error}`);
  };

  const chosen: { queue: Queue; destination: Destination }[] = [];
  for (const queue of readQueues(waiting.results)) {
    const destination = destinationOf(queue.head);
    if (destination === null) {
      // Alerts were turned off after these were raised.
      finish.push(deleteQueue(adapter, queue));
      report.disabled += queue.rows.length;
      continue;
    }
    if (queue.head.next_attempt_at > now) continue;
    if ("error" in destination) {
      giveUp(queue, destination.error);
      continue;
    }
    if (queue.head.attempts >= MAX_ATTEMPTS) {
      // The last attempt was claimed but its tick never recorded the answer.
      giveUp(queue, `no answer recorded for attempt ${queue.head.attempts}`);
      continue;
    }
    if (chosen.length >= maxSends) {
      report.deferred += 1;
      continue;
    }
    chosen.push({ queue, destination });
  }

  // Claim the chosen queues, and read the spells their recoveries end, in one batch.
  const statements: DbStatement[] = [];
  for (const { queue } of chosen) {
    const head = queue.head;
    statements.push(
      adapter
        .prepare(
          "UPDATE alerts SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ? AND attempts = ? AND next_attempt_at <= ?",
        )
        .bind(now + RETRY_DELAYS_MS[Math.min(head.attempts, RETRY_DELAYS_MS.length - 1)], head.id, head.attempts, now),
    );
  }
  const recoveries = chosen.flatMap(({ queue }) => queue.rows.filter(isRecovery));
  for (const alert of recoveries) statements.push(spellStatement(adapter, alert));
  const results = statements.length > 0 ? await adapter.batch<Record<string, unknown>>(statements) : [];
  const spells = new Map<number, AlertItem["spell"]>();
  recoveries.forEach((alert, index) => {
    const row = results[chosen.length + index]?.results[0] as { start: number | null; states: string | null } | undefined;
    if (!row || row.start === null || row.start === undefined) return;
    const states = (row.states ?? "").split(",").filter((state): state is MonitorState => state === "down" || state === "degraded");
    spells.set(alert.id, { ms: alert.created_at - row.start, states: states.length > 0 ? states : ["down"] });
  });
  const claimed = chosen.filter((_, index) => {
    const won = (results[index]?.meta.changes ?? 0) === 1;
    if (!won) report.lostClaims += 1;
    return won;
  });

  const outcomes = new Map<Queue, SendOutcome>();
  await runPool(claimed, limits.concurrency, async ({ queue, destination }) => {
    const items: AlertItem[] = queue.rows.map((row) => ({
      id: row.id,
      from_state: row.from_state,
      to_state: row.to_state,
      created_at: row.created_at,
      spell: spells.get(row.id) ?? null,
    }));
    const content = alertContent({ id: queue.monitorId, name: queue.head.name }, items);
    const outcome = await sendToDestination(destination, content, {
      fetch: doFetch,
      timeoutMs: limits.timeoutMs,
      allowPrivateTargets: limits.allowPrivateTargets,
      telegramApi: options.telegramApi,
      signal: options.signal,
    });
    report.subrequests += outcome.subrequests;
    outcomes.set(queue, outcome);
  });

  for (const { queue } of claimed) {
    const outcome = outcomes.get(queue);
    if (!outcome) continue;
    const attempt = queue.head.attempts + 1;
    if (outcome.ok) {
      finish.push(deleteQueue(adapter, queue));
      report.sent += 1;
      report.delivered += queue.rows.length;
      continue;
    }
    if (outcome.permanent || attempt >= MAX_ATTEMPTS) {
      queue.head.attempts = attempt;
      giveUp(queue, outcome.error);
      continue;
    }
    report.retrying += 1;
    log(`alerts for monitor ${queue.monitorId} failed on attempt ${attempt} of ${MAX_ATTEMPTS}: ${outcome.error}`);
    const claimedUntil = now + RETRY_DELAYS_MS[Math.min(queue.head.attempts, RETRY_DELAYS_MS.length - 1)];
    if (outcome.retryAfterMs !== undefined && now + outcome.retryAfterMs > claimedUntil) {
      finish.push(
        adapter
          .prepare("UPDATE alerts SET next_attempt_at = ? WHERE id = ? AND attempts = ?")
          .bind(now + outcome.retryAfterMs, queue.head.id, attempt),
      );
    }
  }

  if (finish.length > 0) await adapter.batch(finish);
  return report;
}
