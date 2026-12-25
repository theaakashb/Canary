// The Cloudflare check budget, shared by the API (which enforces it) and the
// import preview (which shows it before anything is created). One weight per
// monitor: a web check that follows redirects reserves one request per hop
// plus the first, a push result counts once, and a keyword check counts in
// its own budget.

import { CLOUDFLARE_LIMITS, checkSubrequestCost } from "./scheduler/limits.ts";

/** Monitors one bulk request may name. */
export const MAX_BULK_IDS = 500;
/** On Cloudflare a delete takes its history with it, hundreds of rows a monitor out of 100,000 writes a day. */
export const CLOUDFLARE_MAX_BULK_DELETE = 50;

export interface BudgetLimits {
  maxPullPerMinute: number | null;
  maxTotalPerMinute: number | null;
  maxKeywordPerMinute?: number | null;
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
  /**
   * A pull monitor that follows redirects may make one request per hop, so it
   * counts as `1 + maxRedirects` checks (4).
   */
  follow_redirects?: boolean | number;
  /** Set for a pull monitor that reads its body (keyword or JSON check): it counts in the keyword budget. */
  keyword?: string | null | boolean;
}

/** Whether a budget monitor has a keyword. */
export function hasKeywordBudget(monitor: BudgetMonitor): boolean {
  return typeof monitor.keyword === "string" ? monitor.keyword.length > 0 : Boolean(monitor.keyword);
}

/** How many checks one run of a monitor counts as in the budget. */
export function budgetWeight(monitor: BudgetMonitor): number {
  return monitor.type === "pull" ? checkSubrequestCost(Boolean(monitor.follow_redirects), CLOUDFLARE_LIMITS) : 1;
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

/** Exact sum of weight x 60 / interval for each monitor, as a reduced fraction. */
export function checksPerMinute(
  entries: readonly { interval: number; weight: number }[],
): { numerator: bigint; denominator: bigint } {
  let numerator = 0n;
  let denominator = 1n;
  for (const { interval, weight } of entries) {
    const nextNumerator = numerator * BigInt(interval) + BigInt(60 * weight) * denominator;
    const nextDenominator = denominator * BigInt(interval);
    const divisor = gcd(nextNumerator, nextDenominator);
    numerator = nextNumerator / divisor;
    denominator = nextDenominator / divisor;
  }
  return { numerator, denominator };
}

export function formatBudgetRate(numerator: bigint, denominator: bigint): string {
  const value = Number(numerator) / Number(denominator);
  // Up to 6 decimals, trimmed: a rate barely over the limit (a daily monitor
  // beside four every-minute ones is 4.000694) must not print as "4.00".
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)));
}

/**
 * A rate as people read it: at most two decimals, rounded up, so a rate just
 * over a whole-number limit (4.000694 against 4) reads 4.01, never 4.00.
 */
export function shortBudgetRate(value: number): string {
  // Through 6 decimals first: 4.2 x 100 is 420.00000000000006 in floating point, which must not round up to 4.21.
  return String(Math.ceil(Number((value * 100).toFixed(6))) / 100);
}

/** Monitors that run: open-ended pauses free their place, timed pauses do not. */
export function activeBudgetMonitors(monitors: readonly BudgetMonitor[]): BudgetMonitor[] {
  return monitors.filter(
    (monitor) => !monitor.paused || (monitor.paused_until !== undefined && monitor.paused_until !== null),
  );
}

export function budgetEntry(monitor: BudgetMonitor): { interval: number; weight: number } {
  return { interval: monitor.interval_seconds, weight: budgetWeight(monitor) };
}

/**
 * Checks a minute as the budget counts them: pull alone, and pull and push
 * together. May be fractional (a 120 s monitor is 0.5).
 */
export function budgetUsage(monitors: readonly BudgetMonitor[]): { pull: number; total: number; keyword: number } {
  // Summed as floating point: the exact fraction can overflow with many
  // unrelated intervals, and a figure for display needs no exactness. Rounded
  // to 6 decimals: the smallest positive rate is 60 / 31,536,000 (about
  // 0.0000019), so any real excess over a whole-number limit survives, while
  // floating-point noise such as 4.000000000000001 becomes exactly 4. That
  // makes `used > allowed` agree with checkCheckBudget's exact fraction.
  const round6 = (value: number): number => Math.round(value * 1e6) / 1e6;
  const rate = (list: readonly BudgetMonitor[]) =>
    round6(list.reduce((sum, monitor) => sum + (60 * budgetWeight(monitor)) / monitor.interval_seconds, 0));
  const keywordRate = (list: readonly BudgetMonitor[]) =>
    round6(list.reduce((sum, monitor) => sum + 60 / monitor.interval_seconds, 0));
  const active = activeBudgetMonitors(monitors);
  return {
    pull: rate(active.filter((monitor) => monitor.type === "pull")),
    total: rate(active),
    keyword: keywordRate(active.filter((monitor) => monitor.type === "pull" && hasKeywordBudget(monitor))),
  };
}

export type BudgetResult = { ok: true } | { ok: false; code: "over_budget"; message: string };

type Fraction = { numerator: bigint; denominator: bigint };

/** Whether `candidate` uses more than `limit` per minute. */
function overLimit(candidate: Fraction, limit: number): boolean {
  return candidate.numerator > BigInt(limit) * candidate.denominator;
}

/** Whether `candidate` uses more than `previous`; with no previous set, any over-limit use counts. */
function raises(candidate: Fraction, previous: Fraction | null): boolean {
  return previous === null || candidate.numerator * previous.denominator > previous.numerator * candidate.denominator;
}

/**
 * Check a candidate monitor set against the Cloudflare budget: at most 40 pull
 * checks per minute, 50 results per minute in total, and Canary's own limit
 * of 4 keyword checks per minute on Cloudflare (each keyword monitor counts
 * one keyword check per run, whatever its redirects). Paused monitors do not
 * run, so they are left out. Other targets have no budget.
 *
 * With `previous` (the monitor set before the change), a budget already over
 * its limit is only refused when the change raises that use: a rename, a
 * slower interval, removing a keyword or creating a monitor without one can
 * still go through, so an installation copied into the database over budget
 * can be edited back down. The comparison is the exact fraction, the same
 * value budgetUsage rounds to 6 decimals for display.
 */
export function checkCheckBudget(
  monitors: readonly BudgetMonitor[],
  limits: BudgetLimits,
  previous?: readonly BudgetMonitor[],
): BudgetResult {
  if (limits.maxPullPerMinute === null || limits.maxTotalPerMinute === null) return { ok: true };
  const active = activeBudgetMonitors(monitors);
  const pullIntervals = active.filter((monitor) => monitor.type === "pull").map(budgetEntry);
  const allIntervals = active.map(budgetEntry);
  const keywordIntervals = active
    .filter((monitor) => monitor.type === "pull" && hasKeywordBudget(monitor))
    .map((monitor) => ({ interval: monitor.interval_seconds, weight: 1 }));
  const previousActive = previous === undefined ? null : activeBudgetMonitors(previous);
  const previousPull =
    previousActive === null
      ? null
      : checksPerMinute(previousActive.filter((monitor) => monitor.type === "pull").map(budgetEntry));
  const previousTotal = previousActive === null ? null : checksPerMinute(previousActive.map(budgetEntry));
  const previousKeyword =
    previousActive === null
      ? null
      : checksPerMinute(
          previousActive
            .filter((monitor) => monitor.type === "pull" && hasKeywordBudget(monitor))
            .map((monitor) => ({ interval: monitor.interval_seconds, weight: 1 })),
        );

  const pull = checksPerMinute(pullIntervals);
  if (overLimit(pull, limits.maxPullPerMinute) && raises(pull, previousPull)) {
    return {
      ok: false,
      code: "over_budget",
      message:
        `Pull configuration is over the Cloudflare budget: at most ${limits.maxPullPerMinute} pull checks ` +
        `per minute are allowed, but this configuration would run ${formatBudgetRate(pull.numerator, pull.denominator)} ` +
        `per minute.`,
    };
  }
  const total = checksPerMinute(allIntervals);
  if (overLimit(total, limits.maxTotalPerMinute) && raises(total, previousTotal)) {
    return {
      ok: false,
      code: "over_budget",
      message:
        `Configuration is over the Cloudflare budget: at most ${limits.maxTotalPerMinute} results ` +
        `per minute (pull and push) are allowed, but this configuration would need ` +
        `${formatBudgetRate(total.numerator, total.denominator)} per minute.`,
    };
  }
  if (limits.maxKeywordPerMinute !== null && limits.maxKeywordPerMinute !== undefined) {
    const keyword = checksPerMinute(keywordIntervals);
    if (overLimit(keyword, limits.maxKeywordPerMinute) && raises(keyword, previousKeyword)) {
      return {
        ok: false,
        code: "over_budget",
        message:
          `Keyword checks are over Canary's limit on Cloudflare: at most ${limits.maxKeywordPerMinute} ` +
          `keyword checks per minute are allowed, but this configuration would run ` +
          `${formatBudgetRate(keyword.numerator, keyword.denominator)} per minute.`,
      };
    }
  }
  return { ok: true };
}

/** Exact rate of a set of monitors, for warnings that name the rate. */
export function budgetRate(monitors: readonly BudgetMonitor[], kind: "pull" | "total" | "keyword"): { numerator: bigint; denominator: bigint } {
  const active = activeBudgetMonitors(monitors);
  if (kind === "pull") {
    return checksPerMinute(active.filter((monitor) => monitor.type === "pull").map(budgetEntry));
  }
  if (kind === "keyword") {
    return checksPerMinute(
      active
        .filter((monitor) => monitor.type === "pull" && hasKeywordBudget(monitor))
        .map((monitor) => ({ interval: monitor.interval_seconds, weight: 1 })),
    );
  }
  return checksPerMinute(active.map(budgetEntry));
}
