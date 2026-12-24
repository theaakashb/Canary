// The public page as its own static-assets Worker: no Worker script, no
// bindings. It does not touch the app's Worker or its cloudflare.config.ts.
//
// Build and deploy from the repository root:
//   SITE_URL=https://example.com npm run build:site
//   cd site && npx cf deploy ../dist-site

import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "canary-site",
    compatibilityDate: "2026-12-22",
    assets: {
      // The demo's route is in the hash; an old path link such as /settings
      // still opens the page instead of a 404.
      notFoundHandling: "single-page-application",
    },
  },
});
