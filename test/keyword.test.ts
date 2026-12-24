// Keyword checks for pull monitors: exact, case-sensitive text in the final
// response body, streamed and bounded per target (64 KB on Cloudflare, 1 MB
// on Docker/Node). Every check runs on both databases and on both request
// paths (verified `fetch` and the Node-only `insecureFetch` that `ignore_tls`
// uses), against local HTTPS stand-ins. No real website is contacted.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import tls from "node:tls";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import * as ts from "typescript";
import { app } from "../src/app.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetPublicStatusCache } from "../src/api/public-cache.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { scanBodyForKeyword } from "../src/scheduler/keyword.ts";
import { runHttpCheck, type FetchLike } from "../src/scheduler/http-check.ts";
import { insecureFetch } from "../src/scheduler/insecure-fetch.ts";
import {
  CLOUDFLARE_KEYWORD_BODY_LIMIT_BYTES,
  CLOUDFLARE_KEYWORD_CHECKS_PER_TICK,
  CLOUDFLARE_KEYWORD_PER_MINUTE,
  CLOUDFLARE_LIMITS,
  NODE_KEYWORD_BODY_LIMIT_BYTES,
  NODE_LIMITS,
  type TickLimits,
} from "../src/scheduler/limits.ts";
import { planChecks, runTick } from "../src/scheduler/tick.ts";
import type { MonitorRecord, ResultEntry } from "../src/state/engine.ts";
import {
  createD1Backend,
  createSqliteBackend,
  getEvents,
  getMonitor,
  insertMonitor,
  recordingAdapter,
  resetBackend,
  type TestBackend,
} from "./helpers/backends.ts";
import { makeCertificate } from "./helpers/tls.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const H = 1_700_006_400_000;
const MIN = 60_000;
const TIMEOUT = 300;
const NODE: TickLimits = { ...NODE_LIMITS, maxTimeoutMs: TIMEOUT, deadlineMs: 10 * TIMEOUT };
const CF: TickLimits = { ...CLOUDFLARE_LIMITS, maxTimeoutMs: TIMEOUT, deadlineMs: 7 * TIMEOUT + 1000, allowPrivateTargets: true };

const NEEDLE = "NEEDLE";
const BODY_SECRET = "body-secret-that-must-never-be-stored";
const LIMIT = CLOUDFLARE_KEYWORD_BODY_LIMIT_BYTES;
const NODE_LIMIT = NODE_KEYWORD_BODY_LIMIT_BYTES;
const CF_EXTENDED: TickLimits = { ...CF, maxTimeoutMs: 3000, deadlineMs: 10_000 };
const NODE_EXTENDED: TickLimits = { ...NODE_LIMITS, maxTimeoutMs: 3000, deadlineMs: 10_000, allowPrivateTargets: true };


interface KeywordTarget {
  base: string;
  hits: Map<string, number>;
  bytesWritten(key: string): number;
  /** Responses the server saw close (the client went away or finished). */
  closeCount(key: string): number;
  lastHeaders: IncomingMessage["headers"] | null;
  reset(): void;
  close(): Promise<void>;
}

/** A local HTTPS target whose self-signed certificate the test run trusts. */
async function startKeywordTarget(credentials: { key: string; cert: string }): Promise<KeywordTarget> {
  const hits = new Map<string, number>();
  const bytes = new Map<string, number>();
  const closes = new Map<string, number>();
  const sockets = new Set<import("node:net").Socket>();
  let lastHeaders: IncomingMessage["headers"] | null = null;
  const write = (key: string, response: ServerResponse, chunk: Buffer): boolean => {
    bytes.set(key, (bytes.get(key) ?? 0) + chunk.length);
    return response.write(chunk);
  };
  const pumpForever = (key: string, response: ServerResponse, first?: string): void => {
    let closed = false;
    response.once("close", () => {
      closed = true;
    });
    const chunk = Buffer.alloc(64 * 1024, 120);
    const go = (): void => {
      if (closed || response.destroyed) return;
      if (first !== undefined) {
        first = undefined;
        if (!write(key, response, Buffer.from("NEEDLE"))) {
          response.once("drain", go);
          return;
        }
      }
      while (!closed && !response.destroyed) {
        if (!write(key, response, chunk)) {
          response.once("drain", go);
          return;
        }
      }
    };
    go();
  };
  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(request.url ?? "/", "https://target.example");
    const key = url.pathname;
    hits.set(key, (hits.get(key) ?? 0) + 1);
    response.once("close", () => closes.set(key, (closes.get(key) ?? 0) + 1));
    lastHeaders = request.headers;
    const delay = (ms: number, fn: () => void): void => {
      const timer = setTimeout(fn, ms);
      response.once("close", () => clearTimeout(timer));
    };
    switch (url.pathname) {
      case "/ok":
        response.writeHead(200, { "content-type": "text/plain" }).end("hello world");
        return;
      case "/needle":
        response.writeHead(200, { "content-type": "text/plain" }).end(`before ${NEEDLE} after`);
        return;
      case "/needle-case":
        response.writeHead(200, { "content-type": "text/plain" }).end("before needle after");
        return;
      case "/secret":
        response.writeHead(200, { "content-type": "text/plain" }).end(`before ${NEEDLE} ${BODY_SECRET} after`);
        return;
      case "/needle-gzip": {
        const body = gzipSync(Buffer.from(`compressed ${NEEDLE} body`));
        response.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain", "content-length": body.length }).end(body);
        return;
      }
      case "/needle-deflate": {
        const body = deflateSync(Buffer.from(`compressed ${NEEDLE} body`));
        response.writeHead(200, { "content-encoding": "deflate", "content-type": "text/plain", "content-length": body.length }).end(body);
        return;
      }
      case "/needle-br": {
        const body = brotliCompressSync(Buffer.from(`compressed ${NEEDLE} body`));
        response.writeHead(200, { "content-encoding": "br", "content-type": "text/plain", "content-length": body.length }).end(body);
        return;
      }
      case "/latin1": {
        const body = Buffer.from("caf\xE9 NEEDLE", "latin1");
        response.writeHead(200, { "content-type": "text/html; charset=iso-8859-1", "content-length": body.length }).end(body);
        return;
      }
      case "/empty":
        response.writeHead(200, { "content-type": "text/plain" }).end();
        return;
      case "/status": {
        const code = Number(url.searchParams.get("code") ?? 503);
        const noBody = code === 204 || code === 205 || code === 304;
        response.writeHead(code, { "content-type": "text/plain" }).end(noBody ? undefined : NEEDLE);
        return;
      }
      case "/chunked": {
        response.writeHead(200, { "content-type": "text/plain" });
        // Split the keyword across writes and one multi-byte character across two writes.
        const parts: Buffer[] = [
          Buffer.from("prefix NE"),
          Buffer.from("EDLE caf"),
          Buffer.from([0xc3]),
          Buffer.from([0xa9]),
          Buffer.from(" suffix"),
        ];
        let i = 0;
        const next = (): void => {
          if (i >= parts.length) {
            response.end();
            return;
          }
          write(key, response, parts[i]!);
          i += 1;
          delay(5, next);
        };
        next();
        return;
      }
      case "/slow-body": {
        response.writeHead(200, { "content-type": "text/plain" });
        response.flushHeaders();
        delay(150, () => response.end(NEEDLE));
        return;
      }
      case "/slow-body-missing": {
        response.writeHead(200, { "content-type": "text/plain" });
        response.flushHeaders();
        delay(150, () => response.end("nothing here"));
        return;
      }
      case "/stall-body": {
        // Headers arrive; the body never does and the connection stays open.
        response.writeHead(200, { "content-type": "text/plain" });
        response.flushHeaders();
        return;
      }
      case "/drip": {
        response.writeHead(200, { "content-type": "text/plain" });
        response.flushHeaders();
        let stopped = false;
        response.once("close", () => {
          stopped = true;
        });
        const byte = Buffer.from("a");
        const drop = (): void => {
          if (stopped || response.destroyed) return;
          write(key, response, byte);
          delay(20, drop);
        };
        drop();
        return;
      }
      case "/endless-needle":
        response.writeHead(200, { "content-type": "application/octet-stream" });
        pumpForever(key, response, NEEDLE);
        return;
      case "/endless":
        response.writeHead(200, { "content-type": "application/octet-stream" });
        pumpForever(key, response);
        return;
      case "/limit": {
        const body = Buffer.concat([Buffer.alloc(LIMIT, 97), Buffer.from(NEEDLE)]);
        response.writeHead(200, { "content-type": "text/plain", "content-length": body.length }).end(body);
        return;
      }
      case "/limit-match": {
        const body = Buffer.concat([Buffer.alloc(LIMIT - NEEDLE.length, 97), Buffer.from(NEEDLE)]);
        response.writeHead(200, { "content-type": "text/plain", "content-length": body.length }).end(body);
        return;
      }
      case "/limit-split": {
        const body = Buffer.concat([Buffer.alloc(LIMIT - 3, 97), Buffer.from(NEEDLE)]);
        response.writeHead(200, { "content-type": "text/plain", "content-length": body.length }).end(body);
        return;
      }
      case "/limit-1m-past": {
        const body = Buffer.concat([Buffer.alloc(NODE_LIMIT, 97), Buffer.from(NEEDLE)]);
        response.writeHead(200, { "content-type": "text/plain", "content-length": body.length }).end(body);
        return;
      }
      case "/limit-1m-inside": {
        const body = Buffer.concat([Buffer.alloc(NODE_LIMIT - NEEDLE.length, 97), Buffer.from(NEEDLE)]);
        response.writeHead(200, { "content-type": "text/plain", "content-length": body.length }).end(body);
        return;
      }
      case "/redirect-needle":
        response.writeHead(302, { location: "/ok" }).end(NEEDLE);
        return;
      case "/redirect-to-needle":
        response.writeHead(302, { location: "/needle" }).end("redirect hop body");
        return;
      default:
        response.writeHead(404).end();
    }
  };
  const server = createServer(credentials, handle);
  server.on("secureConnection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `https://127.0.0.1:${port}`,
    hits,
    bytesWritten: (key) => bytes.get(key) ?? 0,
    closeCount: (key) => closes.get(key) ?? 0,
    get lastHeaders() {
      return lastHeaders;
    },
    reset() {
      hits.clear();
      bytes.clear();
      closes.clear();
      lastHeaders = null;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let sqlite: TestBackend;
let d1: TestBackend;
let target: KeywordTarget;

before(async () => {
  const credentials = makeCertificate();
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), credentials.cert]);
  sqlite = await createSqliteBackend();
  d1 = await createD1Backend();
  target = await startKeywordTarget(credentials);
});

after(async () => {
  await target.close();
  await sqlite.close();
  await d1.close();
});

beforeEach(async () => {
  resetVisibilityCache();
  resetPublicStatusCache();
  target.reset();
  for (const backend of [sqlite, d1]) {
    await resetBackend(backend.adapter);
    await backend.adapter.prepare("DELETE FROM settings").run();
    await backend.adapter
      .prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1")
      .run();
  }
});

function results(row: MonitorRecord): ResultEntry[] {
  return JSON.parse(row.results) as ResultEntry[];
}

function pullSeed(id: string, path: string, seed: Partial<MonitorRecord> = {}): Partial<MonitorRecord> & { id: string } {
  return {
    id,
    type: "pull",
    url: `${target.base}${path}`,
    interval_seconds: 60,
    grace_seconds: 0,
    timeout_ms: TIMEOUT,
    keyword: NEEDLE,
    ...seed,
  };
}

const BACKENDS = [
  ["sqlite", () => sqlite],
  ["d1", () => d1],
] as const;
const PATHS = ["fetch", "insecure"] as const;
type Path = (typeof PATHS)[number];

function pathOptions(path: Path): { insecureFetch?: typeof insecureFetch } {
  return path === "insecure" ? { insecureFetch } : {};
}

function seedForPath(seed: Partial<MonitorRecord> & { id: string }, path: Path): Partial<MonitorRecord> & { id: string } {
  return path === "insecure" ? { ...seed, ignore_tls: 1 } : seed;
}

/** Run one check of a keyword monitor through a tick, on both databases and paths. */
function eachCase(name: string, fn: (adapter: DbAdapter, path: Path, backend: string) => Promise<void>): void {
  for (const [backend, get] of BACKENDS) {
    for (const path of PATHS) {
      test(`${name} [${backend}, ${path}]`, async () => fn(get().adapter, path, backend));
    }
  }
}

// ---------------------------------------------------------------- the scanner

test("the scanner matches across every chunk split and inside multi-byte characters", async () => {
  const keyword = "NEEDLE café 😀";
  const text = `prefix ${keyword} suffix`;
  const bytes = new TextEncoder().encode(text);
  const streamOf = (parts: Uint8Array[]): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
  // Every single split point, including inside the multi-byte characters.
  for (let i = 0; i <= bytes.length; i++) {
    const result = await scanBodyForKeyword(streamOf([bytes.subarray(0, i), bytes.subarray(i)]), keyword, LIMIT);
    assert.deepEqual(result, { found: true }, `split at ${i}`);
  }
  // One byte per chunk.
  const single = Array.from(bytes, (b) => Uint8Array.of(b));
  assert.deepEqual(await scanBodyForKeyword(streamOf(single), keyword, LIMIT), { found: true });
  // Not found, empty and null bodies.
  assert.deepEqual(await scanBodyForKeyword(streamOf([new TextEncoder().encode("nothing")]), keyword, LIMIT), { found: false, reachedLimit: false });
  assert.deepEqual(await scanBodyForKeyword(streamOf([]), keyword, LIMIT), { found: false, reachedLimit: false });
  assert.deepEqual(await scanBodyForKeyword(null, keyword, LIMIT), { found: false, reachedLimit: false });
});

test("the scanner stops at the first match and at the byte limit", async () => {
  let pulled = 0;
  let cancelled = false;
  const stream: ReadableStream<Uint8Array> = new ReadableStream({
    pull(controller) {
      pulled += 1;
      if (pulled === 1) controller.enqueue(new TextEncoder().encode("NEEDLE"));
      else controller.enqueue(new Uint8Array(1024).fill(97));
    },
    cancel() {
      cancelled = true;
    },
  });
  assert.deepEqual(await scanBodyForKeyword(stream, NEEDLE, 4096), { found: true });
  assert.equal(cancelled, true, "cancels the body after the match");
  assert.equal(pulled, 1, "never reads another chunk after the match");

  // Keyword just inside the limit matches; the same bytes past the limit do not.
  const inside = new Uint8Array(LIMIT).fill(97);
  inside.set(new TextEncoder().encode(NEEDLE), LIMIT - NEEDLE.length);
  assert.deepEqual(await scanBodyForKeyword(new Blob([inside]).stream(), NEEDLE, LIMIT), { found: true });
  const outside = new Uint8Array(LIMIT + NEEDLE.length).fill(97);
  outside.set(new TextEncoder().encode(NEEDLE), LIMIT);
  assert.deepEqual(await scanBodyForKeyword(new Blob([outside]).stream(), NEEDLE, LIMIT), { found: false, reachedLimit: true });
  // A match that starts inside the limit but ends past it is not a match.
  const split = new Uint8Array(LIMIT + NEEDLE.length).fill(97);
  split.set(new TextEncoder().encode(NEEDLE), LIMIT - 2);
  assert.deepEqual(await scanBodyForKeyword(new Blob([split]).stream(), NEEDLE, LIMIT), { found: false, reachedLimit: true });
});

// -------------------------------------------------------------------- checks

eachCase("a keyword that appears is up, case-sensitively, and a missing one is down", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("found", "/needle"), path));
  await insertMonitor(adapter, seedForPath(pullSeed("case", "/needle-case"), path));
  await insertMonitor(adapter, seedForPath(pullSeed("missing", "/ok"), path));
  const report = await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  assert.equal(report.results, 3);
  assert.equal(results(await getMonitor(adapter, "found")).at(-1)?.status, "up");
  const missing = results(await getMonitor(adapter, "missing")).at(-1);
  assert.equal(missing?.status, "down");
  assert.equal(missing?.message, "HTTP 200, keyword not found");
  const wrongCase = results(await getMonitor(adapter, "case")).at(-1);
  assert.equal(wrongCase?.status, "down");
  assert.equal(wrongCase?.message, "HTTP 200, keyword not found");
});

eachCase("the keyword is checked only on the expected status and a slow answer with it degrades", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("status", "/status?code=503", { timeout_ms: 2000 }), path));
  await insertMonitor(adapter, seedForPath(pullSeed("slow-found", "/slow-body", { latency_threshold_ms: 1000 }), path));
  await insertMonitor(adapter, seedForPath(pullSeed("slow-missing", "/slow-body-missing", { latency_threshold_ms: 10_000 }), path));
  // The tick's clock moves only when headers arrive, 1.5 s per request: every
  // answer takes 1.5 to 4.5 s whatever the machine's speed, over 1 s and under 10 s.
  let clock = H;
  const slowHeaders =
    (send: FetchLike): FetchLike =>
    async (input, init, options) => {
      const response = await send(input, init, options);
      clock += 1_500;
      return response;
    };
  const report = await runTick(adapter, {
    limits: { ...(backend === "d1" ? CF : NODE), maxTimeoutMs: 2000, deadlineMs: 10_000 },
    now: H,
    clock: () => clock,
    fetch: slowHeaders((input, init) => fetch(input, init)),
    ...(path === "insecure" ? { insecureFetch: slowHeaders(insecureFetch) } : {}),
  });
  assert.equal(report.results, 3);
  const status = results(await getMonitor(adapter, "status")).at(-1);
  assert.equal(status?.message, "HTTP 503, expected 2xx");
  // Found, and the headers were slow: degraded as today.
  const slowFound = results(await getMonitor(adapter, "slow-found")).at(-1);
  assert.equal(slowFound?.status, "degraded");
  assert.match(slowFound?.message ?? "", /^HTTP 200 in \d+ ms, over 1000 ms$/);
  // Missing, although the headers were fast: down, with the keyword message.
  const slowMissing = results(await getMonitor(adapter, "slow-missing")).at(-1);
  assert.equal(slowMissing?.status, "down");
  assert.equal(slowMissing?.message, "HTTP 200, keyword not found");
});

eachCase("latency still measures up to the headers, not the body", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("latency", "/slow-body", { latency_threshold_ms: 100 }), path));
  const started = Date.now();
  await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  const elapsed = Date.now() - started;
  const last = results(await getMonitor(adapter, "latency")).at(-1);
  assert.equal(last?.status, "up", last?.message);
  assert.ok(last?.latency_ms !== null && last.latency_ms < 100, `latency ${last?.latency_ms} ms`);
  assert.ok(elapsed >= 140, `the body was waited for (${elapsed} ms)`);
});

eachCase("compressed answers are decoded before matching", async (adapter, path, backend) => {
  for (const name of ["gzip", "deflate", "br"]) {
    await insertMonitor(adapter, seedForPath(pullSeed(name, `/needle-${name}`), path));
  }
  await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  for (const name of ["gzip", "deflate", "br"]) {
    const last = results(await getMonitor(adapter, name)).at(-1);
    assert.equal(last?.status, "up", `${name}: ${last?.message}`);
  }
});

eachCase("a body in another charset is read as UTF-8, so ASCII matches and accented text does not", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("ascii", "/latin1"), path));
  await insertMonitor(adapter, seedForPath(pullSeed("accent", "/latin1", { keyword: "café" }), path));
  await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  assert.equal(results(await getMonitor(adapter, "ascii")).at(-1)?.status, "up");
  assert.equal(results(await getMonitor(adapter, "accent")).at(-1)?.message, "HTTP 200, keyword not found");
});

eachCase("chunk borders and multi-byte characters split across chunks match; empty and HEAD bodies do not", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("chunked", "/chunked", { keyword: `NEEDLE café` }), path));
  await insertMonitor(adapter, seedForPath(pullSeed("empty", "/empty"), path));
  await insertMonitor(adapter, seedForPath(pullSeed("head", "/needle", { method: "HEAD" }), path));
  await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  assert.equal(results(await getMonitor(adapter, "chunked")).at(-1)?.status, "up");
  assert.equal(results(await getMonitor(adapter, "empty")).at(-1)?.message, "HTTP 200, keyword not found");
  assert.equal(results(await getMonitor(adapter, "head")).at(-1)?.message, "HTTP 200, keyword not found");
});

eachCase("redirects: only the final body is read", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("hop-only", "/redirect-needle", { follow_redirects: 1 }), path));
  await insertMonitor(adapter, seedForPath(pullSeed("final", "/redirect-to-needle", { follow_redirects: 1 }), path));
  await insertMonitor(adapter, seedForPath(pullSeed("nofollow", "/redirect-to-needle"), path));
  await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  assert.equal(results(await getMonitor(adapter, "hop-only")).at(-1)?.message, "HTTP 200, keyword not found");
  assert.equal(results(await getMonitor(adapter, "final")).at(-1)?.status, "up");
  assert.match(results(await getMonitor(adapter, "nofollow")).at(-1)?.message ?? "", /HTTP 302, expected 2xx/);
});

for (const [backend, get] of BACKENDS) {
  for (const path of PATHS) {
    test(`Cloudflare reads 64 KB, reports the limit plainly and stops an endless body [${backend}, ${path}]`, async () => {
      const adapter = get().adapter;
      await insertMonitor(adapter, seedForPath(pullSeed("past", "/limit"), path));
      await insertMonitor(adapter, seedForPath(pullSeed("inside", "/limit-match"), path));
      await insertMonitor(adapter, seedForPath(pullSeed("split", "/limit-split"), path));
      await insertMonitor(adapter, seedForPath(pullSeed("endless", "/endless", { timeout_ms: 3000 }), path));
      const started = Date.now();
      const report = await runTick(adapter, { limits: CF_EXTENDED, now: H, ...pathOptions(path) });
      assert.equal(report.results, 4);
      assert.ok(Date.now() - started < 2000, "endless body did not wait for the timeout");
      assert.equal(results(await getMonitor(adapter, "inside")).at(-1)?.status, "up");
      for (const id of ["past", "split", "endless"]) {
        const last = results(await getMonitor(adapter, id)).at(-1);
        assert.equal(last?.status, "down", id);
        assert.equal(last?.message, "HTTP 200, keyword not found in the first 64 KB", id);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The server kept writing until the client went away; socket buffers hold a bounded amount.
      assert.ok(target.bytesWritten("/endless") < 16 * 1024 * 1024, `${target.bytesWritten("/endless")} bytes`);
    });

    test(`Docker reads 1 MB and reports that limit [${backend}, ${path}]`, async () => {
      const adapter = get().adapter;
      await insertMonitor(adapter, seedForPath(pullSeed("past", "/limit-1m-past"), path));
      await insertMonitor(adapter, seedForPath(pullSeed("inside", "/limit-1m-inside"), path));
      await insertMonitor(adapter, seedForPath(pullSeed("endless", "/endless", { timeout_ms: 3000 }), path));
      const report = await runTick(adapter, { limits: NODE_EXTENDED, now: H, ...pathOptions(path) });
      assert.equal(report.results, 3);
      assert.equal(results(await getMonitor(adapter, "inside")).at(-1)?.status, "up");
      for (const id of ["past", "endless"]) {
        const last = results(await getMonitor(adapter, id)).at(-1);
        assert.equal(last?.status, "down", id);
        assert.equal(last?.message, "HTTP 200, keyword not found in the first 1 MB", id);
      }
    });
  }
}

eachCase("a keyword match stops an endless body at once", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("endless-match", "/endless-needle", { timeout_ms: 3000 }), path));
  const started = Date.now();
  await runTick(adapter, {
    limits: { ...(backend === "d1" ? CF : NODE), maxTimeoutMs: 3000, deadlineMs: 10_000 },
    now: H,
    ...pathOptions(path),
  });
  const last = results(await getMonitor(adapter, "endless-match")).at(-1);
  assert.equal(last?.status, "up", last?.message);
  assert.ok(Date.now() - started < 1000, "answered at the match");
});

eachCase("the timeout covers the body read and a slow body does not hold up other checks", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("drip", "/drip"), path));
  await insertMonitor(adapter, seedForPath(pullSeed("fast", "/needle"), path));
  const started = Date.now();
  const report = await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  const elapsed = Date.now() - started;
  assert.equal(report.results, 2);
  assert.equal(results(await getMonitor(adapter, "drip")).at(-1)?.message, `timeout after ${TIMEOUT} ms`);
  assert.equal(results(await getMonitor(adapter, "fast")).at(-1)?.status, "up");
  assert.ok(elapsed < 1500, `tick took ${elapsed} ms`);
});

eachCase("without a keyword the body is still not read", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("plain", "/stall-body", { keyword: null, timeout_ms: TIMEOUT }), path));
  const started = Date.now();
  const report = await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  assert.equal(report.results, 1);
  assert.ok(Date.now() - started < TIMEOUT, "answered at the headers, without waiting for a body");
  assert.equal(results(await getMonitor(adapter, "plain")).at(-1)?.status, "up");
});

eachCase("the body and keyword are never stored in messages or events", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("secret", "/secret", { keyword: "missing-text" }), path));
  // Two failures in a row change the state and write an event.
  await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H + MIN, ...pathOptions(path) });
  const row = await getMonitor(adapter, "secret");
  assert.equal(row.state, "down");
  const events = await getEvents(adapter, "secret");
  assert.ok(events.length >= 1);
  const stored = JSON.stringify({ message: row.own_message, results: row.results, events });
  assert.ok(!stored.includes(BODY_SECRET), "the body is not stored");
  assert.ok(!stored.includes("missing-text"), "the keyword is not quoted");
  assert.ok(!stored.includes(NEEDLE), "the body text is not stored");
});

eachCase("a monitor without a keyword writes the same rows as before", async (adapter, path, backend) => {
  await insertMonitor(adapter, seedForPath(pullSeed("rows", "/needle", { keyword: null }), path));
  const recording = recordingAdapter(adapter);
  const report = await runTick(recording.adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  assert.equal(report.results, 1);
  // The same two batches as before: one read (with the lease claim) and one write
  // (monitor row, finish update, first-run evaluation). D1 counts index entries too.
  assert.equal(recording.batchCount(), 2);
  assert.ok(recording.rowsWritten() <= (backend === "d1" ? 8 : 5), `${recording.rowsWritten()} rows`);
});

// ---------------------------------------------------- scheduler keyword cap

for (const [backend, get] of BACKENDS) {
  for (const path of PATHS) {
    test(`Cloudflare starts at most ${CLOUDFLARE_KEYWORD_CHECKS_PER_TICK} keyword checks a tick without delaying plain monitors [${backend}, ${path}]`, async () => {
      const adapter = get().adapter;
      for (let i = 0; i < 6; i++) await insertMonitor(adapter, seedForPath(pullSeed(`k${i}`, "/needle"), path));
      await insertMonitor(adapter, seedForPath(pullSeed("n0", "/needle", { keyword: null }), path));
      await insertMonitor(adapter, seedForPath(pullSeed("n1", "/needle", { keyword: null }), path));
      const limits = { ...CF_EXTENDED, maxTimeoutMs: TIMEOUT, deadlineMs: 10 * TIMEOUT };
      const first = await runTick(adapter, { limits, now: H, ...pathOptions(path) });
      assert.equal(first.checks, CLOUDFLARE_KEYWORD_CHECKS_PER_TICK + 2, "4 keyword and 2 plain");
      assert.equal(first.results, CLOUDFLARE_KEYWORD_CHECKS_PER_TICK + 2);
      assert.equal(first.deferred, 2, "the other two keyword checks wait for the next tick");
      assert.equal(results(await getMonitor(adapter, "n0")).at(-1)?.status, "up");
      assert.equal(results(await getMonitor(adapter, "n1")).at(-1)?.status, "up");
      // The two deferred keyword monitors go first on the next tick: none starves.
      await runTick(adapter, { limits, now: H + MIN, ...pathOptions(path) });
      for (const id of ["k4", "k5"]) {
        assert.equal(results(await getMonitor(adapter, id)).at(-1)?.status, "up", id);
      }
    });
  }

  test(`the keyword cap holds after a gap [${backend}]`, async () => {
    const adapter = get().adapter;
    for (let i = 0; i < 5; i++) await insertMonitor(adapter, pullSeed(`g${i}`, "/needle"));
    await adapter
      .prepare("UPDATE scheduler_state SET last_run_at = ?, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1")
      .bind(H - 10 * MIN)
      .run();
    const limits = { ...CF_EXTENDED, maxTimeoutMs: TIMEOUT, deadlineMs: 10 * TIMEOUT };
    const first = await runTick(adapter, { limits, now: H });
    assert.equal(first.checks, CLOUDFLARE_KEYWORD_CHECKS_PER_TICK);
    assert.equal(first.deferred, 1);
    assert.equal(first.lastRunAt, H - 10 * MIN, "the gap was seen");
    await runTick(adapter, { limits, now: H + MIN });
    for (const id of ["g0", "g1", "g2", "g3", "g4"]) {
      assert.equal(results(await getMonitor(adapter, id)).at(-1)?.status, "up", id);
    }
  });

  test(`Docker has no per-tick keyword cap [${backend}]`, async () => {
    const adapter = get().adapter;
    for (let i = 0; i < 6; i++) await insertMonitor(adapter, pullSeed(`d${i}`, "/needle"));
    const report = await runTick(adapter, { limits: { ...NODE_EXTENDED, maxTimeoutMs: TIMEOUT, deadlineMs: 10 * TIMEOUT }, now: H });
    assert.equal(report.checks, 6);
    assert.equal(report.results, 6);
    assert.equal(report.deferred, 0);
  });
}

// -------------------------------------------------- other response statuses

eachCase("204, 205 and 304 answers work with and without a keyword on both paths", async (adapter, path, backend) => {
  const cases: [string, string, Partial<MonitorRecord>][] = [
    ["204-kw", "/status?code=204", { expected_status: 204, keyword: NEEDLE }],
    ["204-plain", "/status?code=204", { expected_status: 204, keyword: null }],
    ["205-kw", "/status?code=205", { expected_status: 205, keyword: NEEDLE }],
    ["205-plain", "/status?code=205", { expected_status: 205, keyword: null }],
    ["304-kw", "/status?code=304", { expected_status: 304, keyword: NEEDLE }],
    ["304-plain", "/status?code=304", { expected_status: 304, keyword: null }],
    ["304-default", "/status?code=304", { keyword: null }],
  ];
  for (const [id, pathname, seed] of cases) await insertMonitor(adapter, seedForPath(pullSeed(id, pathname, seed), path));
  const report = await runTick(adapter, { limits: backend === "d1" ? CF : NODE, now: H, ...pathOptions(path) });
  assert.equal(report.results, cases.length);
  assert.equal(results(await getMonitor(adapter, "204-kw")).at(-1)?.message, "HTTP 204, keyword not found");
  assert.equal(results(await getMonitor(adapter, "204-plain")).at(-1)?.status, "up");
  assert.equal(results(await getMonitor(adapter, "205-kw")).at(-1)?.message, "HTTP 205, keyword not found");
  assert.equal(results(await getMonitor(adapter, "205-plain")).at(-1)?.status, "up");
  assert.equal(results(await getMonitor(adapter, "304-kw")).at(-1)?.message, "HTTP 304, keyword not found");
  assert.equal(results(await getMonitor(adapter, "304-plain")).at(-1)?.status, "up");
  assert.equal(results(await getMonitor(adapter, "304-default")).at(-1)?.message, "HTTP 304, expected 2xx");
});

test("without a keyword, ignore_tls closes the connection at the headers", async () => {
  const row = (await insertMonitor(sqlite.adapter, pullSeed("close", "/stall-body", { keyword: null, ignore_tls: 1, timeout_ms: 2000 }))) as MonitorRecord;
  const outcome = await runHttpCheck(row, { ...NODE, maxTimeoutMs: 2000 }, { fetch, insecureFetch });
  assert.equal(outcome.result?.status, "up");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(target.closeCount("/stall-body") >= 1, "the server saw the connection close");
});

test("the scanner runs in workerd (local miniflare)", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "src", "scheduler", "keyword.ts"), "utf8");
  const js = ts
    .transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
    .outputText.replace(/^export /gm, "");
  const script = `${js}
export default { async fetch() {
  const bytes = new TextEncoder().encode("x".repeat(65536 - 6) + "NEEDLE" + "tail");
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 4096) chunks.push(bytes.subarray(i, i + 4096));
  const stream = new ReadableStream({ start(c) { for (const part of chunks) c.enqueue(part); c.close(); } });
  const hit = await scanBodyForKeyword(stream, "NEEDLE", 65536);
  const big = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(65536 + 10).fill(97)); c.close(); } });
  const miss = await scanBodyForKeyword(big, "NEEDLE", 65536);
  return Response.json({ hit, miss });
} };`;
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: "2026-12-22" }));
  try {
    const response = await mf.dispatchFetch("http://localhost/");
    assert.deepEqual(await response.json(), { hit: { found: true }, miss: { found: false, reachedLimit: true } });
  } finally {
    await mf.dispose();
  }
});

// ------------------------------------------------ keyword ordering (mixed intervals)

const SIM_LIMITS: TickLimits = { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true };

/** The five mixed-interval setups from the review; each stays inside the 4-a-minute keyword limit. */
const MIXED_SETUPS: { name: string; intervals: number[] }[] = [
  { name: "1 x 1 min, 5 x 5 min", intervals: [60, ...Array(5).fill(300)] },
  { name: "3 x 1 min, 5 x 5 min", intervals: [60, 60, 60, ...Array(5).fill(300)] },
  { name: "1 x 1 min, 10 x 5 min", intervals: [60, ...Array(10).fill(300)] },
  { name: "1 x 1 min, 30 x 15 min", intervals: [60, ...Array(30).fill(900)] },
  { name: "1 x 1 min, 15 x 5 min", intervals: [60, ...Array(15).fill(300)] },
];

async function simulateKeywordSchedule(
  adapter: DbAdapter,
  intervals: readonly number[],
  options: { sameStart: boolean; gapStart: number | null },
): Promise<Map<string, number[]>> {
  await resetBackend(adapter);
  await adapter
    .prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0, gap_from = NULL, gap_to = NULL WHERE id = 1")
    .run();
  const totalMinutes = 240;
  const gapStart = options.gapStart;
  const gapEnd = gapStart === null ? -1 : gapStart + 9;
  const pending = new Map<number, string[]>();
  const intervalById = new Map<string, number>();
  intervals.forEach((interval, index) => {
    const id = `s${String(index).padStart(2, "0")}`;
    const created = options.sameStart ? 0 : index;
    intervalById.set(id, interval);
    pending.set(created, [...(pending.get(created) ?? []), id]);
  });
  const checkedAt = new Map<string, number[]>();
  for (const id of intervalById.keys()) checkedAt.set(id, []);
  const fakeFetch = async (): Promise<Response> => new Response("NEEDLE", { status: 200 });
  for (let minute = 0; minute <= totalMinutes; minute++) {
    for (const id of pending.get(minute) ?? []) {
      await insertMonitor(adapter, {
        id,
        type: "pull",
        url: "https://example.com/",
        interval_seconds: intervalById.get(id)!,
        grace_seconds: 0,
        timeout_ms: 8000,
        keyword: "NEEDLE",
        created_at: H + minute * MIN,
      });
    }
    if (gapStart !== null && minute >= gapStart && minute <= gapEnd) continue;
    const now = H + minute * MIN;
    await runTick(adapter, { limits: SIM_LIMITS, now, clock: () => now, fetch: fakeFetch });
    const rows = await adapter
      .prepare("SELECT id, own_at FROM monitors")
      .all<{ id: string; own_at: number | null }>();
    for (const row of rows.results) {
      if (row.own_at === now) checkedAt.get(row.id)?.push(minute);
    }
  }
  return checkedAt;
}

function assertFullRhythm(
  checkedAt: Map<string, number[]>,
  intervals: readonly number[],
  label: string,
): void {
  intervals.forEach((interval, index) => {
    const id = `s${String(index).padStart(2, "0")}`;
    const minutes = checkedAt.get(id) ?? [];
    const actual = minutes.filter((minute) => minute >= 100 && minute <= 240);
    assert.ok(actual.length > 0, `${label}: ${id} (every ${interval} s) was never checked in minutes 100-240`);
    // From its first check in the window, every monitor runs at its full rhythm:
    // no due minute is missed and no check is skipped, so no monitor starves.
    const step = interval / 60;
    const expected: number[] = [];
    for (let minute = actual[0]!; minute <= 240; minute += step) expected.push(minute);
    assert.deepEqual(actual, expected, `${label}: ${id} (every ${interval} s) kept its rhythm in minutes 100-240`);
  });
}

test("keyword checks are ordered by due time, shorter interval first on a tie, leaving plain monitors alone", () => {
  const row = (id: string, ownAt: number | null, interval: number, keyword: string | null): MonitorRecord =>
    ({ id, type: "pull", url: "https://example.com/", paused: 0, own_at: ownAt, interval_seconds: interval, keyword, follow_redirects: 0 }) as MonitorRecord;
  const rows = [
    row("plain-old", H - 10 * MIN, 60, null),
    row("slow-due-same", H - 5 * MIN, 300, "NEEDLE"),
    row("fast-due-same", H - 1 * MIN, 60, "NEEDLE"),
    row("plain-new", H - 2 * MIN, 60, null),
    row("slow-due-earlier", H - 6 * MIN, 300, "NEEDLE"),
  ];
  const plan = planChecks(rows, H, SIM_LIMITS);
  // Keyword checks: the 5-minute monitor due at H-1 min goes first; then the tie at H gives the 1-minute monitor the place.
  const keywordOrder = plan.checks.filter((entry) => entry.keyword !== null).map((entry) => entry.id);
  assert.deepEqual(keywordOrder, ["slow-due-earlier", "fast-due-same", "slow-due-same"]);
  // Plain monitors keep their oldest-result order.
  const plainOrder = plan.checks.filter((entry) => entry.keyword === null).map((entry) => entry.id);
  assert.deepEqual(plainOrder, ["plain-old", "plain-new"]);
});

for (const setup of MIXED_SETUPS) {
  test(`mixed intervals, monitors created in different minutes with a 10-minute gap: full rhythm [${setup.name}]`, async () => {
    const checkedAt = await simulateKeywordSchedule(sqlite.adapter, setup.intervals, { sameStart: false, gapStart: 50 });
    assertFullRhythm(checkedAt, setup.intervals, "staggered + gap");
  });
  test(`mixed intervals, monitors started in the same minute: full rhythm [${setup.name}]`, async () => {
    const checkedAt = await simulateKeywordSchedule(sqlite.adapter, setup.intervals, { sameStart: true, gapStart: null });
    assertFullRhythm(checkedAt, setup.intervals, "same start");
  });
}

// -------------------------------------------------------------- API and UI

function envFor(backend: TestBackend): ApiBindings {
  return { DB: backend.adapter, ADMIN_TOKEN, TARGET: backend.name === "d1" ? "cloudflare" : "node" };
}

async function call(env: ApiBindings, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${ADMIN_TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.fetch(
    new Request(`https://canary.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
  );
}

for (const [backend, get] of BACKENDS) {
  test(`the API stores, validates and clears keyword [${backend}]`, async () => {
    const env = envFor(get());
    const created = await call(env, "POST", "/api/v1/monitors", {
      name: "Web - Example",
      type: "pull",
      interval_seconds: 60,
      url: "https://example.com/",
      keyword: "  Needle case  ",
    });
    assert.equal(created.status, 201);
    const monitor = (await created.json()) as { id: string; keyword: string | null };
    assert.equal(monitor.keyword, "  Needle case  ", "not trimmed: spaces are part of the text");
    // Empty string and null both mean none.
    const clearedEmpty = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { keyword: "" });
    assert.equal(((await clearedEmpty.json()) as { keyword: string | null }).keyword, null);
    const set = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { keyword: "ok" });
    assert.equal(((await set.json()) as { keyword: string | null }).keyword, "ok");
    const clearedNull = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { keyword: null });
    assert.equal(((await clearedNull.json()) as { keyword: string | null }).keyword, null);
    const kept = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { name: "Renamed" });
    assert.equal(((await kept.json()) as { keyword: string | null }).keyword, null);

    // Refusals: 200 Unicode characters are fine, 201 are not; no control characters.
    const ok200 = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { keyword: "😀".repeat(200) });
    assert.equal(ok200.status, 200);
    for (const [keyword, pattern] of [
      ["x".repeat(201), /at most 200 characters/],
      ["😀".repeat(201), /at most 200 characters/],
      ["line\nbreak", /control characters/],
      ["tab\there", /control characters/],
      [42, /string or null/],
      [true, /string or null/],
    ] as [unknown, RegExp][]) {
      const response = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { keyword });
      assert.equal(response.status, 400, String(keyword));
      const error = (await response.json()) as { message: string };
      assert.match(error.message, pattern);
    }

    // Push monitors refuse keyword, on create and on change.
    const pushWith = await call(env, "POST", "/api/v1/monitors", {
      name: "Job - Example",
      type: "push",
      interval_seconds: 60,
      keyword: "ok",
    });
    assert.equal(pushWith.status, 400);
    assert.match(((await pushWith.json()) as { message: string }).message, /keyword is only allowed for pull monitors/);
    const push = (await (await call(env, "POST", "/api/v1/monitors", {
      name: "Job - Example",
      type: "push",
      interval_seconds: 60,
    })).json()) as { id: string; keyword: string | null };
    assert.equal(push.keyword, null);
    const pushChange = await call(env, "PATCH", `/api/v1/monitors/${push.id}`, { keyword: "ok" });
    assert.equal(pushChange.status, 400);
    assert.match(((await pushChange.json()) as { message: string }).message, /keyword is only allowed for pull monitors/);
  });

  test(`the public status endpoint never returns the keyword [${backend}]`, async () => {
    const env = envFor(get());
    await call(env, "PATCH", "/api/v1/settings", { visibility: "details" });
    const created = await call(env, "POST", "/api/v1/monitors", {
      name: "Web - Example",
      type: "pull",
      interval_seconds: 60,
      url: "https://example.com/",
      keyword: "hidden-keyword",
    });
    assert.equal(created.status, 201);
    const monitor = (await created.json()) as { id: string };
    await get().adapter
      .prepare("UPDATE monitors SET state = 'down', own_state = 'down', own_message = 'HTTP 200, keyword not found' WHERE id = ?")
      .bind(monitor.id)
      .run();
    const status = await app.fetch(new Request("https://canary.example/api/status"), env);
    assert.equal(status.status, 200);
    const text = await status.text();
    assert.ok(!text.includes("hidden-keyword"), "the keyword is never public");
    const parsed = JSON.parse(text) as { monitors: { message: string }[] };
    assert.equal(parsed.monitors[0]?.message, "HTTP 200, keyword not found");
    const admin = await call(env, "GET", `/api/v1/monitors/${monitor.id}`);
    assert.equal(((await admin.json()) as { keyword: string | null }).keyword, "hidden-keyword");
  });

  test(`HEAD with a keyword is refused with 400 in both orders [${backend}]`, async () => {
    const env = envFor(get());
    const base = { name: "Web - Example", type: "pull", interval_seconds: 60, url: "https://example.com/" };
    const headCreate = await call(env, "POST", "/api/v1/monitors", { ...base, method: "HEAD", keyword: "ok" });
    assert.equal(headCreate.status, 400);
    assert.match(((await headCreate.json()) as { message: string }).message, /keyword cannot be checked with method HEAD/);
    // Keyword first, then HEAD.
    const withKeyword = await call(env, "POST", "/api/v1/monitors", { ...base, keyword: "ok" });
    assert.equal(withKeyword.status, 201);
    const keywordId = ((await withKeyword.json()) as { id: string }).id;
    const toHead = await call(env, "PATCH", `/api/v1/monitors/${keywordId}`, { method: "HEAD" });
    assert.equal(toHead.status, 400);
    assert.match(((await toHead.json()) as { message: string }).message, /keyword cannot be checked with method HEAD/);
    // HEAD first, then keyword.
    const headOnly = await call(env, "POST", "/api/v1/monitors", { ...base, method: "HEAD" });
    assert.equal(headOnly.status, 201);
    const headId = ((await headOnly.json()) as { id: string }).id;
    const addKeyword = await call(env, "PATCH", `/api/v1/monitors/${headId}`, { keyword: "ok" });
    assert.equal(addKeyword.status, 400);
    assert.match(((await addKeyword.json()) as { message: string }).message, /keyword cannot be checked with method HEAD/);
    // Clearing the keyword while switching to HEAD is allowed, and so is switching back to GET.
    const clearedWithHead = await call(env, "PATCH", `/api/v1/monitors/${keywordId}`, { method: "HEAD", keyword: null });
    assert.equal(clearedWithHead.status, 200);
    const backToGet = await call(env, "PATCH", `/api/v1/monitors/${keywordId}`, { method: "GET" });
    assert.equal(backToGet.status, 200);
    const readded = await call(env, "PATCH", `/api/v1/monitors/${keywordId}`, { keyword: "ok" });
    assert.equal(readded.status, 200);
  });

  test(`a legacy HEAD+keyword row can be renamed but not given the combination again [${backend}]`, async () => {
    const env = envFor(get());
    await insertMonitor(get().adapter, {
      id: "legacy",
      type: "pull",
      url: "https://example.com/",
      method: "HEAD",
      keyword: "ok",
    });
    const renamed = await call(env, "PATCH", "/api/v1/monitors/legacy", { name: "Renamed - Example" });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    const keyword = await call(env, "PATCH", "/api/v1/monitors/legacy", { keyword: "other" });
    assert.equal(keyword.status, 400);
    const method = await call(env, "PATCH", "/api/v1/monitors/legacy", { method: "HEAD" });
    assert.equal(method.status, 400);
    const toGet = await call(env, "PATCH", "/api/v1/monitors/legacy", { method: "GET" });
    assert.equal(toGet.status, 200);
  });

  test(`the keyword budget is enforced on Cloudflare and absent on Docker [${backend}]`, async () => {
    const env = envFor(get());
    const cf = backend === "d1";
    const body = (name: string, interval = 60, keyword = "ok") => ({
      name,
      type: "pull",
      interval_seconds: interval,
      url: "https://example.com/",
      keyword,
    });
    const installation = async () =>
      (await (await call(env, "GET", "/api/v1/installation")).json()) as {
        keyword_checks_per_minute: { used: number; allowed: number | null };
        keyword_body_limit_bytes: number;
      };
    const before = await installation();
    assert.deepEqual(before.keyword_checks_per_minute, { used: 0, allowed: cf ? CLOUDFLARE_KEYWORD_PER_MINUTE : null });
    assert.equal(before.keyword_body_limit_bytes, cf ? CLOUDFLARE_KEYWORD_BODY_LIMIT_BYTES : NODE_KEYWORD_BODY_LIMIT_BYTES);
    if (!cf) {
      for (let i = 0; i < 6; i++) {
        const created = await call(env, "POST", "/api/v1/monitors", body(`K${i}`));
        assert.equal(created.status, 201, await created.clone().text());
      }
      const many = await installation();
      assert.equal(many.keyword_checks_per_minute.allowed, null);
      assert.equal(many.keyword_checks_per_minute.used, 6);
      return;
    }
    // Three every-minute keyword monitors and five every-five-minute ones:
    // 3 + 5 / 5 = 4 keyword checks a minute, exactly the budget.
    const oneMinute: string[] = [];
    for (let i = 0; i < 3; i++) {
      const created = await call(env, "POST", "/api/v1/monitors", body(`K${i}`, 60));
      assert.equal(created.status, 201, await created.clone().text());
      oneMinute.push(((await created.json()) as { id: string }).id);
    }
    const fiveMinute: string[] = [];
    for (let i = 0; i < 5; i++) {
      const created = await call(env, "POST", "/api/v1/monitors", body(`K5-${i}`, 300));
      assert.equal(created.status, 201, await created.clone().text());
      fiveMinute.push(((await created.json()) as { id: string }).id);
    }
    const atLimit = (await installation()).keyword_checks_per_minute;
    assert.equal(atLimit.allowed, 4);
    assert.ok(Math.abs(atLimit.used - 4) < 1e-9, `used ${atLimit.used}`);

    const over = await call(env, "POST", "/api/v1/monitors", body("Over", 300));
    assert.equal(over.status, 400);
    const overText = await over.text();
    assert.match(overText, /over_budget/);
    assert.match(overText, /at most 4 keyword checks per minute/);
    assert.match(overText, /4\.2/);

    // A monitor without a keyword is not counted and still fits.
    const plain = await call(env, "POST", "/api/v1/monitors", {
      name: "Plain",
      type: "pull",
      interval_seconds: 60,
      url: "https://example.com/",
    });
    assert.equal(plain.status, 201, await plain.clone().text());
    const plainId = ((await plain.json()) as { id: string }).id;

    // Pausing a keyword monitor frees its place; resuming it is refused.
    const paused = await call(env, "POST", `/api/v1/monitors/${oneMinute[0]}/pause`);
    assert.equal(paused.status, 200);
    const extra = await call(env, "POST", "/api/v1/monitors", body("Fits", 60));
    assert.equal(extra.status, 201, await extra.clone().text());
    const resume = await call(env, "POST", `/api/v1/monitors/${oneMinute[0]}/resume`);
    assert.equal(resume.status, 400);
    assert.match(await resume.text(), /at most 4 keyword checks per minute/);

    // Changing a five-minute keyword monitor to every minute is refused, and so is adding a keyword to a plain monitor.
    const faster = await call(env, "PATCH", `/api/v1/monitors/${fiveMinute[0]}`, { interval_seconds: 60 });
    assert.equal(faster.status, 400);
    assert.match(await faster.text(), /at most 4 keyword checks per minute/);
    const addKeyword = await call(env, "PATCH", `/api/v1/monitors/${plainId}`, { keyword: "ok" });
    assert.equal(addKeyword.status, 400);
    assert.match(await addKeyword.text(), /at most 4 keyword checks per minute/);

    // Resume-all is checked too: while everything is paused another keyword monitor fits, but resuming all does not.
    assert.equal((await call(env, "POST", "/api/v1/monitors/pause")).status, 200);
    const pausedExtra = await call(env, "POST", "/api/v1/monitors", body("Paused extra", 60));
    assert.equal(pausedExtra.status, 201, await pausedExtra.clone().text());
    const resumeAll = await call(env, "POST", "/api/v1/monitors/resume");
    assert.equal(resumeAll.status, 400);
    assert.match(await resumeAll.text(), /at most 4 keyword checks per minute/);
  });

  test(`a full keyword budget shows as its limit and refuses a rate barely over it [${backend}]`, async () => {
    const env: ApiBindings = { DB: get().adapter, ADMIN_TOKEN, TARGET: "cloudflare" };
    // Twenty every-five-minute keyword monitors are exactly 4 a minute.
    for (let i = 0; i < 20; i++) {
      const created = await call(env, "POST", "/api/v1/monitors", {
        name: `Five ${i}`,
        type: "pull",
        interval_seconds: 300,
        url: "https://example.com/",
        keyword: "ok",
      });
      assert.equal(created.status, 201, await created.clone().text());
    }
    const installation = (await (await call(env, "GET", "/api/v1/installation")).json()) as {
      keyword_checks_per_minute: { used: number; allowed: number | null };
    };
    assert.deepEqual(installation.keyword_checks_per_minute, { used: 4, allowed: 4 });
    // One more every-five-minute monitor is 4.2 a minute.
    const over = await call(env, "POST", "/api/v1/monitors", {
      name: "Five over",
      type: "pull",
      interval_seconds: 300,
      url: "https://example.com/",
      keyword: "ok",
    });
    assert.equal(over.status, 400);
    const overText = await over.text();
    assert.match(overText, /would run 4\.2 per minute/);
  });

  test(`a rate barely over the keyword limit keeps its digits in the refusal [${backend}]`, async () => {
    const env: ApiBindings = { DB: get().adapter, ADMIN_TOKEN, TARGET: "cloudflare" };
    for (let i = 0; i < 4; i++) {
      const created = await call(env, "POST", "/api/v1/monitors", {
        name: `Minute ${i}`,
        type: "pull",
        interval_seconds: 60,
        url: "https://example.com/",
        keyword: "ok",
      });
      assert.equal(created.status, 201, await created.clone().text());
    }
    // Four a minute plus one a day is 4.000694; it must not read "4.00" against "at most 4".
    const daily = await call(env, "POST", "/api/v1/monitors", {
      name: "Daily",
      type: "pull",
      interval_seconds: 86_400,
      url: "https://example.com/",
      keyword: "ok",
    });
    assert.equal(daily.status, 400);
    const text = await daily.text();
    assert.match(text, /at most 4 keyword checks per minute/);
    assert.match(text, /would run 4\.000694 per minute/);
    assert.doesNotMatch(text, /would run 4\.00 per minute/);
  });

  test(`an installation over budget can still be renamed or reduced [${backend}]`, async () => {
    const adapter = get().adapter;
    // Build an over-budget installation directly, as rows copied into the database would be.
    const env: ApiBindings = { DB: adapter, ADMIN_TOKEN, TARGET: "cloudflare" };
    for (let i = 0; i < 8; i++) {
      await insertMonitor(adapter, {
        id: `over-k${i}`,
        type: "pull",
        url: "https://example.com/",
        interval_seconds: 60,
        keyword: "ok",
      });
    }
    await insertMonitor(adapter, { id: "over-push", type: "push", interval_seconds: 60 });
    await insertMonitor(adapter, { id: "over-plain", type: "pull", url: "https://example.com/", interval_seconds: 60 });

    // Changes that do not raise keyword use are allowed.
    const renameKeyword = await call(env, "PATCH", "/api/v1/monitors/over-k0", { name: "Renamed - Example" });
    assert.equal(renameKeyword.status, 200, await renameKeyword.clone().text());
    assert.equal((await call(env, "PATCH", "/api/v1/monitors/over-push", { name: "Push renamed" })).status, 200);
    assert.equal((await call(env, "PATCH", "/api/v1/monitors/over-plain", { name: "Plain renamed" })).status, 200);
    const removed = await call(env, "PATCH", "/api/v1/monitors/over-k1", { keyword: null });
    assert.equal(removed.status, 200, await removed.clone().text());
    const slower = await call(env, "PATCH", "/api/v1/monitors/over-k2", { interval_seconds: 120 });
    assert.equal(slower.status, 200, await slower.clone().text());
    const plainCreate = await call(env, "POST", "/api/v1/monitors", {
      name: "New plain",
      type: "pull",
      interval_seconds: 60,
      url: "https://example.com/",
    });
    assert.equal(plainCreate.status, 201, await plainCreate.clone().text());

    // Changes that raise keyword use are still refused.
    const keywordCreate = await call(env, "POST", "/api/v1/monitors", {
      name: "New keyword",
      type: "pull",
      interval_seconds: 60,
      url: "https://example.com/",
      keyword: "ok",
    });
    assert.equal(keywordCreate.status, 400);
    assert.match(await keywordCreate.text(), /over_budget/);
    const addKeyword = await call(env, "PATCH", "/api/v1/monitors/over-plain", { keyword: "ok" });
    assert.equal(addKeyword.status, 400);
    const faster = await call(env, "PATCH", "/api/v1/monitors/over-k2", { interval_seconds: 60 });
    assert.equal(faster.status, 400);
    // Pausing frees a place; resuming into the over-budget set raises the use and is refused.
    assert.equal((await call(env, "POST", "/api/v1/monitors/over-k0/pause")).status, 200);
    const resume = await call(env, "POST", "/api/v1/monitors/over-k0/resume");
    assert.equal(resume.status, 400);
    assert.match(await resume.text(), /over_budget/);

    // The same for the 40-check pull limit: rename and slower interval work, a new pull monitor does not.
    await resetBackend(adapter);
    for (let i = 0; i < 41; i++) {
      await insertMonitor(adapter, { id: `pull-${i}`, type: "pull", url: "https://example.com/", interval_seconds: 60 });
    }
    const pullRename = await call(env, "PATCH", "/api/v1/monitors/pull-0", { name: "Renamed - Example" });
    assert.equal(pullRename.status, 200, await pullRename.clone().text());
    const pullSlower = await call(env, "PATCH", "/api/v1/monitors/pull-1", { interval_seconds: 120 });
    assert.equal(pullSlower.status, 200, await pullSlower.clone().text());
    const pullCreate = await call(env, "POST", "/api/v1/monitors", {
      name: "One more",
      type: "pull",
      interval_seconds: 60,
      url: "https://example.com/",
    });
    assert.equal(pullCreate.status, 400);
    assert.match(await pullCreate.text(), /over_budget/);
  });
}

test("changing the keyword resets the failure count and drops a result of the old keyword", async () => {
  const env = envFor(sqlite);
  const created = await call(env, "POST", "/api/v1/monitors", {
    name: "Web - Example",
    type: "pull",
    interval_seconds: 60,
    url: `${target.base}/needle`,
    keyword: "ok",
  });
  const monitor = (await created.json()) as { id: string };
  await sqlite.adapter.prepare("UPDATE monitors SET fail_count = 1 WHERE id = ?").bind(monitor.id).run();
  const changed = await call(env, "PATCH", `/api/v1/monitors/${monitor.id}`, { keyword: "NEEDLE" });
  assert.equal(changed.status, 200);
  assert.equal(((await changed.json()) as { fail_count: number }).fail_count, 0);
  // A check that started with the old keyword is dropped when the keyword changes during it.
  const row = await getMonitor(sqlite.adapter, monitor.id);
  const { pullCheckKey } = await import("../src/state/engine.ts");
  assert.notEqual(pullCheckKey(row), pullCheckKey({ ...row, keyword: "ok" }));
});

test("runHttpCheck drops a check aborted by the tick during the body read", async () => {
  const row = (await insertMonitor(sqlite.adapter, pullSeed("abort", "/stall-body", { keyword: NEEDLE, timeout_ms: 3000 }))) as MonitorRecord;
  const controller = new AbortController();
  const pending = runHttpCheck(row, { ...NODE, maxTimeoutMs: 3000 }, { fetch, signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  const outcome = await pending;
  assert.equal(outcome.result, null);
});

test("the ignore_tls path only is used for unverified hosts and works with keywords", async () => {
  // The verified path trusts the test certificate here (set in `before`), so
  // prove the unverified path separately: a keyword monitor with ignore_tls
  // reads its body through insecureFetch.
  const row = (await insertMonitor(sqlite.adapter, pullSeed("unverified", "/needle", { ignore_tls: 1 }))) as MonitorRecord;
  const outcome = await runHttpCheck(row, NODE, { fetch, insecureFetch });
  assert.equal(outcome.result?.status, "up");
  const missing = (await insertMonitor(sqlite.adapter, pullSeed("unverified-missing", "/ok", { ignore_tls: 1 }))) as MonitorRecord;
  const failed = await runHttpCheck(missing, NODE, { fetch, insecureFetch });
  assert.equal(failed.result?.message, "HTTP 200, keyword not found");
});
