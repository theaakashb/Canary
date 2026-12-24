// The separate token that authorises the settings copy endpoint. It is not
// the admin token and opens nothing else.

import { constantTimeEqual, parseBearer } from "../api/auth.ts";

export const SYNC_TOKEN_MIN_LENGTH = 32;

export type SyncTokenCheck =
  | { ok: true; token: string }
  | { ok: false; reason: "missing" | "too_short" | "invalid" };

/**
 * A sync token is a string of at least 32 characters with no whitespace, so
 * it can be sent as a Bearer token and cannot be guessed.
 */
export function checkSyncToken(raw: string | undefined): SyncTokenCheck {
  if (raw === undefined || raw.length === 0) return { ok: false, reason: "missing" };
  if (/\s/.test(raw)) return { ok: false, reason: "invalid" };
  if (raw.length < SYNC_TOKEN_MIN_LENGTH) return { ok: false, reason: "too_short" };
  return { ok: true, token: raw };
}

export function syncTokenProblemMessage(
  reason: "missing" | "too_short" | "invalid",
  side: "local" | "remote" = "local",
): string {
  if (reason === "missing") return side === "remote" ? "The backup has no SYNC_TOKEN" : "SYNC_TOKEN is not set here";
  if (reason === "too_short") {
    return side === "remote"
      ? `The backup's SYNC_TOKEN is too short (at least ${SYNC_TOKEN_MIN_LENGTH} characters)`
      : `SYNC_TOKEN is too short (at least ${SYNC_TOKEN_MIN_LENGTH} characters)`;
  }
  return side === "remote" ? "The backup's SYNC_TOKEN contains whitespace" : "SYNC_TOKEN contains whitespace";
}

/** Whether a request's Bearer token matches the configured sync token, in constant time. */
export async function authorizeSyncRequest(header: string | undefined, configured: string): Promise<boolean> {
  const submitted = parseBearer(header);
  if (submitted === null) return false;
  return constantTimeEqual(submitted, configured);
}
