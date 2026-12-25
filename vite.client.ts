// Build settings shared by the Cloudflare and Node builds of the page.
//
// Two pages: the admin page (index.html) and the public status page
// (status.html). The public page passes the network gate at exact paths
// only, so everything it loads has a fixed name under /status/: its script
// status/app.js, the code it shares with the admin page in status/shared.js,
// the one stylesheet status/app.css, and the fonts in status/fonts/. A build
// that gives the public page any other file fails.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin, UserConfig } from "vite";

/** Files the public page may load, as built (and as listed in the gate). */
export const PUBLIC_PAGE_FILES = ["status.html", "status/app.js", "status/shared.js", "status/app.css"];

// The refresh choices are shared with the server; both pages use them, so they go in shared.js too.
const SHARED = /\/src\/(client\/(lib\/(bird|format|prefs)\.ts|styles\/canary\.css)|public-(refresh|history)\.ts)$/;

function publicPageCheck(): Plugin {
  return {
    name: "canary-public-page-check",
    apply: "build",
    generateBundle(_options, bundle) {
      const entry = Object.values(bundle).find((f) => f.type === "chunk" && f.fileName === "status/app.js");
      if (!entry || entry.type !== "chunk") return;
      const loads = [...entry.imports, ...entry.dynamicImports, ...(entry.viteMetadata ? [...entry.viteMetadata.importedCss] : [])];
      const shared = bundle["status/shared.js"];
      if (shared && shared.type === "chunk") {
        loads.push(...shared.imports, ...shared.dynamicImports, ...(shared.viteMetadata ? [...shared.viteMetadata.importedCss] : []));
      }
      const wrong = loads.filter((f) => !PUBLIC_PAGE_FILES.includes(f));
      if (wrong.length) this.error(`The public status page would load ${wrong.join(", ")}, which the network gate does not let through.`);
    },
  };
}

/**
 * The browser bundles carry the MIT notice of the one runtime dependency they
 * include, Preact, as a comment at the top of every chunk that uses it. The
 * minifier would otherwise drop the licence text.
 */
function dependencyNotices(): Plugin {
  return {
    name: "canary-dependency-notices",
    apply: "build",
    generateBundle(_options, bundle) {
      const licence = String(readFileSync(join(import.meta.dirname, "node_modules", "preact", "LICENSE"), "utf8")).trim().split("*/").join("* /");
      const notice = `/*!\n * Preact 11.3.0, MIT License\n *\n${licence.split("\n").map((line: string) => ` * ${line}`.trimEnd()).join("\n")}\n */\n`;
      for (const file of Object.values(bundle)) {
        if (file.type !== "chunk") continue;
        if (Object.keys(file.modules).some((id) => /[\\/]node_modules[\\/]preact[\\/]/.test(id))) file.code = notice + file.code;
      }
    },
  };
}

export function clientBuild(): UserConfig {
  return {
    oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
    plugins: [publicPageCheck(), dependencyNotices()],
    // The page only: the Worker is built by its own environment.
    environments: {
      client: {
        build: {
          // Every browser the page supports preloads modules itself.
          modulePreload: { polyfill: false },
          rolldownOptions: {
            input: { index: "index.html", status: "status.html" },
            output: {
              manualChunks: (id) => (SHARED.test(id) ? "shared" : undefined),
              entryFileNames: (chunk) => (chunk.name === "status" ? "status/app.js" : "assets/[name]-[hash].js"),
              chunkFileNames: (chunk) => (chunk.name === "shared" ? "status/shared.js" : "assets/[name]-[hash].js"),
              assetFileNames: (asset) => (asset.names.some((n) => n.endsWith(".css")) && asset.names.some((n) => /shared|status/.test(n)) ? "status/app.css" : "assets/[name]-[hash][extname]"),
            },
          },
        },
      },
    },
  };
}
