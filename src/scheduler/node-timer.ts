import type { DbAdapter } from "../db/types.ts";
import type { FetchLike } from "./http-check.ts";
import { NODE_ALERT_LIMITS, type AlertLimits } from "../alerts/limits.ts";
import { nodeMail } from "../alerts/node-mail.ts";
import { runScheduledTick, type ScheduledTickReport } from "../alerts/run.ts";
import { nodeConnect } from "./node-connect.ts";
import { insecureFetch } from "./insecure-fetch.ts";
import { nodeFetch } from "./node-fetch.ts";
import { NODE_LIMITS, NODE_TICK_MS, type TickLimits } from "./limits.ts";
import type { CheckTools, TickReport } from "./tick.ts";
import type { ResolveHost } from "../sync/snapshot.ts";

/** What Docker/Node checks with, in a tick and on request. */
export const NODE_CHECK_TOOLS: CheckTools = { limits: NODE_LIMITS, fetch: nodeFetch, insecureFetch, connect: nodeConnect };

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
  /** The separate token for copying settings to the backup; unset means off. */
  syncToken?: string;
  /** The backup's address on the main Canary; unset means this Canary never sends. */
  syncUrl?: string;
  /** Resolves hostnames for deciding whether a pull check is at home. */
  resolveHost?: ResolveHost;
  telegramApi?: string;
  /** Defaults to `nodeFetch`, which also reads certificate end dates. */
  fetch?: FetchLike;
  /** For monitors with `ignore_tls`; defaults to `insecureFetch`. Never used for alerts or the heartbeat. */
  insecureFetch?: FetchLike;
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
  const limits = options.limits ?? NODE_CHECK_TOOLS.limits;
  const onError = options.onError ?? ((error: unknown) => console.error("scheduler tick failed:", error));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let background: Promise<void> = Promise.resolve();

  const tick = (): void => {
    timer = undefined;
    if (controller.signal.aborted) return;
    const started = Date.now();
    running = runScheduledTick(adapter, {
      limits,
      alertLimits: options.alertLimits ?? NODE_ALERT_LIMITS,
      subrequestLimit: Number.POSITIVE_INFINITY,
      heartbeatUrl: options.heartbeatUrl,
      syncToken: options.syncToken,
      syncUrl: options.syncUrl,
      resolveHost: options.resolveHost,
      telegramApi: options.telegramApi,
      fetch: options.fetch ?? NODE_CHECK_TOOLS.fetch,
      insecureFetch: options.insecureFetch ?? NODE_CHECK_TOOLS.insecureFetch,
      connect: NODE_CHECK_TOOLS.connect,
      connectMail: nodeMail,
      signal: controller.signal,
      background: (work) => void (background = Promise.all([background, work]).then(() => undefined)),
    })
      .then((report) => options.onTick?.(report.tick, report), onError)
      .finally(() => {
        running = undefined;
        if (controller.signal.aborted) return;
        timer = setTimeout(tick, Math.max(0, started + periodMs - Date.now()));
      });
  };
  timer = setTimeout(tick, 0);

  return {
    async stop() {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      await running;
      await background;
    },
  };
}
