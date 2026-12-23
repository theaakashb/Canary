import { Hono } from "hono";
import { registerApiRoutes } from "./api/routes.ts";
import type { ApiEnv } from "./api/types.ts";

export const app = new Hono<ApiEnv>();

app.get("/api/health", (c) => c.json({ status: "ok" }));

registerApiRoutes(app);
