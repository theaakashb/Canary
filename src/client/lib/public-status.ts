// The public status page's one request: GET /api/status with a 20-second
// limit that covers the whole answer, body included. A body that stops halfway
// or cannot be read is an error, never an empty answer.

import type { PublicMonitor } from "./types.ts";

export const PUBLIC_STATUS_LIMIT_MS = 20_000;

export type PublicStatusResult =
  | { kind: "no-status" }
  | {
      kind: "ok";
      body: { monitors?: PublicMonitor[]; refresh_seconds?: unknown; updated_at?: unknown };
      /** The server's clock from the Date header, or null; the request is never answered from a cache. */
      serverDate: number | null;
    };

/** Up to 5 s of clock tolerance, as the server allows: an answer this close to the setting is not too old yet. */
export const PUBLIC_ANSWER_TOLERANCE_MS = 5_000;

/** Whether an answer is older than its refresh setting allows, counting the clock tolerance. */
export function publicAnswerTooOld(updatedAt: number, now: number, refreshSeconds: number): boolean {
  return now - updatedAt > refreshSeconds * 1000 + PUBLIC_ANSWER_TOLERANCE_MS;
}

type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export async function loadPublicStatus(fetcher: Fetcher, limitMs: number = PUBLIC_STATUS_LIMIT_MS): Promise<PublicStatusResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitMs);
  // Raced against the fetch and against reading the body, so neither can outlive the limit.
  const aborted = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) reject(new Error("aborted"));
    else controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  aborted.catch(() => undefined);
  try {
    const response = await Promise.race([fetcher("/api/status", { cache: "no-store", signal: controller.signal }), aborted]);
    if (response.status === 404) return { kind: "no-status" };
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await Promise.race([response.json(), aborted])) as { monitors?: PublicMonitor[] };
    const date = Date.parse(response.headers.get("date") ?? "");
    return { kind: "ok", body, serverDate: Number.isFinite(date) ? date : null };
  } finally {
    clearTimeout(timer);
  }
}
