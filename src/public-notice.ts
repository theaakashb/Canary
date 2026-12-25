// The announcement the owner can put on the public status page. The public page
// imports only the type from here, so this adds no file to what it loads.

export const NOTICE_MAX_LENGTH = 280;
export const NOTICE_LEVELS = ["info", "problem"] as const;

export interface PublicNotice {
  /** Plain text. */
  text: string;
  level: (typeof NOTICE_LEVELS)[number];
  /** Epoch ms from which it is no longer shown, or null. */
  ends_at: number | null;
}

/** A received or stored notice with its line breaks tidied, or why it is refused. A past end time is for the caller. */
export function parseNotice(value: unknown): PublicNotice | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "public_notice must be an object or null";
  const { text, level, ends_at: endsAt = null, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return "public_notice takes text, level and ends_at";
  if (typeof text !== "string") return "public_notice.text must be a string";
  const tidy = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (tidy === "" || tidy.length > NOTICE_MAX_LENGTH) return `public_notice.text must be 1 to ${NOTICE_MAX_LENGTH} characters`;
  if (!(NOTICE_LEVELS as readonly unknown[]).includes(level)) return "public_notice.level must be 'info' or 'problem'";
  if (endsAt !== null && !(Number.isSafeInteger(endsAt) && (endsAt as number) > 0)) {
    return "public_notice.ends_at must be a time in epoch milliseconds, or null";
  }
  return { text: tidy, level: level as PublicNotice["level"], ends_at: endsAt as number | null };
}
