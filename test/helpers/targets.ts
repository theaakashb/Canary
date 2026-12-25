import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Server, Socket } from "node:net";

/** Listen on a free loopback port and return it. */
export async function listen(server: Server, host = "127.0.0.1"): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return (server.address() as AddressInfo).port;
}

/**
 * Local fake HTTP targets for scheduler tests. Paths:
 * - `/ok` answers 200; `/status?code=N` answers N.
 * - `/slow?ms=N` answers 200 after N ms.
 * - `/dead` accepts the request and never answers.
 * - `/redirect?to=URL&code=N` answers N (302) with `Location: URL`.
 * - `/loop?n=N` redirects to `/loop?n=N+1` forever.
 * - `/huge` streams a body that never ends.
 * Any query string can carry a tag such as `m=<monitor>` to count hits.
 */
export interface FakeTargets {
  base: string;
  /** Requests seen per path and query. */
  hits: Map<string, number>;
  /** Total requests seen. */
  total(): number;
  /** Requests open at the same time, at most. */
  maxOpen(): number;
  /** Body bytes `/huge` wrote before the client went away. */
  hugeBytesWritten(): number;
  url(path: string): string;
  reset(): void;
  close(): Promise<void>;
}

export async function startTargets(): Promise<FakeTargets> {
  const hits = new Map<string, number>();
  const sockets = new Set<Socket>();
  let total = 0;
  let open = 0;
  let maxOpen = 0;
  let hugeBytes = 0;

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const key = `${url.pathname}${url.search}`;
    hits.set(key, (hits.get(key) ?? 0) + 1);
    total += 1;
    open += 1;
    maxOpen = Math.max(maxOpen, open);
    let closed = false;
    response.once("close", () => {
      closed = true;
      open -= 1;
    });

    switch (url.pathname) {
      case "/ok":
        response.end("ok");
        return;
      case "/status":
        response.writeHead(Number(url.searchParams.get("code") ?? 200)).end();
        return;
      case "/slow": {
        const timer = setTimeout(() => response.end("slow"), Number(url.searchParams.get("ms") ?? 100));
        response.once("close", () => clearTimeout(timer));
        return;
      }
      case "/dead":
        return;
      case "/redirect":
        response
          .writeHead(Number(url.searchParams.get("code") ?? 302), { location: url.searchParams.get("to") ?? "/ok" })
          .end();
        return;
      case "/loop":
        response.writeHead(302, { location: `/loop?n=${Number(url.searchParams.get("n") ?? 0) + 1}` }).end();
        return;
      case "/huge": {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        const chunk = Buffer.alloc(64 * 1024, 120);
        const pump = (): void => {
          while (!closed) {
            hugeBytes += chunk.length;
            if (!response.write(chunk)) {
              response.once("drain", pump);
              return;
            }
          }
        };
        pump();
        return;
      }
      default:
        response.writeHead(404).end();
    }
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
    hits,
    total: () => total,
    maxOpen: () => maxOpen,
    hugeBytesWritten: () => hugeBytes,
    url: (path) => `${base}${path}`,
    reset() {
      hits.clear();
      total = 0;
      maxOpen = open;
      hugeBytes = 0;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
