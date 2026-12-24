// Turns the parser's preview into the words the import page shows: what each
// row says in one line, its one short note, what sits behind Details, and the
// notes that are true for several monitors and are said once.

import { every } from "./format.ts";
import { alertDestination, duplicateReason, monitorBudgetWeight, type ImportPlanView, type ImportRun } from "./import.ts";
import type { ApiMonitor } from "./types.ts";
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
}

export interface MonitorView {
  monitor: MonitorPreview;
  group: RowGroup;
  duplicate: string | null;
  what: string;
  note: string;
  details: DetailLine[];
  alert: string | null;
  pair: PairSuggestion | null;
  pairJoined: boolean;
}

export interface ViewContext {
  target: ImportTarget;
  includeSecrets: boolean;
  keepPushTokens: boolean;
  existing: readonly ApiMonitor[];
  noRedirect: ReadonlySet<string>;
  joined: ReadonlySet<string>;
  joinable: ReadonlySet<string>;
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

function translateChange(change: MonitorChange, target: ImportTarget): string {
  const limits = importLimitsFor(target);
  switch (change.field) {
    case "interval_seconds":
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
  if (gap.startsWith("maxretries ")) {
    const n = /^maxretries (\d+)/.exec(gap)?.[1];
    if (gap.includes("pull monitor")) {
      const failures = Number(n) + 1;
      return `Uptime Kuma alerted after ${failures} failed ${failures === 1 ? "check" : "checks"}; Canary marks down after two failed checks in a row.`;
    }
    return "Uptime Kuma waited through retries before alerting; Canary alerts on the first failed push.";
  }
  if (gap.startsWith("maxredirects ")) {
    const n = /^maxredirects (\d+)/.exec(gap)?.[1];
    return `Follows at most 3 redirects instead of ${n ?? "more"}.`;
  }
  if (gap.startsWith("HTTP basic auth is not supported")) return "Basic auth is not imported.";
  if (gap.startsWith("Request body is not imported")) return "Request bodies are not imported.";
  if (gap.startsWith("Request headers") || gap.includes("request headers")) return "Custom request headers are not imported.";
  if (gap.startsWith("Certificate expiry alerts")) return "Certificate expiry alerts are not imported; Canary does not watch certificate expiry.";
  if (gap.startsWith("Maintenance windows are not imported")) return `${stripFields(gap)}`;
  if (gap.startsWith("Status-page groups are not imported")) return stripFields(gap);
  if (gap.startsWith("Status-page groups not imported")) return stripFields(gap);
  if (gap.startsWith("Monitor group membership is not imported")) return "Monitor group is not imported; set a group on the monitor's edit page in Canary.";
  if (gap.startsWith("Repeat alerts after every")) return "Repeated alerts while down are not imported.";
  if (gap.startsWith("Telegram protected content")) return "Protected Telegram messages are not imported.";
  if (gap.startsWith("Telegram custom template")) return "A custom Telegram message template is not imported; Canary sends its default message.";
  if (gap.startsWith("Custom Telegram server URL")) return "A custom Telegram server is not imported.";
  if (gap.startsWith("Webhook HTTP method") || gap.startsWith("Webhook content type") || gap.startsWith("Custom webhook body") || gap.startsWith("Webhook additional headers")) {
    return `${stripFields(gap)}`;
  }
  if (gap.startsWith("Additional notification")) return "Only one alert channel per monitor is imported.";
  if (gap.startsWith("The OAuth2 client secret")) return "The OAuth2 client secret is not imported.";
  if (gap.includes("authentication") || gap.includes("auth_method")) return "This login method is not imported.";
  if (gap.startsWith("Custom certificate authority")) return "A custom certificate authority is not imported; a certificate it signed may show as down.";
  if (gap.startsWith("Proxy")) return "A proxy is not imported; the address may only be reachable through it.";
  if (gap.startsWith("Retry interval")) return "A separate retry interval is not imported.";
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
  if (reason.startsWith("Monitor type")) return `${(monitor.sourceType || "This").toUpperCase()} checks aren't supported. Canary checks web addresses and receives pushes.`;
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
  return stripFields(reason);
}

function isPrivateWarning(monitor: MonitorPreview): boolean {
  return monitor.warnings.some((w) => w.includes("is a private or local address"));
}

function isCertificateWarning(monitor: MonitorPreview): boolean {
  return monitor.warnings.some((w) => w.startsWith("This monitor ignores TLS certificate errors"));
}

function needsLook(monitor: MonitorPreview, duplicate: string | null, target: ImportTarget): boolean {
  if (monitor.action !== "create") return false;
  if (duplicate !== null) return true;
  if (isPrivateWarning(monitor)) return true;
  if (isCertificateWarning(monitor) && target === "cloudflare") return true;
  if (monitor.warnings.some((w) => w.startsWith("The URL contains a username and password") || w.startsWith("Webhook URL for notification"))) return true;
  return false;
}

function shortNote(monitor: MonitorPreview, ctx: ViewContext, duplicate: string | null, pairJoined: boolean, pair: PairSuggestion | null): string {
  if (monitor.action === "skip") return "Not supported";
  if (duplicate !== null) return "Already in Canary";
  if (pairJoined && monitor.pairRole === "health" && pair !== null) return `Combined with “${pair.mainName}”`;
  if (isPrivateWarning(monitor)) return "Private address not reachable";
  if (isCertificateWarning(monitor) && ctx.target === "cloudflare") return "Certificate check stays on";
  if (monitor.paused) return "Starts paused";
  const intervalChange = monitor.changes.find((c) => c.field === "interval_seconds");
  if (intervalChange !== undefined) return `Every ${interval(Number(intervalChange.to))} instead of ${String(intervalChange.from)} s`;
  const timeoutChange = monitor.changes.find((c) => c.field === "timeout_ms");
  if (timeoutChange !== undefined) return `Gives up after ${secondsText(Number(timeoutChange.to))} instead of ${secondsText(Number(timeoutChange.from))}`;
  if (monitor.draft?.type === "pull" && monitor.draft.follow_redirects === true && ctx.noRedirect.has(monitor.sourceId)) return "Does not follow redirects";
  if (monitor.changes.some((c) => c.field === "method")) return "Checks with GET";
  if (monitor.changes.some((c) => c.field === "url")) return "Query values left out";
  if (monitor.changes.some((c) => c.field === "name")) return "Name shortened";
  return "";
}

/** A URL for display: query values are secrets, so they are never shown. */
function displayUrl(url: string): string {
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
    if (s.urlQuery) words.push("query values");
  }
  if (!keepPushTokens && s.pushToken) words.push("push token");
  const never: string[] = [];
  if (s.basicAuth) never.push("basic auth");
  if (s.headers) never.push("request headers");
  if (s.urlCredentials) never.push("address credentials");
  if (s.oauthClientSecret) never.push("OAuth secret");
  if (s.clientCertificate) never.push("client certificate");
  return [...(words.length ? [`Left out: ${words.join(", ")}.`] : []), ...(never.length ? [`Not imported: ${never.join(", ")}.`] : [])];
}

function detailsFor(
  monitor: MonitorPreview,
  ctx: ViewContext,
  duplicate: string | null,
  pair: PairSuggestion | null,
  pairJoined: boolean,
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
  if (d.type === "pull") {
    lines.push({ label: "Check", text: `Every ${interval(d.interval_seconds)}. The shortest interval here is ${intervalName(limits.minIntervalSeconds)}.` });
    lines.push({
      label: "Timeout",
      text: `${secondsText(d.timeout_ms ?? 0)}. The longest wait here is ${secondsText(limits.maxTimeoutMs)}.`,
    });
    const redirects = d.follow_redirects === true && !ctx.noRedirect.has(monitor.sourceId);
    const weight = monitorBudgetWeight({ ...d, follow_redirects: redirects });
    if (redirects) {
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
            ? "Does not follow redirects, because you turned them off for this import. An address that redirects will show as down; each check counts as 1."
            : "Does not follow redirects.",
      });
    }
    if (ctx.target === "cloudflare") lines.push({ label: "Cloudflare limit", text: `This monitor counts as ${weight} of the ${limits.maxPullPerMinute ?? 40} web checks a minute.` });
    if (d.method !== undefined && d.method !== "GET") lines.push({ label: "Method", text: d.method });
    if (d.expected_status !== undefined && d.expected_status !== null) lines.push({ label: "Expected answer", text: `HTTP ${d.expected_status}` });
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
  const alert = alertDestination(d);
  if (alert !== null) lines.push({ label: "Alerts", text: alert });
  else if (d.notify_type === undefined && (monitor.secrets.telegramBotToken || monitor.secrets.webhookUrl) && !ctx.includeSecrets) {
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
  }
  for (const change of monitor.changes) lines.push({ label: "Changed", text: translateChange(change, ctx.target) });
  for (const warning of monitor.warnings) {
    if (isCommonWarning(warning)) continue;
    lines.push({ label: "Note", text: translateWarning(warning, monitor, ctx.target) });
  }
  for (const gap of monitor.gaps) {
    if (gap.startsWith("This monitor is paused in Uptime Kuma")) continue;
    if (gap.startsWith("Status-page groups not imported") && monitor.gaps.length > 0) {
      // Keep the line; duplicate text across monitors is said once globally.
    }
    lines.push({ label: "Left out", text: translateGap(gap) });
  }
  for (const line of secretsLeftOut(monitor, ctx.includeSecrets, ctx.keepPushTokens)) {
    lines.push({ label: line.startsWith("Left out") ? "Secrets" : "Not imported", text: line });
  }
  return lines;
}


/** The tag on a row: Web, Push, or the source type for an unsupported monitor. */
export function monitorTypeLabel(monitor: MonitorPreview): string {
  const kind = monitor.sourceType.trim().toLowerCase();
  if (kind === "http") return "Web";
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
  const add = (name: string, reason: string) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({ name, reason });
  };
  for (const monitor of preview.monitors) {
    if (monitor.action === "skip") add(monitor.name, shortSkipReason(monitor));
  }
  for (const item of plan?.notSelected ?? []) {
    add(item.name, /already exists/i.test(item.reason) ? "Already in Canary" : "Not chosen");
  }
  for (const outcome of run?.outcomes ?? []) {
    if (outcome.status === "skipped") {
      add(outcome.name, /Already in Canary/i.test(outcome.skipReason ?? "") ? "Already in Canary" : "Skipped by you");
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
  options: { target: ImportTarget; includeSecrets: boolean; keepPushTokens: boolean; sourceIds?: ReadonlySet<string> },
): string[] {
  const ctx: ViewContext = {
    target: options.target,
    includeSecrets: options.includeSecrets,
    keepPushTokens: options.keepPushTokens,
    existing: [],
    noRedirect: new Set(),
    joined: new Set(),
    joinable: new Set(),
  };
  const { views, commonNotes } = buildMonitorViews(preview, ctx);
  const lines: string[] = [];
  const add = (line: string) => {
    if (line && !lines.includes(line)) lines.push(line);
  };
  for (const line of fileNotes(preview, commonNotes)) add(line);
  for (const view of views) {
    if (options.sourceIds !== undefined && !options.sourceIds.has(view.monitor.sourceId)) continue;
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
  const lines = differencesFor(preview, { ...options, sourceIds: created });
  const add = (line: string) => {
    if (line && !lines.includes(line)) lines.push(line);
  };
  for (const request of run.requests) {
    for (const gap of request.joinedPair?.droppedFromHealth ?? []) add(translateGap(gap));
  }
  return lines;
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
        parts: [{ text: "use this address", address: base, copyLabel: "Copy address" }],
      });
      rows.push({
        key: `${outcome.monitor.id}-health`,
        step: 2,
        name: pair.healthName,
        parts: [
          { text: "send this when healthy", address: `${base}?check=${check}&status=up&ttl=${ttl}`, copyLabel: "Copy" },
          { text: "and this when not", address: `${base}?check=${check}&status=degraded&ttl=${ttl}`, copyLabel: "Copy" },
        ],
      });
    } else {
      rows.push({
        key: outcome.monitor.id,
        step: null,
        name: outcome.name,
        parts: [{ text: "use this address instead", address: base, copyLabel: "Copy address" }],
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
  const views: MonitorView[] = preview.monitors.map((monitor) => {
    const duplicate = duplicateReason(monitor, ctx.existing);
    const pair = monitor.pairId !== null ? (preview.pairSuggestions.find((p) => p.id === monitor.pairId) ?? null) : null;
    const pairJoined = pair !== null && ctx.joined.has(pair.id) && ctx.joinable.has(pair.id);
    const draft = monitor.draft;
    const alert = draft !== null ? alertDestination(draft) : null;
    const group: RowGroup = monitor.action === "skip" ? "cant" : needsLook(monitor, duplicate, ctx.target) ? "look" : "ready";
    return {
      monitor,
      group,
      duplicate,
      what: whatText(monitor, alert),
      note: shortNote(monitor, ctx, duplicate, pairJoined, pair),
      details: detailsFor(monitor, ctx, duplicate, pair, pairJoined),
      alert,
      pair,
      pairJoined,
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
      return false;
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
