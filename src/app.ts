import { Hono } from "hono";
import { healthRoute } from "./api/health.ts";
import { registerApiRoutes } from "./api/routes.ts";
import type { ApiEnv } from "./api/types.ts";
import { createPushRoutes } from "./push/routes.ts";

export const app = new Hono<ApiEnv>();

app.get("/api/health", healthRoute);

registerApiRoutes(app);
const pushRoutes = createPushRoutes();
app.route("/api/push", pushRoutes);
// Hono mounts a sub-app's "/" route without a trailing slash; mount it again
// under "/api/push/" so POST /api/push/ with a Bearer token works too.
app.route("/api/push/", pushRoutes);
