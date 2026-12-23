import { defineConfig, mergeConfig } from "vite";
import { clientBuild } from "./vite.client.ts";

export default defineConfig(
  mergeConfig(clientBuild(), {
    build: {
      outDir: "dist/client",
      emptyOutDir: true,
    },
  }),
);
