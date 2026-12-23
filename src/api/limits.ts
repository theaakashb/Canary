// Target limits enforced by the API when a monitor is created, changed,
// resumed, or when a pull configuration is checked against the budget.

import type { ApiTarget } from "./types.ts";

export const CLOUDFLARE_MIN_INTERVAL_SECONDS = 60;
export const NODE_MIN_INTERVAL_SECONDS = 10;
export const MAX_TIMEOUT_MS = 8000;
export const MAX_INTERVAL_SECONDS = 31_536_000;
export const MAX_GRACE_SECONDS = 31_536_000;

/** Pull results per minute allowed on Cloudflare, across all monitors. */
export const CLOUDFLARE_PULL_PER_MINUTE = 40;
/** Results per minute allowed in total (pull and push) on Cloudflare. */
export const CLOUDFLARE_TOTAL_PER_MINUTE = 50;

/**
 * The largest `push_limit_per_hour` that keeps one runaway push monitor inside
 * Cloudflare's 100,000 D1 rows written per day, from the cost table in
 * docs/SPEC.md:
 *
 *   own pushes:  (limit + 120) x 8 rows an hour (120 written every 30 s after
 *                the allowance)
 *   sub-checks:  1,660 rows an hour (budget 1,500 plus 20 expiries x 8)
 *   closing:     5 rows an hour
 *   per hour:    8 x limit + 2,625; per day: 192 x limit + 63,000
 *   scheduler:   2,880 rows a day (two rows per one-minute tick)
 *   public:      5,760 rows a day at most for the public status snapshot (a
 *                claim at most every 15 s, each followed by at most one
 *                snapshot write, successful writes at most every 30 s)
 *
 * 147 gives 91,224 + 2,880 + 5,760 = 99,864 rows a day; 148 gives 100,056.
 */
export const CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR = 147;
/** On Docker there is no D1 quota; cap at one written push per second. */
export const NODE_MAX_PUSH_LIMIT_PER_HOUR = 86_400;

export interface TargetLimits {
  target: ApiTarget;
  minIntervalSeconds: number;
  maxPushLimitPerHour: number;
  maxPullPerMinute: number | null;
  maxTotalPerMinute: number | null;
  maxTimeoutMs: number;
}

export function limitsFor(target: ApiTarget): TargetLimits {
  if (target === "node") {
    return {
      target,
      minIntervalSeconds: NODE_MIN_INTERVAL_SECONDS,
      maxPushLimitPerHour: NODE_MAX_PUSH_LIMIT_PER_HOUR,
      maxPullPerMinute: null,
      maxTotalPerMinute: null,
      maxTimeoutMs: MAX_TIMEOUT_MS,
    };
  }
  return {
    target: "cloudflare",
    minIntervalSeconds: CLOUDFLARE_MIN_INTERVAL_SECONDS,
    maxPushLimitPerHour: CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR,
    maxPullPerMinute: CLOUDFLARE_PULL_PER_MINUTE,
    maxTotalPerMinute: CLOUDFLARE_TOTAL_PER_MINUTE,
    maxTimeoutMs: MAX_TIMEOUT_MS,
  };
}

export interface BudgetMonitor {
  type: "push" | "pull";
  interval_seconds: number;
  paused: boolean | number;
  /**
   * A timed pause resumes by itself, so it still counts towards the budget;
   * only an open-ended pause (`paused_until` null) frees a place.
   */
  paused_until?: number | null;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x === 0n ? 1n : x;
}

/** Exact sum of 60 / interval for each interval, as a reduced fraction. */
function checksPerMinute(intervals: readonly number[]): { numerator: bigint; denominator: bigint } {
  let numerator = 0n;
  let denominator = 1n;
  for (const interval of intervals) {
    const nextNumerator = numerator * BigInt(interval) + 60n * denominator;
    const nextDenominator = denominator * BigInt(interval);
    const divisor = gcd(nextNumerator, nextDenominator);
    numerator = nextNumerator / divisor;
    denominator = nextDenominator / divisor;
  }
  return { numerator, denominator };
}

function formatRate(numerator: bigint, denominator: bigint): string {
  const value = Number(numerator) / Number(denominator);
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export type BudgetResult = { ok: true } | { ok: false; code: "over_budget"; message: string };

/**
 * Check a candidate monitor set against the Cloudflare budget: at most 40 pull
 * checks per minute and 50 results per minute in total. Paused monitors do not
 * run, so they are left out. Other targets have no budget.
 */
export function checkCheckBudget(
  monitors: readonly BudgetMonitor[],
  limits: TargetLimits,
): BudgetResult {
  if (limits.maxPullPerMinute === null || limits.maxTotalPerMinute === null) return { ok: true };
  const active = monitors.filter(
    (monitor) => !monitor.paused || (monitor.paused_until !== undefined && monitor.paused_until !== null),
  );
  const pullIntervals = active
    .filter((monitor) => monitor.type === "pull")
    .map((monitor) => monitor.interval_seconds);
  const allIntervals = active.map((monitor) => monitor.interval_seconds);

  const pull = checksPerMinute(pullIntervals);
  if (pull.numerator > BigInt(limits.maxPullPerMinute) * pull.denominator) {
    return {
      ok: false,
      code: "over_budget",
      message:
        `Pull configuration is over the Cloudflare budget: at most ${limits.maxPullPerMinute} pull checks ` +
        `per minute are allowed, but this configuration would run ${formatRate(pull.numerator, pull.denominator)} ` +
        `per minute.`,
    };
  }
  const total = checksPerMinute(allIntervals);
  if (total.numerator > BigInt(limits.maxTotalPerMinute) * total.denominator) {
    return {
      ok: false,
      code: "over_budget",
      message:
        `Configuration is over the Cloudflare budget: at most ${limits.maxTotalPerMinute} results ` +
        `per minute (pull and push) are allowed, but this configuration would need ` +
        `${formatRate(total.numerator, total.denominator)} per minute.`,
    };
  }
  return { ok: true };
}
