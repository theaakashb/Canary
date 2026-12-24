import type { MonitorRecord, MonitorState } from "../state/engine.ts";
import type { TickLimits } from "./limits.ts";
import { failureMessage } from "./failure.ts";
import { hasKeyword, keywordBodyLimitLabel, scanBodyForKeyword } from "./keyword.ts";
import { checkTarget } from "./target.ts";

/** Extra choices a check makes of its request function. */
export interface FetchOptions {
  /**
   * The caller will read the response body. `fetch` always returns it;
   * `insecureFetch` otherwise closes the connection at the headers and
   * returns no body, as it always has. True only for monitors with a keyword.
   */
  readBody?: boolean;
}

export type FetchLike = (input: string, init: RequestInit, options?: FetchOptions) => Promise<Response>;

export interface CheckResult {
  status: MonitorState;
  message: string;
  latencyMs: number | null;
}

export interface CheckOutcome {
  /** Null when the check was cut short by the tick stopping: no result is recorded. */
  result: CheckResult | null;
  /** Outbound requests made, redirect hops included. */
  subrequests: number;
}

export const CHECKED_METHODS = new Set(["GET", "HEAD"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ERROR_MESSAGE_LIMIT = 200;

export function effectiveTimeoutMs(row: Pick<MonitorRecord, "timeout_ms">, limits: Pick<TickLimits, "maxTimeoutMs">): number {
  const requested = Number.isFinite(row.timeout_ms) && row.timeout_ms > 0 ? row.timeout_ms : limits.maxTimeoutMs;
  return Math.min(requested, limits.maxTimeoutMs);
}

function expectedText(expected: number | null): string {
  return expected === null ? "2xx" : String(expected);
}

function isExpected(status: number, expected: number | null): boolean {
  return expected === null ? status >= 200 && status <= 299 : status === expected;
}

/** Discard a response body without reading it into memory. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The connection is already gone; nothing is buffered either way.
  }
}


/** The runtime's own error text, cut to a bounded length. */
function errorText(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
  const text = error instanceof Error ? `${error.message}${cause}` : String(error);
  return text.length > ERROR_MESSAGE_LIMIT ? `${text.slice(0, ERROR_MESSAGE_LIMIT)}…` : text;
}

/**
 * Run one HTTP(S) check. The timeout starts here, when the check itself
 * starts, and covers every redirect hop. Redirects are followed only when the
 * monitor enables them, at most `limits.maxRedirects` hops, each target
 * checked again. The latency is the time to the final response's headers.
 * Without a keyword the body is never read; with one it is read as a stream
 * only when the status is the expected one, at most `limits.keywordBodyLimitBytes`
 * decoded bytes (64 KB on Cloudflare, 1 MB on Docker/Node), stopping at the
 * first exact, case-sensitive match. A missing keyword is
 * `down`, with a message that never quotes the body. An unexpected status, a
 * timeout or a network error is `down`; a success slower than the monitor's
 * threshold is `degraded`. The timeout covers the body read too. Aborting
 * `signal` (the tick stopping) drops the check without a result.
 *
 * A monitor with `ignore_tls` sends each `https:` hop to its own host (the
 * hostname in its URL) through `insecureFetch`, which skips certificate
 * verification; every other hop, including a redirect to another host, goes
 * through `fetch` and is verified. Without `insecureFetch` (Cloudflare) such a
 * monitor is `down` without a request.
 */
export async function runHttpCheck(
  row: MonitorRecord,
  limits: TickLimits,
  options: { fetch: FetchLike; insecureFetch?: FetchLike; signal?: AbortSignal; now?: () => number },
): Promise<CheckOutcome> {
  const now = options.now ?? Date.now;
  let subrequests = 0;
  const fail = (message: string, latencyMs: number | null = null): CheckOutcome => ({
    result: { status: "down", message, latencyMs },
    subrequests,
  });

  if (row.url === null) return fail("no URL configured");
  const target = checkTarget(row.url, limits.allowPrivateTargets);
  if (!target.ok) return fail(`target refused: ${target.reason}`);
  let method = row.method.toUpperCase();
  if (!CHECKED_METHODS.has(method)) return fail(`method ${row.method} is not supported; use GET or HEAD`);
  const ignoreTls = Boolean(row.ignore_tls);
  const keyword = hasKeyword(row) ? row.keyword! : null;
  if (ignoreTls && options.insecureFetch === undefined) {
    // Neutral on purpose: this message can be public at `details` visibility.
    return fail("this check is not supported on this target");
  }
  if (options.signal?.aborted) return { result: null, subrequests };

  const timeoutMs = effectiveTimeoutMs(row, limits);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onStop = (): void => controller.abort();
  options.signal?.addEventListener("abort", onStop, { once: true });

  const started = now();
  let url = target.url;
  const ownHost = target.url.hostname;
  try {
    for (let hops = 0; ; hops++) {
      subrequests += 1;
      const unverified = ignoreTls && url.protocol === "https:" && url.hostname === ownHost;
      const send = unverified && options.insecureFetch !== undefined ? options.insecureFetch : options.fetch;
      const response = await send(
        url.href,
        {
          method,
          redirect: "manual",
          // Never answered from Cloudflare's cache: a cached 200 would hide a dead target.
          cache: "no-store",
          signal: controller.signal,
          headers: { "user-agent": "Canary uptime monitor", accept: "*/*" },
        },
        keyword === null ? undefined : { readBody: true },
      );
      const latencyMs = now() - started;
      const location = response.headers.get("location");
      if (row.follow_redirects && REDIRECT_STATUSES.has(response.status) && location !== null) {
        await discardBody(response);
        if (hops >= limits.maxRedirects) return fail(`more than ${limits.maxRedirects} redirects`, latencyMs);
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          return fail(`redirect to an invalid URL`, latencyMs);
        }
        const checked = checkTarget(next.href, limits.allowPrivateTargets);
        if (!checked.ok) return fail(`redirect refused: ${checked.reason}`, latencyMs);
        url = checked.url;
        if (response.status === 303) method = "GET";
        continue;
      }
      if (!isExpected(response.status, row.expected_status)) {
        await discardBody(response);
        return fail(`HTTP ${response.status}, expected ${expectedText(row.expected_status)}`, latencyMs);
      }
      if (keyword === null) {
        await discardBody(response);
      } else {
        const scan = await scanBodyForKeyword(response.body, keyword, limits.keywordBodyLimitBytes);
        if (timedOut) return fail(`timeout after ${timeoutMs} ms`);
        if (options.signal?.aborted) return { result: null, subrequests };
        if (!scan.found) {
          const message = scan.reachedLimit
            ? `HTTP ${response.status}, keyword not found in the first ${keywordBodyLimitLabel(limits.keywordBodyLimitBytes)}`
            : `HTTP ${response.status}, keyword not found`;
          return fail(message, latencyMs);
        }
      }
      if (row.latency_threshold_ms !== null && latencyMs > row.latency_threshold_ms) {
        return {
          result: {
            status: "degraded",
            message: `HTTP ${response.status} in ${latencyMs} ms, over ${row.latency_threshold_ms} ms`,
            latencyMs,
          },
          subrequests,
        };
      }
      return { result: { status: "up", message: `HTTP ${response.status}`, latencyMs }, subrequests };
    }
  } catch (error) {
    if (timedOut) return fail(`timeout after ${timeoutMs} ms`);
    if (options.signal?.aborted) return { result: null, subrequests };
    // Where an unverified path exists (Docker/Node), the two paths word the
    // same failure differently, so common failures get a fixed message (see
    // failure.ts). Elsewhere (Cloudflare) there is no path to hide, and the
    // runtime's text names the cause.
    if (options.insecureFetch === undefined) return fail(`network error: ${errorText(error)}`);
    return fail(failureMessage(error));
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onStop);
  }
}
