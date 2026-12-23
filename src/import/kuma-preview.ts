// Turns raw Uptime Kuma records into a preview and a preview into Canary API
// request bodies. Pure: no I/O, no sql.js, no Node-only APIs.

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
import type { RawMonitor, RawNotification, RawSnapshot } from "./kuma-parse.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptySecrets(): SecretReport {
  return {
    pushToken: false,
    telegramBotToken: false,
    webhookUrl: false,
    basicAuth: false,
    headers: false,
  };
}

function secretValues(secrets: SecretReport): NonNullable<SecretReport["values"]> {
  if (secrets.values === undefined) secrets.values = {};
  return secrets.values;
}

function configString(config: Record<string, unknown>, key: string, context: string): string | null {
  const value = config[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new KumaImportError(
      "unexpected_type",
      `${context}: config.${key} has an unexpected type (${Array.isArray(value) ? "array" : typeof value}); expected text.`,
    );
  }
  return value;
}

function configId(config: Record<string, unknown>, key: string, context: string): string | null {
  const value = config[key];
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new KumaImportError(
    "unexpected_type",
    `${context}: config.${key} has an unexpected type (${Array.isArray(value) ? "array" : typeof value}); expected text, number or null.`,
  );
}

function configBoolean(config: Record<string, unknown>, key: string, context: string): boolean {
  const value = config[key];
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value !== 0;
  throw new KumaImportError(
    "unexpected_type",
    `${context}: config.${key} has an unexpected type (${Array.isArray(value) ? "array" : typeof value}); expected boolean or number.`,
  );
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
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    if (host.startsWith("::ffff:")) {
      const mapped = host.slice("::ffff:".length);
      if (isPrivateIpv4(mapped)) return true;
    }
    if (host.startsWith("fc") || host.startsWith("fd")) return true;
    if (host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) {
      return true;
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

function effectiveTimeoutMs(raw: RawMonitor, limits: TargetImportLimits, changes: MonitorChange[]): number {
  const seconds = raw.timeout > 0 ? raw.timeout : raw.interval * 0.8;
  const rawMs = seconds * 1000;
  if (!Number.isFinite(rawMs) || rawMs > limits.maxTimeoutMs) {
    const from = Number.isFinite(rawMs) ? Math.round(rawMs) : seconds;
    changes.push({
      field: "timeout_ms",
      from,
      to: limits.maxTimeoutMs,
      reason: `Timeout ${from} ms is above Canary's ${limits.maxTimeoutMs} ms limit; cut to ${limits.maxTimeoutMs} ms.`,
    });
    return limits.maxTimeoutMs;
  }
  const ms = Math.round(rawMs);
  return ms < 1 ? 1 : ms;
}

function mapExpectedStatus(raw: RawMonitor, changes: MonitorChange[]): number | null {
  const list = raw.acceptedStatusCodes;
  if (list.length === 1 && list[0] === "200-299") return null;
  if (list.length === 1 && /^\d{3}$/.test(list[0])) return Number(list[0]);
  changes.push({
    field: "expected_status",
    from: raw.acceptedStatusCodesRaw,
    to: null,
    reason: `Accepted status codes ${list.join(", ")} cannot be expressed in Canary (one status code or 2xx only); this monitor will accept any 2xx response.`,
  });
  return null;
}

function notificationLabel(notification: RawNotification): string {
  return notification.name.trim().length > 0 ? notification.name.trim() : `id ${notification.id}`;
}

function applyNotifications(
  raw: RawMonitor,
  snapshot: RawSnapshot,
  includeSecrets: boolean,
  draft: CreateMonitorRequest,
  gaps: string[],
  secrets: SecretReport,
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
    const context = `notification "${label}"`;
    if (!notification.active) {
      gaps.push(`Notification "${label}" is inactive and was not imported.`);
      continue;
    }
    const config = notification.config;
    const provider = (configString(config, "type", context) ?? "").trim().toLowerCase();
    if (provider !== "telegram" && provider !== "webhook") {
      const shown = provider.length > 0 ? `provider "${provider}"` : "an unknown provider";
      gaps.push(`Notification "${label}" uses ${shown}, which Canary does not support.`);
      continue;
    }

    if (provider === "telegram") {
      const botToken = (configString(config, "telegramBotToken", context) ?? "").trim();
      const chatId = configId(config, "telegramChatID", context);
      const threadId = configId(config, "telegramMessageThreadID", context);
      const silent = configBoolean(config, "telegramSendSilently", context);
      const useTemplate = configBoolean(config, "telegramUseTemplate", context);
      const template = configString(config, "telegramTemplate", context);
      const serverUrl = configString(config, "telegramServerUrl", context);
      const tokenPresent = botToken.length > 0;
      if (tokenPresent) {
        secrets.telegramBotToken = true;
        if (includeSecrets && secrets.values?.telegramBotToken === undefined) {
          secretValues(secrets).telegramBotToken = botToken;
        }
      }
      if (useTemplate || (template !== null && template.trim().length > 0)) {
        gaps.push(`Telegram custom template not imported for notification "${label}"; Canary sends its default message.`);
      }
      if (
        serverUrl !== null &&
        serverUrl.trim().length > 0 &&
        serverUrl.trim().replace(/\/+$/, "") !== "https://api.telegram.org"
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

    const webhookUrl = (configString(config, "webhookURL", context) ?? "").trim();
    const httpMethod = configString(config, "httpMethod", context);
    const contentType = configString(config, "webhookContentType", context);
    const customBody = configString(config, "webhookCustomBody", context);
    const additionalHeaders = configString(config, "webhookAdditionalHeaders", context);
    const urlPresent = webhookUrl.length > 0;
    if (urlPresent) {
      secrets.webhookUrl = true;
      if (includeSecrets && secrets.values?.webhookUrl === undefined) {
        secretValues(secrets).webhookUrl = webhookUrl;
      }
    }
    const methodText = httpMethod === null ? "" : httpMethod.trim();
    if (methodText.length > 0 && methodText.toLowerCase() !== "post") {
      gaps.push(
        `Webhook HTTP method "${methodText.toUpperCase()}" not imported for notification "${label}"; Canary sends POST.`,
      );
    }
    const contentTypeText = contentType === null ? "" : contentType.trim();
    if (contentTypeText.length > 0 && contentTypeText.toLowerCase() !== "json") {
      gaps.push(
        `Webhook content type "${contentTypeText}" not imported for notification "${label}"; Canary sends JSON.`,
      );
    }
    const customBodyText = customBody === null ? "" : customBody.trim();
    if (customBodyText.length > 0) {
      gaps.push(`Custom webhook body not imported for notification "${label}"; Canary sends its default JSON body.`);
    }
    const headerText = additionalHeaders === null ? "" : additionalHeaders.trim();
    if (headerText.length > 0 && headerText !== "{}" && headerText !== "null") {
      gaps.push(`Webhook additional headers not imported for notification "${label}".`);
    }
    if (!urlPresent) {
      gaps.push(`Webhook notification "${label}" is missing a URL and was not imported.`);
      continue;
    }
    if (!includeSecrets) {
      gaps.push(
        `Webhook notification "${label}" was not included because its URL is a secret and secrets were not opted in.`,
      );
      continue;
    }
    if (parseHttpUrl(webhookUrl) === null) {
      gaps.push(`Webhook notification "${label}" has an invalid URL and was not imported.`);
      continue;
    }
    if (draft.notify_type !== undefined) {
      gaps.push(`Additional notification "${label}" was not imported; Canary supports one notification per monitor.`);
      continue;
    }
    draft.notify_type = "webhook";
    draft.notify_webhook_url = webhookUrl;
  }
}

function buildMonitorPreview(
  raw: RawMonitor,
  snapshot: RawSnapshot,
  options: KumaImportOptions,
  limits: TargetImportLimits,
): MonitorPreview {
  const includeSecrets = options.includeSecrets === true;
  const changes: MonitorChange[] = [];
  const warnings: string[] = [];
  const gaps: string[] = [];
  const secrets = emptySecrets();
  const rawName = raw.name.trim();
  const sourceType = raw.type.trim().length > 0 ? raw.type.trim() : "unknown";

  const skip = (reason: string, name = rawName || `Monitor ${raw.id}`): MonitorPreview => ({
    sourceId: raw.id,
    name,
    sourceType,
    action: "skip",
    skipReason: reason,
    draft: null,
    changes,
    warnings,
    gaps,
    secrets,
    pairId: null,
    pairRole: null,
  });

  if (raw.groupNames.length > 0) {
    gaps.push(`Status-page groups not imported: ${raw.groupNames.join(", ")}.`);
  }

  const type = sourceType.toLowerCase();
  if (type !== "http" && type !== "push") {
    return skip(`Monitor type "${sourceType}" is not supported; Canary supports only HTTP(S) pull and push monitors.`);
  }
  if (rawName.length === 0) {
    return skip("Monitor has no name.");
  }
  let name = rawName;
  if (name.length > MAX_NAME_LENGTH) {
    name = name.slice(0, MAX_NAME_LENGTH);
    changes.push({
      field: "name",
      from: rawName,
      to: name,
      reason: `Name is longer than Canary's ${MAX_NAME_LENGTH}-character limit.`,
    });
  }
  if (!raw.active) {
    gaps.push(
      "This monitor is paused in Uptime Kuma; Canary's create API cannot create paused monitors, so it will be created active.",
    );
  }
  const interval = adjustInterval(raw.interval, limits, changes);

  if (type === "push") {
    const token = (raw.pushToken ?? "").trim();
    if (token.length > 0) {
      secrets.pushToken = true;
      if (includeSecrets) secretValues(secrets).pushToken = token;
      gaps.push(
        "The Uptime Kuma push token cannot be kept: Canary's create API has no field for it, so a new token will be issued and senders must be updated.",
      );
    }
    const draft: CreateMonitorRequest = {
      name,
      type: "push",
      interval_seconds: interval,
      grace_seconds: 0,
    };
    applyNotifications(raw, snapshot, includeSecrets, draft, gaps, secrets);
    return {
      sourceId: raw.id,
      name,
      sourceType,
      action: "create",
      skipReason: null,
      draft,
      changes,
      warnings,
      gaps,
      secrets,
      pairId: null,
      pairRole: null,
    };
  }

  const parsedUrl = parseHttpUrl(raw.url);
  if (parsedUrl === null) {
    const rawUrl = raw.url?.trim() ?? "";
    if (rawUrl.length > MAX_URL_LENGTH) {
      return skip(`URL is longer than Canary's ${MAX_URL_LENGTH}-character limit.`, name);
    }
    return skip("URL is missing or not a valid http(s) URL.", name);
  }

  let method = raw.method.trim().toUpperCase();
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
  if (raw.body !== null && raw.body.trim().length > 0) {
    gaps.push("Request body is not imported; Canary does not send request bodies.");
  }
  const expectedStatus = mapExpectedStatus(raw, changes);
  const timeoutMs = effectiveTimeoutMs(raw, limits, changes);
  const followRedirects = raw.maxRedirects > 0;
  if (raw.maxRedirects > 0 && raw.maxRedirects !== limits.maxRedirects) {
    gaps.push(
      `maxredirects ${raw.maxRedirects} is not imported; Canary follows at most ${limits.maxRedirects} redirect hops.`,
    );
  }
  gaps.push(
    `maxretries ${raw.maxRetries} is not imported; Canary marks a monitor down after 2 consecutive failures.`,
  );
  if (raw.retryInterval > 0) {
    gaps.push(`Retry interval ${raw.retryInterval} s is not imported.`);
  }
  if (raw.ignoreTls) {
    warnings.push(
      "This monitor ignores TLS certificate errors in Uptime Kuma (ignore_tls); Canary does not support that, so a self-signed or invalid certificate will show as down.",
    );
  }
  if (!limits.allowPrivateTargets && isPrivateHost(parsedUrl.hostname)) {
    warnings.push(
      `Target host "${parsedUrl.hostname}" is a private or local address; Cloudflare cannot reach it.`,
    );
  }
  const basicUser = raw.basicAuthUser ?? "";
  const basicPass = raw.basicAuthPass ?? "";
  if (basicUser.length > 0 || basicPass.length > 0) {
    secrets.basicAuth = true;
    if (includeSecrets) secretValues(secrets).basicAuth = { user: basicUser, password: basicPass };
    gaps.push("HTTP basic auth is not supported by Canary and was not imported.");
  }
  if (raw.headers !== null) {
    let hasHeader: boolean;
    try {
      const parsedHeaders: unknown = JSON.parse(raw.headers);
      hasHeader = isRecord(parsedHeaders) && Object.keys(parsedHeaders).length > 0;
    } catch {
      hasHeader = true;
    }
    if (hasHeader) {
      secrets.headers = true;
      if (includeSecrets) secretValues(secrets).headers = raw.headers;
      gaps.push("Custom HTTP request headers are not supported by Canary and were not imported.");
    }
  }

  const draft: CreateMonitorRequest = {
    name,
    type: "pull",
    interval_seconds: interval,
    grace_seconds: 0,
    url: raw.url?.trim() ?? parsedUrl.href,
    method,
    expected_status: expectedStatus,
    timeout_ms: timeoutMs,
    follow_redirects: followRedirects,
  };
  applyNotifications(raw, snapshot, includeSecrets, draft, gaps, secrets);
  return {
    sourceId: raw.id,
    name,
    sourceType,
    action: "create",
    skipReason: null,
    draft,
    changes,
    warnings,
    gaps,
    secrets,
    pairId: null,
    pairRole: null,
  };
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
    const senderChange = `Sender for "${health.name}" (Uptime Kuma monitor ${health.sourceId}) must push to the token of "${main.name}" with check=${DEFAULT_SUBCHECK_NAME} (or status=degraded) instead of pushing status=down to its old token.`;
    suggestions.push({
      id,
      mainSourceId: main.sourceId,
      mainName: main.name,
      healthSourceId: health.sourceId,
      healthName: health.name,
      subCheckName: DEFAULT_SUBCHECK_NAME,
      senderChange,
    });
    main.pairId = id;
    main.pairRole = "main";
    health.pairId = id;
    health.pairRole = "health";
  }
  return suggestions;
}

export function buildPreview(snapshot: RawSnapshot, options: KumaImportOptions): KumaPreview {
  const limits = importLimitsFor(options.target);
  const includeSecrets = options.includeSecrets === true;
  const warnings: string[] = ["Monitor history is not imported."];
  const gaps: string[] = [];
  if (snapshot.groupNames.length > 0) {
    gaps.push(`Status-page groups are not imported: ${snapshot.groupNames.join(", ")}.`);
  }
  const monitors = snapshot.monitors.map((raw) => buildMonitorPreview(raw, snapshot, options, limits));
  const pairSuggestions = suggestPairs(monitors, warnings);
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
  const joinedPairs: JoinedPairSummary[] = preview.pairSuggestions
    .filter((pair) => confirmed.has(pair.id))
    .map((pair) => ({ ...pair, senderAction: pair.senderChange }));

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
      const suggestion = suggestions.get(monitor.pairId);
      const health = suggestion === undefined ? undefined : monitorsBySourceId.get(suggestion.healthSourceId);
      if (suggestion === undefined || health === undefined) {
        throw new KumaImportError("invalid_value", `Pair "${monitor.pairId}" is incomplete in the preview.`);
      }
      requests.push({
        sourceIds: [monitor.sourceId, health.sourceId],
        body,
        joinedPair: { ...suggestion, senderAction: suggestion.senderChange },
      });
      continue;
    }
    requests.push({ sourceIds: [monitor.sourceId], body, joinedPair: null });
  }

  return {
    requests,
    joinedPairs,
    skipped,
    warnings: preview.warnings,
    gaps: preview.gaps,
  };
}
