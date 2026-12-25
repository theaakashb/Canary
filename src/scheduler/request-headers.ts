// The login and request headers of a web check. Both are secrets: no message
// here quotes what was typed, not even a header name that is not one, because
// a value is easily pasted into the wrong field. The form shows these messages too.

import { tokenFor } from "../alerts/address.ts";

export type HeaderPair = [name: string, value: string];
type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

export const LOGIN_PART_MAX = 512;
export const MAX_REQUEST_HEADERS = 10;
/** All names and values together. Many servers refuse a request with 8 KB of headers. */
export const MAX_REQUEST_HEADER_BYTES = 4096;

/** Headers that belong to one connection, frame the request, change its method, or that Canary, `fetch` or Cloudflare sets. */
const REFUSED = new Set([
  "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "http2-settings", "expect",
  "host", "content-length", "set-cookie",
  "x-http-method", "x-http-method-override", "x-method-override",
  "user-agent", "accept", "accept-encoding", "range", "cache-control", "pragma",
  "cdn-loop", "forwarded", "via", "x-real-ip", "true-client-ip",
]);
const REFUSED_PREFIX = /^(cf-|proxy-|sec-|x-forwarded-)/;

const fail = (message: string): { ok: false; message: string } => ({ ok: false, message });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `{ username, password }` as the credentials of an `Authorization: Basic` header (UTF-8, RFC 7617), or null to remove it. */
export function parseLogin(input: unknown): Parsed<string | null> {
  if (input === null) return { ok: true, value: null };
  if (!isRecord(input) || Object.keys(input).some((key) => key !== "username" && key !== "password")) {
    return fail("Send username and password.");
  }
  const { username, password } = input;
  if (typeof username !== "string" || typeof password !== "string") return fail("Send username and password.");
  if (username === "" && password === "") return fail("Type a user name or a password.");
  if (username.length > LOGIN_PART_MAX || password.length > LOGIN_PART_MAX) {
    return fail(`Use ${LOGIN_PART_MAX} characters or fewer for the user name and for the password.`);
  }
  // Cs is a lone surrogate, which has no UTF-8 form.
  if (/[\p{Cc}\p{Cs}]/u.test(username + password)) return fail("Remove line breaks and other control characters from the login.");
  if (username.includes(":")) return fail("A user name cannot contain a colon.");
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  return { ok: true, value: btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")) };
}

/** A list of `{ name, value }`. An entry without a value keeps the one in `saved`. */
export function parseRequestHeaders(input: unknown, saved: readonly HeaderPair[]): Parsed<HeaderPair[]> {
  if (input === null) return { ok: true, value: [] };
  if (!Array.isArray(input)) return fail("Send a list of headers, each with a name and a value.");
  if (input.length > MAX_REQUEST_HEADERS) return fail(`Use ${MAX_REQUEST_HEADERS} headers or fewer.`);
  const headers: HeaderPair[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const [index, entry] of (input as unknown[]).entries()) {
    const where = `Header ${index + 1}`;
    if (!isRecord(entry) || typeof entry.name !== "string" || Object.keys(entry).some((key) => key !== "name" && key !== "value")) {
      return fail(`${where} needs a name and a value.`);
    }
    const name = entry.name;
    const key = name.toLowerCase();
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) return fail(`${where}: a name has only letters, digits and dashes, without a colon or spaces.`);
    if (REFUSED.has(key) || REFUSED_PREFIX.test(key)) return fail(`${where}: this header cannot be set. Canary, Cloudflare or the connection decides it.`);
    if (seen.has(key)) return fail(`${where}: this name is in the list twice.`);
    seen.add(key);
    const value = "value" in entry ? entry.value : saved.find(([other]) => other.toLowerCase() === key)?.[1];
    if (typeof value !== "string" || value === "") return fail(`${where}: type its value.`);
    if (!/^[!-~]([ -~]*[!-~])?$/.test(value)) {
      return fail(`${where}: use plain English letters, digits and symbols in the value, without line breaks or spaces around it.`);
    }
    bytes += name.length + value.length;
    headers.push([name, value]);
  }
  if (bytes > MAX_REQUEST_HEADER_BYTES) return fail(`Use ${MAX_REQUEST_HEADER_BYTES} characters or fewer for all headers together.`);
  return { ok: true, value: headers };
}

interface StoredSecrets {
  url: string | null;
  basic_auth: string | null;
  request_headers: string | null;
}

/** The stored headers, if they belong to the address's origin. */
export function savedHeaders(row: Pick<StoredSecrets, "url" | "request_headers">): HeaderPair[] {
  const stored = tokenFor(row.url, row.request_headers ?? null);
  if (stored === null) return [];
  try {
    return JSON.parse(stored) as HeaderPair[];
  } catch {
    return []; // Its message would quote the value.
  }
}

/** What a check adds to a request to the monitor's own origin, and to no other. */
export function requestSecrets(row: StoredSecrets): HeaderPair[] {
  const login = tokenFor(row.url, row.basic_auth ?? null);
  return [...(login === null ? [] : [["Authorization", `Basic ${login}`] as HeaderPair]), ...savedHeaders(row)];
}
