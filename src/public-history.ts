// How many days of history the public status page shows. `null` (the default)
// means every stored day, which daily rollup retention limits to a year.

export const PUBLIC_HISTORY_VALUES = [7, 30, 90] as const;
export type PublicHistoryDays = (typeof PUBLIC_HISTORY_VALUES)[number];

export function isPublicHistoryDays(value: unknown): value is PublicHistoryDays {
  return typeof value === "number" && (PUBLIC_HISTORY_VALUES as readonly number[]).includes(value);
}

/** A stored or received value, or null when it is missing or not one of the three choices. */
export function historyDaysOf(value: unknown): PublicHistoryDays | null {
  return isPublicHistoryDays(value) ? value : null;
}
