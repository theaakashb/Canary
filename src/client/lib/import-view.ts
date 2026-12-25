// Turns the parser's preview into the words the import page shows: what each
// row says in one line, its one short note, what sits behind Details, and the
// notes that are true for several monitors and are said once.

import { every } from "./format.ts";
import {
  alertDestination,
  blockedPairsFromMatches,
  duplicateText,
  matchFileMonitors,
  monitorBudgetWeight,
  previewKey,
  type FileMonitorKey,
  type ImportPlanView,
  type ImportRun,
} from "./import.ts";
import type { ApiMonitor } from "./types.ts";
import { DEFAULT_FAILURES_FOR_DOWN } from "../../scheduler/limits.ts";
import { isPortUrl } from "../../scheduler/target.ts";
import {
  importLimitsFor,
  type ImportTarget,
  type KumaPreview,
  type MonitorChange,
  type MonitorPreview,
  type PairSuggestion,
} from "../../import/kuma.ts";

export type RowGroup = "ready" | "look" | "cant";

export const GROUP_ORDER: readonly RowGroup[] = ["look", "ready", "cant"];

export const GROUP_TITLE: Readonly<Record<RowGroup, string>> = {
  look: "Needs a look",
  ready: "Ready",
  cant: "Can't be imported",
};

export interface DetailLine {
  label: string;
  text: string;
  /** A line about alerts is always kept on the row's Details, even when shared. */
  keep?: boolean;
}

export interface MonitorView {
  monitor: MonitorPreview;
  group: RowGroup;
  duplicate: string | null;
  what: string;
  note: string;
  details: DetailLine[];
  alert: string | null;
  /** The Health half's alert channel that will not be used when combined. */
  alertDropped: string | null;
  /** The combined monitor gets its alert channel from the Health half. */
  alertFromHealth: boolean;
  pair: PairSuggestion | null;
  pairJoined: boolean;
  /** The main half of this suggested pair is already in Canary. */
  pairBlockedByMain: boolean;
  /** This Health half's main monitor is already in Canary. */
  mainAlreadyInCanary: boolean;
}

export interface ViewContext {
  target: ImportTarget;
  includeSecrets: boolean;
  keepPushTokens: boolean;
  existing: readonly ApiMonitor[];
  noRedirect: ReadonlySet<string>;
  joined: ReadonlySet<string>;
  joinable: ReadonlySet<string>;
  /** The file-to-Canary matches stored when the preview was made; worked out from existing when absent. */
  matched?: ReadonlyMap<string, ApiMonitor>;
}

function stripFields(text: string): string {
  return text
    .replace(/\s*\((?:[a-z][a-z0-9_]*|[a-z]+_[a-z0-9_*]+)\)/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function interval(seconds: number): string {
  return seconds === 60 ? "minute" : every(seconds);
}

function intervalName(seconds: number): string {
  return seconds === 60 ? "1 minute" : every(seconds);
}

function secondsText(ms: number): string {
  const s = ms / 1000;
  return Number.isInteger(s) ? `${s} s` : `${s.toFixed(1)} s`;
}

function acceptedBefore(from: unknown): string {
  let list: unknown = from;
  if (typeof from === "string") {
    try {
      list = JSON.parse(from);
    } catch {
      list = from;
    }
  }
  if (Array.isArray(list)) {
    const parts = list.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
    if (parts.length > 0) return parts.join(" and ");
  }
  return "other status codes";
}

function translateChange(change: MonitorChange, target: ImportTarget): string {
  const limits = importLimitsFor(target);
  switch (change.field) {
    case "expected_status": {
      const before = acceptedBefore(change.from);
      const now = change.to === null || change.to === undefined ? "any 2xx response" : `only HTTP ${String(change.to)}`;
      return `Uptime Kuma accepted ${before}; Canary will accept ${now} and show other answers as down.`;
    }
    case "interval_seconds":
      if (Number(change.to) < Number(change.from)) {
        return `Checks every ${interval(Number(change.to))} instead of every ${String(change.from)} s, because that is the longest interval here.`;
      }
      return `Checks every ${interval(Number(change.to))} instead of every ${String(change.from)} s, because the shortest interval here is ${intervalName(limits.minIntervalSeconds)}.`;
    case "timeout_ms":
      return `Gives up after ${secondsText(Number(change.to))} instead of ${secondsText(Number(change.from))}, because ${secondsText(limits.maxTimeoutMs)} is the longest wait here.`;
    case "method":
      return `Checks with ${String(change.to)} instead of ${String(change.from)}; only GET and HEAD are available.`;
    case "name":
      return `Name shortened to ${String(change.to)} characters.`;
    case "url":
      if (String(change.from).includes("query")) return "Query values are left out; the address is checked without them.";
      if (String(change.from).includes("fragment")) return "The part of the address after # is dropped.";
      return "The address was changed.";
    case "failures_for_down":
      return `Down after ${String(change.to)} failed checks in a row instead of ${String(change.from)}, the most Canary counts.`;
    case "remind_hours": {
      const { checks, seconds } = change.from as { checks: number; seconds: number };
      return `While it is down, Canary repeats the alert every ${String(change.to)} h. Uptime Kuma did after ${checks} failed ${checks === 1 ? "check" : "checks"} in a row, about every ${every(seconds)}.`;
    }
    case "grace_seconds":
      if (Number(change.to) === 0) return "No grace period after a missed push.";
      return `Waits ${String(change.to)} s longer before a missed push counts as down.`;
    default:
      return "Changed for Canary.";
  }
}

function isCommonWarning(warning: string): boolean {
  return (
    warning.startsWith("Until its sender pushes to Canary") ||
    warning.startsWith("Uptime Kuma 2.2.0 spends this monitor's") ||
    warning.startsWith("URL paths are imported as written")
  );
}

function translateWarning(warning: string, monitor: MonitorPreview, target: ImportTarget): string {
  if (warning.startsWith("This monitor ignores TLS certificate errors")) {
    if (target === "node") return "Accepts unverified certificates, as it did in Uptime Kuma.";
    return "Ignores certificate errors in Uptime Kuma. Cloudflare always checks certificates, so a self-signed certificate will show as down.";
  }
  if (warning.includes("is a private or local address")) {
    const host = /Target host "([^"]+)"/.exec(warning)?.[1];
    return `${host ? `“${host}” is` : "This address is"} a private or local address; Cloudflare cannot reach it.`;
  }
  if (warning.startsWith("The URL contains a username and password")) {
    return "The address has a username and password; Canary does not send those, so this monitor may show as down.";
  }
  if (warning.startsWith("Webhook URL for notification")) {
    return "The webhook address has a username and password; Canary cannot send alerts to it.";
  }
  if (warning.startsWith("Until its sender pushes to Canary")) {
    return "A push monitor shows no data until its sender pushes once.";
  }
  if (warning.startsWith("Uptime Kuma 2.2.0 spends this monitor's")) {
    return "Canary marks a monitor down on the first status=down push; Uptime Kuma waited through retries first.";
  }
  if (warning.startsWith("URL paths are imported as written")) {
    return "URL paths are imported as written; a token in a path is sent with the monitor.";
  }
  return stripFields(warning);
}

/** Gaps and warnings that change which alert messages are sent, or to where. */
export function isAlertGap(gap: string): boolean {
  return (
    gap.startsWith("Notification ") ||
    gap.startsWith("Alert channel ") ||
    gap.startsWith("Telegram ") ||
    gap.startsWith("Webhook ") ||
    gap.startsWith("Custom Telegram server URL") ||
    gap.startsWith("Custom webhook body") ||
    gap.startsWith("Additional notification") ||
    gap.startsWith("Only one alert channel") ||
    gap.startsWith("Certificate expiry alerts") ||
    gap.startsWith("Domain expiry alerts") ||
    gap.startsWith("Repeat alerts after every") ||
    gap.startsWith("resend_interval could not be read")
  );
}

export function isAlertWarning(warning: string): boolean {
  return warning.startsWith("Webhook URL for notification");
}

/**
 * A short sentence for a row when fewer or other alert messages will be sent.
 * Built from the difference table's alerting flag, so a kind cannot be
 * forgotten here.
 */
export function alertLossFromParts(parts: {
  gaps: readonly string[];
  warnings: readonly string[];
  keptChannels: number;
  alertDropped?: string | null;
}): string {
  if (parts.alertDropped) return `Alert channel ${parts.alertDropped} won't be used`;
  const additional = parts.gaps.filter((g) => g.startsWith("Additional notification")).length;
  if (additional > 0) {
    const total = parts.keptChannels + additional;
    return `${parts.keptChannels} of ${total} alert channels imported`;
  }
  for (const gap of parts.gaps) {
    const entry = DIFFERENCE_KINDS.find(
      (k) => k.alerting === true && k.aggregate !== true && k.type === "gap" && gap.startsWith(k.match) && (k.contains === undefined || gap.includes(k.contains)),
    );
    if (entry?.rowNote) return entry.rowNote;
  }
  for (const warning of parts.warnings) {
    const entry = DIFFERENCE_KINDS.find(
      (k) => k.alerting === true && k.type === "warning" && warning.startsWith(k.match) && (k.contains === undefined || warning.includes(k.contains)),
    );
    if (entry?.rowNote) return entry.rowNote;
  }
  return "";
}

/** The one visible line for certificate expiry notices, which Uptime Kuma turns on by default. */
export function certificateExpiryLine(preview: KumaPreview, sourceIds: readonly string[]): string | null {
  const included = new Set(sourceIds);
  let count = 0;
  for (const monitor of preview.monitors) {
    if (!included.has(monitor.sourceId)) continue;
    if (monitor.gaps.some((g) => g.startsWith("Certificate expiry alerts"))) count += 1;
  }
  if (count === 0) return null;
  return `${count} ${count === 1 ? "monitor" : "monitors"} won't alert when the certificate expires.`;
}

export function plainGap(gap: string): string {
  return translateGap(gap);
}

export function plainWarning(warning: string, monitor: MonitorPreview, target: ImportTarget): string {
  return translateWarning(warning, monitor, target);
}

export function plainSkipReason(monitor: MonitorPreview): string {
  return skipReasonText(monitor);
}

function translateGap(gap: string): string {
  if (gap.startsWith("This monitor is paused in Uptime Kuma.")) return "Starts paused, as it is in Uptime Kuma.";
  if (gap.startsWith("HTTP basic auth was left out")) return "Login left out; turn on logins to include it.";
  if (gap.startsWith("HTTP basic auth")) return gap.replace("HTTP basic auth was not imported.", "The login is not imported.");
  if (gap.startsWith("Custom HTTP request headers were left out")) return "Request headers left out; turn on headers to include them.";
  if (gap.startsWith("Custom HTTP request headers")) return gap.replace("Custom HTTP request headers were not imported.", "The request headers are not imported.");
  // Before the rest: a channel's own name may hold any of the words looked for below.
  if (gap.startsWith("Alert channel ")) {
    return gap.endsWith("secrets were not opted in.") ? "Alert channel left out; turn on alert channels to include it." : gap;
  }
  const channel = /^(?:Notification|Additional notification) "([^"]+)"/.exec(gap)?.[1] ?? null;
  const named = channel === null ? "An alert channel" : `Alert channel "${channel}"`;
  if (gap.startsWith("Notification ") && gap.includes("was not found in the import source")) return "An alert channel linked to a monitor was not found in the file.";
  if (gap.startsWith("Notification ") && gap.includes("is inactive")) return `${named} is inactive and was not imported.`;
  if (gap.startsWith("Notification ") && gap.includes("unreadable active flag")) return `${named} has an unreadable active setting; it was treated as active.`;
  if (gap.startsWith("Notification ") && gap.includes("which Canary does not support")) return `${named} uses a service Canary does not support and was not imported.`;
  if (gap.startsWith("Notification ") && gap.includes("could not be read")) return `${named} could not be read and was not imported.`;
  if (gap.startsWith("Telegram notification") && gap.includes("missing a bot token")) return "A Telegram alert channel is missing its bot token and was not imported.";
  if (gap.startsWith("Telegram bot token for notification")) return "A Telegram bot token is too long for Canary and was not imported.";
  if (gap.startsWith("Telegram chat ID for notification")) return "A Telegram chat ID is too long for Canary and was not imported.";
  if (gap.startsWith("Telegram thread ID for notification")) return "A Telegram topic ID is too long for Canary and was not imported.";
  if (gap.startsWith("Telegram notification") && gap.includes("missing a chat ID")) return "A Telegram alert channel is missing its chat ID and was not imported.";
  if (gap.startsWith("Webhook notification") && gap.includes("missing a URL")) return "A webhook alert channel is missing its address and was not imported.";
  if (gap.startsWith("Webhook notification") && gap.includes("invalid URL")) return "A webhook alert channel has an invalid address and was not imported.";
  if (gap.startsWith("Webhook notification") && gap.includes("URL contains credentials")) return "A webhook alert channel has a username and password and was not imported.";
  if (gap.startsWith("The Uptime Kuma push token could not be read")) return "The push token could not be read, so Canary issues a new one.";
  if (gap.startsWith("maxretries could not be read; no grace period")) return "The retries could not be read; no grace period was set.";
  if (gap.startsWith("retry_interval could not be read; the interval")) return "The retry interval could not be read; the check interval was used instead.";
  if (gap.startsWith("retry_interval could not be read and was not imported.")) return "The retry interval could not be read and was not imported.";
  if (gap.startsWith("maxretries could not be read")) return "The retries could not be read; Canary marks a web monitor down after two failed checks in a row.";
  if (gap.startsWith("resend_interval could not be read")) return "The repeat-alert setting could not be read and was not imported.";
  if (gap.startsWith("auth_method could not be read")) return "The login method could not be read and was not imported.";
  if (gap.startsWith("Basic-auth credentials")) return "Login details could not be read and were not imported.";
  if (gap.startsWith("NTLM authentication")) return "NTLM login is not supported and was not imported.";
  if (gap.startsWith("OAuth2 client-credentials")) return "OAuth2 client-credentials login is not supported and was not imported.";
  if (gap.startsWith("Mutual TLS authentication")) return "Client-certificate login is not supported and was not imported.";
  if (gap.startsWith("Authentication method")) return "This login method is not supported and was not imported.";
  if (gap.startsWith("Proxy") && gap.includes("could not be read")) return "The proxy setting could not be read and was not imported.";
  if (gap.startsWith("Request body could not be read")) return "The request body could not be read and was not imported.";
  if (gap.startsWith("retry_only_on_status_code_failure")) return "Retrying only on status-code failures is not imported.";
  if (gap.includes("push token cannot be kept because keeping push tokens was not chosen")) {
    return "Push token left out, so Canary issues a new one and senders must be updated.";
  }
  if (gap.includes("push token cannot be kept:")) {
    return "The Uptime Kuma push token cannot be kept here, so Canary issues a new one and senders must be updated.";
  }
  if (gap.startsWith("Telegram notification") && gap.includes("secrets were not opted in")) {
    return "Alert channel left out; turn on alert channels to include it.";
  }
  if (gap.startsWith("Webhook notification") && gap.includes("secrets were not opted in")) {
    return "Alert channel left out; turn on alert channels to include it.";
  }
  if (gap.includes("Query parameter values are treated as secrets")) {
    return "Query values are left out; the address is checked without them.";
  }
  if (gap.startsWith("maxredirects ")) {
    const n = /^maxredirects (\d+)/.exec(gap)?.[1];
    return `Follows at most 3 redirects instead of ${n ?? "more"}.`;
  }
  if (gap.startsWith("Request body is not imported")) return "Request bodies are not imported.";
  if (gap.startsWith("Certificate expiry alerts")) return "Certificate expiry alerts are not imported; Canary does not watch this certificate.";
  if (gap.startsWith("Maintenance windows are not imported")) return `${stripFields(gap)}`;
  if (gap.startsWith("Status-page groups are not imported")) return stripFields(gap);
  if (gap.startsWith("Status-page groups not imported")) return stripFields(gap);
  if (gap.startsWith("Monitor group membership is not imported")) return "Monitor group is not imported; set a group on the monitor's edit page in Canary.";
  if (gap.startsWith("Repeat alerts after every")) return "Repeated alerts while down are not imported, because this monitor has no alert channel.";
  if (gap.startsWith("The reminders of the Health monitor")) return "The Health monitor's reminders are not used on the combined monitor.";
  if (gap.startsWith("The port's certificate")) return "Only the port is checked, not its certificate.";
  if (gap.startsWith("Telegram protected content")) return "Protected Telegram messages are not imported.";
  if (gap.startsWith("Telegram custom template")) return "A custom Telegram message template is not imported; Canary sends its default message.";
  if (gap.startsWith("Custom Telegram server URL")) return "A custom Telegram server is not imported.";
  if (gap.startsWith("Webhook HTTP method")) return "A webhook that uses a method other than POST is sent as POST instead.";
  if (gap.startsWith("Webhook content type")) return "A webhook that sends a different content type is sent JSON instead.";
  if (gap.startsWith("Custom webhook body")) return "A custom webhook message body is not imported; Canary sends its default JSON body.";
  if (gap.startsWith("Webhook additional headers")) return "Custom webhook headers are not imported.";
  if (gap.startsWith("Additional notification")) return `${named} was not imported; Canary supports one alert channel per monitor.`;
  if (gap.startsWith("The OAuth2 client secret")) return "The OAuth2 client secret is not imported.";
  if (gap.includes("authentication") || gap.includes("auth_method")) return "This login method is not imported.";
  if (gap.startsWith("Custom certificate authority")) return "A custom certificate authority is not imported; a certificate it signed may show as down.";
  if (gap.startsWith("Proxy")) return "A proxy is not imported; the address may only be reachable through it.";
  if (gap.startsWith("Retry interval")) return "A separate retry interval is not imported; Canary checks again at the normal interval.";
  if (gap.startsWith("Result conditions")) return "Result conditions are not imported.";
  if (gap.startsWith("Cache busting")) return "Cache busting is not imported; the address is checked without it.";
  if (gap.startsWith("IP family preference")) return "An IP family preference is not imported.";
  if (gap.startsWith("Retry only on status-code failure")) return "Retrying only on status-code failures is not imported.";
  if (gap.startsWith("Remote browser")) return "A remote browser is not imported; the check runs as a plain request.";
  if (gap.startsWith("OAuth2 audience")) return "An OAuth2 audience is not imported.";
  if (gap.startsWith("Domain expiry alerts")) return "Domain expiry alerts are not imported.";
  if (gap.startsWith("The push token cannot be kept on the joined monitor")) {
    return "The Health monitor's own push token is not kept; its sender uses the main token instead.";
  }
  if (gap.startsWith("The grace period of")) return "The Health monitor's retry wait is covered by the sub-check timeout.";
  if (gap.startsWith("Health half paused")) return "The Health half was paused; the combined monitor follows the main one.";
  return stripFields(gap);
}

function skipReasonText(monitor: MonitorPreview): string {
  const reason = monitor.skipReason ?? "Not supported.";
  if (reason.startsWith("Monitor type")) return `${(monitor.sourceType || "This").toUpperCase()} checks aren't supported by the import. It brings over web, port and push monitors.`;
  if (reason.startsWith("This monitor is inverted")) return "Inverted monitors are not supported; Uptime Kuma swaps up and down for them.";
  if (reason.startsWith("Monitor has no readable name")) return "The monitor has no readable name.";
  if (reason.startsWith("Interval is not")) return "The check interval could not be read.";
  if (reason.startsWith("URL is missing")) return "The address is missing or could not be read.";
  if (reason.startsWith("URL is not a valid")) return "The address is not a valid http or https address.";
  if (reason.startsWith("URL is longer")) return "The address is too long for Canary.";
  if (reason.startsWith("Timeout could not")) return "The timeout could not be read.";
  if (reason.startsWith("Request headers")) return "The request headers could not be read.";
  if (reason.startsWith("Monitor was skipped because its")) return "The accepted status codes could not be read.";
  if (reason.startsWith("ignore_tls")) return "The certificate setting could not be read.";
  if (reason.startsWith("HTTP method could not")) return "The HTTP method could not be read.";
  if (reason.startsWith("Keyword monitor has no keyword text")) return "The keyword monitor has no keyword text.";
  if (reason.startsWith("Keyword is longer")) return "The keyword is longer than Canary's 200-character limit.";
  if (reason.startsWith("Keyword contains control characters")) return "The keyword contains control characters.";
  if (reason.startsWith("Keyword is not valid Unicode")) return "The keyword is not valid Unicode text.";
  if (reason.startsWith("Keyword could not be read")) return "The keyword could not be read.";
  if (reason.startsWith("Keyword checks cannot use HEAD")) return "A keyword check needs GET, not HEAD.";
  return stripFields(reason);
}

function isPrivateWarning(monitor: MonitorPreview): boolean {
  return monitor.warnings.some((w) => w.includes("is a private or local address"));
}

function isCertificateWarning(monitor: MonitorPreview): boolean {
  return monitor.warnings.some((w) => w.startsWith("This monitor ignores TLS certificate errors"));
}

function needsLook(monitor: MonitorPreview, duplicate: string | null, target: ImportTarget, alertNote: string, mainAlreadyInCanary: boolean): boolean {
  if (monitor.action !== "create") return false;
  if (duplicate !== null || mainAlreadyInCanary) return true;
  if (alertNote !== "") return true;
  if (isPrivateWarning(monitor)) return true;
  if (isCertificateWarning(monitor) && target === "cloudflare") return true;
  if (monitor.warnings.some((w) => w.startsWith("The URL contains a username and password"))) return true;
  if (monitor.changes.some((c) => c.field === "expected_status")) return true;
  if (riskyGapNote(monitor) !== "") return true;
  return false;
}

const HEADERS_GAP = "Custom HTTP request headers";

function isLoginGap(gap: string): boolean {
  return (
    gap.startsWith("HTTP basic auth") ||
    gap.startsWith("Basic-auth credentials") ||
    gap.startsWith("NTLM authentication") ||
    gap.startsWith("OAuth2 client-credentials") ||
    gap.startsWith("Mutual TLS authentication") ||
    gap.startsWith("Authentication method") ||
    gap.startsWith("The OAuth2 client secret")
  );
}

function riskyGapNote(monitor: MonitorPreview): string {
  const gaps = monitor.gaps;
  if (gaps.some(isLoginGap)) return "Login details not imported";
  if (gaps.some((g) => g.startsWith(HEADERS_GAP))) return "Headers not imported";
  if (gaps.some((g) => g.startsWith("Proxy (proxy_id)"))) return "Proxy not imported";
  if (gaps.some((g) => g.startsWith("The port's certificate"))) return "Port's certificate not checked";
  if (gaps.some((g) => g.startsWith("Custom certificate authority"))) return "Custom certificate not imported";
  if (gaps.some((g) => g.startsWith("URL credentials are not imported"))) return "Address login not sent";
  if (monitor.draft?.keyword_inverted === true && monitor.warnings.some((w) => w.startsWith("Keyword: Uptime Kuma searches"))) return "Check the keyword if the answer is JSON";
  return "";
}

function shortNote(
  monitor: MonitorPreview,
  ctx: ViewContext,
  duplicate: string | null,
  pairJoined: boolean,
  pair: PairSuggestion | null,
  alertNote: string,
  mainAlreadyInCanary: boolean,
): string {
  if (monitor.action === "skip") return "Not supported";
  if (duplicate !== null) return "Already in Canary";
  if (mainAlreadyInCanary) return "Its main monitor is already in Canary. Tick it only if you want it on its own.";
  if (isPrivateWarning(monitor)) return "Private address not reachable";
  if (isCertificateWarning(monitor) && ctx.target === "cloudflare") return "Certificate check stays on";
  if (alertNote !== "") return alertNote;
  if (pairJoined && monitor.pairRole === "health" && pair !== null) return `Combined with “${pair.mainName}”`;
  const statusChange = monitor.changes.find((c) => c.field === "expected_status");
  if (statusChange !== undefined) return `Accepted ${acceptedBefore(statusChange.from)} before; 2xx now`;
  if (monitor.paused) return "Starts paused";
  if (monitor.draft?.type === "pull" && monitor.draft.follow_redirects === true && ctx.noRedirect.has(monitor.sourceId)) return "Does not follow redirects";
  const risky = riskyGapNote(monitor);
  if (risky !== "") return risky;
  const intervalChange = monitor.changes.find((c) => c.field === "interval_seconds");
  if (intervalChange !== undefined) return `Every ${interval(Number(intervalChange.to))} instead of ${String(intervalChange.from)} s`;
  const timeoutChange = monitor.changes.find((c) => c.field === "timeout_ms");
  if (timeoutChange !== undefined) return `Gives up after ${secondsText(Number(timeoutChange.to))} instead of ${secondsText(Number(timeoutChange.from))}`;
  const failuresChange = monitor.changes.find((c) => c.field === "failures_for_down");
  if (failuresChange !== undefined) return `Down after ${String(failuresChange.to)} failed checks instead of ${String(failuresChange.from)}`;
  const remindChange = monitor.changes.find((c) => c.field === "remind_hours");
  if (remindChange !== undefined && (remindChange.from as { seconds: number }).seconds !== Number(remindChange.to) * 3600) return `Reminds every ${String(remindChange.to)} h, not every ${every((remindChange.from as { seconds: number }).seconds)}`;
  if (monitor.changes.some((c) => c.field === "method")) return "Checks with GET";
  if (monitor.changes.some((c) => c.field === "url")) return "Query values left out";
  if (monitor.changes.some((c) => c.field === "name")) return "Name shortened";
  if (monitor.draft?.json_path !== undefined) return "Check the path if the answer has lists";
  return "";
}

/** A URL for display: query values are secrets, so they are never shown. */
function displayUrl(url: string): string {
  if (isPortUrl(url)) return url.slice("tcp://".length);
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}${parsed.search !== "" ? "?…" : ""}`;
  } catch {
    return url;
  }
}

function whatText(monitor: MonitorPreview, alert: string | null): string {
  if (monitor.action === "skip" || monitor.draft === null) {
    return "";
  }
  const d = monitor.draft;
  let what: string;
  if (d.type === "pull") {
    what = displayUrl(d.url ?? "");
  } else {
    what = `Push every ${interval(d.interval_seconds)}`;
    if (d.grace_seconds > 0) what += ` · waits ${d.grace_seconds} s longer`;
  }
  return alert === null ? what : `${what} · ${alert}`;
}

function secretsLeftOut(monitor: MonitorPreview, includeSecrets: boolean, keepPushTokens: boolean): string[] {
  const s = monitor.secrets;
  const words: string[] = [];
  if (!includeSecrets) {
    if (s.telegramBotToken) words.push("Telegram bot token");
    if (s.webhookUrl) words.push("webhook address");
    if (s.alertChannel) words.push("alert channel address and token");
    if (s.urlQuery) words.push("query values");
  }
  if (!keepPushTokens && s.pushToken) words.push("push token");
  // Logins, headers, URL credentials and OAuth secrets already have their
  // own left-out line from the parser; only a client certificate has none.
  const never: string[] = [];
  if (s.clientCertificate) never.push("client certificate");
  return [...(words.length ? [`Left out: ${words.join(", ")}.`] : []), ...(never.length ? [`Not imported: ${never.join(", ")}.`] : [])];
}

interface AlertInfo {
  alert: string | null;
  alertDropped: string | null;
  alertFromHealth: boolean;
  mainAlert: string | null;
}

function detailsFor(
  monitor: MonitorPreview,
  ctx: ViewContext,
  duplicate: string | null,
  pair: PairSuggestion | null,
  pairJoined: boolean,
  alertInfo: AlertInfo,
  mainAlreadyInCanary: boolean,
): DetailLine[] {
  const lines: DetailLine[] = [];
  if (monitor.action === "skip") {
    lines.push({ label: "Why not", text: skipReasonText(monitor) });
    return lines;
  }
  const d = monitor.draft;
  if (d === null) return lines;
  const limits = importLimitsFor(ctx.target);
  if (duplicate !== null) lines.push({ label: "Already in Canary", text: `${duplicate} Unticked so the same monitor is not created twice.` });
  if (mainAlreadyInCanary) {
    lines.push({
      label: "Main monitor",
      text: "Its main monitor is already in Canary. Tick it only if you want it on its own.",
    });
  }
  if (d.type === "pull") {
    lines.push({ label: "Check", text: `Every ${interval(d.interval_seconds)}. The shortest interval here is ${intervalName(limits.minIntervalSeconds)}.` });
    lines.push({
      label: "Timeout",
      text: `${secondsText(d.timeout_ms ?? 0)}. The longest wait here is ${secondsText(limits.maxTimeoutMs)}.`,
    });
    const failures = d.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN;
    lines.push({ label: "Down after", text: failures === 1 ? "1 failed check." : `${failures} failed checks in a row.` });
    const port = isPortUrl(d.url ?? null);
    const redirects = d.follow_redirects === true && !ctx.noRedirect.has(monitor.sourceId);
    const weight = monitorBudgetWeight({ ...d, follow_redirects: redirects });
    if (port) {
      lines.push({ label: "Port", text: `Connects to ${displayUrl(d.url ?? "")} and sends nothing.` });
    } else if (redirects) {
      lines.push({
        label: "Redirects",
        text:
          ctx.target === "cloudflare"
            ? "Follows up to 3 redirects. Each check counts as 4 towards the Cloudflare limit."
            : "Follows up to 3 redirects.",
      });
    } else {
      lines.push({
        label: "Redirects",
        text:
          d.follow_redirects === true
            ? `Does not follow redirects, because you turned them off for this import. An address that redirects will show as down.${ctx.target === "cloudflare" ? " Each check counts as 1." : ""}`
            : "Does not follow redirects.",
      });
    }
    if (ctx.target === "cloudflare") lines.push({ label: "Cloudflare limit", text: `This monitor counts as ${weight} of the ${limits.maxPullPerMinute ?? 40} ${port ? "checks" : "web checks"} a minute.` });
    if (d.method !== undefined && d.method !== "GET") lines.push({ label: "Method", text: d.method });
    if (d.basic_auth !== undefined) lines.push({ label: "Login", text: "Set." });
    if (d.request_headers !== undefined) lines.push({ label: "Headers", text: `${d.request_headers.length} set.` });
    if (d.expected_status !== undefined && d.expected_status !== null) lines.push({ label: "Expected answer", text: `HTTP ${d.expected_status}` });
    if (d.keyword !== undefined || d.json_path !== undefined) {
      const readLimit = limits.keywordBodyLimitBytes % (1024 * 1024) === 0 ? `${limits.keywordBodyLimitBytes / (1024 * 1024)} MB` : `${limits.keywordBodyLimitBytes / 1024} KB`;
      const what =
        d.json_path !== undefined
          ? `Checks that “${d.json_path}” in the JSON answer is “${d.json_value}”. An answer longer than ${readLimit} shows as down.`
          : d.keyword_inverted === true
            ? `Down when the text “${d.keyword}” appears in the response body. A page longer than ${readLimit} also shows as down, because Canary cannot read all of it.`
            : `Checks for the text “${d.keyword}” in the response body, reading the first ${readLimit}.`;
      lines.push({
        label: d.json_path !== undefined ? "JSON" : "Keyword",
        text: `${what}${ctx.target === "cloudflare" ? ` Counts toward the ${limits.maxKeywordPerMinute ?? 4} keyword checks a minute on Cloudflare.` : ""}`,
      });
    }
    if (d.ignore_tls === true) lines.push({ label: "Certificate", text: "Accepts unverified certificates." });
  } else {
    lines.push({ label: "Push", text: `Expects a push every ${interval(d.interval_seconds)}${d.grace_seconds > 0 ? `, then waits ${d.grace_seconds} s longer before down` : ""}.` });
    if (d.push_token !== undefined) lines.push({ label: "Push token", text: "Keeps its Uptime Kuma token; senders change only the host." });
    else if (monitor.secrets.pushToken) lines.push({ label: "Push token", text: "Gets a new token; senders must update the host and token." });
  }
  if (d.type === "pull" && monitor.secrets.urlQuery) {
    lines.push({
      label: "Address",
      text: ctx.includeSecrets
        ? `${displayUrl(d.url ?? "")}. Query values are included from the file, but are not shown here.`
        : `${displayUrl(d.url ?? "")}. Query values are left out.`,
    });
  }
  const alert = alertInfo.alert;
  if (alert !== null) {
    let text = alert;
    if (pair !== null && pairJoined && monitor.pairRole === "main" && alertInfo.alertFromHealth) {
      text += ` (from ${pair.healthName})`;
    }
    if (pair !== null && pairJoined && alertInfo.alertDropped !== null) {
      text +=
        monitor.pairRole === "health"
          ? ` This channel (${alertInfo.alertDropped}) is not used if combined; the combined monitor keeps ${alertInfo.mainAlert ?? "the main monitor's channel"}.`
          : ` The Health monitor's alert channel (${alertInfo.alertDropped}) is not used on the combined monitor.`;
    }
    lines.push({ label: "Alerts", text });
  } else if (d.notify_type === undefined && (monitor.secrets.telegramBotToken || monitor.secrets.webhookUrl || monitor.secrets.alertChannel) && !ctx.includeSecrets) {
    lines.push({ label: "Alerts", text: "Alert channel left out; turn on alert channels to include it." });
  } else {
    lines.push({ label: "Alerts", text: "No alert channel." });
  }
  if (monitor.paused) lines.push({ label: "Paused", text: "Starts paused, as it is in Uptime Kuma." });
  if (pair !== null && pairJoined) {
    if (monitor.pairRole === "main") {
      lines.push({ label: "Combined", text: `Combined with “${pair.healthName}” as a health sub-check. Sender steps are shown after import.` });
    } else {
      lines.push({ label: "Combined", text: `Combined into “${pair.mainName}” as its health sub-check; not created on its own.` });
    }
    if (alertInfo.alertDropped !== null) {
      lines.push({
        label: "Changed",
        text: `Alert channel from ${pair.healthName} (${alertInfo.alertDropped}) is not used on the combined monitor.`,
      });
    } else if (monitor.pairRole === "main" && alertInfo.alertFromHealth && alertInfo.alert !== null) {
      lines.push({
        label: "Changed",
        text: `Alert channel from ${pair.healthName} (${alertInfo.alert}) is used on the combined monitor.`,
      });
    }
  }
  for (const change of monitor.changes) lines.push({ label: "Changed", text: translateChange(change, ctx.target) });
  for (const warning of monitor.warnings) {
    if (isCommonWarning(warning)) continue;
    lines.push({ label: "Note", text: translateWarning(warning, monitor, ctx.target), keep: true });
  }
  for (const gap of monitor.gaps) {
    if (gap.startsWith("This monitor is paused in Uptime Kuma")) continue;
    // Certificate expiry notices are on by default in Uptime Kuma: said once
    // in a visible line with the number of monitors, not on every row.
    if (gap.startsWith("Certificate expiry alerts")) continue;
    lines.push({ label: "Left out", text: translateGap(gap), keep: isAlertGap(gap) || isLoginGap(gap) || gap.startsWith(HEADERS_GAP) });
  }
  for (const line of secretsLeftOut(monitor, ctx.includeSecrets, ctx.keepPushTokens)) {
    lines.push({ label: line.startsWith("Left out") ? "Secrets" : "Not imported", text: line });
  }
  return lines;
}


/** Whether the file has a login or headers Canary can take, chosen or not. */
export function hasLoginChoice(m: MonitorPreview): boolean {
  return m.draft?.basic_auth !== undefined || m.draft?.request_headers !== undefined || m.gaps.some((g) => g.startsWith("HTTP basic auth was left out") || g.startsWith("Custom HTTP request headers were left out"));
}

/** The one choice for secrets, named after what the file has. */
export function secretChoice(alerts: boolean, logins: boolean, on: boolean): { label: string; note: string } {
  const [what, secrets] = !logins
    ? ["alert channels", "addresses and tokens"]
    : alerts
      ? ["alert channels, logins and headers", "addresses, tokens and passwords"]
      : ["logins and headers", "passwords and values"];
  return {
    label: `Include ${what}`,
    note: `${what[0]!.toUpperCase()}${what.slice(1)} from the file are ${on ? `added to the monitors, with their ${secrets}` : "left out"}.`,
  };
}

/** The tag on a row: Web, Push, or the source type for an unsupported monitor. */
export function monitorTypeLabel(monitor: MonitorPreview): string {
  const kind = monitor.sourceType.trim().toLowerCase();
  if (kind === "http" || kind === "keyword" || kind === "json-query") return "Web";
  if (kind === "port") return "Port";
  if (kind === "push") return "Push";
  return monitor.sourceType.trim() ? monitor.sourceType.trim().toUpperCase() : "Other";
}

/** The one line under the push-token choice, in whichever position it is. */
export function pushTokenChoiceNote(on: boolean): string {
  return on ? "On: senders only change the server's address." : "Off: senders need a new address and token.";
}

/** A short reason for a monitor that will not be imported. */
export function shortSkipReason(monitor: MonitorPreview): string {
  const reason = monitor.skipReason ?? "Not supported.";
  if (reason.startsWith("Monitor type")) return `${(monitor.sourceType || "This").toUpperCase()} checks aren't supported`;
  if (reason.startsWith("This monitor is inverted")) return "Inverted checks aren't supported";
  if (reason.startsWith("Monitor has no readable name")) return "No readable name";
  if (reason.startsWith("Interval is not")) return "The check interval could not be read";
  if (reason.startsWith("URL is missing")) return "No address";
  if (reason.startsWith("URL is not a valid")) return "Not a valid web address";
  if (reason.startsWith("URL is longer")) return "The address is too long";
  if (reason.startsWith("Timeout could not")) return "The timeout could not be read";
  if (reason.startsWith("Request headers")) return "The headers could not be read";
  if (reason.startsWith("Monitor was skipped because its")) return "The accepted status codes could not be read";
  if (reason.startsWith("ignore_tls")) return "The certificate setting could not be read";
  if (reason.startsWith("HTTP method could not")) return "The HTTP method could not be read";
  if (reason.startsWith("Keyword monitor has no keyword text")) return "No keyword text";
  if (reason.startsWith("Keyword is longer")) return "Keyword too long";
  if (reason.startsWith("Keyword contains control characters")) return "Keyword has control characters";
  if (reason.startsWith("Keyword is not valid Unicode")) return "Keyword is not valid text";
  if (reason.startsWith("Keyword could not be read")) return "Keyword could not be read";
  if (reason.startsWith("Keyword checks cannot use HEAD")) return "Keyword needs GET";
  if (reason.startsWith("JSON checks cannot use HEAD")) return "JSON check needs GET";
  if (reason.startsWith("JSON")) return "Canary can't make the same JSON check";
  if (reason.startsWith("Port cannot be checked")) return "Cloudflare can't reach this host or port";
  if (reason.startsWith("Port")) return "Canary can't make the same port check";
  return "Not supported";
}

export interface LeftOutMonitor {
  name: string;
  reason: string;
}

/** The monitors that were left out, one line each with a short reason. */
export function leftOutMonitors(
  preview: KumaPreview,
  plan: ImportPlanView | undefined,
  run: ImportRun | undefined,
): LeftOutMonitor[] {
  const out: LeftOutMonitor[] = [];
  const seen = new Set<string>();
  const add = (key: string, name: string, reason: string) => {
    if (!name || seen.has(key)) return;
    seen.add(key);
    out.push({ name, reason });
  };
  for (const monitor of preview.monitors) {
    if (monitor.action === "skip") add(`source-${monitor.sourceId}`, monitor.name, shortSkipReason(monitor));
  }
  for (const item of plan?.notSelected ?? []) {
    add(`source-${item.sourceId}`, item.name, /already exists/i.test(item.reason) ? "Already in Canary" : "Not chosen");
  }
  for (const [index, outcome] of (run?.outcomes ?? []).entries()) {
    if (outcome.status === "skipped") {
      add(`run-${outcome.sourceIds[0] ?? index}`, outcome.name, /Already in Canary/i.test(outcome.skipReason ?? "") ? "Already in Canary" : "Skipped by you");
    }
  }
  return out;
}

/**
 * Every difference from Uptime Kuma, once for all, in the preview's own
 * words. With `sourceIds`, only those monitors' differences are included.
 */
export function differencesFor(
  preview: KumaPreview,
  options: {
    target: ImportTarget;
    includeSecrets: boolean;
    keepPushTokens: boolean;
    sourceIds?: ReadonlySet<string>;
    noRedirect?: ReadonlySet<string>;
    joined?: ReadonlySet<string>;
  },
): string[] {
  const noRedirect = options.noRedirect ?? new Set<string>();
  const joined = options.joined ?? new Set<string>();
  const joinable = new Set(preview.pairSuggestions.filter((p) => joined.has(p.id)).map((p) => p.id));
  const ctx: ViewContext = {
    target: options.target,
    includeSecrets: options.includeSecrets,
    keepPushTokens: options.keepPushTokens,
    existing: [],
    noRedirect,
    joined,
    joinable,
  };
  const { views, commonNotes } = buildMonitorViews(preview, ctx);
  const lines: string[] = [];
  const add = (line: string) => {
    if (line && !lines.includes(line)) lines.push(line);
  };
  for (const line of fileNotes(preview, commonNotes)) add(line);
  for (const view of views) {
    if (options.sourceIds !== undefined && !options.sourceIds.has(view.monitor.sourceId)) continue;
    if (noRedirect.has(view.monitor.sourceId) && view.monitor.draft?.type === "pull" && view.monitor.draft.follow_redirects === true) {
      add("Does not follow redirects: an address that redirects will show as down.");
    }
    for (const line of view.details) {
      if (line.label === "Changed" || line.label === "Note" || line.label === "Left out" || line.label === "Not imported" || line.label === "Secrets") {
        add(line.text);
      }
    }
  }
  return lines;
}

/** The differences for what a run created, including what a joined pair dropped. */
export function runDifferences(
  run: ImportRun,
  preview: KumaPreview,
  options: { target: ImportTarget; includeSecrets: boolean; keepPushTokens: boolean },
): string[] {
  const created = new Set(run.outcomes.filter((o) => o.status === "created").flatMap((o) => o.sourceIds));
  const joined = new Set<string>();
  const noRedirect = new Set<string>();
  for (const request of run.requests) {
    if (request.joinedPair !== null) joined.add(request.joinedPair.id);
    if (request.body.type === "pull" && request.body.follow_redirects === false) {
      for (const sourceId of request.sourceIds) {
        if (preview.monitors.find((m) => m.sourceId === sourceId)?.draft?.follow_redirects === true) noRedirect.add(sourceId);
      }
    }
  }
  const lines = differencesFor(preview, { ...options, sourceIds: created, noRedirect, joined });
  const add = (line: string) => {
    if (line && !lines.includes(line)) lines.push(line);
  };
  for (const request of run.requests) {
    for (const gap of request.joinedPair?.droppedFromHealth ?? []) add(translateGap(gap));
  }
  return lines;
}

/** How many monitors will be created without any alert channel. */
export function withoutAlerts(plan: ImportPlanView): number {
  return plan.requests.filter((request) => request.body.notify_type === undefined).length;
}

export interface SenderPart {
  text: string;
  address: string;
  copyLabel: string;
}

export interface SenderRow {
  key: string;
  /** 1 and 2 for a combined pair; null for an ordinary sender. */
  step: number | null;
  name: string;
  parts: SenderPart[];
}

export function pushAddress(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, "")}/api/push/${encodeURIComponent(token)}`;
}

/** A complete shell command, quoted so an address with & pastes safely. */
export function shellCommand(address: string): string {
  return `curl -sS -X POST '${address.replace(/'/g, "'\\''")}'`;
}

/**
 * The result's sender to-do list: one row per sender, in order. A combined
 * pair has the main sender first and the Health sender second, with complete
 * addresses including check, status and ttl.
 */
export function senderRows(run: ImportRun, origin: string): SenderRow[] {
  const rows: SenderRow[] = [];
  run.outcomes.forEach((outcome, index) => {
    if (outcome.status !== "created" || outcome.monitor === undefined || outcome.monitor.type !== "push") return;
    const token = outcome.monitor.push_token;
    if (token === null || token === "") return;
    const request = run.requests[index]!;
    const base = pushAddress(origin, token);
    const pair = request.joinedPair;
    if (pair !== null) {
      const check = encodeURIComponent(pair.subCheckName);
      const ttl = pair.subCheckTtlSeconds;
      rows.push({
        key: `${outcome.monitor.id}-main`,
        step: 1,
        name: pair.mainName,
        parts: [
          { text: "use this command when working", address: shellCommand(base), copyLabel: "Copy command" },
          { text: "or this address", address: base, copyLabel: "Copy address" },
        ],
      });
      rows.push({
        key: `${outcome.monitor.id}-health`,
        step: 2,
        name: pair.healthName,
        parts: [
          { text: "send this command when healthy", address: shellCommand(`${base}?check=${check}&status=up&ttl=${ttl}`), copyLabel: "Copy command" },
          { text: "and this command when not", address: shellCommand(`${base}?check=${check}&status=degraded&ttl=${ttl}`), copyLabel: "Copy command" },
        ],
      });
    } else {
      rows.push({
        key: outcome.monitor.id,
        step: null,
        name: outcome.name,
        parts: [
          { text: "use this command instead", address: shellCommand(base), copyLabel: "Copy command" },
          { text: "or this address", address: base, copyLabel: "Copy address" },
        ],
      });
    }
  });
  return rows;
}

/**
 * Build the row views and the notes that apply to more than one monitor.
 * Repeated left-out/note lines are moved out of individual Details and shown
 * once for the whole file.
 */
export function buildMonitorViews(preview: KumaPreview, ctx: ViewContext): { views: MonitorView[]; commonNotes: string[] } {
  const fileKeys = preview.monitors.map(previewKey).filter((k): k is FileMonitorKey => k !== null);
  const matches = ctx.matched ?? matchFileMonitors(fileKeys, ctx.existing);
  const blockedPairs = blockedPairsFromMatches(preview, matches);
  const views: MonitorView[] = preview.monitors.map((monitor) => {
    const key = previewKey(monitor);
    const matched = matches.get(monitor.sourceId);
    const duplicate = matched !== undefined && key !== null ? duplicateText(key, matched) : null;
    const pair = monitor.pairId !== null ? (preview.pairSuggestions.find((p) => p.id === monitor.pairId) ?? null) : null;
    const pairBlockedByMain = pair !== null && blockedPairs.has(pair.id);
    const pairJoined = pair !== null && !pairBlockedByMain && ctx.joined.has(pair.id) && ctx.joinable.has(pair.id);
    const mainAlreadyInCanary = pairBlockedByMain && monitor.pairRole === "health";
    const draft = monitor.draft;
    const ownAlert = draft !== null ? alertDestination(draft) : null;
    const main = pair ? preview.monitors.find((m) => m.sourceId === pair.mainSourceId) : undefined;
    const health = pair ? preview.monitors.find((m) => m.sourceId === pair.healthSourceId) : undefined;
    const mainAlert = main?.draft ? alertDestination(main.draft) : null;
    const healthAlert = health?.draft ? alertDestination(health.draft) : null;
    let alert = ownAlert;
    let alertDropped: string | null = null;
    let alertFromHealth = false;
    if (pairJoined && pair !== null) {
      if (monitor.pairRole === "main") {
        alert = mainAlert ?? healthAlert;
        alertFromHealth = mainAlert === null && healthAlert !== null;
        alertDropped = mainAlert !== null && healthAlert !== null ? healthAlert : null;
      } else {
        alert = healthAlert;
        alertDropped = mainAlert !== null && healthAlert !== null ? healthAlert : null;
      }
    }
    const alertNote = alertLossFromParts({
      gaps: monitor.gaps,
      warnings: monitor.warnings,
      keptChannels: draft?.notify_type !== undefined ? 1 : 0,
      alertDropped: pairJoined && monitor.pairRole === "health" ? alertDropped : null,
    });
    const group: RowGroup = monitor.action === "skip" ? "cant" : needsLook(monitor, duplicate, ctx.target, alertNote, mainAlreadyInCanary) ? "look" : "ready";
    return {
      monitor,
      group,
      duplicate,
      what: whatText(monitor, alert),
      note: shortNote(monitor, ctx, duplicate, pairJoined, pair, alertNote, mainAlreadyInCanary),
      details: detailsFor(monitor, ctx, duplicate, pair, pairJoined, { alert, alertDropped, alertFromHealth, mainAlert }, mainAlreadyInCanary),
      alert,
      alertDropped,
      alertFromHealth,
      pair,
      pairJoined,
      pairBlockedByMain,
      mainAlreadyInCanary,
    };
  });
  // A left-out or note line that appears for two or more monitors is said once.
  const counts = new Map<string, number>();
  for (const view of views) {
    for (const line of view.details) {
      if (line.label !== "Left out" && line.label !== "Note") continue;
      counts.set(line.text, (counts.get(line.text) ?? 0) + 1);
    }
  }
  const commonNotes: string[] = [];
  const seenCommon = new Set<string>();
  // Warnings that are true for many monitors (a push monitor before its first
  // push, retries before an alert) are said once for the whole file.
  for (const view of views) {
    for (const warning of view.monitor.warnings) {
      if (!isCommonWarning(warning)) continue;
      const text = translateWarning(warning, view.monitor, ctx.target);
      if (!seenCommon.has(text)) {
        seenCommon.add(text);
        commonNotes.push(text);
      }
    }
  }
  for (const view of views) {
    view.details = view.details.filter((line) => {
      if (line.label !== "Left out" && line.label !== "Note") return true;
      if ((counts.get(line.text) ?? 0) < 2) return true;
      if (!seenCommon.has(line.text)) {
        seenCommon.add(line.text);
        commonNotes.push(line.text);
      }
      // Alert lines stay on each row's Details, even when several share them.
      return line.keep === true;
    });
  }
  return { views, commonNotes };
}

/** The notes that are true for the whole file, said once. */
export function fileNotes(preview: KumaPreview, commonNotes: readonly string[]): string[] {
  const notes: string[] = [];
  const add = (text: string) => {
    if (!notes.includes(text)) notes.push(text);
  };
  add("Monitor history is not imported.");
  for (const gap of preview.gaps) add(translateGap(gap));
  for (const warning of preview.warnings) {
    if (warning.startsWith("This import,") || warning.startsWith("This plan") || /history is not imported/i.test(warning)) continue;
    add(translateWarning(warning, preview.monitors[0] ?? ({} as MonitorPreview), preview.target));
  }
  for (const note of commonNotes) add(note);
  return notes;
}

/**
 * Every kind of difference the importer can report, with where the page says
 * it. The test compares this table with the importer's own messages, so a new
 * kind cannot reach the page without words.
 */
export interface DifferenceKind {
  id: string;
  type: "change" | "gap" | "warning" | "page";
  /** The change field, or the static start of the importer's message. */
  match: string;
  /** A sample message, or a MonitorChange as JSON for a change. */
  sample: string;
  where: string;
  /** Words the page must show for this kind. */
  expect: string;
  /** A static part that must also be in the importer's message, when the prefix is shared. */
  contains?: string;
  /** This kind changes which alert messages are sent, or where. */
  alerting?: boolean;
  /** The short sentence on a row in Needs a look for this kind. */
  rowNote?: string;
  /** Said once in a visible line with a count, leaving rows Ready. */
  aggregate?: boolean;
}

const changeKind = (field: string, change: MonitorChange, where: string, expect: string): DifferenceKind => ({
  id: `change-${field}`,
  type: "change",
  match: field,
  sample: JSON.stringify(change),
  where,
  expect,
});
const gapKind = (id: string, match: string, sample: string, where: string, expect: string, contains?: string): DifferenceKind => ({
  id: `gap-${id}`,
  type: "gap",
  match,
  sample,
  where,
  expect,
  ...(contains === undefined ? {} : { contains }),
});
const warningKind = (id: string, match: string, sample: string, where: string, expect: string, contains?: string): DifferenceKind => ({
  id: `warning-${id}`,
  type: "warning",
  match,
  sample,
  where,
  expect,
  ...(contains === undefined ? {} : { contains }),
});

const RAW_DIFFERENCE_KINDS: readonly DifferenceKind[] = [
  changeKind("interval_seconds", { field: "interval_seconds", from: 20, to: 60, reason: "" }, "row note, Details, What's different", "Checks every minute instead of every 20 s"),
  changeKind("timeout_ms", { field: "timeout_ms", from: 48000, to: 8000, reason: "" }, "row note, Details, What's different", "Gives up after 8 s instead of 48 s"),
  changeKind("name", { field: "name", from: 250, to: 200, reason: "" }, "row note, Details, What's different", "Name shortened to 200 characters."),
  changeKind("url", { field: "url", from: "URL with query parameters", to: "https://example.test/", reason: "" }, "row note, Details, What's different", "Query values are left out"),
  changeKind("method", { field: "method", from: "POST", to: "GET", reason: "" }, "row note, Details, What's different", "Checks with GET instead of POST"),
  changeKind("expected_status", { field: "expected_status", from: '["200-299","401"]', to: null, reason: "" }, "Needs a look row note, Details, What's different", "Uptime Kuma accepted 200-299 and 401; Canary will accept any 2xx response and show other answers as down."),
  changeKind("grace_seconds", { field: "grace_seconds", from: { maxretries: 1, retry_interval: 10 }, to: 10, reason: "" }, "rhythm line, Details, What's different", "Waits 10 s longer before a missed push counts as down."),
  changeKind("failures_for_down", { field: "failures_for_down", from: 16, to: 10, reason: "" }, "row note, Details, What's different", "Down after 10 failed checks in a row instead of 16, the most Canary counts."),
  changeKind("remind_hours", { field: "remind_hours", from: { checks: 10, seconds: 600 }, to: 1, reason: "" }, "row note, Details, What's different", "Canary repeats the alert every 1 h. Uptime Kuma did after 10 failed checks in a row, about every 10"),
  gapKind("channel-refused", 'Alert channel "', 'Alert channel "Example" was not imported: its access token is missing.', "Details, What's different", 'Alert channel "Example" was not imported: its access token is missing.', '" was not imported: '),
  gapKind("channel-not-opted", 'Alert channel "', 'Alert channel "Example" was left out because its address or token is a secret and secrets were not opted in.', "Details, What's different", "Alert channel left out; turn on alert channels to include it.", '" was left out because '),
  gapKind("channel-options", 'Alert channel "', 'Alert channel "Example" is imported without the icon.', "Details, What's different", 'Alert channel "Example" is imported without the icon.', '" is imported without '),
  gapKind("port-certificate", "The port's certificate", "The port's certificate (smtp_security) is not checked; Canary only checks that the port is open.", "Needs a look note, Details, What's different", "Only the port is checked, not its certificate."),
  gapKind("joined-reminders", "The reminders of the Health monitor", "The reminders of the Health monitor are not used on the joined monitor; they go with its alert channel.", "What's different", "The Health monitor's reminders are not used on the combined monitor."),
  warningKind("json-lists", "JSON path: Uptime Kuma also looks inside lists", "JSON path: Uptime Kuma also looks inside lists by itself; Canary needs the item's number, as in items.0.name, and shows down without it. A number where the answer has no list shows as down too.", "Details, What's different", "Canary needs the item's number"),
  gapKind("notification-missing", "Notification", "Notification 9 linked to this monitor was not found in the import source.", "Details, What's different", "An alert channel linked to a monitor was not found in the file.", "was not found in the import source"),
  gapKind("notification-unreadable", 'Notification "', 'Notification "Example" could not be read (config is not valid JSON) and was not imported.', "Details, What's different", 'Alert channel "Example" could not be read and was not imported.', "could not be read"),
  gapKind("notification-inactive", 'Notification "', 'Notification "Example" is inactive and was not imported.', "Details, What's different", 'Alert channel "Example" is inactive and was not imported.', "is inactive"),
  gapKind("notification-active-flag", 'Notification "', 'Notification "Example" has an unreadable active flag and was treated as active.', "Details, What's different", 'Alert channel "Example" has an unreadable active setting; it was treated as active.', "unreadable active flag"),
  gapKind("notification-unsupported", 'Notification "', 'Notification "Example" uses provider "slack", which Canary does not support.', "Details, What's different", 'Alert channel "Example" uses a service Canary does not support and was not imported.', "which Canary does not support"),
  gapKind("telegram-protected", "Telegram protected content (telegramProtectContent) not imported for notification", 'Telegram protected content (telegramProtectContent) not imported for notification "Example"; Canary\'s messages can be forwarded and saved.', "Details, What's different", "Protected Telegram messages are not imported."),
  gapKind("telegram-template", "Telegram custom template not imported for notification", 'Telegram custom template not imported for notification "Example"; Canary sends its default message.', "Details, What's different", "A custom Telegram message template is not imported; Canary sends its default message."),
  gapKind("telegram-server", "Custom Telegram server URL not imported for notification", 'Custom Telegram server URL not imported for notification "Example".', "Details, What's different", "A custom Telegram server is not imported."),
  gapKind("telegram-missing-token", 'Telegram notification "', 'Telegram notification "Example" is missing a bot token and was not imported.', "Details, What's different", "A Telegram alert channel is missing its bot token and was not imported.", "missing a bot token"),
  gapKind("telegram-not-opted", 'Telegram notification "', 'Telegram notification "Example" was not included because its bot token is a secret and secrets were not opted in.', "Details, What's different", "Alert channel left out; turn on alert channels to include it.", "was not included because"),
  gapKind("telegram-bot-too-long", 'Telegram bot token for notification "', 'Telegram bot token for notification "Example" exceeds Canary\'s 512-character limit and was not imported.', "Details, What's different", "A Telegram bot token is too long for Canary and was not imported."),
  gapKind("telegram-missing-chat", 'Telegram notification "', 'Telegram notification "Example" is missing a chat ID and was not imported.', "Details, What's different", "A Telegram alert channel is missing its chat ID and was not imported.", "missing a chat ID"),
  gapKind("telegram-chat-too-long", 'Telegram chat ID for notification "', 'Telegram chat ID for notification "Example" exceeds Canary\'s 128-character limit and was not imported.', "Details, What's different", "A Telegram chat ID is too long for Canary and was not imported."),
  gapKind("telegram-thread-too-long", 'Telegram thread ID for notification "', 'Telegram thread ID for notification "Example" exceeds Canary\'s 128-character limit and was not imported.', "Details, What's different", "A Telegram topic ID is too long for Canary and was not imported."),
  gapKind("additional-notification", 'Additional notification "', 'Additional notification "Example" was not imported; Canary supports one notification per monitor.', "Details, What's different", 'Alert channel "Example" was not imported; Canary supports one alert channel per monitor.'),
  gapKind("webhook-method", 'Webhook HTTP method "', 'Webhook HTTP method "PUT" not imported for notification "Example"; Canary sends POST.', "Details, What's different", "A webhook that uses a method other than POST is sent as POST instead."),
  gapKind("webhook-content-type", 'Webhook content type "', 'Webhook content type "form" not imported for notification "Example"; Canary sends JSON.', "Details, What's different", "A webhook that sends a different content type is sent JSON instead."),
  gapKind("webhook-body", "Custom webhook body not imported for notification", 'Custom webhook body not imported for notification "Example"; Canary sends its default JSON body.', "Details, What's different", "A custom webhook message body is not imported; Canary sends its default JSON body."),
  gapKind("webhook-headers", "Webhook additional headers not imported for notification", 'Webhook additional headers not imported for notification "Example".', "Details, What's different", "Custom webhook headers are not imported."),
  gapKind("webhook-missing-url", 'Webhook notification "', 'Webhook notification "Example" is missing a URL and was not imported.', "Details, What's different", "A webhook alert channel is missing its address and was not imported.", "missing a URL"),
  gapKind("webhook-not-opted", 'Webhook notification "', 'Webhook notification "Example" was not included because its URL is a secret and secrets were not opted in.', "Details, What's different", "Alert channel left out; turn on alert channels to include it.", "was not included because"),
  gapKind("webhook-invalid-url", 'Webhook notification "', 'Webhook notification "Example" has an invalid URL and was not imported.', "Details, What's different", "A webhook alert channel has an invalid address and was not imported.", "invalid URL"),
  gapKind("webhook-credentials", 'Webhook notification "', 'Webhook notification "Example" was not imported because its URL contains credentials.', "Details, What's different", "A webhook alert channel has a username and password and was not imported.", "URL contains credentials"),
  warningKind("webhook-credentials", 'Webhook URL for notification "', 'Webhook URL for notification "Example" contains a username and password; fetch rejects such URLs, so Canary could not deliver alerts to it.', "Needs a look note, Details, What's different", "The webhook address has a username and password; Canary cannot send alerts to it."),
  gapKind("maintenance-titles", "Maintenance windows are not imported (", "Maintenance windows are not imported (Weekly); add them under Maintenance in Canary, or alerts will fire during them.", "Details, What's different", "Maintenance windows are not imported"),
  gapKind("maintenance-under", "This monitor was under maintenance when the backup was made", "This monitor was under maintenance when the backup was made; maintenance windows are not imported, so alerts will fire during them. Add them under Maintenance in Canary.", "Details, What's different", "under maintenance"),
  gapKind("status-page-groups", "Status-page groups not imported:", "Status-page groups not imported: Example; Canary monitor groups are set on each monitor's edit page.", "Details, What's different", "Status-page groups not imported: Example"),
  gapKind("status-page-groups-global", "Status-page groups are not imported:", "Status-page groups are not imported: Example; Canary monitor groups are set on each monitor's edit page.", "What's different", "Status-page groups are not imported: Example"),
  gapKind("monitor-group", "Monitor group membership is not imported", "Monitor group membership is not imported; set a group on the monitor's edit page in Canary.", "Details, What's different", "Monitor group is not imported"),
  gapKind("repeat-alerts", "Repeat alerts after every", "Repeat alerts after every 3 consecutive down checks (resend_interval) are not imported, because no alert channel is.", "Details, What's different", "Repeated alerts while down are not imported, because this monitor has no alert channel."),
  gapKind("resend-unreadable", "resend_interval could not be read", "resend_interval could not be read and was not imported.", "Details, What's different", "The repeat-alert setting could not be read and was not imported."),
  gapKind("auth-unreadable", "auth_method could not be read", "auth_method could not be read and was not imported.", "Details, What's different", "The login method could not be read and was not imported."),
  gapKind("basic-auth-unreadable", "Basic-auth credentials", "Basic-auth credentials (basic_auth_*) could not be read and were not imported.", "Details, What's different", "Login details could not be read and were not imported."),
  gapKind("ntlm", "NTLM authentication", 'NTLM authentication (auth_method "ntlm") is not supported by Canary and was not imported.', "Details, What's different", "NTLM login is not supported and was not imported."),
  gapKind("basic-auth", "HTTP basic auth was not imported.", "HTTP basic auth was not imported. It has no user name.", "Needs a look note, Details, What's different", "The login is not imported. It has no user name."),
  gapKind("basic-auth-not-opted", "HTTP basic auth was left out", "HTTP basic auth was left out because secrets were not opted in.", "Needs a look note, Details, What's different", "Login left out; turn on logins to include it."),
  gapKind("oauth2-cc", "OAuth2 client-credentials authentication", 'OAuth2 client-credentials authentication (auth_method "oauth2-cc") is not supported by Canary and was not imported.', "Details, What's different", "OAuth2 client-credentials login is not supported and was not imported."),
  gapKind("mtls", "Mutual TLS authentication", 'Mutual TLS authentication (auth_method "mtls") is not supported by Canary and was not imported.', "Details, What's different", "Client-certificate login is not supported and was not imported."),
  gapKind("auth-other", "Authentication method", 'Authentication method "digest" (auth_method) is not supported by Canary and was not imported.', "Details, What's different", "This login method is not supported and was not imported."),
  gapKind("oauth-secret", "The OAuth2 client secret is not imported.", "The OAuth2 client secret is not imported.", "Details, What's different", "The OAuth2 client secret is not imported."),
  gapKind("tls-ca", "Custom certificate authority", "Custom certificate authority (tls_ca) is not imported; a certificate it signed may show as down.", "Needs a look note, Details, What's different", "A custom certificate authority is not imported"),
  gapKind("proxy", "Proxy (proxy_id) is not imported", "Proxy (proxy_id) is not imported; the target may be reachable only through the proxy.", "Needs a look note, Details, What's different", "A proxy is not imported"),
  gapKind("proxy-unreadable", "Proxy (proxy_id) could not be read", "Proxy (proxy_id) could not be read and was not imported.", "Needs a look note, Details, What's different", "The proxy setting could not be read and was not imported."),
  gapKind("certificate-expiry", "Certificate expiry alerts", "Certificate expiry alerts (expiry_notification) are not imported; Canary does not watch this certificate.", "Details, What's different", "Certificate expiry alerts are not imported; Canary does not watch this certificate."),
  gapKind("retry-interval", "Retry interval", "Retry interval 10 s (retry_interval) is not imported.", "Details, What's different", "A separate retry interval is not imported; Canary checks again at the normal interval."),
  gapKind("retry-interval-unreadable", "retry_interval could not be read and was not imported.", "retry_interval could not be read and was not imported.", "Details, What's different", "The retry interval could not be read and was not imported."),
  gapKind("request-body", "Request body is not imported", "Request body is not imported; Canary does not send request bodies.", "Details, What's different", "Request bodies are not imported."),
  gapKind("request-body-unreadable", "Request body could not be read", "Request body could not be read and was not imported.", "Details, What's different", "The request body could not be read and was not imported."),
  gapKind("conditions", "Result conditions", "Result conditions (conditions) are not imported.", "Details, What's different", "Result conditions are not imported."),
  gapKind("cache-bust", "Cache busting", "Cache busting (cache_bust) is not imported; the URL is checked without it.", "Details, What's different", "Cache busting is not imported; the address is checked without it."),
  gapKind("ip-family", "IP family preference", "IP family preference (ip_family) is not imported.", "Details, What's different", "An IP family preference is not imported."),
  gapKind("retry-status-only", "retry_only_on_status_code_failure", "retry_only_on_status_code_failure is not imported.", "Details, What's different", "Retrying only on status-code failures is not imported."),
  gapKind("remote-browser", "Remote browser", "Remote browser (remote_browser) is not imported; the check runs as a plain HTTP request.", "Details, What's different", "A remote browser is not imported; the check runs as a plain request."),
  gapKind("oauth-audience", "OAuth2 audience", "OAuth2 audience (oauth_audience) is not imported.", "Details, What's different", "An OAuth2 audience is not imported."),
  gapKind("domain-expiry", "Domain expiry alerts", "Domain expiry alerts (domain_expiry_notification) are not imported.", "Details, What's different", "Domain expiry alerts are not imported."),
  gapKind("maxretries-unreadable-push", "maxretries could not be read; no grace period", "maxretries could not be read; no grace period was set.", "Details, What's different", "The retries could not be read; no grace period was set."),
  gapKind("retry-interval-unreadable-grace", "retry_interval could not be read; the interval", "retry_interval could not be read; the interval was used for the grace period.", "Details, What's different", "The retry interval could not be read; the check interval was used instead."),
  warningKind("push-retries", "Uptime Kuma 2.2.0 spends this monitor's", "Uptime Kuma 2.2.0 spends this monitor's 1 retry on status=down pushes, and on its own checks while pending, before it alerts, so it alerts after at most 2 status=down pushes in a row; Canary marks the monitor down and alerts on the first status=down push. (Uptime Kuma 1.23.16 also alerted on the first.)", "What's different", "Canary marks a monitor down on the first status=down push; Uptime Kuma waited through retries first."),
  gapKind("paused", "This monitor is paused in Uptime Kuma.", "This monitor is paused in Uptime Kuma. The create API has no paused field, so the plan marks it paused: the import page creates it and pauses it right away.", "row note, Details", "Starts paused, as it is in Uptime Kuma."),
  gapKind("push-token-not-chosen", "The Uptime Kuma push token cannot be kept because keeping push tokens was not chosen", "The Uptime Kuma push token cannot be kept because keeping push tokens was not chosen, so a new token will be issued and senders must be updated.", "Details, What's different", "Push token left out, so Canary issues a new one and senders must be updated."),
  gapKind("push-token-invalid", "The Uptime Kuma push token cannot be kept: it must be", "The Uptime Kuma push token cannot be kept: it must be 10 to 32 characters from letters, digits, '_' and '-', so a new token will be issued and senders must be updated.", "Details, What's different", "The Uptime Kuma push token cannot be kept here, so Canary issues a new one and senders must be updated."),
  gapKind("push-token-unreadable", "The Uptime Kuma push token could not be read", "The Uptime Kuma push token could not be read; Canary issues a new token anyway.", "Details, What's different", "The push token could not be read, so Canary issues a new one."),
  warningKind("push-first", "Until its sender pushes to Canary", "Until its sender pushes to Canary for the first time, this monitor shows no data and raises no alert, even if the sender has stopped. Point the sender at Canary and check that the monitor shows a state.", "What's different", "A push monitor shows no data until its sender pushes once."),
  warningKind("url-credentials", "The URL contains a username and password", "The URL contains a username and password; Canary's checks cannot send URL credentials, so this monitor may show as down.", "Needs a look note, Details, What's different", "The address has a username and password; Canary does not send those, so this monitor may show as down."),
  gapKind("url-credentials", "URL credentials are not imported.", "URL credentials are not imported.", "Details, What's different", "URL credentials are not imported."),
  gapKind("maxredirects", "maxredirects", "maxredirects 10 is not imported; Canary follows at most 3 redirect hops.", "Details, What's different", "Follows at most 3 redirects instead of 10."),
  warningKind("ignore-tls-node", "This monitor ignores TLS certificate errors in Uptime Kuma (ignore_tls); it is imported", "This monitor ignores TLS certificate errors in Uptime Kuma (ignore_tls); it is imported with ignore_tls, so Canary does not verify its certificate either.", "Details, What's different", "Accepts unverified certificates, as it did in Uptime Kuma."),
  warningKind("ignore-tls-cloudflare", "This monitor ignores TLS certificate errors in Uptime Kuma (ignore_tls); Canary cannot skip", "This monitor ignores TLS certificate errors in Uptime Kuma (ignore_tls); Canary cannot skip certificate verification on Cloudflare, so a self-signed or invalid certificate will show as down. Only the Docker/Node target can import it with ignore_tls. The plan marks it with ignoreTls.", "Needs a look note, Details, What's different", "Cloudflare always checks certificates, so a self-signed certificate will show as down."),
  warningKind("private-host", 'Target host "', 'Target host "192.168.1.50" is a private or local address; Cloudflare cannot reach it.', "Needs a look note, Details, What's different", "a private or local address; Cloudflare cannot reach it."),
  gapKind("headers", "Custom HTTP request headers were not imported.", "Custom HTTP request headers were not imported. Header 1: its value is not text.", "Needs a look note, Details, What's different", "The request headers are not imported. Header 1: its value is not text."),
  gapKind("headers-not-opted", "Custom HTTP request headers were left out", "Custom HTTP request headers were left out because secrets were not opted in.", "Needs a look note, Details, What's different", "Request headers left out; turn on headers to include them."),
  warningKind("keyword-json", "Keyword: Uptime Kuma searches", "Keyword: Uptime Kuma searches a JSON answer without the spaces between its parts and with \\ codes such as \\u00e9 read; Canary searches it as sent. Check that this text appears that way in the answer.", "Needs a look note (inverted), Details, What's different", "Canary searches it as sent"),
  warningKind("login-server", "The login or headers go only to", "The login or headers go only to this address's own server, not on after a redirect to another. Canary does not copy this monitor to a backup Canary.", "Details, What's different", "Canary does not copy this monitor to a backup Canary."),
  warningKind("login-http", "The login or headers are not encrypted", "The login or headers are not encrypted: the address starts with http://, so anyone on the way to it can read them. Use https:// if the server has it.", "Details, What's different", "anyone on the way to it can read them"),
  warningKind("login-certificate", "The login or headers go over an unverified certificate", "The login or headers go over an unverified certificate: anyone who can intercept the connection can read them.", "Details, What's different", "anyone who can intercept the connection can read them"),
  gapKind("maxretries-unreadable", "maxretries could not be read and is not imported", "maxretries could not be read and is not imported; Canary marks a pull monitor down after 2 consecutive failures.", "Details, What's different", "The retries could not be read; Canary marks a web monitor down after two failed checks in a row.", "could not be read and is not imported"),
  warningKind("multiple-pairs", "Multiple push monitors match", 'Multiple push monitors match "watchdog - example" and its "Health" suffix; no pair was suggested. Confirm names before merging.', "What's different", "no pair was suggested"),
  warningKind("url-paths", "URL paths are imported as written", "URL paths are imported as written; if a path contains a token, it is sent with the monitor.", "What's different", "URL paths are imported as written; a token in a path is sent with the monitor."),
  gapKind("joined-grace", "The grace period of", 'The grace period of 10 s from "Health"\'s retries is not kept on the joined monitor; the suggested ttl=60 covers it.', "Details, What's different", "The Health monitor's retry wait is covered by the sub-check timeout."),
  gapKind("joined-token", "The push token cannot be kept on the joined monitor", 'The push token cannot be kept on the joined monitor: "Health"\'s sender must push to "Main"\'s token with check=health (see the sender change).', "Details, What's different", "The Health monitor's own push token is not kept; its sender uses the main token instead."),
  gapKind("joined-paused", "Health half paused", 'Health half paused: the joined monitor follows "Main" and is not paused.', "Details, What's different", "The Health half was paused; the combined monitor follows the main one."),
  { id: "page-budget-over", type: "page", match: "", sample: "Over the Cloudflare limit: 44 web checks a minute.", where: "top notice when the choice does not fit", expect: "Over the Cloudflare limit" },
  { id: "page-no-alerts", type: "page", match: "", sample: "12 monitors will have no alerts.", where: "line above the list", expect: "monitors will have no alerts" },
  { id: "page-pair-alert-dropped", type: "page", match: "", sample: "Alert channel from Watchdog - Example Health (Webhook · hooks.example.test) is not used on the combined monitor.", where: "Health row note, Details, What's different", expect: "Alert channel from" },
  { id: "page-pair-alert-kept", type: "page", match: "", sample: "Alert channel from Watchdog - Example Health (Telegram · chat 100200300) is used on the combined monitor.", where: "Main row Details, What's different", expect: "is used on the combined monitor." },
  { id: "page-redirects-off", type: "page", match: "", sample: "Does not follow redirects: an address that redirects will show as down.", where: "row note, Details, What's different", expect: "Does not follow redirects: an address that redirects will show as down." },
  { id: "page-paused", type: "page", match: "", sample: "Starts paused, as it is in Uptime Kuma.", where: "row note, Details", expect: "Starts paused, as it is in Uptime Kuma." },
  { id: "page-no-alert-channel", type: "page", match: "", sample: "No alert channel.", where: "Details", expect: "No alert channel." },
  { id: "page-alert-loss", type: "page", match: "", sample: "1 of 2 alert channels imported", where: "row note (Needs a look), Details, What's different", expect: "1 of 2 alert channels imported" },
  { id: "page-keyword-budget", type: "page", match: "", sample: "Over the Cloudflare limit: 5 keyword checks a minute.", where: "top notice when the choice does not fit", expect: "keyword checks a minute" },
  { id: "page-certificate-expiry", type: "page", match: "", sample: "12 monitors won't alert when the certificate expires.", where: "visible line above the list", expect: "won't alert when the certificate expires" },
];

const ALERTING_NOTES: Readonly<Record<string, string>> = {
  "change-expected_status": "",
  "gap-channel-refused": "Alert channel not imported",
  "gap-channel-not-opted": "Alert channel left out",
  "gap-channel-options": "Alert options not imported",
  "gap-notification-missing": "Alert channel missing from file",
  "gap-notification-unreadable": "Alert channel could not be read",
  "gap-notification-inactive": "Alert channel is inactive",
  "gap-notification-active-flag": "Alert channel setting could not be read",
  "gap-notification-unsupported": "Alert service not supported",
  "gap-telegram-protected": "Telegram protected content not imported",
  "gap-telegram-template": "Telegram template not imported",
  "gap-telegram-server": "Telegram server not imported",
  "gap-telegram-missing-token": "Alert channel incomplete",
  "gap-telegram-not-opted": "Alert channel left out",
  "gap-telegram-bot-too-long": "Alert channel too long",
  "gap-telegram-missing-chat": "Alert channel incomplete",
  "gap-telegram-chat-too-long": "Alert channel too long",
  "gap-telegram-thread-too-long": "Alert channel too long",
  "gap-additional-notification": "Alert channel not imported",
  "gap-webhook-method": "Webhook format not imported",
  "gap-webhook-content-type": "Webhook format not imported",
  "gap-webhook-body": "Webhook format not imported",
  "gap-webhook-headers": "Webhook format not imported",
  "gap-webhook-missing-url": "Alert channel incomplete",
  "gap-webhook-not-opted": "Alert channel left out",
  "gap-webhook-invalid-url": "Alert channel address invalid",
  "gap-webhook-credentials": "Alert channel needs login",
  "warning-webhook-credentials": "Alert webhook needs login",
  "gap-certificate-expiry": "Certificate expiry alerts not imported",
  "gap-domain-expiry": "Domain expiry alerts not imported",
  "gap-repeat-alerts": "Repeated alerts not imported",
  "gap-resend-unreadable": "Repeated alerts setting could not be read",
  "page-pair-alert-dropped": "",
  "page-alert-loss": "",
  "page-certificate-expiry": "",
};

export const DIFFERENCE_KINDS: readonly DifferenceKind[] = RAW_DIFFERENCE_KINDS.map((entry) => {
  if (!(entry.id in ALERTING_NOTES)) return entry;
  const note = ALERTING_NOTES[entry.id]!;
  return {
    ...entry,
    alerting: true,
    ...(note === "" ? {} : { rowNote: note }),
    ...(entry.id === "gap-certificate-expiry" ? { aggregate: true } : {}),
  };
});

/** Whether a difference kind changes which alert messages are sent or where. */
export function isAlertingKind(entry: DifferenceKind): boolean {
  return entry.alerting === true;
}

export function differenceKindText(entry: DifferenceKind): string {
  if (entry.type === "page") return entry.sample;
  if (entry.type === "change") return translateChange(JSON.parse(entry.sample) as MonitorChange, "cloudflare");
  if (entry.type === "warning") {
    const target: ImportTarget = entry.sample.includes("it is imported with ignore_tls") ? "node" : "cloudflare";
    return translateWarning(entry.sample, {} as MonitorPreview, target);
  }
  return translateGap(entry.sample);
}
