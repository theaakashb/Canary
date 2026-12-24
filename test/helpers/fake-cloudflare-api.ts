// A fake Cloudflare API on localhost, enough for the real `cf` to list and
// create D1 databases, apply migrations, deploy a Worker and deploy a Preview.
// D1 queries run on real in-memory SQLite. Every request is recorded so tests
// can check what `cf` sent. Point `cf` at it with CLOUDFLARE_API_BASE_URL.

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";

export interface RecordedRequest {
  method: string;
  path: string;
  body: string;
}

export interface FakeDatabase {
  uuid: string;
  name: string;
  sqlite: DatabaseSync;
}

export interface FakeApi {
  url: string;
  requests: RecordedRequest[];
  databases: FakeDatabase[];
  /** Adds a database; `uuid` lets a test give two names the same ID. */
  addDatabase(name: string, uuid?: string): FakeDatabase;
  /** SQL containing this text is answered with HTTP 200 and `success: false`, and not run. */
  reportFailureFor?: string;
  /** The Worker's bindings, as last changed in the dashboard; `cf deploy` then compares them with the new ones. */
  dashboardBindings?: Record<string, unknown>[];
  /** The rest of that Worker's settings, such as its compatibility date. */
  dashboardScript?: Record<string, unknown>;
  /** Paths of requests that got the catch-all answer. */
  unhandled: string[];
  close(): Promise<void>;
}

const ok = (result: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ success: true, errors: [], messages: [], result, ...extra });
const fail = (code: number, message: string) =>
  JSON.stringify({ success: false, errors: [{ code, message }], messages: [], result: null });

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function runSql(db: DatabaseSync, sql: string): unknown[] {
  if (/^\s*SELECT/i.test(sql)) {
    return [{ results: db.prepare(sql).all(), success: true, meta: {} }];
  }
  db.exec("BEGIN");
  try {
    db.exec(sql);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return [{ results: [], success: true, meta: {} }];
}

/** Plausible answers for the Workers endpoints a deploy touches. */
const WORKER_ROUTES: [RegExp, () => unknown][] = [
  [/^GET \/accounts\/[^/]+\/workers\/scripts\/[^/]+\/deployments$/, () => ({ deployments: [] })],
  [
    /^GET \/accounts\/[^/]+\/workers\/services\/[^/]+$/,
    () => ({
      id: "canary",
      default_environment: {
        environment: "production",
        script: { id: "canary", tag: "fake-tag", etag: "fake-etag", last_deployed_from: "cf" },
      },
    }),
  ],
  [/^GET \/accounts\/[^/]+\/workers\/scripts\/[^/]+\/secrets$/, () => [{ name: "ALLOWED_CLIENTS", type: "secret_text" }]],
  [/^POST \/accounts\/[^/]+\/workers\/scripts\/[^/]+\/assets-upload-session$/, () => ({ jwt: "fake-jwt", buckets: [] })],
  [/^GET \/accounts\/[^/]+\/workers\/scripts\/[^/]+\/settings$/, () => ({ bindings: [], tags: [] })],
  [
    /^GET \/accounts\/[^/]+\/workers\/workers\/[^/]+$/,
    () => ({ id: "fake-worker-id", name: "canary", subdomain: { enabled: true, previews_enabled: true } }),
  ],
  [
    /^GET \/accounts\/[^/]+\/workers\/workers\/[^/]+\/previews\/[^/]+$/,
    () => ({ id: "fake-preview-id", name: "feature-x", slug: "feature-x", urls: ["https://feature-x-canary.example.workers.dev"] }),
  ],
  [
    /^GET \/accounts\/[^/]+\/workers\/workers\/[^/]+\/previews\/[^/]+\/deployments\/latest$/,
    () => ({ id: "fake-preview-deployment-0", env: {} }),
  ],
  [
    /^POST \/accounts\/[^/]+\/workers\/workers\/[^/]+\/previews\/[^/]+\/deployments$/,
    () => ({ id: "fake-preview-deployment", urls: ["https://fake-preview-deployment-canary.example.workers.dev"] }),
  ],
  [/^GET \/accounts\/[^/]+\/workers\/subdomain$/, () => ({ subdomain: "example" })],
  [/^(GET|POST) \/accounts\/[^/]+\/workers\/scripts\/[^/]+\/subdomain$/, () => ({ enabled: true, previews_enabled: true })],
  [
    /^POST \/accounts\/[^/]+\/workers\/scripts\/[^/]+\/versions$/,
    () => ({ id: "fake-version", number: 1, metadata: {}, resources: { script: { etag: "e" }, bindings: [] } }),
  ],
  [
    /^POST \/accounts\/[^/]+\/workers\/scripts\/[^/]+\/deployments$/,
    () => ({ id: "fake-deployment", versions: [{ version_id: "fake-version", percentage: 100 }] }),
  ],
  [/^PATCH \/accounts\/[^/]+\/workers\/scripts\/[^/]+\/script-settings$/, () => ({})],
  [/^PUT \/accounts\/[^/]+\/workers\/scripts\/[^/]+\/schedules$/, () => ({ schedules: [{ cron: "* * * * *" }] })],
  [/^PUT \/accounts\/[^/]+\/workers\/scripts\/[^/]+$/, () => ({ id: "canary", etag: "fake-etag", deployment_id: "fake-deployment" })],
];

export async function startFakeApi(): Promise<FakeApi> {
  const requests: RecordedRequest[] = [];
  const unhandled: string[] = [];
  const databases: FakeDatabase[] = [];
  const addDatabase = (name: string, uuid: string = randomUUID()) => {
    const db = { uuid, name, sqlite: new DatabaseSync(":memory:") };
    databases.push(db);
    return db;
  };
  const api = {} as FakeApi;
  const find = (idOrName: string) => databases.find((db) => db.uuid === idOrName || db.name === idOrName);

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const body = await readBody(request);
    const method = request.method ?? "GET";
    const path = url.pathname.replace(/^\/client\/v4/, "");
    requests.push({ method, path, body });
    const send = (status: number, payload: string) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(payload);
    };

    let match: RegExpMatchArray | null;
    if (/^\/accounts\/[^/]+\/d1\/database$/.test(path)) {
      if (method === "GET") {
        const name = url.searchParams.get("name") ?? "";
        const list = databases
          .filter((db) => db.name.includes(name))
          .map((db) => ({ uuid: db.uuid, name: db.name }));
        return send(200, ok(list, { result_info: { count: list.length, page: 1, per_page: 1000 } }));
      }
      if (method === "POST") {
        const { name } = JSON.parse(body) as { name: string };
        if (find(name)) return send(400, fail(7502, "A database with that name already exists."));
        const db = addDatabase(name);
        return send(200, ok({ uuid: db.uuid, name: db.name }));
      }
    }
    if ((match = path.match(/^\/accounts\/[^/]+\/d1\/database\/([^/]+)$/)) && method === "GET") {
      const db = find(decodeURIComponent(match[1]));
      if (!db) return send(404, fail(7404, "The database could not be found."));
      return send(200, ok({ uuid: db.uuid, name: db.name }));
    }
    if ((match = path.match(/^\/accounts\/[^/]+\/d1\/database\/([^/]+)\/(query|raw)$/)) && method === "POST") {
      const db = find(match[1]);
      if (!db) return send(404, fail(7404, "The database could not be found."));
      const { sql } = JSON.parse(body) as { sql: string };
      if (api.reportFailureFor && sql.includes(api.reportFailureFor)) {
        return send(200, ok([{ results: [], success: false, meta: {} }]));
      }
      try {
        return send(200, ok(runSql(db.sqlite, sql)));
      } catch (error) {
        return send(400, fail(7500, error instanceof Error ? error.message : String(error)));
      }
    }
    if (api.dashboardBindings && method === "GET") {
      if (/\/workers\/scripts\/[^/]+\/secrets$/.test(path)) {
        return send(200, ok(api.dashboardBindings.filter((binding) => binding.type === "secret_text")));
      }
      if (/\/workers\/scripts\/[^/]+\/bindings$/.test(path)) return send(200, ok(api.dashboardBindings));
      if (/\/workers\/scripts\/[^/]+\/schedules$/.test(path)) return send(200, ok({ schedules: [{ cron: "* * * * *" }] }));
      if (/\/workers\/services\/[^/]+$/.test(path)) {
        return send(200, ok({
          id: "canary",
          default_environment: {
            environment: "production",
            script: { id: "canary", tag: "fake-tag", last_deployed_from: "dash", ...api.dashboardScript },
          },
        }));
      }
    }
    for (const [pattern, answer] of WORKER_ROUTES) {
      if (pattern.test(`${method} ${path}`)) return send(200, ok(answer()));
    }
    unhandled.push(`${method} ${path}`);
    send(200, ok({}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  Object.assign(api, {
    url: `http://127.0.0.1:${port}/client/v4`,
    requests,
    databases,
    addDatabase,
    unhandled,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  return api;
}
