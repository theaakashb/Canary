// How a monitor reads on the page: its one state, the detail after the state
// word, pinned rows, groups, the top of the page and the check bars. Pure, so
// it can be tested without a browser.

import { isPortUrl } from "../../scheduler/target.ts";
import type { Mood } from "./bird.ts";
import { clock, duration, every, isAre, ms, names, NBSP, type Shares } from "./format.ts";
import type { ApiChange, ApiFigure, ApiMonitor, ApiShares, ApiState } from "./types.ts";

export type Kind = "up" | "degraded" | "down" | "paused" | "maintenance" | "nodata";

export const WORD: Record<Kind, string> = {
  up: "Up",
  degraded: "Degraded",
  down: "Down",
  paused: "Paused",
  maintenance: "Maintenance",
  nodata: "No data",
};

export const MOOD: Record<Kind, Mood> = {
  up: "healthy",
  degraded: "degraded",
  down: "down",
  paused: "resting",
  maintenance: "resting",
  nodata: "nodata",
};

/** The word for a monitor's kind: a port check is a pull monitor with a `tcp://` address. */
export function kindName(m: Pick<ApiMonitor, "type" | "url">): "Web" | "Port" | "Push" {
  return m.type === "push" ? "Push" : isPortUrl(m.url) ? "Port" : "Web";
}

export function kindOf(m: ApiMonitor): Kind {
  if (m.paused) {
    const maintenance = m.pause_reason !== undefined ? m.pause_reason === "maintenance" : !!m.maintenance;
    return maintenance ? "maintenance" : "paused";
  }
  return m.state ?? "nodata";
}

export function isBad(kind: Kind): kind is "degraded" | "down" {
  return kind === "degraded" || kind === "down";
}

/** The text class of a state word: coloured for degraded and down, quiet for the resting states. */
export function tone(kind: Kind): string {
  return isBad(kind) ? `cn-is-${kind}` : kind === "up" ? "" : "cn-is-quiet";
}

function latest(m: ApiMonitor) {
  return m.results.length ? m.results[m.results.length - 1] : undefined;
}

/**
 * When the monitor stopped being healthy, if Canary's data says so: the
 * newest change to its current state, the start of the run of failed results,
 * or a push deadline that passed. The newest of those that the data gives
 * wins, so a stale list of changes cannot stretch a new failure into an old
 * one. Undefined when it cannot be told.
 */
export function badSince(m: ApiMonitor, kind: Kind, changes?: readonly ApiChange[], now?: number): number | undefined {
  if (!isBad(kind)) return undefined;
  const known: number[] = [];
  if (changes?.length && changes[0].to === kind) known.push(changes[0].at);
  const rs = m.results;
  const last = latest(m);
  if (last && last.status === kind) {
    let i = rs.length - 1;
    while (i > 0 && rs[i - 1].status === kind) i--;
    // A run that fills all 60 results began before them: unknown.
    if (!(i === 0 && rs.length >= 60)) known.push(rs[i].at);
  }
  // A missed push: down since the deadline that passed after the last push of its own.
  if (kind === "down" && m.type === "push" && last && last.status !== "down") {
    const due = last.at + (m.interval_seconds + m.grace_seconds) * 1000;
    if (now === undefined || due <= now) known.push(due);
  }
  return known.length ? Math.max(...known) : undefined;
}

/** "certificate expires in 9 days" when the latest check of a web monitor warned about it. */
export function certificateNote(m: ApiMonitor): string | undefined {
  const last = latest(m);
  if (m.type !== "pull" || last?.status !== "degraded") return undefined;
  return /, (certificate (?:expires in .+|has expired))$/.exec(last.message)?.[1];
}

/** Degraded by its certificate alone: the answer itself was not slow. */
function onlyCertificate(m: ApiMonitor): boolean {
  return certificateNote(m) !== undefined && !/ ms, over \d+ ms, /.test(latest(m)!.message);
}

/** The latest check's time to answer, when it was slow. */
export function slowAnswer(m: ApiMonitor): number | undefined {
  const last = latest(m);
  return last?.status === "degraded" && last.latency_ms !== null && !onlyCertificate(m) ? last.latency_ms : undefined;
}

/** The one detail after the state word: "1,840 ms", "certificate", "12 min", "48 min left", "until 03:00". */
export function detail(m: ApiMonitor, kind: Kind, now: number, changes?: readonly ApiChange[]): string | undefined {
  if (kind === "degraded") {
    const slow = slowAnswer(m);
    if (slow !== undefined) return ms(slow);
    if (certificateNote(m)) return "certificate";
    const expired = m.subchecks.find((s) => s.state === "degraded" && s.message === "expired");
    if (expired) return `${expired.name} expired`;
    return undefined;
  }
  if (kind === "down") {
    const since = badSince(m, kind, changes, now);
    return since !== undefined && since <= now ? duration(now - since) : undefined;
  }
  if (kind === "paused" && m.paused_until !== null && m.paused_until > now) {
    return `${duration(m.paused_until - now)} left`;
  }
  if (kind === "maintenance" && m.maintenance) {
    const end = m.maintenance.ends_at;
    const sameDay = new Date(end).toDateString() === new Date(now).toDateString();
    return sameDay ? `until ${clock(end)}` : `until ${new Date(end).getDate()}${NBSP}${new Date(end).toLocaleString("en-GB", { month: "short" })}${NBSP}${clock(end)}`;
  }
  return undefined;
}

export function stateLine(m: ApiMonitor, now: number, changes?: readonly ApiChange[]): string {
  const kind = kindOf(m);
  const more = detail(m, kind, now, changes);
  return WORD[kind] + (more ? ` · ${more}` : "");
}

/** API shares (fractions) as percentages; null stays null. */
export function toShares(s: ApiShares | null | undefined): Shares | null {
  if (!s) return null;
  return [s.up * 100, s.degraded * 100, s.down * 100];
}

/** The monitor's thirty-day shares, or undefined when the server does not send them. */
export function uptimeOf(m: ApiMonitor): Shares | null | undefined {
  return m.uptime_30d === undefined ? undefined : toShares(m.uptime_30d);
}

export interface DayDots {
  /** Days (0 oldest to 29, today) drawn as a ring: downtime on a past day, or earlier today when the monitor is up again now. */
  rings: number[];
  /** Days without data, drawn as a short flat dash. */
  nodata: number[];
  /** Today is degraded or down right now: a larger filled dot. */
  today?: "degraded" | "down";
}

export function dayDots(days: readonly (ApiFigure | null)[], kind: Kind): DayDots {
  const offset = 30 - days.length;
  const rings: number[] = [];
  const nodata: number[] = [];
  days.forEach((d, i) => {
    if (!d) nodata.push(i + offset);
    else if (d.down_ms > 0 && (i < days.length - 1 || !isBad(kind))) rings.push(i + offset);
  });
  return isBad(kind) ? { rings, nodata, today: kind } : { rings, nodata };
}

/**
 * The dots in words: "Down on 2 earlier days, no data on 3 days, down earlier
 * today" or "No earlier downtime".
 */
export function dayDotsLabel(d: DayDots): string {
  const today = 29;
  const earlier = d.rings.filter((i) => i < today).length;
  const ringToday = d.rings.includes(today);
  const parts: string[] = [];
  if (earlier) parts.push(`down on ${earlier} earlier day${earlier > 1 ? "s" : ""}`);
  if (d.nodata.length) parts.push(`no data on ${d.nodata.length} day${d.nodata.length > 1 ? "s" : ""}`);
  if (d.today) parts.push(`${d.today} today`);
  else if (ringToday) parts.push("down earlier today");
  if (!parts.length) return "No earlier downtime";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Several monitors as one group: a day has a ring when any has downtime (or
 * was down earlier today), and no data only when none had data that day.
 */
export function mergeDots(list: readonly DayDots[]): DayDots {
  const rings = [...new Set(list.flatMap((d) => d.rings))].sort((a, b) => a - b);
  const nodata = list.length ? list[0].nodata.filter((i) => list.every((d) => d.nodata.includes(i))) : [];
  const today = list.some((d) => d.today === "down") ? "down" : list.some((d) => d.today === "degraded") ? "degraded" : undefined;
  return today ? { rings, nodata, today } : { rings, nodata };
}

// ------------------------------------------------------------------ the list

export interface Group {
  name: string;
  monitors: ApiMonitor[];
}

export interface Listing {
  /** Every degraded or down monitor, down first. */
  pinned: ApiMonitor[];
  groups: Group[];
  /** Monitors without a group, after the groups. */
  loose: ApiMonitor[];
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "en", { sensitivity: "base" });

/**
 * Whether a monitor matches the search: its name contains the text, or the
 * text is its state word ("down", "paused", "no data").
 */
export function matches(m: ApiMonitor, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return m.name.toLowerCase().includes(q) || WORD[kindOf(m)].toLowerCase() === q;
}

export function listing(monitors: readonly ApiMonitor[]): Listing {
  const sorted = [...monitors].sort(byName);
  const rank = (m: ApiMonitor) => (kindOf(m) === "down" ? 0 : 1);
  const pinned = sorted.filter((m) => isBad(kindOf(m))).sort((a, b) => rank(a) - rank(b));
  const map = new Map<string, ApiMonitor[]>();
  const loose: ApiMonitor[] = [];
  for (const m of sorted) {
    if (m.group) {
      const list = map.get(m.group) ?? [];
      list.push(m);
      map.set(m.group, list);
    } else loose.push(m);
  }
  const groups = [...map].map(([name, list]) => ({ name, monitors: list })).sort(byName);
  return { pinned, groups, loose };
}

/** A group in one short phrase: "5 up", or "3 of 5 up" when some are not. */
export function tally(list: readonly ApiMonitor[]): { text: string; worst?: "degraded" | "down" } {
  const kinds = list.map(kindOf);
  const up = kinds.filter((k) => k === "up").length;
  const worst = kinds.includes("down") ? "down" : kinds.includes("degraded") ? "degraded" : undefined;
  return { text: up === list.length ? `${up} up` : `${up} of ${list.length} up`, worst };
}

// --------------------------------------------------------- top of the page

export interface Hero {
  mood: Mood;
  title: string;
  lead: string;
  /** Monitors the "Pause all N for 1 hour" button would pause. */
  down: ApiMonitor[];
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function median(values: number[]): number | undefined {
  if (values.length < 5) return undefined;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function slowSentence(m: ApiMonitor): string {
  const slow = slowAnswer(m);
  if (slow !== undefined) {
    const usual = median(m.results.filter((r) => r.status === "up" && r.latency_ms !== null).map((r) => r.latency_ms!));
    return `${m.name} is taking ${ms(slow)}.` + (usual !== undefined ? ` It usually takes ${ms(usual)}.` : "");
  }
  const certificate = certificateNote(m);
  if (certificate) return `${m.name}: the ${certificate}.`;
  const expired = m.subchecks.find((s) => s.state === "degraded" && s.message === "expired");
  if (expired) return `${m.name}: the sub-check ${expired.name} expired.`;
  return `${m.name} is degraded.`;
}

export function hero(monitors: readonly ApiMonitor[], now: number): Hero {
  const kinds = monitors.map((m) => [m, kindOf(m)] as const);
  const of = (k: Kind) => kinds.filter(([, x]) => x === k).map(([m]) => m);
  const down = of("down").sort(byName);
  const slow = of("degraded").sort(byName);
  const word = slow.some(onlyCertificate) ? "degraded" : "slow";
  if (down.length) {
    const groups = new Set(down.map((m) => m.group ?? null));
    const [group] = groups;
    let lead: string;
    if (down.length === 1) {
      const d = detail(down[0], "down", now);
      lead = d ? `${down[0].name} has been down for ${d}.` : `${down[0].name} is down.`;
    } else if (groups.size === 1 && group) {
      lead = `All ${down.length} are in ${group}.`;
    } else {
      lead = `Down: ${names(down.map((m) => m.name))}.`;
    }
    if (slow.length) lead += ` ${capital(isAre(slow.length))} ${word} as well.`;
    return { mood: "down", title: `${isAre(down.length)} down`, lead, down };
  }
  if (slow.length) {
    const lead = slow.length === 1 ? slowSentence(slow[0]) : `${capital(word)}: ${names(slow.map((m) => m.name))}.`;
    return { mood: "degraded", title: `${isAre(slow.length)} ${word}`, lead, down: [] };
  }
  const up = of("up").length;
  // Not "yet" for one that had a result and then lost it, as behind a dead tunnel.
  const lost = of("nodata").some((m) => m.own_at !== null && m.own_state === null);
  const rest = [
    of("paused").length ? `${of("paused").length} paused` : "",
    of("maintenance").length ? `${of("maintenance").length} in maintenance` : "",
    of("nodata").length ? `${of("nodata").length} ${of("nodata").length === 1 ? "has" : "have"} no data ${lost ? "right now" : "yet"}` : "",
  ].filter(Boolean);
  const total = monitors.length;
  const first = up === total ? (total === 1 ? "The one monitor is up." : `All ${total} are up.`) : `${up} of ${total} ${total === 1 ? "is" : "are"} up.`;
  return { mood: "healthy", title: "Still singing", lead: first + (rest.length ? ` ${capital(rest.join(", "))}.` : ""), down: [] };
}

/** The time of the newest result of any monitor. */
export function lastChecked(monitors: readonly ApiMonitor[]): number | undefined {
  let at: number | undefined;
  for (const m of monitors) {
    const last = latest(m);
    if (last && (at === undefined || last.at > at)) at = last.at;
  }
  return at;
}

// --------------------------------------------------------------- side page

export type BarKind = "up" | "degraded" | "down" | "none";

export interface Bar {
  kind: BarKind;
  /** Height in percent, for up and degraded bars. */
  height: number;
}

/** Sixty check bars, oldest first, with stubs where there was no check yet. */
export function bars(m: ApiMonitor): Bar[] {
  const rs = m.results.slice(-60);
  const top = Math.max(1, ...rs.map((r) => r.latency_ms ?? 0));
  const out: Bar[] = Array.from({ length: 60 - rs.length }, () => ({ kind: "none" as const, height: 0 }));
  for (const r of rs) {
    const h = m.type === "push" || r.latency_ms === null ? 50 : 20 + (80 * r.latency_ms) / top;
    out.push({ kind: r.status, height: Math.round(h) });
  }
  return out;
}

export function barsLabel(m: ApiMonitor): string {
  const rs = m.results.slice(-60);
  if (!rs.length) return "Last 60 checks. No checks yet.";
  const last = rs[rs.length - 1].status;
  let run = 0;
  for (let i = rs.length - 1; i >= 0 && rs[i].status === last; i--) run++;
  const failed = rs.filter((r) => r.status === "down").length;
  const word = m.type === "push" ? "pushes" : "checks";
  let say: string;
  if (last === "down") say = run === 1 ? `The last ${word.slice(0, -1)} failed.` : `The last ${run} ${word} failed.`;
  else if (last === "degraded") {
    const how = onlyCertificate(m) ? "degraded" : "slow";
    say = run === 1 ? `The last ${word.slice(0, -1)} was ${how}.` : `The last ${run} ${word} were ${how}.`;
  }
  else if (failed === 0) say = `No failures in the last ${rs.length} ${word}.`;
  else say = `${failed} of the last ${rs.length} ${word} failed.`;
  return `Last 60 checks. ${say}`;
}

/** A state change in Canary's own words: "Recovered, 1 h 5 min after it went down". */
export function changeText(changes: readonly ApiChange[], i: number): string {
  const c = changes[i];
  const why = c.message ? `: ${c.message}` : "";
  if (c.to === "down") return `Went down${why}`;
  if (c.to === "degraded") return c.from === "down" ? `Partly recovered, still degraded${why}` : `Became degraded${why}`;
  if (c.from === null) return "First result: up";
  // Older changes are further down the list: find the one that left up.
  let left: ApiState | undefined;
  for (let j = i + 1; j < changes.length; j++) {
    if (changes[j].from === "up" || changes[j].from === null) {
      left = changes[j].to;
      break;
    }
  }
  if (c.since_change_ms === null) return "Recovered";
  const after = left === "degraded" ? "it became degraded" : left === "down" || c.from === "down" ? "it went down" : "it stopped being up";
  return `Recovered, ${duration(c.since_change_ms)} after ${after}`;
}

/** Whether a stored address may be a link: http and https only. */
export function linkable(url: string | null): url is string {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** The second line of a monitor's head: its address, `host:port` for a port check, or its push schedule. */
export function where(m: ApiMonitor): string {
  return m.type === "pull" ? (isPortUrl(m.url) ? m.url.slice("tcp://".length) : (m.url ?? "")) : `Expects a push every ${every(m.interval_seconds)}`;
}
