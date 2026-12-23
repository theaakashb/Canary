// Cached visibility check for the network gate's public-status exemption.
//
// The gate runs before every request, so reading `settings` from D1 on each
// public-status request would let anyone who keeps requesting the path cause
// unbounded D1 reads. One value is cached per process/Worker isolate: a
// successful read for 60 s (the documented public cache time) and a failed
// read for 10 s, during which the gate refuses. A failure is never cached as
// visible.

import type { DbAdapter } from "../db/types.ts";
import { getVisibility } from "./settings.ts";
import { PUBLIC_CACHE_SECONDS } from "./public.ts";

export const VISIBILITY_CACHE_TTL_MS = PUBLIC_CACHE_SECONDS * 1000;
export const VISIBILITY_ERROR_CACHE_TTL_MS = 10_000;
/** A visibility read that takes longer is treated as failed, so the gate refuses quickly. */
export const VISIBILITY_READ_TIMEOUT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("visibility read timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let cache: { value: boolean; expiresAt: number } | null = null;

/**
 * Whether public status paths may pass the network gate. Fails closed: a
 * missing database or a failed read returns false and is cached briefly.
 */
export async function isPublicStatusVisible(
  db: DbAdapter | undefined,
  now: number = Date.now(),
  timeoutMs: number = VISIBILITY_READ_TIMEOUT_MS,
): Promise<boolean> {
  if (cache !== null && now < cache.expiresAt) return cache.value;
  if (db === undefined) {
    cache = { value: false, expiresAt: now + VISIBILITY_ERROR_CACHE_TTL_MS };
    return false;
  }
  try {
    const visible = (await withTimeout(getVisibility(db), timeoutMs)) !== "off";
    cache = { value: visible, expiresAt: now + VISIBILITY_CACHE_TTL_MS };
    return visible;
  } catch {
    cache = { value: false, expiresAt: now + VISIBILITY_ERROR_CACHE_TTL_MS };
    return false;
  }
}

/** Forget the cached value. Used by tests and after a settings change. */
export function resetVisibilityCache(): void {
  cache = null;
}
