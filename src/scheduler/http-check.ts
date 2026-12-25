import type { MonitorRecord, MonitorState } from "../state/engine.ts";
import type { TickLimits } from "./limits.ts";
import { certificateWarning } from "./certificate.ts";
import { FAILURE, failureMessage } from "./failure.ts";
import type { HomeRoutes } from "../home-routes.ts";
import { BodyNotChecked, TOO_MANY_READS, checkJsonBody, hasBodyCheck, keywordBodyLimitLabel, scanBodyForKeyword, type JsonCheckResult } from "./keyword.ts";
import { requestSecrets } from "./request-headers.ts";
import { checkTarget, type TargetCheck } from "./target.ts";

/** Extra choices a check makes of its request function. */
export interface FetchOptions {
  /**
   * The caller will read the response body. `fetch` always returns it;
   * `insecureFetch` otherwise closes the connection at the headers and
   * returns no body, as it always has. True only for monitors with a keyword or JSON check.
   */
  readBody?: boolean;
  /**
   * Set with `readBody`: the decoded bytes the caller reads at most. A
   * compressed body is limited to match (`maxCompressedBytes`) and fails with
   * `BodyNotChecked` beyond that.
   */
  bodyLimitBytes?: number;
  /**
   * Told the end date (ms) of the verified certificate on the connection the
   * request uses. Only `nodeFetch` can: a Worker cannot read a certificate.
   */
  onCertificate?: (validTo: number) => void;
}

export type FetchLike = (input: string, init: RequestInit, options?: FetchOptions) => Promise<Response>;

export interface CheckResult {
  status: MonitorState;
  message: string;
  latencyMs: number | null;
}

export interface CheckOutcome {
  /** Null when there is no result to record: the tick stopped, or see `unclear`. */
  result: CheckResult | null;
  /** Why a home route gave no result; the monitor shows it. */
  unclear?: string;
  /** The result counts only if the tunnel to the home works (`tunnelAlive`). */
  needsTunnel?: boolean;
  /** Outbound requests made, redirect hops included. */
  subrequests: number;
}

/** Shown while home routes give no result. Never an address: only these fixed texts are stored. */
export const HOME_UNREACHABLE = "Home can't be reached right now";
export const ROUTE_UNCLEAR = "The route to this device gives no clear answer";
export const ROUTE_GONE = "This Canary has no route to this device";

/** Every message of a check at home that nothing watches right now. */
export const HOME_NO_RESULT: ReadonlySet<string> = new Set([HOME_UNREACHABLE, ROUTE_UNCLEAR, ROUTE_GONE]);

const TUNNEL_CHECK_TIMEOUT_MS = 2_000;

/** The errors a VPC binding throws when a live device refused the connection. */
const REFUSED = /ProxyError: connection_refused$/;

/**
 * What an error from a VPC binding says. `unreachable` is a device that is off
 * or a tunnel that is down: both give the same text, so the tunnel check
 * decides. Workers VPC is a beta: a text not known here is never a verdict.
 */
function routeFailure(error: unknown): { message: string; needsTunnel: boolean } | null {
  const text = String(error);
  if (REFUSED.test(text)) return { message: FAILURE.refused, needsTunnel: false };
  if (/^(\w+: )*TLS handshake failed\b/.test(text)) return { message: FAILURE.tls, needsTunnel: false };
  if (/\bdestination_unavailable\b/.test(text)) return { message: FAILURE.unreachable, needsTunnel: true };
  if (/\bconnection_(read_)?timeout\b/.test(text)) return { message: FAILURE.connectTimeout, needsTunnel: true };
  // Documented as the service's own fault, never seen here: they count only with a live tunnel.
  if (/\bconnection_terminated\b/.test(text)) return { message: FAILURE.closed, needsTunnel: true };
  if (/\btls_(certificate|protocol)_error\b/.test(text)) return { message: FAILURE.tls, needsTunnel: true };
  if (/\bhttp_(protocol_error|response_incomplete)\b/.test(text)) return { message: FAILURE.invalidResponse, needsTunnel: true };
  return null;
}

/**
 * Whether the tunnel works, asked through a route to a port on the tunnel's
 * own machine where nothing listens. Only a refused connection proves it.
 */
export async function tunnelAlive(check: FetchLike): Promise<boolean> {
  try {
    const response = await check("http://127.0.0.1/", {
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(TUNNEL_CHECK_TIMEOUT_MS),
    });
    await discardBody(response);
    return false;
  } catch (error) {
    return REFUSED.test(String(error));
  }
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

const JSON_FAILURES: Record<Exclude<JsonCheckResult, "match" | "too_large">, string> = {
  mismatch: "JSON value does not match",
  missing: "JSON value not found",
  not_json: "answer is not JSON",
  too_many_reads: TOO_MANY_READS,
  too_many_parts: "JSON not checked, the answer holds too many objects or lists",
};

/** Why the body fails the monitor's check, or null. Never quotes the body, the text, the path or a value. */
async function bodyFailure(row: MonitorRecord, body: Response["body"], limits: TickLimits): Promise<string | null> {
  const limitBytes = limits.keywordBodyLimitBytes;
  const within = `the first ${keywordBodyLimitLabel(limitBytes)}`;
  if (row.json_path) {
    const result = await checkJsonBody(body, row.json_path, row.json_value ?? "", limitBytes, limits.limitJsonParts);
    if (result === "match") return null;
    return result === "too_large" ? `JSON not checked, the answer is longer than ${within}` : JSON_FAILURES[result];
  }
  const scan = await scanBodyForKeyword(body, row.keyword!, limitBytes);
  if (!scan.found && scan.tooManyReads) return TOO_MANY_READS;
  if (row.keyword_inverted) {
    if (scan.found) return "keyword found";
    // Text in another charset or an encoding nobody decoded is not reported as clean either.
    if (scan.unreadable) return "the page could not be read as UTF-8 text";
    // The rest was never seen, so it is not reported as clean.
    return scan.reachedLimit ? `only ${within} could be checked for the keyword` : null;
  }
  if (scan.found) return null;
  return scan.reachedLimit ? `keyword not found in ${within}` : "keyword not found";
}

/** Discard a response body without reading it into memory. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The connection is already gone; nothing is buffered either way.
  }
}


/** The runtime's own error text, cut to a bounded length, without the texts in `hide`. */
export function errorText(error: unknown, hide: readonly string[] = []): string {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
  let text = error instanceof Error ? `${error.message}${cause}` : String(error);
  for (const secret of hide) text = text.replaceAll(secret, "[hidden]");
  return text.length > ERROR_MESSAGE_LIMIT ? `${text.slice(0, ERROR_MESSAGE_LIMIT)}…` : text;
}

/**
 * Run one HTTP(S) check. The timeout starts here, when the check itself
 * starts, and covers every redirect hop. Redirects are followed only when the
 * monitor enables them, at most `limits.maxRedirects` hops, each target
 * checked again. The latency is the time to the final response's headers.
 * Without a keyword or JSON check the body is never read; with one it is read as
 * a stream only when the status is the expected one, at most `limits.keywordBodyLimitBytes`
 * decoded bytes (64 KB on Cloudflare, 1 MB on Docker/Node) in a limited number
 * of pieces (`maxBodyReads`). A missing keyword,
 * a found one when inverted, a JSON value that differs, or a body cut off
 * before it could be judged is `down`, with a message that never quotes the
 * body. An unexpected status, a
 * timeout or a network error is `down`; a success slower than the monitor's
 * threshold is `degraded`. The timeout covers the body read too. Aborting
 * `signal` (the tick stopping) drops the check without a result.
 *
 * A monitor with `ignore_tls` sends each `https:` hop to its own host (the
 * hostname in its URL) through `insecureFetch`, which skips certificate
 * verification; every other hop, including a redirect to another host, goes
 * through `fetch` and is verified. Without `insecureFetch` (Cloudflare) such a
 * monitor is `down` without a request.
 *
 * On an `https:` monitor that verifies certificates, a success whose
 * certificate has 14 days or less left is `degraded`, where the request
 * function can read the date (Docker/Node). With redirects, the certificate
 * that ends first counts.
 *
 * The monitor's login and request headers go only to the origin of its own URL.
 * The first redirect to another scheme, host or port ends that for the rest of
 * the check, also if a later hop leads back: the other site chose that address.
 *
 * A hop whose exact origin has a home route goes through that route and
 * nothing else; every other hop follows the public rules. A copied monitor
 * makes no request to an origin in `goneRoutes`, one that had a route before:
 * by its name it would pass the public rules.
 */
export async function runHttpCheck(
  row: MonitorRecord,
  limits: TickLimits,
  options: { fetch: FetchLike; insecureFetch?: FetchLike; homeRoutes?: HomeRoutes; goneRoutes?: ReadonlySet<string>; signal?: AbortSignal; now?: () => number },
): Promise<CheckOutcome> {
  const now = options.now ?? Date.now;
  let subrequests = 0;
  const fail = (message: string, latencyMs: number | null = null): CheckOutcome => ({
    result: { status: "down", message, latencyMs },
    subrequests,
  });

  const unclear = (reason: string): CheckOutcome => ({ result: null, unclear: reason, subrequests });
  const routes = options.homeRoutes?.routes;
  const check = (url: string): TargetCheck => {
    const any = checkTarget(url, true);
    return any.ok && routes?.has(any.url.origin) ? any : checkTarget(url, limits.allowPrivateTargets);
  };

  const routeGone = (url: string): boolean => {
    const any = checkTarget(url, true);
    return Boolean(row.copied_from) && any.ok && options.goneRoutes?.has(any.url.origin) === true;
  };

  if (row.url === null) return fail("no URL configured");
  if (routeGone(row.url)) return unclear(ROUTE_GONE);
  const target = check(row.url);
  if (!target.ok) {
    // The main Canary copied it here because it had a route; the next copy takes it away.
    if (row.copied_from && checkTarget(row.url, true).ok) return unclear(ROUTE_GONE);
    return fail(`target refused: ${target.reason}`);
  }
  let method = row.method.toUpperCase();
  if (!CHECKED_METHODS.has(method)) return fail(`method ${row.method} is not supported; use GET or HEAD`);
  const ignoreTls = Boolean(row.ignore_tls);
  const bodyCheck = hasBodyCheck(row);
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
  let route: FetchLike | null | undefined;
  let viaHome = false;
  // A dead tunnel can also look like a slow answer.
  const timeout = (): CheckOutcome => ({ ...fail(`timeout after ${timeoutMs} ms`), ...(viaHome ? { needsTunnel: true } : {}) });
  const ownHost = target.url.hostname;
  const secrets = requestSecrets(row);
  let own = secrets;
  let validTo = Number.POSITIVE_INFINITY;
  const onCertificate = (end: number): void => {
    validTo = Math.min(validTo, end);
  };
  const sendOptions: FetchOptions = {
    ...(bodyCheck ? { readBody: true, bodyLimitBytes: limits.keywordBodyLimitBytes } : {}),
    ...(target.url.protocol === "https:" && !ignoreTls ? { onCertificate } : {}),
  };
  try {
    for (let hops = 0; ; hops++) {
      route = routes?.get(url.origin);
      if (route === null) return unclear(ROUTE_UNCLEAR);
      viaHome ||= route !== undefined;
      subrequests += 1;
      const unverified = ignoreTls && url.protocol === "https:" && url.hostname === ownHost;
      const send = route ?? (unverified && options.insecureFetch !== undefined ? options.insecureFetch : options.fetch);
      const response = await send(
        url.href,
        {
          method,
          redirect: "manual",
          // Never answered from Cloudflare's cache: a cached 200 would hide a dead target.
          cache: "no-store",
          signal: controller.signal,
          headers: { "user-agent": "Canary uptime monitor", accept: "*/*", ...Object.fromEntries(own) },
        },
        sendOptions,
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
        if (routeGone(next.href)) return unclear(ROUTE_GONE);
        const checked = check(next.href);
        if (!checked.ok) return fail(`redirect refused: ${checked.reason}`, latencyMs);
        if (checked.url.origin !== url.origin) own = [];
        url = checked.url;
        if (response.status === 303) method = "GET";
        continue;
      }
      if (!isExpected(response.status, row.expected_status)) {
        await discardBody(response);
        return fail(`HTTP ${response.status}, expected ${expectedText(row.expected_status)}`, latencyMs);
      }
      if (!bodyCheck) {
        await discardBody(response);
      } else {
        const failure = await bodyFailure(row, response.body, limits).catch((error: unknown) => {
          if (error instanceof BodyNotChecked) return error.message;
          throw error;
        });
        if (timedOut) return timeout();
        if (options.signal?.aborted) return { result: null, subrequests };
        if (failure !== null) return fail(`HTTP ${response.status}, ${failure}`, latencyMs);
      }
      const slow = row.latency_threshold_ms !== null && latencyMs > row.latency_threshold_ms;
      const answer = `HTTP ${response.status}${slow ? ` in ${latencyMs} ms, over ${row.latency_threshold_ms} ms` : ""}`;
      const warning = certificateWarning(validTo, now());
      return {
        result: {
          status: slow || warning !== null ? "degraded" : "up",
          message: warning === null ? answer : `${answer}, ${warning}`,
          latencyMs,
        },
        subrequests,
      };
    }
  } catch (error) {
    if (timedOut) return timeout();
    if (options.signal?.aborted) return { result: null, subrequests };
    if (route) {
      const failure = routeFailure(error);
      if (failure === null) return unclear(ROUTE_UNCLEAR);
      return { ...fail(failure.message), ...(failure.needsTunnel ? { needsTunnel: true } : {}) };
    }
    // Where an unverified path exists (Docker/Node), the two paths word the
    // same failure differently, so common failures get a fixed message (see
    // failure.ts). Elsewhere (Cloudflare) there is no path to hide, and the
    // runtime's text names the cause.
    if (options.insecureFetch === undefined) return fail(`network error: ${errorText(error, secrets.map(([, value]) => value))}`);
    return fail(failureMessage(error));
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onStop);
  }
}
