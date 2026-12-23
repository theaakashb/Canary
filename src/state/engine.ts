import type { DbAdapter, DbStatement } from "../db/types.ts";

export type MonitorState = "up" | "degraded" | "down";
export type MonitorType = "push" | "pull";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const RESULTS_LIMIT = 60;
export const MESSAGE_LIMIT = 512;
export const SUBCHECK_LIMIT = 20;
export const DEDUPE_WINDOW_MS = 30_000;
/** A running scheduler touches a monitor at least every minute; two ticks of slack cover jitter. */
export const EVALUATION_SLACK_MS = 120_000;
/** One initial attempt plus up to three retries after a lost race. */
export const MAX_WRITE_ATTEMPTS = 4;

export const RETENTION = {
  hourlyMs: 7 * DAY_MS,
  dailyMs: 365 * DAY_MS,
  eventsMs: 90 * DAY_MS,
} as const;

export const SUBCHECK_NAME_PATTERN = /^[A-Za-z0-9._ -]{1,64}$/;

export interface SubCheck {
  name: string;
  state: MonitorState;
  message: string;
  updated_at: number;
  expires_at: number | null;
  last_push_status: MonitorState;
  last_push_message: string;
  last_push_at: number;
}

export interface ResultEntry {
  at: number;
  status: MonitorState;
  message: string;
  latency_ms: number | null;
}

/** One row of `monitors`, in the column names used by SQL. */
export interface MonitorRecord {
  id: string;
  name: string;
  type: MonitorType;
  interval_seconds: number;
  grace_seconds: number;
  url: string | null;
  method: string;
  expected_status: number | null;
  timeout_ms: number;
  latency_threshold_ms: number | null;
  follow_redirects: number;
  push_token: string | null;
  notify_type: "telegram" | "webhook" | null;
  notify_webhook_url: string | null;
  notify_telegram_bot_token: string | null;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: number;
  visibility: "off" | "status" | "details";
  paused: number;
  state: MonitorState | null;
  own_state: MonitorState | null;
  own_message: string | null;
  own_at: number | null;
  fail_count: number;
  subchecks: string;
  results: string;
  evaluated_at: number | null;
  deadline_at: number | null;
  open_hour: number;
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
  last_push_check: string | null;
  last_push_status: MonitorState | null;
  last_push_message: string | null;
  last_push_at: number | null;
  push_hour_start: number;
  push_hour_count: number;
  push_limit_per_hour: number;
  rev: string;
  created_at: number;
  updated_at: number;
}

export interface MutationOutcome {
  ok: boolean;
  written: boolean;
  state: MonitorState | null;
  previousState: MonitorState | null;
  changed: boolean;
  events: number;
  alerts: number;
  attempts: number;
  duplicate?: boolean;
  reason?: "not_found" | "conflict" | "invalid" | "rate_limited";
  message?: string;
  retryAfterSeconds?: number;
}

export interface PushInput {
  status: MonitorState;
  message?: string;
  at: number;
  /** When set, updates only this sub-check. */
  check?: string;
  /** Sub-check TTL in seconds; omitted or null means the sub-check never expires. */
  ttlSeconds?: number | null;
}

export interface PullResultInput {
  status: MonitorState;
  message?: string;
  at: number;
  latencyMs?: number | null;
}

const STATE_RANK: Record<MonitorState, number> = { up: 0, degraded: 1, down: 2 };

export function hourStart(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

export function dayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

export function truncateMessage(message: string | undefined | null): string {
  return (message ?? "").slice(0, MESSAGE_LIMIT);
}

export function isValidSubCheckName(name: string): boolean {
  return SUBCHECK_NAME_PATTERN.test(name);
}

export function worstState(states: readonly MonitorState[]): MonitorState | null {
  let worst: MonitorState | null = null;
  for (const state of states) {
    if (worst === null || STATE_RANK[state] > STATE_RANK[worst]) worst = state;
  }
  return worst;
}

/** Effective state: no data until the monitor has its own result; otherwise worst of own and sub-checks. */
export function effectiveState(
  ownState: MonitorState | null,
  subchecks: readonly SubCheck[],
): MonitorState | null {
  if (ownState === null) return null;
  return worstState([ownState, ...subchecks.map((check) => check.state)]);
}

export function alertMessage(name: string, from: MonitorState, to: MonitorState): string {
  if (to === "up") return `${name}: recovered (${from} to up)`;
  if (from === "down" && to === "degraded") {
    return `${name}: partially recovered, still degraded (down to degraded)`;
  }
  return `${name}: ${from} to ${to}`;
}

function parseSubchecks(raw: string): SubCheck[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SubCheck[]) : [];
  } catch {
    return [];
  }
}

function parseResults(raw: string): ResultEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ResultEntry[]) : [];
  } catch {
    return [];
  }
}

interface RollupRow {
  monitor_id: string;
  bucket: number;
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
}

interface EventRow {
  monitor_id: string;
  from_state: MonitorState | null;
  to_state: MonitorState;
  message: string;
  created_at: number;
}

interface AlertRow {
  monitor_id: string;
  from_state: MonitorState | null;
  to_state: MonitorState;
  message: string;
  created_at: number;
  next_attempt_at: number;
}

interface Draft {
  row: MonitorRecord;
  subchecks: SubCheck[];
  results: ResultEntry[];
  hourly: Map<number, RollupRow>;
  daily: Map<number, RollupRow>;
  events: EventRow[];
  alerts: AlertRow[];
}

function createDraft(row: MonitorRecord): Draft {
  return {
    row: { ...row },
    subchecks: parseSubchecks(row.subchecks),
    results: parseResults(row.results),
    hourly: new Map(),
    daily: new Map(),
    events: [],
    alerts: [],
  };
}

function addRollup(map: Map<number, RollupRow>, monitorId: string, bucket: number, row: MonitorRecord): void {
  const existing = map.get(bucket);
  if (existing) {
    existing.up_ms += row.up_ms;
    existing.degraded_ms += row.degraded_ms;
    existing.down_ms += row.down_ms;
  } else {
    map.set(bucket, {
      monitor_id: monitorId,
      bucket,
      up_ms: row.up_ms,
      degraded_ms: row.degraded_ms,
      down_ms: row.down_ms,
    });
  }
}

function flushOpenHour(draft: Draft, nextHourStart: number): void {
  const row = draft.row;
  if (row.up_ms > 0 || row.degraded_ms > 0 || row.down_ms > 0) {
    addRollup(draft.hourly, row.id, row.open_hour, row);
    addRollup(draft.daily, row.id, dayStart(row.open_hour), row);
  }
  row.up_ms = 0;
  row.degraded_ms = 0;
  row.down_ms = 0;
  row.open_hour = nextHourStart;
}

function ensureOpenHour(draft: Draft, hour: number): void {
  if (draft.row.open_hour !== hour) flushOpenHour(draft, hour);
}

function addTime(row: MonitorRecord, state: MonitorState, ms: number): void {
  if (state === "up") row.up_ms += ms;
  else if (state === "degraded") row.degraded_ms += ms;
  else row.down_ms += ms;
}

function recordStateChange(
  draft: Draft,
  from: MonitorState | null,
  to: MonitorState | null,
  message: string,
  eventAt: number,
  alertAt: number,
): void {
  if (to === null || from === to) return;
  draft.events.push({
    monitor_id: draft.row.id,
    from_state: from,
    to_state: to,
    message,
    created_at: eventAt,
  });
  if (from !== null && draft.row.notify_type !== null) {
    draft.alerts.push({
      monitor_id: draft.row.id,
      from_state: from,
      to_state: to,
      message: alertMessage(draft.row.name, from, to),
      created_at: alertAt,
      next_attempt_at: alertAt,
    });
  }
}

interface Transition {
  kind: "deadline" | "expiry";
  at: number;
  name?: string;
}

function nextExpectedEvaluation(
  row: MonitorRecord,
  subchecks: readonly SubCheck[],
  from: number,
): number {
  let next = hourStart(from) + HOUR_MS;
  if (
    row.type === "push" &&
    row.own_state !== null &&
    row.own_state !== "down" &&
    row.deadline_at !== null &&
    row.deadline_at > from
  ) {
    next = Math.min(next, row.deadline_at);
  }
  for (const check of subchecks) {
    if (check.expires_at !== null && check.expires_at > from) {
      next = Math.min(next, check.expires_at);
    }
  }
  return next;
}

function applyTransition(draft: Draft, transition: Transition, now: number): void {
  const previous = draft.row.state;
  let message: string;
  if (transition.kind === "deadline") {
    draft.row.own_state = "down";
    draft.row.own_message = "missed push";
    message = "missed push";
  } else {
    const check = draft.subchecks.find((entry) => entry.name === transition.name);
    if (!check) return;
    check.state = "degraded";
    check.message = "expired";
    check.expires_at = null;
    message = "expired";
  }
  const next = effectiveState(draft.row.own_state, draft.subchecks);
  draft.row.state = next;
  recordStateChange(draft, previous, next, message, transition.at, now);
}

/** Credit [from, to) to the current state, splitting and flushing at hour boundaries. */
function creditState(draft: Draft, from: number, to: number, capAt: number | null): void {
  if (to <= from) return;
  const state = effectiveState(draft.row.own_state, draft.subchecks);
  let cursor = from;
  while (cursor < to) {
    const hour = hourStart(cursor);
    const hourEnd = hour + HOUR_MS;
    ensureOpenHour(draft, hour);
    const segmentEnd = Math.min(to, hourEnd);
    if (state !== null) {
      const creditEnd = capAt === null ? segmentEnd : Math.min(segmentEnd, capAt);
      if (creditEnd > cursor) addTime(draft.row, state, creditEnd - cursor);
    }
    cursor = segmentEnd;
    if (cursor === hourEnd) flushOpenHour(draft, hourEnd);
  }
}

/** Move across [from, to) crediting nothing (no data), still closing finished hours. */
function advanceNoData(draft: Draft, from: number, to: number): void {
  if (to <= from) return;
  let cursor = from;
  while (cursor < to) {
    const hour = hourStart(cursor);
    const hourEnd = hour + HOUR_MS;
    ensureOpenHour(draft, hour);
    cursor = Math.min(to, hourEnd);
    if (cursor === hourEnd) flushOpenHour(draft, hourEnd);
  }
}

/**
 * Move `evaluated_at` forward to `now`, crediting elapsed time to the states
 * the monitor was in and applying any missed push deadline or sub-check expiry.
 */
function advance(draft: Draft, now: number): void {
  const row = draft.row;
  if (row.evaluated_at === null) {
    row.evaluated_at = now;
    row.open_hour = hourStart(now);
    row.up_ms = 0;
    row.degraded_ms = 0;
    row.down_ms = 0;
    row.state = effectiveState(row.own_state, draft.subchecks);
    return;
  }
  const start = row.evaluated_at;
  if (now <= start) return;

  const expected = nextExpectedEvaluation(row, draft.subchecks, start);
  const gapAt = now > expected + EVALUATION_SLACK_MS ? expected : null;
  const creditEnd = gapAt ?? now;

  const transitions: Transition[] = [];
  if (
    row.type === "push" &&
    row.own_state !== null &&
    row.own_state !== "down" &&
    row.deadline_at !== null &&
    row.deadline_at <= now
  ) {
    transitions.push({ kind: "deadline", at: Math.max(row.deadline_at, start) });
  }
  for (const check of draft.subchecks) {
    if (check.expires_at !== null && check.expires_at <= now) {
      transitions.push({
        kind: "expiry",
        at: Math.max(check.expires_at, start),
        name: check.name,
      });
    }
  }
  transitions.sort((a, b) => {
    if (a.at !== b.at) return a.at - b.at;
    if (a.kind === b.kind) return 0;
    return a.kind === "deadline" ? -1 : 1;
  });

  // A pull state is credited at most until its deadline; after that is no data.
  const pullCap = row.type === "pull" ? row.deadline_at : null;
  let cursor = start;
  for (const transition of transitions) {
    if (transition.at <= creditEnd) {
      creditState(draft, cursor, transition.at, pullCap);
      cursor = transition.at;
    }
    applyTransition(draft, transition, now);
  }
  if (cursor < creditEnd) creditState(draft, cursor, creditEnd, pullCap);
  if (creditEnd < now) advanceNoData(draft, creditEnd, now);

  row.evaluated_at = now;
  row.state = effectiveState(row.own_state, draft.subchecks);
}

function trimResults(results: ResultEntry[]): void {
  if (results.length > RESULTS_LIMIT) results.splice(0, results.length - RESULTS_LIMIT);
}

function deadlineMs(row: MonitorRecord, at: number): number {
  return at + (row.interval_seconds + row.grace_seconds) * 1000;
}

async function readMonitor(adapter: DbAdapter, monitorId: string): Promise<MonitorRecord | null> {
  const row = await adapter
    .prepare("SELECT * FROM monitors WHERE id = ?")
    .bind(monitorId)
    .first<MonitorRecord>();
  return row === null ? null : { ...row };
}

function randomRev(): string {
  return crypto.randomUUID();
}

function buildBatch(adapter: DbAdapter, oldRev: string, draft: Draft): DbStatement[] {
  const row = draft.row;
  const statements: DbStatement[] = [
    adapter
      .prepare(
        `UPDATE monitors SET
           state = ?, own_state = ?, own_message = ?, own_at = ?, fail_count = ?,
           subchecks = ?, results = ?, evaluated_at = ?, deadline_at = ?,
           open_hour = ?, up_ms = ?, degraded_ms = ?, down_ms = ?,
           last_push_check = ?, last_push_status = ?, last_push_message = ?, last_push_at = ?,
           push_hour_start = ?, push_hour_count = ?, rev = ?, updated_at = ?
         WHERE id = ? AND rev = ?`,
      )
      .bind(
        row.state,
        row.own_state,
        row.own_message,
        row.own_at,
        row.fail_count,
        JSON.stringify(draft.subchecks),
        JSON.stringify(draft.results),
        row.evaluated_at,
        row.deadline_at,
        row.open_hour,
        row.up_ms,
        row.degraded_ms,
        row.down_ms,
        row.last_push_check,
        row.last_push_status,
        row.last_push_message,
        row.last_push_at,
        row.push_hour_start,
        row.push_hour_count,
        row.rev,
        row.updated_at,
        row.id,
        oldRev,
      ),
  ];

  for (const rollup of draft.hourly.values()) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO rollup_hourly (monitor_id, hour, up_ms, degraded_ms, down_ms)
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ? AND rev = ?)`,
        )
        .bind(
          rollup.monitor_id,
          rollup.bucket,
          rollup.up_ms,
          rollup.degraded_ms,
          rollup.down_ms,
          row.id,
          row.rev,
        ),
    );
  }

  for (const rollup of draft.daily.values()) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO rollup_daily (monitor_id, day, up_ms, degraded_ms, down_ms)
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ? AND rev = ?)
           ON CONFLICT (monitor_id, day) DO UPDATE SET
             up_ms = rollup_daily.up_ms + excluded.up_ms,
             degraded_ms = rollup_daily.degraded_ms + excluded.degraded_ms,
             down_ms = rollup_daily.down_ms + excluded.down_ms`,
        )
        .bind(
          rollup.monitor_id,
          rollup.bucket,
          rollup.up_ms,
          rollup.degraded_ms,
          rollup.down_ms,
          row.id,
          row.rev,
        ),
    );
  }

  for (const event of draft.events) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO events (monitor_id, from_state, to_state, message, created_at)
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ? AND rev = ?)`,
        )
        .bind(
          event.monitor_id,
          event.from_state,
          event.to_state,
          event.message,
          event.created_at,
          row.id,
          row.rev,
        ),
    );
  }

  for (const alert of draft.alerts) {
    statements.push(
      adapter
        .prepare(
          `INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, next_attempt_at)
           SELECT ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM monitors WHERE id = ? AND rev = ?)`,
        )
        .bind(
          alert.monitor_id,
          alert.from_state,
          alert.to_state,
          alert.message,
          alert.created_at,
          alert.next_attempt_at,
          row.id,
          row.rev,
        ),
    );
  }

  return statements;
}

type BuildResult =
  | { kind: "early"; outcome: MutationOutcome }
  | { kind: "write"; draft: Draft };

async function commitMonitor(
  adapter: DbAdapter,
  monitorId: string,
  now: number,
  build: (row: MonitorRecord) => BuildResult,
): Promise<MutationOutcome> {
  for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
    const row = await readMonitor(adapter, monitorId);
    if (row === null) {
      return {
        ok: false,
        reason: "not_found",
        written: false,
        state: null,
        previousState: null,
        changed: false,
        events: 0,
        alerts: 0,
        attempts: attempt,
      };
    }
    const built = build(row);
    if (built.kind === "early") return built.outcome;

    const draft = built.draft;
    draft.row.rev = randomRev();
    draft.row.updated_at = now;
    const statements = buildBatch(adapter, row.rev, draft);
    const results = await adapter.batch(statements);
    if ((results[0]?.meta.changes ?? 0) > 0) {
      return {
        ok: true,
        written: true,
        state: draft.row.state,
        previousState: row.state,
        changed: draft.row.state !== row.state,
        events: draft.events.length,
        alerts: draft.alerts.length,
        attempts: attempt,
      };
    }
  }
  return {
    ok: false,
    reason: "conflict",
    written: false,
    state: null,
    previousState: null,
    changed: false,
    events: 0,
    alerts: 0,
    attempts: MAX_WRITE_ATTEMPTS,
  };
}

function noopOutcome(row: MonitorRecord, attempts = 0): MutationOutcome {
  return {
    ok: true,
    written: false,
    state: row.state,
    previousState: row.state,
    changed: false,
    events: 0,
    alerts: 0,
    attempts,
  };
}

function invalidOutcome(message: string): MutationOutcome {
  return {
    ok: false,
    reason: "invalid",
    message,
    written: false,
    state: null,
    previousState: null,
    changed: false,
    events: 0,
    alerts: 0,
    attempts: 0,
  };
}

function isState(value: unknown): value is MonitorState {
  return value === "up" || value === "degraded" || value === "down";
}

/**
 * Apply one push: either the monitor itself, or one keyed sub-check.
 * A duplicate push within 30 s or a push over the hourly cap writes nothing.
 */
export async function applyPush(
  adapter: DbAdapter,
  monitorId: string,
  input: PushInput,
): Promise<MutationOutcome> {
  if (!isState(input.status)) return invalidOutcome("unknown status");
  const now = input.at;
  const message = truncateMessage(input.message);
  const check = input.check ?? null;
  if (check !== null && !isValidSubCheckName(check)) {
    return invalidOutcome("invalid sub-check name");
  }
  const ttl = input.ttlSeconds ?? null;
  if (check !== null && ttl !== null && (!Number.isInteger(ttl) || ttl <= 0)) {
    return invalidOutcome("ttl must be a positive integer");
  }

  return commitMonitor(adapter, monitorId, now, (row) => {
    if (row.paused) return { kind: "early", outcome: noopOutcome(row) };

    if (
      row.last_push_at !== null &&
      row.last_push_check === check &&
      row.last_push_status === input.status &&
      row.last_push_message === message &&
      now >= row.last_push_at &&
      now - row.last_push_at < DEDUPE_WINDOW_MS
    ) {
      return {
        kind: "early",
        outcome: { ...noopOutcome(row), duplicate: true },
      };
    }

    const windowStart = hourStart(now);
    const countInWindow = row.push_hour_start === windowStart ? row.push_hour_count : 0;
    if (countInWindow >= row.push_limit_per_hour) {
      return {
        kind: "early",
        outcome: {
          ok: false,
          reason: "rate_limited",
          written: false,
          state: row.state,
          previousState: row.state,
          changed: false,
          events: 0,
          alerts: 0,
          attempts: 0,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((windowStart + HOUR_MS - now) / 1000),
          ),
        },
      };
    }

    if (check !== null) {
      const existing = parseSubchecks(row.subchecks);
      if (!existing.some((entry) => entry.name === check) && existing.length >= SUBCHECK_LIMIT) {
        return { kind: "early", outcome: invalidOutcome("too many sub-checks") };
      }
    }

    const draft = createDraft(row);
    advance(draft, now);

    draft.row.last_push_check = check;
    draft.row.last_push_status = input.status;
    draft.row.last_push_message = message;
    draft.row.last_push_at = now;
    draft.row.push_hour_start = windowStart;
    draft.row.push_hour_count = countInWindow + 1;

    const previous = draft.row.state;
    let trigger = message || input.status;

    if (check === null) {
      draft.row.own_state = input.status;
      draft.row.own_message = message;
      draft.row.own_at = now;
      draft.row.fail_count = 0;
      draft.row.deadline_at = deadlineMs(row, now);
      draft.results.push({ at: now, status: input.status, message, latency_ms: null });
      trimResults(draft.results);
    } else {
      const expiresAt = ttl === null ? null : now + ttl * 1000;
      const entry: SubCheck = {
        name: check,
        state: input.status,
        message,
        updated_at: now,
        expires_at: expiresAt,
        last_push_status: input.status,
        last_push_message: message,
        last_push_at: now,
      };
      const index = draft.subchecks.findIndex((item) => item.name === check);
      if (index === -1) draft.subchecks.push(entry);
      else draft.subchecks[index] = entry;
      trigger = message || input.status;
    }

    const next = effectiveState(draft.row.own_state, draft.subchecks);
    draft.row.state = next;
    recordStateChange(draft, previous, next, trigger, now, now);
    return { kind: "write", draft };
  });
}

/** Apply one HTTP pull result. A failure is degraded first, down on the second in a row. */
export async function applyPullResult(
  adapter: DbAdapter,
  monitorId: string,
  input: PullResultInput,
): Promise<MutationOutcome> {
  if (!isState(input.status)) return invalidOutcome("unknown status");
  const now = input.at;
  const message = truncateMessage(input.message);
  const latencyMs = input.latencyMs ?? null;

  return commitMonitor(adapter, monitorId, now, (row) => {
    if (row.paused) return { kind: "early", outcome: noopOutcome(row) };

    const draft = createDraft(row);
    advance(draft, now);
    const previous = draft.row.state;

    let failCount: number;
    let ownState: MonitorState;
    if (input.status === "down") {
      failCount = row.fail_count + 1;
      ownState = failCount >= 2 ? "down" : "degraded";
    } else {
      failCount = 0;
      ownState = input.status;
    }

    draft.row.fail_count = failCount;
    draft.row.own_state = ownState;
    draft.row.own_message = message;
    draft.row.own_at = now;
    draft.row.deadline_at = deadlineMs(row, now);
    draft.results.push({ at: now, status: ownState, message, latency_ms: latencyMs });
    trimResults(draft.results);

    const next = effectiveState(draft.row.own_state, draft.subchecks);
    draft.row.state = next;
    recordStateChange(draft, previous, next, message || ownState, now, now);
    return { kind: "write", draft };
  });
}

/** Evaluate a monitor for elapsed time, a push deadline, a sub-check expiry or an hour end. */
export async function evaluateMonitor(
  adapter: DbAdapter,
  monitorId: string,
  now: number,
): Promise<MutationOutcome> {
  return commitMonitor(adapter, monitorId, now, (row) => {
    if (row.paused) return { kind: "early", outcome: noopOutcome(row) };
    if (row.evaluated_at === null || now <= row.evaluated_at) {
      return { kind: "early", outcome: noopOutcome(row) };
    }
    const draft = createDraft(row);
    advance(draft, now);
    return { kind: "write", draft };
  });
}

/** Delete rollups and events past their retention window in one batch. */
export async function pruneRetention(
  adapter: DbAdapter,
  now: number,
): Promise<{ hourly: number; daily: number; events: number }> {
  const results = await adapter.batch([
    adapter.prepare("DELETE FROM rollup_hourly WHERE hour < ?").bind(now - RETENTION.hourlyMs),
    adapter.prepare("DELETE FROM rollup_daily WHERE day < ?").bind(now - RETENTION.dailyMs),
    adapter.prepare("DELETE FROM events WHERE created_at < ?").bind(now - RETENTION.eventsMs),
  ]);
  return {
    hourly: results[0]?.meta.changes ?? 0,
    daily: results[1]?.meta.changes ?? 0,
    events: results[2]?.meta.changes ?? 0,
  };
}
