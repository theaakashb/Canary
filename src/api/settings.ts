// Settings stored in the `settings` key-value table (migration 0002).

import type { DbAdapter, DbStatement } from "../db/types.ts";
import {
  DEFAULT_PUBLIC_REFRESH_SECONDS,
  isPublicRefreshSeconds,
  type PublicRefreshSeconds,
} from "../public-refresh.ts";
import { parseNotice, type PublicNotice } from "../public-notice.ts";
import { historyDaysOf, type PublicHistoryDays } from "../public-history.ts";
import { CANARY_URL_KEY } from "../canary-url.ts";
import { setSettingStatement } from "../sync/state.ts";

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
  return setSettingStatement(db, "visibility", value);
}

export async function setVisibility(db: DbAdapter, value: Visibility): Promise<void> {
  await setVisibilityStatement(db, value).run();
}

/** How often the public status page refreshes; an absent or unknown row means 60 s. */
export const PUBLIC_REFRESH_KEY = "public_refresh_seconds";

export async function getPublicRefreshSeconds(db: DbAdapter): Promise<PublicRefreshSeconds> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(PUBLIC_REFRESH_KEY)
    .first<{ value: string }>();
  const value = Number(row?.value);
  return isPublicRefreshSeconds(value) ? value : DEFAULT_PUBLIC_REFRESH_SECONDS;
}

export function setPublicRefreshSecondsStatement(db: DbAdapter, value: PublicRefreshSeconds): DbStatement {
  return setSettingStatement(db, PUBLIC_REFRESH_KEY, String(value));
}

/** How many days the public status page shows; an absent row means every stored day. */
export const PUBLIC_HISTORY_KEY = "public_history_days";

export async function getPublicHistoryDays(db: DbAdapter): Promise<PublicHistoryDays | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(PUBLIC_HISTORY_KEY).first<{ value: string }>();
  return historyDaysOf(Number(row?.value));
}

export function setPublicHistoryDaysStatement(db: DbAdapter, value: PublicHistoryDays | null): DbStatement {
  if (value === null) return db.prepare("DELETE FROM settings WHERE key = ?").bind(PUBLIC_HISTORY_KEY);
  return setSettingStatement(db, PUBLIC_HISTORY_KEY, String(value));
}

/** The name of the public status page; an absent row means none. */
export const PUBLIC_TITLE_KEY = "public_title";

export async function getPublicTitle(db: DbAdapter): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(PUBLIC_TITLE_KEY).first<{ value: string }>();
  return row?.value ?? null;
}

export function setPublicTitleStatement(db: DbAdapter, value: string | null): DbStatement {
  if (value === null) return db.prepare("DELETE FROM settings WHERE key = ?").bind(PUBLIC_TITLE_KEY);
  return setSettingStatement(db, PUBLIC_TITLE_KEY, value);
}

/** The address people open this Canary at; an absent row means none. Never public. */
export async function getCanaryUrl(db: DbAdapter): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(CANARY_URL_KEY).first<{ value: string }>();
  return row?.value ?? null;
}

export function setCanaryUrlStatement(db: DbAdapter, value: string | null): DbStatement {
  if (value === null) return db.prepare("DELETE FROM settings WHERE key = ?").bind(CANARY_URL_KEY);
  return setSettingStatement(db, CANARY_URL_KEY, value);
}

/** The announcement on the public status page; an absent row means none. */
export const PUBLIC_NOTICE_KEY = "public_notice";

export async function getPublicNotice(db: DbAdapter): Promise<PublicNotice | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(PUBLIC_NOTICE_KEY).first<{ value: string }>();
  if (!row) return null;
  try {
    const notice = parseNotice(JSON.parse(row.value));
    return typeof notice === "string" ? null : notice;
  } catch {
    return null;
  }
}

export function setPublicNoticeStatement(db: DbAdapter, value: PublicNotice | null): DbStatement {
  if (value === null) return db.prepare("DELETE FROM settings WHERE key = ?").bind(PUBLIC_NOTICE_KEY);
  return setSettingStatement(db, PUBLIC_NOTICE_KEY, JSON.stringify(value));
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
  return setSettingStatement(db, STANDBY_FOR_KEY, monitorId);
}
