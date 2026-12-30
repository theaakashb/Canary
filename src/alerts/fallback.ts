// The fallback email: one address for the whole Canary, used when a monitor's
// own channel fails. `deliver.ts` decides when; docs/SPEC.md says why.

import { parseMailUrl } from "./address.ts";
import { destinationOf, type Channel, type Destination } from "./channels.ts";
import type { AlertContent } from "./format.ts";

/** Its row in `settings`; an absent row means off. */
export const FALLBACK_KEY = "fallback_email";

export type EmailDestination = Extract<Destination, { kind: "email" }>;

/** Stored as a monitor's email channel is: `notify_webhook_url`, and `notify_ntfy_token` with its server. */
export interface StoredFallback {
  url: string;
  token: string | null;
  /** The last test, for the rate limit. */
  test_at?: number;
}

function parseObject(raw: string | null | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw ?? "null");
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function parseFallback(raw: string | null | undefined): StoredFallback | null {
  const { url, token, test_at } = parseObject(raw);
  if (typeof url !== "string") return null;
  return { url, token: typeof token === "string" ? token : null, ...(typeof test_at === "number" ? { test_at } : {}) };
}

/** Where the fallback sends; null when it is off, or the reason its settings cannot be used. */
export function fallbackDestination(stored: StoredFallback | null): EmailDestination | { error: string } | null {
  if (stored === null) return null;
  return destinationOf({
    notify_type: "webhook",
    notify_service: "email",
    notify_webhook_url: stored.url,
    notify_ntfy_token: stored.token,
    notify_telegram_bot_token: null,
    notify_telegram_chat_id: null,
    notify_telegram_thread_id: null,
    notify_telegram_silent: 0,
  }) as EmailDestination | { error: string };
}

/** Whether a monitor's own channel is the same mail server and recipient, so the fallback would only repeat it. */
export function sameMailbox(own: Destination | { error: string } | null, fallback: EmailDestination): boolean {
  if (own === null || "error" in own || own.kind !== "email") return false;
  const [a, b] = [parseMailUrl(own.url), parseMailUrl(fallback.url)];
  return a?.host === b?.host && a?.to.toLowerCase() === b?.to.toLowerCase();
}

/** `alert_status.fallback` (migration 0024), JSON. */
export interface FallbackState {
  /** The newest alert that went out by email. */
  upto?: number;
  /** The `failed_at` of the last give-up, and those of its alerts that no email carried. */
  failed?: number;
  left?: number[];
  /** Tries of the email that is still owed, and when the last one was claimed. */
  tries?: number;
  at?: number;
  /** Why the usual channel gave up on the owed alerts, and which channel that was. */
  error?: string;
  via?: Channel;
}

export function parseFallbackState(raw: string | null | undefined): FallbackState {
  const value = parseObject(raw);
  const number = (key: string) => (typeof value[key] === "number" ? value[key] : undefined);
  return {
    upto: number("upto"),
    failed: number("failed"),
    left: Array.isArray(value.left) ? value.left.filter((id): id is number => typeof id === "number") : undefined,
    tries: number("tries"),
    at: number("at"),
    error: typeof value.error === "string" ? value.error : undefined,
    via: typeof value.via === "string" && Object.hasOwn(NAME, value.via) ? (value.via as Channel) : undefined,
  };
}

const NAME: Record<Channel, string> = {
  telegram: "Telegram",
  webhook: "the webhook",
  discord: "Discord",
  slack: "Slack",
  ntfy: "ntfy",
  gotify: "Gotify",
  email: "its own email settings",
};

/** The alert's own text, why the monitor changed, and what went wrong with its usual channel. */
export function fallbackContent(
  content: AlertContent,
  about: { reason: string | null; channel: Channel; error: string | undefined; over: boolean },
): AlertContent {
  const name = NAME[about.channel];
  const lines = [content.text];
  if (about.reason !== null) lines.push(`Reason: ${about.reason}`);
  lines.push(
    "",
    `Canary could not send this alert through ${name}${about.error ? `: ${about.error.replace(/\.$/, "")}` : ""}.`,
    about.over ? `It has stopped trying ${name} for this alert.` : `It keeps trying ${name}, so the alert may arrive there too.`,
  );
  // The payload only makes the Message-ID, which must differ from the monitor's own email.
  return { subject: content.subject, text: lines.join("\n"), payload: { ...content.payload, fallback: true } };
}
