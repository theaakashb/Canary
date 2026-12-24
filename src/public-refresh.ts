// How often the public status page refreshes. One setting drives the lifetime
// of the stored public answer, the browser cache time and the page's timer.

export const PUBLIC_REFRESH_VALUES = [60, 300, 900] as const;
export type PublicRefreshSeconds = (typeof PUBLIC_REFRESH_VALUES)[number];
export const DEFAULT_PUBLIC_REFRESH_SECONDS: PublicRefreshSeconds = 60;

export function isPublicRefreshSeconds(value: unknown): value is PublicRefreshSeconds {
  return typeof value === "number" && (PUBLIC_REFRESH_VALUES as readonly number[]).includes(value);
}

/** A stored or received value, or the default 60 s when it is missing or not one of the three choices. */
export function refreshSecondsOf(value: unknown): PublicRefreshSeconds {
  return isPublicRefreshSeconds(value) ? value : DEFAULT_PUBLIC_REFRESH_SECONDS;
}
