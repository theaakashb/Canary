/**
 * Process-local clock step tracking for the Node target. The Node timer
 * compares wall time with monotonic time; a forward step leaves a window of
 * wall time that did not really elapse. Push requests in the same process can
 * ask for that window so a push racing the step uses the same not-running
 * rule as the tick. Nothing is registered on Cloudflare, so it is a no-op
 * there.
 */

/** Wall time stepping forward by more than this between ticks is a clock step. */
export const CLOCK_STEP_MS = 1_000;

export interface ClockStepWindow {
  from: number;
  to: number;
}

interface Tracker {
  wall: () => number;
  monotonic: () => number;
  lastWall: number | undefined;
  lastMono: number | undefined;
  active: ClockStepWindow | null;
}

let tracker: Tracker | null = null;

/** Register the Node timer's clocks. */
export function startClockTracker(wall: () => number, monotonic: () => number): void {
  tracker = { wall, monotonic, lastWall: undefined, lastMono: undefined, active: null };
}

/** Record the current tick start and any forward step it found. */
export function updateClockTracker(
  lastWall: number,
  lastMono: number,
  step: ClockStepWindow | null,
): void {
  if (tracker === null) return;
  tracker.lastWall = lastWall;
  tracker.lastMono = lastMono;
  tracker.active = step;
}

/** A failed tick did not apply the step; keep the previous tick's clocks. */
export function restoreClockTracker(lastWall: number | undefined, lastMono: number | undefined): void {
  if (tracker === null) return;
  tracker.lastWall = lastWall;
  tracker.lastMono = lastMono;
  tracker.active = null;
}

/** The tick has applied the step; pushes from now on see repaired rows. */
export function clearActiveClockStep(): void {
  if (tracker !== null) tracker.active = null;
}

/** The scheduler stopped; push routes no longer need the tracker. */
export function stopClockTracker(): void {
  tracker = null;
}

/**
 * The wall interval of a forward clock step, if one happened since the last
 * tick or the current tick found one. Null when the clock did not step.
 */
export function pendingClockStep(now: number): ClockStepWindow | null {
  if (tracker === null) return null;
  if (tracker.active !== null) return tracker.active;
  if (tracker.lastWall === undefined || tracker.lastMono === undefined) return null;
  const expected = tracker.lastWall + (tracker.monotonic() - tracker.lastMono);
  if (now - expected > CLOCK_STEP_MS) return { from: expected, to: now };
  return null;
}
