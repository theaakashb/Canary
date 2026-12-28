import { cloudflareGate } from "./access/cloudflare.ts";
import { isPublicStatusPagePath, publicStatusPageNotFound } from "./access/gate.ts";
import { isPublicStatusVisible } from "./api/visibility.ts";
import { app } from "./app.ts";
import { assetNotFound, isHashedAssetPath, publicPageFile, withPageHeaders } from "./page-headers.ts";
import { homeRoutes } from "./home-routes.ts";
import { PLACED_TICK_CALLS, runPlacedTick, tickStep } from "./placed-tick.ts";
import { CLOUDFLARE_ALERT_LIMITS } from "./alerts/limits.ts";
import { runScheduledTick } from "./alerts/run.ts";
import type { MailConnect } from "./alerts/smtp.ts";
import { workerMail } from "./alerts/worker-mail.ts";
import { CLOUDFLARE_LIMITS, CLOUDFLARE_SUBREQUESTS } from "./scheduler/limits.ts";
import type { CheckTools } from "./scheduler/tick.ts";
import { workerFetch } from "./scheduler/worker-fetch.ts";

/**
 * Optional settings are not declared in `cloudflare.config.ts`, because
 * `cf deploy` refuses to deploy while a declared secret is missing. A secret
 * set on the Worker is still bound, and kept across deploys.
 */
type OptionalEnv = { HEARTBEAT_URL?: string; SYNC_TOKEN?: string; SYNC_URL?: string };

async function checkTools(env: Env) {
  // Loaded here because the tests load this file in Node, which has no such module.
  const { connect } = await import("cloudflare:sockets");
  return { limits: CLOUDFLARE_LIMITS, connect, fetch: workerFetch, homeRoutes: homeRoutes(env) } satisfies CheckTools;
}

function devServer(): boolean {
  return (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;
}

/** For the test alert. Loaded when used, for the reason given in `checkTools`. */
const connectMail: MailConnect = async (address) => {
  const { connect } = await import("cloudflare:sockets");
  return workerMail(connect)(address);
};

/** One tick on this machine. `callsMade` are the requests already used to get here. */
async function runTickHere(env: Env, callsMade: number): Promise<void> {
  const tools = await checkTools(env);
  await runScheduledTick(env.DB, {
    ...tools,
    connectMail: workerMail(tools.connect),
    alertLimits: CLOUDFLARE_ALERT_LIMITS,
    subrequestLimit: CLOUDFLARE_SUBREQUESTS - callsMade,
    heartbeatUrl: (env as OptionalEnv).HEARTBEAT_URL,
    syncToken: (env as OptionalEnv).SYNC_TOKEN ?? "",
    syncUrl: (env as OptionalEnv).SYNC_URL,
  });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const asked = await tickStep(request, env);
    if (asked?.step === "run") await runTickHere(env, PLACED_TICK_CALLS);
    if (asked) return asked.answer;
    const refused = await cloudflareGate(request, env.ALLOWED_CLIENTS, {
      publicStatusVisible: () => isPublicStatusVisible(env.DB),
    });
    if (refused) return refused;
    const { pathname } = new URL(request.url);
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return app.fetch(request, { ...env, CHECK_TOOLS: () => checkTools(env), CONNECT_MAIL: connectMail }, ctx);
    }
    const asset = await env.ASSETS.fetch(request);
    // A hashed file that is missing (or that the asset store answers with the
    // admin page's HTML) is a 404, never a page that could be kept for a year.
    if (isHashedAssetPath(pathname) && asset.status !== 304 && (!asset.ok || /text\/html/i.test(asset.headers.get("Content-Type") ?? ""))) {
      await asset.body?.cancel();
      return assetNotFound();
    }
    // The public page's paths pass the gate: serve only its own files there,
    // never the admin page that unknown paths fall back to. A 304 Not Modified
    // is the asset store's answer to a returning browser and passes like a 200.
    if (isPublicStatusPagePath(pathname)) {
      const { type } = publicPageFile(pathname);
      const usable = asset.status === 304 || (asset.ok && type.test(asset.headers.get("Content-Type") ?? ""));
      if (!usable) {
        await asset.body?.cancel();
        return publicStatusPageNotFound();
      }
    }
    // Under `cf dev` the page comes from Vite's dev server, which injects
    // styles inline; the policy applies to built pages.
    return devServer() ? asset : withPageHeaders(asset, pathname);
  },
  async scheduled(_controller, env): Promise<void> {
    await runPlacedTick(env, (callsMade) => runTickHere(env, callsMade));
  },
} satisfies ExportedHandler<Env>;
