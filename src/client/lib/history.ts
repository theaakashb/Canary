// The longer history past the last 60 checks: hourly bars for 7 days and daily
// bars for a year, drawn from the same check bars as the last 60 checks. An
// hour or day is a bar in its worst state: solid when up, striped when
// degraded, outlined when down, and a short stub when there is no data.

import { clock, duration, NBSP } from "./format.ts";
import type { ApiFigure, Visibility } from "./types.ts";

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
 * at least a second of it. Empty bars before the first data are days or hours
 * before the monitor was added. A history with nothing recorded says so, and
 * never "No failures".
 */
export function historySummary(kind: HistoryKind, figures: readonly (ApiFigure | null)[]): string {
  const bars = historyBars(figures);
  if (bars.every((b) => b === "none")) return "Nothing recorded yet.";
  const firstData = bars.findIndex((b) => b !== "none");
  const leading = firstData < 0 ? 0 : firstData;
  const count = (k: HistoryBarKind) => bars.filter((b) => b === k).length;
  const down = count("down");
  const degraded = count("degraded");
  const nodata = count("none");
  const downMs = figures.reduce((sum, f) => sum + (f === null ? 0 : Math.max(0, f.down_ms)), 0);
  const unit = (n: number) => (kind === "hours" ? (n === 1 ? "hour" : "hours") : n === 1 ? "day" : "days");
  const span = kind === "hours" ? "the last 7 days" : "the last year";
  const parts: string[] = [];
  if (down) parts.push(`${down} ${unit(down)} with a failure${downMs >= 1000 ? `, ${duration(downMs)} down in all` : ""}`);
  if (degraded) parts.push(`${degraded} ${unit(degraded)} degraded`);
  if (nodata) parts.push(`${nodata} ${unit(nodata)} without data${leading > 0 && nodata === leading ? " before it was added" : ""}`);
  if (!down && !degraded) {
    const since = leading > 0 ? "since it was added" : `in ${span}`;
    return nodata ? `No failures ${since}. ${listWords(parts)}.` : `No failures ${since}.`;
  }
  return `${listWords(parts)}.`;
}

export interface HistoryData {
  hours_start?: number;
  hours: readonly (ApiFigure | null)[];
  days_start?: number;
  days: readonly (ApiFigure | null)[];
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
  const summary = historySummary(kind, figures);
  const read = readAt === undefined ? "" : ` Read at ${clock(readAt)}.`;
  if (bars.length === 0) return { bars, summary: "Nothing recorded yet.", label: "No history yet.", hint: "Nothing recorded yet." };
  if (bars.every((b) => b === "none")) {
    const label = kind === "hours" ? `Last 7 days, one bar per hour. Nothing recorded yet.` : `Last year, one bar per UTC day. Nothing recorded yet.`;
    return { bars, summary, label, hint: `Nothing recorded yet.${kind === "hours" ? ` Times are in ${zone}.` : " Days are UTC days."}${read}` };
  }
  if (kind === "hours") {
    const first = start ?? Math.floor(now / HOUR_MS) * HOUR_MS - (bars.length - 1) * HOUR_MS;
    const last = first + (bars.length - 1) * HOUR_MS;
    const label = `Last 7 days, one bar per hour. From ${localTime(first)} to ${localTime(last)}. ${summary}`;
    const hint = `One bar per hour, oldest left. ${summary} Times are in ${zone}.${read}`;
    return { bars, summary, label, hint };
  }
  const first = start ?? Math.floor(now / DAY_MS) * DAY_MS - (bars.length - 1) * DAY_MS;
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
 * Where a key moves a history strip: Left and Right by most of the visible width (about 7 presses
 * across the year at 390 px, not 46), Home to the oldest, End to the newest. Null for other keys.
 */
export function historyKeyScroll(key: string, view: StripView): number | null {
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
