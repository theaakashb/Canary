// Saving Settings. After a save that failed, the server may or may not have the
// change, so the next save reads what it has before deciding what to send.

import { api, ApiError, problemText, saveFailure as anyFailure } from "./api.ts";
import type { PublicRefreshSeconds } from "../../public-refresh.ts";
import type { Visibility } from "./types.ts";

export interface SavedSettings {
  visibility: Visibility;
  public_refresh_seconds: PublicRefreshSeconds;
  standby_for?: string | null;
}

/** The read before a save failed: nothing was sent. */
export class SettingsUnread extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super("settings could not be read");
    this.reason = reason;
  }
}

/**
 * Sends what the form shows where it differs from what is saved, and returns
 * what Canary has afterwards. With `reread`, "saved" is read from Canary first
 * and passed to `onRead`.
 */
export async function saveSettingsForm(
  form: SavedSettings,
  saved: SavedSettings,
  reread: boolean,
  onRead: (saved: SavedSettings) => void,
): Promise<SavedSettings> {
  if (reread) {
    try {
      saved = await api.settings();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) throw error;
      throw new SettingsUnread(error);
    }
    onRead(saved);
  }
  const backupChanged = form.standby_for !== saved.standby_for;
  if (form.visibility === saved.visibility && form.public_refresh_seconds === saved.public_refresh_seconds && !backupChanged) return saved;
  return api.saveSettings(form.visibility, form.public_refresh_seconds, backupChanged ? form.standby_for : undefined);
}

/** A failed Settings save in the page's words. */
export function saveFailure(error: unknown): { lead: string; text: string } {
  if (error instanceof SettingsUnread) return { lead: "Not saved.", text: `Canary's current settings could not be read first. ${problemText(error.reason)}` };
  if (error instanceof ApiError && error.message === "standby_for must be the id of a push monitor, or null") {
    return { lead: "Not saved.", text: "That monitor no longer exists. Choose another, or Off." };
  }
  const failed = anyFailure(error);
  return failed.lead === "Not saved." ? failed : { lead: failed.lead, text: "Reload this page to see what Canary has now." };
}
