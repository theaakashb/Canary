import { Hono } from "hono";
import { createPushRoutes } from "./push/routes.ts";

export const app = new Hono();

app.get("/api/health", (c) => c.json({ status: "ok" }));
app.route("/api/push", createPushRoutes());
