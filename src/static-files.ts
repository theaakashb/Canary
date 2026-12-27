// Static files on Node: the build writes a brotli and a gzip copy beside each
// compressible file, and the server sends one when the browser accepts it.
// (Cloudflare compresses at its edge, so its build has no copies.) A browser
// that still has the file is told so instead of getting it again, as Cloudflare does.

import { serveStatic } from "@hono/node-server/serve-static";
import type { MiddlewareHandler } from "hono";
import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

// Fonts are compressed already.
const COMPRESSIBLE = /\.(css|html|js|json|svg|wasm)$/;

/** In order of preference when the browser weighs them the same. */
const ENCODINGS = [
  { name: "br", suffix: ".br", pack: (data: Buffer) => brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY } }) },
  { name: "gzip", suffix: ".gz", pack: (data: Buffer) => gzipSync(data, { level: constants.Z_BEST_COMPRESSION }) },
];

/** Write the copies for every file under `root`, where a copy is smaller than the file. */
export function precompress(root: string): void {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !COMPRESSIBLE.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const data = readFileSync(path);
    for (const { suffix, pack } of ENCODINGS) {
      const packed = pack(data);
      if (packed.length < data.length) writeFileSync(path + suffix, packed);
    }
  }
}

/**
 * The encodings of ours that an Accept-Encoding header takes, best first. An
 * empty list means: send the file as it is.
 */
export function acceptedEncodings(header: string | undefined): string[] {
  const weights = new Map<string, number>();
  for (const part of (header ?? "").split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim().toLowerCase());
    const q = params.find((p) => p.startsWith("q="));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    if (name) weights.set(name === "x-gzip" ? "gzip" : name, weight >= 0 && weight <= 1 ? weight : 0);
  }
  const weigh = (name: string): number => weights.get(name) ?? weights.get("*") ?? 0;
  // Unnamed, identity is acceptable but never preferred over a named encoding.
  const identity = weights.get("identity") ?? weights.get("*") ?? 0;
  return ENCODINGS.map((e) => e.name)
    .filter((name) => weigh(name) > 0 && weigh(name) >= identity)
    .sort((a, b) => weigh(b) - weigh(a));
}

/** The copy to send for `path`, unless it is missing or older than the file. */
function freshCopy(path: string, accepted: string[]): { name: string; path: string; size: number } | undefined {
  const source = statSync(path);
  for (const name of accepted) {
    const copy = path + ENCODINGS.find((e) => e.name === name)!.suffix;
    const stats = statSync(copy, { throwIfNoEntry: false });
    if (stats?.isFile() && stats.mtimeMs >= source.mtimeMs) return { name, path: copy, size: stats.size };
  }
  return undefined;
}

const tags = new Map<string, { version: string; tag: string }>();

/**
 * The ETag of the file that is sent, from its content: a date alone goes
 * backwards when an older image is started again. Read again only when the file
 * changed, by its inode and change time: a file put in its place can have the
 * same date and size. Weak, so that a proxy may compress the answer.
 */
function etag(path: string): string {
  const { ino, ctimeMs, size } = statSync(path);
  const version = `${ino} ${ctimeMs} ${size}`;
  const known = tags.get(path);
  if (known?.version === version) return known.tag;
  const tag = `W/"${createHash("sha256").update(readFileSync(path)).digest("base64url").slice(0, 22)}"`;
  tags.set(path, { version, tag });
  return tag;
}

/** Whether an If-None-Match header names the tag; strong and weak tags compare alike here. */
function hasTag(header = "", tag: string): boolean {
  return header.trim() === "*" || header.match(/"[^"]*"/g)?.includes(tag.slice(2)) === true;
}

/** `serveStatic`, which finds and checks the file, then a 304 or the copy in its place. */
export function serveFiles(options: { root: string; path?: string }): MiddlewareHandler {
  return async (c, next) => {
    let found: string | undefined;
    const response = await serveStatic({ ...options, onFound: (path) => void (found = path) })(c, next);
    if (!response || !found) return response;
    const headers = new Headers(response.headers);
    const compressible = COMPRESSIBLE.test(found);
    if (compressible) headers.append("Vary", "Accept-Encoding");
    // A range counts bytes of the file itself.
    const copy = !compressible || c.req.header("Range") ? undefined : freshCopy(found, acceptedEncodings(c.req.header("Accept-Encoding")));
    const tag = etag(copy?.path ?? found);
    headers.set("ETag", tag);
    if (hasTag(c.req.header("If-None-Match"), tag)) {
      await response.body?.cancel();
      headers.delete("Content-Length");
      headers.delete("Content-Range");
      return new Response(null, { status: 304, headers });
    }
    if (!copy) return new Response(response.body, { status: response.status, headers });
    headers.set("Content-Encoding", copy.name);
    headers.set("Content-Length", String(copy.size));
    await response.body?.cancel();
    const body = c.req.method === "HEAD" ? null : (Readable.toWeb(createReadStream(copy.path)) as unknown as ReadableStream);
    return new Response(body, { status: response.status, headers });
  };
}
