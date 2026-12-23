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

export function databasePathFromEnv(): string {
  return process.env.DATABASE_PATH ?? "canary.db";
}

/**
 * Start the HTTP server. With `database`, pushes use that adapter, already
 * migrated; otherwise the database at `databasePath` is opened on first use.
 */
export function startServer(options: {
  port?: number;
  staticRoot?: string;
  databasePath?: string;
  database?: DbAdapter;
} = {}): ReturnType<typeof serve> {
  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const nodeApp = createNodeApp(options.staticRoot);
  const given = options.database;
  const getDatabase = given
    ? () => Promise.resolve(given)
    : openNodeDatabase(options.databasePath ?? databasePathFromEnv());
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

/**
 * On SIGTERM or SIGINT: stop the scheduler (its running tick writes what
 * finished) and close the HTTP server, then close the database, which both
 * use, and exit.
 */
function installShutdownHandlers(
  server: ReturnType<typeof serve>,
  scheduler: NodeScheduler,
  database: { close(): void },
): void {
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    const schedulerStopped = scheduler.stop().catch((error: unknown) => {
      console.error("scheduler did not stop cleanly:", error);
    });
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    void Promise.all([schedulerStopped, serverClosed]).finally(() => {
      database.close();
      process.exit(0);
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

/**
 * The Node entrypoint: one database connection, migrated before the HTTP
 * server and the scheduler's timer start, and closed after both have stopped.
 * Without its database Canary cannot work, so it stops at once.
 */
async function main(): Promise<void> {
  const database = createSqliteAdapter(databasePathFromEnv());
  await applyMigrations(database);
  const server = startServer({ database });
  const scheduler = startNodeScheduler(database, { heartbeatUrl: process.env.HEARTBEAT_URL });
  installShutdownHandlers(server, scheduler, database);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error("Canary did not start:", error);
    process.exit(1);
  });
}
