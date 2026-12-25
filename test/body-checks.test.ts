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
import { checkJsonBody, jsonValueMatches, valueAtPath } from "../src/scheduler/keyword.ts";
import { insecureFetch } from "../src/scheduler/insecure-fetch.ts";
import { CLOUDFLARE_LIMITS, NODE_LIMITS } from "../src/scheduler/limits.ts";
import type { MonitorRecord } from "../src/state/engine.ts";
import { applySync } from "../src/sync/apply.ts";
import { buildSnapshot, payloadOf } from "../src/sync/snapshot.ts";
import { createSqliteBackend, insertMonitor, type TestBackend } from "./helpers/backends.ts";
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
