import { contains, hostNetwork, parseAddress, parseNetwork, type Address, type Network } from "./ip.ts";

/** A parsed `ALLOWED_CLIENTS` or `TRUSTED_PROXIES` value. */
export interface ClientList {
  readonly everyone: boolean;
  readonly networks: readonly Network[];
  readonly hostnames: readonly string[];
  /** Entries that are not an address, range, hostname or `*`. They match nothing. */
  readonly invalid: readonly string[];
}

/** Resolves a hostname to its A and AAAA addresses. May throw. */
export type Lookup = (hostname: string) => Promise<LookupResult>;

export interface LookupResult {
  readonly addresses: readonly string[];
  /**
   * False when only some records could be fetched, for example when the A
   * lookup failed and the AAAA lookup succeeded. Such a result is cached only
   * as briefly as a failed one.
   */
  readonly complete: boolean;
}

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * Parses a comma-separated list of IPs, CIDR ranges, hostnames and `*`.
 * Returns `undefined` when the value is unset or blank.
 */
export function parseClientList(
  value: string | undefined,
  options: { allowEveryone?: boolean } = {},
): ClientList | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const allowEveryone = options.allowEveryone ?? true;
  let everyone = false;
  const networks: Network[] = [];
  const hostnames: string[] = [];
  const invalid: string[] = [];
  for (const raw of value.split(",")) {
    const entry = raw.trim();
    if (entry === "") continue;
    if (entry === "*") {
      if (allowEveryone) everyone = true;
      else invalid.push(entry);
      continue;
    }
    const net = parseNetwork(entry);
    if (net) {
      networks.push(net);
      continue;
    }
    const name = entry.toLowerCase().replace(/\.$/, "");
    if (HOSTNAME.test(name) && !/^[\d.]+$/.test(name)) {
      if (!hostnames.includes(name)) hostnames.push(name);
      continue;
    }
    invalid.push(entry);
  }
  return { everyone, networks, hostnames, invalid };
}

/**
 * Resolves hostnames with a short cache. A failed or empty lookup gives no
 * addresses, so that entry lets nobody in until a later lookup succeeds.
 * Sharing a pending lookup is off by default, because on Workers a pending
 * lookup belongs to the request that started it and never settles if that
 * request is cancelled; Node turns it on, where the lookup's own timeout
 * settles it whatever happens to the request. A partly failed lookup is
 * cached as briefly as a failed one, because the missing family may be
 * someone's only address. Because lookups can overlap, a result that
 * finishes late never replaces an entry that has not expired, unless it is a
 * full answer and the entry is not a newer full answer, or the entry has no
 * addresses and the late result has some.
 */
export class HostnameCache {
  readonly #lookup: Lookup;
  readonly #ttlMs: number;
  readonly #failureTtlMs: number;
  readonly #now: () => number;
  readonly #sharePending: boolean;
  readonly #entries = new Map<
    string,
    { expires: number; addresses: Address[]; full: boolean; started: number }
  >();
  readonly #pending = new Map<string, Promise<Address[]>>();

  constructor(
    lookup: Lookup,
    options: {
      ttlMs?: number;
      failureTtlMs?: number;
      now?: () => number;
      /** Share one in-flight lookup between concurrent requests. Node only. */
      sharePending?: boolean;
    } = {},
  ) {
    this.#lookup = lookup;
    this.#ttlMs = options.ttlMs ?? 60_000;
    this.#failureTtlMs = options.failureTtlMs ?? 10_000;
    this.#now = options.now ?? Date.now;
    this.#sharePending = options.sharePending ?? false;
  }

  async addresses(hostname: string): Promise<Address[]> {
    const now = this.#now();
    const cached = this.#entries.get(hostname);
    if (cached && cached.expires > now) return cached.addresses;
    if (this.#sharePending) {
      const existing = this.#pending.get(hostname);
      if (existing) return existing;
      const pending = this.#resolve(hostname);
      this.#pending.set(hostname, pending);
      try {
        return await pending;
      } finally {
        if (this.#pending.get(hostname) === pending) this.#pending.delete(hostname);
      }
    }
    return this.#resolve(hostname);
  }

  async #resolve(hostname: string): Promise<Address[]> {
    const started = this.#now();
    let addresses: Address[] = [];
    let complete = false;
    try {
      const result = await this.#lookup(hostname);
      addresses = result.addresses.map(parseAddress).filter((a): a is Address => a !== null);
      complete = result.complete;
    } catch {
      // A failed lookup matches nothing and is cached briefly.
    }
    const full = complete && addresses.length > 0;
    const now = this.#now();
    const current = this.#entries.get(hostname);
    // Keep an unexpired entry over a full answer from a lookup that started
    // before it, and over a late result that adds no addresses: a failure or
    // partial answer never replaces an entry that already has addresses. A
    // partial answer does replace a failure, which has none, so the records
    // it got are used rather than dropped.
    const keep =
      current !== undefined &&
      current.expires > now &&
      (full
        ? current.full && current.started > started
        : current.addresses.length > 0 || addresses.length === 0);
    if (keep) return current.addresses;
    const ttl = full ? this.#ttlMs : this.#failureTtlMs;
    this.#entries.set(hostname, { expires: now + ttl, addresses, full, started });
    return addresses;
  }
}

/**
 * Whether `address` matches the list. Addresses resolved from a hostname
 * match exactly for IPv4. For IPv6 they match by `hostnameV6Prefix` bits
 * (64 for clients: one AAAA record names one device, and the others at home
 * share its /64; 128 for proxies).
 */
export async function listMatches(
  list: ClientList,
  address: Address,
  hostnames: HostnameCache,
  options: { hostnameV6Prefix: number },
): Promise<boolean> {
  if (list.everyone) return true;
  if (list.networks.some((net) => contains(net, address))) return true;
  if (list.hostnames.length === 0) return false;
  const resolved = await Promise.all(list.hostnames.map((name) => hostnames.addresses(name)));
  return resolved.flat().some((found) =>
    contains(hostNetwork(found, found.version === 6 ? options.hostnameV6Prefix : 32), address),
  );
}

/** Networks a Node or Docker deployment allows when `ALLOWED_CLIENTS` is unset. */
export const PRIVATE_NETWORKS: readonly Network[] = [
  "127.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
].map((cidr) => {
  const net = parseNetwork(cidr);
  if (!net) throw new Error(`bad built-in range ${cidr}`);
  return net;
});

export const LOOPBACK_NETWORKS: readonly Network[] = PRIVATE_NETWORKS.filter(
  (net) => (net.version === 4 && net.bytes[0] === 127) || (net.version === 6 && net.prefix === 128),
);
