import type { DbAdapter, DbResult, DbStatement } from "../db/types.ts";
import { HOME_NO_RESULT, type FetchLike } from "../scheduler/http-check.ts";
import type { MonitorRecord, MonitorState } from "../state/engine.ts";
import { channelOf, destinationOf, sendToDestination, type Channel, type Destination, type SendOutcome } from "./channels.ts";
import { FALLBACK_KEY, fallbackContent, fallbackDestination, parseFallback, parseFallbackState, sameMailbox, type FallbackState } from "./fallback.ts";
import { alertContent, type AlertItem, type TelegramMessage } from "./format.ts";
import { lastHeard, reasonText, telegramAlert, telegramOver, toldMessage, type Outage } from "./telegram.ts";
import { pendingDegradedStatement } from "./heartbeat.ts";
import {
  CLOCK_WENT_BACK_MS,
  FALLBACK_MAX_AGE_MS,
  MAX_ATTEMPTS,
  MAX_RETRY_AFTER_MS,
  MAX_WAITING_PER_MONITOR,
  RETRY_DELAYS_MS,
  RETRY_SHARE,
  SENDING_LIMIT_MS,
  type AlertLimits,
} from "./limits.ts";
import {
  backupHold,
  darkAnnounced,
  holdDecision,
  mainNote,
  type HoldDecision,
  standbyView,
  type NoteKind,
  type StandbyMonitor,
} from "./standby.ts";
import type { MailConnect } from "./smtp.ts";
import { parseSyncIn } from "../sync/state.ts";
import { copiedAlertsEnabled } from "../sync/active.ts";
import { CANARY_URL_KEY } from "../canary-url.ts";

/*
 * Alert delivery, after a tick's write batch has succeeded.
 *
 * `alerts` holds the alerts waiting to be sent (`sent_at` null). Each
 * monitor's waiting alerts form a queue in id order, and one request carries
 * the newest `MAX_WAITING_PER_MONITOR` of them: one message or one webhook
 * call. Older ones are trimmed: deleted and counted in
 * `alert_status.skipped`, which the next message reports. Trimming changes
 * nothing else.
 *
 * Each monitor's delivery state is explicit, in `alert_status`: a batch is
 * open while `tried_upto` is set (the newest alert of its first send), with
 * `attempts` and `next_attempt_at`, and `dest`, a digest of the destination it
 * is being sent to. A batch ends only when a send is delivered or the batch
 * is given up (after `MAX_ATTEMPTS` sends, or at once when retrying cannot
 * help); only then do `attempts` and `tried_upto` go back. Alerts raised
 * while a batch is open go along in its sends, and stay when it is given up.
 * Before a send the state is claimed, guarded on the values read, so two
 * senders never send one queue at once and a send whose tick is cut off
 * still counts.
 *
 * A batch is due when its wait has ended, or earlier in three documented
 * cases that bring the wait forward and keep the count: a send to the same
 * destination succeeded for another monitor (`next_attempt_at` set to 0), the
 * monitor's destination changed, or the wait is longer than any wait Canary
 * sets (the clock went back).
 *
 * Order of sends: due monitors with no open batch, or a batch on a
 * destination that is not failing, go first, oldest alert first. The rest,
 * on a destination where some batch is waiting after a failure, get at most
 * one send per destination a tick (an untried queue before a retry, for
 * email the one ready longest), at least `RETRY_SHARE` sends when they are
 * due, and any the first group leaves.
 *
 * Emails go in waves of at most `mailConnections`, the first one together
 * with all other channels, and each wave is claimed right before it is sent.
 * One place in the first wave is kept for a due retry. After an email that
 * failed for now no further wave is sent, because a silent server's
 * connection can stay open until the tick ends. Emails beyond the first wave
 * only take sends that nothing else needs.
 *
 * Backup mode (`standby_for`, see `standby.ts`) holds queues before any of
 * this: a held queue is not claimed, so it uses no attempt, no send and no
 * row; the alerts the main Canary reported are deleted without a count. A
 * message from the backup records what it told (`sent_state`, `sent_note`).
 *
 * Telegram gets its own look (`telegram.ts`) on a batch's first send, unless
 * another batch to the same destination has failed and is still open, or this
 * tick saw it refuse the look. Every other send is the
 * plain text, so a look Telegram does not take costs one attempt and never the
 * alert. The message that told an outage is kept in `telegram_message`; the
 * recovery answers it and then asks for it to be changed (`edits`).
 *
 * The fallback email (`fallback.ts`) goes after all of these sends, with what
 * they left of the tick's cap. A monitor's batch gets one when it has failed
 * twice, when it has failed and its next try was due but another monitor had
 * the turn on a destination that still fails, or when it is given up. Nothing
 * the email does changes the batch. The claim of
 * the failed send covers its email too: the queue's result is written after
 * the email, so a tick cut off in between repeats both and loses neither. An
 * alert given up while its email is still owed stays, with `sent_at` set to
 * when it was given up; its email is then claimed by itself.
 */

export interface DeliveryOptions {
  limits: AlertLimits;
  /** Sends allowed this time, when fewer than `limits.maxSends` (the tick's remaining subrequests). */
  maxSends?: number;
  /** Time used for due checks and claims. Defaults to the clock. */
  now?: number;
  fetch?: FetchLike;
  connectMail?: MailConnect;
  signal?: AbortSignal;
  telegramApi?: string;
  /** Where failures are reported. Never given a secret. */
  log?: (message: string) => void;
  /**
   * Whether a give-up marks the self-heartbeat's degraded state pending, in
   * the same `batch()` as the give-up (true when a heartbeat URL is set).
   */
  recordDegraded?: boolean;
  /** Whether the settings copy is on here (valid SYNC_TOKEN and no SYNC_URL). */
  copyOn?: boolean;
  /** Whether SYNC_URL is set on this Canary, so it is a main and holds nothing. */
  syncUrlSet?: boolean;
}

/** The Telegram message that told an outage which is now over, and what it should say. */
export interface TelegramEdit {
  monitorId: string;
  destination: Extract<Destination, { kind: "telegram" }>;
  messageId: number;
  message: TelegramMessage;
}

export interface DeliveryReport {
  /** Waiting alerts read. */
  waiting: number;
  /** Requests made, which is also the subrequests used. */
  subrequests: number;
  /** Queues sent successfully, and the alerts they held. */
  sent: number;
  delivered: number;
  /** Monitors whose delivered message ended with `down`, in the order sent. */
  toldDown: string[];
  /** Messages to change after everything else, each tried once at most. Holds bot tokens: never log it. */
  edits: TelegramEdit[];
  /** Sends that failed and will be retried. */
  retrying: number;
  /** Batches given up. */
  gaveUp: number;
  /** Fallback emails that arrived. */
  emailed: number;
  /** Alerts deleted unsent because the monitor's alerts are now off. */
  disabled: number;
  /** Older alerts trimmed to keep a monitor's backlog bounded. */
  compacted: number;
  /** Queues that were due but left for a later tick. */
  deferred: number;
  /** An email failed for now, so no further connection to a mail server may be opened in this tick. */
  mailStopped: boolean;
  /** Queues another sender had already claimed. */
  lostClaims: number;
  /** Backup mode: queues held this tick, alerts deleted because the main Canary reported them, and queues waiting in the dark. */
  held: number;
  heldDropped: number;
  heldDark: number;
  /**
   * Alerts cannot be delivered now: a send failed and its batch still waits
   * for a retry, or a batch was given up this tick. For the self-heartbeat,
   * whose hour of `degraded` after a give-up is tracked in `heartbeat.ts`.
   */
  trouble: boolean;
}

interface AlertRow {
  id: number;
  monitor_id: string;
  from_state: MonitorState | null;
  to_state: MonitorState;
  created_at: number;
  sent_at: number | null;
}

/** The monitor columns that decide where its messages go. */
export type ChannelRow = Pick<StandbyMonitor, "copied_from"> &
  Pick<
    MonitorRecord,
    | "name"
    | "notify_type"
    | "notify_service"
    | "notify_ntfy_token"
    | "notify_webhook_url"
    | "notify_telegram_bot_token"
    | "notify_telegram_chat_id"
    | "notify_telegram_thread_id"
    | "notify_telegram_silent"
    | "sync_alerts"
  >;

type MonitorRow = StandbyMonitor & ChannelRow;

interface StateRow {
  monitor_id: string;
  attempts: number;
  next_attempt_at: number;
  tried_upto: number | null;
  dest: string | null;
  claimed_at: number | null;
  skipped: number;
  /** The last state delivered for the monitor, and which note came with that message (migration 0008). */
  sent_state: MonitorState | null;
  sent_note: string | null;
  /** See `ToldMessage` (migration 0023). */
  telegram_message: string | null;
  /** See `FallbackState` (migration 0024). */
  fallback: string | null;
}

/** One fallback email: what it tells about one monitor. */
interface FallbackMail {
  monitor: MonitorRow;
  /** The queue whose send failed in this tick; null when only alerts given up earlier are left to tell. */
  queue: Queue | null;
  /** The alerts it carries, oldest first. */
  rows: AlertRow[];
  /** Those of them that were given up in an earlier tick. */
  owed: AlertRow[];
  /** Which channel failed and why, and whether it has stopped trying. */
  via: Channel;
  error: string | undefined;
  over: boolean;
  state: FallbackState;
  /** The queue's own claim does not cover it, so it needs one. */
  claim: boolean;
}

interface Queue {
  monitor: MonitorRow;
  /** The alerts sent: the newest `MAX_WAITING_PER_MONITOR`. */
  rows: AlertRow[];
  lastId: number;
  /** Older alerts trimmed this tick: deleted up to `trimTo` and counted. */
  older: number;
  trimTo: number;
  destination: Destination | { error: string } | null;
  key: string;
  digest: string;
  state: StateRow | null;
  /** Whether a batch is open. */
  open: boolean;
  attempts: number;
}

/**
 * How long a claim may still be sending: longer than a tick's sends and its
 * result write on either target (30 s and 40 s of timeouts), and shorter than
 * the shortest hold, so a batch that may still be in flight is never brought
 * forward for another sender.
 */
const SEND_WINDOW_MS = 50_000;

/** Longer than any wait Canary sets: a claim hold, a backoff step or a capped `Retry-After`. */
const LONGEST_WAIT_MS = Math.max(MAX_RETRY_AFTER_MS, ...RETRY_DELAYS_MS);

function destinationKey(destination: Destination | { error: string } | null): string {
  if (destination === null || "error" in destination) return "";
  return destination.kind === "telegram"
    ? JSON.stringify(["telegram", destination.token, destination.chatId, destination.threadId])
    : JSON.stringify([destination.kind, destination.url, ...("token" in destination && destination.token !== null ? [destination.token] : [])]);
}

/**
 * A short, synchronous digest of a destination (two 32-bit FNV-1a lanes):
 * enough to notice that a monitor's destination changed. A collision would
 * only let a new destination inherit the old one's wait.
 */
function digestOf(key: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x01000193 + 2) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/**
 * The start of the spell a recovery ends: the last change away from `up` (or
 * the first known state) at or before it, and the states the monitor was in
 * since then. Read through the events index.
 */
function spellStatement(adapter: DbAdapter, alert: AlertRow): DbStatement {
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

/**
 * What a Telegram message says about its newest alert: when the monitor
 * stopped being up, and the change with its text. For a recovery that is the
 * last change to `down` before it, or to `degraded` when it never was down.
 */
function outageStatement(adapter: DbAdapter, alert: AlertRow): DbStatement {
  return adapter
    .prepare(
      `SELECT s.start AS start, e.created_at AS at, e.message AS reason
       FROM (SELECT MAX(created_at) AS start FROM events
             WHERE monitor_id = ? AND created_at <= ? AND (from_state IS NULL OR from_state = 'up') AND to_state <> 'up') s
       JOIN events e
         ON e.monitor_id = ? AND e.created_at >= s.start AND e.created_at <= ? AND e.to_state <> 'up'
       ORDER BY e.to_state = ? DESC, e.created_at DESC, e.id DESC LIMIT 1`,
    )
    .bind(alert.monitor_id, alert.created_at, alert.monitor_id, alert.created_at, alert.to_state === "up" ? "down" : alert.to_state);
}

function isRecovery(row: AlertRow): boolean {
  return row.to_state === "up" && row.from_state !== null;
}

export async function runPool<T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<void>): Promise<void> {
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

/**
 * Emails beyond the connections they can have at once go last, so that they
 * only take sends no other alert needs. `ready` counts what is before them.
 */
function emailsLast(items: readonly Queue[], connections: number): { ordered: Queue[]; ready: number; emails: number } {
  const ready: Queue[] = [];
  const last: Queue[] = [];
  let emails = 0;
  for (const item of items) {
    const email = isEmail(item);
    if (email && emails >= connections) last.push(item);
    else ready.push(item);
    if (email && emails < connections) emails += 1;
  }
  return { ordered: [...ready, ...last], ready: ready.length, emails };
}

export function isEmail(item: { destination: Destination | { error: string } | null }): boolean {
  return item.destination !== null && "kind" in item.destination && item.destination.kind === "email";
}

/** What the result batch does for one monitor. */
interface Finish {
  queue: Queue;
  /** Delete waiting alerts up to this id and count them as skipped (0: none). */
  dropTo: number;
  /** End the batch: delivered (every alert sent is deleted, the count told) or given up. */
  end: "delivered" | "given_up" | null;
  /** Not before this time (a destination's `Retry-After`). */
  notBefore: number;
  giveUp: { error: string; alerts: number } | null;
  /** Bring the batch's next attempt forward: its destination answered for another monitor. */
  bringForward: boolean;
  /** Set when a send was delivered: the newest state it told, and the note that came with it. */
  sentState: MonitorState | null;
  sentNote: string | null;
  /** What `telegram_message` holds once this send is delivered. */
  telegramMessage: string | null;
  /** The new `alert_status.fallback`; null leaves it as it is. */
  fallback: string | null;
  /** Given up with its email still owed: the alerts from this id on are kept for it. */
  oweFrom: number | null;
}

function finishStatements(adapter: DbAdapter, finish: Finish, now: number, recordDegraded: boolean): DbStatement[] {
  const { queue } = finish;
  const id = queue.monitor.id;
  const delivered = finish.end === "delivered";
  const ended = finish.end !== null;
  const upTo = Math.max(finish.dropTo, delivered ? queue.lastId : 0);
  const statements: DbStatement[] = [];
  const changesState =
    ended || finish.bringForward || finish.notBefore > 0 || finish.dropTo > 0 || finish.fallback !== null;
  if (changesState) {
    statements.push(
      adapter
        .prepare(
          // The skipped count is taken from the rows deleted in the same batch.
          `INSERT INTO alert_status (monitor_id, skipped, failed_at, failed_alerts, error, sent_state, sent_note, telegram_message, fallback)
           SELECT ?, (SELECT COUNT(*) FROM alerts WHERE monitor_id = ? AND sent_at IS NULL AND id <= ?), ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ?)
           ON CONFLICT (monitor_id) DO UPDATE SET
             skipped = CASE WHEN ? THEN 0 ELSE alert_status.skipped + excluded.skipped END,
             attempts = CASE WHEN ? THEN 0 ELSE alert_status.attempts END,
             tried_upto = CASE WHEN ? THEN NULL ELSE alert_status.tried_upto END,
             next_attempt_at = CASE
               WHEN ? THEN 0
               WHEN ? AND alert_status.tried_upto IS NOT NULL AND alert_status.next_attempt_at = ? THEN 0
               ELSE MAX(alert_status.next_attempt_at, ?) END,
             failed_at = COALESCE(excluded.failed_at, alert_status.failed_at),
             failed_alerts = CASE WHEN excluded.failed_at IS NULL THEN alert_status.failed_alerts ELSE excluded.failed_alerts END,
             error = COALESCE(excluded.error, alert_status.error),
             sent_state = COALESCE(excluded.sent_state, alert_status.sent_state),
             sent_note = CASE WHEN ? THEN excluded.sent_note ELSE alert_status.sent_note END,
             telegram_message = CASE WHEN ? THEN excluded.telegram_message ELSE alert_status.telegram_message END,
             fallback = COALESCE(excluded.fallback, alert_status.fallback)`,
        )
        .bind(
          id,
          id,
          delivered ? 0 : finish.dropTo,
          finish.giveUp ? now : null,
          finish.giveUp?.alerts ?? 0,
          finish.giveUp?.error ?? null,
          finish.sentState,
          finish.sentNote,
          finish.telegramMessage,
          finish.fallback,
          id,
          delivered ? 1 : 0,
          ended ? 1 : 0,
          ended ? 1 : 0,
          ended ? 1 : 0,
          finish.bringForward ? 1 : 0,
          queue.state?.next_attempt_at ?? 0,
          finish.notBefore,
          delivered ? 1 : 0,
          delivered ? 1 : 0,
        ),
    );
  }
  if (finish.oweFrom !== null) {
    // An older version deletes these: it knows `sent_at` only as "never to be sent".
    statements.push(
      adapter.prepare("UPDATE alerts SET sent_at = ? WHERE monitor_id = ? AND sent_at IS NULL AND id >= ? AND id <= ?").bind(now, id, finish.oweFrom, upTo),
      adapter.prepare("DELETE FROM alerts WHERE monitor_id = ? AND id < ?").bind(id, finish.oweFrom),
    );
  } else if (upTo > 0) {
    // Ids only grow, so an alert raised after the read is never deleted here.
    statements.push(
      adapter.prepare("DELETE FROM alerts WHERE monitor_id = ? AND sent_at IS NULL AND id <= ?").bind(id, upTo),
    );
  }
  if (finish.giveUp !== null && recordDegraded) statements.push(pendingDegradedStatement(adapter, now));
  return statements;
}

/** Delete the alerts up to `upTo` that were given up and owed by email. */
function forgetOwedStatement(adapter: DbAdapter, monitorId: string, upTo: number): DbStatement {
  return adapter.prepare("DELETE FROM alerts WHERE monitor_id = ? AND sent_at IS NOT NULL AND id <= ?").bind(monitorId, upTo);
}

/** The state once no email is owed. */
function nothingOwed({ upto, failed, left }: FallbackState): string {
  return JSON.stringify({ upto, failed, left });
}

/** Since when a queue has been waiting for its send: the end of its wait, or its oldest alert. */
function dueSince(queue: Queue): number {
  return queue.open ? queue.state!.next_attempt_at : queue.rows[0].created_at;
}

/**
 * `dueSince`, but trimming keeps moving a full untried queue's oldest alert,
 * so that one counts from the monitor's last send: it would never get old.
 */
function readySince(queue: Queue): number {
  return !queue.open && queue.rows.length === MAX_WAITING_PER_MONITOR ? (queue.state?.claimed_at ?? 0) : dueSince(queue);
}

/**
 * Whether `a` goes before `b` for a failing destination's one send: untried
 * first, then due longest. Emails go by the wait alone, because a mail server
 * can refuse one monitor's messages for good and take another's.
 */
function before(a: Queue, b: Queue): boolean {
  if (isEmail(a)) return readySince(a) < readySince(b);
  if (a.open !== b.open) return !a.open;
  return dueSince(a) < dueSince(b);
}

/**
 * Give copied monitors the channel they alert through. While the copy is on,
 * a copied monitor alerts only when sync_alerts is 1, through the standby_for
 * monitor's channel from these rows when it has one. With the copy off (or
 * this is the main), its stored channel is used and sync_alerts is ignored.
 */
export function applyCopiedChannels(
  monitors: Iterable<ChannelRow>,
  copyOn: boolean,
  mainMonitor: ChannelRow | undefined,
): void {
  for (const monitor of monitors) {
    if (monitor.copied_from === null) continue;
    if (!copiedAlertsEnabled(monitor, copyOn)) {
      monitor.notify_type = null;
      monitor.notify_service = null;
      monitor.notify_ntfy_token = null;
      monitor.notify_webhook_url = null;
      monitor.notify_telegram_bot_token = null;
      monitor.notify_telegram_chat_id = null;
      monitor.notify_telegram_thread_id = null;
      monitor.notify_telegram_silent = 0;
      continue;
    }
    if (copyOn && mainMonitor !== undefined && mainMonitor.notify_type !== null) {
      monitor.notify_type = mainMonitor.notify_type;
      monitor.notify_service = mainMonitor.notify_service;
      monitor.notify_ntfy_token = mainMonitor.notify_ntfy_token;
      monitor.notify_webhook_url = mainMonitor.notify_webhook_url;
      monitor.notify_telegram_bot_token = mainMonitor.notify_telegram_bot_token;
      monitor.notify_telegram_chat_id = mainMonitor.notify_telegram_chat_id;
      monitor.notify_telegram_thread_id = mainMonitor.notify_telegram_thread_id;
      monitor.notify_telegram_silent = mainMonitor.notify_telegram_silent;
    }
  }
}

/** Send what is waiting. Database errors are thrown; send errors are handled and reported. */
export async function deliverAlerts(adapter: DbAdapter, options: DeliveryOptions): Promise<DeliveryReport> {
  const limits = options.limits;
  const now = options.now ?? Date.now();
  const started = Date.now();
  const log = options.log ?? ((message: string) => console.warn(message));
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const maxSends = Math.max(0, Math.min(limits.maxSends, options.maxSends ?? limits.maxSends));
  const copyOn = options.copyOn === true;
  const report: DeliveryReport = {
    waiting: 0,
    subrequests: 0,
    sent: 0,
    delivered: 0,
    toldDown: [],
    edits: [],
    retrying: 0,
    gaveUp: 0,
    emailed: 0,
    disabled: 0,
    compacted: 0,
    deferred: 0,
    mailStopped: false,
    lostClaims: 0,
    held: 0,
    heldDropped: 0,
    heldDark: 0,
    trouble: false,
  };

  // A plain scan: about one row read per stored alert. Trimming keeps that to
  // about `MAX_WAITING_PER_MONITOR` per monitor.
  const scanned = await adapter
    .prepare("SELECT id, monitor_id, from_state, to_state, created_at, sent_at FROM alerts ORDER BY id")
    .all<AlertRow>();
  const retired = scanned.results.filter((row) => row.sent_at === 0).length;
  // Given up by their channel and owed by email since `sent_at`.
  const owedRows = scanned.results.filter((row) => row.sent_at !== null && row.sent_at !== 0);
  const waitingRows = scanned.results.filter((row) => row.sent_at === null);
  report.waiting = waitingRows.length;
  const finish: DbStatement[] = [];
  // Alerts stored before delivery existed are marked never to be sent (0005);
  // the first sender that sees them deletes them, 1 row each, once.
  if (retired > 0) finish.push(adapter.prepare("DELETE FROM alerts WHERE sent_at = 0"));
  if (report.waiting === 0 && owedRows.length === 0) {
    if (finish.length > 0) await adapter.batch(finish);
    return report;
  }

  const [monitorRows, stateRows, standbyRows, syncRows, urlRows] = await adapter.batch<Record<string, unknown>>([
    adapter.prepare(
      `SELECT id, name, notify_type, notify_service, notify_ntfy_token, notify_webhook_url, notify_telegram_bot_token, notify_telegram_chat_id,
              notify_telegram_thread_id, notify_telegram_silent,
              type, paused, state, own_state, own_message, own_at, interval_seconds, grace_seconds, failures_for_down, up_since,
              copied_from, sync_alerts FROM monitors`,
    ),
    adapter.prepare(
      "SELECT monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at, skipped, sent_state, sent_note, telegram_message, fallback FROM alert_status",
    ),
    adapter.prepare("SELECT value FROM settings WHERE key = 'standby_for'"),
    adapter.prepare("SELECT value FROM settings WHERE key = 'sync_in'"),
    adapter.prepare("SELECT key, value FROM settings WHERE key IN (?, ?)").bind(CANARY_URL_KEY, FALLBACK_KEY),
  ]);
  const setting = (key: string) => ((urlRows?.results ?? []) as { key: string; value: string }[]).find((row) => row.key === key)?.value ?? null;
  const canaryUrl = setting(CANARY_URL_KEY);
  const emailTo = fallbackDestination(parseFallback(setting(FALLBACK_KEY)));
  const fallback = emailTo !== null && !("error" in emailTo) ? emailTo : null;
  const monitors = new Map<string, MonitorRow>();
  for (const row of (monitorRows?.results ?? []) as unknown as MonitorRow[]) monitors.set(row.id, row);
  const states = new Map<string, StateRow>();
  for (const row of (stateRows?.results ?? []) as unknown as StateRow[]) states.set(row.monitor_id, row);
  const standbyFor = (standbyRows?.results[0] as { value: string } | undefined)?.value ?? null;
  const view = standbyView(standbyFor, monitors, now);
  const aliveSince = view?.alive ? (monitors.get(view.mainId)?.up_since ?? null) : null;
  const mainMonitor = view === null ? undefined : monitors.get(view.mainId);
  const syncState = parseSyncIn((syncRows?.results[0] as { value: string } | undefined)?.value ?? null);
  const pendingConfirm = syncState.pending_confirm !== null;
  const hold = backupHold({
    standbyFor,
    syncUrlSet: options.syncUrlSet === true,
    pendingConfirm,
    confirmedAwaitingCopy: syncState.confirmed_awaiting_copy !== null,
    copyOn,
    receivedCopy: syncState.last_success_at !== null,
  });
  applyCopiedChannels(monitors.values(), copyOn, mainMonitor);
  // Home checks that were not copied, and copies whose home route tells nothing now.
  const noRoute = [...monitors.values()].filter(
    (monitor) => monitor.copied_from !== null && !monitor.paused && monitor.own_state === null && HOME_NO_RESULT.has(monitor.own_message ?? ""),
  ).length;
  const unwatched = {
    home: (syncState.last_copy?.skipped.filter((entry) => entry.reason === "home").length ?? 0) + noRoute,
    selfSigned: syncState.last_copy?.skipped.filter((entry) => entry.reason === "self-signed").length ?? 0,
  };
  const mainDestination = mainMonitor === undefined ? null : destinationOf(mainMonitor);
  const darkOK =
    view !== null && view.dark
      ? darkAnnounced(view, states, waitingRows, MAX_ATTEMPTS, mainDestination !== null && !("error" in mainDestination))
      : false;

  const byMonitor = new Map<string, AlertRow[]>();
  for (const row of waitingRows) {
    if (!monitors.has(row.monitor_id)) continue;
    const list = byMonitor.get(row.monitor_id);
    if (list) list.push(row);
    else byMonitor.set(row.monitor_id, [row]);
  }
  const digests = new Map<string, string>();
  const queues: Queue[] = [];
  for (const [monitorId, all] of byMonitor) {
    const monitor = monitors.get(monitorId)!;
    const rows = all.slice(-MAX_WAITING_PER_MONITOR);
    const destination = destinationOf(monitor);
    const key = destinationKey(destination);
    if (key !== "" && !digests.has(key)) digests.set(key, digestOf(key));
    const state = states.get(monitorId) ?? null;
    const open = state !== null && state.tried_upto !== null;
    queues.push({
      monitor,
      rows,
      lastId: rows[rows.length - 1].id,
      older: all.length - rows.length,
      trimTo: rows[0].id - 1,
      destination,
      key,
      digest: digests.get(key) ?? "",
      state,
      open,
      attempts: open ? state.attempts : 0,
    });
  }
  // Ordered by the oldest alert sent.
  queues.sort((a, b) => a.rows[0].id - b.rows[0].id);

  const finishes = new Map<Queue, Finish>();
  const finishOf = (queue: Queue): Finish => {
    let entry = finishes.get(queue);
    if (!entry) {
      entry = {
        queue,
        dropTo: 0,
        end: null,
        notBefore: 0,
        giveUp: null,
        bringForward: false,
        sentState: null,
        sentNote: null,
        telegramMessage: queue.state?.telegram_message ?? null,
        fallback: null,
        oweFrom: null,
      };
      finishes.set(queue, entry);
    }
    return entry;
  };
  /** Queues whose batch asks for the fallback email: why, and the newest alert of the batch. */
  const failed = new Map<Queue, { error: string; batchTo: number }>();
  const giveUp = (queue: Queue, error: string): void => {
    // The batch: up to its first send, or everything read when it never had one.
    const batchTo = queue.open ? (queue.state!.tried_upto ?? queue.lastId) : queue.lastId;
    const entry = finishOf(queue);
    entry.dropTo = Math.max(entry.dropTo, batchTo);
    entry.end = "given_up";
    // The alerts its last send carried (or would have): never 0. Earlier ones
    // trimmed from the batch are in the skipped count already.
    entry.giveUp = { error, alerts: queue.rows.length };
    failed.set(queue, { error, batchTo });
    report.gaveUp += 1;
    log(`alerts for monitor ${queue.monitor.id} given up after ${queue.attempts} attempts: ${error}`);
  };

  /** Whether a queue may be sent now, and whether only through a documented reset. */
  const isDue = (queue: Queue): boolean => {
    if (!queue.open) return true;
    const state = queue.state!;
    if (state.next_attempt_at <= now) return true; // includes a reset to 0
    if (state.next_attempt_at - now > LONGEST_WAIT_MS) return true; // the clock went back
    return state.dest !== queue.digest; // a new destination starts without the old wait
  };

  // Destinations where a batch is waiting after a failure (not brought forward).
  const failing = new Set<string>();
  for (const queue of queues) {
    if (queue.open && queue.attempts > 0 && queue.state!.next_attempt_at > 0 && queue.state!.dest === queue.digest) {
      failing.add(queue.key);
    }
  }

  const first: Queue[] = [];
  /** Due queues on a failing destination: one of them each gets the turn. */
  const inTurn: Queue[] = [];
  const perDestination = new Map<string, Queue>();
  /** Backup mode: held alerts to delete without a count, the main Canary having reported them. */
  const heldDrops: DbStatement[] = [];
  const heldQueues = new Set<Queue>();
  let darkWaiting = 0;
  // Backup mode decides every queue first. A told recovery whose last `up`
  // before a failure is neither waiting nor `up_since` needs one read of
  // `events`: all of them go in one batch for the whole tick, through each
  // monitor's events index, and those queues are decided again.
  const decisions = new Map<Queue, HoldDecision>();
  if (view !== null) {
    const inputOf = (queue: Queue) => ({
      view,
      hold,
      monitor: queue.monitor,
      rows: queue.rows,
      open: queue.open,
      sentState: queue.state?.sent_state ?? null,
      aliveSince,
      now,
      darkAnnounced: darkOK,
    });
    const lookups: { queue: Queue; id: number; created_at: number }[] = [];
    for (const queue of queues) {
      if (queue.destination === null) continue;
      const decision = holdDecision(inputOf(queue));
      decisions.set(queue, decision);
      for (const lookup of decision.lookups ?? []) lookups.push({ queue, ...lookup });
    }
    if (lookups.length > 0) {
      const found = await adapter.batch<{ at: number }>(
        lookups.map((lookup) =>
          adapter
            .prepare(
              "SELECT created_at AS at FROM events WHERE monitor_id = ? AND created_at <= ? AND to_state = 'up' ORDER BY created_at DESC LIMIT 1",
            )
            .bind(lookup.queue.monitor.id, lookup.created_at),
        ),
      );
      const byQueue = new Map<Queue, Map<number, number | null>>();
      lookups.forEach((lookup, index) => {
        const map = byQueue.get(lookup.queue) ?? new Map<number, number | null>();
        map.set(lookup.id, found[index]?.results[0]?.at ?? null);
        byQueue.set(lookup.queue, map);
      });
      for (const [queue, eventUps] of byQueue) decisions.set(queue, holdDecision({ ...inputOf(queue), eventUps }));
    }
  }
  for (const queue of queues) {
    if (queue.older > 0) {
      finishOf(queue).dropTo = queue.trimTo;
      report.compacted += queue.older;
    }
    if (queue.destination === null) {
      // Alerts were turned off after these were raised.
      finishOf(queue).end = "delivered";
      report.disabled += queue.rows.length + queue.older;
      continue;
    }
    const decision = decisions.get(queue) ?? { send: true, dropIds: [], dark: false };
    if (!decision.send) {
      if (decision.dropIds.length > 0) {
        report.heldDropped += decision.dropIds.length;
        heldDrops.push(
          adapter
            .prepare(
              `DELETE FROM alerts WHERE monitor_id = ? AND sent_at IS NULL AND id IN (${decision.dropIds.map(() => "?").join(", ")})`,
            )
            .bind(queue.monitor.id, ...decision.dropIds),
        );
        // The main one was there and told these: what this backup last told
        // (a recovery) no longer stands for the monitor.
        if (decision.clearToldUp === true && queue.state?.sent_state === "up") {
          heldDrops.push(
            adapter.prepare("UPDATE alert_status SET sent_state = NULL WHERE monitor_id = ? AND sent_state = 'up'").bind(queue.monitor.id),
          );
        }
      }
      if (decision.dropIds.length < queue.rows.length) {
        heldQueues.add(queue);
        report.held += 1;
        if (decision.dark) {
          report.heldDark += 1;
          darkWaiting += 1;
        }
      }
      continue;
    }
    if (!isDue(queue)) continue;
    if ("error" in queue.destination) {
      giveUp(queue, queue.destination.error);
      continue;
    }
    if (queue.open && queue.attempts >= MAX_ATTEMPTS) {
      // The last attempt was claimed but its tick never recorded the answer.
      giveUp(queue, `no answer recorded for attempt ${queue.attempts}`);
      continue;
    }
    if (!failing.has(queue.key)) {
      first.push(queue);
      continue;
    }
    // One send a tick per failing destination, see `before`.
    inTurn.push(queue);
    const current = perDestination.get(queue.key);
    if (current === undefined || before(queue, current)) {
      if (current !== undefined) report.deferred += 1;
      perDestination.set(queue.key, queue);
    } else report.deferred += 1;
  }
  const retries = [...perDestination.values()].sort((a, b) => dueSince(a) - dueSince(b));
  // First sends first, but retries keep a small share when they are due.
  const fresh = emailsLast(first, limits.mailConnections - (retries.some(isEmail) ? 1 : 0));
  const again = emailsLast(retries, limits.mailConnections - fresh.emails);
  const retrySlots = Math.min(again.ready, RETRY_SHARE, maxSends);
  // The emails of later waves get what everything else leaves.
  const freshTaken = fresh.ordered.slice(0, Math.min(fresh.ready, maxSends - retrySlots));
  const againTaken = again.ordered.slice(0, Math.min(again.ready, maxSends - freshTaken.length));
  const spare = [...fresh.ordered.slice(freshTaken.length), ...again.ordered.slice(againTaken.length)];
  const chosen = [...freshTaken, ...againTaken, ...spare.slice(0, maxSends - freshTaken.length - againTaken.length)];
  const emails = chosen.filter(isEmail);
  const waves = [[...chosen.filter((queue) => !isEmail(queue)), ...emails.splice(0, limits.mailConnections)]];
  while (emails.length > 0) waves.push(emails.splice(0, limits.mailConnections));

  /** The queues of the waves that went out, and those of them that were claimed. */
  const taken = new Set<Queue>();
  const claimed: Queue[] = [];
  const outcomes = new Map<Queue, SendOutcome>();
  const notes = new Map<Queue, NoteKind | null>();
  /** By monitor, for Telegram and the fallback email: the outage a message is about. */
  const outages = new Map<string, Outage>();
  const spells = new Map<number, AlertItem["spell"]>();
  /** For Telegram: the alerts a message carried. */
  const itemsSent = new Map<Queue, AlertItem[]>();
  /** Destinations with a batch that failed before, or that refused the look in this tick: plain text only. */
  const plainOnly = new Set(
    queues.filter((queue) => queue.open && queue.attempts > 0 && queue.state!.dest === queue.digest).map((queue) => queue.key),
  );
  /** What messages tell beyond their alerts: the reads for one batch, and `keep` for their results. */
  const factReads = (told: readonly { monitor: MonitorRow; rows: AlertRow[] }[], withOutage: typeof told) => {
    const recoveries = told.flatMap(({ rows }) => rows.filter(isRecovery));
    return {
      statements: [
        ...recoveries.map((alert) => spellStatement(adapter, alert)),
        ...withOutage.map(({ rows }) => outageStatement(adapter, rows[rows.length - 1])),
      ],
      keep(results: readonly DbResult<Record<string, unknown>>[]): void {
        recoveries.forEach((alert, index) => {
          const row = results[index]?.results[0] as { start: number | null; states: string | null } | undefined;
          if (!row || row.start === null || row.start === undefined) return;
          const found = (row.states ?? "").split(",").filter((state): state is MonitorState => state === "down" || state === "degraded");
          spells.set(alert.id, { ms: alert.created_at - row.start, states: found.length > 0 ? found : ["down"] });
        });
        withOutage.forEach(({ monitor }, index) => {
          const row = results[recoveries.length + index]?.results[0] as { start: number; at: number; reason: string } | undefined;
          if (row) outages.set(monitor.id, { ...row, heard: lastHeard(monitor, row.at) });
          else outages.delete(monitor.id);
        });
      },
    };
  };
  const itemsOf = (rows: readonly AlertRow[]): AlertItem[] =>
    rows.map((row) => ({
      id: row.id,
      from_state: row.from_state,
      to_state: row.to_state,
      created_at: row.created_at,
      spell: spells.get(row.id) ?? null,
    }));
  const noteFor = (monitor: MonitorRow, state: MonitorState) =>
    view !== null && monitor.id === view.mainId ? mainNote(view, monitors.get(view.mainId), state, darkWaiting, unwatched, hold, pendingConfirm) : null;
  /** Connections to mail servers that can stay open until the tick ends. */
  let mailHeld = 0;
  /** Claim one wave and send it. */
  const sendWave = async (wave: Queue[]): Promise<void> => {
    // Claim its queues, and read what their messages tell, in one batch.
    const statements: DbStatement[] = [];
    for (const queue of wave) {
      const attempts = queue.attempts + 1;
      const tried = queue.open ? queue.state!.tried_upto : queue.lastId;
      const hold = now + RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
      statements.push(
        adapter
          .prepare(
            `INSERT INTO alert_status (monitor_id, attempts, next_attempt_at, tried_upto, dest, claimed_at)
             SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ?)
               -- Its oldest alert is still waiting: another sender that ended
               -- this batch meanwhile left the same state values behind.
               AND EXISTS (SELECT 1 FROM alerts WHERE id = ? AND sent_at IS NULL)
             ON CONFLICT (monitor_id) DO UPDATE SET
               attempts = excluded.attempts, next_attempt_at = excluded.next_attempt_at,
               tried_upto = excluded.tried_upto, dest = excluded.dest, claimed_at = excluded.claimed_at
             WHERE alert_status.attempts IS ? AND alert_status.tried_upto IS ? AND alert_status.next_attempt_at IS ?`,
          )
          .bind(
            queue.monitor.id,
            attempts,
            hold,
            tried,
            queue.digest,
            now,
            queue.monitor.id,
            queue.rows[0].id,
            queue.state?.attempts ?? 0,
            queue.state?.tried_upto ?? null,
            queue.state?.next_attempt_at ?? 0,
          ),
      );
    }
    const facts = factReads(
      wave,
      wave.filter(({ destination }) => (destination as Destination).kind === "telegram" || (fallback !== null && !sameMailbox(destination, fallback))),
    );
    statements.push(...facts.statements);
    const results = statements.length > 0 ? await adapter.batch<Record<string, unknown>>(statements) : [];
    facts.keep(results.slice(wave.length));
    const won = wave.filter((queue, index) => {
      const changed = (results[index]?.meta.changes ?? 0) === 1;
      if (!changed) report.lostClaims += 1;
      return changed;
    });
    for (const queue of wave) taken.add(queue);
    claimed.push(...won);
    await runPool(won, limits.concurrency, async (queue) => {
      const items = itemsOf(queue.rows);
      const skipped = (queue.state?.skipped ?? 0) + queue.older;
      const note = noteFor(queue.monitor, queue.rows[queue.rows.length - 1].to_state);
      notes.set(queue, note?.kind ?? null);
      const standby = view === null ? null : { note: note?.text ?? null };
      const content = alertContent({ id: queue.monitor.id, name: queue.monitor.name }, items, skipped, standby);
      if ((queue.destination as Destination).kind === "telegram") {
        itemsSent.set(queue, items);
        const outage = outages.get(queue.monitor.id) ?? null;
        const told = outage === null ? null : toldMessage(queue.state?.telegram_message ?? null, queue.digest, outage.start);
        if (queue.attempts === 0 && !plainOnly.has(queue.key)) {
          content.telegram = {
            ...telegramAlert(queue.monitor, items, skipped, standby, outage, canaryUrl, now),
            ...(told === null ? {} : { reply_parameters: { message_id: told.id, allow_sending_without_reply: true } }),
          };
        }
      }
      const outcome = await sendToDestination(queue.destination as Destination, content, {
        fetch: doFetch,
        connectMail: options.connectMail,
        timeoutMs: limits.timeoutMs,
        allowPrivateTargets: limits.allowPrivateTargets,
        telegramApi: options.telegramApi,
        signal: options.signal,
      });
      report.subrequests += outcome.subrequests;
      if (!outcome.ok && outcome.lookRefused) plainOnly.add(queue.key);
      outcomes.set(queue, outcome);
      if (isEmail(queue) && (outcome.open || (!outcome.ok && !outcome.permanent))) {
        report.mailStopped = true;
        mailHeld += 1;
      }
    });
  };
  for (const wave of waves) {
    try {
      await sendWave(wave);
    } catch (error) {
      if (taken.size === 0) throw error;
      // What the waves before did is still recorded, or it would be sent again.
      log(`further emails were left for the next tick: ${error instanceof Error ? error.message : String(error)}`);
      break;
    }
    if (report.mailStopped || options.signal?.aborted) break;
  }
  report.deferred += first.length + retries.length - taken.size;

  /** What to keep in `telegram_message` after a delivered send, and the change a recovery asks for. */
  const messageAfter = (queue: Queue, messageId: number | undefined): string | null => {
    const outage = outages.get(queue.monitor.id);
    const destination = queue.destination as Destination;
    if (outage === undefined || destination.kind !== "telegram") return null;
    const kept = queue.state?.telegram_message ?? null;
    const told = toldMessage(kept, queue.digest, outage.start);
    const items = itemsSent.get(queue)!;
    const last = items[items.length - 1];
    if (last.to_state === "up") {
      if (told !== null) {
        const message = telegramOver(queue.monitor, last, outage, view !== null, canaryUrl, now);
        report.edits.push({ monitorId: queue.monitor.id, destination, messageId: told.id, message });
      }
      return null;
    }
    // A message that says "down" is the one to turn green; "degraded" only when nothing else told the outage.
    if (told !== null && last.to_state === "degraded") return kept;
    return messageId === undefined ? null : JSON.stringify({ id: messageId, dest: queue.digest, start: outage.start });
  };
  const answered = new Set<string>();
  /** Destinations that did not take this tick's send, and why. */
  const refused = new Map<string, string>();
  for (const queue of claimed) {
    const outcome = outcomes.get(queue);
    if (!outcome) continue;
    const attempt = queue.attempts + 1;
    queue.attempts = attempt;
    queue.open = true;
    if (outcome.ok) {
      finishOf(queue).end = "delivered";
      finishOf(queue).sentState = queue.rows[queue.rows.length - 1].to_state;
      finishOf(queue).sentNote = notes.get(queue) ?? null;
      finishOf(queue).telegramMessage = messageAfter(queue, outcome.messageId);
      report.sent += 1;
      report.delivered += queue.rows.length;
      if (queue.rows[queue.rows.length - 1].to_state === "down") report.toldDown.push(queue.monitor.id);
      answered.add(queue.key);
      continue;
    }
    refused.set(queue.key, outcome.error);
    if (outcome.permanent || attempt >= MAX_ATTEMPTS) {
      if (queue.state === null || queue.state.tried_upto === null) queue.state = { ...(queue.state ?? emptyState(queue)), tried_upto: queue.lastId };
      giveUp(queue, outcome.error);
      continue;
    }
    report.retrying += 1;
    if (attempt >= 2) failed.set(queue, { error: outcome.error, batchTo: queue.state!.tried_upto ?? queue.lastId });
    log(`alerts for monitor ${queue.monitor.id} failed on attempt ${attempt} of ${MAX_ATTEMPTS}: ${outcome.error}`);
    const hold = now + RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
    if (outcome.retryAfterMs !== undefined && now + outcome.retryAfterMs > hold) {
      finishOf(queue).notBefore = now + outcome.retryAfterMs;
    }
  }
  // A destination that answered: other batches waiting on it may go at once.
  // Their attempts are kept, so each still has at most `MAX_ATTEMPTS` sends.
  // Not a batch that may still be in flight for another sender: its claim
  // must be at least `SEND_WINDOW_MS` old.
  for (const queue of queues) {
    if (taken.has(queue) || !queue.open || !answered.has(queue.key) || queue.state!.dest !== queue.digest) continue;
    const state = queue.state!;
    if (state.next_attempt_at > 0 && now - (state.claimed_at ?? 0) >= SEND_WINDOW_MS) finishOf(queue).bringForward = true;
  }

  // A batch still open after a failed send: this tick's, or one waiting for its retry.
  if (report.gaveUp > 0) report.trouble = true;
  for (const queue of queues) {
    if (queue.open && queue.attempts > 0 && !heldQueues.has(queue) && finishes.get(queue)?.end == null) report.trouble = true;
  }

  // Failed before and due again, but another monitor had the turn and the destination still fails.
  for (const queue of inTurn) {
    const error = refused.get(queue.key);
    if (error === undefined || answered.has(queue.key) || taken.has(queue) || queue.attempts === 0 || queue.state!.dest !== queue.digest) continue;
    failed.set(queue, { error, batchTo: queue.state!.tried_upto! });
  }

  const mails: FallbackMail[] = [];
  /** Alerts given up earlier whose email is still owed, by monitor. */
  const owedBy = new Map<string, AlertRow[]>();
  if (fallback === null) {
    if (emailTo !== null && "error" in emailTo && failed.size > 0) log(`the fallback email cannot be used: ${emailTo.error}`);
    // Switched off meanwhile.
    if (owedRows.length > 0) finish.push(adapter.prepare("DELETE FROM alerts WHERE sent_at IS NOT NULL"));
  } else {
    for (const row of owedRows) owedBy.set(row.monitor_id, [...(owedBy.get(row.monitor_id) ?? []), row]);
    const newest = <T>(rows: readonly T[]): T[] => rows.slice(-MAX_WAITING_PER_MONITOR);
    const stateOf = (monitorId: string): FallbackState => {
      const state = parseFallbackState(states.get(monitorId)?.fallback);
      // Tries this old belong to an email that is no longer owed.
      return state.at !== undefined && Math.abs(now - state.at) > FALLBACK_MAX_AGE_MS ? { ...state, tries: undefined, at: undefined } : state;
    };
    const mailDue = ({ tries, at }: FallbackState): boolean =>
      at === undefined || at > now + CLOCK_WENT_BACK_MS || now - at >= RETRY_DELAYS_MS[Math.min(tries ?? 1, RETRY_DELAYS_MS.length) - 1];
    const spent = ({ tries }: FallbackState): boolean => (tries ?? 0) >= MAX_ATTEMPTS;

    // Alerts given up earlier: forgotten once told, too old or tried enough.
    for (const [monitorId, owed] of owedBy) {
      const monitor = monitors.get(monitorId);
      const queue = queues.find((entry) => entry.monitor.id === monitorId);
      const own = monitor === undefined ? null : destinationOf(monitor);
      const state = stateOf(monitorId);
      const fresh = owed.filter((row) => Math.abs(now - row.sent_at!) <= FALLBACK_MAX_AGE_MS);
      const told = queue !== undefined && finishes.get(queue)?.end === "delivered";
      if (monitor !== undefined && own !== null && !sameMailbox(own, fallback) && !told && fresh.length > 0 && (!spent(state) || !mailDue(state))) {
        owedBy.set(monitorId, fresh);
        if (queue !== undefined && failed.has(queue)) continue;
        if (mailDue(state)) mails.push({ monitor, queue: null, rows: newest(fresh), owed: fresh, via: state.via ?? channelOf(monitor)!, error: state.error, over: true, state, claim: true });
        continue;
      }
      owedBy.delete(monitorId);
      finish.push(forgetOwedStatement(adapter, monitorId, owed[owed.length - 1].id));
      if (!told && (state.at !== undefined || state.error !== undefined)) finish.push(adapter.prepare("UPDATE alert_status SET fallback = ? WHERE monitor_id = ?").bind(nothingOwed(state), monitorId));
    }

    // Told by the usual channel: the tries of an email are not the next batch's.
    for (const entry of finishes.values()) {
      const state = stateOf(entry.queue.monitor.id);
      if (entry.end === "delivered" && (state.at !== undefined || state.error !== undefined)) entry.fallback = nothingOwed(state);
    }

    for (const [queue, { error, batchTo }] of failed) {
      if (sameMailbox(queue.destination, fallback)) continue;
      const over = finishes.get(queue)?.end === "given_up";
      const owed = owedBy.get(queue.monitor.id) ?? [];
      const state = stateOf(queue.monitor.id);
      const untold = queue.rows.filter((row) => row.id > (state.upto ?? 0));
      if (over) {
        // The record of this give-up, whatever comes of the email.
        Object.assign(state, { failed: now, left: untold.map((row) => row.id) });
        // Tries made while the batch was open are not those of the email now owed.
        if (owed.length === 0) Object.assign(state, { tries: undefined, error, via: channelOf(queue.monitor)! });
        finishOf(queue).fallback = JSON.stringify(state);
      }
      if ((state.upto ?? 0) >= batchTo) {
        // One email a batch, and this one had it.
        continue;
      }
      if (!mailDue(state)) {
        // An earlier email of this monitor waits for its next try; these alerts go with it.
        if (over) owe(queue, owed);
        continue;
      }
      if (spent(state)) {
        if (over) finishOf(queue).fallback = nothingOwed(state);
        continue;
      }
      const rows = newest([...owed, ...untold]);
      mails.push({ monitor: queue.monitor, queue, rows, owed, via: channelOf(queue.monitor)!, error, over, state, claim: !claimed.includes(queue) || owed.length > 0 });
    }
    mails.sort((a, b) => a.rows[0].id - b.rows[0].id);
  }

  /** Keep a given-up batch's alerts that no email carried, with those owed before, the newest `MAX_WAITING_PER_MONITOR`. */
  function owe(queue: Queue, owed: readonly AlertRow[]): void {
    const entry = finishOf(queue);
    const upto = parseFallbackState(states.get(queue.monitor.id)?.fallback).upto ?? 0;
    const kept = [...owed, ...queue.rows.filter((row) => row.id <= entry.dropTo && row.id > upto)].slice(-MAX_WAITING_PER_MONITOR);
    entry.oweFrom = kept[0]?.id ?? entry.dropTo + 1;
  }

  // What the emails do not concern is recorded before the first of them.
  const waitsForMail = new Set(mails.map((mail) => mail.queue));
  for (const entry of finishes.values()) {
    if (!waitsForMail.has(entry.queue)) finish.push(...finishStatements(adapter, entry, now, options.recordDegraded === true));
  }
  // After the skipped counts, which must not include these.
  finish.push(...heldDrops);
  if (finish.length > 0) await adapter.batch(finish);
  if (mails.length === 0) return report;

  const rest: DbStatement[] = [];
  /** Record what came of an email; null when it was not tried. */
  const settle = (mail: FallbackMail, outcome: SendOutcome | null): void => {
    const { monitor, queue, rows, owed, state, over } = mail;
    const newestId = rows[rows.length - 1].id;
    const tries = (state.tries ?? 0) + (outcome === null ? 0 : 1);
    let next: string | null = null;
    let forget = false;
    if (outcome?.ok) {
      report.emailed += 1;
      next = nothingOwed({ ...state, upto: newestId, left: state.left?.filter((id) => !rows.some((row) => row.id === id)) });
      forget = mail.claim;
    } else {
      if (outcome !== null) log(`the fallback email for monitor ${monitor.id} failed: ${outcome.error}`);
      if (!over && owed.length === 0) return; // The batch's next failure asks again.
      if (outcome !== null && (outcome.permanent || tries >= MAX_ATTEMPTS)) {
        next = nothingOwed(state);
        forget = owed.length > 0;
      } else if (queue !== null && over) {
        next = JSON.stringify({ ...state, tries: tries || undefined, at: outcome === null ? state.at : now, error: mail.error, via: mail.via });
        owe(queue, owed);
      }
    }
    if (next !== null) {
      if (queue !== null) finishOf(queue).fallback = next;
      else rest.push(adapter.prepare("UPDATE alert_status SET fallback = ? WHERE monitor_id = ?").bind(next, monitor.id));
    }
    // Also those another sender marked as owed meanwhile.
    if (forget) rest.push(forgetOwedStatement(adapter, monitor.id, newestId));
  };

  const claimMail = ({ monitor, rows, via, error, state }: FallbackMail): DbStatement => {
    const next: FallbackState = { ...state, tries: (state.tries ?? 0) + 1, at: now, error, via };
    return adapter
      .prepare(
        `INSERT INTO alert_status (monitor_id, fallback)
         SELECT ?, ? WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ?) AND EXISTS (SELECT 1 FROM alerts WHERE id = ?)
         ON CONFLICT (monitor_id) DO UPDATE SET fallback = excluded.fallback WHERE alert_status.fallback IS ?`,
      )
      .bind(monitor.id, JSON.stringify(next), monitor.id, rows[0].id, states.get(monitor.id)?.fallback ?? null);
  };

  const waiting = [...mails];
  // As for reminders: the owner's agent is asked about a new outage once, in this tick; an email can wait.
  const forAgent = report.toldDown.length > 0 ? 1 : 0;
  let room = Math.min(limits.maxSends, (options.maxSends ?? Infinity) - forAgent) - report.subrequests;
  const connections = Math.min(limits.mailConnections - mailHeld, limits.concurrency);
  // One mail server for all of them: after a failure the others wait for a later tick.
  let stopped = connections <= 0;
  while (waiting.length > 0 && room > 0 && !stopped && !options.signal?.aborted && Date.now() - started + limits.timeoutMs <= SENDING_LIMIT_MS) {
    const wave = waiting.splice(0, Math.min(room, connections));
    const claims = wave.filter((mail) => mail.claim);
    let lost: FallbackMail[] = [];
    if (claims.length > 0) {
      const facts = factReads(claims, claims);
      try {
        const results = await adapter.batch<Record<string, unknown>>([...claims.map(claimMail), ...facts.statements]);
        facts.keep(results.slice(claims.length));
        lost = claims.filter((_, index) => (results[index]?.meta.changes ?? 0) !== 1);
      } catch (error) {
        // What the emails before did is still recorded.
        log(`further fallback emails were left for a later tick: ${error instanceof Error ? error.message : String(error)}`);
        waiting.unshift(...wave);
        break;
      }
    }
    for (const mail of lost) {
      report.lostClaims += 1;
      if (mail.queue === null || !mail.over) continue;
      // Another sender emails about this monitor: it ends the batch too, unless this tick's own send did. Its `fallback` stands.
      if (claimed.includes(mail.queue)) {
        owe(mail.queue, mail.owed);
        finishOf(mail.queue).fallback = null;
      } else finishes.delete(mail.queue);
    }
    await Promise.all(
      wave
        .filter((mail) => !lost.includes(mail))
        .map(async (mail) => {
          const { monitor, rows, over } = mail;
          const last = rows[rows.length - 1];
          const note = noteFor(monitor, last.to_state);
          const content = alertContent(monitor, itemsOf(rows), 0, view === null ? null : { note: note?.text ?? null });
          const reason = last.to_state === "up" ? null : reasonText(monitor, outages.get(monitor.id) ?? null);
          const outcome = await sendToDestination(fallback!, fallbackContent(content, { reason, channel: mail.via, error: mail.error, over }), {
            fetch: doFetch,
            connectMail: options.connectMail,
            timeoutMs: limits.timeoutMs,
            allowPrivateTargets: limits.allowPrivateTargets,
            signal: options.signal,
          });
          report.subrequests += outcome.subrequests;
          if (outcome.open || (!outcome.ok && !outcome.permanent)) report.mailStopped = true;
          if (outcome.open || !outcome.ok) stopped = true;
          settle(mail, outcome);
        }),
    );
    room -= wave.length;
  }
  for (const mail of waiting) settle(mail, null);
  for (const entry of finishes.values()) {
    if (waitsForMail.has(entry.queue)) rest.unshift(...finishStatements(adapter, entry, now, options.recordDegraded === true));
  }
  if (rest.length > 0) await adapter.batch(rest);
  return report;
}

function emptyState(queue: Queue): StateRow {
  return {
    monitor_id: queue.monitor.id,
    attempts: 0,
    next_attempt_at: 0,
    tried_upto: null,
    dest: null,
    claimed_at: null,
    skipped: 0,
    sent_state: null,
    sent_note: null,
    telegram_message: null,
    fallback: null,
  };
}
