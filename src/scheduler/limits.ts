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
  /** A monitor's `timeout_ms` is cut to this. */
  maxTimeoutMs: number;
  /** Redirect hops a check follows at most, when its monitor enables them. */
  maxRedirects: number;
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
  maxTimeoutMs: 8_000,
  maxRedirects: 3,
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
  maxTimeoutMs: 30_000,
  maxRedirects: 3,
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
