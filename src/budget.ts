// The Cloudflare check budget, shared by the API (which enforces it) and the
// import preview (which shows it before anything is created). One weight per
// monitor: a web check that follows redirects reserves one request per hop
// plus the first, and a push result counts once.

import { CLOUDFLARE_LIMITS, checkSubrequestCost } from "./scheduler/limits.ts";

export interface BudgetMonitor {
  type: "push" | "pull";
  interval_seconds: number;
  paused?: boolean | number;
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
}

export interface BudgetLimits {
  maxPullPerMinute: number | null;
  maxTotalPerMinute: number | null;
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
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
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
export function budgetUsage(monitors: readonly BudgetMonitor[]): { pull: number; total: number } {
  // Summed as floating point: the exact fraction can overflow with many
  // unrelated intervals, and a figure for display needs no exactness.
  const rate = (list: readonly BudgetMonitor[]) =>
    list.reduce((sum, monitor) => sum + (60 * budgetWeight(monitor)) / monitor.interval_seconds, 0);
  const active = activeBudgetMonitors(monitors);
  return { pull: rate(active.filter((monitor) => monitor.type === "pull")), total: rate(active) };
}

/** Exact rate of a set of monitors, for warnings that name the rate. */
export function budgetRate(monitors: readonly BudgetMonitor[], kind: "pull" | "total"): { numerator: bigint; denominator: bigint } {
  const active = activeBudgetMonitors(monitors);
  const list = kind === "pull" ? active.filter((monitor) => monitor.type === "pull") : active;
  return checksPerMinute(list.map(budgetEntry));
}

export type BudgetResult = { ok: true } | { ok: false; code: "over_budget"; message: string };

/**
 * Check a candidate monitor set against the Cloudflare budget: at most 40 pull
 * checks per minute and 50 results per minute in total. Paused monitors do not
 * run, so they are left out. Other targets have no budget.
 */
export function checkCheckBudget(
  monitors: readonly BudgetMonitor[],
  limits: BudgetLimits,
): BudgetResult {
  if (limits.maxPullPerMinute === null || limits.maxTotalPerMinute === null) return { ok: true };
  const active = activeBudgetMonitors(monitors);
  const pullIntervals = active.filter((monitor) => monitor.type === "pull").map(budgetEntry);
  const allIntervals = active.map(budgetEntry);

  const pull = checksPerMinute(pullIntervals);
  if (pull.numerator > BigInt(limits.maxPullPerMinute) * pull.denominator) {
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
  if (total.numerator > BigInt(limits.maxTotalPerMinute) * total.denominator) {
    return {
      ok: false,
      code: "over_budget",
      message:
        `Configuration is over the Cloudflare budget: at most ${limits.maxTotalPerMinute} results ` +
        `per minute (pull and push) are allowed, but this configuration would need ` +
        `${formatBudgetRate(total.numerator, total.denominator)} per minute.`,
    };
  }
  return { ok: true };
}
