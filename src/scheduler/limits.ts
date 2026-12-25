/** What one scheduler tick may do on a target. */
export interface TickLimits {
  /** Pull checks started in one tick at most. */
  maxChecks: number;
  /**
   * Outbound requests the checks of one tick may make, redirect hops
   * included. A check reserves `1 + maxRedirects` when it follows redirects.
   */
  subrequests: number;
  /**
   * Evaluations (deadlines, expiries, hour ends, gap closing) written in one
   * tick at most, oldest `evaluated_at` first, so a tick's CPU stays bounded
   * and a tick killed for CPU does not face the same work again.
   */
  maxEvaluations: number;
  /** Checks running at once. */
  concurrency: number;
  /**
   * Port checks running at once, and silent ports one tick may meet, before
   * its other port checks wait for the next tick. A Worker cannot give up a
   * connection that is still being opened: `close()` waits for it. So a silent
   * port can hold one of the 6 connections until the tick ends. Port checks
   * therefore run after the web checks, and leave 3 connections for the alerts.
   * Infinity: port checks run among the others (Docker/Node, where closing works at once).
   */
  maxSilentPorts: number;
  /** A monitor's `timeout_ms` is cut to this. */
  maxTimeoutMs: number;
  /** Redirect hops a check follows at most, when its monitor enables them. */
  maxRedirects: number;
  /**
   * Decoded bytes of response body a keyword check reads at most. Cloudflare
   * reads 64 KB; Docker/Node reads 1 MB.
   */
  keywordBodyLimitBytes: number;
  /** Whether a JSON answer with too many objects or lists is refused unparsed. */
  limitJsonParts: boolean;
  /**
   * Keyword checks one tick starts at most. Cloudflare starts 4, so the body
   * reads stay inside Workers Free's 10 ms CPU per scheduled run; Docker/Node
   * has no such cap.
   */
  keywordChecksPerTick: number;
  /**
   * A check is started only if its timeout ends within this many ms of the
   * tick's start, so every check finishes inside the tick.
   */
  deadlineMs: number;
  /** How long a tick's lease lasts. Longer than `deadlineMs` plus the write. */
  leaseMs: number;
  /**
   * A pull check is due this long before `own_at + interval`, so jitter in
   * the tick's start does not skip a whole tick.
   */
  dueSlackMs: number;
  /** Whether private-network and local targets may be checked. */
  allowPrivateTargets: boolean;
}

/** Keyword checks a minute allowed on Cloudflare, across all monitors. */
export const CLOUDFLARE_KEYWORD_PER_MINUTE = 4;
/** Decoded body bytes a keyword check reads at most on each target. */
export const CLOUDFLARE_KEYWORD_BODY_LIMIT_BYTES = 64 * 1024;
export const NODE_KEYWORD_BODY_LIMIT_BYTES = 1024 * 1024;
/** Keyword checks one Cloudflare tick starts at most. */
export const CLOUDFLARE_KEYWORD_CHECKS_PER_TICK = 4;

/** Failed checks in a row that make a pull monitor `down`: the default, and the most one can be set to. */
export const DEFAULT_FAILURES_FOR_DOWN = 2;
export const MAX_FAILURES_FOR_DOWN = 10;

/** Subrequests per Cloudflare invocation, and those kept for alerts and the self-heartbeat. */
export const CLOUDFLARE_SUBREQUESTS = 50;
export const CLOUDFLARE_RESERVED_SUBREQUESTS = 10;

/**
 * Cloudflare Free: 40 checks a tick, 10 subrequests kept free, at most 6
 * connections waiting for headers, 8 s timeouts. 40 dead targets take
 * ⌈40 / 6⌉ × 8 s = 56 s, inside the 58 s deadline.
 */
export const CLOUDFLARE_LIMITS: TickLimits = {
  maxChecks: 40,
  subrequests: CLOUDFLARE_SUBREQUESTS - CLOUDFLARE_RESERVED_SUBREQUESTS,
  maxEvaluations: 60,
  concurrency: 6,
  maxSilentPorts: 3,
  maxTimeoutMs: 8_000,
  maxRedirects: 3,
  keywordBodyLimitBytes: CLOUDFLARE_KEYWORD_BODY_LIMIT_BYTES,
  limitJsonParts: true,
  keywordChecksPerTick: CLOUDFLARE_KEYWORD_CHECKS_PER_TICK,
  deadlineMs: 58_000,
  leaseMs: 90_000,
  dueSlackMs: 10_000,
  allowPrivateTargets: false,
};

/** Docker / local: limited by the host. Ticks every 10 s and never overlap. */
export const NODE_LIMITS: TickLimits = {
  maxChecks: Number.POSITIVE_INFINITY,
  subrequests: Number.POSITIVE_INFINITY,
  maxEvaluations: 1000,
  concurrency: 16,
  maxSilentPorts: Number.POSITIVE_INFINITY,
  maxTimeoutMs: 30_000,
  maxRedirects: 3,
  keywordBodyLimitBytes: NODE_KEYWORD_BODY_LIMIT_BYTES,
  limitJsonParts: false,
  keywordChecksPerTick: Number.POSITIVE_INFINITY,
  deadlineMs: 45_000,
  leaseMs: 75_000,
  dueSlackMs: 2_000,
  allowPrivateTargets: true,
};

/** The Node timer's period, which is also the shortest pull interval there. */
export const NODE_TICK_MS = 10_000;

/** Subrequests a pull check reserves: one, plus every hop it may follow. */
export function checkSubrequestCost(followRedirects: boolean, limits: Pick<TickLimits, "maxRedirects">): number {
  return 1 + (followRedirects ? limits.maxRedirects : 0);
}
