import { DAY_MS } from "../state/engine.ts";

/** A verified certificate with this many days or less left makes its monitor `degraded`. */
export const CERTIFICATE_WARNING_DAYS = 14;

/** What to say about a certificate that ends at `validTo`, or null while it has more than 14 days left. */
export function certificateWarning(validTo: number, now: number): string | null {
  const left = validTo - now;
  if (left > CERTIFICATE_WARNING_DAYS * DAY_MS) return null;
  // Only on a connection opened before the end: a new one fails verification.
  if (left <= 0) return "certificate has expired";
  if (left < DAY_MS) return "certificate expires in less than 1 day";
  const days = Math.round(left / DAY_MS);
  return `certificate expires in ${days} ${days === 1 ? "day" : "days"}`;
}
