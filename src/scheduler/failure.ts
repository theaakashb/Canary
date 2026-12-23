// The plain message stored for a check that failed without a response.
//
// The raw text of `fetch` and `node:https` errors is never stored: it differs
// between the verified and the unverified path (which would show, on the
// public page at `details`, which monitors skip verification), and it carries
// addresses and library details. Each failure maps by error code or class to
// one of a few fixed messages, the same for both paths. Cases one path cannot
// tell apart are merged.

export const FAILURE = {
  dns: "could not resolve the name",
  refused: "connection refused",
  unreachable: "host unreachable",
  closed: "connection closed",
  tls: "TLS error",
  certificate: "certificate error",
  invalidResponse: "invalid HTTP response",
  connectTimeout: "timeout while connecting",
  other: "network error",
} as const;

export type FailureMessage = (typeof FAILURE)[keyof typeof FAILURE];

/** The code the unverified path gives its own connect timeout, which mirrors fetch's. */
export const CONNECT_TIMEOUT_CODE = "CANARY_CONNECT_TIMEOUT";

const BY_CODE = new Map<string, FailureMessage>(Object.entries({
  ENOTFOUND: FAILURE.dns,
  EAI_AGAIN: FAILURE.dns,
  EAI_FAIL: FAILURE.dns,
  EAI_NONAME: FAILURE.dns,
  EAI_NODATA: FAILURE.dns,
  ECONNREFUSED: FAILURE.refused,
  EHOSTUNREACH: FAILURE.unreachable,
  ENETUNREACH: FAILURE.unreachable,
  EHOSTDOWN: FAILURE.unreachable,
  ENETDOWN: FAILURE.unreachable,
  EADDRNOTAVAIL: FAILURE.unreachable,
  // A close without an answer is `other side closed` in fetch and
  // `socket hang up` (ECONNRESET) in node:https; a reset is ECONNRESET in both.
  UND_ERR_SOCKET: FAILURE.closed,
  ECONNRESET: FAILURE.closed,
  EPIPE: FAILURE.closed,
  ECONNABORTED: FAILURE.closed,
  // Plain HTTP on the TLS port: ERR_SSL_WRONG_VERSION_NUMBER in fetch, EPROTO in node:https.
  EPROTO: FAILURE.tls,
  ERR_TLS_CERT_ALTNAME_INVALID: FAILURE.certificate,
  // Malformed answers and oversized headers: undici's errors in fetch, llhttp's HPE_* in node:https.
  UND_ERR_HEADERS_OVERFLOW: FAILURE.invalidResponse,
  UND_ERR_INVALID_ARG: FAILURE.invalidResponse,
  UND_ERR_CONNECT_TIMEOUT: FAILURE.connectTimeout,
  [CONNECT_TIMEOUT_CODE]: FAILURE.connectTimeout,
  ETIMEDOUT: FAILURE.connectTimeout,
}));

const BY_CLASS = new Map<string, FailureMessage>(Object.entries({
  HTTPParserError: FAILURE.invalidResponse,
  HeadersOverflowError: FAILURE.invalidResponse,
  ResponseExceededMaxSizeError: FAILURE.invalidResponse,
  ConnectTimeoutError: FAILURE.connectTimeout,
  SocketError: FAILURE.closed,
}));

/** Certificate verification codes from OpenSSL, as Node reports them. */
const CERTIFICATE_CODES = /^(?:CERT_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|UNABLE_TO_|INVALID_CA$|PATH_LENGTH_EXCEEDED$|INVALID_PURPOSE$|HOSTNAME_MISMATCH$|ERR_TLS_CERT)/;

function classify(error: unknown): FailureMessage | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    const known = BY_CODE.get(code);
    if (known !== undefined) return known;
    if (CERTIFICATE_CODES.test(code)) return FAILURE.certificate;
    if (code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_")) return FAILURE.tls;
    if (code.startsWith("HPE_")) return FAILURE.invalidResponse;
  }
  const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === "string" ? (BY_CLASS.get(name) ?? null) : null;
}

/**
 * The stored message for an error thrown by a check's request. Looks through
 * the error, its causes and, for an AggregateError (several addresses tried),
 * the first error it holds.
 */
export function failureMessage(error: unknown): FailureMessage {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth++) {
    const found = classify(current);
    if (found !== null) return found;
    const inner = current as { cause?: unknown; errors?: unknown };
    current = inner.cause ?? (Array.isArray(inner.errors) ? inner.errors[0] : undefined);
  }
  return FAILURE.other;
}
