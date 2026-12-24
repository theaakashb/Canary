// Settings stored in the `settings` key-value table (migration 0002).

import type { DbAdapter, DbStatement } from "../db/types.ts";

export const VISIBILITY_VALUES = ["off", "status", "details"] as const;
export type Visibility = (typeof VISIBILITY_VALUES)[number];
export const DEFAULT_VISIBILITY: Visibility = "off";

export function isVisibility(value: unknown): value is Visibility {
  return typeof value === "string" && (VISIBILITY_VALUES as readonly string[]).includes(value);
}

/** Public visibility is one setting; an absent row means `off`. */
export async function getVisibility(db: DbAdapter): Promise<Visibility> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'visibility'")
    .first<{ value: string }>();
  return isVisibility(row?.value) ? row.value : DEFAULT_VISIBILITY;
}

export function setVisibilityStatement(db: DbAdapter, value: Visibility): DbStatement {
  return db
    .prepare(
      "INSERT INTO settings (key, value) VALUES ('visibility', ?) " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    )
    .bind(value);
}

export async function setVisibility(db: DbAdapter, value: Visibility): Promise<void> {
  await setVisibilityStatement(db, value).run();
}

/**
 * Backup mode: the id of the push monitor through which this Canary hears
 * the main one. An absent row means none, and alerts are sent as always.
 * Stored here, not in the environment, because it names a row of this
 * database and is set through the admin API on both targets.
 */
export const STANDBY_FOR_KEY = "standby_for";

export async function getStandbyFor(db: DbAdapter): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(STANDBY_FOR_KEY).first<{ value: string }>();
  return row?.value ?? null;
}

export function setStandbyForStatement(db: DbAdapter, monitorId: string | null): DbStatement {
  if (monitorId === null) return db.prepare("DELETE FROM settings WHERE key = ?").bind(STANDBY_FOR_KEY);
  return db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(STANDBY_FOR_KEY, monitorId);
}
