import type { FetchLike } from "../scheduler/http-check.ts";
import { checkTarget } from "../scheduler/target.ts";
import { HEADER_TOKEN, SMTPS_PORT, checkMail, discordSendAddress, gotifySendAddress, isMailSecret, parseMailUrl, tokenFor } from "./address.ts";
import type { MonitorRecord } from "../state/engine.ts";
import type { AlertContent, TelegramMessage } from "./format.ts";
import { cutBytes, cutUnits, safeLine } from "./format.ts";
import { MAX_RETRY_AFTER_MS } from "./limits.ts";
import { MailError, mailMessage, sendMail, type MailConnect } from "./smtp.ts";

export const TELEGRAM_API = "https://api.telegram.org";
export const USER_AGENT = "Canary uptime monitor";
/**
 * Bytes of a Telegram answer read, at most. It repeats the message and the one
 * it replies to, with up to 6 bytes a character; cut off, it would not count
 * as delivered.
 */
const TELEGRAM_BODY_LIMIT = 64 * 1024;
const ERROR_LIMIT = 200;
/** Discord's limit for a message's content, in characters. */
const DISCORD_CONTENT_LIMIT = 2000;
/** Discord's message flag that stops links turning into previews. */
const DISCORD_SUPPRESS_EMBEDS = 4;
/** ntfy turns a longer message into an attachment. */
const NTFY_BYTE_LIMIT = 4096;
/** Gotify's Android app: 8 to 10 sound and vibrate, 4 to 7 only sound. */
const GOTIFY_DOWN_PRIORITY = 8;
const GOTIFY_PRIORITY = 5;
/** A bot token: the bot's number, a colon and the secret part. Anything else could change the API path. */
const BOT_TOKEN = /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/;
const THREAD_ID = /^\d{1,20}$/;
/**
 * The error words Slack documents for incoming webhooks. Any other text is left out: it could hold a part of the address.
 * https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/#handling_errors
 */
const SLACK_ERRORS = new Set([
  "action_prohibited", "channel_is_archived", "channel_not_found", "invalid_payload", "invalid_token", "no_active_hooks", "no_service",
  "no_service_id", "no_team", "no_text", "posting_to_general_channel_denied", "team_disabled", "too_many_attachments", "user_not_found",
]);

export type Destination =
  | { kind: "telegram"; token: string; chatId: string; threadId: number | null; silent: boolean }
  | { kind: "webhook"; url: string }
  | { kind: "discord"; url: string }
  | { kind: "slack"; url: string }
  | { kind: "ntfy"; url: string; token: string | null }
  | { kind: "gotify"; url: string; token: string }
  /** `url` holds the settings (`parseMailUrl`), `token` the password, null without a sign-in. */
  | { kind: "email"; url: string; token: string | null };

export type Channel = Destination["kind"];

/** The service a stored row alerts through, as the API names it. */
export function channelOf(row: Pick<MonitorRecord, "notify_type" | "notify_service">): Channel | null {
  return row.notify_type === "webhook" ? (row.notify_service ?? "webhook") : row.notify_type;
}

export type SendOutcome =
  | { ok: true; subrequests: number; open?: true; /** Telegram's number for the message. */ messageId?: number }
  | {
      ok: false;
      subrequests: number;
      /** Retrying cannot help: bad settings, a refused address, or an answer that says so. */
      permanent: boolean;
      /** Safe to log, store and return: never holds the token or the webhook URL. */
      error: string;
      /** How long the destination asked us to wait, when it did. */
      retryAfterMs?: number;
      /** Telegram did not take the message's look (`content.telegram`); its plain text may still go. */
      lookRefused?: true;
      /** An email's connection that was not closed in time. */
      open?: true;
    };

export interface SendOptions {
  fetch: FetchLike;
  /** Opens the connections of email alerts; without it those fail. */
  connectMail?: MailConnect;
  timeoutMs: number;
  allowPrivateTargets: boolean;
  /** Telegram's API origin; tests point it at a fake server. */
  telegramApi?: string;
  signal?: AbortSignal;
}

type NotifySettings = Pick<
  MonitorRecord,
  | "notify_type"
  | "notify_service"
  | "notify_ntfy_token"
  | "notify_webhook_url"
  | "notify_telegram_bot_token"
  | "notify_telegram_chat_id"
  | "notify_telegram_thread_id"
  | "notify_telegram_silent"
>;

const LABEL = { webhook: "webhook", discord: "Discord webhook", slack: "Slack webhook", ntfy: "ntfy", gotify: "Gotify" } as const;

/**
 * Where a monitor's alerts go: null when alerts are off, or the reason its
 * settings cannot be used. The reason never quotes a secret.
 */
export function destinationOf(row: NotifySettings): Destination | { error: string } | null {
  if (row.notify_type === "telegram") {
    const token = row.notify_telegram_bot_token ?? "";
    const chatId = (row.notify_telegram_chat_id ?? "").trim();
    const thread = (row.notify_telegram_thread_id ?? "").trim();
    if (!BOT_TOKEN.test(token)) return { error: "the Telegram bot token is missing or not a bot token" };
    if (chatId === "" || chatId.length > 128) return { error: "the Telegram chat is missing" };
    if (thread !== "" && !THREAD_ID.test(thread)) return { error: "the Telegram thread is not a number" };
    return {
      kind: "telegram",
      token,
      chatId,
      threadId: thread === "" ? null : Number(thread),
      silent: Boolean(row.notify_telegram_silent),
    };
  }
  if (row.notify_type === "webhook") {
    const url = row.notify_webhook_url ?? "";
    const kind = row.notify_service ?? "webhook";
    if (kind === "email") {
      const mail = parseMailUrl(url);
      if (mail === null) return { error: "the email settings are missing" };
      if (mail.user === "") return { kind, url, token: null };
      const password = tokenFor(url, row.notify_ntfy_token ?? null);
      if (password === null) return { error: "the email password is missing" };
      if (!isMailSecret(password)) return { error: "the email password has control characters" };
      return { kind, url, token: password };
    }
    if (url === "") return { error: `the ${LABEL[kind]} URL is missing` };
    if (kind !== "ntfy" && kind !== "gotify") return { kind, url };
    const token = tokenFor(url, row.notify_ntfy_token ?? null);
    if (token !== null && !HEADER_TOKEN.test(token)) {
      return { error: `the ${kind === "gotify" ? "Gotify app" : "ntfy access"} token has spaces or unusual characters` };
    }
    if (kind === "gotify") {
      if (token === null) return { error: "the Gotify app token is missing" };
      if (/[?#]/.test(url)) return { error: "the Gotify address must be the server's address only, without ? or #" };
      return { kind, url, token };
    }
    if (URL.canParse(url) && new URL(url).pathname === "/") return { error: "the ntfy address needs a topic after the server name" };
    return { kind, url, token };
  }
  return null;
}

/** Remove every secret of the destination from text that may come back from it. */
function scrub(text: string, destination: Destination): string {
  const secrets = destination.kind === "telegram" ? [destination.token] : [destination.url];
  if ("token" in destination && destination.token !== null) secrets.push(destination.token);
  let clean = text;
  for (const secret of secrets) {
    if (secret.length > 0) clean = clean.split(secret).join("[secret]");
  }
  return safeLine(clean, ERROR_LIMIT);
}

/** `Retry-After` in seconds, or Telegram's `retry_after`; dates are not used by either. */
function retryAfterMs(seconds: unknown): number | undefined {
  const value = typeof seconds === "string" ? Number(seconds.trim()) : seconds;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.ceil(value) * 1000, MAX_RETRY_AFTER_MS);
}

export async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Already gone.
  }
}

/** Read at most `limit` bytes of a body as text; the rest is cancelled. */
async function readLimited(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(Math.min(size, limit));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, Math.min(chunk.byteLength, bytes.byteLength - offset));
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** A fetch error described without its message, which could name the URL. */
function networkError(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  const code = typeof cause?.code === "string" && /^[A-Z0-9_]{1,40}$/.test(cause.code) ? ` (${cause.code})` : "";
  return `network error${code}`;
}

/** Run `request` with its own timeout, also stopped by `signal`. */
export async function withTimeout<T>(
  options: Pick<SendOptions, "timeoutMs" | "signal">,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T } | { error: string; timedOut?: true }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  const stop = (): void => controller.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    if (options.signal?.aborted) return { error: "stopped before sending" };
    return { value: await request(controller.signal) };
  } catch (error) {
    if (timedOut) return { error: `no answer within ${options.timeoutMs / 1000} second${options.timeoutMs === 1000 ? "" : "s"}`, timedOut: true };
    if (options.signal?.aborted) return { error: "stopped while sending" };
    return { error: networkError(error) };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
}

function failure(subrequests: number, permanent: boolean, error: string, retryAfter?: number): SendOutcome {
  return retryAfter === undefined
    ? { ok: false, subrequests, permanent, error }
    : { ok: false, subrequests, permanent, error, retryAfterMs: retryAfter };
}

/** Whether an HTTP status means a retry could succeed. */
function retryable(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

type TelegramDestination = Extract<Destination, { kind: "telegram" }>;

async function sendTelegram(destination: TelegramDestination, content: AlertContent, options: SendOptions): Promise<SendOutcome> {
  const body: Record<string, unknown> = {
    chat_id: destination.chatId,
    // No parse mode, so nothing in the text is read as Markdown or HTML.
    ...(content.telegram ?? { text: content.text }),
    link_preview_options: { is_disabled: true },
    disable_notification: destination.silent,
  };
  if (destination.threadId !== null) body.message_thread_id = destination.threadId;
  const outcome = await callTelegram(destination, "sendMessage", body, options);
  // The look may be what it did not take, so the plain text gets its turn.
  return !outcome.ok && outcome.status === 400 && content.telegram ? { ...outcome, permanent: false, lookRefused: true } : outcome;
}

/** Change a message this bot sent. One request. Never throws. */
export async function editTelegramMessage(
  destination: TelegramDestination,
  messageId: number,
  message: TelegramMessage,
  options: SendOptions,
): Promise<SendOutcome> {
  const body = { chat_id: destination.chatId, message_id: messageId, ...message, link_preview_options: { is_disabled: true } };
  try {
    return await callTelegram(destination, "editMessageText", body, options);
  } catch {
    return failure(1, false, "unexpected error while sending");
  }
}

async function callTelegram(
  destination: TelegramDestination,
  method: "sendMessage" | "editMessageText",
  body: Record<string, unknown>,
  options: SendOptions,
): Promise<SendOutcome & { status?: number }> {
  const api = options.telegramApi ?? TELEGRAM_API;
  const answer = await withTimeout(options, async (signal) => {
    const response = await options.fetch(`${api}/bot${destination.token}/${method}`, {
      method: "POST",
      redirect: "manual",
      cache: "no-store",
      signal,
      headers: { "content-type": "application/json", "user-agent": USER_AGENT },
      body: JSON.stringify(body),
    });
    return { status: response.status, text: await readLimited(response, TELEGRAM_BODY_LIMIT) };
  });
  if ("error" in answer) return failure(1, false, answer.error);
  const { status, text } = answer.value;
  let parsed: { ok?: unknown; result?: { message_id?: unknown }; description?: unknown; parameters?: { retry_after?: unknown } } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    // Not JSON: judged by the status alone.
  }
  if (status === 200 && parsed.ok === true) {
    const messageId = parsed.result?.message_id;
    return typeof messageId === "number" ? { ok: true, subrequests: 1, messageId } : { ok: true, subrequests: 1 };
  }
  const description = typeof parsed.description === "string" ? `: ${parsed.description}` : "";
  const error = scrub(`Telegram answered HTTP ${status}${description}`, destination);
  // A 4xx says the request itself is wrong; any other answer without `"ok": true` may pass later.
  return { ...failure(1, status >= 400 && !retryable(status), error, retryAfterMs(parsed.parameters?.retry_after)), status };
}

/** Marks anywhere, and the ones that only format at the start of a line (heading, quote, list). */
function escapeMarkdown(text: string): string {
  return text
    .replace(/[\\*_~`|[\]]/g, "\\$&")
    .replace(/^[#>+-]/gm, "\\$&")
    .replace(/^(\d+)\. /gm, "$1\\. ");
}

/** What each webhook-style service is sent. */
function requestFor(
  destination: Exclude<Destination, { kind: "telegram" | "email" }>,
  content: AlertContent,
): { headers: Record<string, string>; body: string } {
  if (destination.kind === "ntfy") {
    const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
    if (destination.token !== null) headers.authorization = `Bearer ${destination.token}`;
    return { headers, body: cutBytes(content.text, NTFY_BYTE_LIMIT) };
  }
  if (destination.kind === "gotify") {
    // The first line is always the monitor's name. Not cut: the text is at most 4,096 characters, far below Gotify's request limit of 10 MiB.
    const [title, ...lines] = content.text.split("\n");
    const down = content.payload.event === "state_change" && content.payload.state === "down";
    return {
      headers: { "content-type": "application/json", "x-gotify-key": destination.token },
      body: JSON.stringify({
        title,
        message: lines.join("\n"),
        priority: down ? GOTIFY_DOWN_PRIORITY : GOTIFY_PRIORITY,
        // Gotify's default too, said here so a name is never read as Markdown.
        extras: { "client::display": { contentType: "text/plain" } },
      }),
    };
  }
  if (destination.kind === "slack") {
    // Slack reads `<...>` as links and mentions, and asks for these three to be escaped. The rest switches off
    // its formatting, links and previews. Not cut: far below the 4,000 characters past which Slack may split a message.
    const text = content.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, mrkdwn: false, parse: "none", unfurl_links: false, unfurl_media: false }),
    };
  }
  const body =
    destination.kind === "discord"
      ? {
          // Discord reads Markdown, so names are escaped; no mention in them pings anyone.
          content: cutUnits(escapeMarkdown(content.text), DISCORD_CONTENT_LIMIT),
          allowed_mentions: { parse: [] },
          flags: DISCORD_SUPPRESS_EMBEDS,
        }
      : content.payload;
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

/** Discord also names the wait in its 429 body, in seconds. */
function bodyRetryAfter(text: string): unknown {
  try {
    return (JSON.parse(text) as { retry_after?: unknown }).retry_after;
  } catch {
    return undefined;
  }
}

async function sendWebhook(
  destination: Exclude<Destination, { kind: "telegram" | "email" }>,
  content: AlertContent,
  options: SendOptions,
): Promise<SendOutcome> {
  const name = { webhook: "webhook", discord: "Discord", slack: "Slack", ntfy: "ntfy", gotify: "Gotify" }[destination.kind];
  const target = checkTarget(destination.url, options.allowPrivateTargets);
  if (!target.ok) return failure(0, true, `${LABEL[destination.kind]} URL refused: ${target.reason}`);
  const request = requestFor(destination, content);
  const answer = await withTimeout(options, async (signal) => {
    const { href } = target.url;
    const address =
      destination.kind === "discord" ? discordSendAddress(href) : destination.kind === "gotify" ? gotifySendAddress(href) : href;
    const response = await options.fetch(address, {
      method: "POST",
      // Alerts never follow redirects: each hop would be another subrequest,
      // and the target could move the request somewhere it may not go.
      redirect: "manual",
      cache: "no-store",
      signal,
      headers: { ...request.headers, "user-agent": USER_AGENT },
      body: request.body,
    });
    let retryAfter: unknown = response.headers.get("retry-after") ?? undefined;
    let said = "";
    // The status and the wait already count, also when the text after them breaks off.
    const text = (limit: number) => readLimited(response, limit).catch(() => "");
    if (destination.kind === "discord" && response.status === 429 && retryAfter === undefined) {
      retryAfter = bodyRetryAfter(await text(TELEGRAM_BODY_LIMIT));
    } else if (destination.kind === "slack" && !response.ok) said = (await text(1024)).trim();
    else await discard(response);
    return { status: response.status, retryAfter, said };
  });
  if ("error" in answer) return failure(1, false, answer.error);
  const { status, retryAfter, said } = answer.value;
  if (status >= 200 && status <= 299) return { ok: true, subrequests: 1 };
  if (status >= 300 && status <= 399) return failure(1, true, `${name} answered HTTP ${status}; redirects are not followed`);
  const why = destination.kind === "gotify" && status === 401 ? ": the app token is wrong or was deleted" : SLACK_ERRORS.has(said) ? `: ${said}` : "";
  return failure(1, !retryable(status), `${name} answered HTTP ${status}${why}`, retryAfterMs(retryAfter));
}

/**
 * One email. After an answer that settles it, the connection is closed within
 * the same time limit, so the next one can take its place. An answer lost
 * after the message is tried again: a second email is better than none, and
 * both carry the same Message-ID.
 */
async function sendEmail(destination: Extract<Destination, { kind: "email" }>, content: AlertContent, options: SendOptions): Promise<SendOutcome> {
  const checked = checkMail(parseMailUrl(destination.url)!, options.allowPrivateTargets);
  if (!checked.ok) return failure(0, true, `email settings refused: ${checked.field} ${checked.reason}`);
  const { mail } = checked;
  const { connectMail } = options;
  if (connectMail === undefined) return failure(0, true, "email alerts are not available here");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([mail.to, content.payload])));
  const id = Array.from(new Uint8Array(digest).subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const message = mailMessage(mail, content, id, new Date());
  const settled: { outcome?: SendOutcome } = {};
  const work = await withTimeout(options, async (signal) => {
    const socket = await connectMail({ hostname: mail.host, port: mail.port, encrypted: mail.port === SMTPS_PORT });
    let closed: Promise<unknown> | undefined;
    try {
      await sendMail(socket, mail, destination.token, message, signal);
      settled.outcome = { ok: true, subrequests: 1 };
    } catch (error) {
      if (signal.aborted || !(error instanceof MailError)) throw error;
      settled.outcome = failure(1, error.permanent, error.message);
      // Not awaited: a Worker's close() waits for a connection that is still being opened.
      if (!error.permanent) return;
    } finally {
      closed = socket.close().catch(() => undefined);
    }
    await new Promise<unknown>((resolve, reject) => {
      if (signal.aborted) reject(new Error("stopped"));
      signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      void closed.then(resolve);
    });
  });
  if (settled.outcome === undefined) return failure(1, false, "error" in work ? work.error : "unexpected error while sending");
  return "error" in work ? { ...settled.outcome, open: true } : settled.outcome;
}

/** Send one request with `content` to `destination`. Never throws. */
export async function sendToDestination(
  destination: Destination,
  content: AlertContent,
  options: SendOptions,
): Promise<SendOutcome> {
  try {
    if (destination.kind === "telegram") return await sendTelegram(destination, content, options);
    if (destination.kind === "email") return await sendEmail(destination, content, options);
    return await sendWebhook(destination, content, options);
  } catch {
    return failure(1, false, "unexpected error while sending");
  }
}
