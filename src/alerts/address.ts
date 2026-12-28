// What the channel addresses must look like, shared by the API, delivery and the form.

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

// An ntfy or Gotify token is stored as "<origin> <token>", so it is only ever sent to the
// server it was saved for, whatever a version without these columns did to the address.
export function bindToken(address: string, token: string): string {
  return `${new URL(address).origin} ${token}`;
}

/** The stored token if it belongs to this address's server, else null. */
export function tokenFor(address: string | null, stored: string | null): string | null {
  if (address === null || stored === null || !URL.canParse(address)) return null;
  const prefix = `${new URL(address).origin} `;
  return stored.startsWith(prefix) ? stored.slice(prefix.length) : null;
}
