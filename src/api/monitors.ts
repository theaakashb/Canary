// Monitor validation, persistence and admin representation.

import type { DbAdapter, DbStatement } from "../db/types.ts";
import {
  planOperation,
  writeStatements,
  type EngineContext,
  type MonitorRecord,
  type MonitorType,
  type ResultEntry,
  type SubCheck,
} from "../state/engine.ts";
import {
  MAX_GRACE_SECONDS,
  MAX_INTERVAL_SECONDS,
  checkCheckBudget,
  type BudgetMonitor,
  type TargetLimits,
} from "./limits.ts";
import { bytesToBase64Url } from "./auth.ts";
import { hideFromPublicSnapshotStatement } from "./public-snapshot.ts";
import { bindToken, checkMail, isDiscordWebhook, isSlackWebhook, mailUrl, parseMailUrl, tokenFor, type MailSettings } from "../alerts/address.ts";
import { channelOf, destinationOf, type Channel } from "../alerts/channels.ts";
import type { StoredFallback } from "../alerts/fallback.ts";
import { clearSentStateStatement } from "../alerts/status.ts";
import { KEYWORD_MAX_LENGTH, hasBodyCheck, jsonPathProblem } from "../scheduler/keyword.ts";
import { DEFAULT_FAILURES_FOR_DOWN, MAX_FAILURES_FOR_DOWN } from "../scheduler/limits.ts";
import { parseLogin, parseRequestHeaders, savedHeaders } from "../scheduler/request-headers.ts";
import { checkPortTarget, checkTarget, isPortUrl } from "../scheduler/target.ts";
import {
  PUSH_TOKEN_MAX_LENGTH,
  PUSH_TOKEN_MIN_LENGTH,
  isValidPushToken,
} from "../push-token.ts";

const NAME_MAX_LENGTH = 200;
/** Characters in a group name, after its spaces are tidied. */
export const GROUP_MAX_LENGTH = 64;
const URL_MAX_LENGTH = 2048;
const CHAT_ID_MAX_LENGTH = 128;
const SECRET_MAX_LENGTH = 512;
/** An email channel's fields, in the order of `MailSettings`. The password is a token like ntfy's. */
export const MAIL_FIELDS = ["notify_email_host", "notify_email_port", "notify_email_user", "notify_email_from", "notify_email_to"] as const;
const NO_MAIL_SETTINGS: MailSettings = { host: "", port: 0, user: "", from: "", to: "" };
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

const CREATE_FIELDS = new Set([
  "name",
  "type",
  "interval_seconds",
  "grace_seconds",
  "url",
  "method",
  "expected_status",
  "timeout_ms",
  "latency_threshold_ms",
  "follow_redirects",
  "ignore_tls",
  "basic_auth",
  "request_headers",
  "keyword",
  "keyword_inverted",
  "json_path",
  "json_value",
  "failures_for_down",
  "on_public_page",
  "push_limit_per_hour",
  "notify_type",
  "notify_webhook_url",
  "notify_telegram_bot_token",
  "notify_telegram_chat_id",
  "notify_telegram_thread_id",
  "notify_telegram_silent",
  "notify_ntfy_token",
  "notify_gotify_token",
  ...MAIL_FIELDS,
  "notify_email_password",
  "remind_hours",
  "push_token",
  "group",
]);
// `push_token` is create-only: an update cannot change it.
const UPDATE_FIELDS = new Set([...CREATE_FIELDS].filter((field) => field !== "push_token").concat("paused", "secrets_url", "secrets_server_mark"));

/** The configurable columns of a monitor, normalised for SQL. */
export interface MonitorConfig {
  name: string;
  type: MonitorType;
  interval_seconds: number;
  grace_seconds: number;
  url: string | null;
  method: string;
  expected_status: number | null;
  timeout_ms: number;
  latency_threshold_ms: number | null;
  follow_redirects: number;
  ignore_tls: number;
  /** Secrets, each stored with the origin it belongs to (see scheduler/request-headers.ts). */
  basic_auth: string | null;
  request_headers: string | null;
  /** Exact, case-sensitive text that must appear in the body; null means none. */
  keyword: string | null;
  keyword_inverted: number;
  json_path: string | null;
  json_value: string | null;
  failures_for_down: number;
  /** 0 hides the monitor from the public status page and its badge. */
  on_public_page: number;
  /** Null means no group. */
  group_name: string | null;
  notify_type: "telegram" | "webhook" | null;
  notify_service: MonitorRecord["notify_service"];
  /** The ntfy or Gotify token or the email password, bound to its server (`bindToken`). */
  notify_ntfy_token: string | null;
  notify_webhook_url: string | null;
  notify_telegram_bot_token: string | null;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: number;
  /** Hours between reminders while the monitor stays down; null means none. */
  remind_hours: number | null;
  push_limit_per_hour: number;
}

/** The configuration of a monitor being created, including an optional token. */
export interface MonitorCreateConfig extends MonitorConfig {
  /** A caller-supplied push token; null means generate one. */
  push_token: string | null;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

export function fail(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkUnknownFields(
  body: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) return `unknown field: ${key}`;
  }
  return null;
}

export function parseName(value: unknown): ParseResult<string> {
  if (typeof value !== "string") return fail("name must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0) return fail("name must not be empty");
  if (trimmed.length > NAME_MAX_LENGTH) return fail(`name must be at most ${NAME_MAX_LENGTH} characters`);
  return { ok: true, value: trimmed };
}

function parseInterval(value: unknown, limits: TargetLimits): ParseResult<number> {
  if (!Number.isSafeInteger(value)) return fail("interval_seconds must be an integer");
  const seconds = value as number;
  if (seconds < limits.minIntervalSeconds) {
    return fail(
      `interval_seconds must be at least ${limits.minIntervalSeconds} on ${
        limits.target === "cloudflare" ? "Cloudflare" : "Docker/Node"
      }`,
    );
  }
  if (seconds > MAX_INTERVAL_SECONDS) {
    return fail(`interval_seconds must be at most ${MAX_INTERVAL_SECONDS}`);
  }
  return { ok: true, value: seconds };
}

function parseGrace(value: unknown): ParseResult<number> {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    return fail("grace_seconds must be a non-negative integer");
  }
  if ((value as number) > MAX_GRACE_SECONDS) {
    return fail(`grace_seconds must be at most ${MAX_GRACE_SECONDS}`);
  }
  return { ok: true, value: value as number };
}

function parsePushLimit(value: unknown, limits: TargetLimits): ParseResult<number> {
  if (!Number.isSafeInteger(value)) return fail("push_limit_per_hour must be an integer");
  const limit = value as number;
  if (limit < 1 || limit > limits.maxPushLimitPerHour) {
    const why =
      limits.target === "cloudflare"
        ? " to stay within the daily D1 write quota"
        : "";
    return fail(
      `push_limit_per_hour must be between 1 and ${limits.maxPushLimitPerHour} on ${
        limits.target === "cloudflare" ? "Cloudflare" : "Docker/Node"
      }${why}`,
    );
  }
  return { ok: true, value: limit };
}

function parseUrlValue(value: unknown, label: string): ParseResult<string> {
  if (typeof value !== "string") return fail(`${label} must be a string or null`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return fail(`${label} must not be empty`);
  if (trimmed.length > URL_MAX_LENGTH) return fail(`${label} must be at most ${URL_MAX_LENGTH} characters`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return fail(`${label} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return fail(`${label} must use http or https`);
  }
  return { ok: true, value: trimmed };
}

function parseNullableUrl(value: unknown, label: string): ParseResult<string | null> {
  if (value === null) return { ok: true, value: null };
  return parseUrlValue(value, label);
}

/** The address a pull monitor checks: a web address, or `tcp://host:port` for a port check. */
function parseCheckUrl(value: unknown, limits: TargetLimits): ParseResult<string | null> {
  const text = typeof value === "string" ? value.trim() : null;
  if (!isPortUrl(text) || text.length > URL_MAX_LENGTH) return parseNullableUrl(value, "url");
  const target = checkPortTarget(text, limits.target === "node");
  return target.ok ? { ok: true, value: target.url } : fail(`url is refused: ${target.reason}`);
}

function parseSecret(value: unknown, label: string): ParseResult<string | null> {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return fail(`${label} must be a string or null`);
  if (value.length === 0) return fail(`${label} must not be empty`);
  if (value.length > SECRET_MAX_LENGTH) return fail(`${label} must be at most ${SECRET_MAX_LENGTH} characters`);
  return { ok: true, value };
}

function parseNullableId(value: unknown, label: string): ParseResult<string | null> {
  if (value === null) return { ok: true, value: null };
  if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== "string") return fail(`${label} must be a string, number or null`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return fail(`${label} must not be empty`);
  if (trimmed.length > CHAT_ID_MAX_LENGTH) return fail(`${label} must be at most ${CHAT_ID_MAX_LENGTH} characters`);
  return { ok: true, value: trimmed };
}

/** The checks of the content are in `checkMail`. Null and an empty text are the same. */
function parseMailText(value: unknown, label: string): ParseResult<string> {
  if (value === null) return { ok: true, value: "" };
  return typeof value === "string" ? { ok: true, value: value.trim() } : fail(`${label} must be a string or null`);
}

export const REMIND_HOURS: readonly unknown[] = [1, 3, 6, 12, 24];

function parseRemindHours(value: unknown): ParseResult<number | null> {
  if (value !== null && !REMIND_HOURS.includes(value)) return fail("remind_hours must be 1, 3, 6, 12, 24 or null");
  return { ok: true, value: value as number | null };
}

function parseBoolean(value: unknown, label: string): ParseResult<boolean> {
  if (typeof value !== "boolean") return fail(`${label} must be a boolean`);
  return { ok: true, value };
}

function parseMethod(value: unknown): ParseResult<string> {
  if (typeof value !== "string") return fail("method must be a string");
  const method = value.trim().toUpperCase();
  if (!ALLOWED_METHODS.has(method)) return fail("method is not supported");
  return { ok: true, value: method };
}

function parseExpectedStatus(value: unknown): ParseResult<number | null> {
  if (value === null) return { ok: true, value: null };
  if (!Number.isSafeInteger(value) || (value as number) < 100 || (value as number) > 599) {
    return fail("expected_status must be an HTTP status code between 100 and 599, or null");
  }
  return { ok: true, value: value as number };
}

function parseTimeout(value: unknown, limits: TargetLimits): ParseResult<number> {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > limits.maxTimeoutMs) {
    return fail(`timeout_ms must be an integer between 1 and ${limits.maxTimeoutMs}`);
  }
  return { ok: true, value: value as number };
}

function parseLatencyThreshold(value: unknown): ParseResult<number | null> {
  if (value === null) return { ok: true, value: null };
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    return fail("latency_threshold_ms must be a non-negative integer or null");
  }
  return { ok: true, value: value as number };
}

function parseFailuresForDown(value: unknown): ParseResult<number> {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_FAILURES_FOR_DOWN) {
    return fail(`failures_for_down must be an integer between 1 and ${MAX_FAILURES_FOR_DOWN}`);
  }
  return { ok: true, value: value as number };
}

/**
 * A keyword: exact, case-sensitive text that must appear in the response
 * body. Empty or null is no keyword. At most 200 Unicode characters, no
 * control characters, valid Unicode. Not trimmed: spaces are part of the text.
 */
export function parseKeyword(value: unknown, field = "keyword"): ParseResult<string | null> {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return fail(`${field} must be a string or null`);
  if (!value.isWellFormed()) return fail(`${field} must be valid Unicode text`);
  if (/\p{Cc}/u.test(value)) return fail(`${field} must not contain control characters`);
  if (value.length === 0) return { ok: true, value: null };
  if (Array.from(value).length > KEYWORD_MAX_LENGTH) {
    return fail(`${field} must be at most ${KEYWORD_MAX_LENGTH} characters`);
  }
  return { ok: true, value };
}

/** A dotted path into a JSON body, with the same text limits as a keyword. */
export function parseJsonPath(value: unknown): ParseResult<string | null> {
  const text = parseKeyword(value, "json_path");
  if (!text.ok || text.value === null) return text;
  const problem = jsonPathProblem(text.value);
  return problem === null ? text : fail(problem);
}

function parsePushToken(value: unknown): ParseResult<string> {
  if (typeof value !== "string") return fail("push_token must be a string");
  if (!isValidPushToken(value)) {
    return fail(
      `push_token must be ${PUSH_TOKEN_MIN_LENGTH} to ${PUSH_TOKEN_MAX_LENGTH} characters from letters, digits, '_' and '-'`,
    );
  }
  return { ok: true, value };
}

/**
 * A group name, or another short name: spaces trimmed, any run of white space made one space.
 * Empty, or null, is none. Control and format characters are refused.
 * The case of an existing group is applied later (`canonicalGroupName`).
 */
export function parseGroup(value: unknown, field = "group", max = GROUP_MAX_LENGTH): ParseResult<string | null> {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return fail(`${field} must be a string or null`);
  if (!value.isWellFormed()) return fail(`${field} must be valid Unicode text`);
  const tidy = value.normalize("NFC").replace(/\s+/gu, " ").trim();
  // The zero-width joiner is allowed, so emoji sequences that use it work.
  if (/\p{Cc}|(?!\u200D)\p{Cf}/u.test(tidy)) return fail(`${field} must not contain control or format characters`);
  if (tidy.length === 0) return { ok: true, value: null };
  if (tidy.replace(/[\s\u200D]/gu, "").length === 0) return fail(`${field} must contain a visible character`);
  if (Array.from(tidy).length > max) {
    return fail(`${field} must be at most ${max} characters`);
  }
  return { ok: true, value: tidy };
}

/**
 * The spelling of an existing group that matches `group` ignoring case, so
 * "web" joins "Web" rather than starting a second group; `group` itself when
 * no monitor outside `excludeIds` has it. Reads those monitors' groups (one row each).
 */
export async function canonicalGroupName(
  db: DbAdapter,
  group: string | null,
  excludeIds: readonly string[],
): Promise<string | null> {
  if (group === null) return null;
  const key = group.toLowerCase();
  const result = await db
    .prepare(
      "SELECT group_name FROM monitors WHERE group_name IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY created_at ASC, id ASC",
    )
    .bind(JSON.stringify(excludeIds))
    .all<{ group_name: string }>();
  return result.results.find((row) => row.group_name.toLowerCase() === key)?.group_name ?? group;
}

function parseNotifyType(value: unknown): ParseResult<Channel | null> {
  if (value === null || value === "telegram" || value === "webhook" || value === "discord" || value === "slack" || value === "ntfy" || value === "gotify" || value === "email") {
    return { ok: true, value };
  }
  return fail("notify_type must be 'telegram', 'webhook', 'discord', 'slack', 'ntfy', 'gotify', 'email' or null");
}

/** The first setting of a pull monitor that means nothing on a port check, or null. */
export function webOnlyField(config: {
  method: unknown;
  expected_status: unknown;
  follow_redirects?: unknown;
  ignore_tls?: unknown;
  keyword?: unknown;
  json_path?: unknown;
}): string | null {
  if (config.method !== "GET") return "method";
  if (config.expected_status !== null) return "expected_status";
  if (config.follow_redirects) return "follow_redirects";
  if (config.ignore_tls) return "ignore_tls";
  if (config.keyword) return "keyword";
  return config.json_path ? "json_path" : null;
}

function validateCrossFields(config: MonitorConfig): string | null {
  if (config.type === "push") {
    if (config.url !== null) return "url is only allowed for pull monitors";
    if (config.expected_status !== null) return "expected_status is only allowed for pull monitors";
    if (config.latency_threshold_ms !== null) {
      return "latency_threshold_ms is only allowed for pull monitors";
    }
    if (config.follow_redirects !== 0) return "follow_redirects is only allowed for pull monitors";
    if (config.ignore_tls !== 0) return "ignore_tls is only allowed for pull monitors";
    if (config.keyword !== null) return "keyword is only allowed for pull monitors";
    if (config.json_path !== null || config.json_value !== null) return "json_path is only allowed for pull monitors";
    if (config.method !== "GET") return "method is only configurable for pull monitors";
    if (config.failures_for_down !== DEFAULT_FAILURES_FOR_DOWN) return "failures_for_down is only allowed for pull monitors";
  } else if (config.url === null) {
    return "pull monitors need a url";
  } else if (isPortUrl(config.url)) {
    const unused = webOnlyField(config);
    if (unused !== null) return `${unused} is only for web checks, not for a port check`;
  }
  if (config.keyword === null && config.keyword_inverted !== 0) return "keyword_inverted needs a keyword";
  if ((config.json_path === null) !== (config.json_value === null)) return "json_path and json_value go together";
  if (config.keyword !== null && config.json_path !== null) return "json_path cannot be used together with a keyword";
  if (config.notify_type === "telegram") {
    if (config.notify_telegram_bot_token === null) {
      return "notify_telegram_bot_token is required when notify_type is telegram";
    }
    if (config.notify_telegram_chat_id === null) {
      return "notify_telegram_chat_id is required when notify_type is telegram";
    }
  } else if (config.notify_type === "webhook") {
    if (config.notify_webhook_url === null) {
      return `notify_webhook_url is required when notify_type is ${channelOf(config)}`;
    }
  }
  return null;
}

/**
 * Why `ignore_tls` is refused on Cloudflare: a Worker's outbound requests to
 * hosts outside its zone always use Full (strict) TLS, with no per-request way
 * to skip certificate verification.
 */
export const IGNORE_TLS_CLOUDFLARE_MESSAGE =
  "ignore_tls is not available on Cloudflare: Workers always verify the certificates of outbound requests. Run the Docker/Node target to check a host with a self-signed certificate";

function applyFields(
  base: MonitorConfig,
  body: Record<string, unknown>,
  limits: TargetLimits,
): ParseResult<MonitorConfig> {
  const config: MonitorConfig = { ...base };
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(body, key);
  const apply = <T>(key: string, parse: (value: unknown) => ParseResult<T>, set: (value: T) => void): string | null => {
    if (!has(key)) return null;
    const result = parse(body[key]);
    if (!result.ok) return result.message;
    set(result.value);
    return null;
  };

  const tokens: { ntfy?: string | null; gotify?: string | null; email?: string | null } = {};
  const mail: Partial<MailSettings> = {};
  const errors: (string | null)[] = [
    apply("name", parseName, (value) => (config.name = value)),
    apply("type", (value) => {
      if (value !== "push" && value !== "pull") return fail("type must be 'push' or 'pull'");
      return { ok: true, value: value as MonitorType };
    }, (value) => (config.type = value)),
    apply("interval_seconds", (value) => parseInterval(value, limits), (value) => (config.interval_seconds = value)),
    apply("grace_seconds", parseGrace, (value) => (config.grace_seconds = value)),
    apply("url", (value) => parseCheckUrl(value, limits), (value) => (config.url = value)),
    apply("method", parseMethod, (value) => (config.method = value)),
    apply("expected_status", parseExpectedStatus, (value) => (config.expected_status = value)),
    apply("timeout_ms", (value) => parseTimeout(value, limits), (value) => (config.timeout_ms = value)),
    apply("latency_threshold_ms", parseLatencyThreshold, (value) => (config.latency_threshold_ms = value)),
    apply("follow_redirects", (value) => parseBoolean(value, "follow_redirects"), (value) => (config.follow_redirects = value ? 1 : 0)),
    apply("ignore_tls", (value) => parseBoolean(value, "ignore_tls"), (value) => (config.ignore_tls = value ? 1 : 0)),
    apply("keyword", (value) => parseKeyword(value), (value) => (config.keyword = value)),
    apply("keyword_inverted", (value) => parseBoolean(value, "keyword_inverted"), (value) => (config.keyword_inverted = value ? 1 : 0)),
    apply("json_path", parseJsonPath, (value) => (config.json_path = value)),
    apply("json_value", (value) => parseKeyword(value, "json_value"), (value) => (config.json_value = value)),
    apply("failures_for_down", parseFailuresForDown, (value) => (config.failures_for_down = value)),
    apply("on_public_page", (value) => parseBoolean(value, "on_public_page"), (value) => (config.on_public_page = value ? 1 : 0)),
    apply("group", (value) => parseGroup(value), (value) => (config.group_name = value)),
    apply("push_limit_per_hour", (value) => parsePushLimit(value, limits), (value) => (config.push_limit_per_hour = value)),
    apply("notify_type", parseNotifyType, (value) => {
      config.notify_service = value === "telegram" || value === "webhook" ? null : value;
      config.notify_type = config.notify_service === null ? (value as "telegram" | "webhook" | null) : "webhook";
    }),
    apply("notify_ntfy_token", (value) => parseSecret(value, "notify_ntfy_token"), (value) => (tokens.ntfy = value)),
    apply("notify_gotify_token", (value) => parseSecret(value, "notify_gotify_token"), (value) => (tokens.gotify = value)),
    apply("notify_email_password", (value) => parseSecret(value, "notify_email_password"), (value) => (tokens.email = value)),
    apply("notify_email_host", (value) => parseMailText(value, "notify_email_host"), (value) => (mail.host = value)),
    apply("notify_email_port", (value) => (typeof value === "number" ? { ok: true, value } : fail("notify_email_port must be a number")), (value) => (mail.port = value)),
    apply("notify_email_user", (value) => parseMailText(value, "notify_email_user"), (value) => (mail.user = value)),
    apply("notify_email_from", (value) => parseMailText(value, "notify_email_from"), (value) => (mail.from = value)),
    apply("notify_email_to", (value) => parseMailText(value, "notify_email_to"), (value) => (mail.to = value)),
    apply("notify_webhook_url", (value) => parseNullableUrl(value, "notify_webhook_url"), (value) => (config.notify_webhook_url = value)),
    apply("notify_telegram_bot_token", (value) => parseSecret(value, "notify_telegram_bot_token"), (value) => (config.notify_telegram_bot_token = value)),
    apply("notify_telegram_chat_id", (value) => parseNullableId(value, "notify_telegram_chat_id"), (value) => (config.notify_telegram_chat_id = value)),
    apply("notify_telegram_thread_id", (value) => parseNullableId(value, "notify_telegram_thread_id"), (value) => (config.notify_telegram_thread_id = value)),
    apply("notify_telegram_silent", (value) => parseBoolean(value, "notify_telegram_silent"), (value) => (config.notify_telegram_silent = value ? 1 : 0)),
    apply("remind_hours", parseRemindHours, (value) => (config.remind_hours = value)),
  ];
  const firstError = errors.find((error) => error !== null);
  if (firstError !== undefined && firstError !== null) return fail(firstError);

  // Clearing a configured notification type removes its stored settings and secrets.
  if (has("notify_type") && body.notify_type === null && base.notify_type !== null) {
    config.notify_webhook_url = null;
    config.notify_telegram_bot_token = null;
    config.notify_telegram_chat_id = null;
    config.notify_telegram_thread_id = null;
    config.notify_telegram_silent = 0;
  }

  // Nothing can be sent without a channel, so turning alerts off turns this off.
  if (config.notify_type === null) {
    if (has("remind_hours") && config.remind_hours !== null) return fail("remind_hours needs a notify_type");
    config.remind_hours = null;
  }

  // Removing the keyword removes its switch with it.
  if (config.keyword === null && !has("keyword_inverted")) config.keyword_inverted = 0;
  // A Discord, Slack, ntfy, Gotify or email address is only ever used as that: moving to or
  // from one needs a new one. A saved token never follows to another server or service.
  const was = channelOf(base);
  const now = channelOf(config);
  if (was !== now && (base.notify_service !== null || config.notify_service !== null) && !has("notify_webhook_url")) config.notify_webhook_url = null;
  for (const service of ["ntfy", "gotify", "email"] as const) {
    if (tokens[service] && now !== service) return fail(`notify_${service}_${service === "email" ? "password" : "token"} is only for notify_type ${service}`);
  }
  if (now === "email") {
    if (has("notify_webhook_url")) return fail("notify_webhook_url is not for notify_type email, which has its own fields");
    if (was !== now || Object.keys(mail).length > 0) {
      const saved = was === now ? parseMailUrl(base.notify_webhook_url) : null;
      const checked = checkMail({ ...(saved ?? NO_MAIL_SETTINGS), ...mail }, limits.target === "node");
      if (!checked.ok) return fail(`notify_email_${checked.field} ${checked.reason}`);
      config.notify_webhook_url = mailUrl(checked.mail);
      if (checked.mail.user === "") config.notify_ntfy_token = null;
    }
    if (tokens.email && parseMailUrl(config.notify_webhook_url)?.user === "") return fail("notify_email_user is required with notify_email_password");
  } else if (Object.keys(mail).length > 0) return fail(`${MAIL_FIELDS.find(has)} is only for notify_type email`);
  const url = config.notify_webhook_url;
  const token = now === "ntfy" || now === "gotify" || now === "email" ? tokens[now] : null;
  if (token !== undefined) config.notify_ntfy_token = token === null || url === null ? null : bindToken(url, token);
  if (was !== now && !token) config.notify_ntfy_token = null;
  if (tokenFor(url, config.notify_ntfy_token) === null) config.notify_ntfy_token = null;

  const crossError = validateCrossFields(config);
  if (crossError !== null) return fail(crossError);
  const secretError = applyRequestSecrets(config, body);
  if (secretError !== null) return fail(secretError);
  // A HEAD answer has no body to check. Refused when any of these fields is
  // part of the request (or on create), not on a rename of a row that already
  // held both.
  if (config.method === "HEAD" && (has("keyword") || has("json_path") || has("method") || (has("keyword_inverted") && config.keyword_inverted === 1))) {
    if (config.keyword !== null) return fail("keyword cannot be checked with method HEAD; use GET or clear the keyword");
    if (config.json_path !== null) return fail("json_path cannot be checked with method HEAD; use GET or clear the JSON check");
  }
  // Only a request that turns it on is refused, so a row that already has it
  // (moved from Docker/Node) can still be renamed, paused or switched off.
  if (has("ignore_tls") && body.ignore_tls === true && limits.target === "cloudflare") {
    return fail(IGNORE_TLS_CLOUDFLARE_MESSAGE);
  }
  if (Object.keys(body).some((key) => key.startsWith("notify_"))) {
    const channelError = channelSettingsError(config, limits);
    if (channelError !== null) return fail(channelError);
  }
  return { ok: true, value: config };
}

function sameOrigin(typed: unknown, url: string | null): boolean {
  return typeof typed === "string" && url !== null && URL.canParse(typed) && new URL(typed).origin === new URL(url).origin;
}

/**
 * The login and headers of a web check, stored like an ntfy token: with the
 * origin they were typed for. One the address no longer belongs to is dropped.
 */
function applyRequestSecrets(config: MonitorConfig, body: Record<string, unknown>): string | null {
  const url = isPortUrl(config.url) ? null : config.url;
  if (body.secrets_url !== undefined && !sameOrigin(body.secrets_url, url)) {
    return "secrets_url is not on the same server as the monitor's address, so the login and headers were not saved";
  }
  if (body.basic_auth !== undefined) {
    const login = parseLogin(body.basic_auth);
    if (!login.ok) return `basic_auth: ${login.message}`;
    if (login.value !== null && url === null) return "basic_auth is only for web checks";
    config.basic_auth = login.value === null ? null : bindToken(url!, login.value);
  }
  if (body.request_headers !== undefined) {
    const headers = parseRequestHeaders(body.request_headers, savedHeaders(config));
    if (!headers.ok) return `request_headers: ${headers.message}`;
    if (headers.value.length > 0 && url === null) return "request_headers is only for web checks";
    config.request_headers = headers.value.length === 0 ? null : bindToken(url!, JSON.stringify(headers.value));
  }
  if (tokenFor(url, config.basic_auth) === null) config.basic_auth = null;
  const names = savedHeaders(config).map(([name]) => name.toLowerCase());
  if (names.length === 0) config.request_headers = null;
  if (config.basic_auth !== null && names.includes("authorization")) {
    return "request_headers: Use a login or an Authorization header, not both.";
  }
  return null;
}

/**
 * Refuse notification settings that delivery would always refuse, so the
 * first real alert is not given up at once: a bot token that is not one, a
 * thread that is not a number, a webhook URL with credentials or a scheme
 * other than http(s), and on Cloudflare a private-network or local host.
 */
function channelSettingsError(config: MonitorConfig, limits: TargetLimits): string | null {
  if (config.notify_service === "gotify" && config.notify_ntfy_token === null) {
    return "notify_gotify_token is required when notify_type is gotify; a saved one is dropped when the address moves to another server, scheme or port";
  }
  if (config.notify_service === "email" && config.notify_ntfy_token === null && parseMailUrl(config.notify_webhook_url)?.user !== "") {
    return "notify_email_password is required with notify_email_user; a saved one is dropped when the server or the port changes";
  }
  const destination = destinationOf(config);
  if (destination === null) return null;
  if ("error" in destination) return destination.error;
  if (destination.kind === "email") {
    const checked = checkMail(parseMailUrl(destination.url)!, limits.target === "node");
    if (!checked.ok) return `notify_email_${checked.field} ${checked.reason}`;
  } else if (destination.kind !== "telegram") {
    const target = checkTarget(destination.url, limits.target === "node");
    if (!target.ok) return `notify_webhook_url is refused: ${target.reason}`;
    if (destination.kind === "discord" && !isDiscordWebhook(destination.url)) {
      return "notify_webhook_url is not a Discord webhook address: copy the webhook URL from the channel's Integrations settings. It starts with https://discord.com/api/webhooks/";
    }
    if (destination.kind === "slack" && !isSlackWebhook(destination.url)) {
      return "notify_webhook_url is not a Slack webhook address: copy the webhook URL from your Slack app's Incoming Webhooks page. It starts with https://hooks.slack.com/services/";
    }
  }
  return null;
}

const DEFAULT_CONFIG: Omit<MonitorConfig, "name" | "type" | "interval_seconds"> = {
  grace_seconds: 0,
  url: null,
  method: "GET",
  expected_status: null,
  timeout_ms: 8000,
  latency_threshold_ms: null,
  follow_redirects: 0,
  ignore_tls: 0,
  basic_auth: null,
  request_headers: null,
  keyword: null,
  keyword_inverted: 0,
  json_path: null,
  json_value: null,
  failures_for_down: DEFAULT_FAILURES_FOR_DOWN,
  on_public_page: 1,
  group_name: null,
  notify_type: null,
  notify_service: null,
  notify_ntfy_token: null,
  notify_webhook_url: null,
  notify_telegram_bot_token: null,
  notify_telegram_chat_id: null,
  notify_telegram_thread_id: null,
  notify_telegram_silent: 0,
  remind_hours: null,
  push_limit_per_hour: 120,
};

export function parseCreateBody(
  body: unknown,
  limits: TargetLimits,
): ParseResult<MonitorCreateConfig> {
  if (!isRecord(body)) return fail("request body must be a JSON object");
  const unknown = checkUnknownFields(body, CREATE_FIELDS);
  if (unknown !== null) return fail(unknown);
  if (!Object.prototype.hasOwnProperty.call(body, "name")) return fail("name is required");
  if (!Object.prototype.hasOwnProperty.call(body, "type")) return fail("type is required");
  if (!Object.prototype.hasOwnProperty.call(body, "interval_seconds")) {
    return fail("interval_seconds is required");
  }
  const base: MonitorConfig = {
    ...DEFAULT_CONFIG,
    name: "",
    type: "push",
    interval_seconds: limits.minIntervalSeconds,
  };
  const parsed = applyFields(base, body, limits);
  if (!parsed.ok) return parsed;
  let pushToken: string | null = null;
  if (Object.prototype.hasOwnProperty.call(body, "push_token")) {
    if (parsed.value.type !== "push") {
      return fail("push_token is only allowed for push monitors");
    }
    const token = parsePushToken(body.push_token);
    if (!token.ok) return token;
    pushToken = token.value;
  }
  return { ok: true, value: { ...parsed.value, push_token: pushToken } };
}

const FALLBACK_FIELDS = new Set<string>([...MAIL_FIELDS, "notify_email_password"]);

/** The fallback email's fields: those of a monitor's email channel, with the same checks and the same rules for the password. */
export function parseFallbackBody(body: unknown, saved: StoredFallback | null, limits: TargetLimits): ParseResult<StoredFallback> {
  if (!isRecord(body)) return fail("request body must be a JSON object");
  const unknown = checkUnknownFields(body, FALLBACK_FIELDS);
  if (unknown !== null) return fail(unknown);
  if (Object.keys(body).length === 0) return fail("no fields to update");
  const channel: Partial<MonitorConfig> =
    saved === null ? {} : { notify_type: "webhook", notify_service: "email", notify_webhook_url: saved.url, notify_ntfy_token: saved.token };
  const base: MonitorConfig = { ...DEFAULT_CONFIG, name: "", type: "push", interval_seconds: limits.minIntervalSeconds, ...channel };
  const parsed = applyFields(base, { ...body, notify_type: "email" }, limits);
  return parsed.ok ? { ok: true, value: { url: parsed.value.notify_webhook_url!, token: parsed.value.notify_ntfy_token } } : parsed;
}

export function parseUpdateBody(
  body: unknown,
  existing: MonitorRecord,
  limits: TargetLimits,
): ParseResult<{ config: MonitorConfig; changed: boolean; paused: boolean | undefined }> {
  if (!isRecord(body)) return fail("request body must be a JSON object");
  const unknown = checkUnknownFields(body, UPDATE_FIELDS);
  if (unknown !== null) return fail(unknown);
  const keys = Object.keys(body);
  if (keys.length === 0) return fail("no fields to update");

  let paused: boolean | undefined;
  if (Object.prototype.hasOwnProperty.call(body, "paused")) {
    const parsed = parseBoolean(body.paused, "paused");
    if (!parsed.ok) return parsed;
    paused = parsed.value;
  }
  const changed = keys.some((key) => key !== "paused");
  const base: MonitorConfig = {
    name: existing.name,
    type: existing.type,
    interval_seconds: existing.interval_seconds,
    grace_seconds: existing.grace_seconds,
    url: existing.url,
    method: existing.method,
    expected_status: existing.expected_status,
    timeout_ms: existing.timeout_ms,
    latency_threshold_ms: existing.latency_threshold_ms,
    follow_redirects: existing.follow_redirects,
    ignore_tls: existing.ignore_tls,
    basic_auth: existing.basic_auth ?? null,
    request_headers: existing.request_headers ?? null,
    keyword: existing.keyword ?? null,
    keyword_inverted: existing.keyword_inverted ?? 0,
    json_path: existing.json_path ?? null,
    json_value: existing.json_value ?? null,
    failures_for_down: existing.failures_for_down,
    on_public_page: existing.on_public_page,
    group_name: existing.group_name ?? null,
    notify_type: existing.notify_type,
    notify_service: existing.notify_service,
    notify_ntfy_token: existing.notify_ntfy_token,
    notify_webhook_url: existing.notify_webhook_url,
    notify_telegram_bot_token: existing.notify_telegram_bot_token,
    notify_telegram_chat_id: existing.notify_telegram_chat_id,
    notify_telegram_thread_id: existing.notify_telegram_thread_id,
    notify_telegram_silent: existing.notify_telegram_silent,
    remind_hours: existing.remind_hours ?? null,
    push_limit_per_hour: existing.push_limit_per_hour,
  };
  if (Object.prototype.hasOwnProperty.call(body, "type") && body.type !== existing.type) {
    return fail("type cannot be changed");
  }
  const parsed = applyFields(base, body, limits);
  if (!parsed.ok) return parsed;
  return { ok: true, value: { config: parsed.value, changed, paused } };
}

export function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** What the admin API returns for a monitor. Secrets are never included. */
export interface AdminMonitor {
  id: string;
  name: string;
  type: MonitorType;
  interval_seconds: number;
  grace_seconds: number;
  url: string | null;
  method: string;
  expected_status: number | null;
  timeout_ms: number;
  latency_threshold_ms: number | null;
  follow_redirects: boolean;
  /** The check skips TLS certificate verification for the monitor's own host. */
  ignore_tls: boolean;
  /** Whether a login is stored. */
  basic_auth_set: boolean;
  /** The names of the stored request headers, without their values. */
  request_header_names: string[];
  /** Exact text that must appear in the body, or null. Never public. */
  keyword: string | null;
  /** The keyword must not appear. */
  keyword_inverted: boolean;
  /** The JSON check, or nulls. Never public. */
  json_path: string | null;
  json_value: string | null;
  /** Failed checks in a row that make the monitor `down`; null on a push monitor, which has no such setting. */
  failures_for_down: number | null;
  /** Whether the public status page and the badge show it, while the page is on. */
  on_public_page: boolean;
  /** The admin list's group, or null. Never public. */
  group: string | null;
  /** True when this row was copied from the main Canary. */
  copied: boolean;
  /** True when this row is read-only here (copied and the copy is on). */
  read_only: boolean;
  push_token: string | null;
  notify_type: Channel | null;
  notify_webhook_url_set: boolean;
  notify_ntfy_token_set: boolean;
  notify_gotify_token_set: boolean;
  notify_email_password_set: boolean;
  /** An email channel's settings; null for the other types, and for a user that is not set. */
  notify_email_host: string | null;
  notify_email_port: number | null;
  notify_email_user: string | null;
  notify_email_from: string | null;
  notify_email_to: string | null;
  notify_telegram_bot_token_set: boolean;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: boolean;
  remind_hours: number | null;
  paused: boolean;
  paused_until: number | null;
  /** Why the monitor is paused: manual or an active maintenance window; null when unpaused. */
  pause_reason: "manual" | "maintenance" | null;
  push_limit_per_hour: number;
  state: MonitorRecord["state"];
  last_state: MonitorRecord["last_state"];
  own_state: MonitorRecord["own_state"];
  own_message: string | null;
  own_at: number | null;
  fail_count: number;
  subchecks: SubCheck[];
  results: ResultEntry[];
  evaluated_at: number | null;
  deadline_at: number | null;
  open_hour: number;
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
  push_hour_start: number;
  push_hour_count: number;
  created_at: number;
  updated_at: number;
  /** Differs after every change, a result included. It says nothing about which of two is newer. */
  rev: string;
}

/** What a monitor without an email channel shows. */
export const NO_MAIL = {
  notify_email_password_set: false,
  notify_email_host: null,
  notify_email_port: null,
  notify_email_user: null,
  notify_email_from: null,
  notify_email_to: null,
};

/** An email channel's settings as the API shows them, never the password. */
export function shownMail(url: string, token: string | null) {
  const mail = parseMailUrl(url);
  if (mail === null) return NO_MAIL;
  return {
    notify_email_password_set: tokenFor(url, token) !== null,
    notify_email_host: mail.host,
    notify_email_port: mail.port,
    notify_email_user: mail.user || null,
    notify_email_from: mail.from,
    notify_email_to: mail.to,
  };
}

export function adminMonitor(row: MonitorRecord): AdminMonitor {
  const channel = channelOf(row);
  const tokenSet = tokenFor(row.notify_webhook_url, row.notify_ntfy_token) !== null;
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    interval_seconds: row.interval_seconds,
    grace_seconds: row.grace_seconds,
    url: row.url,
    method: row.method,
    expected_status: row.expected_status,
    timeout_ms: row.timeout_ms,
    latency_threshold_ms: row.latency_threshold_ms,
    follow_redirects: row.follow_redirects !== 0,
    ignore_tls: row.ignore_tls !== 0,
    basic_auth_set: tokenFor(row.url, row.basic_auth ?? null) !== null,
    request_header_names: savedHeaders(row).map(([name]) => name),
    keyword: row.keyword ?? null,
    keyword_inverted: Boolean(row.keyword_inverted),
    json_path: row.json_path ?? null,
    json_value: row.json_value ?? null,
    failures_for_down: row.type === "pull" ? row.failures_for_down : null,
    on_public_page: row.on_public_page !== 0,
    group: row.group_name ?? null,
    copied: row.copied_from !== null,
    read_only: row.copied_from !== null,
    push_token: row.push_token,
    notify_type: channel,
    notify_ntfy_token_set: channel === "ntfy" && tokenSet,
    notify_gotify_token_set: channel === "gotify" && tokenSet,
    ...(channel === "email" ? shownMail(row.notify_webhook_url ?? "", row.notify_ntfy_token ?? null) : NO_MAIL),
    notify_webhook_url_set: channel !== "email" && row.notify_webhook_url !== null && row.notify_webhook_url.length > 0,
    notify_telegram_bot_token_set:
      row.notify_telegram_bot_token !== null && row.notify_telegram_bot_token.length > 0,
    notify_telegram_chat_id: row.notify_telegram_chat_id,
    notify_telegram_thread_id: row.notify_telegram_thread_id,
    notify_telegram_silent: row.notify_telegram_silent !== 0,
    remind_hours: row.remind_hours ?? null,
    paused: row.paused !== 0,
    paused_until: row.paused_until ?? null,
    pause_reason: row.paused === 0 ? null : row.pause_reason === "maintenance" ? "maintenance" : "manual",
    push_limit_per_hour: row.push_limit_per_hour,
    state: row.state,
    last_state: row.last_state,
    own_state: row.own_state,
    own_message: row.own_message,
    own_at: row.own_at,
    fail_count: row.fail_count,
    subchecks: parseJsonArray<SubCheck>(row.subchecks),
    results: parseJsonArray<ResultEntry>(row.results),
    evaluated_at: row.evaluated_at,
    deadline_at: row.deadline_at,
    open_hour: row.open_hour,
    up_ms: row.up_ms,
    degraded_ms: row.degraded_ms,
    down_ms: row.down_ms,
    push_hour_start: row.push_hour_start,
    push_hour_count: row.push_hour_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
    rev: row.rev,
  };
}

/** A random push token, 24 bytes (32 URL-safe characters). */
export function generatePushToken(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(24)));
}

export async function getMonitorRow(db: DbAdapter, id: string): Promise<MonitorRecord | null> {
  const row = await db
    .prepare("SELECT * FROM monitors WHERE id = ?")
    .bind(id)
    .first<MonitorRecord>();
  return row === null ? null : { ...row };
}

export async function listMonitorRows(db: DbAdapter): Promise<MonitorRecord[]> {
  const result = await db
    .prepare("SELECT * FROM monitors ORDER BY created_at ASC, id ASC")
    .all<MonitorRecord>();
  return result.results.map((row) => ({ ...row }));
}

/** Whether any monitor already uses this push token. Never returns the monitor. */
export async function isPushTokenInUse(db: DbAdapter, token: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS found FROM monitors WHERE push_token = ? LIMIT 1")
    .bind(token)
    .first<{ found: number }>();
  return row !== null;
}

export async function insertMonitorRow(
  db: DbAdapter,
  config: MonitorCreateConfig,
  now: number,
): Promise<string> {
  const id = crypto.randomUUID();
  const rev = crypto.randomUUID();
  const pushToken = config.type === "push" ? (config.push_token ?? generatePushToken()) : null;
  await db
    .prepare(
      `INSERT INTO monitors (
         id, name, type, interval_seconds, grace_seconds,
         url, method, expected_status, timeout_ms, latency_threshold_ms, follow_redirects, ignore_tls,
         basic_auth, request_headers, keyword, keyword_inverted, json_path, json_value, failures_for_down, on_public_page, group_name, push_token,
         notify_type, notify_service, notify_ntfy_token, notify_webhook_url, notify_telegram_bot_token,
         notify_telegram_chat_id, notify_telegram_thread_id, notify_telegram_silent, remind_hours,
         visibility, paused, push_limit_per_hour, rev, created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'off', 0, ?, ?, ?, ?
       )`,
    )
    .bind(
      id,
      config.name,
      config.type,
      config.interval_seconds,
      config.grace_seconds,
      config.url,
      config.method,
      config.expected_status,
      config.timeout_ms,
      config.latency_threshold_ms,
      config.follow_redirects,
      config.ignore_tls,
      config.basic_auth,
      config.request_headers,
      config.keyword,
      config.keyword_inverted,
      config.json_path,
      config.json_value,
      config.failures_for_down,
      config.on_public_page,
      config.group_name,
      pushToken,
      config.notify_type,
      config.notify_service,
      config.notify_ntfy_token,
      config.notify_webhook_url,
      config.notify_telegram_bot_token,
      config.notify_telegram_chat_id,
      config.notify_telegram_thread_id,
      config.notify_telegram_silent,
      config.remind_hours,
      config.push_limit_per_hour,
      rev,
      now,
      now,
    )
    .run();
  return id;
}

/**
 * The configuration update, guarded by `guardRev` and setting `newRev`. Pass
 * the same rev for both to add it to a batch after an engine write that
 * already moved the row to that rev.
 */
export function updateMonitorStatement(
  db: DbAdapter,
  id: string,
  guardRev: string,
  newRev: string,
  config: MonitorConfig,
  now: number,
  resetFailures = false,
): DbStatement {
  return db
    .prepare(
      `UPDATE monitors SET
         name = ?, interval_seconds = ?, grace_seconds = ?,
         url = ?, method = ?, expected_status = ?, timeout_ms = ?,
         latency_threshold_ms = ?, follow_redirects = ?, ignore_tls = ?, basic_auth = ?, request_headers = ?, keyword = ?,
         keyword_inverted = ?, json_path = ?, json_value = ?, failures_for_down = ?, on_public_page = ?, group_name = ?,
         notify_type = ?, notify_service = ?, notify_ntfy_token = ?, notify_webhook_url = ?, notify_telegram_bot_token = ?,
         notify_telegram_chat_id = ?, notify_telegram_thread_id = ?, notify_telegram_silent = ?, remind_hours = ?,
         push_limit_per_hour = ?, fail_count = CASE WHEN ? THEN 0 ELSE fail_count END,
         rev = ?, updated_at = ?
       WHERE id = ? AND rev = ?`,
    )
    .bind(
      config.name,
      config.interval_seconds,
      config.grace_seconds,
      config.url,
      config.method,
      config.expected_status,
      config.timeout_ms,
      config.latency_threshold_ms,
      config.follow_redirects,
      config.ignore_tls,
      config.basic_auth,
      config.request_headers,
      config.keyword,
      config.keyword_inverted,
      config.json_path,
      config.json_value,
      config.failures_for_down,
      config.on_public_page,
      config.group_name,
      config.notify_type,
      config.notify_service,
      config.notify_ntfy_token,
      config.notify_webhook_url,
      config.notify_telegram_bot_token,
      config.notify_telegram_chat_id,
      config.notify_telegram_thread_id,
      config.notify_telegram_silent,
      config.remind_hours,
      config.push_limit_per_hour,
      resetFailures ? 1 : 0,
      newRev,
      now,
      id,
      guardRev,
    );
}

/**
 * Write a changed configuration, guarded by `row.rev`. When the interval or
 * grace changes, the same batch first credits elapsed time under the old
 * deadline and moves a pending deadline to one new period from `now` (the
 * engine's `reschedule` operation). Returns false when the row changed
 * concurrently.
 */
export async function updateMonitorRow(
  db: DbAdapter,
  row: MonitorRecord,
  config: MonitorConfig,
  now: number,
  context: EngineContext,
): Promise<boolean> {
  const timingChanged =
    config.interval_seconds !== row.interval_seconds || config.grace_seconds !== row.grace_seconds;
  // A failure of the old check target does not count against the new one.
  const checkChanged =
    config.url !== row.url ||
    config.method !== row.method ||
    config.expected_status !== row.expected_status ||
    config.timeout_ms !== row.timeout_ms ||
    config.latency_threshold_ms !== row.latency_threshold_ms ||
    config.follow_redirects !== row.follow_redirects ||
    config.ignore_tls !== row.ignore_tls ||
    config.basic_auth !== (row.basic_auth ?? null) ||
    config.request_headers !== (row.request_headers ?? null) ||
    config.keyword !== (row.keyword ?? null) ||
    config.keyword_inverted !== (row.keyword_inverted ?? 0) ||
    config.json_path !== (row.json_path ?? null) ||
    config.json_value !== (row.json_value ?? null);
  const also = [
    ...(row.notify_type !== null && config.notify_type === null ? [clearSentStateStatement(db, row.id)] : []),
    ...(row.on_public_page !== 0 && config.on_public_page === 0 ? [hideFromPublicSnapshotStatement(db)] : []),
  ];
  if (!timingChanged) {
    const update = updateMonitorStatement(
      db,
      row.id,
      row.rev,
      crypto.randomUUID(),
      config,
      now,
      checkChanged,
    );
    const results = also.length > 0 ? await db.batch([update, ...also]) : [await update.run()];
    return (results[0]?.meta.changes ?? 0) > 0;
  }
  const plan = planOperation(
    { ...row },
    {
      kind: "reschedule",
      at: now,
      interval_seconds: config.interval_seconds,
      grace_seconds: config.grace_seconds,
    },
    context,
  );
  if (plan.kind !== "write") return false;
  const newRev = plan.write.row.rev;
  const results = await db.batch([
    ...writeStatements(db, plan.write),
    updateMonitorStatement(db, row.id, newRev, newRev, config, now, checkChanged),
    ...also,
  ]);
  return (results[0]?.meta.changes ?? 0) > 0;
}

/** Delete monitors; their history and waiting alerts go with them (foreign keys). */
export async function deleteMonitorRows(db: DbAdapter, ids: readonly string[]): Promise<boolean> {
  const result = await db.prepare("DELETE FROM monitors WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).run();
  return (result.meta.changes ?? 0) > 0;
}

/** Every other monitor's check rate, for the budget check. */
export async function budgetMonitors(
  db: DbAdapter,
  excludeId: string | null,
): Promise<BudgetMonitor[]> {
  const result = await db
    .prepare("SELECT id, type, interval_seconds, follow_redirects, keyword, json_path, paused, paused_until FROM monitors")
    .all<{
      id: string;
      type: MonitorType;
      interval_seconds: number;
      follow_redirects: number;
      keyword: string | null;
      json_path: string | null;
      paused: number;
      paused_until: number | null;
    }>();
  return result.results
    .filter((row) => row.id !== excludeId)
    .map((row) => ({
      type: row.type,
      interval_seconds: row.interval_seconds,
      follow_redirects: row.follow_redirects,
      keyword: hasBodyCheck(row),
      paused: row.paused !== 0,
      paused_until: row.paused_until ?? null,
    }));
}

/**
 * Check the candidate monitor against the budget together with every other
 * monitor. `previous` is the monitor as it is stored before this change, or
 * null when it does not exist yet (a create); omitted means no baseline, so
 * any over-limit configuration is refused. With a baseline, a change that
 * does not raise the use of a budget already over its limit is allowed.
 * Returns an error message or null.
 */
export async function checkMonitorBudget(
  db: DbAdapter,
  limits: TargetLimits,
  excludeId: string | null,
  candidate: BudgetMonitor,
  previous?: BudgetMonitor | null,
): Promise<string | null> {
  const others = await budgetMonitors(db, excludeId);
  const previousSet = previous === undefined ? undefined : previous === null ? others : [...others, previous];
  const result = checkCheckBudget([...others, candidate], limits, previousSet);
  return result.ok ? null : result.message;
}

/** A stored monitor row as the budget sees it. */
export function storedBudgetMonitor(row: MonitorRecord): BudgetMonitor {
  return {
    type: row.type,
    interval_seconds: row.interval_seconds,
    follow_redirects: row.follow_redirects,
    keyword: hasBodyCheck(row),
    paused: row.paused !== 0,
    paused_until: row.paused_until ?? null,
  };
}
