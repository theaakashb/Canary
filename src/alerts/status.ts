// What the backup last told for a monitor lives in `alert_status.sent_state`
// and `sent_note`. Turning its alerts off clears both, so a failure told
// before a quiet period is not told again when alerts come back.

import type { DbAdapter, DbStatement } from "../db/types.ts";

/** Clear what this Canary last told for a monitor whose alerts are now off. */
export function clearSentStateStatement(adapter: DbAdapter, monitorId: string): DbStatement {
  return adapter.prepare("UPDATE alert_status SET sent_state = NULL, sent_note = NULL WHERE monitor_id = ?").bind(monitorId);
}

/** The same for every monitor a write left at `rev` with its alerts off. */
export function clearSentStateForRevStatement(adapter: DbAdapter, rev: string): DbStatement {
  return adapter
    .prepare(
      `UPDATE alert_status SET sent_state = NULL, sent_note = NULL
       WHERE monitor_id IN (SELECT id FROM monitors WHERE rev = ? AND notify_type IS NULL)`,
    )
    .bind(rev);
}
