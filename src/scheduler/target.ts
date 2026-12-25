import { contains, parseAddress, parseNetwork, type Address, type Network } from "../access/ip.ts";

/**
 * Addresses a Cloudflare Worker must not be pointed at: private, loopback,
 * link-local, shared (CGNAT), unspecified, multicast and reserved ranges.
 */
const REFUSED_NETWORKS: readonly Network[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
].map((cidr) => {
  const net = parseNetwork(cidr);
  if (!net) throw new Error(`bad built-in range ${cidr}`);
  return net;
});

/** Names that only resolve on a local network or the machine itself. */
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".home.arpa", ".intranet", ".corp"];

/** The IPv4 address embedded in NAT64 (64:ff9b::/96) and 6to4 (2002::/16) addresses. */
function embeddedV4(address: Address): Address | null {
  if (address.version !== 6) return null;
  const b = address.bytes;
  const nat64 = b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0);
  if (nat64) return { version: 4, bytes: b.slice(12, 16) };
  if (b[0] === 0x20 && b[1] === 0x02) return { version: 4, bytes: b.slice(2, 6) };
  return null;
}

export function isRefusedAddress(address: Address): boolean {
  if (REFUSED_NETWORKS.some((net) => contains(net, address))) return true;
  const inner = embeddedV4(address);
  return inner !== null && REFUSED_NETWORKS.some((net) => contains(net, inner));
}

/** Whether a URL hostname names this machine or a private network. */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const address = parseAddress(literal);
  if (address) return isRefusedAddress(address);
  if (host === "" || host === "localhost") return true;
  // A single label such as `nas` resolves only through a local search domain.
  if (!host.includes(".")) return true;
  return LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export type TargetCheck = { ok: true; url: URL } | { ok: false; reason: string };

/**
 * Parse a monitor's target URL, which is hostile input: http and https only,
 * no credentials, and, unless `allowPrivate`, no private-network or local
 * host. Cloudflare cannot resolve names without a subrequest, so a public name
 * that resolves to a private address is not caught here.
 */
export function checkTarget(raw: string, allowPrivate: boolean): TargetCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "only http and https URLs are checked" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "URLs with credentials are not checked" };
  }
  if (!allowPrivate && isPrivateHostname(url.hostname)) {
    return { ok: false, reason: "private-network and local hosts cannot be checked from Cloudflare" };
  }
  return { ok: true, url };
}

/** Cloudflare's own addresses (cloudflare.com/ips, read 2026-12-25): a Worker may not open a TCP connection to them. */
const CLOUDFLARE_NETWORKS: readonly Network[] = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
].map((cidr) => {
  const net = parseNetwork(cidr);
  if (!net) throw new Error(`bad built-in range ${cidr}`);
  return net;
});

export function isCloudflareAddress(address: Address): boolean {
  return CLOUDFLARE_NETWORKS.some((net) => contains(net, address));
}

/** `tcp://host:port` from a typed host and port. An IPv6 address may lack its brackets. */
export function portUrl(typed: string, port: number): string {
  const host = typed.trim();
  const bareV6 = /^[0-9a-f:.]*$/i.test(host) && host.split(":").length > 2;
  return `tcp://${bareV6 ? `[${host}]` : host}:${port}`;
}

/** Whether a pull monitor's address asks for a port check (`tcp://host:port`) instead of a web check. */
export function isPortUrl(url: string | null): url is string {
  return url !== null && /^tcp:/i.test(url);
}

export type PortTargetCheck = { ok: true; hostname: string; port: number; url: string } | { ok: false; reason: string };

/**
 * Parse a port check's target, `tcp://host:port`, which is hostile input. The
 * host is read as in a web address, so another spelling of an address, such as
 * `0x7f.1`, is seen for what it is; `url` is the target in its plain spelling.
 * Unless `allowPrivate` (Docker/Node), what a Worker cannot reach is refused:
 * private and local hosts, port 25 and Cloudflare's own addresses.
 */
export function checkPortTarget(raw: string, allowPrivate: boolean): PortTargetCheck {
  const match = /^tcp:\/\/(\[[0-9a-f:.]+\]|[^\s/\\?#@:[\]]+):(\d{1,5})$/i.exec(raw);
  let hostname = "";
  try {
    if (match) hostname = new URL(`http://${match[1]}/`).hostname;
  } catch {
    // Not a host: refused below.
  }
  if (!match || hostname === "") return { ok: false, reason: "a port check needs tcp://host:port" };
  const port = Number(match[2]);
  if (port < 1 || port > 65_535) return { ok: false, reason: "the port must be between 1 and 65535" };
  if (!allowPrivate) {
    if (isPrivateHostname(hostname)) {
      return { ok: false, reason: "private-network and local hosts cannot be checked from Cloudflare" };
    }
    if (port === 25) return { ok: false, reason: "Cloudflare does not allow connections to port 25" };
    const address = parseAddress(hostname.replace(/^\[|\]$/g, ""));
    if (address && isCloudflareAddress(address)) {
      return { ok: false, reason: "Cloudflare does not allow connections to its own addresses" };
    }
  }
  return { ok: true, hostname, port, url: `tcp://${hostname}:${port}` };
}
