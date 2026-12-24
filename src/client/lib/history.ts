// The longer history past the last 60 checks: hourly bars for 7 days and daily
// bars for a year, drawn from the same check bars as the last 60 checks. An
// hour or day is a bar in its worst state: solid when up, striped when
// degraded, outlined when down, and a short stub when there is no data.

import { clock, duration, NBSP } from "./format.ts";
import type { Kind } from "./monitor.ts";
import type { ApiFigure, ApiState, Visibility } from "./types.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type HistoryKind = "hours" | "days";
export type HistoryBarKind = "up" | "degraded" | "down" | "none";

/** One bar per hour or day: down beats degraded beats up; a figure of null is a day without data. */
export function historyBars(figures: readonly (ApiFigure | null)[]): HistoryBarKind[] {
  return figures.map((f) => {
    if (f === null) return "none";
    if (f.down_ms > 0) return "down";
    if (f.degraded_ms > 0) return "degraded";
    return "up";
  });
}

export interface HistoryView {
  bars: HistoryBarKind[];
  /** The counts in words: "10 days with a failure, 7 minutes down in all." */
  summary: string;
  /** The whole thing in words, for the bars' label and tooltip. */
  label: string;
  /** The visible line under the bars: what each bar is, the counts, and the zone. */
  hint: string;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function localTime(t: number): string {
  const d = new Date(t);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${clock(t)}`;
}

function utcDate(t: number): string {
  const d = new Date(t);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function listWords(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The counts in words. A bar with a failure is "a day with a failure", not a
 * day that was down all day, and the time down is added up when the data has
 * at least a second of it. Empty bars are "before it was added" only when the
 * monitor's created_at lies inside the period shown and the bar is before it;
 * any other empty bar is a gap. "No failures since it was added" is said only
 * when created_at lies inside the period shown; with a gap at the start of a
 * period the monitor predates, it says "No failures in the recorded time."
 * A monitor down now starts with "Down now."; otherwise one whose latest
 * result failed starts with "Latest result failed."; then the rest follows,
 * on both strips. A history with nothing in the period says "Nothing recorded
 * yet." only while the monitor was added inside it; an older monitor gets
 * "Nothing recorded in the last 7 days." (or "the last year").
 */
export function historySummary(
  kind: HistoryKind,
  figures: readonly (ApiFigure | null)[],
  options: { createdAt?: number; first?: number; state?: Kind; latest?: ApiState } = {},
): string {
  const bars = historyBars(figures);
  const step = kind === "hours" ? HOUR_MS : DAY_MS;
  const n = bars.length;
  const first = options.first;
  const createdAt = options.createdAt;
  const span = kind === "hours" ? "the last 7 days" : "the last year";
  // The monitor was added inside the period shown only when its creation time falls in it.
  const addedInside = createdAt !== undefined && first !== undefined && createdAt >= first && createdAt < first + n * step;
  const olderThanPeriod = createdAt !== undefined && first !== undefined && createdAt < first;
  const lead = options.state === "down" ? "Down now." : options.latest === "down" ? "Latest result failed." : undefined;
  let rest: string;
  if (bars.every((b) => b === "none")) {
    rest = olderThanPeriod ? `Nothing recorded in ${span}.` : "Nothing recorded yet.";
  } else {
    let beforeAdded = 0;
    if (addedInside) {
      for (let i = 0; i < n; i++) {
        if (bars[i] === "none" && first! + i * step < createdAt!) beforeAdded++;
      }
    }
    const firstData = bars.findIndex((b) => b !== "none");
    const leading = firstData < 0 ? 0 : firstData;
    const count = (k: HistoryBarKind) => bars.filter((b) => b === k).length;
    const down = count("down");
    const degraded = count("degraded");
    const nodata = count("none");
    const gaps = nodata - beforeAdded;
    const downMs = figures.reduce((sum, f) => sum + (f === null ? 0 : Math.max(0, f.down_ms)), 0);
    const unit = (n: number) => (kind === "hours" ? (n === 1 ? "hour" : "hours") : n === 1 ? "day" : "days");
    const parts: string[] = [];
    if (down) parts.push(`${down} ${unit(down)} with a failure${downMs >= 1000 ? `, ${duration(downMs)} down in all` : ""}`);
    if (degraded) parts.push(`${degraded} ${unit(degraded)} degraded`);
    if (gaps) parts.push(`${gaps} ${unit(gaps)} without data`);
    if (beforeAdded) parts.push(`${beforeAdded} ${unit(beforeAdded)} without data before it was added`);
    if (!down && !degraded && lead === undefined) {
      const since = addedInside ? "since it was added" : leading > 0 ? "in the recorded time" : `in ${span}`;
      rest = parts.length ? `No failures ${since}. ${listWords(parts)}.` : `No failures ${since}.`;
    } else {
      rest = parts.length ? `${listWords(parts)}.` : "";
    }
  }
  if (lead === undefined) return rest;
  return rest ? `${lead} ${rest}` : lead;
}

export interface HistoryState {
  state?: Kind;
  latest?: ApiState;
}

/**
 * The state and latest result to word a history answer with. While a newer
 * read is pending, the state and result saved with the shown answer count too:
 * a failure then or now keeps its lead, so old history never meets a newer
 * state to say "No failures". Otherwise only the live ones count, so a single
 * failed check loses "Latest result failed." at the next good one.
 */
export function historyWordsState(read: HistoryState, live: HistoryState, pending: boolean): HistoryState {
  if (!pending) return { state: live.state, latest: live.latest };
  return {
    state: live.state === "down" || read.state === "down" ? "down" : live.state,
    latest: live.latest === "down" || read.latest === "down" ? "down" : live.latest,
  };
}

/**
 * When the history is read: the monitor's state and the newest entry of its
 * "Changes" list. `change` is undefined while the list for the latest refresh
 * has not arrived; "" when the list is empty. `refresh` names the monitor
 * list refresh the key comes from (its `updatedAt`).
 */
export interface HistoryKey {
  kind: Kind;
  change: string | undefined;
  refresh?: number;
}

/** The newest change's identity, for HistoryKey; "" when there is none. */
export function newestChangeKey(changes: readonly { at: number; to: string }[]): string {
  const newest = changes[0];
  return newest === undefined ? "" : `${newest.at}:${newest.to}`;
}

/**
 * Whether a new key needs a history read, and the key now known. The first
 * key reads (the panel opened). A new state reads. A list that has not arrived
 * yet changes nothing. A list that arrives after a read made before it was
 * known (on opening, or with a new state) is taken without a second read
 * only when it comes from the same refresh as that read; a list from a later
 * refresh may hold a change the read did not see, so it reads. A different
 * newest change reads.
 */
export function nextHistoryRead(known: HistoryKey | undefined, next: HistoryKey): { read: boolean; known: HistoryKey } {
  if (known === undefined || next.kind !== known.kind) return { read: true, known: next };
  if (next.change === undefined || next.change === known.change) return { read: false, known };
  if (known.change === undefined && next.refresh === known.refresh) return { read: false, known: next };
  return { read: true, known: next };
}

/**
 * Whether the shown history may be older than the live state: a newer read
 * is under way, or the state it was read for is not the state now (drawn
 * before the read for the new state was started).
 */
export function historyReadPending(shown: { seq: number; kind: Kind }, readSeq: number, kind: Kind): boolean {
  return shown.seq !== readSeq || shown.kind !== kind;
}

export interface HistoryReader {
  /** The number of the newest read started; 0 before the first. */
  readonly seq: number;
  /** Look at a new key; starts a read and returns true when it needs one. */
  see(next: HistoryKey): boolean;
  /** Ignore every answer from now on (the panel closed or shows another monitor). */
  close(): void;
}

/**
 * Reads one monitor's history when its key says so, and hands over only the
 * newest read's answer or error: a late answer for an earlier key, or one that
 * arrives after close(), is dropped.
 */
export function createHistoryReader<T>(
  load: () => Promise<T>,
  deliver: (result: { seq: number; ok: true; value: T } | { seq: number; ok: false; error: unknown }) => void,
): HistoryReader {
  let known: HistoryKey | undefined;
  let seq = 0;
  let closed = false;
  return {
    get seq() {
      return seq;
    },
    see(next) {
      if (closed) return false;
      const step = nextHistoryRead(known, next);
      known = step.known;
      if (!step.read) return false;
      const mine = ++seq;
      load().then(
        (value) => {
          if (!closed && mine === seq) deliver({ seq: mine, ok: true, value });
        },
        (error: unknown) => {
          if (!closed && mine === seq) deliver({ seq: mine, ok: false, error });
        },
      );
      return true;
    },
    close() {
      closed = true;
    },
  };
}

export interface HistoryData {
  hours_start?: number;
  hours: readonly (ApiFigure | null)[];
  days_start?: number;
  days: readonly (ApiFigure | null)[];
  /** When the monitor was added (ApiMonitor.created_at), so empty bars before it can be told from gaps. */
  created_at?: number;
  /** The monitor's current state, so the words never deny a failure going on now. */
  state?: Kind;
  /** Its latest recorded result, for the same reason when a job reports its own failure. */
  latest?: ApiState;
}

/**
 * The bars and their words, for the hour strip or the day strip of an
 * ApiHistory. Hours are shown in the reader's time zone; days are UTC days,
 * as the API counts them, and the words say so. `readAt` is when the bars were
 * read, so a page left open shows how old they are.
 */
export function historyView(kind: HistoryKind, data: HistoryData, now: number, zone: string, readAt?: number): HistoryView {
  const figures = kind === "hours" ? data.hours : data.days;
  const start = kind === "hours" ? data.hours_start : data.days_start;
  const bars = historyBars(figures);
  const step = kind === "hours" ? HOUR_MS : DAY_MS;
  const firstStart = start ?? (kind === "hours" ? Math.floor(now / HOUR_MS) * HOUR_MS : Math.floor(now / DAY_MS) * DAY_MS) - (bars.length - 1) * step;
  const summary = historySummary(kind, figures, {
    createdAt: data.created_at,
    first: firstStart,
    state: data.state,
    latest: data.latest,
  });
  const read = readAt === undefined ? "" : ` Read at ${clock(readAt)}.`;
  if (bars.length === 0) return { bars, summary: "Nothing recorded yet.", label: "No history yet.", hint: "Nothing recorded yet." };
  if (bars.every((b) => b === "none")) {
    const label = kind === "hours" ? `Last 7 days, one bar per hour. ${summary}` : `Last year, one bar per UTC day. ${summary}`;
    return { bars, summary, label, hint: `${summary}${kind === "hours" ? ` Times are in ${zone}.` : " Days are UTC days."}${read}` };
  }
  if (kind === "hours") {
    const first = firstStart;
    const last = first + (bars.length - 1) * HOUR_MS;
    const label = `Last 7 days, one bar per hour. From ${localTime(first)} to ${localTime(last)}. ${summary}`;
    const hint = `One bar per hour, oldest left. ${summary} Times are in ${zone}.${read}`;
    return { bars, summary, label, hint };
  }
  const first = firstStart;
  const last = first + (bars.length - 1) * DAY_MS;
  const label = `Last year, one bar per UTC day. From ${utcDate(first)} to ${utcDate(last)}, UTC days. ${summary}`;
  const hint = `One bar per UTC day, oldest left. ${summary} Days are UTC days.${read}`;
  return { bars, summary, label, hint };
}

/** The badge's address for a monitor, on this Canary. */
export function badgeUrl(origin: string, id: string): string {
  return `${origin}/api/badge/${encodeURIComponent(id)}.svg`;
}

export interface StripView {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}

/**
 * Where a plain key moves a history strip: Left and Right by most of the visible width (about 9 presses
 * across the year at 390 px, not 46), Home to the oldest, End to the newest. Null for other keys or with a modifier.
 */
export interface KeyModifiers {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

export function historyKeyScroll(key: string, view: StripView, modifiers: KeyModifiers = {}): number | null {
  // Only plain keys: Alt+Left/Right (back and forward), Cmd+Left, Ctrl+Home and Shift+End keep their browser meaning.
  if (modifiers.altKey || modifiers.ctrlKey || modifiers.metaKey || modifiers.shiftKey) return null;
  const page = Math.max(40, Math.round(view.clientWidth * 0.8));
  const max = Math.max(0, view.scrollWidth - view.clientWidth);
  if (key === "ArrowLeft") return Math.max(0, view.scrollLeft - page);
  if (key === "ArrowRight") return Math.min(max, view.scrollLeft + page);
  if (key === "Home") return 0;
  if (key === "End") return max;
  return null;
}

/** Whether the monitor's page offers Copy badge: only while the public status page is on. */
export function showsBadge(visibility: Visibility | undefined): boolean {
  return visibility === "status" || visibility === "details";
}

/** How long an hour or day bar is drawn: up and degraded bars are half height, like a push check; down bars are full height. */
export function historyBarHeight(kind: HistoryBarKind): string | undefined {
  return kind === "up" || kind === "degraded" ? "50%" : undefined;
}

export { NBSP };
