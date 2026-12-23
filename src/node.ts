import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { pathToFileURL } from "node:url";
import { withNodeGate } from "./access/node.ts";
import { app as apiApp } from "./app.ts";

export const DEFAULT_STATIC_ROOT = "dist/client";

export function createNodeApp(staticRoot: string = DEFAULT_STATIC_ROOT): Hono {
  const nodeApp = new Hono();
  nodeApp.route("/", apiApp);
  nodeApp.use("/*", serveStatic({ root: staticRoot }));
  return nodeApp;
}

export function startServer(options: {
  port?: number;
  staticRoot?: string;
} = {}): ReturnType<typeof serve> {
  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const nodeApp = createNodeApp(options.staticRoot);
  return serve({ fetch: withNodeGate(nodeApp.fetch), port });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}
