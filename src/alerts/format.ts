import { alertLabel, type MonitorState } from "../state/engine.ts";

/** Code points of a monitor name shown in a message, at most. */
export const NAME_LIMIT = 128;
/** Changes listed in one Telegram message, at most; earlier ones are counted. */
export const TELEGRAM_LINES = 10;
/** Telegram's limit for a message's text, in UTF-16 code units. */
export const TELEGRAM_TEXT_LIMIT = 4096;

/** One waiting alert, as delivery reads it. */
export interface AlertItem {
  id: number;
  from_state: MonitorState | null;
  to_state: MonitorState;
  created_at: number;
  /** For a recovery: how long the monitor was not `up`, and in which states. */
  spell?: { ms: number; states: MonitorState[] } | null;
}

export interface TelegramEntity {
  type: "bold" | "code" | "date_time";
  /** In UTF-16 units, which is how a JavaScript string counts. */
  offset: number;
  length: number;
  unix_time?: number;
  date_time_format?: string;
}

/** The part of a Telegram request that is the message itself, named as the Bot API names it. */
export interface TelegramMessage {
  text: string;
  entities: TelegramEntity[];
  reply_markup?: { inline_keyboard: { text: string; url: string }[][] };
  reply_parameters?: { message_id: number; allow_sending_without_reply: true };
}

/** What one request says, built once and sent as Telegram text or webhook JSON. */
export interface AlertContent {
  /** The name and the newest change on one line, for an email. */
  subject: string;
  text: string;
  payload: Record<string, unknown>;
  /** Telegram's own look, sent there instead of `text`. */
  telegram?: TelegramMessage;
}

// Control, format (bidi overrides, zero-width) and line or paragraph separators.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/**
 * Untrusted text made safe to show on one line: control, format and
 * separator characters become a space, so a name cannot fake further lines
 * or reverse the text around it, then it is cut to `limit` code points,
 * never through one.
 */
export function safeLine(text: string, limit: number): string {
  const flat = text.replace(UNSAFE, " ").replace(/\s+/g, " ").trim();
  const points = Array.from(flat);
  return points.length > limit ? `${points.slice(0, limit - 1).join("")}…` : flat;
}

/** Cut text to at most `limit` UTF-16 code units, never through a code point. */
export function cutUnits(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** Cut text to at most `limit` UTF-8 bytes, never through a code point. */
export function cutBytes(text: string, limit: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= limit) return text;
  let out = "";
  let size = encoder.encode("…").length;
  for (const point of text) {
    size += encoder.encode(point).length;
    if (size > limit) break;
    out += point;
  }
  return `${out}…`;
}

/** A duration in words: "45 s", "12 min", "3 h 5 min", "2 d 4 h". */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days} d` : `${days} d ${hours % 24} h`;
}

/**
 * The words for one alert: the spec's label, and for a recovery the time
 * since the monitor stopped being up. That is time on the clock since the
 * change, not measured downtime: a pause or a time Canary was not running in
 * between is included, and the words say "since", not "for".
 */
export function alertText(alert: AlertItem): string {
  const label = alertLabel(alert.from_state, alert.to_state);
  if (!alert.spell) return label;
  const states = alert.spell.states.length === 1 ? alert.spell.states[0] : "down or degraded";
  return `${label}, ${formatDuration(alert.spell.ms)} after it went ${states}`;
}

export function skippedLine(skipped: number): string {
  return `(${skipped} earlier ${skipped === 1 ? "change was" : "changes were"} not sent)`;
}

export function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * One request's content for a monitor's waiting alerts, oldest first.
 * Telegram gets plain text (no parse mode, so a name cannot inject Markdown
 * or HTML) with the last `TELEGRAM_LINES` changes; a webhook gets every
 * change as JSON, where the name is data. `skipped` counts earlier changes
 * that were dropped without being delivered, and both say so. A backup
 * (`standby`) names itself on the first line and in `backup`, and may add a
 * note about the main Canary.
 */
export function alertContent(
  monitor: { id: string; name: string },
  alerts: readonly AlertItem[],
  skipped = 0,
  standby: { note: string | null } | null = null,
): AlertContent {
  const name = safeLine(monitor.name, NAME_LIMIT) || monitor.id;
  const shown = alerts.slice(-TELEGRAM_LINES);
  // A backup's messages say so, first thing.
  const lines = [standby ? `Backup Canary: ${name}` : name];
  if (skipped > 0) lines.push(skippedLine(skipped));
  if (alerts.length > shown.length) lines.push(`(${alerts.length - shown.length} earlier changes not shown)`);
  for (const alert of shown) lines.push(`${alertText(alert)}, ${utc(alert.created_at)}`);
  if (standby?.note) lines.push(standby.note);
  const last = alerts[alerts.length - 1];
  return {
    subject: last ? `${lines[0]}: ${alertText(last)}` : lines[0],
    text: cutUnits(lines.join("\n"), TELEGRAM_TEXT_LIMIT),
    payload: {
      event: "state_change",
      monitor: { id: monitor.id, name: monitor.name },
      state: last?.to_state ?? null,
      skipped,
      // Only from a backup, so a webhook from any other Canary is unchanged.
      ...(standby ? { backup: true, note: standby.note } : {}),
      alerts: alerts.map((alert) => ({
        id: alert.id,
        from: alert.from_state,
        to: alert.to_state,
        at: new Date(alert.created_at).toISOString(),
        text: alertText(alert),
        since_change_seconds: alert.spell ? Math.round(alert.spell.ms / 1000) : null,
      })),
    },
  };
}

/**
 * A reminder that a monitor is still down. Its own `event`, so a receiver
 * that acts on `state_change` never takes it for a new outage. `since` is null
 * when the change to `down` is no longer stored.
 */
export function reminderContent(
  monitor: { id: string; name: string },
  since: number | null,
  everyHours: number,
  at: number,
  skipped: number,
  backup: boolean,
): AlertContent {
  const name = safeLine(monitor.name, NAME_LIMIT) || monitor.id;
  // To the nearest minute: a reminder can leave a few seconds before the full hour.
  const downMs = since === null ? null : Math.round(Math.max(0, at - since) / 60_000) * 60_000;
  const words = downMs === null ? "still down" : `still down, ${formatDuration(downMs)} after it went down`;
  const lines = [backup ? `Backup Canary: ${name}` : name];
  if (skipped > 0) lines.push(skippedLine(skipped));
  lines.push(`${words}, ${utc(at)}`);
  return {
    subject: `${lines[0]}: ${words}`,
    text: cutUnits(lines.join("\n"), TELEGRAM_TEXT_LIMIT),
    payload: {
      event: "reminder",
      monitor: { id: monitor.id, name: monitor.name },
      state: "down",
      skipped,
      ...(backup ? { backup: true, note: null } : {}),
      alerts: [],
      reminder: {
        down_since: since === null ? null : new Date(since).toISOString(),
        down_seconds: downMs === null ? null : downMs / 1000,
        every_hours: everyHours,
        text: words,
      },
      at: new Date(at).toISOString(),
    },
  };
}

/** The content of a test alert. */
export function testContent(monitor: { id: string; name: string }, at: number): AlertContent {
  const name = safeLine(monitor.name, NAME_LIMIT) || monitor.id;
  return {
    subject: `${name}: test alert from Canary`,
    text: `${name}\nTest alert from Canary, ${utc(at)}. Alerts for this monitor arrive here.`,
    payload: {
      event: "test",
      monitor: { id: monitor.id, name: monitor.name },
      state: null,
      alerts: [],
      at: new Date(at).toISOString(),
    },
  };
}
