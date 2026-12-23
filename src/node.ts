import { serve, type Http2Bindings, type HttpBindings } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { pathToFileURL } from "node:url";
import { isPushPath } from "./access/gate.ts";
import { withNodeGate } from "./access/node.ts";
import { app as apiApp } from "./app.ts";
import { applyMigrations } from "./db/schema.ts";
import { createSqliteAdapter } from "./db/sqlite.ts";
import type { DbAdapter } from "./db/types.ts";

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

/** Opens the SQLite database on first use and applies the schema once. */
function openNodeDatabase(path: string): () => Promise<DbAdapter> {
  let opened: Promise<DbAdapter> | undefined;
  return () => {
    if (!opened) {
      opened = (async () => {
        const adapter = createSqliteAdapter(path);
        await applyMigrations(adapter);
        return adapter;
      })();
      opened.catch(() => {
        opened = undefined;
      });
    }
    return opened;
  };
}

export function startServer(options: {
  port?: number;
  staticRoot?: string;
  databasePath?: string;
} = {}): ReturnType<typeof serve> {
  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const nodeApp = createNodeApp(options.staticRoot);
  const getDatabase = openNodeDatabase(
    options.databasePath ?? process.env.DATABASE_PATH ?? "canary.db",
  );
  const fetch = withNodeGate(
    async (request: Request, bindings: HttpBindings | Http2Bindings) => {
      const env: Record<string, unknown> = { ...bindings };
      if (isPushPath(new URL(request.url).pathname)) {
        env.DB = await getDatabase();
      }
      return nodeApp.fetch(request, env);
    },
  );
  return serve({ fetch, port });
}

function installShutdownHandlers(server: ReturnType<typeof serve>): void {
  const stop = (): void => {
    server.close(() => process.exit(0));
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
  installShutdownHandlers(startServer());
}
