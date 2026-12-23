import type { DbAdapter } from "../db/types.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import { runTick, type TickOptions, type TickReport } from "../scheduler/tick.ts";
import { deliverAlerts, type DeliveryReport } from "./deliver.ts";
import {
  NO_DEGRADED_STATE,
  nextDegradedState,
  readDegradedState,
  sendHeartbeat,
  writeDegradedState,
  type DegradedState,
  type HeartbeatOutcome,
} from "./heartbeat.ts";
import type { AlertLimits } from "./limits.ts";

export interface ScheduledTickOptions extends TickOptions {
  alertLimits: AlertLimits;
  /** External subrequests the whole invocation may make, redirects included. */
  subrequestLimit: number;
  /** The optional self-heartbeat URL; empty or missing means none. */
  heartbeatUrl?: string | undefined;
  telegramApi?: string;
  log?: (message: string) => void;
}

export interface ScheduledTickReport {
  tick: TickReport;
  /** Null when the tick did not run, was stopped, or delivery failed on the database. */
  alerts: DeliveryReport | null;
  /** Null when no heartbeat was sent. */
  heartbeat: HeartbeatOutcome | null;
  /** Whether the heartbeat said `degraded`: the alerts could not be delivered. */
  degraded?: boolean;
  /** Subrequests of the whole invocation: checks, alerts and the heartbeat. */
  subrequests: number;
}

/**
 * One scheduler tick, then, only if its write batch succeeded, the stored
 * alerts and then the self-heartbeat. A tick that throws (its write failed)
 * sends neither; a tick that did not get the lease leaves both to the tick
 * that holds it. Alerts get what is left of the subrequest limit after the
 * checks and the heartbeat, and never more than their own cap. The heartbeat
 * goes last so it can say `degraded` when the alerts cannot be delivered;
 * the hour of `degraded` after a given-up batch starts at the first heartbeat
 * that gets through, and is kept in the database so a restart keeps it.
 */
export async function runScheduledTick(adapter: DbAdapter, options: ScheduledTickOptions): Promise<ScheduledTickReport> {
  const tick = await runTick(adapter, options);
  const report: ScheduledTickReport = { tick, alerts: null, heartbeat: null, subrequests: tick.subrequests };
  if (!tick.ran || options.signal?.aborted) return report;

  const log = options.log ?? ((message: string) => console.warn(message));
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const heartbeatUrl = options.heartbeatUrl?.trim() ?? "";
  const left = options.subrequestLimit - tick.subrequests - (heartbeatUrl === "" ? 0 : 1);
  const now = options.now ?? Date.now();
  let trouble: boolean;
  try {
    report.alerts = await deliverAlerts(adapter, {
      limits: options.alertLimits,
      maxSends: left,
      // A tick given a fixed start (tests) sends at that time too; otherwise now.
      now: options.now,
      fetch: doFetch,
      signal: options.signal,
      telegramApi: options.telegramApi,
      log,
    });
    report.subrequests += report.alerts.subrequests;
    trouble = report.alerts.trouble;
  } catch (error) {
    // The alerts stay stored, so a later tick sends them.
    trouble = true;
    log(`alert delivery failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (heartbeatUrl !== "" && !options.signal?.aborted) {
    // The degraded state: one settings row, read each tick, written only when it changes.
    let stored: DegradedState = { ...NO_DEGRADED_STATE };
    try {
      stored = await readDegradedState(adapter);
    } catch (error) {
      log(`degraded state could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    const gaveUp = (report.alerts?.gaveUp ?? 0) > 0;
    const before = nextDegradedState(stored, { now, trouble, gaveUp, sent: false });
    report.heartbeat = await sendHeartbeat(heartbeatUrl, {
      fetch: doFetch,
      timeoutMs: options.alertLimits.timeoutMs,
      allowPrivateTargets: options.alertLimits.allowPrivateTargets,
      signal: options.signal,
      degraded: before.degraded,
    });
    report.degraded = before.degraded;
    if (report.heartbeat.requested) report.subrequests += 1;
    if (!report.heartbeat.ok) log(report.heartbeat.error);
    const next = nextDegradedState(stored, { now, trouble, gaveUp, sent: report.heartbeat.ok });
    if (next.changed) {
      try {
        await writeDegradedState(adapter, next.state);
      } catch (error) {
        log(`degraded state could not be stored: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return report;
}
