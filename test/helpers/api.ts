import { app } from "../../src/app.ts";
import { resetPublicStatusCache } from "../../src/api/public-cache.ts";
import type { ApiBindings } from "../../src/api/types.ts";
import { resetVisibilityCache } from "../../src/api/visibility.ts";
import { d1, resetBackend, sqlite, type TestBackend } from "./backends.ts";

export const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";

/** The app's bindings for one backend: D1 as Cloudflare, SQLite as the Node server. */
export function envFor(backend: TestBackend, overrides: Partial<ApiBindings> = {}): ApiBindings {
  return { DB: backend.adapter, ADMIN_TOKEN, TARGET: backend.name === "d1" ? "cloudflare" : "node", ...overrides };
}

/** A request signed in with the admin token, with a JSON body when one is given. */
export async function adminRequest(env: ApiBindings, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${ADMIN_TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.fetch(
    new Request(`https://canary.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
  );
}

/** Empty both databases, their settings and the in-process caches of public answers. */
export async function resetBothAndCaches(): Promise<void> {
  resetVisibilityCache();
  resetPublicStatusCache();
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter.prepare("DELETE FROM settings").run();
  }
}
