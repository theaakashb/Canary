// Numbers, shares, durations and times in Canary's own wording.

import type { ApiAlertFailure } from "./types.ts";

/** Thousands with a comma: 1840 -> "1,840". */
export function thousands(n: number): string {
  const [whole, part] = String(Math.round(Math.abs(n) * 100) / 100).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (n < 0 ? "-" : "") + grouped + (part ? `.${part}` : "");
}

/** A non-breaking space: a number and its unit never break apart across lines. */
export const NBSP = "\u00a0";

export function ms(n: number): string {
  return `${thousands(Math.round(n))}${NBSP}ms`;
}

/**
 * A share in percent: two decimals, `100%` and `0%` without. A share that is
 * not exactly 100 or 0 never rounds to them, so a short outage stays visible:
 * 99.999 is "99.99%" and 0.001 is "0.01%".
 */
export function pct(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0%";
  if (n >= 100) return "100%";
  const v = Math.min(99.99, Math.max(0.01, Math.round(n * 100) / 100));
  return `${v.toFixed(2)}%`;
}

export type Shares = readonly [up: number, degraded: number, down: number];

/**
 * The three uptime shares in percent from time spent in each state. Null when
 * there is no time with data, so the caller shows "–" and no split.
 */
export function sharesFromTime(up: number, degraded: number, down: number): Shares | null {
  const total = up + degraded + down;
  if (!(total > 0)) return null;
  return [(up / total) * 100, (degraded / total) * 100, (down / total) * 100];
}

/** The mean of several monitors' shares, for a group or the whole list. */
export function meanShares(list: readonly (Shares | null | undefined)[]): Shares | null {
  const known = list.filter((s): s is Shares => !!s);
  if (known.length === 0) return null;
  const sum = (i: number) => known.reduce((t, s) => t + s[i], 0) / known.length;
  return [sum(0), sum(1), sum(2)];
}

/** "Up 99.91%, degraded 0.07%, down 0.02%": the split in words. */
export function sharesLabel(s: Shares): string {
  return `Up ${pct(s[0])}, degraded ${pct(s[1])}, down ${pct(s[2])}`;
}

/** A length of time: "40 s", "12 min", "1 h 5 min", "2 d 3 h". */
export function duration(milliseconds: number): string {
  const s = Math.max(0, Math.round(milliseconds / 1000));
  if (s < 60) return `${s}${NBSP}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}${NBSP}min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}${NBSP}h ${m % 60}${NBSP}min` : `${h}${NBSP}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}${NBSP}d ${h % 24}${NBSP}h` : `${d}${NBSP}d`;
}

/** How a configured interval reads in a sentence: "minute", "15 minutes", "day". */
export function every(seconds: number): string {
  const units: [number, string][] = [[86_400, "day"], [3_600, "hour"], [60, "minute"], [1, "second"]];
  for (const [size, word] of units) {
    if (seconds % size === 0) {
      const n = seconds / size;
      return n === 1 ? word : `${thousands(n)}${NBSP}${word}s`;
    }
  }
  return `${seconds} seconds`;
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

/** 24-hour local time: "10:13". */
export function clock(at: number): string {
  const d = new Date(at);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "today 10:00", "yesterday 23:10", "11 Dec 04:12", with the year when it is not this year. */
export function when(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  const y = new Date(now - 86_400_000);
  if (sameDay(d, n)) return `today ${clock(at)}`;
  if (sameDay(d, y)) return `yesterday ${clock(at)}`;
  const year = d.getFullYear() === n.getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year} ${clock(at)}`;
}

/** "40 seconds ago", "12 minutes ago", "just now". */
export function ago(at: number, now: number): string {
  const s = Math.round((now - at) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s} seconds ago`;
  const m = Math.round(s / 60);
  if (m < 60) return m === 1 ? "1 minute ago" : `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? "1 hour ago" : `${h} hours ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "1 day ago" : `${d} days ago`;
}

/** "1 is" / "3 are". */
export function isAre(n: number): string {
  return `${n} ${n === 1 ? "is" : "are"}`;
}

/** Names in a sentence: "A", "A and B", "A, B and C", "A, B and 3 others". */
export function names(list: readonly string[]): string {
  if (list.length <= 1) return list.join("");
  if (list.length <= 3) return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  return `${list.slice(0, 2).join(", ")} and ${list.length - 2} others`;
}

/** How much of a limit is used: "14 of 40" and the share filled, 0 to 1. */
export function meter(used: number, allowed: number): { text: string; share: number; over: boolean } {
  const share = allowed > 0 ? Math.min(1, Math.max(0, used / allowed)) : 1;
  return { text: `${thousands(used)} of ${thousands(allowed)}`, share, over: used > allowed };
}

/** What a monitor's `alert_failure` says. With 0 alerts it was a reminder, so no change went untold. */
export function failureText(f: ApiAlertFailure, now: number): { lead: string; text: string } {
  const at = when(f.at, now);
  return f.alerts === 0
    ? { lead: "Reminder failed.", text: `${sentence(f.error)} Canary tried once, ${at}. The next reminder comes at its usual time.` }
    : { lead: "Alert failed.", text: `${sentence(f.error)} Canary stopped trying ${at}. ${f.alerts} alert${f.alerts === 1 ? " was" : "s were"} not sent.` };
}

/** Text from the server as a sentence: a full stop is added when it has none. */
export function sentence(text: string): string {
  const t = text.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}
