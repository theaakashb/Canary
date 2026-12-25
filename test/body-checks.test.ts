// The inverted keyword and JSON value checks. They share the keyword check's
// reader, limits and budget, which test/keyword.test.ts covers.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { deflateSync } from "node:zlib";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import * as ts from "typescript";
import { app } from "../src/app.ts";
import { runHttpCheck, type FetchLike } from "../src/scheduler/http-check.ts";
import { checkJsonBody, jsonValueMatches, maxBodyReads, scanBodyForKeyword, valueAtPath } from "../src/scheduler/keyword.ts";
import { insecureFetch } from "../src/scheduler/insecure-fetch.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import { runTick } from "../src/scheduler/tick.ts";
import type { MonitorRecord } from "../src/state/engine.ts";
import { applySync } from "../src/sync/apply.ts";
import { buildSnapshot, payloadOf } from "../src/sync/snapshot.ts";
import { createSqliteBackend, getMonitor, insertMonitor, type TestBackend } from "./helpers/backends.ts";
import { makeCertificate } from "./helpers/tls.ts";

const LIMIT = CLOUDFLARE_LIMITS.keywordBodyLimitBytes;
const TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";

let main: TestBackend;
let backup: TestBackend;
before(async () => {
  main = await createSqliteBackend();
  backup = await createSqliteBackend();
});
after(async () => {
  await main.close();
  await backup.close();
});

async function check(seed: Partial<MonitorRecord>, body: string | null): Promise<string> {
  let readBody = false;
  const fetch: FetchLike = async (_url, _init, options) => {
    readBody = options?.readBody === true;
    return new Response(body);
  };
  const row = await insertMonitor(main.adapter, { type: "pull", url: "https://example.com/", ...seed });
  const outcome = await runHttpCheck(row, CLOUDFLARE_LIMITS, { fetch });
  assert.equal(readBody, true);
  assert.equal(outcome.result!.status, outcome.result!.message === "HTTP 200" ? "up" : "down");
  return outcome.result!.message;
}

test("an inverted keyword is down when found, and a cut-off body is never clean", async () => {
  const inverted = { keyword: "Fatal error", keyword_inverted: 1 };
  assert.equal(await check(inverted, "all well"), "HTTP 200");
  assert.equal(await check(inverted, null), "HTTP 200");
  assert.equal(await check(inverted, "a Fatal error here"), "HTTP 200, keyword found");
  assert.equal(await check(inverted, "fatal error"), "HTTP 200", "case matters");
  assert.equal(await check(inverted, "x".repeat(LIMIT - 1)), "HTTP 200");
  const cut = "HTTP 200, only the first 64 KB could be checked for the keyword";
  assert.equal(await check(inverted, "x".repeat(LIMIT)), cut);
  assert.equal(await check(inverted, `${"x".repeat(LIMIT)}Fatal error`), cut);
});

test("a JSON check compares the value at the path and quotes nothing", async () => {
  const json = { json_path: "data.items.1.state", json_value: "ready" };
  const answer = (state: unknown) => JSON.stringify({ data: { items: [0, { state }] } });
  assert.equal(await check(json, answer("ready")), "HTTP 200");
  assert.equal(await check(json, `\uFEFF${answer("ready")}`), "HTTP 200");
  assert.equal(await check(json, answer("secret-found-value")), "HTTP 200, JSON value does not match");
  assert.equal(await check(json, "{}"), "HTTP 200, JSON value not found");
  assert.equal(await check(json, "<html>"), "HTTP 200, answer is not JSON");
  assert.equal(await check(json, ""), "HTTP 200, answer is not JSON");
  assert.equal(await check(json, null), "HTTP 200, answer is not JSON");
  // A valid match at the start of a cut-off body still does not count.
  const long = answer("ready") + " ".repeat(LIMIT);
  assert.equal(await check(json, long), "HTTP 200, JSON not checked, the answer is longer than the first 64 KB");
});

test("a JSON body split across chunks and characters is read whole", async () => {
  const bytes = new TextEncoder().encode('{"a":"café"}');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  assert.equal(await checkJsonBody(body, "a", "café", LIMIT), "match");
});

test("expected text against strings, numbers, booleans, null and missing values", () => {
  for (const [found, expected, want] of [
    ["ok", "ok", true], ["OK", "ok", false], ["1", "1", true], ["1", "1.0", false], ["null", "null", true],
    [1, "1", true], [1, "1.0", true], [9007199254740991, "9007199254740991", true], [JSON.parse("9007199254740993"), "9007199254740992", false], [100, "1e2", true], [-2.5, "-2.5", true], [1, "01", false], [1, " 1", false], [0, "-0", true], [1, "true", false],
    [true, "true", true], [false, "false", true], [true, "True", false], [false, "0", false],
    [null, "null", true], [null, "", false], [undefined, "undefined", false], [undefined, "null", false],
    [{}, "[object Object]", false], [[], "", false], [["a"], "a", false],
  ] as [unknown, string, boolean][]) {
    assert.equal(jsonValueMatches(found, expected), want, `${JSON.stringify(found)} vs ${expected}`);
  }
});

test("a path reads own properties and array indexes only", () => {
  const document = JSON.parse('{"a":{"b":[10,20]},"s":"text","__proto__x":1}') as unknown;
  assert.equal(valueAtPath(document, "a.b.1"), 20);
  for (const path of ["__proto__", "constructor", "toString", "a.__proto__", "a.b.length", "a.b.01", "a.b.2", "a.b.-1", "s.0", "s.length", "a.b.1.x"]) {
    assert.equal(valueAtPath(document, path), undefined, path);
  }
  assert.equal(valueAtPath(JSON.parse('{"__proto__":"own"}'), "__proto__"), "own", "a key the answer really holds");
});

test("the API validates the new fields, keeps them exclusive and counts JSON checks in the keyword budget", async () => {
  const api = async (method: string, path: string, body: unknown) => {
    const response = await app.request(
      `/api/v1${path}`,
      { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) },
      { DB: main.adapter, ADMIN_TOKEN: TOKEN },
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  await main.adapter.prepare("DELETE FROM monitors").run();
  const base = { name: "Web - Example", type: "pull", interval_seconds: 60, url: "https://example.com/" };
  for (const [extra, pattern] of [
    [{ keyword_inverted: true }, /needs a keyword/],
    [{ json_path: "a" }, /go together/],
    [{ json_value: "1" }, /go together/],
    [{ json_path: "a", json_value: "1", keyword: "x" }, /together with a keyword/],
    [{ json_path: "a[0]", json_value: "1" }, /brackets/],
    [{ json_path: "a..b", json_value: "1" }, /dot/],
    [{ json_path: "a", json_value: "1", method: "HEAD" }, /HEAD/],
    [{ json_path: "a", json_value: "x".repeat(201) }, /at most 200/],
    [{ type: "push", url: undefined, json_path: "a", json_value: "1" }, /only allowed for pull/],
  ] as [object, RegExp][]) {
    const refused = await api("POST", "/monitors", { ...base, ...extra });
    assert.equal(refused.status, 400, String(pattern));
    assert.match(String(refused.body.message), pattern);
  }

  const inverted = await api("POST", "/monitors", { ...base, keyword: "boom", keyword_inverted: true });
  assert.equal(inverted.body.keyword_inverted, true);
  const id = String(inverted.body.id);
  // An old row with HEAD and a keyword cannot be turned into a check that never fails.
  await main.adapter.prepare("UPDATE monitors SET method = 'HEAD', keyword_inverted = 0 WHERE id = ?").bind(id).run();
  assert.equal((await api("PATCH", `/monitors/${id}`, { keyword_inverted: true })).status, 400);
  assert.equal((await api("PATCH", `/monitors/${id}`, { keyword_inverted: false, name: "Renamed" })).status, 200);
  await main.adapter.prepare("UPDATE monitors SET method = 'GET', keyword_inverted = 1 WHERE id = ?").bind(id).run();
  const cleared = await api("PATCH", `/monitors/${id}`, { keyword: null });
  assert.equal(cleared.body.keyword_inverted, false, "the switch goes with the keyword");

  await main.adapter.prepare("UPDATE monitors SET fail_count = 1 WHERE id = ?").bind(id).run();
  const json = await api("PATCH", `/monitors/${id}`, { json_path: "a.b", json_value: "1" });
  assert.equal(json.body.json_path, "a.b");
  assert.equal(json.body.fail_count, 0, "a new check starts fresh");

  for (let i = 0; i < 3; i++) await api("POST", "/monitors", { ...base, json_path: "a", json_value: "1" });
  const over = await api("POST", "/monitors", { ...base, json_path: "a", json_value: "1" });
  assert.equal(over.body.code ?? over.body.error, "over_budget");

  // A JSON check paused for good frees its place, and resuming several at once counts it again.
  const all = await main.adapter.prepare("SELECT id FROM monitors").all<{ id: string }>();
  const ids = all.results.map((row) => row.id);
  const paused = await api("POST", "/monitors/bulk", { action: "pause", ids });
  assert.equal(paused.status, 200);
  assert.equal((await api("POST", "/monitors", { ...base, json_path: "a", json_value: "1" })).status, 201);
  const resumed = await api("POST", "/monitors/bulk", { action: "resume", ids });
  const refused = resumed.body.refused as { message: string }[];
  assert.equal(refused.length, ids.length);
  assert.match(refused[0]!.message, /keyword checks per minute/);
});

test("the settings copy carries the new fields, and only when set", async () => {
  await main.adapter.prepare("DELETE FROM monitors").run();
  const pull = { type: "pull" as const, url: "https://example.com/" };
  await insertMonitor(main.adapter, { id: "plain", ...pull, keyword: "ok" });
  await insertMonitor(main.adapter, { id: "inv", ...pull, keyword: "boom", keyword_inverted: 1 });
  await insertMonitor(main.adapter, { id: "json", ...pull, json_path: "a", json_value: "1" });

  const payload = payloadOf(await buildSnapshot(main.adapter, "main-1", { resolveHost: async () => ["93.184.215.14"] }));
  const plain = payload.monitors.find((m) => m.id === "plain")!;
  assert.deepEqual(["keyword_inverted", "json_path", "json_value"].filter((key) => key in plain), []);

  const copy = async () => applySync(backup.adapter, payload, { target: "cloudflare", now: Date.now() });
  assert.equal((await copy()).status, 200);
  const stored = async () => {
    const rows = await backup.adapter
      .prepare("SELECT copied_from, keyword_inverted, json_path, json_value FROM monitors ORDER BY copied_from")
      .all<Record<string, unknown>>();
    return rows.results.map((row) => Object.values(row));
  };
  const want = [["inv", 1, null, null], ["json", 0, "a", "1"], ["plain", 0, null, null]];
  assert.deepEqual(await stored(), want);

  // A change on the main reaches the copy, and a switch turned off is cleared.
  delete payload.monitors.find((m) => m.id === "inv")!.keyword_inverted;
  payload.monitors.find((m) => m.id === "json")!.json_value = "2";
  assert.equal((await copy()).status, 200);
  assert.deepEqual(await stored(), [["inv", 0, null, null], ["json", 0, "a", "2"], ["plain", 0, null, null]]);
});

const ERROR_PAGE = "<p>Fatal error: café</p>";
const UNREADABLE = "HTTP 200, the page could not be read as UTF-8 text";
const FOUND = "HTTP 200, keyword found";
/** Pages that show the error text, with the result on Node's two request paths. */
const PAGES: { path: string; keyword: string; body: Buffer; encoding?: string; node: string }[] = [
  { path: "/latin1", keyword: "café", body: Buffer.from(ERROR_PAGE, "latin1"), node: UNREADABLE },
  { path: "/utf16", keyword: "Fatal error", body: Buffer.from(ERROR_PAGE, "utf16le"), node: UNREADABLE },
  { path: "/utf16-bom", keyword: "Fatal error", body: Buffer.from(`\uFEFF${ERROR_PAGE}`, "utf16le"), node: UNREADABLE },
  // "compress" (LZW), which nothing here decodes: its two magic bytes and some codes.
  { path: "/compress", keyword: "Fatal error", body: Buffer.from([0x1f, 0x9d, 0x90, 0x46, 0xc2, 0xd0, 0x01]), encoding: "compress", node: UNREADABLE },
  { path: "/deflate", keyword: "Fatal error", body: deflateSync(ERROR_PAGE), encoding: "deflate", node: FOUND },
  // 7-bit encodings: only ASCII bytes, so nothing decodes to U+FFFD.
  { path: "/iso-2022-jp", keyword: "日本", body: Buffer.from("\x1b$BF|K\\\x1b(B error", "latin1"), node: UNREADABLE },
  { path: "/iso-2022-kr", keyword: "한국", body: Buffer.from("\x1b$)C\x0eGQ19\x0f error", "latin1"), node: UNREADABLE },
  { path: "/clean", keyword: "Stack trace", body: Buffer.from(ERROR_PAGE), node: "HTTP 200" },
];

function servePage(request: IncomingMessage, response: ServerResponse): void {
  const page = PAGES.find((candidate) => candidate.path === request.url)!;
  response
    .writeHead(200, { "content-length": page.body.length, ...(page.encoding ? { "content-encoding": page.encoding } : {}) })
    .end(page.body);
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

test("an inverted check is not up on a page it cannot read (Node fetch and ignore_tls)", async () => {
  const plain = createServer(servePage);
  const secure = createTlsServer(makeCertificate(), servePage);
  const bases = [`http://127.0.0.1:${await listen(plain)}`, `https://127.0.0.1:${await listen(secure)}`];
  try {
    for (const base of bases) {
      for (const page of PAGES) {
        const row = await insertMonitor(main.adapter, {
          type: "pull",
          url: `${base}${page.path}`,
          ignore_tls: base.startsWith("https") ? 1 : 0,
          keyword: page.keyword,
          keyword_inverted: 1,
        });
        const outcome = await runHttpCheck(row, NODE_LIMITS, { fetch, insecureFetch });
        assert.equal(outcome.result!.message, page.node, `${base}${page.path}`);
      }
    }
  } finally {
    for (const server of [plain, secure]) {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("the same pages are not clean in workerd", async () => {
  const server = createServer(servePage);
  const base = `http://127.0.0.1:${await listen(server)}`;
  const source = await readFile(join(import.meta.dirname, "..", "src", "scheduler", "keyword.ts"), "utf8");
  const js = ts
    .transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
    .outputText.replace(/^export /gm, "");
  const script = `${js}
export default { async fetch(request) {
  const { url, keyword } = await request.json();
  return Response.json(await scanBodyForKeyword((await fetch(url)).body, keyword, 65536));
} };`;
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: "2026-12-22" }));
  try {
    for (const page of PAGES) {
      const response = await mf.dispatchFetch("http://localhost/", {
        method: "POST",
        body: JSON.stringify({ url: `${base}${page.path}`, keyword: page.keyword }),
      });
      // workerd does not decode deflate, so there it is unreadable rather than found.
      const clean = page.path === "/clean";
      assert.deepEqual(
        await response.json(),
        { found: false, reachedLimit: false, ...(clean ? {} : { unreadable: true }) },
        page.path,
      );
    }
  } finally {
    await mf.dispose();
    server.closeAllConnections();
    server.close();
  }
});

// ------------------------------------------------------- bounded work per body
// These count reads and pieces, never time, so they hold on a busy machine.

const PIECES = "HTTP 200, not checked, the answer came in too many small pieces";

/** A body of `pieces` equal parts, made one at a time as they are read. */
function piecewise(pieces: number, part: string): { body: ReadableStream<Uint8Array>; made: () => number; cancelled: () => boolean } {
  const bytes = new TextEncoder().encode(part);
  let made = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (made === pieces) return controller.close();
        made += 1;
        controller.enqueue(bytes);
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { body, made: () => made, cancelled: () => cancelled };
}

test("a body is read in a limited number of pieces, then dropped", async () => {
  for (const limit of [LIMIT, NODE_LIMITS.keywordBodyLimitBytes]) {
    const max = maxBodyReads(limit);
    // Empty pieces count too.
    for (const part of ["a", ""]) {
      const endless = piecewise(Number.POSITIVE_INFINITY, part);
      assert.deepEqual(await scanBodyForKeyword(endless.body, "x", limit), { found: false, reachedLimit: false, tooManyReads: true });
      assert.equal(endless.made(), max + 1);
      assert.equal(endless.cancelled(), true);
    }
    const json = piecewise(Number.POSITIVE_INFINITY, "1");
    assert.equal(await checkJsonBody(json.body, "a", "1", limit), "too_many_reads");
    assert.equal(json.made(), max + 1);
    // Exactly the limit is still a whole body.
    assert.deepEqual(await scanBodyForKeyword(piecewise(max, "a").body, "x", limit), { found: false, reachedLimit: false });
    // The byte limit comes first for pieces of ordinary size.
    assert.deepEqual(await scanBodyForKeyword(piecewise(max, "a".repeat(1024)).body, "x", limit), { found: false, reachedLimit: true });
  }
  assert.equal(maxBodyReads(LIMIT), 81);
});

test("JSON with too many objects or lists is not parsed; ordinary answers are", async (t) => {
  const json = { json_path: "0.id", json_value: "0" };
  const tooMany = "HTTP 200, JSON not checked, the answer holds too many objects or lists";
  const parse = t.mock.method(JSON, "parse");
  const parsed = async (body: string) => {
    const before = parse.mock.calls.filter((call) => call.arguments[0] === body).length;
    const message = await check(json, body);
    return { message, parsed: parse.mock.calls.filter((call) => call.arguments[0] === body).length > before };
  };
  const list = (count: number, item: (i: number) => string) => `[${Array.from({ length: count }, (_, i) => item(i)).join()}]`;
  assert.deepEqual(await parsed(list(1024, (i) => `{"id":${i}}`)), { message: "HTTP 200", parsed: true });
  assert.deepEqual(await parsed(list(1025, (i) => `{"id":${i}}`)), { message: tooMany, parsed: false });
  assert.deepEqual(await parsed("[".repeat(4097) + "]".repeat(4097)), { message: tooMany, parsed: false });
  // A full page of ordinary records, and a time series of small pairs.
  const records = list(500, (i) => JSON.stringify({ id: i, name: `Item ${i}`, state: "ready", updated_at: "2026-01-01T00:00:00Z", tags: ["a", "b"] }));
  assert.ok(records.length > 40_000 && records.length < LIMIT);
  assert.equal((await parsed(records)).message, "HTTP 200");
  const series = `[{"id":0},${list(3000, (i) => `[${1_700_000_000 + i},1.5]`)}]`;
  assert.equal((await parsed(series)).message, "HTTP 200");
});

test("Docker/Node parses JSON with any number of objects and lists", async () => {
  const body = `[${Array.from({ length: 70_000 }, () => "[]").join()},{"id":0}${",{}".repeat(20_000)}]`;
  const row = await insertMonitor(main.adapter, { type: "pull", url: "https://example.com/", json_path: "70000.id", json_value: "0" });
  const outcome = await runHttpCheck(row, NODE_LIMITS, { fetch: async () => new Response(body) });
  assert.equal(outcome.result!.message, "HTTP 200");
});

test("an ISO-2022 switch split between two pieces is still seen", async () => {
  const stream = new Blob(["\x1b"]).stream();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for await (const part of stream) controller.enqueue(part);
      controller.enqueue(new TextEncoder().encode("$B"));
      controller.close();
    },
  });
  assert.deepEqual(await scanBodyForKeyword(body, "x", LIMIT), { found: false, reachedLimit: false, unreadable: true });
  // Coloured terminal output is ordinary text.
  assert.deepEqual(await scanBodyForKeyword(new Blob(["\x1b[31mred\x1b[0m $5"]).stream(), "x", LIMIT), { found: false, reachedLimit: false });
});

/** `/pieces` sends one byte at a time without end; `/slow` an ordinary page in 60 short chunks with pauses. */
const SLOW_CHUNKS = 60;
async function serveChunks(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.url === "/pieces") {
    // One byte a turn, so that each arrives on its own, until the check hangs up.
    while (!response.destroyed) {
      response.write("a");
      await new Promise((resolve) => setImmediate(resolve));
    }
    return;
  }
  response.setHeader("content-type", "text/html");
  for (let i = 0; i < SLOW_CHUNKS && !response.destroyed; i++) {
    response.write(`<li>Row ${i}: ${"text ".repeat(20)}</li>\n`);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  response.end("<p>All systems ready</p>");
}

test("a page in tiny pieces is down, a slow ordinary page is not, and the rest of the tick is stored (fetch and ignore_tls)", async () => {
  const plain = createServer((request, response) => void serveChunks(request, response));
  const secure = createTlsServer(makeCertificate(), (request, response) => void serveChunks(request, response));
  const bases = [`http://127.0.0.1:${await listen(plain)}`, `https://127.0.0.1:${await listen(secure)}`];
  try {
    for (const base of bases) {
      await main.adapter.prepare("DELETE FROM monitors").run();
      await main.adapter.prepare("UPDATE scheduler_state SET last_run_at = NULL, lease_id = NULL, lease_until = 0 WHERE id = 1").run();
      const seed = { type: "pull" as const, ignore_tls: base.startsWith("https") ? 1 : 0, timeout_ms: 8000 };
      const want: [string, Partial<MonitorRecord>, string][] = [
        ["pieces", { url: `${base}/pieces`, keyword: "ready" }, PIECES],
        ["pieces-inverted", { url: `${base}/pieces`, keyword: "error", keyword_inverted: 1 }, PIECES],
        ["slow", { url: `${base}/slow`, keyword: "All systems ready" }, "HTTP 200"],
        ["slow-inverted", { url: `${base}/slow`, keyword: "Fatal error", keyword_inverted: 1 }, "HTTP 200"],
        ["plain", { url: `${base}/slow` }, "HTTP 200"],
      ];
      for (const [id, fields] of want) await insertMonitor(main.adapter, { id, ...seed, ...fields });
      const report = await runTick(main.adapter, { limits: { ...CLOUDFLARE_LIMITS, allowPrivateTargets: true }, insecureFetch });
      assert.equal(report.results, want.length);
      for (const [id, , message] of want) {
        const row = await getMonitor(main.adapter, id);
        const last = (JSON.parse(row.results) as { status: string; message: string }[]).at(-1)!;
        assert.deepEqual([last.status, last.message], [message === "HTTP 200" ? "up" : "down", message], `${base} ${id}`);
      }
    }
  } finally {
    for (const server of [plain, secure]) {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("workerd stops at the same number of pieces and reads the slow page whole", async () => {
  const server = createServer((request, response) => void serveChunks(request, response));
  const base = `http://127.0.0.1:${await listen(server)}`;
  const source = await readFile(join(import.meta.dirname, "..", "src", "scheduler", "keyword.ts"), "utf8");
  const js = ts
    .transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
    .outputText.replace(/^export /gm, "");
  const script = `${js}
export default { async fetch(request) {
  const { body } = await fetch(await request.text());
  let reads = 0;
  const counted = { getReader() {
    const reader = body.getReader();
    return { read() { reads += 1; return reader.read(); }, cancel: () => reader.cancel() };
  } };
  return Response.json({ ...(await scanBodyForKeyword(counted, "Fatal error", 65536)), reads });
} };`;
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: "2026-12-22" }));
  const scan = async (path: string) =>
    (await (await mf.dispatchFetch("http://localhost/", { method: "POST", body: `${base}${path}` })).json()) as Record<string, unknown>;
  try {
    assert.deepEqual(await scan("/pieces"), { found: false, reachedLimit: false, tooManyReads: true, reads: maxBodyReads(LIMIT) + 1 });
    const { reads, ...slow } = await scan("/slow");
    assert.deepEqual(slow, { found: false, reachedLimit: false });
    assert.ok(Number(reads) <= SLOW_CHUNKS + 2, `${String(reads)} reads`);
  } finally {
    await mf.dispose();
    server.closeAllConnections();
    server.close();
  }
});
