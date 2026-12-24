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

/** The headers for /* from the built _headers file. */
function readHeaders() {
  const headers = {};
  const file = join(root, "_headers");
  if (!existsSync(file)) return headers;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#") || !/^\s/.test(line)) continue;
    const index = line.indexOf(":");
    if (index < 0) continue;
    headers[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return headers;
}

const headers = readHeaders();

const server = createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? "/", `http://${host}`).pathname);
  } catch {
    res.writeHead(400, headers);
    res.end("Bad request");
    return;
  }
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
