// The add and edit form: numbers with units, checks before sending, and the
// request body. Each problem says what is wrong and what to do.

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

/** A whole, non-negative number typed by a person, or null. */
export function whole(text: string): number | null {
  const t = text.trim();
  return /^\d{1,12}$/.test(t) ? Number(t) : null;
}

export function amountSeconds(a: Amount): number | null {
  const n = whole(a.n);
  return n === null ? null : n * UNITS[a.unit];
}

export interface FormValues {
  kind: "pull" | "push";
  name: string;
  group: string;
  url: string;
  every: Amount;
  slow: Amount;
  method: string;
  expected: string;
  timeout: Amount;
  follow: boolean;
  ignoreTls: boolean;
  pushEvery: Amount;
  grace: Amount;
  token: string;
  channel: "none" | "telegram" | "webhook";
  bot: string;
  chat: string;
  thread: string;
  silent: boolean;
  hook: string;
}

export type Field = keyof FormValues;
export type Problems = Partial<Record<Field, string>>;

export function emptyForm(kind: "pull" | "push" = "pull"): FormValues {
  return {
    kind,
    name: "",
    group: "",
    url: "",
    every: { n: "1", unit: "minutes" },
    slow: { n: "", unit: "milliseconds" },
    method: "GET",
    expected: "",
    timeout: { n: "8", unit: "seconds" },
    follow: false,
    ignoreTls: false,
    pushEvery: { n: "1", unit: "hours" },
    grace: { n: "1", unit: "minutes" },
    token: "",
    channel: "none",
    bot: "",
    chat: "",
    thread: "",
    silent: false,
    hook: "",
  };
}

export const EVERY_UNITS: Unit[] = ["seconds", "minutes", "hours"];
export const SLOW_UNITS: Unit[] = ["milliseconds", "seconds"];
export const PUSH_UNITS: Unit[] = ["minutes", "hours", "days"];
export const GRACE_UNITS: Unit[] = ["seconds", "minutes", "hours"];

export function formFrom(m: ApiMonitor): FormValues {
  const base = emptyForm(m.type);
  return {
    ...base,
    name: m.name,
    group: m.group ?? "",
    url: m.url ?? "",
    every: m.type === "pull" ? toAmount(m.interval_seconds, EVERY_UNITS) : base.every,
    slow: m.latency_threshold_ms === null ? base.slow : toAmount(m.latency_threshold_ms / 1000, SLOW_UNITS),
    method: m.method,
    expected: m.expected_status === null ? "" : String(m.expected_status),
    timeout: { n: String(Math.max(1, Math.round(m.timeout_ms / 1000))), unit: "seconds" },
    follow: m.follow_redirects,
    ignoreTls: m.ignore_tls,
    pushEvery: m.type === "push" ? toAmount(m.interval_seconds, PUSH_UNITS) : base.pushEvery,
    grace: toAmount(m.grace_seconds, GRACE_UNITS),
    channel: m.notify_type ?? "none",
    chat: m.notify_telegram_chat_id ?? "",
    thread: m.notify_telegram_thread_id ?? "",
    silent: m.notify_telegram_silent,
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

/** Problems with an address, or undefined when it is fine. */
export function addressProblem(text: string, platform?: ApiInstallation["platform"]): string | undefined {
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
  if (platform === "cloudflare" && isPrivateHost(u.hostname)) {
    return "Cloudflare cannot reach addresses on a private network. Use a public address, or run Canary on Docker.";
  }
  return undefined;
}

const TOKEN = /^[A-Za-z0-9_-]{10,32}$/;
const BOT_TOKEN = /^\d+:[A-Za-z0-9_-]{20,100}$/;

export interface Context {
  /** The monitor being edited; undefined when adding. */
  existing?: ApiMonitor;
  installation?: ApiInstallation;
  /** Whether the server knows about groups. */
  groups: boolean;
}

function interval(a: Amount, label: string, min: number, out: Problems, field: Field): number | undefined {
  const s = amountSeconds(a);
  if (s === null || s <= 0) {
    out[field] = `${label} needs a whole number above 0.`;
    return undefined;
  }
  if (s < min) {
    out[field] = `${label} ${every(min) === "minute" ? "1 minute" : every(min)} or more here.`;
    return undefined;
  }
  if (s > 31_536_000) {
    out[field] = `${label} 1 year or less.`;
    return undefined;
  }
  return s;
}

/**
 * Check the form and build the request body. On an edit, only the fields that
 * changed are sent, so an unchanged interval is not written again.
 */
export function buildBody(v: FormValues, ctx: Context): { problems: Problems } | { body: Record<string, unknown> } {
  const p: Problems = {};
  const inst = ctx.installation;
  const min = inst?.min_interval_seconds ?? 1;
  const body: Record<string, unknown> = {};
  const name = v.name.trim();
  if (!name) p.name = "Give the monitor a name.";
  else if (name.length > 200) p.name = "Use 200 characters or fewer.";
  body.name = name;
  if (ctx.groups) {
    const group = v.group.trim().replace(/\s+/g, " ");
    if (group.length > 64) p.group = "Use 64 characters or fewer.";
    body.group = group || null;
  }
  if (!ctx.existing) body.type = v.kind;

  if (v.kind === "pull") {
    const problem = addressProblem(v.url, inst?.platform);
    if (problem) p.url = problem;
    body.url = v.url.trim();
    const s = interval(v.every, "Check every", min, p, "every");
    if (s !== undefined) body.interval_seconds = s;
    if (v.slow.n.trim() === "") body.latency_threshold_ms = null;
    else {
      const n = whole(v.slow.n);
      if (n === null) p.slow = "Slow after needs a whole number, or leave it empty.";
      else body.latency_threshold_ms = Math.round(n * UNITS[v.slow.unit] * 1000);
    }
    body.method = v.method;
    if (v.expected.trim() === "") body.expected_status = null;
    else {
      const n = whole(v.expected);
      if (n === null || n < 100 || n > 599) p.expected = "Use a status code from 100 to 599, or leave it empty for any 2xx.";
      else body.expected_status = n;
    }
    const maxS = Math.floor((inst?.max_timeout_ms ?? 30_000) / 1000);
    const t = whole(v.timeout.n);
    if (t === null || t < 1 || t > maxS) p.timeout = `Give up after 1 to ${maxS} seconds${inst ? " here" : ""}.`;
    else body.timeout_ms = t * 1000;
    body.follow_redirects = v.follow;
    body.ignore_tls = inst?.unverified_certificates === false ? false : v.ignoreTls;
  } else {
    const s = interval(v.pushEvery, "Expect a push every", min, p, "pushEvery");
    if (s !== undefined) body.interval_seconds = s;
    const g = amountSeconds(v.grace);
    if (g === null) p.grace = "Wait this much longer needs a whole number, 0 or more.";
    else if (g > 31_536_000) p.grace = "Wait 1 year or less.";
    else body.grace_seconds = g;
    if (!ctx.existing && v.token.trim()) {
      if (!TOKEN.test(v.token.trim())) p.token = "Use 10 to 32 letters, digits, _ or -, or leave it empty.";
      else body.push_token = v.token.trim();
    }
  }

  if (v.channel === "none") body.notify_type = null;
  else if (v.channel === "telegram") {
    body.notify_type = "telegram";
    const saved = ctx.existing?.notify_telegram_bot_token_set && ctx.existing.notify_type === "telegram";
    if (v.bot.trim()) {
      if (!BOT_TOKEN.test(v.bot.trim())) p.bot = "A bot token is digits, a colon, then 20 to 100 letters, digits, _ or -. Copy it again from BotFather.";
      else body.notify_telegram_bot_token = v.bot.trim();
    } else if (!saved) p.bot = "Paste the bot token BotFather gave you.";
    if (!v.chat.trim()) p.chat = "Type the chat ID Canary should write to.";
    body.notify_telegram_chat_id = v.chat.trim();
    if (v.thread.trim() && !/^\d+$/.test(v.thread.trim())) p.thread = "A topic ID is a number. Leave it empty for the main chat.";
    body.notify_telegram_thread_id = v.thread.trim() || null;
    body.notify_telegram_silent = v.silent;
  } else {
    body.notify_type = "webhook";
    const saved = ctx.existing?.notify_webhook_url_set && ctx.existing.notify_type === "webhook";
    if (v.hook.trim()) {
      const problem = addressProblem(v.hook, inst?.platform);
      if (problem) p.hook = problem.replace("Type the address Canary should visit.", "Type the webhook address.");
      else body.notify_webhook_url = v.hook.trim();
    } else if (!saved) p.hook = "Type the address Canary should send alerts to.";
  }

  if (Object.keys(p).length) return { problems: p };
  return { body: ctx.existing ? changed(body, ctx.existing) : body };
}

function changed(body: Record<string, unknown>, m: ApiMonitor): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const now = m as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(body)) {
    // Secrets are sent only when typed, so they are always a change.
    if (key === "notify_telegram_bot_token" || key === "notify_webhook_url" || now[key] !== value) out[key] = value;
  }
  // A channel switched off clears its settings on the server by itself.
  if (out.notify_type === null || (body.notify_type === null && m.notify_type === null)) {
    for (const key of Object.keys(out)) if (key.startsWith("notify_") && key !== "notify_type") delete out[key];
  }
  return out;
}

/**
 * The form-wide problem for a refused save, in the page's words. The budget
 * message is rewritten from the server's figures; anything else is the
 * server's own message.
 */
export function saveProblem(code: string, message: string): string {
  const pull = message.match(/at most (\d+) pull checks per minute are allowed, but this configuration would run ([\d.]+) per minute/);
  if (code === "over_budget" && pull) {
    return `This would take web checks to ${pull[2]} a minute. Cloudflare Free allows ${pull[1]}. Check less often, or pause another web monitor.`;
  }
  const total = message.match(/at most (\d+) results per minute \(pull and push\) are allowed, but this configuration would need ([\d.]+) per minute/);
  if (code === "over_budget" && total) {
    return `This would take checks and pushes to ${total[2]} a minute. Cloudflare Free allows ${total[1]}. Check or expect pushes less often, or pause another monitor.`;
  }
  if (code === "push_token_in_use") return "Another monitor already uses this push token. Type a different one, or leave it empty.";
  return message ? `Canary answered: ${message}` : "Canary did not save it. Try again.";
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

/** The first field with a problem, in the order the form shows them. */
export const FIELD_ORDER: Field[] = ["name", "group", "url", "every", "slow", "expected", "timeout", "pushEvery", "grace", "token", "bot", "chat", "thread", "hook"];
