import { cloudflareGate } from "./access/cloudflare.ts";
import { isPublicStatusPagePath, publicStatusPageNotFound } from "./access/gate.ts";
import { isPublicStatusVisible } from "./api/visibility.ts";
import { app } from "./app.ts";
import { CLOUDFLARE_LIMITS } from "./scheduler/limits.ts";
import { runTick } from "./scheduler/tick.ts";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const refused = await cloudflareGate(request, env.ALLOWED_CLIENTS, {
      publicStatusVisible: () => isPublicStatusVisible(env.DB),
    });
    if (refused) return refused;
    const { pathname } = new URL(request.url);
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return app.fetch(request, env, ctx);
    }
    // The public page is not built yet: never fall back to the admin page here.
    if (isPublicStatusPagePath(pathname)) return publicStatusPageNotFound();
    return env.ASSETS.fetch(request);
  },
  async scheduled(_controller, env): Promise<void> {
    await runTick(env.DB, { limits: CLOUDFLARE_LIMITS });
  },
} satisfies ExportedHandler<Env>;
