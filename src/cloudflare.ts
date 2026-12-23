import { cloudflareGate } from "./access/cloudflare.ts";
import { app } from "./app.ts";
import { CLOUDFLARE_LIMITS } from "./scheduler/limits.ts";
import { runTick } from "./scheduler/tick.ts";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const refused = await cloudflareGate(request, env.ALLOWED_CLIENTS);
    if (refused) return refused;
    const { pathname } = new URL(request.url);
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return app.fetch(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(_controller, env): Promise<void> {
    await runTick(env.DB, { limits: CLOUDFLARE_LIMITS });
  },
} satisfies ExportedHandler<Env>;
