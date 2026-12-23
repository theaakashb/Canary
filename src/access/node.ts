// The network gate under Node and Docker. The client is the socket address.
// Unset `ALLOWED_CLIENTS` lets in loopback and private ranges only.

import { lookup } from "node:dns/promises";
import { isPublicStatusRequest, isPushPath, refusalResponse, type Refusal } from "./gate.ts";
import { contains, formatAddress, parseAddress } from "./ip.ts";
import {
  HostnameCache,
  LOOPBACK_NETWORKS,
  PRIVATE_NETWORKS,
  listMatches,
  parseClientList,
  type ClientList,
  type Lookup,
} from "./rules.ts";

/** Headers a proxy sets or uses to pass on the client address. */
const FORWARDING_HEADERS = [
  "cf-connecting-ip",
  "x-forwarded-for",
  "forwarded",
  "x-real-ip",
  "via",
  "x-forwarded-proto",
  "x-forwarded-host",
];

const DEFAULT_LIST: ClientList = {
  everyone: false,
  networks: PRIVATE_NETWORKS,
  hostnames: [],
  invalid: [],
};

/** Resolves like the operating system does (hosts file, Docker's DNS), with a time limit. */
export function createSystemLookup(
  resolve: (hostname: string) => Promise<readonly { address: string }[]> = (hostname) =>
    lookup(hostname, { all: true }),
  timeoutMs = 3000,
): Lookup {
  return async (hostname) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("DNS lookup timed out")), timeoutMs);
    });
    try {
      const found = await Promise.race([resolve(hostname), timeout]);
      return { addresses: found.map((entry) => entry.address), complete: true };
    } finally {
      clearTimeout(timer);
    }
  };
}

export const systemLookup: Lookup = createSystemLookup();

export interface NodeGatePolicy {
  /** `ALLOWED_CLIENTS`; `undefined` means loopback and private ranges. */
  readonly allowed: ClientList | undefined;
  /** `TRUSTED_PROXIES`; `undefined` means no proxy is trusted. */
  readonly trustedProxies: ClientList | undefined;
  readonly hostnames: HostnameCache;
  /**
   * Whether public status paths may pass the gate. Called only for the exact
   * public-status paths with GET. Fails closed when it throws or is omitted.
   */
  readonly publicStatusVisible?: () => Promise<boolean>;
}

export function nodeGatePolicy(
  env: { ALLOWED_CLIENTS?: string; TRUSTED_PROXIES?: string } = process.env,
  // Node shares one pending lookup between concurrent requests: the system
  // lookup settles on its own timeout, not with the request that started it,
  // so a burst on a cold cache cannot queue lookups behind each other.
  hostnames: HostnameCache = new HostnameCache(systemLookup, { sharePending: true }),
): NodeGatePolicy {
  const allowed = parseClientList(env.ALLOWED_CLIENTS);
  const trustedProxies = parseClientList(env.TRUSTED_PROXIES, { allowEveryone: false });
  for (const [name, list] of [
    ["ALLOWED_CLIENTS", allowed],
    ["TRUSTED_PROXIES", trustedProxies],
  ] as const) {
    if (list && list.invalid.length > 0) {
      console.warn(`${name}: ignoring invalid entries: ${list.invalid.join(", ")}`);
    }
  }
  return { allowed, trustedProxies, hostnames };
}

/**
 * Decides a request. `socketAddress` is the TCP peer.
 *
 * - Without forwarding headers the client is the socket address. Loopback is
 *   allowed so the container health check passes, unless `TRUSTED_PROXIES` is
 *   set at all: then only the exact path `/api/health` is exempt, because a
 *   local proxy that sends no forwarding header would otherwise pass every
 *   visitor off as local, and a proxy list that names only the other loopback
 *   address or a name that fails to resolve must not open loopback either.
 * - With forwarding headers the sender must be in `TRUSTED_PROXIES`, and the
 *   client is the rightmost `X-Forwarded-For` entry, the one that proxy added.
 *   Otherwise anyone coming through a tunnel would look like a LAN client.
 */
export async function checkNodeRequest(
  request: Request,
  socketAddress: string | undefined,
  policy: NodeGatePolicy,
): Promise<Refusal | null> {
  const { pathname } = new URL(request.url);
  if (isPushPath(pathname)) return null;
  if (isPublicStatusRequest(request) && policy.publicStatusVisible !== undefined) {
    let visible: boolean;
    try {
      visible = (await policy.publicStatusVisible()) === true;
    } catch {
      visible = false;
    }
    if (visible) return null;
  }
  if (policy.allowed?.everyone) return null;
  const peer = socketAddress === undefined ? null : parseAddress(socketAddress);
  if (!peer) return { kind: "unknown-address" };
  const peerText = formatAddress(peer);
  const forwarded = FORWARDING_HEADERS.some((name) => request.headers.has(name));
  const fromTrustedProxy = async (): Promise<boolean> =>
    policy.trustedProxies !== undefined &&
    listMatches(policy.trustedProxies, peer, policy.hostnames, { hostnameV6Prefix: 128 });

  let client = peer;
  if (!forwarded) {
    const loopback = LOOPBACK_NETWORKS.some((net) => contains(net, peer));
    if (loopback) {
      if (policy.trustedProxies === undefined || pathname === "/api/health") return null;
      // With TRUSTED_PROXIES set, a loopback request with no forwarding
      // header could come from a local proxy that drops it.
      return { kind: "no-forwarded-address", address: peerText };
    }
    // A trusted proxy that sends no client address would make every visitor
    // look like the proxy's own (private) address.
    if (await fromTrustedProxy()) return { kind: "no-forwarded-address", address: peerText };
  } else {
    if (!(await fromTrustedProxy())) return { kind: "untrusted-proxy", address: peerText };
    const chain = request.headers.get("x-forwarded-for")?.split(",") ?? [];
    const last = chain.at(-1);
    const forwardedFor = last === undefined ? null : parseAddress(last);
    if (!forwardedFor) return { kind: "no-forwarded-address", address: peerText };
    client = forwardedFor;
  }

  const list = policy.allowed ?? DEFAULT_LIST;
  const allowed = await listMatches(list, client, policy.hostnames, { hostnameV6Prefix: 64 });
  return allowed ? null : { kind: "not-allowed", address: formatAddress(client) };
}

type NodeEnv = { incoming?: { socket?: { remoteAddress?: string } } } | undefined;

/**
 * Wraps a fetch handler for `@hono/node-server` so every request passes the
 * gate first. The policy is read from the environment once, at startup.
 */
export function withNodeGate<E extends NodeEnv, R>(
  fetch: (request: Request, env: E) => R | Promise<R>,
  policy: NodeGatePolicy = nodeGatePolicy(),
): (request: Request, env: E) => Promise<R | Response> {
  return async (request, env) => {
    const refusal = await checkNodeRequest(request, env?.incoming?.socket?.remoteAddress, policy);
    return refusal ? refusalResponse(refusal) : fetch(request, env);
  };
}
