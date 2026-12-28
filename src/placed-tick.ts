// Cloudflare only: a tick in the place the build variable PLACEMENT_REGION
// names. Cloudflare starts `scheduled()` on any quiet machine in the world and
// places only `fetch()` calls to a Worker's default entrypoint. So `scheduled()`
// calls this Worker's own `fetch()` through the service binding SELF.
// https://developers.cloudflare.com/workers/configuration/placement/#scheduled-handlers-cron-triggers

import { checkAdminToken, constantTimeEqual, signTickCall } from "./api/auth.ts";

/** Reserved by RFC 2606, so Cloudflare cannot route a request from the internet to a Worker under this name. */
const TICK_URL = "https://tick.invalid/";
const TICK_HEADER = "Canary-Tick";
/** A signed call is good for this long, in both directions because two machines' clocks differ. */
const MAX_AGE_MS = 60_000;
/** How long the first call may take before the tick runs where it is. */
const READY_TIMEOUT_MS = 5_000;

/** The calls to SELF before a placed tick starts. They count towards its requests. */
export const PLACED_TICK_CALLS = 2;

/** `ready` starts nothing; `run` runs a tick. */
type Step = "ready" | "run";

interface PlacedTickEnv {
  ADMIN_TOKEN?: string;
  SELF?: Fetcher;
}

/** Proves that this Worker answered. SELF can be bound to any Worker in the dashboard, and that one may say 204 too. */
const signAnswer = (payload: string, token: string) => signTickCall(`answer.${payload}`, token);

/** What this Worker asks of itself and the answer to give, or null for every other request, which must then be answered as usual. */
export async function tickStep(request: Request, env: PlacedTickEnv): Promise<{ step: Step; answer: Response } | null> {
  const header = request.headers.get(TICK_HEADER);
  if (header === null || request.url !== TICK_URL) return null;
  const admin = checkAdminToken(env.ADMIN_TOKEN);
  const [, payload, step, at, signature] = /^((ready|run)\.(\d+))\.([\w-]+)$/.exec(header) ?? [];
  if (!admin.ok || payload === undefined || Math.abs(Date.now() - Number(at)) > MAX_AGE_MS) return null;
  if (!(await constantTimeEqual(signature, await signTickCall(payload, admin.token)))) return null;
  return { step: step as Step, answer: new Response(null, { status: 204, headers: { [TICK_HEADER]: await signAnswer(payload, admin.token) } }) };
}

/**
 * One tick, through SELF when it is bound. The first call only asks whether the
 * Worker answers there, so if it fails for any reason, no tick has started and
 * `runHere` runs it. After the second call nobody can tell whether the tick
 * started, so a failure is an error and the next minute's tick goes on.
 */
export async function runPlacedTick(env: PlacedTickEnv, runHere: (callsMade: number) => Promise<void>): Promise<void> {
  const { SELF: self } = env;
  const admin = checkAdminToken(env.ADMIN_TOKEN);
  if (self === undefined) return runHere(0);
  if (!admin.ok) {
    console.warn("The tick runs where Cloudflare started it: PLACEMENT_REGION needs a valid ADMIN_TOKEN.");
    return runHere(0);
  }
  const call = async (step: Step, signal?: AbortSignal): Promise<void> => {
    const payload = `${step}.${Date.now()}`;
    const headers = { [TICK_HEADER]: `${payload}.${await signTickCall(payload, admin.token)}` };
    const response = await self.fetch(TICK_URL, { method: "POST", headers, signal });
    await response.body?.cancel();
    if (response.headers.get(TICK_HEADER) !== (await signAnswer(payload, admin.token))) {
      throw new Error(`SELF did not answer as this Worker (HTTP ${response.status})`);
    }
  };
  try {
    await call("ready", AbortSignal.timeout(READY_TIMEOUT_MS));
  } catch (error) {
    console.warn(`The tick runs where Cloudflare started it: ${error instanceof Error ? error.message : String(error)}`);
    return runHere(1);
  }
  await call("run");
}
