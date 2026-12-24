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

export function syncTokenProblemMessage(reason: "missing" | "too_short" | "invalid"): string {
  if (reason === "missing") return "SYNC_TOKEN is not set; the settings copy is off";
  if (reason === "too_short") {
    return `SYNC_TOKEN is shorter than ${SYNC_TOKEN_MIN_LENGTH} characters; the settings copy is off`;
  }
  return "SYNC_TOKEN contains whitespace; the settings copy is off";
}

/** Whether a request's Bearer token matches the configured sync token, in constant time. */
export async function authorizeSyncRequest(header: string | undefined, configured: string): Promise<boolean> {
  const submitted = parseBearer(header);
  if (submitted === null) return false;
  return constantTimeEqual(submitted, configured);
}
