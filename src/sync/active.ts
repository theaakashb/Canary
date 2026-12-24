// One rule for when sync_alerts counts on this Canary, shared by delivery,
// channel syncing, the API and the admin screen: only while the copy is on
// here (a valid SYNC_TOKEN and no SYNC_URL, which makes it a main). While the
// copy is off, a copied monitor uses the channel stored on its row and
// sync_alerts is ignored, like a monitor made by hand.

import { checkSyncToken } from "./token.ts";
import { hasSyncUrl } from "./url.ts";

/** The copy is on here: a valid SYNC_TOKEN and no SYNC_URL. */
export function copyIsOn(token: string | undefined, syncUrl: string | undefined): boolean {
  return checkSyncToken(token).ok && !hasSyncUrl(syncUrl);
}

/**
 * Whether a monitor alerts on this Canary. A hand-made monitor always does;
 * a copied monitor only follows sync_alerts while the copy is on here.
 */
export function copiedAlertsEnabled(
  row: { copied_from?: string | null; sync_alerts: number },
  copyOn: boolean,
): boolean {
  if (row.copied_from === null || row.copied_from === undefined) return true;
  return copyOn ? row.sync_alerts === 1 : true;
}
