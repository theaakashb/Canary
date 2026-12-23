import type { FetchLike } from "../scheduler/http-check.ts";
import { checkTarget } from "../scheduler/target.ts";

/** The `msg` of a degraded heartbeat. */
export const DEGRADED_MESSAGE = "alerts cannot be delivered";

/** `requested` says whether a request was made, which uses a subrequest. */
export type HeartbeatOutcome = { ok: true; requested: true } | { ok: false; requested: boolean; error: string };

/**
 * The outbound self-heartbeat: one `GET` to the configured URL, sent only
 * after a tick's write batch succeeded, so an outside service notices when
 * Canary stops or its database refuses writes. No redirects, its own
 * timeout, the same address rules as checks. The URL often holds a token, so
 * it never appears in the outcome.
 *
 * With `degraded` (this Canary cannot deliver its alerts), the URL's `status`
 * query parameter is set to `degraded` and `msg` to a short reason, the push
 * format of Canary and Uptime Kuma, so a Canary that watches this one, such
 * as a backup, treats it as not fully working.
 */
export async function sendHeartbeat(
  url: string,
  options: { fetch: FetchLike; timeoutMs: number; allowPrivateTargets: boolean; signal?: AbortSignal; degraded?: boolean },
): Promise<HeartbeatOutcome> {
  const target = checkTarget(url, options.allowPrivateTargets);
  if (!target.ok) return { ok: false, requested: false, error: `heartbeat URL refused: ${target.reason}` };
  if (options.degraded) {
    target.url.searchParams.set("status", "degraded");
    target.url.searchParams.set("msg", DEGRADED_MESSAGE);
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  const stop = (): void => controller.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    const response = await options.fetch(target.url.href, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
      headers: { "user-agent": "Canary uptime monitor" },
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status <= 299) return { ok: true, requested: true };
    return { ok: false, requested: true, error: `heartbeat answered HTTP ${response.status}` };
  } catch {
    return { ok: false, requested: true, error: timedOut ? `heartbeat timed out after ${options.timeoutMs} ms` : "heartbeat network error" };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
}
