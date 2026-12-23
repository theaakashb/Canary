import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, mergeConfig } from "vite";
import { clientBuild } from "./vite.client.ts";

export default defineConfig(mergeConfig(clientBuild(), { plugins: [cloudflare()] }));
