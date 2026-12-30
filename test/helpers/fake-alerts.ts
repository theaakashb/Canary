import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { listen } from "./targets.ts";

/**
 * A local stand-in for Telegram's Bot API, webhook receivers and a
 * heartbeat service. Tests never reach the real Telegram.
 *
 * - `POST /bot<token>/sendMessage`: answers by the `chat_id` in the body:
 *   `ok` (default) 200 `{ok:true}`; `fail` 500; `slow` after 10 s;
 *   `limited` 429 with `retry_after: 600`; `missing` 400 "chat not found";
 *   `echo` 400 with a description that repeats the URL path (and the token).
 *   `old` 400 for a message with entities, 200 for plain text;
 *   `mode(chat, ...)` overrides that per chat. `editMessageText` answers the same way.
 * - `POST /hook/<mode>[?...]`: `ok` 200, `fail` 500, `dead` never answers,
 *   `redirect` 302 to `/hook/ok`, `limited` 429 with `Retry-After: 300`,
 *   `hour` 429 with `Retry-After: 3600`, `gone` 410. `mode(path, ...)`
 *   overrides per hook name. Telegram also has `blocked` (403) and `notok`
 *   (200 without `"ok": true`).
 * - `GET /beat[?...]`: 200, or `dead` / `fail` when set with `mode("beat", ...)`.
 */
export interface FakeRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
  json: Record<string, unknown> | null;
}

export interface FakeAlerts {
  base: string;
  requests: FakeRequest[];
  /** Requests to `/bot.../sendMessage`, as parsed bodies. */
  telegram(): Record<string, unknown>[];
  /** Requests to `/bot.../editMessageText`, as parsed bodies. */
  edits(): Record<string, unknown>[];
  /** Webhook calls, as parsed bodies. */
  hooks(path?: string): Record<string, unknown>[];
  beats(): number;
  mode(key: string, mode: string): void;
  url(path: string): string;
  reset(): void;
  close(): Promise<void>;
}

export async function startFakeAlerts(): Promise<FakeAlerts> {
  const requests: FakeRequest[] = [];
  const modes = new Map<string, string>();
  const sockets = new Set<Socket>();

  const reply = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  };

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const body = Buffer.concat(chunks).toString("utf8");
      let json: Record<string, unknown> | null;
      try {
        json = JSON.parse(body) as Record<string, unknown>;
      } catch {
        json = null;
      }
      requests.push({ method: request.method ?? "", path: `${url.pathname}${url.search}`, headers: request.headers, body, json });

      if (/^\/bot[^/]+\/(sendMessage|editMessageText)$/.test(url.pathname)) {
        const chat = String(json?.chat_id ?? "ok");
        const mode = modes.get(chat) ?? chat;
        if (mode === "fail") return reply(response, 500, { ok: false, error_code: 500, description: "Internal Server Error" });
        if (mode === "slow") return void setTimeout(() => reply(response, 200, { ok: true }), 10_000).unref();
        if (mode === "limited") {
          return reply(response, 429, {
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 600",
            parameters: { retry_after: 600 },
          });
        }
        if (mode === "missing") return reply(response, 400, { ok: false, error_code: 400, description: "Bad Request: chat not found" });
        if (mode === "old" && json?.entities !== undefined) {
          return reply(response, 400, { ok: false, error_code: 400, description: "Bad Request: unsupported entity" });
        }
        if (mode === "blocked") return reply(response, 403, { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" });
        if (mode === "notok") return reply(response, 200, { ok: false });
        if (mode === "echo") {
          return reply(response, 400, { ok: false, error_code: 400, description: `Bad Request: no such path ${url.pathname}` });
        }
        return reply(response, 200, { ok: true, result: { message_id: requests.length } });
      }
      const hook = /^\/hook\/([^/]+)$/.exec(url.pathname);
      if (hook) {
        const mode = modes.get(hook[1]) ?? hook[1];
        if (mode === "fail") return reply(response, 500, {});
        if (mode === "dead") return;
        if (mode === "redirect") return void response.writeHead(302, { location: "/hook/ok" }).end();
        if (mode === "limited") return reply(response, 429, {}, { "retry-after": "300" });
        if (mode === "hour") return reply(response, 429, {}, { "retry-after": "3600" });
        if (mode === "gone") return reply(response, 410, {});
        return reply(response, 200, { received: true });
      }
      if (url.pathname === "/beat") {
        const mode = modes.get("beat") ?? "ok";
        if (mode === "dead") return;
        if (mode === "fail") return reply(response, 500, {});
        return reply(response, 200, {});
      }
      reply(response, 404, {});
    });
  };

  const server = createServer(handle);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    requests,
    telegram: () => requests.filter((r) => r.path.endsWith("/sendMessage")).map((r) => r.json ?? {}),
    edits: () => requests.filter((r) => r.path.endsWith("/editMessageText")).map((r) => r.json ?? {}),
    hooks: (path) =>
      requests
        .filter((r) => r.path.startsWith("/hook/") && (path === undefined || r.path === path))
        .map((r) => r.json ?? {}),
    beats: () => requests.filter((r) => r.path.startsWith("/beat")).length,
    mode: (key, mode) => void modes.set(key, mode),
    url: (path) => `${base}${path}`,
    reset() {
      requests.length = 0;
      modes.clear();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
