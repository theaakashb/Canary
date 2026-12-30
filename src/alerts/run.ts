import type { DbAdapter } from "../db/types.ts";
import type { FetchLike } from "../scheduler/http-check.ts";
import { runTick, type TickOptions, type TickReport } from "../scheduler/tick.ts";
import { askAgent, type AgentOutcome } from "./agent.ts";
import { editTelegramMessage } from "./channels.ts";
import { deliverAlerts, runPool, type DeliveryReport } from "./deliver.ts";
import {
  DEGRADED_MESSAGE,
  NO_DEGRADED_STATE,
  SYNC_STALE_MESSAGE,
  nextDegradedState,
  readDegradedState,
  sendHeartbeat,
  writeDegradedState,
  type DegradedState,
  type HeartbeatOutcome,
} from "./heartbeat.ts";
import { sendReminders, type ReminderReport } from "./remind.ts";
import type { AlertLimits } from "./limits.ts";
import type { MailConnect } from "./smtp.ts";
import { prepareSync, runPreparedSync, syncStale, type PreparedSync } from "../sync/client.ts";
import type { ResolveHost } from "../sync/snapshot.ts";
import type { SyncOutState } from "../sync/state.ts";
import { copyIsOn } from "../sync/active.ts";
import { hasSyncUrl } from "../sync/url.ts";
import { syncCopiedChannels } from "../sync/channel.ts";

export interface ScheduledTickOptions extends TickOptions {
  alertLimits: AlertLimits;
  /** Opens the connections of email alerts. */
  connectMail?: MailConnect;
  /** External subrequests the whole invocation may make, redirects included. */
  subrequestLimit: number;
  /** The optional self-heartbeat URL; empty or missing means none. */
  heartbeatUrl?: string | undefined;
  /** The separate token for copying settings to the backup; unset means off. */
  syncToken?: string | undefined;
  /** The backup's address on the main Canary; unset means this Canary never sends. */
  syncUrl?: string | undefined;
  /** Resolves hostnames for deciding whether a pull check is at home (Node). */
  resolveHost?: ResolveHost;
  telegramApi?: string;
  /**
   * Takes the request to the owner's agent and the changes to old Telegram
   * messages instead of the tick waiting for them, so the next tick is never late (Node). They never reject.
   */
  background?: (work: Promise<unknown>) => void;
  log?: (message: string) => void;
}

export interface ScheduledTickReport {
  tick: TickReport;
  /** Null when the tick did not run, was stopped, or delivery failed on the database. */
  alerts: DeliveryReport | null;
  /** Missing when no monitor with reminders was down, or alerts did not run. */
  reminders?: ReminderReport;
  /** Null when no heartbeat was sent. */
  heartbeat: HeartbeatOutcome | null;
  /** Whether the heartbeat said `degraded`: the alerts could not be delivered. */
  degraded?: boolean;
  /** What came of asking the owner's agent; missing when it was not asked, or in the background. */
  agent?: AgentOutcome;
  /** Subrequests of the whole invocation: checks, alerts and the heartbeat. */
  subrequests: number;
}

/**
 * One scheduler tick, then, only if its write batch succeeded, the stored
 * alerts and then the self-heartbeat. A tick that throws (its write failed)
 * sends neither; a tick that did not get the lease leaves both to the tick
 * that holds it. Alerts get what is left of the subrequest limit after the
 * checks and the heartbeat, and never more than their own cap. The heartbeat
 * follows the alerts so it can say `degraded` when they cannot be delivered;
 * the hour of `degraded` after a given-up batch starts at the first heartbeat
 * that gets through, and is kept in the database so a restart keeps it.
 * After all of that, the owner's agent may be asked about a monitor whose
 * `down` was just delivered, if a subrequest is left. Last, the Telegram
 * messages of outages that are over are changed, with requests the alerts and
 * reminders left of their cap and nothing else needed.
 */
export async function runScheduledTick(adapter: DbAdapter, options: ScheduledTickOptions): Promise<ScheduledTickReport> {
  const copyActive = copyIsOn(options.syncToken, options.syncUrl);
  const heartbeatUrl = options.heartbeatUrl?.trim() ?? "";
  const tick = await runTick(adapter, {
    ...options,
    copyOn: copyActive,
    hasBackup: heartbeatUrl !== "" || hasSyncUrl(options.syncUrl),
  });
  const report: ScheduledTickReport = { tick, alerts: null, heartbeat: null, subrequests: tick.subrequests };
  if (!tick.ran || options.signal?.aborted) return report;

  const log = options.log ?? ((message: string) => console.warn(message));
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  // After the checks and right before sending: a backup with the copy on
  // moves copied monitors to the standby_for channel. Copy off or main: no
  // query at all.
  if (copyActive && !options.signal?.aborted) {
    try {
      await syncCopiedChannels(adapter, true);
    } catch (error) {
      log(`copied alert channels could not be updated: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const now = options.now ?? Date.now();
  let prepared: PreparedSync | null = null;
  try {
    prepared = await prepareSync(adapter, {
      token: options.syncToken,
      syncUrl: options.syncUrl,
      heartbeatUrl,
      fetch: doFetch,
      now,
      timeoutMs: options.alertLimits.timeoutMs,
      allowPrivateTargets: options.alertLimits.allowPrivateTargets,
      resolveHost: options.resolveHost,
      log,
    }, tick.syncOut);
  } catch (error) {
    log(`settings copy could not be prepared: ${error instanceof Error ? error.message : String(error)}`);
  }
  const syncDue = prepared !== null && prepared.configured && prepared.due;
  const left = options.subrequestLimit - tick.subrequests - (heartbeatUrl === "" ? 0 : 1) - (syncDue ? 1 : 0);
  let trouble: boolean;
  try {
    report.alerts = await deliverAlerts(adapter, {
      limits: options.alertLimits,
      maxSends: left,
      // A tick given a fixed start (tests) sends at that time too; otherwise now.
      now: options.now,
      fetch: doFetch,
      connectMail: options.connectMail,
      signal: options.signal,
      telegramApi: options.telegramApi,
      log,
      recordDegraded: heartbeatUrl !== "",
      copyOn: copyActive,
      syncUrlSet: hasSyncUrl(options.syncUrl),
    });
    report.subrequests += report.alerts.subrequests;
    trouble = report.alerts.trouble;
  } catch (error) {
    // The alerts stay stored, so a later tick sends them.
    trouble = true;
    log(`alert delivery failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // After the alerts and inside the same number of requests, so a reminder
  // never takes a new alert's place.
  if (tick.remind && report.alerts !== null && !options.signal?.aborted) {
    const used = report.alerts.subrequests;
    // The agent is asked about a new outage once, in this tick; a reminder can wait for the next.
    const forAgent = report.alerts.toldDown.length > 0 ? 1 : 0;
    try {
      report.reminders = await sendReminders(adapter, {
        limits: options.alertLimits,
        maxSends: Math.min(options.alertLimits.maxSends, left - forAgent) - used,
        mailStopped: report.alerts.mailStopped,
        now: tick.startedAt,
        fetch: doFetch,
        connectMail: options.connectMail,
        signal: options.signal,
        telegramApi: options.telegramApi,
        log,
        copyOn: copyActive,
        syncUrlSet: hasSyncUrl(options.syncUrl),
      });
      report.subrequests += report.reminders.subrequests;
    } catch (error) {
      log(`reminders failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let syncState: SyncOutState | null = prepared?.state ?? null;
  if (prepared !== null && syncDue && !options.signal?.aborted) {
    try {
      syncState = await runPreparedSync(adapter, prepared, {
        token: options.syncToken,
        syncUrl: options.syncUrl,
        heartbeatUrl,
        fetch: doFetch,
        now,
        timeoutMs: options.alertLimits.timeoutMs,
        allowPrivateTargets: options.alertLimits.allowPrivateTargets,
        resolveHost: options.resolveHost,
        log,
      });
      if (prepared.targetUrl !== undefined) report.subrequests += 1;
    } catch (error) {
      log(`settings copy failed to run: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (heartbeatUrl !== "" && !options.signal?.aborted) {
    // The degraded state: one settings row, read each tick, written only when it changes.
    let stored: DegradedState = { ...NO_DEGRADED_STATE };
    try {
      stored = await readDegradedState(adapter);
    } catch (error) {
      log(`degraded state could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    const before = nextDegradedState(stored, { now, trouble, sent: false });
    const syncProblem = syncStale(syncState, now, options.syncUrl);
    const degraded = before.degraded || syncProblem;
    report.heartbeat = await sendHeartbeat(heartbeatUrl, {
      fetch: doFetch,
      timeoutMs: options.alertLimits.timeoutMs,
      allowPrivateTargets: options.alertLimits.allowPrivateTargets,
      signal: options.signal,
      degraded,
      degradedMessage: before.degraded ? DEGRADED_MESSAGE : SYNC_STALE_MESSAGE,
    });
    report.degraded = degraded;
    if (report.heartbeat.requested) report.subrequests += 1;
    if (!report.heartbeat.ok) log(report.heartbeat.error);
    const next = nextDegradedState(stored, { now, trouble, sent: report.heartbeat.ok });
    if (next.changed) {
      try {
        await writeDegradedState(adapter, next.state);
      } catch (error) {
        log(`degraded state could not be stored: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const toldDown = report.alerts?.toldDown ?? [];
  if (toldDown.length > 0 && report.subrequests < options.subrequestLimit && !options.signal?.aborted) {
    const asking = askAgent(adapter, toldDown, {
      fetch: doFetch,
      now: options.now ?? Date.now(),
      timeoutMs: options.alertLimits.timeoutMs,
      allowPrivateTargets: options.alertLimits.allowPrivateTargets,
      signal: options.signal,
      log,
    });
    if (options.background) options.background(asking);
    else {
      const outcome = await asking;
      if (outcome !== null) {
        report.agent = outcome;
        report.subrequests += outcome.subrequests;
      }
    }
  }
  if (report.alerts !== null && report.alerts.edits.length > 0 && !options.signal?.aborted) {
    const unused = options.alertLimits.maxSends - report.alerts.subrequests - (report.reminders?.subrequests ?? 0);
    const edits = report.alerts.edits.slice(0, Math.max(0, Math.min(unused, options.subrequestLimit - report.subrequests)));
    // One request each, and never a second try: only how an old message looks depends on it.
    report.subrequests += edits.length;
    const editing = runPool(edits, options.alertLimits.concurrency, async ({ monitorId, destination, messageId, message }) => {
      const outcome = await editTelegramMessage(destination, messageId, message, {
        fetch: doFetch,
        timeoutMs: options.alertLimits.timeoutMs,
        allowPrivateTargets: options.alertLimits.allowPrivateTargets,
        telegramApi: options.telegramApi,
        signal: options.signal,
      });
      if (!outcome.ok) log(`the old Telegram message of monitor ${monitorId} was not changed: ${outcome.error}`);
    });
    if (options.background) options.background(editing);
    else await editing;
  }
  return report;
}
