// The status badge: a small plain SVG with one monitor's name and state, for
// other pages to embed. It reads the same stored public snapshot as
// /api/status and follows the same visibility rules. Nothing from a monitor is
// ever put in the SVG unescaped, and the SVG holds no script, style or link.

import type { PublicMonitor } from "./public.ts";

export type BadgeState = "up" | "degraded" | "down" | "paused" | "maintenance" | "nodata";

export const BADGE_STATE_WORD = "Up";

/** The badge's word for a monitor, from the public snapshot's internal fields. */
export function badgeState(monitor: Pick<PublicMonitor, "state" | "paused" | "maintenance">): { word: string; colour: string } {
  if (monitor.maintenance !== null) return { word: "Maintenance", colour: "#a3a39f" };
  if (monitor.state === null) return monitor.paused ? { word: "Paused", colour: "#a3a39f" } : { word: "No data", colour: "#a3a39f" };
  if (monitor.state === "up") return { word: "Up", colour: "#45d65f" };
  if (monitor.state === "degraded") return { word: "Degraded", colour: "#ffd400" };
  return { word: "Down", colour: "#ff6b61" };
}

/** Characters an XML 1.0 document may hold: tab, line breaks, and the valid ranges (no lone surrogates or controls). */
function xmlText(text: string): string {
  let out = "";
  // for..of walks code points, so a valid pair stays whole and a lone surrogate is dropped.
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x9 || cp === 0xa || cp === 0xd || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff)) out += ch;
  }
  return out;
}

/** Text for XML: markup characters escaped, invalid XML characters and lone surrogates removed. */
export function escapeXml(text: string): string {
  return xmlText(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Room for the name on the badge at 13 px: 220 wide less 14 px padding on each side. */
const NAME_ROOM_PX = 190;
const ELLIPSIS_PX = 11;

/** A rough width of one character at 13 px: wide scripts and emoji are full width, capital letters and digits less. */
function charPx(cp: number): number {
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 13;
  }
  if ("MW@%".includes(String.fromCodePoint(cp))) return 11;
  if (cp >= 0x41 && cp <= 0x5a) return 9;
  if (cp >= 0x61 && cp <= 0x7a) return 7.5;
  if (cp >= 0x30 && cp <= 0x39) return 7.5;
  return 5;
}

/** The name cut to fit a small badge by its width, with an ellipsis when it was cut. */
export function badgeName(name: string): string {
  const chars = Array.from(name);
  const total = chars.reduce((sum, ch) => sum + charPx(ch.codePointAt(0)!), 0);
  if (total <= NAME_ROOM_PX) return name;
  let used = 0;
  let out = "";
  for (const ch of chars) {
    const width = charPx(ch.codePointAt(0)!);
    if (used + width + ELLIPSIS_PX > NAME_ROOM_PX) break;
    out += ch;
    used += width;
  }
  return `${out}…`;
}

/**
 * The badge as SVG text. 220 x 48: the monitor's name on the first line and
 * the state word in the state's colour on the second. Presentation attributes
 * only, so the response needs no stylesheet or script.
 */
export function badgeSvg(monitor: Pick<PublicMonitor, "name" | "state" | "paused" | "maintenance">): string {
  const state = badgeState(monitor);
  const name = escapeXml(badgeName(monitor.name));
  const word = escapeXml(state.word);
  const label = escapeXml(`${monitor.name}: ${state.word}`);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="48" viewBox="0 0 220 48" role="img" aria-label="${label}">` +
    `<title>${label}</title>` +
    `<rect x="0.5" y="0.5" width="219" height="47" rx="10" fill="#141414" stroke="#2b2b2b"/>` +
    `<text x="14" y="20" fill="#f4f4f2" font-family="system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-size="13">${name}</text>` +
    `<text x="14" y="37" fill="${state.colour}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="12">${word}</text>` +
    `</svg>`
  );
}

/**
 * The grey badge shown when the state cannot be known (the snapshot is too old,
 * cannot be read or rebuilt, or does not tell whether public status is on):
 * 200 so a page embedding it shows no broken image, with no monitor name.
 */
export function badgeUnknownSvg(): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="48" viewBox="0 0 220 48" role="img" aria-label="Status unknown">` +
    `<title>Status unknown</title>` +
    `<rect x="0.5" y="0.5" width="219" height="47" rx="10" fill="#141414" stroke="#2b2b2b"/>` +
    `<text x="14" y="29" fill="#a3a39f" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="12">unknown</text>` +
    `</svg>`
  );
}

/** Headers for a badge answer: no script, no external load, no framing, and the snapshot's own cache time. */
export function badgeHeaders(cacheControl: string): Record<string, string> {
  return {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Cache-Control": cacheControl,
    "Content-Security-Policy":
      "default-src 'none'; script-src 'none'; style-src 'none'; img-src 'none'; font-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    // Shared caches in front of a Docker or Cloudflare installation must not keep a badge past the answer:
    // only the browser holds it, for the snapshot's remaining cache time. The public answer has no SVG extension
    // that a CDN would cache by default.
    "CDN-Cache-Control": "no-store",
    "Cloudflare-CDN-Cache-Control": "no-store",
  };
}

/** The one 404 for a badge: an unknown id, or public visibility off. Identical, so neither reveals the other. */
export function badgeNotFound(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "CDN-Cache-Control": "no-store",
      "Cloudflare-CDN-Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
