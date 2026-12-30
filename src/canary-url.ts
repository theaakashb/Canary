// The address people open this Canary at, for links in messages. Canary cannot
// know it, so the owner sets it in Settings.

/** Its row in `settings`; an absent row means none. */
export const CANARY_URL_KEY = "canary_url";

/** Whether a URL's hostname names only the machine it is opened on. The URL parser has already put an address in its plain form. */
export function isOwnMachine(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return host === "localhost" || host.endsWith(".localhost") || /^(127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|\[::ffff:(7f[0-9a-f]{2}:[0-9a-f]+|0:0)\])$/.test(host);
}

/** The origin of a typed address, or why it cannot be used, in words that follow "The address". */
export function parseCanaryUrl(raw: string): { url: string } | { problem: string } {
  let url: URL | null = null;
  try {
    url = new URL(raw.trim());
  } catch {
    // Refused below.
  }
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return { problem: "must start with http:// or https://, such as https://canary.example.com" };
  }
  if (url.username !== "" || url.password !== "") return { problem: "must not contain a user name or password" };
  if (isOwnMachine(url.hostname)) return { problem: "must open on your other devices too, and this one opens only on the computer Canary runs on" };
  if (url.origin.length > 300) return { problem: "is too long" };
  // Canary always runs at the root of its address.
  return { url: url.origin };
}
