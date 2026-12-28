// Taking hidden monitors out of the stored public answer (public-cache.ts).
// Apart from it, because the monitor writes use this and the cache reads monitors.

import type { DbAdapter, DbStatement } from "../db/types.ts";

export const SNAPSHOT_KEY = "public_snapshot";

/** The stored snapshot's monitors without the hidden and the deleted ones, in the same order. */
const SHOWN = `(SELECT json_group_array(json(entry.value)) FROM json_each(settings.value, '$.monitors') AS entry
  WHERE json_extract(entry.value, '$.id') IN (SELECT id FROM monitors WHERE on_public_page = 1))`;

/**
 * Take hidden monitors out of the stored answer and mark it for a rebuild.
 * Goes in the same batch as the write that hides them, after it, so no request
 * after that write can be served them, also while another request rebuilds.
 * A damaged answer is never served, so it must not stop the write either.
 */
export function hideFromPublicSnapshotStatement(db: DbAdapter): DbStatement {
  return db
    .prepare(
      `UPDATE settings SET value = json_set(value, '$.dirty', 1, '$.change_seq', COALESCE(json_extract(value, '$.change_seq'), 0) + 1,
                                            '$.monitors', json(${SHOWN}))
       WHERE key = ? AND json_valid(value)`,
    )
    .bind(SNAPSHOT_KEY);
}

/**
 * The same for an answer that a version before the choice stored: it holds
 * every monitor and has no `choice`. That happens when such a version still
 * runs during a deploy, or ran for a while in between.
 */
export function repairPublicSnapshotStatement(db: DbAdapter): DbStatement {
  return db
    .prepare(
      `UPDATE settings SET value = json_set(value, '$.choice', 1, '$.monitors', json(${SHOWN}))
       WHERE key = ? AND json_extract(value, '$.choice') IS NULL`,
    )
    .bind(SNAPSHOT_KEY);
}
