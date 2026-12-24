// Target limits enforced by the API when a monitor is created, changed,
// resumed, or when a pull configuration is checked against the budget.

import {
  CLOUDFLARE_KEYWORD_BODY_LIMIT_BYTES,
  CLOUDFLARE_KEYWORD_PER_MINUTE,
  CLOUDFLARE_LIMITS,
  NODE_KEYWORD_BODY_LIMIT_BYTES,
  NODE_LIMITS,
  checkSubrequestCost,
} from "../scheduler/limits.ts";
import { ALERT_SEND_ROWS_PER_TICK } from "../alerts/limits.ts";
import { ROW_COST, SUBCHECK_LIMIT, SUBCHECK_ROWS_PER_HOUR } from "../state/engine.ts";
import type { ApiTarget } from "./types.ts";

export const CLOUDFLARE_MIN_INTERVAL_SECONDS = 60;
export const NODE_MIN_INTERVAL_SECONDS = 10;
/** Cloudflare's check timeout; the scheduler cuts longer ones to this. */
export const MAX_TIMEOUT_MS = CLOUDFLARE_LIMITS.maxTimeoutMs;
/** On Docker/Node the scheduler allows up to 30 s, so the API does too. */
export const NODE_MAX_TIMEOUT_MS = NODE_LIMITS.maxTimeoutMs;
export const MAX_INTERVAL_SECONDS = 31_536_000;
export const MAX_GRACE_SECONDS = 31_536_000;

/** Pull results per minute allowed on Cloudflare, across all monitors. */
export const CLOUDFLARE_PULL_PER_MINUTE = 40;
/** Results per minute allowed in total (pull and push) on Cloudflare. */
export const CLOUDFLARE_TOTAL_PER_MINUTE = 50;
/** Keyword checks per minute allowed on Cloudflare, across all monitors. */
export const CLOUDFLARE_KEYWORD_PER_MINUTE_LIMIT = CLOUDFLARE_KEYWORD_PER_MINUTE;

/** Rows a day kept free on Cloudflare for every monitor but one runaway. */
export const CLOUDFLARE_ROW_RESERVE_PER_DAY = 700;

/**
 * D1 rows written in a day on Cloudflare with one runaway push monitor at
 * `limit`, from the cost table in docs/SPEC.md, at a 60 s interval:
 *
 *   own pushes:  (limit + 120) state changes an hour, each 1 + 4 + 3 rows
 *                (monitor row, event, alert)
 *   sub-checks:  the 1,500-row budget plus 20 expiries of 8 rows
 *   closing:     5 rows an hour
 *   sending:     a claim and one more write a tick for its alerts, 120 an hour
 *   fixed:       the scheduler's 2,880 a day, retention's 1,680 and the public
 *                status snapshot's 5,765
 *
 * 192 x limit + 76,205 a day. A limit below 120 does not lower it at a 60 s
 * interval, where 2 x 60 pushes an hour are always allowed. With HEARTBEAT_URL
 * set, a tick that gives up a batch writes two more rows (the pending mark and
 * the end of the hour), so sending is 240 rows an hour and the worst case is
 * 192 x limit + 79,085: 102,125 at 120, over the 100,000 quota in that extreme
 * case. An unchanged daily settings copy adds 3 rows on a Cloudflare backup
 * (102,128); changed rows add about 2 rows each.
 */
export function cloudflareRunawayRowsPerDay(limit: number): number {
  const change = ROW_COST.monitor + ROW_COST.event + ROW_COST.alert;
  const ownPushes = (Math.max(limit, 120) + 120) * change;
  const subchecks = SUBCHECK_ROWS_PER_HOUR + SUBCHECK_LIMIT * change;
  const closing = ROW_COST.monitor + 2 * ROW_COST.rollup;
  const sending = 60 * ALERT_SEND_ROWS_PER_TICK;
  return 24 * (ownPushes + subchecks + closing + sending) + 2_880 + 1_680 + 5_765;
}

/**
 * The largest `push_limit_per_hour` that keeps one runaway push monitor and
 * the reserve inside Cloudflare's 100,000 D1 rows written per day without
 * HEARTBEAT_URL: 120 gives 99,245 (755 left); 121 gives 99,437 (563 left,
 * under the 700 reserve). With HEARTBEAT_URL set, a give-up every tick adds
 * 2,880 rows a day: 102,125 at 120, and 102,128 with a daily settings copy.
 */
export const CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR = 120;
/** On Docker there is no D1 quota; cap at one written push per second. */
export const NODE_MAX_PUSH_LIMIT_PER_HOUR = 86_400;

export interface TargetLimits {
  target: ApiTarget;
  minIntervalSeconds: number;
  maxPushLimitPerHour: number;
  maxPullPerMinute: number | null;
  maxTotalPerMinute: number | null;
  maxKeywordPerMinute: number | null;
  keywordBodyLimitBytes: number;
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
      maxKeywordPerMinute: null,
      keywordBodyLimitBytes: NODE_KEYWORD_BODY_LIMIT_BYTES,
      maxTimeoutMs: NODE_MAX_TIMEOUT_MS,
    };
  }
  return {
    target: "cloudflare",
    minIntervalSeconds: CLOUDFLARE_MIN_INTERVAL_SECONDS,
    maxPushLimitPerHour: CLOUDFLARE_MAX_PUSH_LIMIT_PER_HOUR,
    maxPullPerMinute: CLOUDFLARE_PULL_PER_MINUTE,
    maxTotalPerMinute: CLOUDFLARE_TOTAL_PER_MINUTE,
    maxKeywordPerMinute: CLOUDFLARE_KEYWORD_PER_MINUTE_LIMIT,
    keywordBodyLimitBytes: CLOUDFLARE_KEYWORD_BODY_LIMIT_BYTES,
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
  /**
   * A pull monitor that follows redirects may make one request per hop, so it
   * counts as `1 + maxRedirects` checks (4).
   */
  follow_redirects?: boolean | number;
  /** A pull monitor with a keyword reads its body, so it counts in the keyword budget. */
  keyword?: string | null | boolean;
}

/** Whether a budget monitor has a keyword. */
function hasKeywordBudget(monitor: BudgetMonitor): boolean {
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
function checksPerMinute(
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

function formatRate(numerator: bigint, denominator: bigint): string {
  const value = Number(numerator) / Number(denominator);
  // Up to 6 decimals, trimmed: a rate barely over the limit (a daily monitor
  // beside four every-minute ones is 4.000694) must not print as "4.00".
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)));
}

/** Monitors that run: open-ended pauses free their place, timed pauses do not. */
function activeMonitors(monitors: readonly BudgetMonitor[]): BudgetMonitor[] {
  return monitors.filter(
    (monitor) => !monitor.paused || (monitor.paused_until !== undefined && monitor.paused_until !== null),
  );
}

function budgetEntry(monitor: BudgetMonitor): { interval: number; weight: number } {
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
  const active = activeMonitors(monitors);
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
  limits: TargetLimits,
  previous?: readonly BudgetMonitor[],
): BudgetResult {
  if (limits.maxPullPerMinute === null || limits.maxTotalPerMinute === null) return { ok: true };
  const active = activeMonitors(monitors);
  const pullIntervals = active.filter((monitor) => monitor.type === "pull").map(budgetEntry);
  const allIntervals = active.map(budgetEntry);
  const keywordIntervals = active
    .filter((monitor) => monitor.type === "pull" && hasKeywordBudget(monitor))
    .map((monitor) => ({ interval: monitor.interval_seconds, weight: 1 }));
  const previousActive = previous === undefined ? null : activeMonitors(previous);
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
        `per minute are allowed, but this configuration would run ${formatRate(pull.numerator, pull.denominator)} ` +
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
        `${formatRate(total.numerator, total.denominator)} per minute.`,
    };
  }
  if (limits.maxKeywordPerMinute !== null) {
    const keyword = checksPerMinute(keywordIntervals);
    if (overLimit(keyword, limits.maxKeywordPerMinute) && raises(keyword, previousKeyword)) {
      return {
        ok: false,
        code: "over_budget",
        message:
          `Keyword checks are over Canary's limit on Cloudflare: at most ${limits.maxKeywordPerMinute} ` +
          `keyword checks per minute are allowed, but this configuration would run ` +
          `${formatRate(keyword.numerator, keyword.denominator)} per minute.`,
      };
    }
  }
  return { ok: true };
}
