// Compressed static files on Node.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { isPublicStatusPagePath } from "../src/access/gate.ts";
import { createNodeApp } from "../src/node.ts";
import { acceptedEncodings, precompress } from "../src/static-files.ts";

const SCRIPT = "console.log('canary');\n".repeat(200);
let base: string;
let root: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "canary-static-"));
  root = join(base, "client");
  await mkdir(join(root, "assets"), { recursive: true });
  await mkdir(join(root, "status", "fonts"), { recursive: true });
  await writeFile(join(base, "secret.js"), SCRIPT);
  await writeFile(join(root, "index.html"), "<h1>Canary</h1>".repeat(50));
  await writeFile(join(root, "assets", "app-abc123.js"), SCRIPT);
  await writeFile(join(root, "assets", "tiny-abc123.js"), "1");
  await writeFile(join(root, "status", "app.js"), SCRIPT);
  await writeFile(join(root, "status", "fonts", "Geist.woff2"), SCRIPT);
  precompress(root);
});

after(() => rm(base, { recursive: true, force: true }));

function get(path: string, headers: Record<string, string> = {}, method = "GET") {
  return createNodeApp(root).request(path, { method, headers });
}

const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());

test("Accept-Encoding: quality values, identity and the wildcard", () => {
  const cases: [string | undefined, string[]][] = [
    [undefined, []],
    ["", []],
    ["gzip, deflate, br, zstd", ["br", "gzip"]],
    ["gzip;q=1.0, br;q=0.5", ["gzip", "br"]],
    ["br;q=0, gzip", ["gzip"]],
    ["*", ["br", "gzip"]],
    ["*;q=0", []],
    ["br;q=0, *", ["gzip"]],
    ["identity, gzip;q=0.5", []],
    ["identity;q=0.5, gzip", ["gzip"]],
    ["identity;q=0, gzip;q=0.1", ["gzip"]],
    ["GZIP ; Q=0.8", ["gzip"]],
    ["x-gzip", ["gzip"]],
    ["br;q=nonsense", []],
  ];
  for (const [header, expected] of cases) assert.deepEqual(acceptedEncodings(header), expected, String(header));
});

test("a compressed copy keeps the type, the caching and the page headers", async () => {
  for (const [encoding, unpack] of [["br", brotliDecompressSync], ["gzip", gunzipSync]] as const) {
    for (const path of ["/assets/app-abc123.js", "/status/app.js"]) {
      const plain = await get(path);
      const response = await get(path, { "Accept-Encoding": encoding });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-encoding"), encoding);
      assert.equal(response.headers.get("vary"), "Accept-Encoding");
      assert.equal(plain.headers.get("vary"), "Accept-Encoding");
      assert.equal(plain.headers.get("content-encoding"), null);
      for (const name of ["content-type", "cache-control", "last-modified", "content-security-policy"]) {
        assert.equal(response.headers.get(name), plain.headers.get(name), name);
      }
      const body = await bytes(response);
      assert.equal(response.headers.get("content-length"), String(body.length));
      assert.equal(unpack(body).toString(), SCRIPT);
      assert.equal(await plain.text(), SCRIPT);

      const head = await get(path, { "Accept-Encoding": encoding }, "HEAD");
      assert.equal(head.headers.get("content-encoding"), encoding);
      assert.equal(head.headers.get("content-length"), String(body.length));
      assert.equal((await bytes(head)).length, 0);
    }
  }
  const deep = await get("/monitors/example", { "Accept-Encoding": "br" });
  assert.equal(deep.headers.get("content-encoding"), "br");
  assert.match(deep.headers.get("content-type") ?? "", /^text\/html/);
});

test("a range counts the bytes of the file itself", async () => {
  const response = await get("/assets/app-abc123.js", { "Accept-Encoding": "br", Range: "bytes=0-6" });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-encoding"), null);
  assert.equal(response.headers.get("content-range"), `bytes 0-6/${SCRIPT.length}`);
  assert.equal(await response.text(), "console");
});

test("no copy for fonts, for files it would not shrink, and none older than its file", async () => {
  await assert.rejects(stat(join(root, "status", "fonts", "Geist.woff2.br")));
  await assert.rejects(stat(join(root, "assets", "tiny-abc123.js.br")));
  const file = join(root, "assets", "app-abc123.js");
  const later = new Date((await stat(`${file}.br`)).mtimeMs + 5000);
  await utimes(file, later, later);
  const stale = await get("/assets/app-abc123.js", { "Accept-Encoding": "br, gzip" });
  assert.equal(stale.headers.get("content-encoding"), null);
  assert.equal(await stale.text(), await readFile(file, "utf8"));
});

test("nothing outside the static folder, and no compressed API answers", async () => {
  for (const path of ["/../secret.js", "/assets/..%2f..%2fsecret.js", "/%2e%2e/secret.js"]) {
    const response = await get(path, { "Accept-Encoding": "br" });
    assert.notEqual(await response.text(), SCRIPT, path);
  }
  const api = await get("/api/unknown", { "Accept-Encoding": "br, gzip" });
  assert.equal(api.headers.get("content-encoding"), null);
});

test("the gate lets no compressed copy through by name", () => {
  for (const path of ["/status/app.js.br", "/status/shared.js.gz", "/status.br", "/assets/app-abc123.js.br"]) {
    assert.equal(isPublicStatusPagePath(path), false, path);
  }
});
