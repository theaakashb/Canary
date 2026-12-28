// What the channel addresses must look like, shared by the API, delivery and the form.

import { checkPortTarget, portUrl } from "../scheduler/target.ts";

const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"]);
const DISCORD_PATH = /^\/api\/(v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]+\/?$/;
/** The second is GovSlack, a separate Slack for the US public sector. */
const SLACK_HOSTS = new Set(["hooks.slack.com", "hooks.slack-gov.com"]);
/** Workspace, webhook, secret. Workflow Builder's `/triggers/` addresses take another format. */
const SLACK_PATH = /^\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+$/;

/** An ntfy or Gotify token goes in a header, so printable ASCII without spaces only. */
export const HEADER_TOKEN = /^[\x21-\x7e]{1,512}$/;

/** Checked when a monitor is saved: any 2xx counts as delivered, so a wrong address would lose alerts unnoticed. */
function isWebhookOf(hosts: Set<string>, path: RegExp, address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.port === "" && hosts.has(url.hostname) && path.test(url.pathname);
}

export const isDiscordWebhook = (address: string): boolean => isWebhookOf(DISCORD_HOSTS, DISCORD_PATH, address);
export const isSlackWebhook = (address: string): boolean => isWebhookOf(SLACK_HOSTS, SLACK_PATH, address);

/**
 * The address alerts are posted to. An unversioned or old version answers a
 * rate limit in milliseconds; v10 answers in seconds.
 */
export function discordSendAddress(address: string): string {
  const url = new URL(address);
  url.pathname = url.pathname.replace(/^\/api\/(v\d+\/)?webhooks\//, "/api/v10/webhooks/");
  return url.href;
}

function withoutEndSlashes(path: string): string {
  let end = path.length;
  while (path[end - 1] === "/") end -= 1;
  return path.slice(0, end);
}

/** Where Gotify takes messages: `/message` under the server's address, which may have a path of its own. */
export function gotifySendAddress(address: string): string {
  const url = new URL(address);
  let path = withoutEndSlashes(url.pathname);
  if (path.endsWith("/message")) path = withoutEndSlashes(path.slice(0, -"/message".length));
  url.pathname = `${path}/message`;
  return url.href;
}

/** Scheme, host and port. `URL` gives a mail server's address no origin. */
function serverOf(address: string): string {
  const { origin, protocol, host } = new URL(address);
  return protocol === "smtp:" || protocol === "smtps:" ? `${protocol}//${host}` : origin;
}

// An ntfy or Gotify token or an email password is stored as "<origin> <token>", so it is only ever sent
// to the server it was saved for, whatever a version without these columns did to the address.
export function bindToken(address: string, token: string): string {
  return `${serverOf(address)} ${token}`;
}

/** The stored token if it belongs to this address's server, else null. */
export function tokenFor(address: string | null, stored: string | null): string | null {
  if (address === null || stored === null || !URL.canParse(address)) return null;
  const prefix = `${serverOf(address)} `;
  return stored.startsWith(prefix) ? stored.slice(prefix.length) : null;
}

/** An email channel without its password. An empty `user` means no sign-in. */
export interface MailSettings {
  host: string;
  port: number;
  user: string;
  from: string;
  to: string;
}

/** The port that is encrypted from the start. Every other one uses STARTTLS. */
export const SMTPS_PORT = 465;

/** Stored in `notify_webhook_url`. A version that does not know email refuses the scheme and sends nothing. */
export function mailUrl({ host, port, user, from, to }: MailSettings): string {
  return `${port === SMTPS_PORT ? "smtps" : "smtp"}://${host}:${port}/?${new URLSearchParams({ from, to, user })}`;
}

export function parseMailUrl(address: string | null): MailSettings | null {
  if (address === null || !/^smtps?:/.test(address) || !URL.canParse(address)) return null;
  const { hostname, port, searchParams } = new URL(address);
  const part = (name: string) => searchParams.get(name) ?? "";
  return { host: hostname, port: Number(port), user: part("user"), from: part("from"), to: part("to") };
}

/** One plain address. No quotes, spaces, line breaks or letters beyond ASCII, so it can stand in an SMTP command. */
const MAIL_ADDRESS = /^[\w!#$%&'*+/=?^`{|}~-]+(\.[\w!#$%&'*+/=?^`{|}~-]+)*@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
export const isMailAddress = (text: string): boolean => text.length <= 254 && text.indexOf("@") <= 64 && MAIL_ADDRESS.test(text);

/** Text for the sign-in: a control character could end the command or, as NUL, the user name. */
export const isMailSecret = (text: string): boolean => !/[\p{Cc}\p{Cs}]/u.test(text);

export type MailCheck = { ok: true; mail: MailSettings } | { ok: false; field: keyof MailSettings; reason: string };

/** Checked when saved and again when sending. `mail` has the host in one spelling. */
export function checkMail(mail: MailSettings, allowPrivate: boolean): MailCheck {
  const fail = (field: keyof MailSettings, reason: string): MailCheck => ({ ok: false, field, reason });
  if (mail.host === "") return fail("host", "is required");
  if (!Number.isInteger(mail.port) || mail.port < 1 || mail.port > 65_535) return fail("port", "must be a port from 1 to 65535");
  if (mail.port === 25) return fail("port", "cannot be 25: that port is for mail between servers, and Cloudflare blocks it. Use 465 or 587");
  if (!checkPortTarget(portUrl(mail.host, mail.port), true).ok) return fail("host", "must be a host name or an IP address");
  const target = checkPortTarget(portUrl(mail.host, mail.port), allowPrivate);
  if (!target.ok) return fail("host", `is refused: ${target.reason}`);
  if (mail.user.length > 254 || !isMailSecret(mail.user)) return fail("user", "must be at most 254 characters, without control characters");
  if (!isMailAddress(mail.from)) return fail("from", "must be one email address, such as canary@example.com");
  if (!isMailAddress(mail.to)) return fail("to", "must be one email address, such as you@example.com");
  return { ok: true, mail: { ...mail, host: target.hostname } };
}
