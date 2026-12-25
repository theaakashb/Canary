// Saving Settings. Only the fields the person changed on this page are sent, so
// a change made elsewhere to any other field stays.

import { api, ApiError, problemText, saveFailure as anyFailure } from "./api.ts";
import type { PublicRefreshSeconds } from "../../public-refresh.ts";
import type { PublicNotice } from "../../public-notice.ts";
import type { PublicHistoryDays } from "../../public-history.ts";
import type { Visibility } from "./types.ts";

export interface SavedSettings {
  visibility: Visibility;
  public_refresh_seconds: PublicRefreshSeconds;
  standby_for?: string | null;
  public_history_days?: PublicHistoryDays | null;
  public_notice?: PublicNotice | null;
}

/** Nothing was marked, so nothing was sent, and reading the settings failed. */
export class SettingsUnread extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super("settings could not be read");
    this.reason = reason;
  }
}

/** Sends the marked fields, or reads when none is marked. Returns what Canary has afterwards. */
export async function saveSettingsForm(form: Partial<SavedSettings>, marked: ReadonlySet<keyof SavedSettings>): Promise<SavedSettings> {
  if (marked.size > 0) return api.saveSettings(Object.fromEntries([...marked].map((key) => [key, form[key]])));
  try {
    return await api.settings();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) throw error;
    throw new SettingsUnread(error);
  }
}

// Canary's 5xx refusals are sent before it writes. Any other 5xx can follow a stored change.
const REFUSALS = new Set(["admin_disabled", "database_unavailable"]);

/** A failed Settings save in the page's words. */
export function saveFailure(error: unknown): { lead: string; text: string } {
  if (error instanceof SettingsUnread) return { lead: "Could not read the settings.", text: problemText(error.reason) };
  if (error instanceof ApiError && error.message === "standby_for must be the id of a push monitor, or null") {
    return { lead: "Not saved.", text: "That monitor no longer exists. Choose another, or Off." };
  }
  if (error instanceof ApiError && error.message === "public_notice.ends_at must be in the future") {
    return { lead: "Not saved.", text: "The announcement's end time has passed. Choose a later one, or clear it." };
  }
  const unclearStatus = error instanceof ApiError && error.status >= 500 && !REFUSALS.has(error.code);
  const failed = anyFailure(unclearStatus ? new ApiError(0, "offline", "") : error);
  return failed.lead === "Not saved." ? failed : { lead: failed.lead, text: "Reload this page to see what Canary has now." };
}
