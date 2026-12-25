// The inverted keyword and JSON value checks. They share the keyword check's
// reader, limits and budget, which test/keyword.test.ts covers.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { app } from "../src/app.ts";
import { runHttpCheck, type FetchLike } from "../src/scheduler/http-check.ts";
import { checkJsonBody, jsonValueMatches, valueAtPath } from "../src/scheduler/keyword.ts";
import { CLOUDFLARE_LIMITS } from "../src/scheduler/limits.ts";
import type { MonitorRecord } from "../src/state/engine.ts";
import { applySync } from "../src/sync/apply.ts";
import { buildSnapshot, payloadOf } from "../src/sync/snapshot.ts";
import { createSqliteBackend, insertMonitor, type TestBackend } from "./helpers/backends.ts";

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
    [1, "1", true], [1, "1.0", true], [100, "1e2", true], [-2.5, "-2.5", true], [1, "01", false], [1, " 1", false], [0, "-0", true], [1, "true", false],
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
  const cleared = await api("PATCH", `/monitors/${id}`, { keyword: null });
  assert.equal(cleared.body.keyword_inverted, false, "the switch goes with the keyword");

  await main.adapter.prepare("UPDATE monitors SET fail_count = 1 WHERE id = ?").bind(id).run();
  const json = await api("PATCH", `/monitors/${id}`, { json_path: "a.b", json_value: "1" });
  assert.equal(json.body.json_path, "a.b");
  assert.equal(json.body.fail_count, 0, "a new check starts fresh");

  for (let i = 0; i < 3; i++) await api("POST", "/monitors", { ...base, json_path: "a", json_value: "1" });
  const over = await api("POST", "/monitors", { ...base, json_path: "a", json_value: "1" });
  assert.equal(over.body.code ?? over.body.error, "over_budget");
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
