// The add and edit form: numbers with units, checks before sending, and the
// request body. Each problem says what is wrong and what to do.
//
// An edit sends only the fields the person touched, compared with the values
// the form opened with: an untouched field is never sent, so a form left open
// cannot undo someone else's change, and a stored value the installation no
// longer allows (after moving to Cloudflare, say) blocks saving only when the
// person changes that field.

import { checkMail, isDiscordWebhook, isMailSecret, isSlackWebhook, type MailSettings } from "../../alerts/address.ts";
import { shortBudgetRate } from "../../budget.ts";
import { DEFAULT_FAILURES_FOR_DOWN, MAX_FAILURES_FOR_DOWN } from "../../scheduler/limits.ts";
import { parseLogin, parseRequestHeaders, type HeaderPair } from "../../scheduler/request-headers.ts";
import { checkPortTarget, isPortUrl, portUrl } from "../../scheduler/target.ts";
import { every } from "./format.ts";
import type { ApiInstallation, ApiMonitor } from "./types.ts";

export const UNITS = { milliseconds: 0.001, seconds: 1, minutes: 60, hours: 3_600, days: 86_400 } as const;
export type Unit = keyof typeof UNITS;

export interface Amount {
  n: string;
  unit: Unit;
}

/** Seconds as the largest of `units` that divides them: 3600 -> 1 hours. */
export function toAmount(seconds: number, units: readonly Unit[]): Amount {
  const sorted = [...units].sort((a, b) => UNITS[b] - UNITS[a]);
  for (const unit of sorted) {
    const n = seconds / UNITS[unit];
    if (Number.isInteger(n) && n > 0) return { n: String(n), unit };
  }
  const unit = sorted[sorted.length - 1];
  return { n: String(Math.round(seconds / UNITS[unit])), unit };
}

/**
 * Milliseconds exactly: whole seconds as seconds (8000 -> 8 seconds), anything
 * else in milliseconds (2500 -> 2500 milliseconds), so no stored value is rounded.
 */
export function toMsAmount(ms: number): Amount {
  return ms % 1000 === 0 ? { n: String(ms / 1000), unit: "seconds" } : { n: String(ms), unit: "milliseconds" };
}

/** A whole, non-negative number typed by a person, or null. */
export function whole(text: string): number | null {
  const t = text.trim();
  return /^\d{1,12}$/.test(t) ? Number(t) : null;
}

export function amountSeconds(a: Amount): number | null {
  const n = whole(a.n);
  return n === null ? null : n * UNITS[a.unit];
}

/** An amount in milliseconds, for timeouts and latency thresholds. */
export function amountMs(a: Amount): number | null {
  const n = whole(a.n);
  return n === null ? null : n * UNITS[a.unit] * 1000;
}

/** What the form asks for. A port check is stored as a pull monitor with a `tcp://` address. */
export type FormKind = "pull" | "port" | "push";

export interface FormValues {
  kind: FormKind;
  name: string;
  group: string;
  url: string;
  host: string;
  port: string;
  every: Amount;
  slow: Amount;
  failures: string;
  shown: boolean;
  method: string;
  expected: string;
  timeout: Amount;
  follow: boolean;
  ignoreTls: boolean;
  user: string;
  pass: string;
  dropLogin: boolean;
  headers: { name: string; value: string }[];
  keyword: string;
  inverted: boolean;
  jsonPath: string;
  jsonValue: string;
  pushEvery: Amount;
  grace: Amount;
  token: string;
  channel: "none" | "telegram" | "webhook" | "discord" | "slack" | "ntfy" | "gotify" | "email";
  bot: string;
  chat: string;
  thread: string;
  silent: boolean;
  hook: string;
  ntfyToken: string;
  gotifyToken: string;
  dropToken: boolean;
  mailHost: string;
  mailPort: string;
  mailUser: string;
  mailPass: string;
  mailFrom: string;
  mailTo: string;
  remind: Remind;
}

export type Remind = "off" | "1" | "3" | "6" | "12" | "24";
export const REMIND_OPTIONS: readonly (readonly [Remind, string])[] = [["off", "Off"], ["1", "1 h"], ["3", "3 h"], ["6", "6 h"], ["12", "12 h"], ["24", "24 h"]];
export const REMIND_HINT = "Canary repeats the alert this often until the monitor is up again.";
/** The bulk dialog starts at the first one, which leaves each monitor's reminders alone. */
export const BULK_REMIND_OPTIONS: readonly (readonly [Remind | "keep", string])[] = [["keep", "Leave as it is"], ...REMIND_OPTIONS];
export const bulkRemind = (choice: Remind | "keep"): { remind_hours?: number | null } => (choice === "keep" ? {} : { remind_hours: remindHours(choice) });
export const remindHours = (choice: Remind): number | null => (choice === "off" ? null : Number(choice));

/** The email fields, the same in the form and in the bulk dialog. */
export type MailValues = Pick<FormValues, "mailHost" | "mailPort" | "mailUser" | "mailPass" | "mailFrom" | "mailTo">;
export const NO_MAIL: MailValues = { mailHost: "", mailPort: "587", mailUser: "", mailPass: "", mailFrom: "", mailTo: "" };

export type Field = keyof FormValues;
export type Problems = Partial<Record<Field, string>>;

export function emptyForm(kind: FormKind = "pull"): FormValues {
  return {
    kind,
    name: "",
    group: "",
    url: "",
    host: "",
    port: "",
    every: { n: "1", unit: "minutes" },
    slow: { n: "", unit: "milliseconds" },
    failures: String(DEFAULT_FAILURES_FOR_DOWN),
    shown: true,
    method: "GET",
    expected: "",
    timeout: { n: "8", unit: "seconds" },
    follow: false,
    ignoreTls: false,
    user: "",
    pass: "",
    dropLogin: false,
    headers: [],
    keyword: "",
    inverted: false,
    jsonPath: "",
    jsonValue: "",
    pushEvery: { n: "1", unit: "hours" },
    grace: { n: "1", unit: "minutes" },
    token: "",
    channel: "none",
    bot: "",
    chat: "",
    thread: "",
    silent: false,
    hook: "",
    ntfyToken: "",
    gotifyToken: "",
    dropToken: false,
    ...NO_MAIL,
    remind: "off",
  };
}

export const EVERY_UNITS: Unit[] = ["seconds", "minutes", "hours"];
export const SLOW_UNITS: Unit[] = ["milliseconds", "seconds"];
export const TIMEOUT_UNITS: Unit[] = ["milliseconds", "seconds"];
export const PUSH_UNITS: Unit[] = ["seconds", "minutes", "hours", "days"];
export const GRACE_UNITS: Unit[] = ["seconds", "minutes", "hours", "days"];

/**
 * Another channel starts without what was typed for the last one, so no address, password or token can reach
 * the wrong service. Back on the saved email channel, its settings show again as `initial` has them.
 */
export function withChannel(values: FormValues, channel: FormValues["channel"], initial?: FormValues): FormValues {
  const { mailHost, mailPort, mailUser, mailPass, mailFrom, mailTo } = channel === initial?.channel ? initial : emptyForm();
  return { ...values, channel, hook: "", ntfyToken: "", gotifyToken: "", mailHost, mailPort, mailUser, mailPass, mailFrom, mailTo };
}

const CHANNEL_FIELDS: readonly string[] = ["bot", "chat", "thread", "hook", "ntfyToken", "gotifyToken", ...Object.keys(NO_MAIL)];
/** The problems left when another channel is chosen: one about the last channel's address would be about the wrong field. */
export function withoutChannelProblems(problems: Problems): Problems {
  return Object.fromEntries(Object.entries(problems).filter(([field]) => !CHANNEL_FIELDS.includes(field)));
}

/** The form as a monitor opens it, showing every stored value exactly. */
export function formFrom(m: ApiMonitor): FormValues {
  const base = emptyForm(isPortUrl(m.url) ? "port" : m.type);
  const [, host = "", port = ""] = isPortUrl(m.url) ? (/^tcp:\/\/(.*):(\d+)$/.exec(m.url) ?? []) : [];
  return {
    ...base,
    name: m.name,
    group: m.group ?? "",
    url: isPortUrl(m.url) ? "" : (m.url ?? ""),
    host,
    port,
    every: m.type === "pull" ? toAmount(m.interval_seconds, EVERY_UNITS) : base.every,
    slow: m.latency_threshold_ms === null ? base.slow : toMsAmount(m.latency_threshold_ms),
    failures: String(m.failures_for_down ?? DEFAULT_FAILURES_FOR_DOWN),
    shown: m.on_public_page ?? true,
    method: m.method,
    expected: m.expected_status === null ? "" : String(m.expected_status),
    timeout: toMsAmount(m.timeout_ms),
    follow: m.follow_redirects,
    ignoreTls: m.ignore_tls,
    headers: (m.request_header_names ?? []).map((name) => ({ name, value: "" })),
    keyword: m.keyword ?? "",
    inverted: m.keyword_inverted ?? false,
    jsonPath: m.json_path ?? "",
    jsonValue: m.json_value ?? "",
    pushEvery: m.type === "push" ? toAmount(m.interval_seconds, PUSH_UNITS) : base.pushEvery,
    grace: toAmount(m.grace_seconds, GRACE_UNITS),
    channel: m.notify_type ?? "none",
    chat: m.notify_telegram_chat_id ?? "",
    thread: m.notify_telegram_thread_id ?? "",
    silent: m.notify_telegram_silent,
    ...(m.notify_type === "email"
      ? {
          mailHost: m.notify_email_host ?? "",
          mailPort: String(m.notify_email_port ?? NO_MAIL.mailPort),
          mailUser: m.notify_email_user ?? "",
          mailFrom: m.notify_email_from ?? "",
          mailTo: m.notify_email_to ?? "",
        }
      : {}),
    remind: m.remind_hours ? (String(m.remind_hours) as Remind) : "off",
  };
}

const PRIVATE_SUFFIXES = [".local", ".lan", ".internal", ".home.arpa", ".localhost"];

/** Whether a host is one Cloudflare can never reach: a private, local or single-label name or address. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || PRIVATE_SUFFIXES.some((s) => h.endsWith(s))) return true;
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (h.includes(":")) return h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  return !h.includes(".");
}

const GOTIFY_ADDRESS = "Use only the server's address, as in https://gotify.example.com. Put the token in its own field.";
const GOTIFY_TOKEN = "Type the app token. Canary does not take a saved one along to another server.";
const NOT_DISCORD = "This is not a Discord webhook address. Copy the webhook URL from the channel's Integrations settings; it starts with https://discord.com/api/webhooks/.";
export const SLACK_HINT = "On api.slack.com/apps, open or create an app, turn on Incoming Webhooks, add a webhook for your channel and copy its URL. Canary never shows a saved address again.";
const NOT_SLACK = "This is not a Slack webhook address. Copy the webhook URL from your Slack app's Incoming Webhooks page; it starts with https://hooks.slack.com/services/.";

/** What a Discord, Slack, ntfy or Gotify address needs beyond being a web address. */
function serviceProblem(channel: FormValues["channel"], address: string): string | undefined {
  if (channel === "discord" && !isDiscordWebhook(address)) return NOT_DISCORD;
  if (channel === "slack" && !isSlackWebhook(address)) return NOT_SLACK;
  if (channel === "ntfy" && new URL(address).pathname === "/") return "Add the topic after the server name, as in https://ntfy.sh/your-topic.";
  if (channel === "gotify" && /[?#]/.test(address)) return GOTIFY_ADDRESS;
  return undefined;
}

/** Problems with an address, or undefined when it is fine. */
export function addressProblem(text: string, platform?: ApiInstallation["platform"], homeRoutes: readonly string[] = []): string | undefined {
  const t = text.trim();
  if (!t) return "Type the address Canary should visit.";
  if (!/^https?:\/\//i.test(t)) return "Start the address with http:// or https://.";
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return "This is not a web address. Check it for typing mistakes.";
  }
  if (u.username || u.password) return "Take the user name and password out of the address.";
  if (platform === "cloudflare" && isPrivateHost(u.hostname) && !homeRoutes.includes(u.origin)) {
    return PRIVATE_HOST;
  }
  return undefined;
}

/** The host and port as `tcp://host:port`, or the problem with one of them. */
function portAddress(v: Pick<FormValues, "host" | "port">, platform?: ApiInstallation["platform"]): { url: string } | { problems: Problems } {
  const port = whole(v.port);
  const p: Problems = {};
  if (!v.host.trim()) p.host = "Type the host Canary should connect to.";
  else if (!checkPortTarget(portUrl(v.host, 1), true).ok) p.host = "Type only a host name or an IP address, without http:// or a port.";
  if (port === null || port < 1 || port > 65_535) p.port = "Use a port from 1 to 65535.";
  if (Object.keys(p).length) return { problems: p };
  const target = checkPortTarget(portUrl(v.host, port!), platform !== "cloudflare");
  if (target.ok) return { url: target.url };
  if (/port 25/.test(target.reason)) return { problems: { port: PORT_25 } };
  return { problems: { host: /its own addresses/.test(target.reason) ? CLOUDFLARE_HOST : PRIVATE_HOST } };
}

const PRIVATE_HOST = "Cloudflare cannot reach addresses on a private network. Use a public address, or run Canary on Docker.";
const PORT_25 = "Cloudflare blocks port 25. Use another port, or run Canary on Docker.";
const CLOUDFLARE_HOST = "This address belongs to Cloudflare, which blocks port checks to itself. Use a web monitor instead.";

const MAIL_FIELD = { host: "mailHost", port: "mailPort", user: "mailUser", from: "mailFrom", to: "mailTo" } as const;
const MAIL_EXAMPLE: MailSettings = { host: "mail.example.com", port: 587, user: "", from: "canary@example.com", to: "you@example.com" };
const MAIL_PASSWORD = "Type the password. Canary does not take a saved one along to another server or port.";

/** A refusal of `checkMail`, in the page's words. */
function mailProblem(field: keyof MailSettings, reason: string): string {
  if (field === "port") return /cannot be 25/.test(reason) ? "Port 25 is for mail between servers, and Cloudflare blocks it. Use 465 or 587." : "Use a port from 1 to 65535.";
  if (field === "user") return "Use at most 254 characters, without line breaks.";
  if (field === "host") {
    if (/private-network/.test(reason)) return PRIVATE_HOST;
    if (/its own addresses/.test(reason)) return "This address belongs to Cloudflare, which does not let Canary connect to it. Use your mail server's own address.";
    return /required/.test(reason) ? "Type the name of your mail server." : "Type only a host name or an IP address, without https:// or a port.";
  }
  return `Type one email address, such as ${MAIL_EXAMPLE[field]}.`;
}

/**
 * The email part of a request, or the problems with it. `send` says which fields go along: an edit leaves out
 * what nobody touched. A typed password always goes with its server, so it cannot reach another one.
 */
export function mailBody(
  v: MailValues,
  { platform, passwordSaved = false, send = () => true }: { platform?: ApiInstallation["platform"]; passwordSaved?: boolean; send?: (field: Field) => boolean },
): { problems: Problems } | { body: Record<string, unknown> } {
  const p: Problems = {};
  const body: Record<string, unknown> = {};
  const typed: MailSettings = { host: v.mailHost.trim(), port: whole(v.mailPort) ?? 0, user: v.mailUser.trim(), from: v.mailFrom.trim(), to: v.mailTo.trim() };
  for (const field of ["host", "port", "user", "from", "to"] as const) {
    if (!send(MAIL_FIELD[field]) && !(v.mailPass !== "" && (field === "host" || field === "port"))) continue;
    // Each one alone, so every problem shows at once.
    const checked = checkMail({ ...MAIL_EXAMPLE, [field]: typed[field] }, platform !== "cloudflare");
    if (checked.ok) body[`notify_email_${field}`] = field === "user" ? typed.user || null : typed[field];
    else p[MAIL_FIELD[field]] = mailProblem(field, checked.reason);
  }
  if (v.mailPass !== "") {
    if (typed.user === "") p.mailUser = "Type the user name too.";
    else if (!isMailSecret(v.mailPass)) p.mailPass = "Remove control characters from the password.";
    else if (v.mailPass.length > 512) p.mailPass = "Use 512 characters or fewer.";
    else body.notify_email_password = v.mailPass;
  } else if (typed.user !== "" && !passwordSaved && (send("mailHost") || send("mailPort") || send("mailUser"))) p.mailPass = MAIL_PASSWORD;
  return Object.keys(p).length ? { problems: p } : { body };
}

const TOKEN = /^[A-Za-z0-9_-]{10,32}$/;
const BOT_TOKEN = /^\d+:[A-Za-z0-9_-]{20,100}$/;

export interface Context {
  /** The monitor being edited; undefined when adding. */
  existing?: ApiMonitor;
  /** The values the form opened with. Present for an edit: only fields that differ are sent. */
  initial?: FormValues;
  /** The alert server's mark when the form opened: `existing` follows later changes. */
  serverMark?: string | null;
  installation?: ApiInstallation;
  /** Whether the server knows about groups. */
  groups: boolean;
}

/** Whether the typed address is on another server than the saved one, so the API drops a saved login and headers. */
export function addressMoved(typed: string, saved: string | null | undefined): boolean {
  try {
    return !!saved && new URL(typed.trim()).origin !== new URL(saved).origin;
  } catch {
    return false; // Not an address yet.
  }
}

/**
 * Whether a change in a secret field came from the person: they are in the
 * field, and the browser did not fill it. What a browser or extension puts in
 * a field nobody touched could be Canary's own sign-in.
 */
export function typedByPerson(input: { matches(selector: string): boolean }, focused: unknown): boolean {
  return input === focused && !input.matches(":autofill");
}

const tidy = (s: string) => s.trim().replace(/\s+/g, " ");

/** Which fields differ from the values the form opened with. */
export function touchedFields(v: FormValues, initial: FormValues): Record<Field, boolean> {
  const amount = (a: Amount): string => {
    const n = whole(a.n);
    return n === null ? `typed:${a.n}` : String(n * UNITS[a.unit]);
  };
  return {
    kind: v.kind !== initial.kind,
    name: v.name.trim() !== initial.name.trim(),
    group: tidy(v.group) !== tidy(initial.group),
    url: v.url.trim() !== initial.url.trim(),
    host: v.host.trim() !== initial.host.trim(),
    port: v.port.trim() !== initial.port.trim(),
    every: amount(v.every) !== amount(initial.every),
    slow: amount(v.slow) !== amount(initial.slow),
    failures: v.failures.trim() !== initial.failures.trim(),
    method: v.method !== initial.method,
    expected: v.expected.trim() !== initial.expected.trim(),
    timeout: amount(v.timeout) !== amount(initial.timeout),
    follow: v.follow !== initial.follow,
    ignoreTls: v.ignoreTls !== initial.ignoreTls,
    user: v.user !== initial.user,
    pass: v.pass !== initial.pass,
    dropLogin: v.dropLogin !== initial.dropLogin,
    headers: JSON.stringify(v.headers) !== JSON.stringify(initial.headers),
    keyword: v.keyword !== initial.keyword,
    inverted: v.inverted !== initial.inverted,
    jsonPath: v.jsonPath.trim() !== initial.jsonPath.trim(),
    jsonValue: v.jsonValue !== initial.jsonValue,
    pushEvery: amount(v.pushEvery) !== amount(initial.pushEvery),
    grace: amount(v.grace) !== amount(initial.grace),
    token: v.token.trim() !== initial.token.trim(),
    channel: v.channel !== initial.channel,
    bot: v.bot.trim() !== initial.bot.trim(),
    chat: v.chat.trim() !== initial.chat.trim(),
    thread: v.thread.trim() !== initial.thread.trim(),
    silent: v.silent !== initial.silent,
    hook: v.hook.trim() !== initial.hook.trim(),
    ntfyToken: v.ntfyToken.trim() !== initial.ntfyToken.trim(),
    gotifyToken: v.gotifyToken.trim() !== initial.gotifyToken.trim(),
    dropToken: v.dropToken !== initial.dropToken,
    mailHost: v.mailHost.trim() !== initial.mailHost.trim(),
    mailPort: v.mailPort.trim() !== initial.mailPort.trim(),
    mailUser: v.mailUser.trim() !== initial.mailUser.trim(),
    mailPass: v.mailPass !== initial.mailPass,
    mailFrom: v.mailFrom.trim() !== initial.mailFrom.trim(),
    mailTo: v.mailTo.trim() !== initial.mailTo.trim(),
    remind: v.remind !== initial.remind,
    shown: v.shown !== initial.shown,
  };
}

function interval(a: Amount, label: string, min: number, out: Problems, field: Field): number | undefined {
  const s = amountSeconds(a);
  if (s === null || s <= 0) {
    out[field] = `${label} needs a whole number above 0.`;
    return undefined;
  }
  if (s < min) {
    out[field] = `${label} ${min === 60 ? "1 minute" : every(min)} or more here.`;
    return undefined;
  }
  if (s > 31_536_000) {
    out[field] = `${label} 1 year or less.`;
    return undefined;
  }
  return s;
}

/**
 * Check the form and build the request body. A new monitor sends every field.
 * An edit sends only the fields that differ from `ctx.initial`, and checks
 * only those: an untouched stored value is never validated or sent.
 */
export function buildBody(v: FormValues, ctx: Context): { problems: Problems } | { body: Record<string, unknown> } {
  const p: Problems = {};
  const inst = ctx.installation;
  const min = inst?.min_interval_seconds ?? 1;
  const edit = ctx.initial !== undefined;
  const t = edit ? touchedFields(v, ctx.initial!) : null;
  const send = (field: Field) => !t || t[field];
  const body: Record<string, unknown> = {};

  if (send("name")) {
    const name = v.name.trim();
    if (!name) p.name = "Give the monitor a name.";
    else if (name.length > 200) p.name = "Use 200 characters or fewer.";
    else body.name = name;
  }
  if (ctx.groups && send("group")) {
    const group = tidy(v.group);
    if (Array.from(group).length > 64) p.group = "Use 64 characters or fewer.";
    else body.group = group || null;
  }
  if (edit ? send("shown") : !v.shown) body.on_public_page = v.shown;
  if (!edit) body.type = v.kind === "push" ? "push" : "pull";

  if (v.kind === "port" && (send("host") || send("port"))) {
    const address = portAddress(v, inst?.platform);
    if ("problems" in address) Object.assign(p, address.problems);
    else body.url = address.url;
  }
  if (v.kind !== "push") {
    if (v.kind === "pull" && send("url")) {
      const problem = addressProblem(v.url, inst?.platform, inst?.home_routes);
      if (problem) p.url = problem;
      else body.url = v.url.trim();
    }
    if (send("every")) {
      const s = interval(v.every, "Check every", min, p, "every");
      if (s !== undefined) body.interval_seconds = s;
    }
    if (send("slow")) {
      if (v.slow.n.trim() === "") body.latency_threshold_ms = null;
      else {
        const n = amountMs(v.slow);
        if (n === null) p.slow = "Slow after needs a whole number, or leave it empty.";
        else body.latency_threshold_ms = Math.round(n);
      }
    }
    if (send("failures")) {
      const n = failureCount(v.failures);
      if (n === null) p.failures = FAILURES_RANGE;
      else if (edit || n !== DEFAULT_FAILURES_FOR_DOWN) body.failures_for_down = n;
    }
    if (send("timeout")) {
      const maxMs = inst?.max_timeout_ms ?? 30_000;
      const maxS = maxMs % 1000 === 0 ? String(maxMs / 1000) : String(maxMs / 1000);
      const ms = amountMs(v.timeout);
      if (ms === null || ms < 1 || ms > maxMs) p.timeout = `Give up after 1 to ${maxS} seconds${inst ? " here" : ""}.`;
      else body.timeout_ms = Math.round(ms);
    }
  }
  if (v.kind === "pull") {
    if (send("method")) body.method = v.method;
    if (send("expected")) {
      if (v.expected.trim() === "") body.expected_status = null;
      else {
        const n = whole(v.expected);
        if (n === null || n < 100 || n > 599) p.expected = "Use a status code from 100 to 599, or leave it empty for any 2xx.";
        else body.expected_status = n;
      }
    }
    if (send("follow")) body.follow_redirects = v.follow;
    if (send("ignoreTls")) {
      if (v.ignoreTls && inst?.unverified_certificates === false) {
        p.ignoreTls = "Only on Docker. Cloudflare always verifies certificates.";
      } else body.ignore_tls = v.ignoreTls;
    }
    const moved = addressMoved(v.url, ctx.existing?.url);
    if (v.dropLogin) body.basic_auth = null;
    else if (v.user !== "" || v.pass !== "") {
      const login = parseLogin({ username: v.user, password: v.pass });
      if (v.user === "") p.user = "Type the user name too.";
      else if (v.pass === "" && ctx.existing?.basic_auth_set) p.pass = "Type the password too.";
      else if (!login.ok) p.user = login.message;
      else body.basic_auth = { username: v.user, password: v.pass };
    }
    if (edit ? t!.headers : v.headers.length > 0) {
      const rows = v.headers
        .map((h, i) => ({ name: h.name.trim(), value: h.value.trim(), row: i + 1 }))
        .filter((h) => h.name !== "" || h.value !== "");
      const headers = rows.map(({ name, value }) => (value === "" ? { name } : { name, value }));
      // The saved values are not known here; any text stands for one.
      const saved = moved ? [] : (ctx.existing?.request_header_names ?? []).map((name): HeaderPair => [name, "saved"]);
      const parsed = parseRequestHeaders(headers, saved);
      const authorization = headers.some((h) => h.name.toLowerCase() === "authorization");
      if (!parsed.ok) p.headers = parsed.message.replace(/^Header (\d+)/, (_, n: string) => `Header ${rows[Number(n) - 1].row}`);
      else if (authorization && (body.basic_auth || (ctx.existing?.basic_auth_set && !v.dropLogin && !moved))) {
        p.headers = "Use a login or an Authorization header, not both.";
      } else body.request_headers = headers;
    }
    // The server refuses them if the address was changed elsewhere since this form opened.
    if (edit && ("basic_auth" in body || "request_headers" in body)) body.secrets_url = v.url.trim();
    if (send("keyword")) {
      if (v.keyword === "") body.keyword = null;
      else if (!wellFormed(v.keyword)) p.keyword = "This text is not valid Unicode. Type the keyword again.";
      else if (/\p{Cc}/u.test(v.keyword)) p.keyword = "Remove control characters from the keyword.";
      else if (Array.from(v.keyword).length > 200) p.keyword = "Use 200 characters or fewer.";
      else body.keyword = v.keyword;
    }
    if ((send("keyword") || send("method")) && v.method === "HEAD" && v.keyword !== "" && !p.keyword) {
      p.keyword = "A HEAD request has no body. Use GET or clear the keyword.";
    }
    // The switch only means something with a keyword; without one the server turns it off.
    if (v.keyword !== "" && (edit ? t!.inverted : v.inverted)) body.keyword_inverted = v.inverted;
    const path = v.jsonPath.trim();
    if (edit ? t!.jsonPath || t!.jsonValue || t!.keyword || t!.method : path !== "" || v.jsonValue !== "") {
      if (path === "" && v.jsonValue !== "") p.jsonPath = "Type the path to the value, or clear the expected value.";
      else if (path !== "" && v.jsonValue === "") p.jsonValue = "Type the value this path should have.";
      else if (path !== "" && v.keyword !== "") p.jsonPath = "Use a keyword or a JSON check, not both.";
      else if (path !== "" && v.method === "HEAD") p.jsonPath = "A HEAD request has no body. Use GET or clear the JSON check.";
      else if (/[[\]]/.test(path) || (path !== "" && path.split(".").includes(""))) p.jsonPath = "Put dots between keys and list numbers, such as items.0.name.";
      else if (Array.from(path).length > 200) p.jsonPath = "Use 200 characters or fewer.";
      else if (Array.from(v.jsonValue).length > 200) p.jsonValue = "Use 200 characters or fewer.";
    }
    if (send("jsonPath") && (edit || path !== "")) body.json_path = path || null;
    if (send("jsonValue") && (edit || v.jsonValue !== "")) body.json_value = v.jsonValue || null;
  } else if (v.kind === "push") {
    if (send("pushEvery")) {
      const s = interval(v.pushEvery, "Expect a push every", min, p, "pushEvery");
      if (s !== undefined) body.interval_seconds = s;
    }
    if (send("grace")) {
      const g = amountSeconds(v.grace);
      if (g === null) p.grace = "Wait this much longer needs a whole number, 0 or more.";
      else if (g > 31_536_000) p.grace = "Wait 1 year or less.";
      else body.grace_seconds = g;
    }
    if (!edit && v.token.trim()) {
      if (!TOKEN.test(v.token.trim())) p.token = "Use 10 to 32 letters, digits, _ or -, or leave it empty.";
      else body.push_token = v.token.trim();
    }
  }

  const channelTouched = !t || t.channel;
  if (v.channel === "none") {
    if (channelTouched) body.notify_type = null;
  } else if (v.channel === "telegram") {
    if (channelTouched) body.notify_type = "telegram";
    const saved = ctx.existing?.notify_type === "telegram" && ctx.existing.notify_telegram_bot_token_set;
    if (!t || t.bot) {
      if (v.bot.trim()) {
        if (!BOT_TOKEN.test(v.bot.trim())) p.bot = "A bot token is digits, a colon, then 20 to 100 letters, digits, _ or -. Copy it again from BotFather.";
        else body.notify_telegram_bot_token = v.bot.trim();
      } else if (channelTouched && !saved) p.bot = "Paste the bot token BotFather gave you.";
    } else if (channelTouched && !saved) p.bot = "Paste the bot token BotFather gave you.";
    if (channelTouched || !t || t.chat) {
      if (!v.chat.trim()) p.chat = "Type the chat ID Canary should write to.";
      else body.notify_telegram_chat_id = v.chat.trim();
    }
    if (channelTouched || !t || t.thread) {
      if (v.thread.trim() && !/^\d+$/.test(v.thread.trim())) p.thread = "A topic ID is a number. Leave it empty for the main chat.";
      else body.notify_telegram_thread_id = v.thread.trim() || null;
    }
    if (channelTouched || !t || t.silent) body.notify_telegram_silent = v.silent;
  } else if (v.channel === "email") {
    if (channelTouched) body.notify_type = "email";
    const mail = mailBody(v, {
      platform: inst?.platform,
      passwordSaved: !channelTouched && ctx.existing?.notify_type === "email" && ctx.existing.notify_email_password_set && !t?.mailHost && !t?.mailPort,
      send: (field) => channelTouched || send(field),
    });
    if ("problems" in mail) Object.assign(p, mail.problems);
    else Object.assign(body, mail.body);
  } else {
    if (channelTouched) body.notify_type = v.channel;
    const saved = ctx.existing?.notify_type === v.channel && ctx.existing.notify_webhook_url_set;
    if (!t || t.hook) {
      if (v.hook.trim()) {
        const problem = addressProblem(v.hook, inst?.platform) ?? serviceProblem(v.channel, v.hook.trim());
        if (problem) p.hook = problem.replace("Type the address Canary should visit.", "Type the webhook address.");
        else body.notify_webhook_url = v.hook.trim();
      } else if (channelTouched && !saved) p.hook = "Type the address Canary should send alerts to.";
    } else if (channelTouched && !saved) p.hook = "Type the address Canary should send alerts to.";
    if (v.channel === "ntfy" && v.dropToken) body.notify_ntfy_token = null;
    else if (v.channel === "ntfy" && v.ntfyToken.trim()) {
      if (/\s/.test(v.ntfyToken.trim())) p.ntfyToken = "An access token has no spaces. Copy it again from ntfy.";
      else body.notify_ntfy_token = v.ntfyToken.trim();
    }
    if (v.channel === "gotify") {
      const token = v.gotifyToken.trim();
      if (/\s/.test(token)) p.gotifyToken = "An app token has no spaces. Copy it again from Gotify.";
      else if (token) body.notify_gotify_token = token;
      else if (channelTouched && !ctx.existing?.notify_gotify_token_set) p.gotifyToken = "Paste the token of your Gotify application.";
    }
  }

  // A token without its address is for the server the form opened with; the API refuses it for any other.
  // Removing one (null) sends nothing anywhere, so it needs no mark.
  if (edit && (body.notify_ntfy_token || body.notify_gotify_token) && !("notify_webhook_url" in body)) {
    body.secrets_server_mark = ctx.serverMark ?? null;
  }

  // Without a channel there is nothing to repeat, and the server turns it off.
  if (v.channel !== "none" && (t ? t.remind : v.remind !== "off")) body.remind_hours = remindHours(v.remind);

  if (Object.keys(p).length) return { problems: p };
  return { body };
}

/**
 * The form-wide problem for a refused save, in the page's words. The budget
 * message is rewritten from the server's figures; anything else is the
 * server's own message.
 */
export function saveProblem(code: string, message: string): string {
  const pull = message.match(/at most (\d+) pull checks per minute are allowed, but this configuration would run ([\d.]+) per minute/);
  if (code === "over_budget" && pull) {
    return `This would take web checks to ${shortBudgetRate(Number(pull[2]))} a minute. Cloudflare Free allows ${pull[1]}. Check less often, or pause another web monitor.`;
  }
  const total = message.match(/at most (\d+) results per minute \(pull and push\) are allowed, but this configuration would need ([\d.]+) per minute/);
  if (code === "over_budget" && total) {
    return `This would take checks and pushes to ${shortBudgetRate(Number(total[2]))} a minute. Cloudflare Free allows ${total[1]}. Check or expect pushes less often, or pause another monitor.`;
  }
  const keyword = message.match(/at most (\d+) keyword checks per minute are allowed, but this configuration would run ([\d.]+) per minute/);
  if (code === "over_budget" && keyword) {
    return `This would take keyword checks to ${shortBudgetRate(Number(keyword[2]))} a minute. Canary allows ${keyword[1]}. Check less often, or remove the keyword from another web monitor.`;
  }
  if (code === "push_token_in_use") return "Another monitor already uses this push token. Type a different one, or leave it empty.";
  return message ? `Canary answered: ${message}` : "Canary did not save it. Try again.";
}

export interface ApiProblem {
  /** The field the problem belongs to, when the API names one the form shows. */
  field?: Field;
  text: string;
}

const API_FIELD: Record<string, Field | "interval"> = {
  name: "name",
  group: "group",
  url: "url",
  interval_seconds: "interval",
  latency_threshold_ms: "slow",
  failures_for_down: "failures",
  method: "method",
  expected_status: "expected",
  timeout_ms: "timeout",
  keyword: "keyword",
  json_path: "jsonPath",
  json_value: "jsonValue",
  grace_seconds: "grace",
  push_token: "token",
  basic_auth: "user",
  request_headers: "headers",
  notify_telegram_bot_token: "bot",
  notify_telegram_chat_id: "chat",
  notify_telegram_thread_id: "thread",
  notify_webhook_url: "hook",
  notify_ntfy_token: "ntfyToken",
  notify_gotify_token: "gotifyToken",
  notify_email_host: "mailHost",
  notify_email_port: "mailPort",
  notify_email_user: "mailUser",
  notify_email_password: "mailPass",
  notify_email_from: "mailFrom",
  notify_email_to: "mailTo",
};

/**
 * Where a refused save belongs: on its field when the API names one the form
 * shows, otherwise in the notice at the top. The server's words are rewritten
 * in the page's wording.
 */
export function apiProblem(code: string, message: string, kind: FormKind, inst?: ApiInstallation): ApiProblem {
  if (code === "push_token_in_use") return { field: "token", text: "Another monitor already uses this push token. Type a different one, or leave it empty." };
  if (code === "over_budget") {
    if (/keyword checks per minute/.test(message)) return { field: "keyword", text: saveProblem(code, message) };
    return { text: saveProblem(code, message) };
  }
  if (message.startsWith("secrets_url")) return { text: "The address was changed to another server since you opened this page. Reload the page, check the address, then type the login and headers again." };
  if (message.startsWith("secrets_server_mark")) return { text: "The alert server was changed since you opened this page. Reload the page, then type both the alert address and the token." };
  const named = message.match(/^([a-z_]+)\b/);
  let field: Field | undefined;
  if (named) {
    const key = API_FIELD[named[1]];
    field = key === "interval" ? (kind === "push" ? "pushEvery" : "every") : key;
  }
  // Cross-field refusals that still belong to one field.
  if (/^pull monitors need a url/.test(message)) field = "url";
  if (field === "url" && kind === "port") {
    if (/port 25/.test(message)) return { field: "port", text: PORT_25 };
    if (/its own addresses/.test(message)) return { field: "host", text: CLOUDFLARE_HOST };
    if (/private-network/.test(message)) return { field: "host", text: PRIVATE_HOST };
    return { field: "host", text: "Check the host and the port." };
  }
  if (field === undefined) return { text: saveProblem(code, message) };
  const lower = message.toLowerCase();
  let text: string;
  switch (field) {
    case "name":
      text = /at most/.test(lower) ? "Use 200 characters or fewer." : "Give the monitor a name.";
      break;
    case "group":
      if (/at most 64/.test(lower)) text = "Use 64 characters or fewer.";
      else if (/visible character/.test(lower)) text = "A group needs at least one visible character.";
      else if (/control or format/.test(lower)) text = "A group cannot contain control or format characters.";
      else if (/valid unicode/.test(lower)) text = "This text is not valid Unicode. Type the group again.";
      else text = "Check the group name.";
      break;
    case "url":
      if (/at most/.test(lower)) text = "This address is too long. Use 2,048 characters or fewer.";
      else if (/valid url/.test(lower)) text = "This is not a web address. Check it for typing mistakes.";
      else if (/http or https/.test(lower)) text = "Start the address with http:// or https://.";
      else text = "Type the address Canary should visit.";
      break;
    case "every":
    case "pushEvery": {
      const label = field === "every" ? "Check every" : "Expect a push every";
      const least = message.match(/at least (\d+) on/);
      if (least) {
        const s = Number(least[1]);
        text = `${label} ${s === 60 ? "1 minute" : every(s)} or more here.`;
      } else if (/at most/.test(lower)) text = `${label} 1 year or less.`;
      else text = `${label} needs a whole number above 0.`;
      break;
    }
    case "grace":
      text = /at most/.test(lower) ? "Wait 1 year or less." : "Wait this much longer needs a whole number, 0 or more.";
      break;
    case "slow":
      text = "Slow after needs a whole number, or leave it empty.";
      break;
    case "failures":
      text = FAILURES_RANGE;
      break;
    case "expected":
      text = "Use a status code from 100 to 599, or leave it empty for any 2xx.";
      break;
    case "timeout":
      text = `Give up after 1 to ${(inst?.max_timeout_ms ?? 30_000) / 1000} seconds${inst ? " here" : ""}.`;
      break;
    case "keyword":
      if (/head/.test(lower)) text = "A HEAD request has no body. Use GET or clear the keyword.";
      else if (/at most/.test(lower)) text = "Use 200 characters or fewer.";
      else if (/control/.test(lower)) text = "Remove control characters from the keyword.";
      else if (/valid unicode/.test(lower)) text = "This text is not valid Unicode. Type the keyword again.";
      else if (/only allowed for pull|only for web checks/.test(lower)) text = "Keywords are only for web monitors.";
      else text = "Check the keyword.";
      break;
    case "jsonPath":
    case "jsonValue":
      if (/head/.test(lower)) text = "A HEAD request has no body. Use GET or clear the JSON check.";
      else if (/together with a keyword/.test(lower)) text = "Use a keyword or a JSON check, not both.";
      else if (/go together/.test(lower)) text = "A JSON check needs both the path and the expected value.";
      else if (/at most/.test(lower)) text = "Use 200 characters or fewer.";
      else if (/only for web checks/.test(lower)) text = "JSON checks are only for web monitors.";
      else if (/bracket|dot/.test(lower)) text = "Put dots between keys and list numbers, such as items.0.name.";
      else text = "Check the JSON check.";
      break;
    case "token":
      text = "Use 10 to 32 letters, digits, _ or -, or leave it empty.";
      break;
    case "bot":
      text = /required/.test(lower)
        ? "Paste the bot token BotFather gave you."
        : "A bot token is digits, a colon, then 20 to 100 letters, digits, _ or -. Copy it again from BotFather.";
      break;
    case "chat":
      text = /at most/.test(lower) ? "Use 128 characters or fewer." : "Type the chat ID Canary should write to.";
      break;
    case "thread":
      text = "A topic ID is a number. Leave it empty for the main chat.";
      break;
    case "hook":
      if (/discord webhook/.test(lower)) text = NOT_DISCORD;
      else if (/slack webhook/.test(lower)) text = NOT_SLACK;
      else if (/http and https|http or https/.test(lower)) text = "Start the webhook address with http:// or https://.";
      else if (/credentials/.test(lower)) text = "Take the user name and password out of the webhook address.";
      else if (/private-network|private network|local hosts/.test(lower)) text = "Cloudflare cannot reach addresses on a private network. Use a public address, or run Canary on Docker.";
      else if (/invalid url/.test(lower)) text = "This is not a web address. Check it for typing mistakes.";
      else if (/at most/.test(lower)) text = "This webhook address is too long. Use 2,048 characters or fewer.";
      else text = "Type the address Canary should send alerts to.";
      break;
    case "mailHost":
    case "mailPort":
    case "mailUser":
    case "mailFrom":
    case "mailTo":
      text = mailProblem(named![1].slice("notify_email_".length) as keyof MailSettings, message);
      break;
    case "mailPass":
      text = MAIL_PASSWORD;
      break;
    case "gotifyToken":
      text = GOTIFY_TOKEN;
      break;
    case "ntfyToken":
      text = "Check the access token. It has no spaces.";
      break;
    case "user":
    case "headers":
      text = /only for web checks/.test(lower) ? "A login and headers are only for web monitors." : message.replace(/^[a-z_]+: /, "");
      break;
    default:
      text = message;
  }
  return { field, text };
}

export type PauseChoice = "30m" | "1h" | "4h" | "morning" | "custom" | "open";

/**
 * The length of a pause in seconds, null for one that lasts until resumed,
 * or a problem with the typed length. "morning" ends at 08:00 tomorrow.
 */
export function pauseSeconds(choice: PauseChoice, now: number, custom: Amount): number | null | { problem: string } {
  switch (choice) {
    case "30m":
      return 1_800;
    case "1h":
      return 3_600;
    case "4h":
      return 14_400;
    case "morning": {
      const d = new Date(now);
      d.setDate(d.getDate() + 1);
      d.setHours(8, 0, 0, 0);
      return Math.max(1, Math.round((d.getTime() - now) / 1000));
    }
    case "open":
      return null;
    case "custom": {
      const s = amountSeconds(custom);
      if (s === null || s <= 0) return { problem: "Type a whole number above 0." };
      if (s > 31_536_000) return { problem: "Pause for 1 year at most, or choose Until I resume it." };
      return s;
    }
  }
}

const FAILURES_RANGE = `Use a whole number from 1 to ${MAX_FAILURES_FOR_DOWN}.`;

function failureCount(text: string): number | null {
  const n = whole(text);
  return n === null || n < 1 || n > MAX_FAILURES_FOR_DOWN ? null : n;
}

/**
 * The least and the most seconds from one check to the next. Cloudflare looks for due checks every minute, and
 * one is due 10 seconds early: at 70 seconds the next look comes just in time or just too soon, so it takes 1
 * or 2 minutes. Docker looks every 10 seconds, but not while a check still waits for its answer: one that runs
 * into a long timeout moves the looks after it.
 */
function checkSpacing(interval: number, timeout: number, platform?: ApiInstallation["platform"]): [number, number] {
  if (platform === undefined) return [interval, interval];
  if (platform === "cloudflare") {
    const looks = (interval - 10) / 60;
    return [Math.max(1, Math.ceil(looks)) * 60, Math.max(1, Math.floor(looks) + 1) * 60];
  }
  /** When the next check runs, if this one holds up the looks for `held` seconds. */
  const next = (held: number) => held + Math.max(0, Math.ceil((interval - 2 - held) / 10)) * 10;
  const [atOnce, timedOut] = [next(10), next(Math.max(10, timeout))];
  return [Math.min(atOnce, timedOut), Math.max(atOnce, timedOut)];
}

/** "50 to 60 seconds", "1 to 2 minutes", "1.8 to 2 hours"; with one figure, "1 minute". */
function span(from: number | null, to: number): string {
  const [size, unit] = to >= 172_800 ? [86_400, "day"] : to >= 7_200 ? [3_600, "hour"] : to >= 120 || (to === 60 && from === null) ? [60, "minute"] : [1, "second"];
  const n = (s: number) => String(Math.round((s / size) * 10) / 10);
  return `${from === null ? "" : `${n(from)} to `}${n(to)}\u00a0${unit}${n(to) === "1" ? "" : "s"}`;
}

/** What the number of failed checks means in time, with the values typed so far. */
export function failuresHint(v: Pick<FormValues, "kind" | "every" | "timeout" | "failures">, platform?: ApiInstallation["platform"]): string {
  const n = failureCount(v.failures);
  const every = amountSeconds(v.every);
  if (n === null || !every) return `From 1 to ${MAX_FAILURES_FOR_DOWN}.`;
  const [least, most] = checkSpacing(every, amountSeconds(v.timeout) ?? 0, platform);
  const late = v.kind === "port" && platform === "cloudflare" ? " It can take longer while more than three ports are failing." : "";
  if (n === 1) return `An outage shows within about ${span(null, most)}, and any alert goes out then. A single failed check is enough, so a short hiccup counts too.${late}`;
  return `An outage shows about ${span((n - 1) * least, n * most)} after it starts, and any alert goes out then.${late}`;
}

/** The first field with a problem, in the order the form shows them. */
export const FIELD_ORDER: Field[] = ["name", "group", "url", "host", "port", "every", "slow", "failures", "expected", "timeout", "keyword", "jsonPath", "jsonValue", "user", "pass", "headers", "pushEvery", "grace", "token", "bot", "chat", "thread", "hook", "ntfyToken", "gotifyToken", "mailHost", "mailPort", "mailUser", "mailPass", "mailFrom", "mailTo"];

/** Whether text is valid Unicode: no lone surrogate code units (String.prototype.isWellFormed is newer than Safari 16.4). */
export function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}
