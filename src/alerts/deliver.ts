import type { DbAdapter, DbStatement } from "../db/types.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import type { MonitorRecord, MonitorState } from "../state/engine.ts";
import { destinationOf, sendToDestination, type Destination, type SendOutcome } from "./channels.ts";
import { alertContent, type AlertItem } from "./format.ts";
import { MAX_ATTEMPTS, MAX_WAITING_PER_MONITOR, RETRY_DELAYS_MS, RETRY_SHARE, type AlertLimits } from "./limits.ts";

/*
 * Alert delivery, after a tick's write batch has succeeded.
 *
 * `alerts` holds the alerts waiting to be sent (`sent_at` null; rows with
 * `sent_at` set are never sent and retention deletes them). Each monitor's
 * waiting alerts form a queue in id order, and one request carries the whole
 * queue: one Telegram message or one webhook call. A monitor keeps at most
 * `MAX_WAITING_PER_MONITOR` waiting alerts, the newest: older ones are
 * deleted and counted in `alert_status.skipped`, and the message that finally
 * arrives says how many earlier changes it could not deliver. So a runaway
 * monitor with a dead destination keeps a bounded backlog, and the user
 * always learns the newest state.
 *
 * Per-monitor delivery state lives in `alert_status`: `attempts` and
 * `next_attempt_at` for the current batch, and `tried_upto`, the newest alert
 * id in that batch's first attempt. The batch is the alerts up to
 * `tried_upto`; once they are gone (delivered or given up) the state is fresh
 * again. Before a send the state is claimed, guarded on the values read, so
 * two senders never send one queue at once and a send whose tick is cut off
 * still counts. After `MAX_ATTEMPTS` failed sends, or at once when retrying
 * cannot help, only the batch is given up: alerts raised after its first
 * attempt stay and get retries of their own.
 *
 * Order of sends: due queues on a destination with no failing queue that
 * have not been tried yet go first, oldest first; retries, and queues on a
 * destination that is failing for another monitor, get the rest, at least
 * `RETRY_SHARE` when they are due, and at most one per destination a tick.
 * When a send to a destination succeeds, the other failing queues on it are
 * made fresh, so a recovered destination is caught up at full speed.
 *
 * The guarantee is at least once for the newest alerts of each monitor. An
 * alert is resent when a send reached the destination but Canary did not
 * learn it (a lost answer, a timeout, a tick cut off, or a failed write), at
 * most `MAX_ATTEMPTS` sends for each batch. It is not delivered when its
 * batch is given up, when more than `MAX_WAITING_PER_MONITOR` newer alerts of
 * its monitor wait behind it, when the monitor's alerts are turned off or the
 * monitor is deleted, or when it was never stored; the first two are counted
 * in the next message.
 *
 * Rows written on D1, beyond each alert's insert and delete: for one monitor
 * at most 2 a tick, 1 to claim and 1 for everything else (a longer wait, a
 * give-up, the skipped count, a reset), 1 more the first time a monitor gets
 * its `alert_status` row.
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
  /** Waiting alerts read (at most `MAX_WAITING_PER_MONITOR` per monitor). */
  waiting: number;
  /** Requests made, which is also the subrequests used. */
  subrequests: number;
  /** Queues sent successfully, and the alerts they held. */
  sent: number;
  delivered: number;
  /** Sends that failed and will be retried. */
  retrying: number;
  /** Batches given up. */
  gaveUp: number;
  /** Alerts deleted unsent because the monitor's alerts are now off. */
  disabled: number;
  /** Older alerts deleted to keep a monitor's backlog bounded. */
  compacted: number;
  /** Queues that were due but left for a later tick. */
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
  /** The monitor's waiting alerts in all, also those not read. */
  waiting: number;
  name: string;
  notify_type: MonitorRecord["notify_type"];
  notify_webhook_url: string | null;
  notify_telegram_bot_token: string | null;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: number;
  s_attempts: number | null;
  s_next: number | null;
  s_tried: number | null;
  s_skipped: number | null;
}

interface Queue {
  monitorId: string;
  /** The oldest alert read. */
  head: WaitingRow;
  rows: WaitingRow[];
  /** The newest alert read; a delivery deletes every waiting alert of the monitor up to it. */
  lastId: number;
  /** Older waiting alerts not read, deleted and counted as skipped in this tick. */
  older: number;
  destination: Destination | { error: string } | null;
  key: string;
  /** Whether the current batch is done, so the next send starts a new one. */
  fresh: boolean;
  attempts: number;
}

function destinationKey(destination: Destination | { error: string } | null): string {
  if (destination === null || "error" in destination) return "";
  return destination.kind === "telegram"
    ? JSON.stringify(["telegram", destination.token, destination.chatId, destination.threadId])
    : JSON.stringify(["webhook", destination.url]);
}

function readQueues(rows: readonly WaitingRow[]): Queue[] {
  const queues = new Map<string, Queue>();
  for (const row of rows) {
    const queue = queues.get(row.monitor_id);
    if (queue) {
      queue.rows.push(row);
      queue.lastId = row.id;
      continue;
    }
    const destination = destinationOf(row);
    const tried = row.s_tried;
    const fresh = tried === null || row.id > tried;
    queues.set(row.monitor_id, {
      monitorId: row.monitor_id,
      head: row,
      rows: [row],
      lastId: row.id,
      older: Math.max(0, row.waiting - MAX_WAITING_PER_MONITOR),
      destination,
      key: destinationKey(destination),
      fresh,
      attempts: fresh ? 0 : (row.s_attempts ?? 0),
    });
  }
  // Rows come in id order, so queues are ordered by their oldest alert read.
  return [...queues.values()];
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

/** What the result batch does for one monitor. */
interface Finish {
  queue: Queue;
  /** Delete waiting alerts up to this id and count them as skipped (0: none). */
  dropTo: number;
  /** Delete waiting alerts up to this id as delivered, and clear the skipped count. */
  deliveredTo: number;
  /** Not before this time (a destination's `Retry-After`). */
  notBefore: number;
  /** The batch was given up: record it. */
  giveUp: { error: string; alerts: number } | null;
  /** Make the batch fresh (its destination recovered for another monitor). */
  reset: boolean;
}

function finishStatements(adapter: DbAdapter, finish: Finish, now: number): DbStatement[] {
  const { queue } = finish;
  const id = queue.monitorId;
  const delivered = finish.deliveredTo > 0;
  const upTo = Math.max(finish.dropTo, finish.deliveredTo);
  // The skipped count is taken from the rows it deletes, in the same batch,
  // so two senders compacting the same queue cannot count a row twice.
  const counted = delivered ? 0 : finish.dropTo;
  const statements: DbStatement[] = [];
  const changesState =
    finish.giveUp !== null ||
    finish.reset ||
    finish.notBefore > 0 ||
    finish.dropTo > 0 ||
    (delivered && (queue.head.s_skipped ?? 0) > 0);
  if (changesState) statements.push(
    adapter
      .prepare(
        `INSERT INTO alert_status (monitor_id, skipped, next_attempt_at, failed_at, failed_alerts, error)
         SELECT ?, (SELECT COUNT(*) FROM alerts WHERE monitor_id = ? AND sent_at IS NULL AND id <= ?), ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ?)
         ON CONFLICT (monitor_id) DO UPDATE SET
           skipped = CASE WHEN ? THEN 0 ELSE alert_status.skipped + excluded.skipped END,
           next_attempt_at = MAX(alert_status.next_attempt_at, excluded.next_attempt_at),
           failed_at = COALESCE(excluded.failed_at, alert_status.failed_at),
           failed_alerts = CASE WHEN excluded.failed_at IS NULL THEN alert_status.failed_alerts ELSE excluded.failed_alerts END,
           error = COALESCE(excluded.error, alert_status.error),
           tried_upto = CASE WHEN ? THEN NULL ELSE alert_status.tried_upto END`,
      )
      .bind(
        id,
        id,
        counted,
        finish.notBefore,
        finish.giveUp ? now : null,
        finish.giveUp?.alerts ?? 0,
        finish.giveUp?.error ?? null,
        id,
        delivered ? 1 : 0,
        finish.reset ? 1 : 0,
      ),
  );
  if (upTo > 0) {
    // Ids only grow, so an alert raised after the read is never deleted here.
    statements.push(
      adapter.prepare("DELETE FROM alerts WHERE monitor_id = ? AND sent_at IS NULL AND id <= ?").bind(id, upTo),
    );
  }
  return statements;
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
    disabled: 0,
    compacted: 0,
    deferred: 0,
    lostClaims: 0,
  };

  // The newest alerts of each monitor, with its delivery state. Compaction
  // keeps the table at about `MAX_WAITING_PER_MONITOR` rows per monitor, so
  // the scan stays small.
  const waiting = await adapter
    .prepare(
      `SELECT w.id, w.monitor_id, w.from_state, w.to_state, w.created_at, w.waiting,
              m.name, m.notify_type, m.notify_webhook_url, m.notify_telegram_bot_token,
              m.notify_telegram_chat_id, m.notify_telegram_thread_id, m.notify_telegram_silent,
              s.attempts AS s_attempts, s.next_attempt_at AS s_next, s.tried_upto AS s_tried, s.skipped AS s_skipped
       FROM (SELECT id, monitor_id, from_state, to_state, created_at,
                    ROW_NUMBER() OVER (PARTITION BY monitor_id ORDER BY id DESC) AS place,
                    COUNT(*) OVER (PARTITION BY monitor_id) AS waiting
             FROM alerts WHERE sent_at IS NULL) w
       JOIN monitors m ON m.id = w.monitor_id
       LEFT JOIN alert_status s ON s.monitor_id = w.monitor_id
       WHERE w.place <= ?
       ORDER BY w.id`,
    )
    .bind(MAX_WAITING_PER_MONITOR)
    .all<WaitingRow>();
  report.waiting = waiting.results.length;
  if (report.waiting === 0) return report;

  const queues = readQueues(waiting.results);
  const finishes = new Map<Queue, Finish>();
  const finishOf = (queue: Queue): Finish => {
    let finish = finishes.get(queue);
    if (!finish) {
      finish = { queue, dropTo: 0, deliveredTo: 0, notBefore: 0, giveUp: null, reset: false };
      finishes.set(queue, finish);
    }
    return finish;
  };
  const giveUp = (queue: Queue, error: string): void => {
    // The batch: everything read for a queue never claimed, else up to its first attempt.
    const tried = queue.fresh ? queue.lastId : (queue.head.s_tried ?? queue.lastId);
    const finish = finishOf(queue);
    finish.dropTo = Math.max(finish.dropTo, tried);
    finish.giveUp = { error, alerts: queue.rows.filter((row) => row.id <= tried).length + queue.older };
    report.gaveUp += 1;
    log(`alerts for monitor ${queue.monitorId} given up after ${queue.attempts} attempts: ${error}`);
  };

  // Destinations with a queue whose batch has failed.
  const failing = new Set<string>();
  for (const queue of queues) if (!queue.fresh && queue.attempts > 0) failing.add(queue.key);

  const first: Queue[] = [];
  const retries: Queue[] = [];
  const retryKeys = new Set<string>();
  for (const queue of queues) {
    if (queue.older > 0) {
      finishOf(queue).dropTo = queue.head.id - 1;
      report.compacted += queue.older;
    }
    if (queue.destination === null) {
      // Alerts were turned off after these were raised.
      finishOf(queue).deliveredTo = queue.lastId;
      report.disabled += queue.rows.length + queue.older;
      continue;
    }
    if (!queue.fresh && (queue.head.s_next ?? 0) > now) continue;
    if ("error" in queue.destination) {
      giveUp(queue, queue.destination.error);
      continue;
    }
    if (!queue.fresh && queue.attempts >= MAX_ATTEMPTS) {
      // The last attempt was claimed but its tick never recorded the answer.
      giveUp(queue, `no answer recorded for attempt ${queue.attempts}`);
      continue;
    }
    if (queue.fresh && !failing.has(queue.key)) first.push(queue);
    else if (!retryKeys.has(queue.key)) {
      retryKeys.add(queue.key);
      retries.push(queue);
    } else report.deferred += 1;
  }
  // First attempts first, but retries keep a small share when they are due.
  const retrySlots = Math.min(retries.length, RETRY_SHARE, maxSends);
  const firstTaken = first.slice(0, maxSends - retrySlots);
  const retriesTaken = retries.slice(0, maxSends - firstTaken.length);
  const chosen = [...firstTaken, ...first.slice(firstTaken.length, maxSends - retriesTaken.length), ...retriesTaken];
  const chosenSet = new Set(chosen);
  report.deferred += first.length + retries.length - chosenSet.size;

  // Claim the chosen queues, and read the spells their recoveries end, in one batch.
  const statements: DbStatement[] = [];
  for (const queue of chosen) {
    const attempts = queue.fresh ? 1 : queue.attempts + 1;
    const tried = queue.fresh ? queue.lastId : (queue.head.s_tried ?? queue.lastId);
    const hold = now + RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
    statements.push(
      adapter
        .prepare(
          `INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto)
           SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ?)
           ON CONFLICT (monitor_id) DO UPDATE SET
             attempts = excluded.attempts, next_attempt_at = excluded.next_attempt_at, tried_upto = excluded.tried_upto
           WHERE alert_status.attempts IS ? AND alert_status.tried_upto IS ? AND (? OR alert_status.next_attempt_at <= ?)`,
        )
        .bind(
          queue.monitorId,
          attempts,
          hold,
          tried,
          queue.monitorId,
          queue.head.s_attempts ?? 0,
          queue.head.s_tried,
          queue.fresh ? 1 : 0,
          now,
        ),
    );
  }
  const recoveries = chosen.flatMap((queue) => queue.rows.filter(isRecovery));
  for (const alert of recoveries) statements.push(spellStatement(adapter, alert));
  const results = statements.length > 0 ? await adapter.batch<Record<string, unknown>>(statements) : [];
  const spells = new Map<number, AlertItem["spell"]>();
  recoveries.forEach((alert, index) => {
    const row = results[chosen.length + index]?.results[0] as { start: number | null; states: string | null } | undefined;
    if (!row || row.start === null || row.start === undefined) return;
    const states = (row.states ?? "").split(",").filter((state): state is MonitorState => state === "down" || state === "degraded");
    spells.set(alert.id, { ms: alert.created_at - row.start, states: states.length > 0 ? states : ["down"] });
  });
  const claimed = chosen.filter((queue, index) => {
    const won = (results[index]?.meta.changes ?? 0) === 1;
    if (!won) {
      report.lostClaims += 1;
      // Another sender has this queue: leave its rows and state to it.
      finishes.delete(queue);
    }
    return won;
  });

  const outcomes = new Map<Queue, SendOutcome>();
  await runPool(claimed, limits.concurrency, async (queue) => {
    const items: AlertItem[] = queue.rows.map((row) => ({
      id: row.id,
      from_state: row.from_state,
      to_state: row.to_state,
      created_at: row.created_at,
      spell: spells.get(row.id) ?? null,
    }));
    const skipped = (queue.head.s_skipped ?? 0) + queue.older;
    const content = alertContent({ id: queue.monitorId, name: queue.head.name }, items, skipped);
    const outcome = await sendToDestination(queue.destination as Destination, content, {
      fetch: doFetch,
      timeoutMs: limits.timeoutMs,
      allowPrivateTargets: limits.allowPrivateTargets,
      telegramApi: options.telegramApi,
      signal: options.signal,
    });
    report.subrequests += outcome.subrequests;
    outcomes.set(queue, outcome);
  });

  const recovered = new Set<string>();
  for (const queue of claimed) {
    const outcome = outcomes.get(queue);
    if (!outcome) continue;
    const attempt = queue.fresh ? 1 : queue.attempts + 1;
    if (outcome.ok) {
      finishOf(queue).deliveredTo = queue.lastId;
      report.sent += 1;
      report.delivered += queue.rows.length;
      recovered.add(queue.key);
      continue;
    }
    if (outcome.permanent || attempt >= MAX_ATTEMPTS) {
      queue.attempts = attempt;
      giveUp(queue, outcome.error);
      continue;
    }
    report.retrying += 1;
    log(`alerts for monitor ${queue.monitorId} failed on attempt ${attempt} of ${MAX_ATTEMPTS}: ${outcome.error}`);
    const hold = now + RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
    if (outcome.retryAfterMs !== undefined && now + outcome.retryAfterMs > hold) {
      finishOf(queue).notBefore = now + outcome.retryAfterMs;
    }
  }
  // A destination that answered again: its other failing queues start afresh.
  for (const queue of queues) {
    if (!chosenSet.has(queue) && !queue.fresh && recovered.has(queue.key)) finishOf(queue).reset = true;
  }

  const finish: DbStatement[] = [];
  for (const entry of finishes.values()) finish.push(...finishStatements(adapter, entry, now));
  if (finish.length > 0) await adapter.batch(finish);
  return report;
}
