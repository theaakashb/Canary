// The backup's address on the main Canary. A Canary sends copies only when
// both SYNC_URL and SYNC_TOKEN are set, and only to SYNC_URL's origin.

export type SyncUrlCheck =
  | { ok: true; origin: string }
  | { ok: false; reason: "missing" | "invalid" | "not_https" | "path" };

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "127.0.0.1" || host === "::1";
}

export function checkSyncUrl(raw: string | undefined): SyncUrlCheck {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return { ok: false, reason: "missing" };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "invalid" };
  const local = url.protocol === "http:" && isLoopbackHostname(url.hostname);
  if (url.protocol !== "https:" && !local) return { ok: false, reason: "not_https" };
  if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
    return { ok: false, reason: "path" };
  }
  return { ok: true, origin: url.origin };
}

export function syncUrlProblemMessage(reason: "missing" | "invalid" | "not_https" | "path"): string {
  if (reason === "missing") return "SYNC_URL is not set";
  if (reason === "invalid") return "SYNC_URL is not a valid address";
  if (reason === "not_https") return "SYNC_URL must start with https:// (http:// is allowed only for localhost)";
  return "SYNC_URL must be the backup's address, without a path or query";
}

/** The origin of a URL, or null when it is unset or invalid. */
export function originOf(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return null;
  try {
    const origin = new URL(trimmed).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/** Whether this Canary has SYNC_URL set, so it sends copies and never accepts them. */
export function hasSyncUrl(raw: string | undefined): boolean {
  return (raw?.trim() ?? "") !== "";
}
