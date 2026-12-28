// Turns raw Uptime Kuma records into a preview and a preview into Canary API
// request bodies. Pure: no I/O, no sql.js, no Node-only APIs.
//
// One monitor's unreadable field skips that monitor; only the parse layer's
// file-level errors stop the import. Fields are validated against only what
// the monitor's own type uses. Every known setting that changes the result and
// is not carried over is reported by name, so a new omission cannot be silent.

import {
  DEFAULT_SUBCHECK_NAME,
  KumaImportError,
  MAX_CHAT_ID_LENGTH,
  MAX_NAME_LENGTH,
  MAX_SECRET_LENGTH,
  MAX_URL_LENGTH,
  SUPPORTED_PUSH_SUFFIX,
  importLimitsFor,
  type BuildRequestOptions,
  type CreateMonitorRequest,
  type ImportPlan,
  type JoinedPairSummary,
  type KumaImportOptions,
  type KumaPreview,
  type MonitorChange,
  type MonitorPreview,
  type PairSuggestion,
  type PlannedRequest,
  type SecretReport,
  type TargetImportLimits,
} from "./kuma-types.ts";
import { lenientBoolean, type RawMonitor, type RawNotification, type RawSnapshot } from "./kuma-parse.ts";
import { PUSH_TOKEN_MAX_LENGTH, PUSH_TOKEN_MIN_LENGTH, isValidPushToken } from "../push-token.ts";
import { HEADER_TOKEN, SMTPS_PORT, checkMail, isDiscordWebhook, isMailSecret, isSlackWebhook } from "../alerts/address.ts";
import { budgetRate, shortBudgetRate } from "../budget.ts";
import { KEYWORD_MAX_LENGTH } from "../scheduler/keyword.ts";
import { DEFAULT_FAILURES_FOR_DOWN, MAX_FAILURES_FOR_DOWN } from "../scheduler/limits.ts";
import { parseLogin, parseRequestHeaders } from "../scheduler/request-headers.ts";
import { checkPortTarget, checkTarget, portUrl } from "../scheduler/target.ts";

/** Copy a draft's notification settings onto another draft (pair joining). */
function copyNotificationFields(target: CreateMonitorRequest, source: CreateMonitorRequest): void {
  if (source.notify_type !== undefined) target.notify_type = source.notify_type;
  if (source.notify_webhook_url !== undefined) target.notify_webhook_url = source.notify_webhook_url;
  if (source.notify_telegram_bot_token !== undefined) target.notify_telegram_bot_token = source.notify_telegram_bot_token;
  if (source.notify_telegram_chat_id !== undefined) target.notify_telegram_chat_id = source.notify_telegram_chat_id;
  if (source.notify_telegram_thread_id !== undefined) target.notify_telegram_thread_id = source.notify_telegram_thread_id;
  if (source.notify_telegram_silent !== undefined) target.notify_telegram_silent = source.notify_telegram_silent;
  if (source.notify_ntfy_token !== undefined) target.notify_ntfy_token = source.notify_ntfy_token;
  if (source.notify_gotify_token !== undefined) target.notify_gotify_token = source.notify_gotify_token;
  Object.assign(target, mailFields(source));
  if (source.remind_hours !== undefined) target.remind_hours = source.remind_hours;
}

/** The email settings of a draft, as far as it has any. */
function mailFields(draft: CreateMonitorRequest): Partial<CreateMonitorRequest> {
  return Object.fromEntries(Object.entries(draft).filter(([key]) => key.startsWith("notify_email_")));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A longer text is no address Canary takes, and the search would freeze the page on thousands of slashes. */
function withoutEndSlashes(address: string): string {
  return address.length > MAX_URL_LENGTH ? address : address.replace(/\/+$/, "");
}

function emptySecrets(): SecretReport {
  return {
    pushToken: false,
    telegramBotToken: false,
    webhookUrl: false,
    basicAuth: false,
    headers: false,
    urlCredentials: false,
    urlQuery: false,
    oauthClientSecret: false,
    clientCertificate: false,
  };
}

type ConfigField<T> = { ok: true; value: T } | { ok: false; reason: string };

function configText(config: Record<string, unknown>, key: string): ConfigField<string | null> {
  const value = config[key];
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, reason: `config.${key} is not text` };
  return { ok: true, value };
}

function configIdLike(config: Record<string, unknown>, key: string): ConfigField<string | null> {
  const value = config[key];
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value === "string") {
    const trimmed = value.trim();
    return { ok: true, value: trimmed.length > 0 ? trimmed : null };
  }
  if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value: String(value) };
  return { ok: false, reason: `config.${key} is not text or a number` };
}

function configBoolean(config: Record<string, unknown>, key: string): ConfigField<boolean> {
  const value = config[key];
  if (value === undefined || value === null) return { ok: true, value: false };
  const flag = lenientBoolean(value);
  if (flag === null) return { ok: false, reason: `config.${key} is not a boolean or number` };
  return { ok: true, value: flag };
}

function parseHttpUrl(raw: string | null): URL | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed;
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    if (value > 255) return false;
    octets.push(value);
  }
  const a = octets[0] ?? 0;
  const b = octets[1] ?? 0;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

/** IPv4-mapped IPv6 in hex form, as `URL` normalizes `[::ffff:10.0.0.1]`. */
function isPrivateMappedIpv6(mapped: string): boolean {
  if (isPrivateIpv4(mapped)) return true;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
  if (hex === null) return false;
  const high = Number.parseInt(hex[1] as string, 16);
  const low = Number.parseInt(hex[2] as string, 16);
  return isPrivateIpv4(`${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`);
}

function isPrivateHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (host.length === 0) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    if (host.startsWith("::ffff:")) {
      if (isPrivateMappedIpv6(host.slice("::ffff:".length))) return true;
    } else {
      if (host.startsWith("fc") || host.startsWith("fd")) return true;
      if (host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) {
        return true;
      }
    }
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return isPrivateIpv4(host);
  // A single-label hostname is a local or intranet name, not a public domain.
  return !host.includes(".");
}

function adjustInterval(rawInterval: number, limits: TargetImportLimits, changes: MonitorChange[]): number {
  let interval = rawInterval;
  if (interval < limits.minIntervalSeconds) {
    changes.push({
      field: "interval_seconds",
      from: interval,
      to: limits.minIntervalSeconds,
      reason: `Interval ${interval} s is below Canary's minimum of ${limits.minIntervalSeconds} s on ${limits.targetLabel}.`,
    });
    interval = limits.minIntervalSeconds;
  }
  if (interval > limits.maxIntervalSeconds) {
    changes.push({
      field: "interval_seconds",
      from: interval,
      to: limits.maxIntervalSeconds,
      reason: `Interval ${interval} s is above Canary's maximum of ${limits.maxIntervalSeconds} s.`,
    });
    interval = limits.maxIntervalSeconds;
  }
  return interval;
}

function effectiveTimeoutMs(timeout: number, interval: number, limits: TargetImportLimits, changes: MonitorChange[]): number {
  const seconds = timeout > 0 ? timeout : interval * 0.8;
  const rawMs = seconds * 1000;
  if (!Number.isFinite(rawMs) || rawMs > limits.maxTimeoutMs) {
    const from = Number.isFinite(rawMs) ? Math.round(rawMs) : seconds;
    changes.push({
      field: "timeout_ms",
      from,
      to: limits.maxTimeoutMs,
      reason:
        timeout > 0
          ? `Timeout ${from} ms is above Canary's ${limits.maxTimeoutMs} ms limit on ${limits.targetLabel}; cut to ${limits.maxTimeoutMs} ms.`
          : `Uptime Kuma's default timeout (80% of the ${interval} s interval) is ${from} ms, above Canary's ${limits.maxTimeoutMs} ms limit on ${limits.targetLabel}; cut to ${limits.maxTimeoutMs} ms.`,
    });
    return limits.maxTimeoutMs;
  }
  const ms = Math.round(rawMs);
  return ms < 1 ? 1 : ms;
}

type StatusCodes = { ok: true; list: string[] } | { ok: false; reason: string };

/** Read accepted status codes leniently; a bad value skips only this monitor. */
function readAcceptedStatusCodes(raw: unknown): StatusCodes {
  let value: unknown = raw;
  if (value === null || value === undefined) {
    return { ok: true, list: ["200-299"] };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return { ok: true, list: ["200-299"] };
    try {
      value = JSON.parse(trimmed);
    } catch {
      return { ok: false, reason: "accepted status codes are not valid JSON" };
    }
  }
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, reason: "accepted status codes could not be read" };
  }
  const list: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return { ok: false, reason: "accepted status codes could not be read" };
    }
    const trimmed = entry.trim();
    const single = /^(\d+)$/.exec(trimmed);
    const range = /^(\d+)-(\d+)$/.exec(trimmed);
    if (single === null && range === null) {
      return { ok: false, reason: "accepted status codes include a value that is not a status code or range" };
    }
    const shown = /^\d{1,4}(-\d{1,4})?$/.test(trimmed) ? ` "${trimmed}"` : "";
    if (single !== null) {
      const code = Number(single[1]);
      if (code < 100 || code > 599) {
        return { ok: false, reason: `accepted status codes include${shown}, which Canary cannot check (its status codes are 100-599)` };
      }
    } else if (range !== null) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start < 100 || end > 599 || start > end) {
        return { ok: false, reason: `accepted status codes include${shown}, which Canary cannot check (its status codes are 100-599)` };
      }
    }
    list.push(trimmed);
  }
  return { ok: true, list };
}

function mapExpectedStatus(list: string[], rawText: string, changes: MonitorChange[]): number | null {
  if (list.length === 1 && list[0] === "200-299") return null;
  if (list.length === 1 && /^\d{3}$/.test(list[0] as string)) return Number(list[0]);
  changes.push({
    field: "expected_status",
    from: rawText,
    to: null,
    reason: `Accepted status codes ${list.join(", ")} cannot be expressed in Canary (one status code or 2xx only); this monitor will accept any 2xx response.`,
  });
  return null;
}

function notificationLabel(notification: RawNotification): string {
  return typeof notification.name === "string" && notification.name.trim().length > 0
    ? notification.name.trim().slice(0, 100)
    : `id ${notification.id}`;
}

type AlertService = "discord" | "slack" | "ntfy" | "gotify";

/**
 * A Discord, Slack, ntfy or Gotify channel as Canary's form takes it, or the reason
 * it cannot be used, which never quotes the address or the token. `lost` names
 * the settings Canary has no equivalent for. Field names: Uptime Kuma's
 * server/notification-providers/{discord,slack,ntfy,gotify}.js at 1.23.16 and 2.5.13.
 */
function readAlertService(
  service: AlertService,
  config: Record<string, unknown>,
  allowPrivate: boolean,
  format: RawSnapshot["sourceFormat"],
): { url: string; token: string | null; lost: string[] } | { problem: string } {
  let unreadable = false;
  const text = (key: string): string => {
    const field = configIdLike(config, key);
    if (!field.ok) unreadable = true;
    return field.ok ? (field.value ?? "") : "";
  };
  const on = (key: string): boolean => lenientBoolean(config[key]) === true;
  const lost: string[] = [];
  let url: string;
  let token = "";
  if (service === "discord") {
    url = text("discordWebhookUrl");
    const place = text("discordChannelType");
    if (place === "postToThread") return { problem: "it posts to a thread, and Canary posts only to the webhook's own channel" };
    if (place === "createNewForumPost") return { problem: "it starts a forum post for each alert, which Canary does not do" };
    const format = text("discordMessageFormat");
    if (text("discordUsername") !== "") lost.push("the bot name");
    if (text("discordPrefixMessage") !== "") lost.push("the text before each message");
    if ((format !== "" && format !== "normal") || on("discordUseMessageTemplate")) lost.push("the message format");
    if (on("discordSuppressNotifications")) lost.push("silent messages");
  } else if (service === "slack") {
    url = text("slackwebhookURL");
    if (text("slackchannel") !== "") lost.push("the channel name (Slack posts to the webhook's own channel)");
    if (text("slackusername") !== "") lost.push("the bot name");
    if (text("slackiconemo") !== "") lost.push("the icon");
    // Uptime Kuma 1 has no switch for this and always sends rich messages. Version 2 sends the template instead, if there is one.
    if (on("slackUseTemplate")) lost.push("the message template");
    else if (on("slackrichmessage") || format !== "kuma-db-v2") lost.push("the rich message");
    if (on("slackchannelnotify")) lost.push("the @channel mention");
  } else if (service === "ntfy") {
    const server = withoutEndSlashes(text("ntfyserverurl"));
    const topic = text("ntfytopic");
    const login = text("ntfyAuthenticationMethod");
    if (server === "" || topic === "") return { problem: "its server or topic is missing" };
    if (!/^[-_A-Za-z0-9]{1,64}$/.test(topic) || /[?#]/.test(server)) return { problem: "its server or topic is not valid" };
    url = `${server}/${topic}`;
    if (login === "usernamePassword") return { problem: "it logs in with a user name and password, and Canary sends only an access token" };
    if (login === "accessToken") {
      token = text("ntfyaccesstoken");
      if (token === "") return { problem: "its access token is missing" };
    } else if (login !== "" && login !== "none") return { problem: "its login method is unknown" };
    // Unset, Uptime Kuma sends 4 and 5 for down; Canary names no priority, which ntfy takes as 3.
    if (text("ntfyPriority") !== "3" || text("ntfyPriorityDown") !== "3") lost.push("its priority (Canary sends with ntfy's normal one)");
    if (text("ntfyIcon") !== "") lost.push("the icon");
    if (text("ntfyCall") !== "") lost.push("phone calls");
    if (on("ntfyUseTemplate")) lost.push("the message template");
  } else {
    url = text("gotifyserverurl");
    token = text("gotifyapplicationToken");
    // Uptime Kuma's default is 8, which Canary also sends for down.
    if (!["", "0", "8"].includes(text("gotifyPriority"))) lost.push("its priority (Canary sends 8 for down and 5 for the rest)");
  }
  if (unreadable) return { problem: "a setting could not be read" };
  if (url === "") return { problem: "its address is missing" };
  if (url.length > MAX_URL_LENGTH || parseHttpUrl(url) === null) return { problem: "its address is not valid" };
  const target = checkTarget(url, true);
  if (!target.ok) return { problem: "its address holds a user name and password" };
  if (!checkTarget(url, allowPrivate).ok) return { problem: "Cloudflare cannot reach its private or local address" };
  if (service === "discord" && !isDiscordWebhook(url)) return { problem: "its address is not a Discord webhook address" };
  if (service === "slack" && !isSlackWebhook(url)) return { problem: "its address is not a Slack webhook address" };
  // What the API refuses too, so a channel offered here is not refused later.
  if (service === "gotify" && token === "") return { problem: "its app token is missing" };
  if (service === "gotify" && /[?#]/.test(url)) return { problem: "its address is not valid" };
  if (token !== "" && !HEADER_TOKEN.test(token)) return { problem: "its token is too long or has unusual characters" };
  return { url, token: token === "" ? null : token, lost };
}

/**
 * An email channel as Canary's form takes it, or the reason it cannot be used, which quotes nothing from it.
 * Field names: Uptime Kuma's server/notification-providers/smtp.js at 1.23.16 and 2.5.13.
 */
function readMail(config: Record<string, unknown>, allowPrivate: boolean): { fields: Partial<CreateMonitorRequest>; lost: string[] } | { problem: string } {
  let unreadable = false;
  const text = (key: string): string => {
    const field = configIdLike(config, key);
    if (!field.ok) unreadable = true;
    return field.ok ? (field.value ?? "") : "";
  };
  const on = (key: string): boolean => lenientBoolean(config[key]) === true;
  /** The addresses in a list such as `"A, B" <a@example.com>, b@example.com`. */
  const addresses = (key: string): string[] =>
    text(key).replace(/"[^"]*"/g, "").split(/[,;]/).map((entry) => (/<([^<>]*)>/.exec(entry)?.[1] ?? entry).trim()).filter((entry) => entry !== "");
  const [from = ""] = addresses("smtpFrom");
  const to = addresses("smtpTo");
  const copies = [...addresses("smtpCC"), ...addresses("smtpBCC")];
  const recipients = [...to, ...copies];
  const user = text("smtpUsername");
  const password = typeof config.smtpPassword === "string" ? config.smtpPassword : text("smtpPassword");
  const port = Number(text("smtpPort"));
  const lost: string[] = [];
  if (recipients.length > 1) lost.push(`${recipients.length - 1} of its ${recipients.length} recipients (Canary sends to one address)`);
  if (/["<]/.test(text("smtpFrom"))) lost.push("the sender's name");
  if (on("smtpIgnoreTLSError")) lost.push("the setting to accept any certificate (Canary always checks it)");
  if (text("customSubject") !== "") lost.push("the subject");
  if (text("customBody") !== "") lost.push("the message template");
  if (text("smtpAdditionalHeaders") !== "") lost.push("the extra headers");
  if (text("smtpDkimDomain") !== "") lost.push("the DKIM signature");
  if (unreadable) return { problem: "a setting could not be read" };
  if (recipients.length === 0) return { problem: "its recipient is missing" };
  const checked = checkMail({ host: text("smtpHost"), port, user, from, to: recipients[0] }, allowPrivate);
  if (!checked.ok) {
    if (checked.field === "port" && port === 25) return { problem: "it uses port 25, which Canary does not; make the channel in Canary with port 465 or 587" };
    if (/private-network/.test(checked.reason)) return { problem: "Cloudflare cannot reach its private or local address" };
    const name = { host: "server", port: "port", user: "user name", from: "sender", to: "recipient" }[checked.field];
    return { problem: `its ${name} is missing or not valid` };
  }
  const { mail } = checked;
  if (on("smtpSecure") && mail.port !== SMTPS_PORT) return { problem: "it is encrypted from the start on a port other than 465, and Canary does that only on 465" };
  if (!on("smtpSecure") && mail.port !== SMTPS_PORT && on("smtpIgnoreSTARTTLS")) return { problem: "it sends without encryption, which Canary does not do" };
  if ((user === "") !== (password === "")) return { problem: "its user name or its password is missing" };
  if (password.length > MAX_SECRET_LENGTH || !isMailSecret(password)) return { problem: "its password is too long or has control characters" };
  return {
    fields: {
      notify_email_host: mail.host,
      notify_email_port: mail.port,
      ...(user === "" ? {} : { notify_email_user: user, notify_email_password: password }),
      notify_email_from: mail.from,
      notify_email_to: mail.to,
    },
    lost,
  };
}

/** The reminder intervals Canary offers, in hours: REMIND_HOURS in src/api/monitors.ts. */
export const REMIND_CHOICES = [1, 3, 6, 12, 24] as const;

/**
 * Uptime Kuma repeats an alert after `resend_interval` failed checks in a row
 * while down, checking every `interval`; Canary counts hours. The nearest
 * choice is taken, the longer one on a tie.
 */
function applyReminder(raw: RawMonitor, draft: CreateMonitorRequest, changes: MonitorChange[], gaps: string[]): void {
  const checks = raw.resendInterval;
  if (checks === null || checks === undefined || checks === 0) return;
  if (typeof checks !== "number" || !Number.isInteger(checks) || checks < 0) {
    gaps.push("resend_interval could not be read and was not imported.");
    return;
  }
  if (draft.notify_type === undefined) {
    gaps.push(`Repeat alerts after every ${checks} consecutive down checks (resend_interval) are not imported, because no alert channel is.`);
    return;
  }
  const seconds = checks * (raw.interval as number);
  const hours = REMIND_CHOICES.reduce<number>((best, hour) => (Math.abs(hour - seconds / 3600) <= Math.abs(best - seconds / 3600) ? hour : best), 1);
  draft.remind_hours = hours;
  changes.push({
    field: "remind_hours",
    from: { checks, seconds },
    to: hours,
    reason: `Uptime Kuma repeats the alert after every ${checks} failed checks (${seconds} s); Canary repeats it every ${hours} h.`,
  });
}

function applyNotifications(
  raw: RawMonitor,
  snapshot: RawSnapshot,
  includeSecrets: boolean,
  allowPrivate: boolean,
  draft: CreateMonitorRequest,
  changes: MonitorChange[],
  gaps: string[],
  secrets: SecretReport,
  warnings: string[],
): void {
  const seen = new Set<string>();
  for (const notificationId of raw.notificationIds) {
    if (seen.has(notificationId)) continue;
    seen.add(notificationId);
    const notification = snapshot.notifications.get(notificationId);
    if (notification === undefined) {
      gaps.push(`Notification ${notificationId} linked to this monitor was not found in the import source.`);
      continue;
    }
    const label = notificationLabel(notification);
    if (notification.config === null || notification.configError !== null) {
      const reason = notification.configError ?? "config could not be read";
      gaps.push(`Notification "${label}" could not be read (${reason}) and was not imported.`);
      continue;
    }
    const activeFlag = lenientBoolean(notification.active);
    if (activeFlag === false) {
      gaps.push(`Notification "${label}" is inactive and was not imported.`);
      continue;
    }
    if (activeFlag === null) {
      gaps.push(`Notification "${label}" has an unreadable active flag and was treated as active.`);
    }
    const config = notification.config;
    const typeField = configText(config, "type");
    if (!typeField.ok) {
      gaps.push(`Notification "${label}" could not be read: ${typeField.reason}; it was not imported.`);
      continue;
    }
    const provider = (typeField.value ?? "").trim().toLowerCase();
    if (provider === "discord" || provider === "slack" || provider === "ntfy" || provider === "gotify") {
      secrets.alertChannel = true;
      const read = readAlertService(provider, config, allowPrivate, snapshot.sourceFormat);
      if ("problem" in read) {
        gaps.push(`Alert channel "${label}" was not imported: ${read.problem}.`);
      } else if (!includeSecrets) {
        gaps.push(`Alert channel "${label}" was left out because its address or token is a secret and secrets were not opted in.`);
      } else if (draft.notify_type !== undefined) {
        gaps.push(`Additional notification "${label}" was not imported; Canary supports one notification per monitor.`);
      } else {
        draft.notify_type = provider;
        draft.notify_webhook_url = read.url;
        if (read.token !== null) draft[provider === "ntfy" ? "notify_ntfy_token" : "notify_gotify_token"] = read.token;
        if (read.lost.length > 0) gaps.push(`Alert channel "${label}" is imported without ${read.lost.join(", ")}.`);
      }
      continue;
    }
    if (provider === "smtp") {
      secrets.alertChannel = true;
      const read = readMail(config, allowPrivate);
      if ("problem" in read) {
        gaps.push(`Alert channel "${label}" was not imported: ${read.problem}.`);
      } else if (!includeSecrets) {
        gaps.push(`Alert channel "${label}" was left out because its password is a secret and secrets were not opted in.`);
      } else if (draft.notify_type !== undefined) {
        gaps.push(`Additional notification "${label}" was not imported; Canary supports one notification per monitor.`);
      } else {
        draft.notify_type = "email";
        Object.assign(draft, read.fields);
        if (read.lost.length > 0) gaps.push(`Alert channel "${label}" is imported without ${read.lost.join(", ")}.`);
      }
      continue;
    }
    if (provider !== "telegram" && provider !== "webhook") {
      const shown = provider.length > 0 ? `provider "${provider}"` : "an unknown provider";
      gaps.push(`Notification "${label}" uses ${shown}, which Canary does not support.`);
      continue;
    }

    if (provider === "telegram") {
      const tokenField = configText(config, "telegramBotToken");
      const chatField = configIdLike(config, "telegramChatID");
      const threadField = configIdLike(config, "telegramMessageThreadID");
      const silentField = configBoolean(config, "telegramSendSilently");
      const templateField = configText(config, "telegramTemplate");
      const serverField = configText(config, "telegramServerUrl");
      const useTemplateField = configBoolean(config, "telegramUseTemplate");
      const protectField = configBoolean(config, "telegramProtectContent");
      if (
        !tokenField.ok || !chatField.ok || !threadField.ok || !silentField.ok ||
        !templateField.ok || !serverField.ok || !useTemplateField.ok || !protectField.ok
      ) {
        const bad = [tokenField, chatField, threadField, silentField, templateField, serverField, useTemplateField, protectField].find(
          (field) => !field.ok,
        );
        gaps.push(`Notification "${label}" could not be read: ${bad !== undefined && !bad.ok ? bad.reason : "a setting could not be read"}; it was not imported.`);
        continue;
      }
      const botToken = (tokenField.value ?? "").trim();
      const chatId = chatField.value;
      const threadId = threadField.value;
      const silent = silentField.value;
      const template = templateField.value;
      const serverUrl = serverField.value;
      const useTemplate = useTemplateField.value;
      const tokenPresent = botToken.length > 0;
      if (tokenPresent) secrets.telegramBotToken = true;
      if (protectField.value) {
        gaps.push(`Telegram protected content (telegramProtectContent) not imported for notification "${label}"; Canary's messages can be forwarded and saved.`);
      }
      if (useTemplate || (template !== null && template.trim().length > 0)) {
        gaps.push(`Telegram custom template not imported for notification "${label}"; Canary sends its default message.`);
      }
      if (
        serverUrl !== null &&
        serverUrl.trim().length > 0 &&
        withoutEndSlashes(serverUrl.trim()) !== "https://api.telegram.org"
      ) {
        gaps.push(`Custom Telegram server URL not imported for notification "${label}".`);
      }
      if (!tokenPresent) {
        gaps.push(`Telegram notification "${label}" is missing a bot token and was not imported.`);
        continue;
      }
      if (!includeSecrets) {
        gaps.push(
          `Telegram notification "${label}" was not included because its bot token is a secret and secrets were not opted in.`,
        );
        continue;
      }
      if (botToken.length > MAX_SECRET_LENGTH) {
        gaps.push(
          `Telegram bot token for notification "${label}" exceeds Canary's ${MAX_SECRET_LENGTH}-character limit and was not imported.`,
        );
        continue;
      }
      if (chatId === null) {
        gaps.push(`Telegram notification "${label}" is missing a chat ID and was not imported.`);
        continue;
      }
      if (chatId.length > MAX_CHAT_ID_LENGTH) {
        gaps.push(
          `Telegram chat ID for notification "${label}" exceeds Canary's ${MAX_CHAT_ID_LENGTH}-character limit and was not imported.`,
        );
        continue;
      }
      if (draft.notify_type !== undefined) {
        gaps.push(`Additional notification "${label}" was not imported; Canary supports one notification per monitor.`);
        continue;
      }
      draft.notify_type = "telegram";
      draft.notify_telegram_bot_token = botToken;
      draft.notify_telegram_chat_id = chatId;
      draft.notify_telegram_silent = silent;
      if (threadId !== null) {
        if (threadId.length > MAX_CHAT_ID_LENGTH) {
          gaps.push(
            `Telegram thread ID for notification "${label}" exceeds Canary's ${MAX_CHAT_ID_LENGTH}-character limit and was not imported.`,
          );
        } else {
          draft.notify_telegram_thread_id = threadId;
        }
      }
      continue;
    }

    const urlField = configText(config, "webhookURL");
    const methodField = configText(config, "httpMethod");
    const contentTypeField = configText(config, "webhookContentType");
    const customBodyField = configText(config, "webhookCustomBody");
    const headersField = configText(config, "webhookAdditionalHeaders");
    if (!urlField.ok || !methodField.ok || !contentTypeField.ok || !customBodyField.ok || !headersField.ok) {
      const bad = [urlField, methodField, contentTypeField, customBodyField, headersField].find((field) => !field.ok);
      gaps.push(`Notification "${label}" could not be read: ${bad !== undefined && !bad.ok ? bad.reason : "a setting could not be read"}; it was not imported.`);
      continue;
    }
    const webhookUrl = (urlField.value ?? "").trim();
    const methodText = methodField.value === null ? "" : methodField.value.trim();
    const contentTypeText = contentTypeField.value === null ? "" : contentTypeField.value.trim();
    const customBodyText = customBodyField.value === null ? "" : customBodyField.value.trim();
    const headerText = headersField.value === null ? "" : headersField.value.trim();
    const urlPresent = webhookUrl.length > 0;
    if (urlPresent) secrets.webhookUrl = true;
    if (methodText.length > 0 && methodText.toLowerCase() !== "post") {
      gaps.push(`Webhook HTTP method "${methodText.toUpperCase()}" not imported for notification "${label}"; Canary sends POST.`);
    }
    if (contentTypeText.length > 0 && contentTypeText.toLowerCase() !== "json") {
      gaps.push(`Webhook content type "${contentTypeText}" not imported for notification "${label}"; Canary sends JSON.`);
    }
    if (customBodyText.length > 0) {
      gaps.push(`Custom webhook body not imported for notification "${label}"; Canary sends its default JSON body.`);
    }
    if (headerText.length > 0 && headerText !== "{}" && headerText !== "null") {
      gaps.push(`Webhook additional headers not imported for notification "${label}".`);
    }
    if (!urlPresent) {
      gaps.push(`Webhook notification "${label}" is missing a URL and was not imported.`);
      continue;
    }
    if (!includeSecrets) {
      gaps.push(`Webhook notification "${label}" was not included because its URL is a secret and secrets were not opted in.`);
      continue;
    }
    const parsedWebhook = parseHttpUrl(webhookUrl);
    if (parsedWebhook === null) {
      gaps.push(`Webhook notification "${label}" has an invalid URL and was not imported.`);
      continue;
    }
    if (parsedWebhook.username !== "" || parsedWebhook.password !== "") {
      warnings.push(
        `Webhook URL for notification "${label}" contains a username and password; fetch rejects such URLs, so Canary could not deliver alerts to it.`,
      );
      gaps.push(`Webhook notification "${label}" was not imported because its URL contains credentials.`);
      continue;
    }
    if (draft.notify_type !== undefined) {
      gaps.push(`Additional notification "${label}" was not imported; Canary supports one notification per monitor.`);
      continue;
    }
    draft.notify_type = "webhook";
    draft.notify_webhook_url = webhookUrl;
  }
  applyReminder(raw, draft, changes, gaps);
}

function reportCommonDroppedSettings(raw: RawMonitor, gaps: string[]): void {
  if (raw.maintenanceTitles.length > 0) {
    gaps.push(
      `Maintenance windows are not imported (${raw.maintenanceTitles.join(", ")}); add them under Maintenance in Canary, or alerts will fire during them.`,
    );
  } else if (raw.underMaintenance) {
    gaps.push("This monitor was under maintenance when the backup was made; maintenance windows are not imported, so alerts will fire during them. Add them under Maintenance in Canary.");
  }
  if (raw.groupNames.length > 0) {
    gaps.push(`Status-page groups not imported: ${raw.groupNames.join(", ")}; Canary monitor groups are set on each monitor's edit page.`);
  }
  if (raw.parent !== null && raw.parent !== undefined) {
    gaps.push("Monitor group membership is not imported; set a group on the monitor's edit page in Canary.");
  }
}

function reportRetryInterval(raw: RawMonitor, gaps: string[]): void {
  const retry = raw.retryInterval;
  if (typeof retry === "number" && Number.isFinite(retry) && retry > 0) {
    gaps.push(`Retry interval ${retry} s (retry_interval) is not imported.`);
  } else if (retry !== null && retry !== undefined && typeof retry !== "number") {
    gaps.push("retry_interval could not be read and was not imported.");
  }
}

function reportDomainExpiry(raw: RawMonitor, gaps: string[]): void {
  if (lenientBoolean(raw.optional.domain_expiry_notification) === true) {
    gaps.push("Domain expiry alerts (domain_expiry_notification) are not imported.");
  }
}

/** Uptime Kuma counts the retries after the first failure, so 0 is 1 failed check. */
function applyFailedChecks(raw: RawMonitor, draft: CreateMonitorRequest, changes: MonitorChange[], gaps: string[]): void {
  if (typeof raw.maxretries !== "number" || !Number.isInteger(raw.maxretries) || raw.maxretries < 0) {
    gaps.push("maxretries could not be read and is not imported; Canary marks a pull monitor down after 2 consecutive failures.");
    return;
  }
  const failures = Math.min(raw.maxretries + 1, MAX_FAILURES_FOR_DOWN);
  if (failures <= raw.maxretries) {
    changes.push({ field: "failures_for_down", from: raw.maxretries + 1, to: failures, reason: `Canary counts at most ${MAX_FAILURES_FOR_DOWN} failed checks in a row.` });
  }
  if (failures !== DEFAULT_FAILURES_FOR_DOWN) draft.failures_for_down = failures;
}

/** What Canary refuses in a keyword, JSON path or expected value, or null. */
function textProblem(value: string): string | null {
  if (!value.isWellFormed()) return "is not valid Unicode text.";
  if (/\p{Cc}/u.test(value)) return "contains control characters.";
  if (Array.from(value).length > KEYWORD_MAX_LENGTH) return `is longer than Canary's ${KEYWORD_MAX_LENGTH}-character limit.`;
  return null;
}

/** Words that are operators or values in JSONata, not names. */
const JSONATA_WORDS = new Set(["and", "or", "in", "true", "false", "null", "function"]);

/**
 * Uptime Kuma's JSONata path as Canary's dotted path, or null when it is more
 * than names and list numbers: `$.data.items[0].state` is `data.items.0.state`.
 */
export function plainJsonPath(raw: string): string | null {
  const root = /^\$(?:\[(0|[1-9]\d*)\])?(?:\.|$)/.exec(raw);
  const keys: string[] = root?.[1] === undefined ? [] : [root[1]];
  const rest = root === null ? raw : raw.slice(root[0].length);
  if (rest !== "" || root === null) {
    for (const step of rest.split(".")) {
      const match = /^(?:([A-Za-z_]\w*)|`([^`[\]]+)`)(?:\[(0|[1-9]\d*)\])?$/.exec(step);
      if (match === null) return null;
      const name = match[1] ?? match[2]!;
      // Canary would read a key of digits as a place in a list.
      if (match[1] === undefined ? /^\d+$/.test(name) : JSONATA_WORDS.has(name)) return null;
      keys.push(name);
      if (match[3] !== undefined) keys.push(match[3]);
    }
  }
  return keys.length === 0 || raw.endsWith(".") ? null : keys.join(".");
}

/**
 * A json-query monitor's check, only when it means the same in Canary. Both
 * versions compare the value as text (server/model/monitor.js at 1.23.16,
 * evaluateJsonQuery in src/util.js at 2.x); v2 adds operators beside equal.
 */
function readJsonCheck(raw: RawMonitor): { path: string; value: string } | { problem: string } {
  const { json_path: path, expected_value: value, json_path_operator: operator } = raw.optional;
  if (typeof path !== "string" || path.trim() === "" || typeof value !== "string" || value === "") {
    return { problem: "JSON check has no readable path or expected value." };
  }
  // v1 has no operator column and always compares for equal.
  if (operator !== undefined && operator !== "==") {
    const shown = ["!=", ">", ">=", "<", "<=", "contains"].includes(operator as string) ? ` with "${operator as string}"` : " in a way Canary does not know";
    return { problem: `JSON check compares${shown}; Canary only checks for an equal value.` };
  }
  const plain = plainJsonPath(path.trim());
  if (plain === null) return { problem: "JSON path is more than plain keys and list numbers, which is all Canary reads." };
  const problem = textProblem(plain);
  if (problem !== null) return { problem: `JSON path ${problem}` };
  const valueProblem = textProblem(value);
  if (valueProblem !== null) return { problem: `JSON expected value ${valueProblem}` };
  // Uptime Kuma compares a number as JavaScript writes it and never matches null; Canary compares by value.
  const number = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(value);
  if (value === "null" || (number && (String(Number(value)) !== value || Math.abs(Number(value)) > Number.MAX_SAFE_INTEGER))) {
    return { problem: "JSON expected value is null, a very large number or a number written in an unusual way, which Canary compares differently." };
  }
  return { path: plain, value };
}

/** A port monitor's `tcp://` address, or why Canary cannot check it. */
function readPort(raw: RawMonitor, limits: TargetImportLimits): { url: string } | { problem: string } {
  const { hostname, port: rawPort, expected_tls_alert: alert } = raw.optional;
  if (typeof hostname !== "string" || hostname.trim() === "") return { problem: "Port monitor has no readable host." };
  const port = typeof rawPort === "string" && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : rawPort;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return { problem: "Port is not a number from 1 to 65535." };
  }
  if (alert !== null && alert !== undefined && alert !== "" && alert !== "none") {
    return { problem: "Port monitor expects a certain TLS error, which Canary cannot check." };
  }
  const url = portUrl(hostname, port);
  if (url.length > MAX_URL_LENGTH || !checkPortTarget(url, true).ok) return { problem: "Port monitor's host is not a host name or an IP address." };
  const target = checkPortTarget(url, limits.allowPrivateTargets);
  return target.ok ? { url: target.url } : { problem: `Port cannot be checked: ${target.reason}.` };
}

/**
 * Take over the basic login and the request headers by the form's rules, each
 * whole or not at all. Uptime Kuma sends the login only while `auth_method` is
 * "basic", so a user name left from another method is no login. No message
 * here holds text from the file.
 */
function applyLoginAndHeaders(
  raw: RawMonitor,
  headers: Record<string, unknown>,
  loginInUrl: boolean,
  includeSecrets: boolean,
  draft: CreateMonitorRequest,
  gaps: string[],
  warnings: string[],
): void {
  const readable = (value: unknown): boolean => value === null || value === undefined || typeof value === "string";
  let login: CreateMonitorRequest["basic_auth"];
  let loginProblem = "";
  if (raw.authMethod === "basic" && readable(raw.basicAuthUser) && readable(raw.basicAuthPass)) {
    login = { username: (raw.basicAuthUser as string | null) ?? "", password: (raw.basicAuthPass as string | null) ?? "" };
    const parsed = parseLogin(login);
    if (loginInUrl) loginProblem = "Uptime Kuma sends the one in the address instead.";
    else if (login.username === "" && login.password === "") loginProblem = "It has no user name or password.";
    else if (!parsed.ok) loginProblem = parsed.message;
  }

  const entries = Object.entries(headers);
  // A login in the address takes the place of an Authorization header in what Uptime Kuma sends; the other headers still go.
  const isAuthorization = ([name]: [string, unknown]): boolean => name.trim().toLowerCase() === "authorization";
  const dropped = entries.map((entry) => loginInUrl && isAuthorization(entry));
  const notText = entries.findIndex(([, value], i) => !dropped[i] && typeof value !== "string");
  // A stand-in keeps each later header's place in the messages.
  const checked = entries.map(([name, value], i) =>
    dropped[i] ? { name: `dropped-${i}`, value: "x" } : { name: name.trim(), value: String(value).trim() },
  );
  const list = checked.filter((_, i) => !dropped[i]);
  let headersProblem = "";
  if (notText >= 0) headersProblem = `Header ${notText + 1}: its value is not text.`;
  else {
    const parsed = parseRequestHeaders(checked, []);
    if (!parsed.ok) headersProblem = parsed.message;
  }
  // Uptime Kuma sends an Authorization header in place of its own login.
  if (login !== undefined && !loginInUrl && entries.some(isAuthorization)) loginProblem = "Uptime Kuma sends the Authorization header instead.";
  if (dropped.includes(true)) gaps.push("Custom HTTP request headers: Authorization was not imported. Uptime Kuma sends the login in the address instead.");

  if (loginProblem !== "") gaps.push(`HTTP basic auth was not imported. ${loginProblem}`);
  else if (login !== undefined && !includeSecrets) gaps.push("HTTP basic auth was left out because secrets were not opted in.");
  else if (login !== undefined) draft.basic_auth = login;
  if (headersProblem !== "") gaps.push(`Custom HTTP request headers were not imported. ${headersProblem}`);
  else if (list.length > 0 && !includeSecrets) gaps.push("Custom HTTP request headers were left out because secrets were not opted in.");
  else if (list.length > 0) draft.request_headers = list;

  if (draft.basic_auth === undefined && draft.request_headers === undefined) return;
  warnings.push("The login or headers go only to this address's own server, not on after a redirect to another. Canary does not copy this monitor to a backup Canary.");
  if (draft.url?.startsWith("http:")) {
    warnings.push("The login or headers are not encrypted: the address starts with http://, so anyone on the way to it can read them. Use https:// if the server has it.");
  } else if (draft.ignore_tls === true) {
    warnings.push("The login or headers go over an unverified certificate: anyone who can intercept the connection can read them.");
  }
}

function reportHttpDroppedSettings(raw: RawMonitor, gaps: string[], certificateWatched: boolean): void {
  const authMethod =
    typeof raw.authMethod === "string"
      ? raw.authMethod.trim().toLowerCase()
      : raw.authMethod === null || raw.authMethod === undefined
        ? ""
        : null;
  if (authMethod === null) {
    gaps.push("auth_method could not be read and was not imported.");
  }
  const basicUnreadable =
    (raw.basicAuthUser !== null && raw.basicAuthUser !== undefined && typeof raw.basicAuthUser !== "string") ||
    (raw.basicAuthPass !== null && raw.basicAuthPass !== undefined && typeof raw.basicAuthPass !== "string");
  if (basicUnreadable) {
    gaps.push("Basic-auth credentials (basic_auth_*) could not be read and were not imported.");
  }
  if (authMethod === "ntlm") {
    gaps.push('NTLM authentication (auth_method "ntlm") is not supported by Canary and was not imported.');
  }
  if (authMethod === "oauth2-cc") {
    gaps.push('OAuth2 client-credentials authentication (auth_method "oauth2-cc") is not supported by Canary and was not imported.');
  } else if (authMethod === "mtls") {
    gaps.push('Mutual TLS authentication (auth_method "mtls") is not supported by Canary and was not imported.');
  } else if (authMethod !== null && authMethod !== "" && authMethod !== "none" && authMethod !== "basic" && authMethod !== "ntlm") {
    const known = /^[a-z0-9_-]{1,32}$/.test(authMethod) ? ` "${authMethod}"` : "";
    gaps.push(`Authentication method${known} (auth_method) is not supported by Canary and was not imported.`);
  }
  if (typeof raw.oauthClientSecret === "string" && raw.oauthClientSecret.length > 0) {
    gaps.push("The OAuth2 client secret is not imported.");
  }
  if (typeof raw.tlsCa === "string" && raw.tlsCa.trim().length > 0) {
    gaps.push("Custom certificate authority (tls_ca) is not imported; a certificate it signed may show as down.");
  }
  if (raw.proxyId === null || raw.proxyId === undefined) {
    // No proxy configured.
  } else if (typeof raw.proxyId === "number" || typeof raw.proxyId === "string") {
    gaps.push("Proxy (proxy_id) is not imported; the target may be reachable only through the proxy.");
  } else {
    gaps.push("Proxy (proxy_id) could not be read and was not imported.");
  }
  // Uptime Kuma enables certificate expiry alerts by default.
  if (!certificateWatched && (lenientBoolean(raw.expiryNotification) ?? true)) {
    gaps.push("Certificate expiry alerts (expiry_notification) are not imported; Canary does not watch this certificate.");
  }
  reportRetryInterval(raw, gaps);
  if (raw.body !== null && raw.body !== undefined) {
    if (typeof raw.body === "string" && raw.body.trim().length > 0) {
      gaps.push("Request body is not imported; Canary does not send request bodies.");
    } else if (typeof raw.body !== "string") {
      gaps.push("Request body could not be read and was not imported.");
    }
  }
  // v2-only columns: any non-default value is reported by name.
  const conditions = raw.optional.conditions;
  if (conditions !== null && conditions !== undefined && conditions !== "[]" && conditions !== "{}" && conditions !== "") {
    gaps.push("Result conditions (conditions) are not imported.");
  }
  if (lenientBoolean(raw.optional.cache_bust) === true) {
    gaps.push("Cache busting (cache_bust) is not imported; the URL is checked without it.");
  }
  if (typeof raw.optional.ip_family === "string" && raw.optional.ip_family.trim().length > 0) {
    gaps.push("IP family preference (ip_family) is not imported.");
  }
  if (lenientBoolean(raw.optional.retry_only_on_status_code_failure) === true) {
    gaps.push("retry_only_on_status_code_failure is not imported.");
  }
  if (raw.optional.remote_browser !== null && raw.optional.remote_browser !== undefined) {
    gaps.push("Remote browser (remote_browser) is not imported; the check runs as a plain HTTP request.");
  }
  if (typeof raw.optional.oauth_audience === "string" && raw.optional.oauth_audience.trim().length > 0) {
    gaps.push("OAuth2 audience (oauth_audience) is not imported.");
  }
  reportDomainExpiry(raw, gaps);
}

function sourceTypeIsHttp(sourceType: string): boolean {
  const type = sourceType.trim().toLowerCase();
  return type === "http" || type === "keyword" || type === "json-query";
}

/**
 * Uptime Kuma retries a missed push before it alerts: after `interval` with no
 * push the monitor goes pending, is checked again every `retry_interval`
 * (or `interval` when 0), and is marked down after `maxretries` pending checks
 * (server/model/monitor.js at 1.23.16 and 2.2.0). Canary's grace period is the
 * same allowance, added to the interval before a missed push counts.
 */
interface PushRetries {
  grace: number;
  /** Seconds from the last push until Uptime Kuma alerts, retries included. */
  kumaAlertAfter: number;
}

function pushGraceSeconds(
  raw: RawMonitor,
  canaryInterval: number,
  changes: MonitorChange[],
  gaps: string[],
  warnings: string[],
): PushRetries {
  const kumaInterval = raw.interval as number;
  const retries = raw.maxretries;
  if (retries === null || retries === undefined || retries === 0) {
    return { grace: 0, kumaAlertAfter: kumaInterval };
  }
  if (typeof retries !== "number" || !Number.isInteger(retries) || retries < 0) {
    gaps.push("maxretries could not be read; no grace period was set.");
    return { grace: 0, kumaAlertAfter: kumaInterval };
  }
  const retryInterval = raw.retryInterval;
  let every = raw.interval as number;
  if (typeof retryInterval === "number" && Number.isInteger(retryInterval) && retryInterval > 0) {
    every = retryInterval;
  } else if (retryInterval !== null && retryInterval !== undefined && typeof retryInterval !== "number") {
    gaps.push("retry_interval could not be read; the interval was used for the grace period.");
  }
  const allowance = retries * every;
  const grace = Math.min(allowance, MAX_GRACE_SECONDS);
  const kumaAlertAfter = kumaInterval + allowance;
  const canaryAlertAfter = canaryInterval + grace;
  const retryText = `Uptime Kuma waits for ${retries} retr${retries === 1 ? "y" : "ies"} every ${every} s after a missed push`;
  let comparison: string;
  if (canaryAlertAfter === kumaAlertAfter) {
    comparison = `both alert about ${kumaAlertAfter} s after the last push`;
  } else if (canaryAlertAfter > kumaAlertAfter) {
    comparison = `Canary alerts about ${canaryAlertAfter} s after the last push, ${canaryAlertAfter - kumaAlertAfter} s later than Uptime Kuma's ${kumaAlertAfter} s, because its interval is ${canaryInterval} s`;
  } else {
    comparison = `Canary alerts about ${canaryAlertAfter} s after the last push, ${kumaAlertAfter - canaryAlertAfter} s sooner than Uptime Kuma's ${kumaAlertAfter} s`;
  }
  changes.push({
    field: "grace_seconds",
    from: { maxretries: retries, retry_interval: typeof retryInterval === "number" ? retryInterval : 0 },
    to: grace,
    reason:
      grace < allowance
        ? `${retryText}, ${allowance} s in all; Canary's grace period is capped at one year (${MAX_GRACE_SECONDS} s), so ${comparison}.`
        : `${retryText}; Canary's grace period of ${grace} s gives the same allowance for missed pushes: ${comparison}.`,
  });
  warnings.push(
    `Uptime Kuma 2.2.0 spends this monitor's ${retries} retr${retries === 1 ? "y" : "ies"} on status=down pushes, and on its own checks while pending, ` +
      `before it alerts, so it alerts after at most ${retries + 1} status=down pushes in a row; ` +
      "Canary marks the monitor down and alerts on the first status=down push. (Uptime Kuma 1.23.16 also alerted on the first.)",
  );
  return { grace, kumaAlertAfter };
}

const MAX_GRACE_SECONDS = 31_536_000;

/** Uptime Kuma passes its port check no timeout, and tcp-ping 0.1.1 then waits 5 s. */
const KUMA_PORT_TIMEOUT_MS = 5000;

function buildMonitorPreview(
  raw: RawMonitor,
  snapshot: RawSnapshot,
  options: KumaImportOptions,
  limits: TargetImportLimits,
): MonitorPreview {
  const includeSecrets = options.includeSecrets === true;
  const keepPushTokens = options.includePushTokens ?? includeSecrets;
  const changes: MonitorChange[] = [];
  const warnings: string[] = [];
  const gaps: string[] = [];
  const secrets = emptySecrets();
  const paused = !raw.effectiveActive;
  let kumaAlertAfterSeconds: number | null = null;

  const finish = (
    action: "create" | "skip",
    name: string,
    sourceType: string,
    skipReason: string | null,
    draft: CreateMonitorRequest | null,
  ): MonitorPreview => ({
    sourceId: raw.id,
    name,
    sourceType,
    action,
    paused,
    ignoreTls: lenientBoolean(raw.ignoreTls) === true && action === "create" && sourceTypeIsHttp(sourceType),
    kumaAlertAfterSeconds,
    skipReason,
    draft,
    changes,
    warnings,
    gaps,
    secrets,
    pairId: null,
    pairRole: null,
  });

  const skip = (reason: string, name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : `Monitor ${raw.id}`): MonitorPreview =>
    finish("skip", name, typeof raw.type === "string" && raw.type.trim().length > 0 ? raw.type.trim() : "unknown", reason, null);

  if (raw.rowError !== null) return skip(raw.rowError);
  if (typeof raw.type !== "string" || raw.type.trim().length === 0) {
    return skip("Monitor type could not be read.");
  }
  const sourceType = raw.type.trim();
  const type = sourceType.toLowerCase();
  if (!sourceTypeIsHttp(type) && type !== "port" && type !== "push") {
    return skip(`Monitor type "${sourceType}" is not supported; the import reads only HTTP(S), keyword, JSON query, port and push monitors.`);
  }
  if (lenientBoolean(raw.upsideDown) === true) {
    return skip("This monitor is inverted (upside_down): up and down are swapped in Uptime Kuma, and Canary cannot express that.");
  }
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    return skip("Monitor has no readable name.");
  }
  let name = raw.name.trim();
  if (name.length > MAX_NAME_LENGTH) {
    // Cut between characters, never inside a surrogate pair (an emoji).
    const code = name.charCodeAt(MAX_NAME_LENGTH - 1);
    const truncated = name.slice(0, code >= 0xd800 && code <= 0xdbff ? MAX_NAME_LENGTH - 1 : MAX_NAME_LENGTH);
    changes.push({
      field: "name",
      from: name.length,
      to: MAX_NAME_LENGTH,
      reason: `Name is longer than Canary's ${MAX_NAME_LENGTH}-character limit and was cut to ${MAX_NAME_LENGTH} characters.`,
    });
    name = truncated;
  }
  if (paused) {
    gaps.push(
      "This monitor is paused in Uptime Kuma. The create API has no paused field, so the plan marks it paused: the import page creates it and pauses it right away.",
    );
  }
  if (typeof raw.interval !== "number" || !Number.isInteger(raw.interval) || raw.interval <= 0) {
    return skip("Interval is not a positive whole number of seconds.");
  }
  const interval = adjustInterval(raw.interval, limits, changes);
  reportCommonDroppedSettings(raw, gaps);

  // Uptime Kuma uses the keyword columns only for its keyword monitor type;
  // a plain web monitor with an old keyword or invert flag is still a plain
  // web monitor.
  let keyword: string | null = null;
  if (type === "keyword") {
    if (raw.keyword !== null && raw.keyword !== undefined) {
      if (typeof raw.keyword !== "string") return skip("Keyword could not be read.", name);
      if (raw.keyword.length > 0) {
        const problem = textProblem(raw.keyword);
        if (problem !== null) return skip(`Keyword ${problem}`, name);
        keyword = raw.keyword;
      }
    }
    if (keyword === null) return skip("Keyword monitor has no keyword text.", name);
    if (raw.invertKeyword !== null && raw.invertKeyword !== undefined && lenientBoolean(raw.invertKeyword) === null) {
      return skip("Keyword could not be read.", name);
    }
  }
  const json = type === "json-query" ? readJsonCheck(raw) : null;
  if (json !== null && "problem" in json) return skip(json.problem, name);

  if (type === "push") {
    let keptPushToken: string | null = null;
    if (typeof raw.pushToken === "string" && raw.pushToken.trim().length > 0) {
      const token = raw.pushToken.trim();
      secrets.pushToken = true;
      if (!keepPushTokens) {
        gaps.push(
          "The Uptime Kuma push token cannot be kept because keeping push tokens was not chosen, so a new token will be issued and senders must be updated.",
        );
      } else if (isValidPushToken(token)) {
        keptPushToken = token;
      } else {
        gaps.push(
          `The Uptime Kuma push token cannot be kept: it must be ${PUSH_TOKEN_MIN_LENGTH} to ${PUSH_TOKEN_MAX_LENGTH} characters from letters, digits, '_' and '-', so a new token will be issued and senders must be updated.`,
        );
      }
    } else if (raw.pushToken !== null && raw.pushToken !== undefined && typeof raw.pushToken !== "string") {
      gaps.push("The Uptime Kuma push token could not be read; Canary issues a new token anyway.");
    }
    const draft: CreateMonitorRequest = {
      name,
      type: "push",
      interval_seconds: interval,
      grace_seconds: 0,
    };
    if (keptPushToken !== null) draft.push_token = keptPushToken;
    const retriesInfo = pushGraceSeconds(raw, interval, changes, gaps, warnings);
    draft.grace_seconds = retriesInfo.grace;
    kumaAlertAfterSeconds = retriesInfo.kumaAlertAfter;
    applyNotifications(raw, snapshot, includeSecrets, limits.allowPrivateTargets, draft, changes, gaps, secrets, warnings);
    // A push monitor without a first push has no deadline (docs/push.md).
    warnings.push(
      "Until its sender pushes to Canary for the first time, this monitor shows no data and raises no alert, even if the sender has stopped. Point the sender at Canary and check that the monitor shows a state.",
    );
    return finish("create", name, sourceType, null, draft);
  }

  if (type === "port") {
    const target = readPort(raw, limits);
    if ("problem" in target) return skip(target.problem, name);
    const draft: CreateMonitorRequest = {
      name,
      type: "pull",
      interval_seconds: interval,
      grace_seconds: 0,
      url: target.url,
      timeout_ms: KUMA_PORT_TIMEOUT_MS,
    };
    applyFailedChecks(raw, draft, changes, gaps);
    reportRetryInterval(raw, gaps);
    reportDomainExpiry(raw, gaps);
    const security = raw.optional.smtp_security;
    if ((security === "secure" || security === "starttls") && (lenientBoolean(raw.expiryNotification) ?? true)) {
      gaps.push("The port's certificate (smtp_security) is not checked; Canary only checks that the port is open.");
    }
    applyNotifications(raw, snapshot, includeSecrets, limits.allowPrivateTargets, draft, changes, gaps, secrets, warnings);
    return finish("create", name, sourceType, null, draft);
  }

  // HTTP pull monitor.
  if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
    return skip("URL is missing or could not be read.", name);
  }
  if (raw.url.trim().length > MAX_URL_LENGTH) {
    return skip(`URL is longer than Canary's ${MAX_URL_LENGTH}-character limit.`, name);
  }
  const parsedUrl = parseHttpUrl(raw.url);
  if (parsedUrl === null) {
    return skip("URL is not a valid http(s) URL.", name);
  }

  // URL secrets: credentials are always left out (Canary's fetch-based checks
  // cannot send them); query values are secrets and are kept only on opt-in.
  const hasCredentials = parsedUrl.username !== "" || parsedUrl.password !== "";
  const hasQuery = parsedUrl.search !== "" && parsedUrl.search !== "?";
  const requestUrl = new URL(parsedUrl.href);
  requestUrl.username = "";
  requestUrl.password = "";
  // A fragment is never sent to the server, so it is always dropped.
  if (requestUrl.hash !== "") {
    requestUrl.hash = "";
    changes.push({
      field: "url",
      from: "URL with a fragment",
      to: "URL without the fragment",
      reason: "The URL fragment (#...) is never sent to the server, so it was dropped.",
    });
  }
  if (hasCredentials) {
    secrets.urlCredentials = true;
    warnings.push(
      "The URL contains a username and password; Canary's checks cannot send URL credentials, so this monitor may show as down.",
    );
    gaps.push("URL credentials are not imported.");
  }
  if (hasQuery) {
    secrets.urlQuery = true;
    if (!includeSecrets) {
      const stripped = new URL(requestUrl.href);
      stripped.search = "";
      changes.push({
        field: "url",
        from: "URL with query parameters",
        to: stripped.href,
        reason:
          "Query parameter values are treated as secrets and were left out because secrets were not opted in; the monitor will check the URL without them.",
      });
      requestUrl.search = "";
    }
  }

  // The API checks the length of the URL it receives, which is percent-encoded.
  if (requestUrl.href.length > MAX_URL_LENGTH) {
    return skip(`URL is longer than Canary's ${MAX_URL_LENGTH}-character limit once percent-encoded.`, name);
  }

  if (typeof raw.method !== "string" || raw.method.trim().length === 0) {
    if (raw.method !== null && raw.method !== undefined) {
      return skip("HTTP method could not be read.", name);
    }
  }
  let method = typeof raw.method === "string" ? raw.method.trim().toUpperCase() : "GET";
  if (method.length === 0) method = "GET";
  if (method !== "GET" && method !== "HEAD") {
    changes.push({
      field: "method",
      from: method,
      to: "GET",
      reason: `Canary pull checks support only GET and HEAD; method ${method} is not supported.`,
    });
    method = "GET";
  }
  if (keyword !== null && method === "HEAD") {
    return skip("Keyword checks cannot use HEAD; use GET in Uptime Kuma.", name);
  }
  if (json !== null && method === "HEAD") return skip("JSON checks cannot use HEAD; use GET in Uptime Kuma.", name);

  const statusCodes = readAcceptedStatusCodes(raw.acceptedStatusCodesRaw);
  if (!statusCodes.ok) {
    return skip(`Monitor was skipped because its ${statusCodes.reason}.`, name);
  }
  const rawStatusText =
    typeof raw.acceptedStatusCodesRaw === "string" ? raw.acceptedStatusCodesRaw : JSON.stringify(statusCodes.list);
  const expectedStatus = mapExpectedStatus(statusCodes.list, rawStatusText, changes);

  // Backups from before 1.23 have no timeout; like Uptime Kuma, use 80% of the interval.
  let timeout = 0;
  if (raw.timeout !== null && raw.timeout !== undefined) {
    if (typeof raw.timeout !== "number" || !Number.isFinite(raw.timeout) || raw.timeout < 0) {
      return skip("Timeout could not be read.", name);
    }
    timeout = raw.timeout;
  }
  // Uptime Kuma's default is 10 redirects; a v1 backup can omit the field.
  let maxRedirects = 10;
  if (raw.maxRedirects !== null && raw.maxRedirects !== undefined) {
    if (typeof raw.maxRedirects !== "number" || !Number.isInteger(raw.maxRedirects) || raw.maxRedirects < 0) {
      return skip("maxredirects could not be read.", name);
    }
    maxRedirects = raw.maxRedirects;
  }
  const followRedirects = maxRedirects > 0;
  if (maxRedirects > 0 && maxRedirects !== limits.maxRedirects) {
    gaps.push(`maxredirects ${maxRedirects} is not imported; Canary follows at most ${limits.maxRedirects} redirect hops.`);
  }
  const ignoreTls = lenientBoolean(raw.ignoreTls);
  if (ignoreTls === true && limits.target === "node") {
    warnings.push(
      "This monitor ignores TLS certificate errors in Uptime Kuma (ignore_tls); it is imported with ignore_tls, so Canary does not verify its certificate either.",
    );
  } else if (ignoreTls === true) {
    warnings.push(
      `This monitor ignores TLS certificate errors in Uptime Kuma (ignore_tls); Canary cannot skip certificate verification on ${limits.targetLabel}, so a self-signed or invalid certificate will show as down. Only the Docker/Node target can import it with ignore_tls. The plan marks it with ignoreTls.`,
    );
  } else if (ignoreTls === null && raw.ignoreTls !== null && raw.ignoreTls !== undefined) {
    return skip("ignore_tls could not be read.", name);
  }
  if (!limits.allowPrivateTargets && isPrivateHost(parsedUrl.hostname)) {
    warnings.push(`Target host "${parsedUrl.hostname}" is a private or local address; Cloudflare cannot reach it.`);
  }

  const filled = (value: unknown): boolean => typeof value === "string" && value.length > 0;
  secrets.basicAuth = filled(raw.basicAuthUser) || filled(raw.basicAuthPass);
  secrets.oauthClientSecret = filled(raw.oauthClientSecret);
  secrets.clientCertificate = filled(raw.tlsCert) || filled(raw.tlsKey);
  let requestHeaders: Record<string, unknown> = {};
  if (raw.headers !== null && raw.headers !== undefined) {
    if (typeof raw.headers !== "string") {
      return skip("Request headers could not be read.", name);
    }
    const trimmed = raw.headers.trim();
    if (trimmed.length > 0) {
      let parsedHeaders: unknown;
      try {
        parsedHeaders = JSON.parse(trimmed);
      } catch {
        return skip("Request headers are not valid JSON.", name);
      }
      // Uptime Kuma sends nothing for null, a number or an empty list.
      if (typeof parsedHeaders === "string" || (Array.isArray(parsedHeaders) && parsedHeaders.length > 0)) {
        return skip("Request headers are not a list of names and values.", name);
      }
      if (isRecord(parsedHeaders) && Object.keys(parsedHeaders).length > 0) {
        secrets.headers = true;
        requestHeaders = parsedHeaders;
      }
    }
  }
  // Docker/Node warns by itself for every https monitor that verifies certificates.
  reportHttpDroppedSettings(raw, gaps, limits.target === "node" && parsedUrl.protocol === "https:" && ignoreTls !== true);
  const draft: CreateMonitorRequest = {
    name,
    type: "pull",
    interval_seconds: interval,
    grace_seconds: 0,
    url: requestUrl.href,
    method,
    expected_status: expectedStatus,
    timeout_ms: effectiveTimeoutMs(timeout, raw.interval, limits, changes),
    follow_redirects: followRedirects,
  };
  applyFailedChecks(raw, draft, changes, gaps);
  if (keyword !== null) draft.keyword = keyword;
  if (keyword !== null && lenientBoolean(raw.invertKeyword) === true) draft.keyword_inverted = true;
  // Plain words are the same in both; anything else can be written another way in JSON.
  if (keyword !== null && !/^[\w.-]+( [\w.-]+)*$/.test(keyword)) {
    warnings.push("Keyword: Uptime Kuma searches a JSON answer without the spaces between its parts and with \\ codes such as \\u00e9 read; Canary searches it as sent. Check that this text appears that way in the answer.");
  }
  if (json !== null) {
    draft.json_path = json.path;
    draft.json_value = json.value;
    warnings.push("JSON path: Uptime Kuma also looks inside lists by itself; Canary needs the item's number, as in items.0.name, and shows down without it. A number where the answer has no list shows as down too.");
  }
  if (ignoreTls === true && limits.target === "node") draft.ignore_tls = true;
  applyLoginAndHeaders(raw, requestHeaders, hasCredentials, includeSecrets, draft, gaps, warnings);
  applyNotifications(raw, snapshot, includeSecrets, limits.allowPrivateTargets, draft, changes, gaps, secrets, warnings);
  return finish("create", name, sourceType, null, draft);
}

function suggestPairs(monitors: MonitorPreview[], warnings: string[]): PairSuggestion[] {
  const mains = new Map<string, MonitorPreview[]>();
  const healths = new Map<string, MonitorPreview[]>();
  for (const monitor of monitors) {
    if (monitor.action !== "create" || monitor.draft?.type !== "push") continue;
    const lower = monitor.name.trim().toLowerCase();
    if (lower.endsWith(SUPPORTED_PUSH_SUFFIX)) {
      const base = lower.slice(0, -SUPPORTED_PUSH_SUFFIX.length).trim();
      if (base.length === 0) continue;
      const list = healths.get(base);
      if (list === undefined) healths.set(base, [monitor]);
      else list.push(monitor);
    } else {
      const list = mains.get(lower);
      if (list === undefined) mains.set(lower, [monitor]);
      else list.push(monitor);
    }
  }

  const suggestions: PairSuggestion[] = [];
  for (const [key, healthList] of healths) {
    const mainList = mains.get(key);
    if (mainList === undefined) continue;
    if (mainList.length !== 1 || healthList.length !== 1) {
      warnings.push(
        `Multiple push monitors match "${key}" and its "Health" suffix; no pair was suggested. Confirm names before merging.`,
      );
      continue;
    }
    const main = mainList[0] as MonitorPreview;
    const health = healthList[0] as MonitorPreview;
    const id = `pair-${main.sourceId}-${health.sourceId}`;
    // The suggested TTL follows the cadence the sender actually keeps: the
    // Uptime Kuma interval, even when Canary's minimum raised the imported one.
    const intervalChange = health.changes.find((change) => change.field === "interval_seconds");
    const healthInterval =
      intervalChange !== undefined && typeof intervalChange.from === "number"
        ? intervalChange.from
        : (health.draft?.interval_seconds ?? 60);
    const kumaAlert = health.kumaAlertAfterSeconds ?? healthInterval;
    const ttl = Math.max(healthInterval * 2, kumaAlert);
    const ttlBasis =
      ttl === healthInterval * 2
        ? `twice this monitor's Uptime Kuma interval of ${healthInterval} s`
        : `its Uptime Kuma interval of ${healthInterval} s plus its retries`;
    const timing =
      ttl === kumaAlert
        ? `Canary marks the joined monitor degraded about ${ttl} s after the last health push, about when Uptime Kuma alerts`
        : `Canary marks the joined monitor degraded about ${ttl} s after the last health push; Uptime Kuma alerts after about ${kumaAlert} s, so Canary is ${ttl - kumaAlert} s later`;
    const check = `check=${encodeURIComponent(DEFAULT_SUBCHECK_NAME)}`;
    const howToPush =
      `push to the token of "${main.name}", always with ${check}: ` +
      `${check}&status=up&ttl=${ttl} when healthy, and ${check}&status=degraded&ttl=${ttl} (add msg= for the reason) ` +
      `where it used to push status=down to its old token. ` +
      `Both pushes need ${check}: a push without it reports "${main.name}" itself, so status=degraded alone is cleared ` +
      `by the main sender's next push, and an up push alone can hide a dead main sender; and a push without status ` +
      `counts as up. The ttl is required: a sub-check without one never expires. ${ttl} s is ${ttlBasis}; ${timing}`;
    const senderChange = health.paused
      ? `"${health.name}" (Uptime Kuma monitor ${health.sourceId}) is paused in Uptime Kuma, so no active sub-check is ` +
        `suggested for it. If you resume its sender later, it must ${howToPush}.`
      : `Sender for "${health.name}" (Uptime Kuma monitor ${health.sourceId}) must ${howToPush}.`;
    const pausedMainNote = main.paused
      ? ` "${main.name}" is paused in Uptime Kuma, so the joined monitor is paused too and nothing is checked until you resume it.`
      : "";
    suggestions.push({
      id,
      mainSourceId: main.sourceId,
      mainName: main.name,
      healthSourceId: health.sourceId,
      healthName: health.name,
      subCheckName: DEFAULT_SUBCHECK_NAME,
      subCheckTtlSeconds: ttl,
      healthKumaAlertAfterSeconds: kumaAlert,
      healthPaused: health.paused,
      senderChange: senderChange + pausedMainNote,
    });
    main.pairId = id;
    main.pairRole = "main";
    health.pairId = id;
    health.pairRole = "health";
  }
  return suggestions;
}

/**
 * Warn when the monitors that will run exceed the Cloudflare budget. Paused
 * monitors do not run (the plan pauses them right after creating them), and
 * the Health half of a joined pair is not created. The weight and rate come
 * from the API's own budget code (src/budget.ts).
 */
function budgetWarnings(
  running: readonly CreateMonitorRequest[],
  limits: TargetImportLimits,
  scope: string,
): string[] {
  if (limits.maxPullPerMinute === null || limits.maxTotalPerMinute === null) return [];
  const budgets = running.map((body) => ({
    type: body.type,
    interval_seconds: body.interval_seconds,
    paused: false,
    follow_redirects: body.follow_redirects,
    keyword: body.keyword ?? body.json_path ?? null,
  }));
  const pull = budgetRate(budgets, "pull");
  const total = budgetRate(budgets, "total");
  const keyword = budgetRate(budgets, "keyword");
  const warnings: string[] = [];
  if (pull.numerator > BigInt(limits.maxPullPerMinute) * pull.denominator) {
    warnings.push(
      `${scope} would run ${shortBudgetRate(Number(pull.numerator) / Number(pull.denominator))} pull checks a minute on Cloudflare; the budget is ${limits.maxPullPerMinute} and the API refuses configurations over it.`,
    );
  }
  if (total.numerator > BigInt(limits.maxTotalPerMinute) * total.denominator) {
    warnings.push(
      `${scope} would need ${shortBudgetRate(Number(total.numerator) / Number(total.denominator))} results a minute on Cloudflare (pull and push); the budget is ${limits.maxTotalPerMinute} and the API refuses configurations over it.`,
    );
  }
  if (limits.maxKeywordPerMinute !== null && keyword.numerator > BigInt(limits.maxKeywordPerMinute) * keyword.denominator) {
    warnings.push(
      `${scope} would run ${shortBudgetRate(Number(keyword.numerator) / Number(keyword.denominator))} keyword checks a minute on Cloudflare; the budget is ${limits.maxKeywordPerMinute} and the API refuses configurations over it.`,
    );
  }
  return warnings;
}

function runningInPreview(monitors: readonly MonitorPreview[]): CreateMonitorRequest[] {
  return monitors
    .filter((monitor) => monitor.action === "create" && monitor.draft !== null && !monitor.paused)
    .filter((monitor) => monitor.pairRole !== "health")
    .map((monitor) => monitor.draft as CreateMonitorRequest);
}

export function buildPreview(snapshot: RawSnapshot, options: KumaImportOptions): KumaPreview {
  const limits = importLimitsFor(options.target);
  const includeSecrets = options.includeSecrets === true;
  const warnings: string[] = ["Monitor history is not imported."];
  const gaps: string[] = [];
  if (snapshot.groupNames.length > 0) {
    gaps.push(`Status-page groups are not imported: ${snapshot.groupNames.join(", ")}; Canary monitor groups are set on each monitor's edit page.`);
  }
  const monitors = snapshot.monitors.map((raw) => buildMonitorPreview(raw, snapshot, options, limits));
  const pairSuggestions = suggestPairs(monitors, warnings);
  // Assumes the suggested pairs are joined; buildCreateRequests checks the
  // confirmed plan exactly.
  warnings.push(...budgetWarnings(runningInPreview(monitors), limits, "This import, with the suggested pairs joined,"));
  if (monitors.some((monitor) => monitor.action === "create" && monitor.draft?.type === "pull")) {
    warnings.push("URL paths are imported as written; if a path contains a token, it is sent with the monitor.");
  }
  const create = monitors.filter((monitor) => monitor.action === "create").length;
  return {
    sourceFormat: snapshot.sourceFormat,
    target: options.target,
    includeSecrets,
    monitors,
    pairSuggestions,
    warnings,
    gaps,
    summary: {
      total: monitors.length,
      create,
      skip: monitors.length - create,
      pairs: pairSuggestions.length,
    },
  };
}

export function buildCreateRequests(preview: KumaPreview, options: BuildRequestOptions = {}): ImportPlan {
  const confirmed = new Set<string>();
  const suggestions = new Map(preview.pairSuggestions.map((pair) => [pair.id, pair]));
  if (options.joinPairs === true) {
    for (const pair of preview.pairSuggestions) confirmed.add(pair.id);
  } else if (Array.isArray(options.joinPairs)) {
    for (const id of options.joinPairs) {
      if (!suggestions.has(id)) {
        throw new KumaImportError("invalid_options", `Unknown pair id "${id}".`);
      }
      confirmed.add(id);
    }
  }

  const requests: PlannedRequest[] = [];
  const skipped: ImportPlan["skipped"] = [];
  const monitorsBySourceId = new Map(preview.monitors.map((monitor) => [monitor.sourceId, monitor]));
  const joinedPairs: JoinedPairSummary[] = [];
  const joinedSummary = new Map<string, JoinedPairSummary>();
  const joinedBodies = new Map<string, CreateMonitorRequest>();

  for (const pair of preview.pairSuggestions) {
    if (!confirmed.has(pair.id)) continue;
    const main = monitorsBySourceId.get(pair.mainSourceId);
    const health = monitorsBySourceId.get(pair.healthSourceId);
    if (main === undefined || health === undefined || main.draft === null || health.draft === null) {
      throw new KumaImportError("invalid_value", `Pair "${pair.id}" is incomplete in the preview.`);
    }
    const body: CreateMonitorRequest = { ...main.draft };
    let notificationAction: string | null = null;
    if (body.notify_type === undefined && health.draft.notify_type !== undefined) {
      copyNotificationFields(body, health.draft);
      notificationAction = `Notification kept from "${health.name}".`;
    } else if (body.notify_type !== undefined && health.draft.notify_type !== undefined) {
      notificationAction = `Notification from "${health.name}" was dropped; Canary supports one notification per monitor.`;
    }
    const pausedFrom: JoinedPairSummary["pausedFrom"] =
      main.paused && health.paused ? "both" : main.paused ? "main" : health.paused ? "health" : null;
    // The Health half is not created, so its own "created and paused" line does not apply.
    const droppedFromHealth = health.gaps.filter((gap) => !gap.startsWith("This monitor is paused in Uptime Kuma."));
    if (health.draft.push_token !== undefined) {
      droppedFromHealth.push(
        `The push token cannot be kept on the joined monitor: "${health.name}"'s sender must push to "${main.name}"'s token with check=${pair.subCheckName} (see the sender change).`,
      );
    }
    if (health.draft.remind_hours !== undefined && main.draft.notify_type !== undefined) {
      droppedFromHealth.push("The reminders of the Health monitor are not used on the joined monitor; they go with its alert channel.");
    }
    const healthGrace = health.draft.grace_seconds;
    if (healthGrace > 0) {
      droppedFromHealth.unshift(
        `The grace period of ${healthGrace} s from "${health.name}"'s retries is not kept on the joined monitor; the suggested ttl=${pair.subCheckTtlSeconds} covers it.`,
      );
    }
    if (health.paused) {
      droppedFromHealth.unshift(
        `Health half paused: the joined monitor follows "${main.name}" and is ${main.paused ? "paused" : "not paused"}.`,
      );
    }
    const summary: JoinedPairSummary = {
      ...pair,
      senderAction: pair.senderChange,
      notificationAction,
      pausedFrom,
      droppedFromHealth,
    };
    joinedPairs.push(summary);
    joinedSummary.set(pair.id, summary);
    joinedBodies.set(pair.id, body);
  }

  for (const monitor of preview.monitors) {
    if (monitor.action === "skip") {
      skipped.push({
        sourceId: monitor.sourceId,
        name: monitor.name,
        reason: monitor.skipReason ?? "Skipped.",
      });
      continue;
    }
    if (monitor.pairId !== null && monitor.pairRole === "health" && confirmed.has(monitor.pairId)) {
      continue;
    }
    if (monitor.draft === null) {
      throw new KumaImportError("invalid_value", `Monitor "${monitor.name}" has no request body in the preview.`);
    }
    const body: CreateMonitorRequest = { ...monitor.draft };
    if (monitor.pairId !== null && monitor.pairRole === "main" && confirmed.has(monitor.pairId)) {
      const summary = joinedSummary.get(monitor.pairId);
      const suggestion = suggestions.get(monitor.pairId);
      const health = suggestion === undefined ? undefined : monitorsBySourceId.get(suggestion.healthSourceId);
      if (summary === undefined || health === undefined) {
        throw new KumaImportError("invalid_value", `Pair "${monitor.pairId}" is incomplete in the preview.`);
      }
      const joinedBody = joinedBodies.get(monitor.pairId) ?? body;
      requests.push({
        sourceIds: [monitor.sourceId, health.sourceId],
        body: { ...joinedBody },
        joinedPair: summary,
        paused: monitor.paused,
        ignoreTls: monitor.ignoreTls,
      });
      continue;
    }
    requests.push({
      sourceIds: [monitor.sourceId],
      body,
      joinedPair: null,
      paused: monitor.paused,
      ignoreTls: monitor.ignoreTls,
    });
  }

  // Paused monitors first: each is created and paused before the active ones
  // fill the budget, because the API counts a monitor as active until paused.
  const ordered = [...requests.filter((request) => request.paused), ...requests.filter((request) => !request.paused)];
  requests.length = 0;
  requests.push(...ordered);
  const limits = importLimitsFor(preview.target);
  const running = requests.filter((request) => !request.paused).map((request) => request.body);
  return {
    requests,
    joinedPairs,
    skipped,
    warnings: [
      ...preview.warnings.filter((warning) => !warning.startsWith("This import, with the suggested pairs joined,")),
      ...budgetWarnings(running, limits, "This plan"),
    ],
    gaps: preview.gaps,
  };
}
