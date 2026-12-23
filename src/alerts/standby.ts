import type { MonitorRecord, MonitorState } from "../state/engine.ts";

/*
 * Backup mode. With the setting `standby_for` naming a push monitor (the one
 * the main Canary's self-heartbeat reaches), this Canary is a quiet backup:
 *
 * - While the main one is alive (that monitor `up` and within its deadline),
 *   alerts of other monitors are held: not claimed, not sent, no attempt used.
 *   A held alert is deleted only once the main one has been heard at least
 *   `HOLD_MS` after the change, because the main one then had that long to
 *   see and report the change itself. A failure just before the main one dies
 *   is therefore still sent once its silence is noticed.
 * - In every other case this Canary sends: the main one silent past its
 *   deadline, `degraded` (it cannot deliver its alerts), never heard, paused,
 *   deleted, or no longer a push monitor.
 * - When the main one is silent and no other sender has reported since
 *   ("dark": probably the home connection or power), the alerts of push
 *   monitors wait until some sender is heard again, so one message says what
 *   happened instead of one per silent sender. Pull checks still alert.
 * - A monitor whose failure this Canary delivered is never held, so its
 *   recovery is reported too.
 * - The main-watching monitor's own alerts are never held.
 *
 * Nothing here is kept in memory: every decision is made again each tick from
 * the stored rows, so it survives restarts and is the same on D1 and SQLite.
 */

/** A held alert is deleted once the main Canary was heard this long after the change. */
export const HOLD_MS = 5 * 60_000;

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
  "id" | "type" | "paused" | "state" | "own_state" | "own_message" | "own_at" | "interval_seconds" | "grace_seconds"
>;

export interface StandbyView {
  /** The main-watching monitor; its alerts are never held. */
  mainId: string;
  /** The main Canary is up and within its deadline: other monitors' alerts are held. */
  alive: boolean;
  /** When the main Canary was last heard, or null if never. */
  heardAt: number | null;
  /**
   * The main one missed its deadline, no other sender has reported since,
   * and at least one other sender has missed its own deadline too.
   */
  dark: boolean;
  /** Another sender was heard after the main one went quiet. */
  reporting: boolean;
}

/** Whether a push monitor is silent past its own deadline: its last push missed. */
function missed(monitor: StandbyMonitor): boolean {
  return monitor.own_state === "down" && monitor.own_message === "missed push";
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
    return { mainId, alive: false, heardAt: null, dark: false, reporting: false };
  }
  const heardAt = main.own_at;
  const deadline = heardAt === null ? null : heardAt + (main.interval_seconds + main.grace_seconds) * 1000;
  const alive = main.state === "up" && deadline !== null && now <= deadline;
  let reporting = false;
  let otherMissed = false;
  for (const monitor of monitors.values()) {
    if (monitor.id === mainId || monitor.type !== "push" || monitor.paused || monitor.own_at === null) continue;
    if (heardAt !== null && monitor.own_at > heardAt + STILL_REPORTING_MARGIN_MS) reporting = true;
    if (missed(monitor)) otherMissed = true;
  }
  // Senders that are simply not due yet say nothing: then it is unclear, and this Canary sends.
  const dark = !alive && heardAt !== null && missed(main) && otherMissed && !reporting;
  return { mainId, alive, heardAt, dark, reporting };
}

export type HoldDecision =
  /** Send as usual. */
  | { hold: false }
  /** Keep the queue for a later tick; delete its alerts up to `dropTo` (0: none), which the main one reported. */
  | { hold: true; dropTo: number };

/**
 * Whether one monitor's waiting alerts (oldest first) are held. `open` says
 * whether a batch is already being sent: it is finished as usual, so a
 * message the backup started always ends. `sentState` is the last state this
 * Canary delivered for the monitor.
 */
export function holdDecision(
  view: StandbyView | null,
  monitor: Pick<StandbyMonitor, "id" | "type">,
  rows: readonly { id: number; created_at: number }[],
  open: boolean,
  sentState: MonitorState | null,
): HoldDecision {
  if (view === null || monitor.id === view.mainId || open) return { hold: false };
  // This Canary reported a failure: report the rest, up to the recovery.
  if (sentState !== null && sentState !== "up") return { hold: false };
  if (view.dark && monitor.type === "push") return { hold: true, dropTo: 0 };
  if (!view.alive || view.heardAt === null) return { hold: false };
  let dropTo = 0;
  for (const row of rows) {
    if (row.created_at + HOLD_MS > view.heardAt) break;
    dropTo = row.id;
  }
  return { hold: true, dropTo };
}

/**
 * The line added to the main-watching monitor's own message: what its newest
 * change means for this backup, from what it sees now.
 */
export function mainNote(view: StandbyView, main: StandbyMonitor | undefined, latest: MonitorState): string {
  if (latest === "up") return "The main Canary reports again. This backup holds its alerts again.";
  if (latest === "degraded") return "The main Canary reports degraded: it may not be able to deliver its alerts. This backup is alerting.";
  if (main === undefined || !missed(main)) return "The main Canary reports down. This backup is alerting.";
  if (view.dark) {
    return "Silent, and nothing else at home reports: probably internet or power. This backup alerts for its web checks; missed pushes wait until a sender reports again.";
  }
  if (view.reporting) return "Silent. Other senders still report, so the main Canary or its machine is down. This backup is alerting.";
  return "Silent. This backup is alerting.";
}
