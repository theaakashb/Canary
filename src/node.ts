import { serve, type Http2Bindings, type HttpBindings } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { pathToFileURL } from "node:url";
import { isPublicStatusPagePath, publicStatusPageNotFound } from "./access/gate.ts";
import { nodeGatePolicy, systemLookup, withNodeGate } from "./access/node.ts";
import { HostnameCache } from "./access/rules.ts";
import { formatAddress } from "./access/ip.ts";
import { adminTokenProblemMessage, checkAdminToken } from "./api/auth.ts";
import type { ApiBindings } from "./api/types.ts";
import { isPublicStatusVisible } from "./api/visibility.ts";
import { app as apiApp } from "./app.ts";
import { assetNotFound, isHashedAssetPath, publicPageFile, withPageHeaders } from "./page-headers.ts";
import { applyMigrations } from "./db/schema.ts";
import { createSqliteAdapter, type SqliteAdapter } from "./db/sqlite.ts";
import { startNodeScheduler, type NodeScheduler } from "./scheduler/node-timer.ts";

export const DEFAULT_STATIC_ROOT = "dist/client";
export const DEFAULT_DATABASE_PATH = "canary.db";

function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

export function createNodeApp(staticRoot: string = DEFAULT_STATIC_ROOT): Hono {
  const nodeApp = new Hono();
  nodeApp.route("/", apiApp);
  // Every page and file of the page carries the page headers. A hashed file
  // that is missing is a 404, never the admin page's HTML (which the deep-link
  // fallback would answer), so it is never kept for a year.
  nodeApp.use("/*", async (c, next) => {
    await next();
    if (isApiPath(c.req.path)) return;
    if (isHashedAssetPath(c.req.path) && (c.res.status === 404 || /text\/html/i.test(c.res.headers.get("content-type") ?? ""))) {
      c.res = assetNotFound();
      return;
    }
    c.res = withPageHeaders(c.res, c.req.path);
  });
  // The public page's paths pass the gate: serve only its own files there,
  // never the admin page that unknown paths fall back to.
  nodeApp.use("/*", async (c, next) => {
    if (!isPublicStatusPagePath(c.req.path)) return next();
    const { file } = publicPageFile(c.req.path);
    const served = await serveStatic({ root: staticRoot, path: file })(c, async () => {});
    return served ?? publicStatusPageNotFound();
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

export function databasePathFromEnv(): string {
  return process.env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH;
}

export interface NodeDatabase {
  /** Undefined when the file could not be opened. */
  db: SqliteAdapter | undefined;
  /** Settles once migrations ran; rejects (and has logged why) if the database is unusable. */
  ready: Promise<void>;
}

/**
 * The one database opener on Node: open the file and run the migrations once.
 * A database that cannot be opened or migrated is logged.
 */
export function openNodeDatabase(path: string): NodeDatabase {
  let db: SqliteAdapter | undefined;
  let ready: Promise<void>;
  try {
    const opened = createSqliteAdapter(path);
    db = opened;
    ready = applyMigrations(opened).then(() => undefined);
  } catch (error) {
    ready = Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  ready.catch((error: unknown) => {
    console.error(`Canary: database ${path} is unusable:`, error instanceof Error ? error.message : error);
  });
  return { db, ready };
}

/**
 * Start the HTTP server. With `database` (from `openNodeDatabase`), every
 * route uses that connection; otherwise the database at `databasePath` is
 * opened here, at startup. Requests wait for the migrations and answer 500
 * while the database is unusable.
 */
/** Shared with the scheduler so the health check knows a tick failed since the start. */
export interface HealthState {
  startedAt: number;
  tickFailedAt?: number;
}

export function startServer(options: {
  port?: number;
  staticRoot?: string;
  databasePath?: string;
  database?: NodeDatabase;
  /** Defaults to now, and no failed tick. */
  healthState?: HealthState;
} = {}): ReturnType<typeof serve> {
  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const nodeApp = createNodeApp(options.staticRoot);
  const { db, ready } = options.database ?? openNodeDatabase(options.databasePath ?? databasePathFromEnv());
  const admin = checkAdminToken(process.env.ADMIN_TOKEN);
  if (!admin.ok) {
    console.error(`Canary: ${adminTokenProblemMessage(admin.reason)}`);
  }
  const health = options.healthState ?? { startedAt: Date.now() };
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
      HEARTBEAT_URL: process.env.HEARTBEAT_URL,
      SYNC_TOKEN: process.env.SYNC_TOKEN,
      TARGET: "node",
      STARTED_AT: health.startedAt,
      TICK_FAILED_AT: health.tickFailedAt,
    };
    return nodeApp.fetch(request, env);
  }, policy);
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
  const database = openNodeDatabase(databasePathFromEnv());
  await database.ready;
  const health: HealthState = { startedAt: Date.now() };
  const server = startServer({ database, healthState: health });
  const syncHostnames = new HostnameCache(systemLookup, { sharePending: true });
  const lastGood = new Map<string, string[]>();
  const scheduler = startNodeScheduler(database.db!, {
    heartbeatUrl: process.env.HEARTBEAT_URL,
    syncToken: process.env.SYNC_TOKEN,
    resolveHost: async (hostname) => {
      const addresses = (await syncHostnames.addresses(hostname)).map(formatAddress);
      if (addresses.length > 0) {
        lastGood.set(hostname, addresses);
        return addresses;
      }
      return lastGood.get(hostname) ?? [];
    },
    onError: (error) => {
      health.tickFailedAt = Date.now();
      console.error("scheduler tick failed:", error);
    },
  });
  installShutdownHandlers(server, scheduler, database.db!);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error("Canary did not start:", error);
    process.exit(1);
  });
}
