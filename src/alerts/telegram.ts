// What Telegram shows: the facts of `format.ts`, laid out with entities. No
// parse mode, so a name or a pushed text is never read as markup.

import type { MonitorRecord, MonitorState } from "../state/engine.ts";
import { errorText } from "./agent.ts";
import { NAME_LIMIT, alertText, formatDuration, safeLine, skippedLine, utc, type AlertItem, type TelegramEntity, type TelegramMessage } from "./format.ts";
import { missed } from "./standby.ts";

/** Code points of a stored reason shown in a message, at most. */
const REASON_LIMIT = 300;
/** A time this near is shown without its date. */
const TIME_ONLY_MS = 12 * 3_600_000;

/** The change a message is about, as `events` has it. */
export interface Outage {
  /** When the monitor stopped being up. */
  start: number;
  /** The change itself, and the text stored with it. */
  at: number;
  reason: string | null;
  /** When a push monitor that missed its push was last heard; null when that is not known. */
  heard: number | null;
}

type Subject = Pick<MonitorRecord, "id" | "name" | "type">;
type Part = string | { bold: string } | { code: string } | { at: number };

const MARK: Record<MonitorState, string> = { up: "🟢", degraded: "🟡", down: "🔴" };

/** `canaryUrl` is this Canary's own address; without one there is no button. */
function compose(lines: readonly Part[][], now: number, monitor: Subject, canaryUrl: string | null): TelegramMessage {
  let text = "";
  const entities: TelegramEntity[] = [];
  lines.forEach((line, index) => {
    if (index > 0) text += "\n";
    for (const part of line) {
      const offset = text.length;
      if (typeof part === "string") text += part;
      else if ("at" in part) {
        // Apps that do not know the entity show the text under it.
        text += utc(part.at);
        entities.push({
          type: "date_time",
          offset,
          length: text.length - offset,
          unix_time: Math.floor(part.at / 1000),
          date_time_format: now - part.at < TIME_ONLY_MS ? "t" : "Dt",
        });
      } else {
        const type = "bold" in part ? "bold" : "code";
        text += "bold" in part ? part.bold : part.code;
        entities.push({ type, offset, length: text.length - offset });
      }
    }
  });
  if (canaryUrl === null) return { text, entities };
  const url = `${canaryUrl}/monitors/${encodeURIComponent(monitor.id)}`;
  return { text, entities, reply_markup: { inline_keyboard: [[{ text: "Open in Canary", url }]] } };
}

function headline(mark: string, monitor: Subject, words: string, backup: boolean): Part[] {
  const name = safeLine(monitor.name, NAME_LIMIT) || monitor.id;
  return [{ bold: `${backup ? "Backup Canary: " : ""}${mark} ${name}${words}` }];
}

/** Why it changed, on one line. Nothing when no text was stored, or only the state's own name. */
function reasonLines(monitor: Subject, outage: Outage | null): Part[][] {
  if (outage === null || outage.reason === null) return [];
  if (monitor.type === "push" && outage.reason === "missed push") {
    return [outage.heard === null ? ["Missed its check-in"] : ["Missed its check-in. Last heard ", { at: outage.heard }]];
  }
  const reason = safeLine(errorText(monitor.type, outage.reason), REASON_LIMIT);
  return reason === "" || reason === "down" || reason === "degraded" ? [] : [[{ code: reason }]];
}

/** The same reason as plain text, for an email. */
export function reasonText(monitor: Subject, outage: Outage | null): string | null {
  const [line] = reasonLines(monitor, outage);
  if (line === undefined) return null;
  return line.map((part) => (typeof part === "string" ? part : "at" in part ? utc(part.at) : "code" in part ? part.code : part.bold)).join("");
}

/** When the monitor was last heard before the push it missed at `at`; null unless its row still tells that miss. */
export function lastHeard(row: Parameters<typeof missed>[0], at: number): number | null {
  return missed(row) && row.own_at !== null && row.own_at < at ? row.own_at : null;
}

/** The look of `alertContent`: the newest state first, then the rest of what the plain text says. */
export function telegramAlert(
  monitor: Subject,
  alerts: readonly AlertItem[],
  skipped: number,
  standby: { note: string | null } | null,
  outage: Outage | null,
  canaryUrl: string | null,
  now: number,
): TelegramMessage {
  const last = alerts[alerts.length - 1];
  const lines = [headline(MARK[last.to_state], monitor, ` is ${last.to_state === "up" ? "back up" : last.to_state}`, standby !== null)];
  if (last.to_state !== "up") {
    lines.push(...reasonLines(monitor, outage));
    lines.push([last.to_state === "down" ? "Down since " : "Degraded since ", { at: outage?.at ?? last.created_at }]);
  } else if (last.spell) lines.push([`Back up after ${formatDuration(last.spell.ms)}`]);
  if (skipped > 0) lines.push([skippedLine(skipped)]);
  if (alerts.length > 1) for (const alert of alerts) lines.push([`${alertText(alert)}, `, { at: alert.created_at }]);
  if (standby?.note) lines.push([standby.note]);
  return compose(lines, now, monitor, canaryUrl);
}

/** What the alert that told an outage says once `recovery` has been told. */
export function telegramOver(
  monitor: Subject,
  recovery: AlertItem,
  outage: Outage,
  backup: boolean,
  canaryUrl: string | null,
  now: number,
): TelegramMessage {
  const states = recovery.spell?.states ?? ["down"];
  const state = states.length === 1 ? states[0] : "down or degraded";
  return compose(
    [
      headline(MARK.up, monitor, ` was ${state}. It is over.`, backup),
      ...reasonLines(monitor, { ...outage, heard: null }),
      [`${state[0].toUpperCase()}${state.slice(1)} from `, { at: outage.start }, " to ", { at: recovery.created_at }],
    ],
    now,
    monitor,
    canaryUrl,
  );
}

/** The look of `reminderContent`. */
export function telegramReminder(
  monitor: Subject,
  outage: Outage | null,
  at: number,
  skipped: number,
  backup: boolean,
  canaryUrl: string | null,
): TelegramMessage {
  const lines = [headline(MARK.down, monitor, " is still down", backup), ...reasonLines(monitor, outage)];
  // To the nearest minute, as in `reminderContent`.
  if (outage !== null) lines.push(["Down since ", { at: outage.at }, `, ${formatDuration(Math.round(Math.max(0, at - outage.at) / 60_000) * 60_000)} ago`]);
  if (skipped > 0) lines.push([skippedLine(skipped)]);
  return compose(lines, at, monitor, canaryUrl);
}

/** The look of `testContent`. */
export function telegramTest(monitor: Subject, at: number, canaryUrl: string | null): TelegramMessage {
  return compose(
    [headline("🔔", monitor, "", false), ["Test alert from Canary, ", { at }], ["Alerts for this monitor arrive here."]],
    at,
    monitor,
    canaryUrl,
  );
}

/** The message that told a monitor's outage, kept in `alert_status.telegram_message`. */
export interface ToldMessage {
  id: number;
  /** The digest of its bot, chat and topic: a number means nothing anywhere else. */
  dest: string;
  /** `Outage.start` of the outage it told. */
  start: number;
}

/** The stored message, only when it told this outage in the chat the next one goes to. */
export function toldMessage(raw: string | null, dest: string, start: number): ToldMessage | null {
  if (raw === null) return null;
  try {
    const told = JSON.parse(raw) as ToldMessage | null;
    return told !== null && Number.isSafeInteger(told.id) && told.dest === dest && told.start === start ? told : null;
  } catch {
    return null;
  }
}
