// Serves the built public page locally, with the headers from dist-site/_headers
// (the strict Content-Security-Policy included) and the same single-page
// fallback Cloudflare's static assets use. No dependencies.
//
//   npm run build:site        (with SITE_URL set)
//   node site/serve.mjs [port]

import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../dist-site", import.meta.url)));
const port = Number(process.argv[2] ?? process.env.PORT ?? 4173);
const host = process.env.HOST ?? "127.0.0.1";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** The rules of the built _headers file: a path pattern and its header lines. */
function readRules() {
  const rules = [];
  const file = join(root, "_headers");
  if (!existsSync(file)) return rules;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^\s/.test(line)) rules.at(-1)?.lines.push(line.trim());
    else rules.push({ path: line.trim(), lines: [] });
  }
  return rules;
}

const rules = readRules();

/** Like Cloudflare: every matching rule applies, "! Name" detaches, repeats are joined. */
function headersFor(pathname) {
  const headers = {};
  for (const { path, lines } of rules) {
    if (!(path.endsWith("*") ? pathname.startsWith(path.slice(0, -1)) : pathname === path)) continue;
    for (const line of lines) {
      if (line.startsWith("! ")) delete headers[line.slice(2)];
      const index = line.indexOf(":");
      if (index < 0) continue;
      const name = line.slice(0, index).trim();
      const value = line.slice(index + 1).trim();
      headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
    }
  }
  return headers;
}

const server = createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? "/", `http://${host}`).pathname);
  } catch {
    res.writeHead(400, headersFor("/"));
    res.end("Bad request");
    return;
  }
  const headers = headersFor(pathname);
  let file = normalize(join(root, pathname));
  if (!file.startsWith(root)) {
    res.writeHead(403, headers);
    res.end("Forbidden");
    return;
  }
  if (pathname.endsWith("/")) file = join(file, "index.html");
  if (!existsSync(file) || !statSync(file).isFile()) {
    // Like single-page-application asset handling: unknown paths without a file
    // extension answer the page; a missing asset is a 404.
    if (extname(pathname)) {
      res.writeHead(404, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    file = join(root, "index.html");
  }
  const body = readFileSync(file);
  res.writeHead(200, { ...headers, "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" });
  res.end(body);
});

server.listen(port, host, () => {
  console.log(`Canary's public page: http://${host}:${port}/`);
});
