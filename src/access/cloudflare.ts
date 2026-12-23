// The network gate on Cloudflare. The client is `CF-Connecting-IP`, which
// Cloudflare's edge sets. Unset `ALLOWED_CLIENTS` lets nobody in.

import { isPublicStatusRequest, isPushPath, refusalResponse, type Refusal } from "./gate.ts";
import { formatAddress, parseAddress } from "./ip.ts";
import {
  HostnameCache,
  listMatches,
  parseClientList,
  type ClientList,
  type LookupResult,
} from "./rules.ts";

const DOH_URL = "https://cloudflare-dns.com/dns-query";

/** A/AAAA lookup over Cloudflare's DNS-over-HTTPS JSON API, with a time limit. */
export const dohLookup = async (hostname: string, timeoutMs = 3000): Promise<LookupResult> => {
  const ask = async (type: "A" | "AAAA"): Promise<{ records: string[]; ok: boolean }> => {
    try {
      const url = `${DOH_URL}?name=${encodeURIComponent(hostname)}&type=${type}`;
      const response = await fetch(url, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return { records: [], ok: false };
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null) return { records: [], ok: false };
      const { Status, Answer } = body as { Status?: unknown; Answer?: unknown };
      if (Status !== 0) return { records: [], ok: false };
      // A successful reply leaves out Answer when the name has no records of
      // this type: that is an empty result, not a failure.
      if (Answer === undefined) return { records: [], ok: true };
      if (!Array.isArray(Answer)) return { records: [], ok: false };
      const wanted = type === "A" ? 1 : 28;
      const records = Answer.flatMap((record: unknown) => {
        if (typeof record !== "object" || record === null) return [];
        const { type: rrType, data } = record as { type?: unknown; data?: unknown };
        return rrType === wanted && typeof data === "string" ? [data] : [];
      });
      return { records, ok: true };
    } catch {
      return { records: [], ok: false };
    }
  };
  const [a, aaaa] = await Promise.all([ask("A"), ask("AAAA")]);
  return { addresses: [...a.records, ...aaaa.records], complete: a.ok && aaaa.ok };
};

export interface CloudflareGateOptions {
  hostnames?: HostnameCache;
  /**
   * Whether public status paths may pass the gate. Called only for the exact
   * public-status paths with GET. Fails closed when it throws or is omitted.
   */
  publicStatusVisible?: () => Promise<boolean>;
}

async function publicStatusExempt(
  request: Request,
  options: CloudflareGateOptions,
): Promise<boolean> {
  if (!isPublicStatusRequest(request)) return false;
  if (options.publicStatusVisible === undefined) return false;
  try {
    return (await options.publicStatusVisible()) === true;
  } catch {
    return false;
  }
}

let defaultHostnames: HostnameCache | undefined;
let parsed: { raw: string | undefined; list: ClientList | undefined } | undefined;

function clientList(raw: string | undefined): ClientList | undefined {
  if (!parsed || parsed.raw !== raw) {
    const list = parseClientList(raw);
    if (list && list.invalid.length > 0) {
      console.warn(`ALLOWED_CLIENTS: ignoring invalid entries: ${list.invalid.join(", ")}`);
    }
    parsed = { raw, list };
  }
  return parsed.list;
}

/** Returns a 403 response for a refused request, or `null` to let it through. */
export async function cloudflareGate(
  request: Request,
  allowedClients: string | undefined,
  options: CloudflareGateOptions = {},
): Promise<Response | null> {
  const refusal = await checkCloudflareRequest(request, allowedClients, options);
  return refusal ? refusalResponse(refusal) : null;
}

export async function checkCloudflareRequest(
  request: Request,
  allowedClients: string | undefined,
  options: CloudflareGateOptions = {},
): Promise<Refusal | null> {
  if (isPushPath(new URL(request.url).pathname)) return null;
  // Only the exact public paths wait for the visibility check, so every other
  // request starts its hostname lookups without an extra await.
  if (isPublicStatusRequest(request) && (await publicStatusExempt(request, options))) return null;
  const list = clientList(allowedClients);
  if (list?.everyone) return null;
  const header = request.headers.get("CF-Connecting-IP");
  const address = header === null ? null : parseAddress(header);
  if (!address) return { kind: "unknown-address" };
  const shown = formatAddress(address);
  if (!list) return { kind: "not-allowed", address: shown };
  const hostnames = options.hostnames ?? (defaultHostnames ??= new HostnameCache(dohLookup));
  const allowed = await listMatches(list, address, hostnames, { hostnameV6Prefix: 64 });
  return allowed ? null : { kind: "not-allowed", address: shown };
}
