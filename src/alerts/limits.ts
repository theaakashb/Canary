import { CLOUDFLARE_RESERVED_SUBREQUESTS } from "../scheduler/limits.ts";

/** What alert delivery and the self-heartbeat may do after one tick. */
export interface AlertLimits {
  /** Requests for alerts after one tick, at most: one per monitor whose alerts are sent. */
  maxSends: number;
  /** Alert requests open at once. */
  concurrency: number;
  /** Emails sent at once, inside `concurrency`: one connection each. */
  mailConnections: number;
  /** Each alert, heartbeat and test request is aborted after this long. */
  timeoutMs: number;
  /** Whether webhook and heartbeat URLs may point at private-network and local hosts. */
  allowPrivateTargets: boolean;
}

/**
 * D1 rows the sender writes for one monitor in one tick at most, beyond the
 * rows charged to its alerts: the claim before its one send, and either a
 * longer wait asked by the destination or the give-up record. A monitor is
 * sent at most once a tick. With HEARTBEAT_URL set, a tick that gives up a
 * batch writes two more rows: the pending mark in the batch, and the end of
 * the degraded hour after the heartbeat (4 rows in such a tick).
 */
export const ALERT_SEND_ROWS_PER_TICK = 2;

/** Sends of one group of alerts before it is given up. */
export const MAX_ATTEMPTS = 5;

/**
 * How long after the start of attempt N (1-based) the next one may start.
 * The claim before a send moves `next_attempt_at` this far ahead, so the
 * shortest entry is also how long a claim holds at least: it must outlast
 * all the sends of a tick (30 s on Cloudflare and 40 s on Node at most, see
 * the limits below), plus the write that follows, so a later tick
 * never sends a group that is still being sent. Attempts 1 to 5 then start
 * at 0, 1, 3, 7 and 15 minutes; the last entry only holds the fifth claim.
 */
export const RETRY_DELAYS_MS: readonly number[] = [60_000, 120_000, 240_000, 480_000, 60_000];

/** A `retry_after` or `Retry-After` longer than this is cut to it. */
export const MAX_RETRY_AFTER_MS = 3_600_000;

/**
 * The fallback email (see `deliver.ts`). An alert the usual channel gave up on
 * is owed by email for this long at most. Its tries wait as sends do, so
 * `MAX_ATTEMPTS` of them fit when the mail server answers late.
 */
export const FALLBACK_MAX_AGE_MS = 20 * 60_000;

/** A tick starts no further fallback email that could run past this: as long as the sends alone may take on Node, below. */
export const SENDING_LIMIT_MS = 40_000;

/**
 * Waiting alerts kept per monitor, the newest. Older ones are deleted and
 * counted, and the next message says how many earlier changes it could not
 * deliver. One request carries all of them, and Telegram shows them all.
 */
export const MAX_WAITING_PER_MONITOR = 10;

/**
 * Sends a tick keeps for retries (and for queues on a destination that is
 * failing for another monitor) when they are due, whatever the first
 * attempts waiting; they also get any send the first attempts leave.
 */
export const RETRY_SHARE = 2;

/** One test alert per monitor in this window. */
export const TEST_ALERT_INTERVAL_MS = 30_000;

/**
 * Cloudflare Free: the tick's checks use at most 40 subrequests, which leaves
 * 10: 9 alert requests and the self-heartbeat. Alerts and the heartbeat share
 * the 6 connections that may wait for headers at once, so alerts take 5.
 *
 * An open connection to a mail server counts for as long as it lasts, and a
 * silent one cannot be given up before the tick ends. 3 silent ports and 2
 * silent mail servers leave 1 connection for the rest. The first wave takes
 * ⌈9 / 5⌉ × 5 s = 10 s at most, and 9 emails go in 5 waves: 10 s + 4 × 5 s = 30 s.
 */
export const CLOUDFLARE_ALERT_LIMITS: AlertLimits = {
  maxSends: CLOUDFLARE_RESERVED_SUBREQUESTS - 1,
  concurrency: 5,
  mailConnections: 2,
  timeoutMs: 5_000,
  allowPrivateTargets: false,
};

/**
 * Docker / local: no subrequest limit, but a tick still sends a bounded
 * number so a backlog cannot hold up the next tick for long: ⌈50 / 16⌉ × 10 s
 * = 40 s at most, inside the claim's 60 s. A closed connection is gone at
 * once here, so `concurrency` is limit enough and all emails go in one wave.
 */
export const NODE_ALERT_LIMITS: AlertLimits = {
  maxSends: 50,
  concurrency: 16,
  mailConnections: 50,
  timeoutMs: 10_000,
  allowPrivateTargets: true,
};

/**
 * After a batch is given up, the self-heartbeat reports `degraded` for this
 * long, counted from the first heartbeat that gets through after the give-up
 * (see `heartbeat_degraded` in `heartbeat.ts`): its alerts never arrived, and
 * a backup Canary that hears of it must still send its own copies. A batch
 * waiting for a retry after a failed send reports `degraded` until it is
 * delivered or given up.
 */
export const DEGRADED_WINDOW_MS = 3_600_000;

/**
 * Asking the owner's agent, on both targets. The daily limit is also the most
 * the API accepts: a request writes at most 3 rows (`asked_at`, the claim and
 * its answer), so 30 a day stay inside the reserve in docs/SPEC.md.
 */
export const AGENT_MAX_PER_DAY = 10;
/** Between two requests about any monitors, and about the same one. */
export const AGENT_INTERVAL_MS = 15 * 60_000;
export const AGENT_MONITOR_INTERVAL_MS = 3_600_000;
export const AGENT_TIMEOUT_MS = 5_000;
/** A stored request at least this far ahead is from before the clock went back; one nearer was made meanwhile. */
export const CLOCK_WENT_BACK_MS = 60_000;
