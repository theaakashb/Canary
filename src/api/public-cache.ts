// In-memory cache of the public status payload, one per process or Worker
// isolate.
//
// Every `/api/status` load reads all monitor rows and all daily rollups, so
// without a server-side cache anyone with the public link could spend the D1
// read quota. The built payload (including the visibility it was built for)
// is kept for a short time and served to every request, whatever its query
// string.
//
// Staleness: a payload is served for at most `PUBLIC_SERVER_CACHE_MS` after
// its load started, and each response's `max-age` is what is left of
// `PUBLIC_MAX_STALENESS_MS` at that point, so server cache plus browser cache
// never exceed the documented 60 s. That holds for a visibility change too:
// the visibility is part of the cached payload, so turning visibility off or
// lowering its level never serves the older, more detailed payload beyond
// that limit. The isolate that changes the setting forgets its cache at once.
//
// In-flight loads: on Node, concurrent requests share one pending load. On
// Workers a pending load belongs to the request that started it; awaiting it
// from another request can hang if the first request is cancelled. So on
// Workers each request that finds no usable payload does its own load,
// except that while one load in this isolate is under way (for at most
// `LOAD_TIMEOUT_MS`), other requests are served the previous payload if it is
// still within `PUBLIC_SERVER_CACHE_MS`. Fresh payloads are reused for
// `PUBLIC_FRESH_MS`, so with a previous payload present at most one refresh
// runs per isolate at a time. A failed load is never cached.

import type { DbAdapter } from "../db/types.ts";
import {
  PUBLIC_CACHE_SECONDS,
  loadPublicMonitors,
  publicStatusPayload,
  type PublicStatusResponse,
} from "./public.ts";
import { getVisibility, type Visibility } from "./settings.ts";

/** Total staleness allowed: server cache plus browser `max-age`. */
export const PUBLIC_MAX_STALENESS_MS = PUBLIC_CACHE_SECONDS * 1000;
/** A payload is reused without a new load for this long after its load started. */
export const PUBLIC_FRESH_MS = 20_000;
/** A payload is never served once this old, even while a refresh is running. */
export const PUBLIC_SERVER_CACHE_MS = 30_000;
/** A refresh that has not finished after this long no longer holds other requests back. */
export const PUBLIC_LOAD_TIMEOUT_MS = 10_000;

export interface PublicSnapshot {
  visibility: Visibility;
  /** Null when visibility is `off`. */
  payload: PublicStatusResponse | null;
  /** When the load that built this snapshot started (epoch ms). */
  readAt: number;
}

export type PublicLoader = (db: DbAdapter) => Promise<Omit<PublicSnapshot, "readAt">>;

export const loadPublicSnapshot: PublicLoader = async (db) => {
  const visibility = await getVisibility(db);
  if (visibility === "off") return { visibility, payload: null };
  const monitors = await loadPublicMonitors(db);
  return { visibility, payload: publicStatusPayload(visibility, monitors) };
};

export class PublicStatusCache {
  readonly #load: PublicLoader;
  readonly #now: () => number;
  #entry: PublicSnapshot | null = null;
  #generation = 0;
  #pending: { generation: number; promise: Promise<PublicSnapshot> } | null = null;
  #refreshingSince: number | null = null;

  constructor(options: { load?: PublicLoader; now?: () => number } = {}) {
    this.#load = options.load ?? loadPublicSnapshot;
    this.#now = options.now ?? Date.now;
  }

  /**
   * The current snapshot. `sharePending` shares one in-flight load between
   * concurrent requests; use it on Node only.
   */
  async get(db: DbAdapter, options: { sharePending: boolean }): Promise<PublicSnapshot> {
    const now = this.#now();
    const entry = this.#entry;
    const age = entry === null ? Number.POSITIVE_INFINITY : now - entry.readAt;
    if (entry !== null && age >= 0 && age < PUBLIC_FRESH_MS) return entry;

    const refreshing =
      (this.#pending !== null && this.#pending.generation === this.#generation) ||
      (this.#refreshingSince !== null && now - this.#refreshingSince < PUBLIC_LOAD_TIMEOUT_MS);
    if (entry !== null && refreshing && age >= 0 && age < PUBLIC_SERVER_CACHE_MS) return entry;

    if (options.sharePending && this.#pending !== null && this.#pending.generation === this.#generation) {
      return this.#pending.promise;
    }
    const promise = this.#refresh(db);
    if (options.sharePending) {
      const pending = { generation: this.#generation, promise };
      this.#pending = pending;
      const clear = (): void => {
        if (this.#pending === pending) this.#pending = null;
      };
      promise.then(clear, clear);
    }
    return promise;
  }

  async #refresh(db: DbAdapter): Promise<PublicSnapshot> {
    const generation = this.#generation;
    const started = this.#now();
    this.#refreshingSince = started;
    try {
      const loaded = await this.#load(db);
      const snapshot: PublicSnapshot = { ...loaded, readAt: started };
      // A load that started before a reset or before a newer stored load must
      // not replace it.
      if (generation === this.#generation && (this.#entry === null || this.#entry.readAt <= started)) {
        this.#entry = snapshot;
      }
      return snapshot;
    } finally {
      if (this.#refreshingSince === started) this.#refreshingSince = null;
    }
  }

  /** `Cache-Control` for a response built from `snapshot`, within the staleness limit. */
  cacheControl(snapshot: PublicSnapshot): string {
    const age = Math.max(0, this.#now() - snapshot.readAt);
    const seconds = Math.max(0, Math.floor((PUBLIC_MAX_STALENESS_MS - age) / 1000));
    return `public, max-age=${seconds}`;
  }

  /** Forget the cached payload and any load in flight, for example after a settings change. */
  reset(): void {
    this.#generation += 1;
    this.#entry = null;
    this.#pending = null;
    this.#refreshingSince = null;
  }
}

/** The cache used by the `/api/status` route in this process or isolate. */
export const publicStatusCache = new PublicStatusCache();

export function resetPublicStatusCache(): void {
  publicStatusCache.reset();
}
