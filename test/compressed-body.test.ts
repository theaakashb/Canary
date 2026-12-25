// Compressed answers to body checks: the limit on compressed bytes, and that
// ordinary pages give the same result as when the runtime unpacks them.
// These count bytes and reads, never time.

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { brotliCompressSync, constants, deflateSync, gzipSync } from "node:zlib";
import { runHttpCheck, type CheckOutcome } from "../src/scheduler/http-check.ts";
import { insecureFetch } from "../src/scheduler/insecure-fetch.ts";
import { maxBodyReads, maxCompressedBytes } from "../src/scheduler/keyword.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import { nodeFetch } from "../src/scheduler/node-fetch.ts";
import type { MonitorRecord } from "../src/state/engine.ts";
import { makeCertificate } from "./helpers/tls.ts";
import { startWorkerd } from "./helpers/workerd.ts";

const TOO_LONG = "HTTP 200, not checked, the compressed answer is too long";
const PIECES = "HTTP 200, not checked, the answer came in too many small pieces";
const BROTLI = "HTTP 200, not checked, the answer arrived compressed with brotli";

/** A page of `length` characters that compresses about as well as real HTML. */
function html(length: number): string {
  let seed = 7;
  let page = "<!doctype html><title>Example</title>\n";
  while (page.length < length) {
    seed = (seed * 16807) % 2147483647;
    page += `<li class="row"><a href="/item/${seed % 9973}">Item ${seed.toString(36)}, café</a></li>\n`;
  }
  return `${page.slice(0, length - 6)}FINISH`;
}
/** Text that hardly compresses: base64 of made-up bytes. */
function dense(length: number): string {
  let seed = 7;
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) bytes[i] = (seed = (seed * 16807) % 2147483647) >> 8;
  return `${bytes.toString("base64").slice(0, length - 6)}FINISH`;
}

const SMALL = gzipSync(html(3000));
const MIDDLE = gzipSync(html(45_000));
/** Pages by path. A list of buffers is sent one chunk at a time. */
const PAGES: Record<string, { encoding?: string; body: Buffer | Buffer[]; status?: number; slow?: true }> = {
  plain: { body: Buffer.from(html(3000)) },
  "plain-long": { body: Buffer.from(html(200_000)) },
  small: { encoding: "gzip", body: SMALL },
  middle: { encoding: "gzip", body: MIDDLE },
  "under-limit": { encoding: "gzip", body: gzipSync(html(60_000)) },
  "at-limit": { encoding: "gzip", body: gzipSync("a".repeat(65_530) + "FINISH") },
  long: { encoding: "gzip", body: gzipSync(html(200_000)) },
  dense: { encoding: "gzip", body: gzipSync(dense(65_000)) },
  "dense-long": { encoding: "gzip", body: gzipSync(dense(200_000)) },
  stored: { encoding: "gzip", body: gzipSync(html(60_000), { level: 0 }) },
  chunks: { encoding: "gzip", body: Array.from({ length: Math.ceil(MIDDLE.length / 1024) }, (_, i) => MIDDLE.subarray(i * 1024, (i + 1) * 1024)) },
  utf16: { encoding: "gzip", body: gzipSync(Buffer.from(html(3000), "utf16le")) },
  json: { encoding: "gzip", body: gzipSync(JSON.stringify({ state: "ready", text: html(20_000) })) },
  nothing: { encoding: "gzip", body: gzipSync("") },
  empty: { encoding: "gzip", body: Buffer.alloc(0) },
  "not-gzip": { encoding: "gzip", body: Buffer.from(html(3000)) },
  "bad-checksum": { encoding: "gzip", body: Buffer.concat([SMALL.subarray(0, -8), Buffer.alloc(8, 1)]) },
  "cut-header": { encoding: "gzip", body: SMALL.subarray(0, 5) },
  "cut-small": { encoding: "gzip", body: SMALL.subarray(0, 700) },
  "cut-middle": { encoding: "gzip", body: MIDDLE.subarray(0, 9000) },
  "cut-trailer": { encoding: "gzip", body: MIDDLE.subarray(0, -3) },
  upper: { encoding: "GZIP", body: SMALL },
  "x-gzip": { encoding: "x-gzip", body: SMALL },
  stacked: { encoding: "gzip, gzip", body: gzipSync(SMALL) },
  deflate: { encoding: "deflate", body: deflateSync(html(3000)) },
  identity: { encoding: "identity", body: Buffer.from(html(3000)) },
  unlabelled: { body: SMALL },
  mixed: { encoding: "Gzip", body: SMALL },
  comma: { encoding: "gzip,", body: SMALL },
  "not-found": { encoding: "gzip", body: SMALL, status: 404 },
  "no-content": { encoding: "gzip", body: [], status: 204 },
  "not-modified": { encoding: "gzip", body: [], status: 304 },
  slow: { encoding: "gzip", body: Array.from({ length: 12 }, (_, i) => MIDDLE.subarray(i * 1024, (i + 1) * 1024)), slow: true },
};
/** Data after the end of the first compressed page: other bytes, or a second page. */
const AFTER_END: Record<string, Buffer> = {
  trailing: Buffer.concat([SMALL, Buffer.from("more")]),
  members: Buffer.concat([SMALL, gzipSync("Fatal error")]),
};
/** Pages whose answer stays open after the text. */
const OPEN: Record<string, Buffer> = {
  "open-flushed": gzipSync(html(3000), { finishFlush: constants.Z_SYNC_FLUSH }),
  "open-short": gzipSync("Item FINISH", { finishFlush: constants.Z_SYNC_FLUSH }),
  "open-complete": SMALL,
  "wrong-length": SMALL,
  "late-end": SMALL,
};
/** The `/late-end` answer, which ends when `/end-late` is asked for. */
let lateEnd: ServerResponse | undefined;
const BOMB = gzipSync(Buffer.alloc(32 * 1024 * 1024, 97));
const BROTLI_PAGE = brotliCompressSync(html(3000));

/** Bytes of compressed data sent, by path. */
const sent = new Map<string, number>();
/** Compressed data that goes on until the check hangs up and unpacks to nothing. */
function endless(path: string, response: ServerResponse, part: Buffer, pause: boolean): void {
  const pump = (): void => {
    if (response.destroyed) return;
    sent.set(path, (sent.get(path) ?? 0) + part.length);
    const more = response.write(part);
    if (pause) setImmediate(pump);
    else if (more) pump();
    else response.once("drain", pump);
  };
  pump();
}
const HEADER = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
const EMPTY_BLOCK = Buffer.from([0, 0, 0, 0xff, 0xff]);

function serve(request: IncomingMessage, response: ServerResponse): void {
  const path = request.url!.slice(1);
  if (path === "redirect") return void response.writeHead(302, { location: "/middle", "content-encoding": "gzip" }).end(SMALL);
  if (path === "headers") return void response.end(JSON.stringify(request.headers));
  if (path === "silent" || path === "silent-pieces") {
    response.writeHead(200, { "content-encoding": "gzip" }).write(HEADER);
    const part = path === "silent" ? Buffer.concat(Array<Buffer>(1000).fill(EMPTY_BLOCK)) : EMPTY_BLOCK;
    return endless(path, response, part, path === "silent-pieces");
  }
  if (path === "bomb") return void response.writeHead(200, { "content-encoding": "gzip" }).end(BOMB);
  if (AFTER_END[path]) return void response.writeHead(200, { "content-encoding": "gzip" }).end(AFTER_END[path]);
  if (OPEN[path]) {
    response.writeHead(200, { "content-encoding": "gzip", ...(path === "wrong-length" ? { "content-length": SMALL.length + 50 } : {}) });
    response.write(OPEN[path]);
    if (path === "late-end") lateEnd = response;
    return;
  }
  if (path === "end-late") {
    lateEnd?.end();
    return void response.end();
  }
  if (path === "reset") {
    response.writeHead(200, { "content-encoding": "gzip" }).write(MIDDLE.subarray(0, 6000), () => response.destroy());
    return;
  }
  if (path === "brotli") return void response.writeHead(200, { "content-encoding": "br" }).end(BROTLI_PAGE);
  const page = PAGES[path]!;
  const chunks = Array.isArray(page.body) ? page.body : [page.body];
  response.writeHead(page.status ?? 200, {
    ...(page.encoding ? { "content-encoding": page.encoding } : {}),
    ...(Array.isArray(page.body) ? {} : { "content-length": page.body.length }),
  });
  if (page.slow) {
    const next = (i: number): void => void (i < chunks.length ? response.write(chunks[i]!, () => setTimeout(next, 3, i + 1)) : response.end());
    return next(0);
  }
  for (const chunk of chunks) response.write(chunk);
  response.end();
}

// The Worker runs a whole check, either as Canary does or with plain `fetch`,
// and counts what it read from the network.
const WORKER = `
import { runHttpCheck } from "./scheduler/http-check.ts";
import { countingFetch } from "./scheduler/worker-fetch.ts";
export default { async fetch(request) {
  const { row, limits, plain } = await request.json();
  let bytes = 0, reads = 0;
  const counting = countingFetch(async (input, init) => {
    const response = await fetch(input, init);
    const { body } = response;
    if (body === null) return response;
    return Object.defineProperty(response, "body", { configurable: true, value: {
      cancel: (reason) => body.cancel(reason),
      getReader(options) {
        const reader = body.getReader(options);
        return {
          async read(view) {
            const result = await reader.read(view);
            if (!result.done) { reads += 1; bytes += result.value.length; }
            return result;
          },
          cancel: (reason) => reader.cancel(reason),
        };
      },
    } });
  });
  const { result } = await runHttpCheck(row, limits, { fetch: plain ? (input, init) => fetch(input, init) : counting });
  return Response.json({ message: result.message, status: result.status, bytes, reads });
} };`;

let base: string;
let secureBase: string;
let worker: Awaited<ReturnType<typeof startWorkerd>>;
const servers = [createServer(serve), createTlsServer(makeCertificate(), serve)];

before(async () => {
  const ports = servers.map(async (server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  });
  const [plain, secure] = await Promise.all(ports);
  base = `http://127.0.0.1:${plain}`;
  secureBase = `https://127.0.0.1:${secure}`;
  worker = await startWorkerd(WORKER, [
    ...["http-check", "worker-fetch", "keyword", "certificate", "failure", "limits", "target", "request-headers"].map((name) => `scheduler/${name}.ts`),
    "state/engine.ts",
    "access/ip.ts",
    "alerts/address.ts",
  ]);
});
after(async () => {
  await worker?.stop();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

const FOUND = { keyword: "FINISH" };
const CLEAN = { keyword: "Fatal error", keyword_inverted: 1 };
const JSON_VALUE = { json_path: "state", json_value: "ready" };

function monitor(url: string, fields: Partial<MonitorRecord>): MonitorRecord {
  return { type: "pull", url, method: "GET", timeout_ms: 8000, expected_status: null, follow_redirects: 0, latency_threshold_ms: null, ...fields } as MonitorRecord;
}

interface Seen {
  message: string;
  status: string;
  bytes: number;
  reads: number;
}
const inWorkerd = async (path: string, fields: Partial<MonitorRecord>, plain = false): Promise<Seen> =>
  (await worker.post({ row: monitor(`${base}/${path}`, fields), limits: { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true }, plain })) as Seen;

test("workerd: every page gives the same result as when the runtime unpacks it", async () => {
  for (const path of [...Object.keys(PAGES), "reset"]) {
    // `Item` is near the top: a match before the data goes wrong still counts.
    for (const fields of [FOUND, { keyword: "Item" }, CLEAN, JSON_VALUE, { ...FOUND, method: "HEAD" }, { ...FOUND, expected_status: 304 }]) {
      const [now, before] = await Promise.all([inWorkerd(path, fields), inWorkerd(path, fields, true)]);
      assert.deepEqual([now.status, now.message], [before.status, before.message], `${path} ${JSON.stringify(fields)}`);
    }
  }
  for (const plain of [false, true]) assert.equal((await inWorkerd("redirect", { ...FOUND, follow_redirects: 1 }, plain)).message, "HTTP 200");
  assert.equal((await inWorkerd("under-limit", FOUND)).message, "HTTP 200");
  assert.equal((await inWorkerd("stored", CLEAN)).message, "HTTP 200");
  assert.equal((await inWorkerd("json", JSON_VALUE)).message, "HTTP 200");
});

test("workerd: text is found while the server keeps the answer open", async () => {
  for (const path of Object.keys(OPEN)) {
    for (const plain of [false, true]) {
      // Without the text in hand, the check could only end by its timeout.
      assert.equal((await inWorkerd(path, FOUND, plain)).message, "HTTP 200", `${path} ${plain}`);
    }
  }
  // An inverted check still waits for the end.
  lateEnd = undefined;
  let finished = false;
  const clean = inWorkerd("late-end", CLEAN).finally(() => (finished = true));
  while (lateEnd === undefined) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  await fetch(`${base}/end-late`);
  assert.equal((await clean).message, "HTTP 200");
});

test("workerd: compressed data that unpacks to nothing is read up to the limit, then dropped", async () => {
  const limit = CLOUDFLARE_LIMITS.keywordBodyLimitBytes;
  for (const fields of [FOUND, CLEAN, JSON_VALUE]) {
    const bytes = await inWorkerd("silent", fields);
    assert.deepEqual([bytes.status, bytes.message], ["down", TOO_LONG]);
    assert.ok(bytes.bytes <= maxCompressedBytes(limit) + 2048, `${bytes.bytes} bytes`);
    const pieces = await inWorkerd("silent-pieces", fields);
    assert.deepEqual([pieces.status, pieces.message], ["down", PIECES]);
    assert.equal(pieces.reads, maxBodyReads(limit) + 1);
  }
});

test("workerd: a small answer that unpacks to a huge one is not unpacked further than needed", async () => {
  const seen = await inWorkerd("bomb", FOUND);
  assert.equal(seen.message, "HTTP 200, keyword not found in the first 64 KB");
  // 2 KB at a time, each up to 2 MB of output, and one more read at most before the output is seen.
  assert.ok(seen.bytes <= 3 * 2048, `${seen.bytes} of ${BOMB.length} bytes`);
});

test("workerd: data after the end of the compressed page is down, with or without the text", async () => {
  for (const path of Object.keys(AFTER_END)) {
    for (const fields of [FOUND, CLEAN, JSON_VALUE]) {
      const seen = await inWorkerd(path, fields);
      assert.deepEqual([seen.status, seen.message], ["down", "network error: Gzip decompression failed."]);
    }
  }
});

test("workerd: an uncompressed answer is asked for, and one in brotli is never up", async () => {
  assert.equal((await inWorkerd("headers", { json_path: "accept-encoding", json_value: "identity" })).message, "HTTP 200");
  for (const fields of [FOUND, CLEAN, JSON_VALUE]) {
    const seen = await inWorkerd("brotli", fields);
    assert.deepEqual([seen.status, seen.message, seen.bytes], ["down", BROTLI, 0]);
  }
  // Without a body check nothing is asked for and nothing is read.
  assert.deepEqual(await inWorkerd("brotli", {}), { status: "up", message: "HTTP 200", bytes: 0, reads: 0 });
});

test("Docker/Node: the same limit on both request paths, and ordinary pages pass", async () => {
  const check = async (origin: string, path: string, fields: Partial<MonitorRecord>): Promise<CheckOutcome> =>
    runHttpCheck(monitor(`${origin}/${path}`, { ignore_tls: origin === secureBase ? 1 : 0, timeout_ms: 30_000, ...fields }), NODE_LIMITS, { fetch: nodeFetch, insecureFetch });
  // Against plain `fetch`; an answer in several encodings is the one difference.
  for (const path of Object.keys(PAGES).filter((name) => name !== "stacked")) {
    for (const fields of [FOUND, CLEAN, JSON_VALUE]) {
      const row = monitor(`${base}/${path}`, fields);
      const [now, before] = await Promise.all([nodeFetch, fetch].map(async (send) => (await runHttpCheck(row, NODE_LIMITS, { fetch: (input, init, options) => send(input, init, options), insecureFetch })).result!));
      assert.deepEqual([now!.status, now!.message], [before!.status, before!.message], `${path} ${JSON.stringify(fields)}`);
    }
  }
  for (const origin of [base, secureBase]) {
    for (const path of ["silent", "silent-pieces"]) {
      sent.clear();
      assert.equal((await check(origin, path, CLEAN)).result!.message, TOO_LONG, `${origin}/${path}`);
      // What the sockets still held is on top of the limit.
      assert.ok(sent.get(path)! < 16 * 1024 * 1024, `${sent.get(path)} bytes`);
    }
    for (const path of ["plain", "plain-long", "small", "middle", "long", "dense", "dense-long", "stored", "chunks", "deflate", "brotli"]) {
      assert.equal((await check(origin, path, FOUND)).result!.message, "HTTP 200", `${origin}/${path}`);
      assert.equal((await check(origin, path, CLEAN)).result!.message, "HTTP 200", `${origin}/${path}`);
    }
    for (const fields of [FOUND, CLEAN, JSON_VALUE]) {
      const { status, message } = (await check(origin, "stacked", fields)).result!;
      assert.deepEqual([status, message], ["down", "HTTP 200, not checked, the answer is compressed more than once"], origin);
    }
    assert.equal((await check(origin, "stacked", {})).result!.message, "HTTP 200");
    assert.equal((await check(origin, "stacked", { ...FOUND, expected_status: 201 })).result!.message, "HTTP 200, expected 201");
    assert.equal((await check(origin, "bomb", CLEAN)).result!.message, "HTTP 200, only the first 1 MB could be checked for the keyword");
  }
});
