import { join } from "node:path";
import { defineConfig, mergeConfig } from "vite";
import { precompress } from "./src/static-files.ts";
import { clientBuild } from "./vite.client.ts";

export default defineConfig(
  mergeConfig(clientBuild(), {
    // After every file is written, those copied from public/ included.
    plugins: [{ name: "canary-precompress", apply: "build", closeBundle: () => precompress(join(import.meta.dirname, "dist/client")) }],
    build: {
      outDir: "dist/client",
      emptyOutDir: true,
    },
  }),
);
