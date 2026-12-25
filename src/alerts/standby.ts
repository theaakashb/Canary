import { DEFAULT_FAILURES_FOR_DOWN } from "../scheduler/limits.ts";
import type { MonitorRecord, MonitorState } from "../state/engine.ts";

/*
 * Backup mode. With the setting `standby_for` naming a push monitor (the one
 * the main Canary's self-heartbeat reaches), this Canary is a quiet backup.
 * Every decision is made again each tick from stored rows only, so nothing
 * is kept in memory: it survives restarts and is the same on D1 and SQLite.
 *
 * The main Canary is ALIVE while that monitor is unpaused, `up`, and within
 * its deadline (last own push + interval + grace). `aliveSince` is when it
 * last became `up` (the monitor's `up_since` column, written in the row
 * update of that change, so it costs no extra write).
 *
 * RULE 1, holding and dropping. D is the time the main one can be gone
 * without this backup knowing: the larger of 5 minutes and the main-watching
 * monitor's own interval + grace, plus 30 s for the stored push lag (a
 * repeated push is not written, so the backup's last stored push can be up to
 * 30 s earlier than the last real one). With H = D for a push monitor and, for
 * a pull check, D + the monitor's interval once for each failed check it needs
 * after the first, at least once (the main one may notice that much later):
 *
 * - Main not alive: send now, except rule 2.
 * - Main alive: hold until it has been alive without a break for H, counted
 *   from the later of the change and `aliveSince`. Then:
 *   - change at or after `aliveSince`: the main one was there the whole
 *     time, so delete the alert;
 *   - change before `aliveSince`: the main one may never have been able to
 *     tell it. Send it if the monitor is still failing; delete it if it has
 *     recovered and nothing about that failure was sent.
 * - Held alerts are never claimed, so they use no attempt and no row. If the
 *   main one stops being alive during the hold, they go out at once.
 * - A monitor whose last delivered state is not `up` is never held: a
 *   failure this backup reported is always followed by its recovery.
 * - A waiting failure is never deleted when this backup's last message about
 *   the monitor was a recovery (`sent_state` `up`), the monitor is still
 *   failing, and the failure came less than H after the later of
 *   `aliveSince` and the monitor's last change to `up` before that failure:
 *   the main one may not have seen that recovery, so it may say nothing. It
 *   is sent instead. One double is accepted; silence is not. The last `up`
 *   is the one before it in the queue, otherwise `up_since` if not later
 *   than the failure, otherwise the newest `up` in `events` at or before it
 *   (one read, only in that case). When held alerts are deleted because the
 *   main one was there, a `sent_state` of `up` is cleared only if a deleted
 *   alert is an `up` with nothing newer waiting, or a failure at or after
 *   the same moment (`toldUpSeenAt`). That moment is never later than
 *   4 x H after `aliveSince`, so every repeat ends by then.
 * - The main-watching monitor's own alerts are never held.
 *
 * RULE 2, dark. Home is dark when the main one missed its deadline, no other
 * sender has reported since it went quiet, and at least one other sender that
 * was still within its deadline when the main one was last heard has missed
 * its own deadline now. A sender silent since long before the main one went
 * quiet is no evidence of a home outage. In the dark, the alerts of push
 * monitors that missed their push wait, but only while the owner was told
 * they wait: the main one's own `down` message is still on its way (queued,
 * with attempts left), or its last delivered message said so (`sent_note`
 * "dark"). In every other case they are sent.
 */

/** The shortest H: how long the main Canary has to report a change. */
export const HOLD_MIN_MS = 5 * 60_000;

/**
 * Added to D for the stored push lag: repeated pushes are not written, so the
 * main monitor's last stored push can be up to 30 s after the last real one.
 */
export const STORED_PUSH_LAG_MS = 30_000;

/**
 * Another sender counts as still reporting when it was heard this long after
 * the main one was last heard. The main one's last stored push can lag its
 * last real one by up to 30 s (repeated pushes are not written), and a sender
 * that pushed a few seconds later may have died at the same moment.
 */
export const STILL_REPORTING_MARGIN_MS = 60_000;

/** The monitor columns delivery reads for backup mode, besides the notification settings. */
export type StandbyMonitor = Pick<
  MonitorRecord,
  | "id"
  | "type"
  | "paused"
  | "state"
  | "own_state"
  | "own_message"
  | "own_at"
  | "interval_seconds"
  | "grace_seconds"
  | "notify_type"
  | "up_since"
> & {
  /** Present on monitor rows; optional for callers that build the view by hand. */
  copied_from?: string | null;
  failures_for_down?: number;
};

/** The main one missed its own push deadline: it is silent, not pushed `down`. */
export function missed(monitor: StandbyMonitor): boolean {
  return monitor.own_state === "down" && monitor.own_message === "missed push";
}

function deadlineOf(monitor: StandbyMonitor): number | null {
  return monitor.own_at === null ? null : monitor.own_at + (monitor.interval_seconds + monitor.grace_seconds) * 1000;
}

export interface StandbyView {
  /** The main-watching monitor. */
  mainId: string;
  /** It is up and within its deadline: other monitors' alerts are held. */
  alive: boolean;
  /** When the main Canary was last heard, or null if never. */
  heardAt: number | null;
  /** Home is dark: the main one is silent, nobody reported since, and another sender stopped too. */
  dark: boolean;
  /** Another sender was heard after the main one went quiet. */
  reporting: boolean;
  /**
   * D: the larger of 5 minutes and the main-watching monitor's interval +
   * grace, plus the stored push lag. A push monitor's hold is D; a web
   * check's adds its interval, once for each failed check it needs after the first.
   */
  holdMs: number;
}

/**
 * What backup mode sees at `now`, or null when it is off (`standby_for`
 * unset). A main-watching monitor that is gone, paused or not a push monitor
 * leaves backup mode on (messages say they come from the backup) but never
 * alive, so nothing is held.
 */
export function standbyView(
  mainId: string | null,
  monitors: ReadonlyMap<string, StandbyMonitor>,
  now: number,
): StandbyView | null {
  if (mainId === null) return null;
  const main = monitors.get(mainId);
  if (main === undefined || main.type !== "push" || main.paused) {
    return { mainId, alive: false, heardAt: null, dark: false, reporting: false, holdMs: HOLD_MIN_MS + STORED_PUSH_LAG_MS };
  }
  // How long the main one can be gone before this backup knows: its deadline,
  // plus the lag its stored last push can have.
  const holdMs = Math.max(HOLD_MIN_MS, (main.interval_seconds + main.grace_seconds) * 1000) + STORED_PUSH_LAG_MS;
  const heardAt = main.own_at;
  const deadline = deadlineOf(main);
  // The engine marks a push monitor missed at the tick where now reaches its deadline.
  const alive = main.state === "up" && deadline !== null && now < deadline;
  const silent = missed(main) && heardAt !== null && deadline !== null && now >= deadline;
  let reporting = false;
  let stoppedToo = false;
  for (const monitor of monitors.values()) {
    if (monitor.id === mainId || monitor.type !== "push" || monitor.paused || monitor.own_at === null) continue;
    if (heardAt !== null && monitor.own_at > heardAt + STILL_REPORTING_MARGIN_MS) reporting = true;
    // Still within its deadline when the main one was last heard, and missed now.
    if (heardAt !== null && missed(monitor) && (deadlineOf(monitor) ?? 0) > heardAt) stoppedToo = true;
  }
  const dark = silent && heardAt !== null && stoppedToo && !reporting;
  return { mainId, alive, heardAt, dark, reporting, holdMs };
}

/**
 * Whether the owner was told that missed pushes wait (rule 2): the main
 * monitor's own `down` message is still on its way (queued, a usable channel,
 * with attempts left), or its last delivered message said so (`sent_note`
 * "dark"). `mainHasChannel` is false when the main monitor has no channel or
 * one delivery always refuses.
 */
export function darkAnnounced(
  view: StandbyView,
  states: ReadonlyMap<string, { attempts: number; tried_upto: number | null; sent_note: string | null }>,
  waiting: readonly { monitor_id: string; to_state: MonitorState }[],
  maxAttempts: number,
  mainHasChannel: boolean,
): boolean {
  const state = states.get(view.mainId);
  if (state?.sent_note === "dark") return true;
  if (!mainHasChannel) return false;
  if (!waiting.some((row) => row.monitor_id === view.mainId && row.to_state === "down")) return false;
  if (state === undefined) return true; // queued, no send tried yet
  if (state.tried_upto === null) return true; // no batch open
  return state.attempts < maxAttempts;
}

/**
 * What backup mode holds on this Canary, decided in one place. First match wins:
 * - `none`: `standby_for` is unset or `SYNC_URL` is set; or a copy waits for
 *   confirmation (`sync_in.pending_confirm`); or the owner confirmed a new or
 *   empty main and no copy from it has succeeded yet
 *   (`sync_in.confirmed_awaiting_copy`); or the copy was received before and
 *   is off now. Nothing is held: alerts go out at once.
 * - `main`: the copy is not on here and no copy was ever received
 *   (`sync_in.last_success_at` is empty). Backup mode holds, drops and sends
 *   monitors made by hand exactly as it did before the copy existed.
 * - `copy`: the copy is on here. Only copied monitors are held.
 */
export type BackupHold = "none" | "main" | "copy";

export interface BackupHoldInput {
  standbyFor: string | null;
  syncUrlSet: boolean;
  pendingConfirm: boolean;
  /** The owner confirmed a new or empty main; its first successful copy has not arrived yet. */
  confirmedAwaitingCopy: boolean;
  copyOn: boolean;
  receivedCopy: boolean;
}

export function backupHold(input: BackupHoldInput): BackupHold {
  if (input.standbyFor === null || input.syncUrlSet) return "none";
  if (input.pendingConfirm || input.confirmedAwaitingCopy) return "none";
  if (!input.copyOn && !input.receivedCopy) return "main";
  if (input.copyOn) return "copy";
  return "none";
}

export interface HoldInput {
  view: StandbyView;
  /** What backup mode holds here, from `backupHold`. */
  hold: BackupHold;
  monitor: StandbyMonitor;
  /** The waiting alerts carried by one message, oldest first. */
  rows: readonly { id: number; created_at: number; to_state: MonitorState }[];
  /** A batch is already being sent for this monitor: it is finished as usual. */
  open: boolean;
  /** The last state this Canary delivered for the monitor. */
  sentState: MonitorState | null;
  /** When the main one last became up; null when unknown or not alive. */
  aliveSince: number | null;
  now: number;
  /** Rule 2: the owner was told that missed pushes wait. */
  darkAnnounced: boolean;
  /**
   * The newest `up` in `events` at or before each failure, by alert id, for
   * the failures that asked for it in `lookups`. Read only when needed.
   */
  eventUps?: ReadonlyMap<number, number | null>;
}

export interface HoldDecision {
  /** Send the queue now, all of it. */
  send: boolean;
  /** Waiting alerts to delete without a count: the main Canary reported them. */
  dropIds: number[];
  /** The queue waits because home is dark (rule 2). */
  dark: boolean;
  /** Clear a `sent_state` of `up` with the deletes: the main one has seen that recovery. */
  clearToldUp?: boolean;
  /**
   * Failures whose last `up` is neither in the queue nor `up_since`: read
   * the newest `up` in `events` at or before each, and decide again with
   * `eventUps`. Nothing is decided while this is not empty.
   */
  lookups?: { id: number; created_at: number }[];
}

const SEND: HoldDecision = { send: true, dropIds: [], dark: false };

/** How many H after `aliveSince` a told recovery stops counting. */
export const TOLD_UP_LIMIT = 4;

/**
 * When the main one has seen the recovery this backup told, for a failure
 * whose last `up` before it was at `upBefore` (null when none is known): H
 * after the later of that `up` and `aliveSince`, and never later than
 * 4 x H after `aliveSince`, so every repeat ends.
 */
export function toldUpSeenAt(upBefore: number | null, aliveSince: number, hold: number): number {
  return Math.min(Math.max(upBefore ?? Number.NEGATIVE_INFINITY, aliveSince) + hold, aliveSince + TOLD_UP_LIMIT * hold);
}

/**
 * Whether one monitor's waiting alerts are held, and which are deleted now.
 * The caller handles an open batch itself, never calling this for one.
 */
export function holdDecision(input: HoldInput): HoldDecision {
  const { view, hold, monitor, rows, open, sentState, now } = input;
  if (hold === "none") return SEND;
  if (open) return SEND;
  if (monitor.id === view.mainId) return SEND;
  const copied = monitor.copied_from !== null && monitor.copied_from !== undefined;
  // Before any copy was received, backup mode holds monitors made by hand as
  // it always did; a copied row sends at once. With the copy on, only copied
  // monitors are held, and a monitor made here by hand always alerts at once.
  if (hold === "main" && copied) return SEND;
  if (hold === "copy" && !copied) return SEND;
  // This Canary reported a failure: report the rest, up to the recovery.
  if (sentState !== null && sentState !== "up") return SEND;
  if (view.alive) {
    const aliveSince = input.aliveSince ?? Number.NEGATIVE_INFINITY;
    // A main one that just returned counts every failure itself, the first at
    // once; one that was there all along can be a whole interval behind.
    const intervals = monitor.type === "push" ? 0 : Math.max(1, (monitor.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN) - 1);
    const hold = intervals * monitor.interval_seconds * 1000 + view.holdMs;
    const failing = monitor.state !== "up";
    // This backup's last message about the monitor said it recovered. The
    // main one has seen that recovery only once it was alive, with the
    // monitor up, for H. A failure before that (for example as the main one
    // returns) that is still going on may go untold by it, so it is sent,
    // never deleted. The `up` that counts is the last one before the failure:
    // the `up` before it in this queue; otherwise `up_since` if not later
    // than it; otherwise the newest `up` in `events` at or before it.
    const toldUp = sentState === "up";
    const upSince = monitor.up_since ?? null;
    let queuedUp: number | null = null;
    const dropIds: number[] = [];
    const lookups: { id: number; created_at: number }[] = [];
    let clearToldUp = false;
    for (const [index, row] of rows.entries()) {
      const before = queuedUp;
      if (row.to_state === "up") queuedUp = row.created_at;
      if (now < Math.max(row.created_at, aliveSince) + hold) continue; // still held
      const failure = row.to_state !== "up";
      let seenAt = Number.NEGATIVE_INFINITY; // when the main one has seen the last `up` before this failure
      if (toldUp && failure) {
        let upBefore: number | null = before ?? (upSince !== null && upSince <= row.created_at ? upSince : null);
        // From 4 x H after `aliveSince` the last `up` no longer matters: no read.
        if (upBefore === null && row.created_at < aliveSince + TOLD_UP_LIMIT * hold) {
          if (input.eventUps === undefined || !input.eventUps.has(row.id)) {
            lookups.push({ id: row.id, created_at: row.created_at });
            continue;
          }
          upBefore = input.eventUps.get(row.id) ?? null;
        }
        seenAt = toldUpSeenAt(upBefore, aliveSince, hold);
        if (failing && row.created_at < seenAt) return SEND;
      }
      if (row.created_at >= aliveSince) {
        // The main one was alive the whole time and had its chance to report it.
        dropIds.push(row.id);
      } else if (failing) {
        // Raised before the main one became alive again: it may never have been able to tell it.
        return SEND;
      } else {
        // Recovered, and nothing about that failure was sent.
        dropIds.push(row.id);
      }
      // The main one has seen the recovery this backup told once it deletes
      // an `up` with nothing newer waiting, or a failure at or after
      // `toldUpSeenAt`.
      if (toldUp && dropIds[dropIds.length - 1] === row.id) {
        if (failure ? row.created_at >= seenAt : index === rows.length - 1) clearToldUp = true;
      }
    }
    if (lookups.length > 0) return { send: false, dropIds: [], dark: false, lookups };
    return { send: false, dropIds, dark: false, ...(clearToldUp ? { clearToldUp: true } : {}) };
  }
  if (view.dark && input.darkAnnounced && monitor.type === "push" && missed(monitor)) {
    return { send: false, dropIds: [], dark: true };
  }
  return SEND;
}

/** Which note a message from the backup carries, and its text. */
export type NoteKind = "back" | "degraded" | "down" | "dark" | "alerting" | "silent";

export interface MainNote {
  kind: NoteKind;
  text: string;
}

/**
 * The line added to the main-watching monitor's own message: what its newest
 * change means for this backup, from what it sees now. `darkWaiting` is the
 * number of push monitors whose missed pushes wait in the dark.
 */
function notWatchedText(unwatched: { home: number; selfSigned: number }): string {
  const parts: string[] = [];
  if (unwatched.home > 0) {
    parts.push(`${unwatched.home} ${unwatched.home === 1 ? "check" : "checks"} at home ${unwatched.home === 1 ? "isn't" : "aren't"} being watched.`);
  }
  if (unwatched.selfSigned > 0) {
    parts.push(`${unwatched.selfSigned} ${unwatched.selfSigned === 1 ? "check" : "checks"} with unverified certificates ${unwatched.selfSigned === 1 ? "isn't" : "aren't"} being watched.`);
  }
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

export function mainNote(
  view: StandbyView,
  main: StandbyMonitor | undefined,
  latest: MonitorState,
  darkWaiting: number,
  unwatched: { home: number; selfSigned: number } = { home: 0, selfSigned: 0 },
  hold: BackupHold = "main",
  pendingConfirm = false,
): MainNote {
  if (latest === "up") {
    if (hold !== "none") {
      return { kind: "back", text: "The main Canary reports again. This backup holds its alerts again." };
    }
    if (pendingConfirm) {
      return {
        kind: "back",
        text: "The main Canary reports again. A copy waits for confirmation in Settings; this backup keeps alerting.",
      };
    }
    return { kind: "back", text: "The main Canary reports again. This backup is alerting." };
  }
  if (latest === "degraded") {
    return { kind: "degraded", text: "The main Canary reports degraded: it may not be able to deliver its alerts or copy its settings. This backup is alerting." };
  }
  if (main === undefined || !missed(main)) {
    return { kind: "down", text: "The main Canary reports down. This backup is alerting." };
  }
  const notWatched = notWatchedText(unwatched);
  if (view.dark) {
    const waiting =
      darkWaiting > 0
        ? ` Missed pushes wait until a sender reports again: ${darkWaiting} push ${darkWaiting === 1 ? "monitor" : "monitors"}.`
        : "";
    return {
      kind: "dark",
      text: `Silent, and nothing else at home reports: probably internet or power. This backup alerts for its web checks.${waiting}${notWatched}`,
    };
  }
  if (view.reporting) {
    return {
      kind: "alerting",
      text: `Silent. Other senders still report, so the main Canary or its machine is down. This backup is alerting.${notWatched}`,
    };
  }
  return { kind: "silent", text: `Silent. This backup is alerting.${notWatched}` };
}
