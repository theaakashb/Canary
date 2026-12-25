import { translateChange, translateGap, translateWarning } from "../../src/client/lib/import-view.ts";
import type { MonitorChange, MonitorPreview } from "../../src/import/kuma.ts";

/**
 * Every kind of difference the importer can report, with where the page says
 * it. The tests compare this table with the importer's own messages, so a new
 * kind cannot reach the page without words.
 */
export interface DifferenceKind {
  id: string;
  type: "change" | "gap" | "warning";
  /** The change field, or the static start of the importer's message. */
  match: string;
  /** A sample message, or a MonitorChange as JSON for a change. */
  sample: string;
  where: string;
  /** Words the page must show for this kind. */
  expect: string;
  /** A static part that must also be in the importer's message, when the prefix is shared. */
  contains?: string;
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

export const DIFFERENCE_KINDS: readonly DifferenceKind[] = [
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
  gapKind("basic-auth", "HTTP basic auth was not imported.", "HTTP basic auth was not imported. It has no user name or password.", "Needs a look note, Details, What's different", "The login is not imported. It has no user name or password."),
  gapKind("basic-auth-not-opted", "HTTP basic auth was left out", "HTTP basic auth was left out because secrets were not opted in.", "Needs a look note, Details, What's different", "Login left out, so this monitor will usually show as down; turn on logins to include it."),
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
  gapKind("headers-authorization", "Custom HTTP request headers: Authorization was not imported.", "Custom HTTP request headers: Authorization was not imported. Uptime Kuma sends the login in the address instead.", "Needs a look note, Details, What's different", "The Authorization header is not imported. Uptime Kuma sends the login in the address instead."),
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
];

export function differenceKindText(entry: DifferenceKind): string {
  if (entry.type === "change") return translateChange(JSON.parse(entry.sample) as MonitorChange, "cloudflare");
  if (entry.type === "warning") {
    return translateWarning(entry.sample, {} as MonitorPreview, entry.sample.includes("it is imported with ignore_tls") ? "node" : "cloudflare");
  }
  return translateGap(entry.sample);
}
