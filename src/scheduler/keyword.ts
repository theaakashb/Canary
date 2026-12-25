// Body checks for pull monitors: an exact, case-sensitive text that must (or,
// inverted, must not) appear in the response body, or a value at a dotted path
// in a JSON body. All share one reader, one byte limit and one budget, called
// "keyword checks" after the first of them.
//
// The body is read as a stream and scanning stops at the first match. The
// scheduler's limits set how many decoded bytes a check reads at most: 64 KB
// on Cloudflare, 1 MB on Docker/Node. The scanner alone is cheap; reading the
// body through fetch dominates the CPU cost. Cloudflare therefore also starts
// at most 4 keyword checks a tick and the API allows at most 4 a minute. Bytes
// alone do not bound that cost: each piece a server sends is a read of its own,
// and JSON costs by its objects, so both are limited too. The figures measured
// locally are in docs/SPEC.md; real CPU time on Cloudflare is unmeasured.
//
// The body is decoded as UTF-8 with streaming TextDecoder, as `fetch().text()`
// does: a multi-byte character split across two chunks is decoded whole, and
// invalid bytes become U+FFFD. Other charsets are not transcoded (Workers'
// TextDecoder supports UTF-8 only); their ASCII text matches as usual.

/** Longest keyword accepted, in Unicode characters (code points). */
export const KEYWORD_MAX_LENGTH = 200;

/**
 * Pieces of a body read at most, for a byte limit: 81 for 64 KB, 1,310 for
 * 1 MB, which leaves room for a page of that size in 1 KB chunks. In workerd a
 * read costs 10 to 25 µs however little it returns, and joining the pieces
 * first saves only part of that, so their number is limited.
 */
export function maxBodyReads(limitBytes: number): number {
  return Math.floor(limitBytes / 800);
}

/**
 * Compressed bytes of a body unpacked at most, for a byte limit: 68 KB for
 * 64 KB, 1,088 KB for 1 MB. Compressed data can unpack to nothing, so the
 * limit on decoded bytes does not bound it. Text never packs to more than its
 * own size plus a little framing, so a page inside that limit always fits.
 */
export function maxCompressedBytes(limitBytes: number): number {
  return limitBytes + limitBytes / 16;
}

export const TOO_MANY_READS = "not checked, the answer came in too many small pieces";
export const COMPRESSED_TOO_LONG = "not checked, the compressed answer is too long";

export const SEVERAL_ENCODINGS = "not checked, the answer is compressed more than once";

/** Whether a `Content-Encoding` names more than one encoding. Docker/Node does not read such a body: the limit on compressed bytes sees only the outer one. */
export function hasSeveralEncodings(header: string | null): boolean {
  return (header ?? "").split(",").filter((part) => !/^\s*(identity)?\s*$/i.test(part)).length > 1;
}

/** Reading the body stopped at a limit. The message is fixed text and becomes the result's. */
export class BodyNotChecked extends Error {}

/**
 * Counts compressed bytes as they arrive (Docker/Node); true once there are
 * too many. A piece counts as 64 bytes at least, so tiny ones run out too.
 */
export function compressedCounter(limitBytes: number): (chunk: Uint8Array) => boolean {
  let left = maxCompressedBytes(limitBytes);
  return (chunk) => (left -= Math.max(chunk.length, 64)) < 0;
}

/** Whether a monitor row reads the body: a keyword or a JSON check. */
export function hasBodyCheck(row: { keyword?: string | null; json_path?: string | null }): boolean {
  return Boolean(row.keyword) || Boolean(row.json_path);
}

/** `64 KB` or `1 MB` for messages: the limit is a whole number of KB or MB. */
export function keywordBodyLimitLabel(limitBytes: number): string {
  if (limitBytes % (1024 * 1024) === 0) return `${limitBytes / (1024 * 1024)} MB`;
  return `${limitBytes / 1024} KB`;
}

export type KeywordScanResult =
  | { found: true }
  /** `unreadable`: the text read so far holds U+FFFD, NUL or ESC $, so it was not all UTF-8 text. */
  | { found: false; reachedLimit: boolean; tooManyReads?: true; unreadable?: true };

/**
 * Stream `body` as decoded UTF-8 text into `onText`, reading at most
 * `limitBytes` decoded bytes in at most `maxBodyReads` pieces. Stops,
 * cancelling the stream, as soon as `onText` returns true or a limit is
 * reached. The caller owns timeout and abort handling; a read that fails (for example because the response was
 * aborted) rejects.
 */
async function readBody(
  body: ReadableStream<Uint8Array> | null,
  limitBytes: number,
  onText: (text: string) => boolean,
): Promise<{ stopped: boolean; reachedLimit: boolean; tooManyReads?: true }> {
  if (body === null) return { stopped: false, reachedLimit: false };
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const maxReads = maxBodyReads(limitBytes);
  let total = 0;
  let reads = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const tail = decoder.decode();
        return { stopped: tail.length > 0 && onText(tail), reachedLimit: false };
      }
      reads += 1;
      if (reads > maxReads) return { stopped: false, reachedLimit: false, tooManyReads: true };
      if (value === undefined || value.length === 0) continue;
      const remaining = limitBytes - total;
      const atLimit = value.length >= remaining;
      const chunk = atLimit ? value.subarray(0, remaining) : value;
      total += chunk.length;
      if (onText(decoder.decode(chunk, { stream: true }))) return { stopped: true, reachedLimit: false };
      if (atLimit || total >= limitBytes) return { stopped: false, reachedLimit: true };
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream is already gone; nothing is left to release.
    }
  }
}

/**
 * Look for the exact, case-sensitive `keyword`, stopping at the first match.
 * Text spanning two chunks still matches: the last `keyword.length - 1` UTF-16
 * code units of each chunk (at least one, for `ESC $`) are carried into the next.
 */
export async function scanBodyForKeyword(
  body: ReadableStream<Uint8Array> | null,
  keyword: string,
  limitBytes: number,
): Promise<KeywordScanResult> {
  const overlap = Math.max(keyword.length - 1, 1);
  let carry = "";
  let unreadable = false;
  const read = await readBody(body, limitBytes, (chunk) => {
    const text = carry + chunk;
    if (text.indexOf(keyword) !== -1) return true;
    // ESC $ switches the 7-bit ISO-2022 encodings away from ASCII.
    unreadable ||= /[\0\uFFFD]/.test(chunk) || text.includes("\x1b$");
    carry = text.slice(-overlap);
    return false;
  });
  if (read.stopped) return { found: true };
  return { found: false, reachedLimit: read.reachedLimit, ...(read.tooManyReads ? { tooManyReads: true } : {}), ...(unreadable ? { unreadable } : {}) };
}

export type JsonCheckResult = "match" | "mismatch" | "missing" | "not_json" | "too_large" | "too_many_reads" | "too_many_parts";

/** Whether `text` holds `char` more than `max` times; stops counting there. */
function holdsMoreThan(text: string, char: string, max: number): boolean {
  let count = 0;
  for (let at = text.indexOf(char); at !== -1; at = text.indexOf(char, at + 1)) {
    if (++count > max) return true;
  }
  return false;
}

/**
 * Why `path` cannot be used, or null. Dotted keys and array indexes only
 * (`data.items.0.state`), so a key that holds a dot cannot be addressed.
 */
export function jsonPathProblem(path: string): string | null {
  if (/[[\]]/.test(path)) return "json_path uses dots for array indexes, such as items.0.name, not brackets";
  if (path.split(".").includes("")) return "json_path must not start or end with a dot or hold two in a row";
  return null;
}

/** The value at `path`, or undefined. Own properties only; arrays take indexes only. */
export function valueAtPath(document: unknown, path: string): unknown {
  let node = document;
  for (const key of path.split(".")) {
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, key)) return undefined;
    if (Array.isArray(node) && !/^(0|[1-9]\d*)$/.test(key)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/**
 * Whether a found value equals the expected text. A string compares exactly
 * and case-sensitively. A number compares by value with an expected JSON
 * number (`1`, `1.0` and `1e0` are equal), `true`, `false` and `null` only
 * with that word. A missing value, an object or an array never matches.
 */
export function jsonValueMatches(found: unknown, expected: string): boolean {
  if (typeof found === "string") return found === expected;
  if (typeof found === "number") {
    // Past this a double stands for several whole numbers, so a neighbour would match.
    if (Math.abs(found) > Number.MAX_SAFE_INTEGER) return false;
    return /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(expected) && Number(expected) === found;
  }
  if (typeof found === "boolean" || found === null) return String(found) === expected;
  return false;
}

/**
 * Read the whole body, parse it as JSON and compare the value at `path`. A
 * body that reaches the limit is never parsed: a cut-off answer proves nothing.
 * On Cloudflare (`limitParts`) nor is one with more than 1,024 `{` or 4,096 `[`
 * for 64 KB, brackets inside strings included: objects that all differ cost far
 * more to parse than the same bytes of text, and lists about a quarter of that.
 */
export async function checkJsonBody(
  body: ReadableStream<Uint8Array> | null,
  path: string,
  expected: string,
  limitBytes: number,
  limitParts = true,
): Promise<JsonCheckResult> {
  const parts: string[] = [];
  const read = await readBody(body, limitBytes, (chunk) => {
    parts.push(chunk);
    return false;
  });
  if (read.reachedLimit) return "too_large";
  if (read.tooManyReads) return "too_many_reads";
  const text = parts.join("");
  if (limitParts && (holdsMoreThan(text, "{", limitBytes / 64) || holdsMoreThan(text, "[", limitBytes / 16))) return "too_many_parts";
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return "not_json";
  }
  const found = valueAtPath(document, path);
  if (found === undefined) return "missing";
  return jsonValueMatches(found, expected) ? "match" : "mismatch";
}
