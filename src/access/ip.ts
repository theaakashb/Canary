// IPv4 and IPv6 addresses and networks, without platform APIs, so the same
// code runs in the Worker and under Node.

export interface Address {
  readonly version: 4 | 6;
  readonly bytes: Uint8Array;
}

export interface Network {
  readonly version: 4 | 6;
  readonly bytes: Uint8Array;
  readonly prefix: number;
}

/**
 * Parses an IPv4 or IPv6 address. An IPv4-mapped IPv6 address
 * (`::ffff:192.0.2.1`) becomes the IPv4 address, and an IPv6 zone
 * (`fe80::1%eth0`) is dropped. Returns `null` for anything else.
 */
export function parseAddress(text: string): Address | null {
  const value = text.trim();
  if (value.includes(":")) {
    const bytes = parseV6(value);
    if (!bytes) return null;
    if (isV4Mapped(bytes)) return { version: 4, bytes: bytes.slice(12) };
    return { version: 6, bytes };
  }
  const bytes = parseV4(value);
  return bytes ? { version: 4, bytes } : null;
}

/** Parses `address` or `address/prefix`. A bare address is a single host. */
export function parseNetwork(text: string): Network | null {
  const value = text.trim();
  const slash = value.indexOf("/");
  if (slash === -1) {
    const address = parseAddress(value);
    return address ? hostNetwork(address) : null;
  }
  const prefixText = value.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return null;
  const raw = value.slice(0, slash);
  if (raw.includes("%")) return null;
  const v6 = raw.includes(":");
  const bytes = v6 ? parseV6(raw) : parseV4(raw);
  if (!bytes) return null;
  const prefix = Number(prefixText);
  if (prefix > bytes.length * 8) return null;
  // A mapped range such as ::ffff:10.0.0.0/104 is written as IPv4.
  if (v6 && isV4Mapped(bytes) && prefix >= 96) {
    return network(4, bytes.slice(12), prefix - 96);
  }
  return network(v6 ? 6 : 4, bytes, prefix);
}

export function hostNetwork(address: Address, prefix?: number): Network {
  return network(address.version, address.bytes, prefix ?? address.bytes.length * 8);
}

export function contains(net: Network, address: Address): boolean {
  if (net.version !== address.version) return false;
  const whole = Math.floor(net.prefix / 8);
  for (let i = 0; i < whole; i++) {
    if (net.bytes[i] !== address.bytes[i]) return false;
  }
  const rest = net.prefix % 8;
  if (rest === 0) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return ((address.bytes[whole] ?? 0) & mask) === net.bytes[whole];
}

/** Canonical text: dotted IPv4, or RFC 5952 compressed IPv6. */
export function formatAddress(address: Address): string {
  const b = address.bytes;
  if (address.version === 4) return Array.from(b).join(".");
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((b[i] ?? 0) << 8) | (b[i + 1] ?? 0));
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLength && j - i >= 2) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(":");
  const head = hex.slice(0, bestStart).join(":");
  const tail = hex.slice(bestStart + bestLength).join(":");
  return `${head}::${tail}`;
}

function network(version: 4 | 6, source: Uint8Array, prefix: number): Network {
  const bytes = new Uint8Array(source.length);
  for (let i = 0; i < source.length; i++) {
    const bits = Math.max(0, Math.min(8, prefix - i * 8));
    bytes[i] = (source[i] ?? 0) & ((0xff << (8 - bits)) & 0xff);
  }
  return { version, bytes, prefix };
}

function isV4Mapped(bytes: Uint8Array): boolean {
  for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

function parseV4(text: string): Uint8Array | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i] ?? "";
    // Leading zeros are refused: some parsers read them as octal.
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    bytes[i] = n;
  }
  return bytes;
}

function parseV6(text: string): Uint8Array | null {
  let value = text;
  const zone = value.indexOf("%");
  if (zone !== -1) {
    if (zone === value.length - 1) return null;
    value = value.slice(0, zone);
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups: number[] = [];
  const all = [...head, ...tail];
  for (let i = 0; i < all.length; i++) {
    const part = all[i] ?? "";
    // An embedded IPv4 address can only be the final 32 bits.
    const last = i === all.length - 1 && (halves.length === 1 || tail.length > 0);
    if (last && part.includes(".")) {
      const v4 = parseV4(part);
      if (!v4) return null;
      groups.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  if (halves.length === 2) {
    if (groups.length > 7) return null;
  } else if (groups.length !== 8) {
    return null;
  }
  const headCount = head.reduce((n, part) => n + (part.includes(".") ? 2 : 1), 0);
  const fill = 8 - groups.length;
  const full = [...groups.slice(0, headCount), ...new Array<number>(fill).fill(0), ...groups.slice(headCount)];
  const bytes = new Uint8Array(16);
  full.forEach((g, i) => {
    bytes[i * 2] = g >> 8;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}
