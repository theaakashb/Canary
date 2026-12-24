import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "dist-node/", "dist-site/", "node_modules/", ".cloudflare/", ".wrangler/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts", "src/**/*.tsx", "test/**/*.ts", "scripts/**/*.ts", "cloudflare.config.ts", "vite.config.ts", "vite.node.config.ts", "vite.client.ts", "vite.site.config.ts", "site/**/*.ts", "site/**/*.tsx"],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
  {
    files: ["eslint.config.mjs", "site/serve.mjs"],
    languageOptions: {
      globals: globals.node,
    },
  },
);
