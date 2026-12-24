// Target limits enforced by the API when a monitor is created, changed,
// resumed, or when a pull configuration is checked against the budget.

import {
  CLOUDFLARE_KEYWORD_BODY_LIMIT_BYTES,
  CLOUDFLARE_KEYWORD_PER_MINUTE,
  CLOUDFLARE_LIMITS,
  NODE_KEYWORD_BODY_LIMIT_BYTES,
  NODE_LIMITS,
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

export {
  activeBudgetMonitors,
  budgetEntry,
  budgetRate,
  budgetUsage,
  budgetWeight,
  checkCheckBudget,
  checksPerMinute,
  formatBudgetRate,
  hasKeywordBudget,
  type BudgetLimits,
  type BudgetMonitor,
  type BudgetResult,
} from "../budget.ts";
