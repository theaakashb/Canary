// The public status snapshot: one stored row that every isolate reads, rebuilt
// at a bounded rate for the whole deployment.
//
// A public request reads one row, `public_snapshot` in the `settings` table,
// and answers from it, projected to the visibility stored with it. Only when
// the snapshot is older than half its refresh setting (`public_refresh_seconds`,
// 60, 300 or 900 s; 30 s, 150 s or 450 s), or marked dirty by an admin change,
// does one request rebuild it: it first wins a guarded UPDATE
// (the claim, compared on the claim time it read), then reads the visibility
// and the monitor rows, then writes the snapshot. A claim holds for
// `PUBLIC_CLAIM_MS`, so claims are at least that far apart however many
// isolates or concurrent requests there are. The daily rollup totals are kept
// in the snapshot: the days before yesterday (a scan of every daily rollup)
// are recomputed when the day changes and after `PUBLIC_HISTORY_MS`, and
// yesterday and today (one indexed read per monitor) after
// `PUBLIC_RECENT_MS`. The arithmetic is in docs/SPEC.md.
//
// Staleness: a snapshot is served while it is under its refresh setting old,
// with `max-age` = what is left of that setting, so neither states nor the
// visibility are older than the setting in server and browser caches together,
// plus up to the 5 s clock tolerance below (`PUBLIC_CLOCK_TOLERANCE_MS`): 65 s
// at most at 60 s, 305 s at 300 s and 905 s at 900 s. A visibility or refresh
// change through the API is written into the snapshot at once.
// Each isolate keeps the row in memory for `PUBLIC_MEMORY_MS`; an admin change
// through the API forgets that copy and marks the stored snapshot dirty.
//
// After an admin change: every change adds one to `change_seq`, and a rebuild
// stores the `change_seq` it read before its claim as `built_seq`. While
// `built_seq` is behind, the snapshot predates a change: whatever the refresh
// setting, it is always due for a rebuild and is served under the 60-second
// rules (served while under 60 s old, `max-age` counted from 60 s,
// `refresh_seconds` 60). Claiming clears `dirty` but not this, so a failed
// rebuild or a request that loses the claim cannot bring the old answer back
// as fresh. A rebuild is stored only if `change_seq` has not moved since its
// read, so a change made while it runs is never lost.
//
// Hiding a monitor (`on_public_page` 0) takes it out of the stored answer in the
// same batch (public-snapshot.ts), so it is gone from every answer read after
// that, not only once a rebuild has run. An answer without `choice` was stored by
// a version that shows every monitor; it is cleaned before it is used.
//
// In-flight work: on Node, concurrent requests share one pending read. On
// Workers a pending read belongs to the request that started it, so it is
// never awaited by another request; a read is one row, so each request does
// its own. A request that loses the claim serves the old snapshot while it is
// under its refresh setting old, else answers 503 with Retry-After. After a failed read or
// rebuild an isolate answers 503 for `PUBLIC_FAILURE_HOLD_MS` without reading.
// Every database step has a time limit, so a hung database refuses quickly.

import type { DbAdapter, DbStatement } from "../db/types.ts";
import { dayStart, DAY_MS, HOUR_MS } from "../state/engine.ts";
import {
  PUBLIC_CACHE_SECONDS,
  loadDailyHistory,
  loadPublicMonitors,
  loadRecentDaily,
  loadWindowDaily,
  publicStatusPayload,
  windowStart,
  type PublicMonitor,
  type PublicStatusResponse,
  type RollupTotals,
} from "./public.ts";
import { SNAPSHOT_KEY, repairPublicSnapshotStatement } from "./public-snapshot.ts";
import type { PublicHistoryDays } from "../public-history.ts";
import type { PublicNotice } from "../public-notice.ts";
import { getPublicHistoryDays, getPublicNotice, getPublicRefreshSeconds, getPublicTitle, getVisibility, type Visibility } from "./settings.ts";
import { refreshSecondsOf, type PublicRefreshSeconds } from "../public-refresh.ts";

/** Total staleness allowed at the default 60 s: server copy plus browser `max-age`. */
export const PUBLIC_MAX_STALENESS_MS = PUBLIC_CACHE_SECONDS * 1000;
/** The stored snapshot is rebuilt once it is this old at the default 60 s. */
export const PUBLIC_REBUILD_AFTER_MS = 30_000;

/** Total staleness allowed for a refresh setting: server copy plus browser `max-age`. */
export function publicMaxStalenessMs(refresh: PublicRefreshSeconds): number {
  return refresh * 1000;
}

/** A snapshot with this refresh setting is rebuilt once it is this old. */
export function publicRebuildAfterMs(refresh: PublicRefreshSeconds): number {
  return refresh * 500;
}
/** A claim to rebuild holds this long; claims are at least this far apart. */
export const PUBLIC_CLAIM_MS = 15_000;
/** The daily totals before yesterday are recomputed at least this often. */
export const PUBLIC_HISTORY_MS = 6 * HOUR_MS;
/** Yesterday's and today's daily totals are re-read at least this often. */
export const PUBLIC_RECENT_MS = 10 * 60_000;
/** Each isolate reuses the row it read for this long. */
export const PUBLIC_MEMORY_MS = 5_000;
/** After a failure an isolate refuses without reading for this long. */
export const PUBLIC_FAILURE_HOLD_MS = 5_000;
/** A badge that loses the rebuild claim reads the stored row at most this many times, pausing longer each time. */
export const BADGE_READS = 5;
export const BADGE_PAUSE_MS = 50;
/** Time limit for reading the snapshot row and for a claim. */
export const PUBLIC_DB_TIMEOUT_MS = 3_000;
/** Time limit for a rebuild; it must end inside its claim to be written. */
export const PUBLIC_REBUILD_TIMEOUT_MS = 10_000;

/**
 * How far ahead of a request's start a stored date may be and still be an
 * overlap rather than a clock change: a request takes `now` before its read,
 * and the read is limited to `PUBLIC_DB_TIMEOUT_MS`, so another request's
 * claim or build it can see is at most that far ahead, plus a margin.
 */
export const PUBLIC_CLOCK_TOLERANCE_MS = PUBLIC_DB_TIMEOUT_MS + 2_000;

export { SNAPSHOT_KEY };

/**
 * Time since `at`. A date up to `PUBLIC_CLOCK_TOLERANCE_MS` ahead counts as
 * just now (overlapping requests); one further ahead gives null, because the
 * clock was set back and the date must not be trusted.
 */
export function elapsedSince(now: number, at: number): number | null {
  const age = now - at;
  if (age >= 0) return age;
  return -age <= PUBLIC_CLOCK_TOLERANCE_MS ? 0 : null;
}

export interface StoredSnapshot {
  /** When the visibility and monitor rows were read; 0 before the first build. */
  built_at: number;
  /** When the last claim to rebuild was made. */
  claimed_at: number;
  /** 1 after an admin change: the next request may claim at once. Cleared by the claim. */
  dirty: number;
  /** Counts admin changes; absent on older rows (0). */
  change_seq?: number;
  /** The `change_seq` this snapshot's rebuild read before its claim; behind `change_seq` means a change is not in it yet. */
  built_seq?: number;
  visibility: Visibility;
  /** The refresh setting this snapshot is served under; absent on rows from before it existed, which read as 60. */
  refresh_seconds?: PublicRefreshSeconds;
  /** `history` covers days before this one; `recent` this day and later. */
  history_day: number;
  history_built_at: number;
  history: Record<string, RollupTotals>;
  /** The history length `history` and `recent` were read for; absent or null means every stored day. */
  history_window?: PublicHistoryDays | null;
  /** The history length `monitors` were worked out for. Kept apart: a rebuild can store new totals and then stop. */
  monitors_window?: PublicHistoryDays | null;
  recent_built_at: number;
  recent: Record<string, RollupTotals>;
  monitors: PublicMonitor[];
  /** 1 when stored by a version that leaves hidden monitors out. */
  choice?: 1;
  /** The page's name, or null. */
  title?: string | null;
  /** The announcement as last read, ended or not: each answer checks its end time. */
  notice?: PublicNotice | null;
}

/** A badge answer: the public answer, or the grey unknown badge when the state cannot be known. */
export type BadgeAnswer = PublicAnswer | { kind: "unknown" };

export type PublicAnswer =
  | { kind: "off"; builtAt: number; refreshSeconds: PublicRefreshSeconds }
  | {
      kind: "ok";
      payload: PublicStatusResponse;
      builtAt: number;
      /** Internal only: the stored snapshot's monitors and level, for the status badge. Never serialized to /api/status. */
      visibility: Exclude<Visibility, "off">;
      monitors: PublicMonitor[];
    };

/** A public status request that is refused for now; answer 503 with Retry-After. */
export class PublicUnavailable extends Error {
  readonly retryAfterSeconds: number;
  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("database step timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function parseStored(raw: string | undefined): StoredSnapshot | null {
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(raw) as StoredSnapshot;
    return typeof value === "object" && value !== null && Array.isArray(value.monitors) ? value : null;
  } catch {
    return null;
  }
}

interface Read {
  stored: StoredSnapshot | null;
  readAt: number;
}

async function readSnapshot(db: DbAdapter, now: number): Promise<Read> {
  const select = () => db.prepare("SELECT value FROM settings WHERE key = ?").bind(SNAPSHOT_KEY);
  const result = await select().all<{ value: string }>();
  let stored = parseStored(result.results[0]?.value);
  if (stored !== null && stored.choice === undefined) {
    // One transaction: an old version still running could store its answer again between the two.
    const [, repaired] = await db.batch<{ value: string }>([repairPublicSnapshotStatement(db), select()]);
    stored = parseStored(repaired.results[0]?.value);
  }
  return { stored, readAt: now };
}

const EMPTY_SNAPSHOT: StoredSnapshot = {
  built_at: 0,
  claimed_at: 0,
  dirty: 0,
  visibility: "off",
  refresh_seconds: 60,
  history_day: 0,
  history_built_at: 0,
  history: {},
  recent_built_at: 0,
  recent: {},
  monitors: [],
  choice: 1,
};

/**
 * Try to become the one request that rebuilds. Returns the claim time on
 * success, null when another request holds or just took the claim.
 */
async function claim(db: DbAdapter, stored: StoredSnapshot | null, now: number): Promise<number | null> {
  if (stored === null) {
    const result = await db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING")
      .bind(SNAPSHOT_KEY, JSON.stringify({ ...EMPTY_SNAPSHOT, claimed_at: now }))
      .run();
    return (result.meta.changes ?? 0) > 0 ? now : null;
  }
  // An admin change (dirty) may claim at once; otherwise a claim holds for
  // PUBLIC_CLAIM_MS. The claim clears `dirty`, so later requests wait again.
  // A claim dated slightly ahead is an overlapping request and holds; one far
  // ahead (the clock was set back) does not. The UPDATE below compares the
  // exact claim time read, so it agrees with whatever this decided.
  const claimAge = elapsedSince(now, stored.claimed_at);
  if (!stored.dirty && claimAge !== null && claimAge < PUBLIC_CLAIM_MS) return null;
  const result = await db
    .prepare(
      `UPDATE settings SET value = json_set(value, '$.claimed_at', ?, '$.dirty', 0)
       WHERE key = ? AND json_extract(value, '$.claimed_at') = ?`,
    )
    .bind(now, SNAPSHOT_KEY, stored.claimed_at)
    .run();
  return (result.meta.changes ?? 0) > 0 ? now : null;
}

async function rebuild(
  db: DbAdapter,
  stored: StoredSnapshot | null,
  claimedAt: number,
  now: number,
): Promise<StoredSnapshot> {
  const base = stored ?? EMPTY_SNAPSHOT;
  const visibility = await getVisibility(db);
  const refreshSeconds = await getPublicRefreshSeconds(db);
  // Read before the claim, so any change after that read leaves this snapshot behind.
  const builtSeq = changeSeq(base);
  let next: StoredSnapshot;
  if (visibility === "off") {
    // Nothing is public: keep the totals, read no monitors.
    next = {
      ...base,
      built_at: now,
      claimed_at: claimedAt,
      dirty: 0,
      built_seq: builtSeq,
      visibility,
      refresh_seconds: refreshSeconds,
      monitors: [],
      title: null,
      notice: null,
    };
  } else {
    const window = await getPublicHistoryDays(db);
    // Days from yesterday on are read separately, so an hour closed after
    // midnight for yesterday still counts; older days are kept for hours.
    const fromDay = dayStart(now) - DAY_MS;
    const historyAge = elapsedSince(now, base.history_built_at);
    const historyFresh =
      base.history_built_at > 0 && base.history_day === fromDay && (base.history_window ?? null) === window && historyAge !== null && historyAge < PUBLIC_HISTORY_MS &&
      // During a deploy the old version can leave totals of the other kind; only a chosen length's have `days`.
      Object.values(base.history).every((entry) => (entry.days !== undefined) === (window !== null));
    let history = base.history;
    if (!historyFresh) {
      history =
        window === null ? await loadDailyHistory(db, fromDay) : await loadWindowDaily(db, windowStart(now, window), fromDay);
      // Stored at once in its own guarded write, so a rebuild that stops
      // later does not make the next claim scan every rollup again.
      await db
        .prepare(
          // The kept recent totals still include the day that just moved into
          // the history, so they are marked for a re-read in the same write.
          `UPDATE settings SET value = json_set(value, '$.history', json(?), '$.history_day', ?, '$.history_built_at', ?,
                                                '$.history_window', json(?), '$.recent_built_at', 0)
           WHERE key = ? AND json_extract(value, '$.claimed_at') = ?`,
        )
        .bind(JSON.stringify(history), fromDay, now, JSON.stringify(window), SNAPSHOT_KEY, claimedAt)
        .run();
    }
    const recentAge = elapsedSince(now, base.recent_built_at);
    const recentFresh =
      historyFresh && base.recent_built_at > 0 && recentAge !== null && recentAge < PUBLIC_RECENT_MS;
    const recent = recentFresh
      ? base.recent
      : await (window === null ? loadRecentDaily(db, fromDay) : loadWindowDaily(db, fromDay));
    next = {
      built_at: now,
      claimed_at: claimedAt,
      dirty: 0,
      change_seq: builtSeq,
      built_seq: builtSeq,
      visibility,
      refresh_seconds: refreshSeconds,
      history_day: fromDay,
      history_built_at: historyFresh ? base.history_built_at : now,
      history,
      history_window: window,
      monitors_window: window,
      recent_built_at: recentFresh ? base.recent_built_at : now,
      recent,
      monitors: await loadPublicMonitors(db, now, window, history, recent),
      choice: 1,
      title: await getPublicTitle(db),
      notice: await getPublicNotice(db),
    };
  }
  // Written only while this request still holds its claim and no admin change
  // came in since its read (`change_seq` unchanged, `dirty` still clear);
  // otherwise the next claim rebuilds again.
  const written = await db
    .prepare(
      `UPDATE settings SET value = ?
       WHERE key = ? AND json_extract(value, '$.claimed_at') = ? AND json_extract(value, '$.dirty') = 0
         AND COALESCE(json_extract(value, '$.change_seq'), 0) = ?`,
    )
    .bind(JSON.stringify(next), SNAPSHOT_KEY, claimedAt, builtSeq)
    .run();
  // Not stored: an admin change came in while it ran (or the claim was lost). This
  // request still gets the answer, but under the 60-second rules, and the
  // isolate's copy stays due for a rebuild.
  if ((written.meta.changes ?? 0) === 0) return { ...next, change_seq: builtSeq + 1 };
  return next;
}

export class PublicStatusCache {
  readonly #now: () => number;
  readonly #dbTimeoutMs: number;
  readonly #rebuildTimeoutMs: number;
  #memory: Read | null = null;
  #generation = 0;
  #pending: { generation: number; promise: Promise<PublicAnswer> } | null = null;
  #failedUntil = 0;

  constructor(options: { now?: () => number; dbTimeoutMs?: number; rebuildTimeoutMs?: number } = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#dbTimeoutMs = options.dbTimeoutMs ?? PUBLIC_DB_TIMEOUT_MS;
    this.#rebuildTimeoutMs = options.rebuildTimeoutMs ?? PUBLIC_REBUILD_TIMEOUT_MS;
  }

  /**
   * The answer for one request. `sharePending` shares one in-flight read
   * between concurrent requests; use it on Node only.
   */
  async get(
    db: DbAdapter,
    options: { sharePending: boolean; waitUntil?: (promise: Promise<unknown>) => void },
  ): Promise<PublicAnswer> {
    const now = this.#now();
    if (now < this.#failedUntil) {
      throw new PublicUnavailable("recent failure", Math.max(1, Math.ceil((this.#failedUntil - now) / 1000)));
    }
    const memory = this.#memory;
    if (memory !== null && now - memory.readAt >= 0 && now - memory.readAt < PUBLIC_MEMORY_MS) {
      const answer = this.#fresh(memory.stored, now);
      if (answer !== null) return answer;
    }
    if (options.sharePending && this.#pending !== null && this.#pending.generation === this.#generation) {
      return this.#pending.promise;
    }
    const promise = this.#load(db, now);
    // On Workers the read, claim and rebuild run under this request's
    // waitUntil(), so a visitor who disconnects cannot stop a rebuild halfway
    // and leave the claim taken. The promise is still this request's own.
    options.waitUntil?.(promise.catch(() => undefined));
    if (options.sharePending) {
      const pending = { generation: this.#generation, promise };
      this.#pending = pending;
      const clear = (): void => {
        if (this.#pending === pending) this.#pending = null;
      };
      promise.then(clear, clear);
    }
    return promise;
  }

  /** The answer from a snapshot that needs no rebuild, else null. */
  #fresh(stored: StoredSnapshot | null, now: number): PublicAnswer | null {
    if (stored === null || stored.built_at <= 0 || stored.dirty || changePending(stored)) return null;
    // A snapshot dated far in the future (the clock was set back) is stale.
    const age = elapsedSince(now, stored.built_at);
    if (age === null || age >= publicRebuildAfterMs(snapshotRefresh(stored))) return null;
    return this.#answer(stored);
  }

  #answer(stored: StoredSnapshot): PublicAnswer {
    const refreshSeconds = snapshotRefresh(stored);
    if (stored.visibility === "off") return { kind: "off", builtAt: stored.built_at, refreshSeconds };
    const payload = publicStatusPayload(
      stored.visibility,
      stored.monitors,
      refreshSeconds,
      stored.built_at,
      stored.monitors_window ?? null,
    );
    if (stored.title) payload.title = stored.title;
    // The clock, not the snapshot's age, decides whether the announcement has ended.
    const notice = stored.notice;
    if (notice && (notice.ends_at === null || this.#now() < notice.ends_at)) payload.notice = notice;
    return {
      kind: "ok",
      payload,
      builtAt: stored.built_at,
      visibility: stored.visibility,
      monitors: stored.monitors,
    };
  }

  async #load(db: DbAdapter, now: number): Promise<PublicAnswer> {
    const generation = this.#generation;
    try {
      const read = await withTimeout(readSnapshot(db, now), this.#dbTimeoutMs);
      if (generation === this.#generation) this.#memory = read;
      const fresh = this.#fresh(read.stored, now);
      if (fresh !== null) return fresh;
      const claimedAt = await withTimeout(claim(db, read.stored, now), this.#dbTimeoutMs);
      if (claimedAt === null) {
        // Another request is rebuilding: serve the old snapshot while it is
        // still within the staleness limit.
        const old = read.stored;
        const oldAge = old === null || old.built_at <= 0 ? null : elapsedSince(now, old.built_at);
        if (old !== null && oldAge !== null && oldAge < publicMaxStalenessMs(snapshotRefresh(old))) {
          return this.#answer(old);
        }
        throw new PublicUnavailable("snapshot is being rebuilt", 2);
      }
      const built = await withTimeout(rebuild(db, read.stored, claimedAt, now), this.#rebuildTimeoutMs);
      if (generation === this.#generation) this.#memory = { stored: built, readAt: now };
      return this.#answer(built);
    } catch (error) {
      if (error instanceof PublicUnavailable) throw error;
      this.#failedUntil = this.#now() + PUBLIC_FAILURE_HOLD_MS;
      throw new PublicUnavailable("public status is unavailable", Math.ceil(PUBLIC_FAILURE_HOLD_MS / 1000));
    }
  }

  /**
   * The answer for a status badge, or `{ kind: "unknown" }` for the grey badge
   * with no monitor name.
   *
   * A fresh snapshot is served as the public endpoint serves it. When the
   * snapshot is old, one request rebuilds it and the other badge requests
   * read the stored row again at most BADGE_READS times, pausing longer each
   * time; if a stored answer is still within the public staleness limit when
   * they stop, it is served as /api/status would serve it, otherwise the badge
   * is unknown. A stored snapshot older than its refresh setting is never
   * shown. A failed read or rebuild holds off both badges and /api/status for
   * PUBLIC_FAILURE_HOLD_MS and answers the unknown badge. Visibility off is
   * written into the stored snapshot at once, so it answers the off 404 even
   * when the snapshot is old; when no stored snapshot tells whether status is
   * on, the badge is unknown.
   */
  async badge(db: DbAdapter, options: { waitUntil?: (promise: Promise<unknown>) => void } = {}): Promise<BadgeAnswer> {
    const start = this.#now();
    if (start < this.#failedUntil) return { kind: "unknown" };
    const memory = this.#memory;
    if (memory !== null && start - memory.readAt >= 0 && start - memory.readAt < PUBLIC_MEMORY_MS) {
      const answer = this.#fresh(memory.stored, start);
      if (answer !== null) return answer;
    }
    const generation = this.#generation;
    let fallback: PublicAnswer | null = null;
    const work = (async (): Promise<BadgeAnswer> => {
      for (let attempt = 0; attempt < BADGE_READS; attempt++) {
        if (attempt > 0) await new Promise<void>((resolve) => setTimeout(resolve, BADGE_PAUSE_MS * attempt));
        // The clock is read again on every try: a claim another request made meanwhile is recent, not a clock set back.
        const now = this.#now();
        try {
          const read = await withTimeout(readSnapshot(db, now), this.#dbTimeoutMs);
          if (generation === this.#generation) this.#memory = read;
          const stored = read.stored;
          // Visibility off is written into the stored snapshot at once, so it is trusted even when the snapshot is old.
          // A placeholder that was never built (built_at 0) says nothing: the first build may still be needed.
          if (stored !== null && stored.visibility === "off" && stored.built_at > 0) {
            return { kind: "off", builtAt: stored.built_at, refreshSeconds: snapshotRefresh(stored) };
          }
          const fresh = this.#fresh(stored, now);
          if (fresh !== null) return fresh;
          if (stored !== null && stored.built_at > 0) {
            const age = elapsedSince(now, stored.built_at);
            if (age !== null && age < publicMaxStalenessMs(snapshotRefresh(stored))) fallback = this.#answer(stored);
          }
          // A claim holds for PUBLIC_CLAIM_MS from its start, even on the first build, which is longer than the
          // rebuild limit: a slow build keeps its claim and is stored, and no build can overwrite a newer one.
          const claimedAt = await withTimeout(claim(db, stored, now), this.#dbTimeoutMs);
          if (claimedAt !== null) {
            const built = await withTimeout(rebuild(db, stored, claimedAt, now), this.#rebuildTimeoutMs);
            if (generation === this.#generation) this.#memory = { stored: built, readAt: now };
            return this.#answer(built);
          }
        } catch (error) {
          if (error instanceof PublicUnavailable) throw error;
          // A failed read or rebuild holds off badges and /api/status for a few seconds, then the grey badge.
          this.#failedUntil = this.#now() + PUBLIC_FAILURE_HOLD_MS;
          return { kind: "unknown" };
        }
      }
      // Someone else was rebuilding all along: an answer still within the public limit is as fresh as /api/status would serve.
      return fallback ?? { kind: "unknown" };
    })();
    // On Workers the read, claim and rebuild run under this request's waitUntil().
    options.waitUntil?.(work.catch(() => undefined));
    try {
      return await work;
    } catch (error) {
      if (error instanceof PublicUnavailable) throw error;
      this.#failedUntil = this.#now() + PUBLIC_FAILURE_HOLD_MS;
      return { kind: "unknown" };
    }
  }

  /** `Cache-Control` for an answer, within the staleness limit of its refresh setting. */
  cacheControl(answer: PublicAnswer): string {
    const now = this.#now();
    const age = Math.max(0, now - answer.builtAt);
    const refresh = answer.kind === "ok" ? answer.payload.refresh_seconds : answer.refreshSeconds;
    // No cache may keep an announcement past its end.
    const endsAt = (answer.kind === "ok" ? answer.payload.notice?.ends_at : null) ?? Infinity;
    const seconds = Math.max(0, Math.floor(Math.min(publicMaxStalenessMs(refresh) - age, endsAt - now) / 1000));
    return `public, max-age=${seconds}`;
  }

  /** Forget this isolate's copy, any read in flight and a failure hold. */
  reset(): void {
    this.#generation += 1;
    this.#memory = null;
    this.#pending = null;
    this.#failedUntil = 0;
  }
}

function changeSeq(stored: StoredSnapshot): number {
  return typeof stored.change_seq === "number" ? stored.change_seq : 0;
}

/** An admin change was made that no stored rebuild has started after. */
function changePending(stored: StoredSnapshot): boolean {
  const built = typeof stored.built_seq === "number" ? stored.built_seq : 0;
  return changeSeq(stored) > built;
}

/**
 * The refresh setting a stored snapshot is served under: 60 s while an admin
 * change is not in it yet, otherwise its own; a row from before the setting
 * existed reads as 60 s.
 */
function snapshotRefresh(stored: StoredSnapshot): PublicRefreshSeconds {
  return changePending(stored) ? 60 : refreshSecondsOf(stored.refresh_seconds);
}

/**
 * The statement that marks the stored snapshot for a rebuild at the next
 * public request, after an admin change. Pass `visibility` when it changed, so
 * the snapshot stops serving the old level at once, and `refreshSeconds` when
 * the refresh setting changed, so it is served under the new timing at once.
 */
export function markPublicSnapshotDirty(
  db: DbAdapter,
  visibility?: Visibility,
  refreshSeconds?: PublicRefreshSeconds,
): DbStatement {
  // Already dirty means no claim since the last change, so the next rebuild reads after this one too.
  const bump = "'$.change_seq', COALESCE(json_extract(value, '$.change_seq'), 0) + 1";
  if (visibility === undefined && refreshSeconds === undefined) {
    return db
      .prepare(
        `UPDATE settings SET value = json_set(value, '$.dirty', 1, ${bump}) WHERE key = ? AND json_extract(value, '$.dirty') = 0`,
      )
      .bind(SNAPSHOT_KEY);
  }
  const sets = ["'$.dirty', 1", bump];
  const binds: unknown[] = [];
  if (visibility !== undefined) {
    sets.push("'$.visibility', ?");
    binds.push(visibility);
  }
  if (refreshSeconds !== undefined) {
    sets.push("'$.refresh_seconds', ?");
    binds.push(refreshSeconds);
  }
  return db
    .prepare(`UPDATE settings SET value = json_set(value, ${sets.join(", ")}) WHERE key = ?`)
    .bind(...binds, SNAPSHOT_KEY);
}

/** The cache used by the `/api/status` route in this process or isolate. */
export const publicStatusCache = new PublicStatusCache();

export function resetPublicStatusCache(): void {
  publicStatusCache.reset();
}
