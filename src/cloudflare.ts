import { cloudflareGate } from "./access/cloudflare.ts";
import { isPublicStatusPagePath, publicStatusPageNotFound } from "./access/gate.ts";
import { isPublicStatusVisible } from "./api/visibility.ts";
import { app } from "./app.ts";
import { CLOUDFLARE_ALERT_LIMITS } from "./alerts/limits.ts";
import { runScheduledTick } from "./alerts/run.ts";
import { CLOUDFLARE_LIMITS, CLOUDFLARE_SUBREQUESTS } from "./scheduler/limits.ts";

/**
 * Optional settings are not declared in `cloudflare.config.ts`, because
 * `cf deploy` refuses to deploy while a declared secret is missing. A secret
 * set on the Worker is still bound, and kept across deploys.
 */
type OptionalEnv = { HEARTBEAT_URL?: string };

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
    await runScheduledTick(env.DB, {
      limits: CLOUDFLARE_LIMITS,
      alertLimits: CLOUDFLARE_ALERT_LIMITS,
      subrequestLimit: CLOUDFLARE_SUBREQUESTS,
      heartbeatUrl: (env as OptionalEnv).HEARTBEAT_URL,
    });
  },
} satisfies ExportedHandler<Env>;
