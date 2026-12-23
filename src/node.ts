import { serve, type Http2Bindings, type HttpBindings } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { pathToFileURL } from "node:url";
import { isPublicStatusPagePath, publicStatusPageNotFound } from "./access/gate.ts";
import { nodeGatePolicy, withNodeGate } from "./access/node.ts";
import { adminTokenProblemMessage, checkAdminToken } from "./api/auth.ts";
import type { ApiBindings } from "./api/types.ts";
import { isPublicStatusVisible } from "./api/visibility.ts";
import { app as apiApp } from "./app.ts";
import { applyMigrations } from "./db/schema.ts";
import { createSqliteAdapter, type SqliteAdapter } from "./db/sqlite.ts";

export const DEFAULT_STATIC_ROOT = "dist/client";
export const DEFAULT_DATABASE_PATH = "canary.db";

function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

export function createNodeApp(staticRoot: string = DEFAULT_STATIC_ROOT): Hono {
  const nodeApp = new Hono();
  nodeApp.route("/", apiApp);
  // The public page is not built yet: never fall back to the admin page here.
  nodeApp.use("/*", async (c, next) => {
    if (isPublicStatusPagePath(c.req.path)) return publicStatusPageNotFound();
    await next();
  });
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
  databasePath?: string;
} = {}): ReturnType<typeof serve> {
  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const nodeApp = createNodeApp(options.staticRoot);
  const databasePath = options.databasePath ?? process.env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH;
  // The one database opener: opened and migrated once at startup. A database
  // that cannot be opened or migrated is logged, and requests answer 500.
  let db: SqliteAdapter | undefined;
  let ready: Promise<void>;
  try {
    const opened = createSqliteAdapter(databasePath);
    db = opened;
    ready = applyMigrations(opened).then(() => undefined);
  } catch (error) {
    ready = Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  ready.catch((error: unknown) => {
    console.error(`Canary: database ${databasePath} is unusable:`, error instanceof Error ? error.message : error);
  });
  const admin = checkAdminToken(process.env.ADMIN_TOKEN);
  if (!admin.ok) {
    console.error(`Canary: ${adminTokenProblemMessage(admin.reason)}`);
  }
  const policy = {
    ...nodeGatePolicy(),
    publicStatusVisible: () => isPublicStatusVisible(db),
  };
  const fetch = withNodeGate(async (request: Request, bindings: HttpBindings | Http2Bindings) => {
    try {
      await ready;
    } catch {
      return new Response(JSON.stringify({ error: "database_unavailable", message: "Database is unusable" }), {
        status: 500,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    const env: ApiBindings & (HttpBindings | Http2Bindings) = {
      ...bindings,
      DB: db,
      ADMIN_TOKEN: process.env.ADMIN_TOKEN,
      TARGET: "node",
    };
    return nodeApp.fetch(request, env);
  }, policy);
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
