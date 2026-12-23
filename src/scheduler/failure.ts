// The message stored on Docker/Node for a check that failed without a
// response.
//
// There, `fetch` (verified) and `node:https` (unverified, `ignore_tls`) word
// the same failure differently, which on the public page at `details` would
// show which monitors skip verification. So the common failures map, by error
// code or class, to one fixed message used by both paths. Anything else keeps
// its error code, or a short code-like cause such as `bad port`, so the admin
// still sees the cause; never an address. Cloudflare has no unverified path
// and stores the runtime's own text (see http-check.ts).

export const FAILURE = {
  dns: "could not resolve the name",
  refused: "connection refused",
  unreachable: "host unreachable",
  closed: "connection closed",
  tls: "TLS error",
  certificate: "certificate error",
  invalidResponse: "invalid HTTP response",
  connectTimeout: "timeout while connecting",
  proxyAuth: "HTTP 407",
  other: "network error",
} as const;

type Failure = (typeof FAILURE)[keyof typeof FAILURE];

/** The code the unverified path gives its own connect timeout, which mirrors fetch's. */
export const CONNECT_TIMEOUT_CODE = "CANARY_CONNECT_TIMEOUT";

const BY_CODE = new Map<string, Failure>(Object.entries({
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
  // Malformed answers and oversized headers: undici's errors in fetch, llhttp's HPE_* in node:https.
  UND_ERR_HEADERS_OVERFLOW: FAILURE.invalidResponse,
  UND_ERR_RES_CONTENT_LENGTH_MISMATCH: FAILURE.invalidResponse,
  UND_ERR_CONNECT_TIMEOUT: FAILURE.connectTimeout,
  [CONNECT_TIMEOUT_CODE]: FAILURE.connectTimeout,
  ETIMEDOUT: FAILURE.connectTimeout,
}));

const BY_CLASS = new Map<string, Failure>(Object.entries({
  HTTPParserError: FAILURE.invalidResponse,
  HeadersOverflowError: FAILURE.invalidResponse,
  ResponseExceededMaxSizeError: FAILURE.invalidResponse,
  ConnectTimeoutError: FAILURE.connectTimeout,
  SocketError: FAILURE.closed,
}));

/**
 * Certificate verification failures. Node names them after OpenSSL's X509
 * verify results (its table in crypto_common.cc), with `UNSPECIFIED` for
 * every result it has no name for, such as a key or digest that is too weak.
 * The errors carry nothing else that marks them as verification failures, so
 * the whole table is matched, plus the hostname check's own code.
 */
const CERTIFICATE_CODES =
  /^(?:UNABLE_TO_\w+|CERT_\w+|CRL_\w+|ERROR_IN_\w+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|INVALID_CA|PATH_LENGTH_EXCEEDED|INVALID_PURPOSE|HOSTNAME_MISMATCH|UNSPECIFIED|ERR_TLS_CERT_ALTNAME_INVALID)$/;

/** Which of several failures (one per address tried) tells the admin most. */
const USEFULNESS: readonly Failure[] = [
  FAILURE.certificate,
  FAILURE.tls,
  FAILURE.invalidResponse,
  FAILURE.closed,
  FAILURE.refused,
  FAILURE.connectTimeout,
  FAILURE.unreachable,
  FAILURE.dns,
];

function codeOf(error: object): string | null {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : null;
}

function classify(error: object): Failure | null {
  const code = codeOf(error);
  if (code !== null) {
    const known = BY_CODE.get(code);
    if (known !== undefined) return known;
    if (CERTIFICATE_CODES.test(code)) return FAILURE.certificate;
    if (code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_")) return FAILURE.tls;
    if (code.startsWith("HPE_")) return FAILURE.invalidResponse;
  }
  const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === "string" ? (BY_CLASS.get(name) ?? null) : null;
}

/** The error and its causes, outermost first. */
function chain(error: unknown): object[] {
  const errors: object[] = [];
  let current = error;
  while (errors.length < 6 && typeof current === "object" && current !== null) {
    errors.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return errors;
}

/**
 * The message for one failure. A certificate failure names its verification
 * result, such as `certificate error (CERT_HAS_EXPIRED)`: only a verified
 * request can fail this way, so there is no other path to read the same, and
 * a code never holds an address.
 */
function messageOf(error: object, failure: Failure): string {
  const code = codeOf(error);
  return failure === FAILURE.certificate && code !== null ? `${failure} (${code})` : failure;
}

/**
 * fetch's error for a 407 (it fails when no proxy is configured), which the
 * unverified path copies: `fetch failed` with a bare `Error` that has no
 * message and no code as its cause. With `redirect: "manual"`, as every
 * check sends, fetch gives no other failure this shape.
 */
function isProxyAuthRequired(errors: object[]): boolean {
  const [outer, cause] = errors;
  return (
    errors.length === 2 &&
    outer instanceof TypeError &&
    outer.message === "fetch failed" &&
    cause instanceof Error &&
    cause.constructor === Error &&
    cause.message === "" &&
    codeOf(cause) === null
  );
}

/** The stored message for an error thrown by a check's request on Docker/Node. */
export function failureMessage(error: unknown): string {
  const errors = chain(error);
  if (isProxyAuthRequired(errors)) return FAILURE.proxyAuth;
  for (const current of errors) {
    // Several addresses tried for one name: the most useful of their failures.
    // Read these first: Node gives the AggregateError the code of the first.
    const inner = (current as { errors?: unknown }).errors;
    if (Array.isArray(inner)) {
      const items = inner.filter((item: unknown): item is object => typeof item === "object" && item !== null);
      const found = items.map((item) => classify(item));
      const best = USEFULNESS.find((failure) => found.includes(failure));
      if (best !== undefined) return messageOf(items[found.indexOf(best)] as object, best);
    }
    const found = classify(current);
    if (found !== null) return messageOf(current, found);
  }
  // Unknown: name the innermost code, or a short cause with no address in it.
  for (const current of [...errors].reverse()) {
    const code = codeOf(current);
    if (code !== null) return `${FAILURE.other} (${code})`;
  }
  const innermost = errors[errors.length - 1];
  const text = innermost instanceof Error ? innermost.message.trim() : "";
  if (/^[A-Za-z][A-Za-z ]{0,39}$/.test(text) && text !== "fetch failed") return `${FAILURE.other} (${text})`;
  const name = innermost instanceof Error ? innermost.constructor.name : typeof error;
  return `${FAILURE.other} (${name})`;
}
