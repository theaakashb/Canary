import { Hono } from "hono";
import { healthRoute } from "./api/health.ts";
import { registerApiRoutes } from "./api/routes.ts";
import type { ApiEnv } from "./api/types.ts";
import { createPushRoutes } from "./push/routes.ts";

export function createApp(options: { now?: () => number } = {}): Hono<ApiEnv> {
  const created = new Hono<ApiEnv>();
  created.get("/api/health", healthRoute);
  registerApiRoutes(created, options);
  const pushRoutes = createPushRoutes({ now: options.now });
  created.route("/api/push", pushRoutes);
  // Hono mounts a sub-app's "/" route without a trailing slash; mount it again
  // under "/api/push/" so POST /api/push/ with a Bearer token works too.
  created.route("/api/push/", pushRoutes);
  return created;
}

export const app = createApp();
