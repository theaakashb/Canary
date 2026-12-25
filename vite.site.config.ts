// The public page's own build: site/ -> dist-site/. Separate from the app's
// build, so nothing of it ends up in the Worker or the container.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { defineConfig } from "vite";

const PLACEHOLDER = "https://YOUR-DOMAIN";

function siteUrl(): string {
  const raw = process.env.SITE_URL?.trim();
  if (!raw) {
    throw new Error(
      "SITE_URL is required for the site build. Set it to the page's public address, for example: SITE_URL=https://example.com npm run build:site",
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`SITE_URL must be an absolute address such as https://example.com, not "${raw}".`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`SITE_URL must start with https:// or http://, not "${raw}".`);
  }
  return raw.replace(/\/+$/, "");
}

export const IMPORT_PAGE_STUB = join(dirname(fileURLToPath(import.meta.url)), "site", "import-stub.tsx");
export const NO_WASM = "\0canary-site-no-wasm";

const FONTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "public", "status", "fonts");
const FONT_FILES = ["Doto.woff2", "Geist.woff2", "GeistMono.woff2", "Doto-OFL.txt", "Geist-OFL.txt", "GeistMono-OFL.txt"];

/** One of the fonts the page shares with the status page. */
export function readFont(name: string, dir = FONTS_DIR): Buffer {
  try {
    return readFileSync(join(dir, name));
  } catch (error) {
    throw new Error(`The public page needs the font file ${join(dir, name)}, which could not be read.`, { cause: error });
  }
}

export function siteResolveId(source: string, importer?: string): string | null {
  // The demo does not include the Uptime Kuma import page or sql.js's WASM.
  if ((source === "./import.tsx" || source === "../ui/import.tsx") && importer?.replace(/\\/g, "/").endsWith("/src/client/ui/app.tsx")) return IMPORT_PAGE_STUB;
  if (source === "sql.js/dist/sql-wasm.wasm?url") return NO_WASM;
  return null;
}

function sitePlugin(base: string): Plugin {
  return {
    name: "canary-site",
    enforce: "pre",
    resolveId(source, importer) {
      return siteResolveId(source, importer);
    },
    load(id) {
      if (id === NO_WASM) return 'export default "";';
      return null;
    },
    // The dashboard's stylesheet names its fonts under /status/fonts; the public
    // page serves the same files next to itself, at relative addresses.
    transform(code, id) {
      if (id.replace(/\\/g, "/").endsWith("src/client/styles/canary.css")) {
        return { code: code.replaceAll("/status/fonts/", "/fonts/"), map: null };
      }
      return null;
    },
    configureServer(server) {
      server.middlewares.use("/fonts", (req, res, next) => {
        const name = FONT_FILES.find((file) => req.url === `/${file}`);
        if (!name) return next();
        res.setHeader("Content-Type", name.endsWith(".woff2") ? "font/woff2" : "text/plain; charset=utf-8");
        try {
          res.end(readFont(name));
        } catch (error) {
          next(error);
        }
      });
    },
    buildStart() {
      if (this.environment.mode !== "build") return;
      for (const name of FONT_FILES) this.emitFile({ type: "asset", fileName: `fonts/${name}`, source: readFont(name) });
    },
    transformIndexHtml(html) {
      const canonical = `  <link rel="canonical" href="${base}/" />\n`;
      return html.replaceAll(PLACEHOLDER, base).replace("</head>", `${canonical}</head>`);
    },
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type === "asset" && file.fileName === "site.css") {
          const source = typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source);
          file.source = source.replace(/url\((["']?)\/fonts\//g, "url($1./fonts/");
        }
      }
    },
  };
}

export default defineConfig(({ command }) => {
  const base = command === "build" ? siteUrl() : PLACEHOLDER;
  return {
    root: "site",
    base: "./",
    publicDir: "public",
    plugins: [sitePlugin(base)],
    oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
    build: {
      outDir: "../dist-site",
      emptyOutDir: true,
      modulePreload: { polyfill: false },
      rolldownOptions: {
        // The fonts are emitted by the plugin, so the stylesheet's address for them stays as written.
        external: /^\/fonts\//,
        input: { site: "index.html" },
        output: {
          // The demo is one script: it has no server to fetch a screen from later.
          codeSplitting: false,
          entryFileNames: "assets/site-[hash].js",
          chunkFileNames: "assets/[name]-[hash].js",
          assetFileNames: (asset) =>
            asset.names.some((n) => n.endsWith(".css")) ? "site.css" : "assets/[name]-[hash][extname]",
        },
      },
    },
  };
});
