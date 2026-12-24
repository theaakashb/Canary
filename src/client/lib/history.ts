// The longer history past the last 60 checks: hourly bars for 7 days and daily
// bars for a year, drawn from the same check bars as the last 60 checks. An
// hour or day is a bar in its worst state: solid when up, striped when
// degraded, outlined when down, and a short stub when there is no data.

import { clock, NBSP } from "./format.ts";
import type { ApiFigure } from "./types.ts";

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
  /** The counts in words: "2 hours down, 1 hour degraded and 3 hours without data." */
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

/** The counts of bars in words. */
export function historySummary(kind: HistoryKind, bars: readonly HistoryBarKind[]): string {
  const count = (k: HistoryBarKind) => bars.filter((b) => b === k).length;
  const down = count("down");
  const degraded = count("degraded");
  const nodata = count("none");
  const unit = (n: number) => (kind === "hours" ? (n === 1 ? "hour" : "hours") : n === 1 ? "day" : "days");
  const span = kind === "hours" ? "the last 7 days" : "the last year";
  const parts: string[] = [];
  if (down) parts.push(`${down} ${unit(down)} down`);
  if (degraded) parts.push(`${degraded} ${unit(degraded)} degraded`);
  if (nodata) parts.push(`${nodata} ${unit(nodata)} without data`);
  if (parts.length === 0) return `No failures in ${span}.`;
  if (!down && !degraded) return `No failures in ${span}. ${listWords(parts)}.`;
  return `${listWords(parts)}.`;
}

/**
 * The bars and their words. `start` is the time of the first entry (the API's
 * hours_start or days_start). Hours are shown in the reader's time zone; days
 * are UTC days, as the API counts them, and the words say so.
 */
export function historyView(kind: HistoryKind, start: number | undefined, figures: readonly (ApiFigure | null)[], now: number, zone: string): HistoryView {
  const bars = historyBars(figures);
  const summary = historySummary(kind, bars);
  if (bars.length === 0) return { bars, summary: "Nothing recorded yet.", label: "No history yet.", hint: "Nothing recorded yet." };
  if (kind === "hours") {
    const first = start ?? Math.floor(now / HOUR_MS) * HOUR_MS - (bars.length - 1) * HOUR_MS;
    const last = first + (bars.length - 1) * HOUR_MS;
    const label = `Last 7 days, one bar per hour. From ${localTime(first)} to ${localTime(last)}. ${summary}`;
    const hint = `One bar per hour, oldest left. ${summary} Times are in ${zone}.`;
    return { bars, summary, label, hint };
  }
  const first = start ?? Math.floor(now / DAY_MS) * DAY_MS - (bars.length - 1) * DAY_MS;
  const last = first + (bars.length - 1) * DAY_MS;
  const label = `Last year, one bar per UTC day. From ${utcDate(first)} to ${utcDate(last)}, UTC days. ${summary}`;
  const hint = `One bar per UTC day, oldest left. ${summary} Days are UTC days.`;
  return { bars, summary, label, hint };
}

/** The badge's address for a monitor, on this Canary. */
export function badgeUrl(origin: string, id: string): string {
  return `${origin}/api/badge/${encodeURIComponent(id)}.svg`;
}

/** How long an hour or day bar is drawn: up and degraded bars are half height, like a push check; down bars are full height. */
export function historyBarHeight(kind: HistoryBarKind): string | undefined {
  return kind === "up" || kind === "degraded" ? "50%" : undefined;
}

export { NBSP };
