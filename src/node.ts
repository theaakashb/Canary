import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { pathToFileURL } from "node:url";
import { withNodeGate } from "./access/node.ts";
import { app as apiApp } from "./app.ts";
import { applyMigrations } from "./db/schema.ts";
import { createSqliteAdapter } from "./db/sqlite.ts";
import { startNodeScheduler, type NodeScheduler } from "./scheduler/node-timer.ts";

export const DEFAULT_STATIC_ROOT = "dist/client";

function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

export function createNodeApp(staticRoot: string = DEFAULT_STATIC_ROOT): Hono {
  const nodeApp = new Hono();
  nodeApp.route("/", apiApp);
  nodeApp.use("/*", serveStatic({ root: staticRoot }));
  // Deep links fall back to the SPA entry, matching the Cloudflare target's
  // single-page-application asset handling. Unknown API paths stay 404.
  nodeApp.get("*", (c, next) => {
    if (isApiPath(c.req.path)) {
      return next();
    }
    return serveStatic({ root: staticRoot, path: "index.html" })(c, next);
  });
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

/**
 * Open the SQLite database at `DATABASE_PATH` (default `canary.db`), apply the
 * schema and start the scheduler's timer. Stopping it ends the running tick
 * cleanly and closes the database.
 */
export async function startScheduler(
  databasePath: string = process.env.DATABASE_PATH ?? "canary.db",
): Promise<NodeScheduler> {
  const adapter = createSqliteAdapter(databasePath);
  await applyMigrations(adapter);
  const scheduler = startNodeScheduler(adapter);
  return {
    async stop() {
      await scheduler.stop();
      adapter.close();
    },
  };
}

function installShutdownHandlers(
  server: ReturnType<typeof serve>,
  scheduler: Promise<NodeScheduler | undefined>,
): void {
  const stop = (): void => {
    const stopped = scheduler.then((running) => running?.stop()).catch((error: unknown) => {
      console.error("scheduler did not stop cleanly:", error);
    });
    server.close(() => {
      void stopped.finally(() => process.exit(0));
    });
    if ("closeIdleConnections" in server) {
      server.closeIdleConnections();
    }
    // An unfinished request keeps close() waiting, so force remaining
    // connections closed after a short grace period.
    setTimeout(() => {
      if ("closeAllConnections" in server) {
        server.closeAllConnections();
      }
    }, 3000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Without its database Canary cannot work, so it stops at once.
  const scheduler = startScheduler().catch((error: unknown) => {
    console.error("scheduler did not start:", error);
    process.exit(1);
  });
  installShutdownHandlers(startServer(), scheduler);
}
