import type { DbAdapter } from "../db/types.ts";
import type { FetchLike } from "./http-check.ts";
import { NODE_ALERT_LIMITS, type AlertLimits } from "../alerts/limits.ts";
import { runScheduledTick, type ScheduledTickReport } from "../alerts/run.ts";
import { insecureFetch } from "./insecure-fetch.ts";
import { NODE_LIMITS, NODE_TICK_MS, type TickLimits } from "./limits.ts";
import {
  CLOCK_STEP_MS,
  clearActiveClockStep,
  restoreClockTracker,
  startClockTracker,
  stopClockTracker,
  updateClockTracker,
} from "./clock-tracker.ts";
import type { TickReport } from "./tick.ts";

export interface NodeScheduler {
  /**
   * Stop the timer. A running tick starts no new checks, drops the ones in
   * flight, writes what finished and releases its lease; resolves after that.
   */
  stop(): Promise<void>;
}

export interface NodeSchedulerOptions {
  periodMs?: number;
  limits?: TickLimits;
  alertLimits?: AlertLimits;
  /** The optional self-heartbeat URL, sent after every tick whose write succeeded. */
  heartbeatUrl?: string;
  telegramApi?: string;
  fetch?: FetchLike;
  /** For monitors with `ignore_tls`; defaults to `insecureFetch`. Never used for alerts or the heartbeat. */
  insecureFetch?: FetchLike;
  /** Wall clock; defaults to `Date.now`. */
  clock?: () => number;
  /** Monotonic clock; defaults to `performance.now`. */
  monotonic?: () => number;
  onTick?: (report: TickReport, sent: ScheduledTickReport) => void;
  onError?: (error: unknown) => void;
}

/**
 * The in-process timer for the Node target. A tick starts every `periodMs`
 * (10 s), measured from the previous tick's start; a tick that runs longer
 * delays the next one, so two never overlap in one process. The lease in the
 * database also keeps a second process on the same file from overlapping.
 */
export function startNodeScheduler(adapter: DbAdapter, options: NodeSchedulerOptions = {}): NodeScheduler {
  const periodMs = options.periodMs ?? NODE_TICK_MS;
  const limits = options.limits ?? NODE_LIMITS;
  const onError = options.onError ?? ((error: unknown) => console.error("scheduler tick failed:", error));
  const wall = options.clock ?? Date.now;
  const monotonic = options.monotonic ?? (() => performance.now());
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let lastWall: number | undefined;
  let lastMono: number | undefined;
  startClockTracker(wall, monotonic);

  const tick = (): void => {
    timer = undefined;
    if (controller.signal.aborted) return;
    const started = wall();
    const mono = monotonic();
    const previousWall = lastWall;
    const previousMono = lastMono;
    // Wall time advancing more than monotonic time between tick starts is a
    // step forward; the extra wall interval did not actually elapse.
    let clockStep: { from: number; to: number } | null = null;
    if (lastWall !== undefined && lastMono !== undefined) {
      const monoDelta = mono - lastMono;
      const wallDelta = started - lastWall;
      if (wallDelta - monoDelta > CLOCK_STEP_MS) {
        clockStep = { from: lastWall + monoDelta, to: started };
      }
    }
    lastWall = started;
    lastMono = mono;
    updateClockTracker(started, mono, clockStep);
    let succeeded = false;
    running = runScheduledTick(adapter, {
      limits,
      alertLimits: options.alertLimits ?? NODE_ALERT_LIMITS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl: options.heartbeatUrl,
      telegramApi: options.telegramApi,
      fetch: options.fetch,
      insecureFetch: options.insecureFetch ?? insecureFetch,
      signal: controller.signal,
      now: started,
      target: "node",
      clockStep,
      alertNow: null,
    })
      .then((report) => {
        succeeded = true;
        options.onTick?.(report.tick, report);
      }, onError)
      .finally(() => {
        running = undefined;
        if (!succeeded) {
          // The repair did not land: compare from the previous tick again so
          // the next tick sees the same step.
          lastWall = previousWall;
          lastMono = previousMono;
          restoreClockTracker(previousWall, previousMono);
        } else {
          clearActiveClockStep();
        }
        if (controller.signal.aborted) return;
        const wait = Math.max(0, started + periodMs - wall());
        timer = setTimeout(tick, Math.min(periodMs, wait));
      });
  };
  timer = setTimeout(tick, 0);

  return {
    async stop() {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      await running;
      stopClockTracker();
    },
  };
}
