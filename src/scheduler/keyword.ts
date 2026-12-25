// Body checks for pull monitors: an exact, case-sensitive text that must (or,
// inverted, must not) appear in the response body, or a value at a dotted path
// in a JSON body. All share one reader, one byte limit and one budget, called
// "keyword checks" after the first of them.
//
// The body is read as a stream and scanning stops at the first match. The
// scheduler's limits set how many decoded bytes a check reads at most: 64 KB
// on Cloudflare, 1 MB on Docker/Node. The scanner alone is cheap; reading the
// body through fetch dominates the CPU cost. Cloudflare therefore also starts
// at most 4 keyword checks a tick and the API allows at most 4 a minute. The
// figures measured locally are in docs/SPEC.md; real CPU time on Cloudflare is
// unmeasured.
//
// The body is decoded as UTF-8 with streaming TextDecoder, as `fetch().text()`
// does: a multi-byte character split across two chunks is decoded whole, and
// invalid bytes become U+FFFD. Other charsets are not transcoded (Workers'
// TextDecoder supports UTF-8 only); their ASCII text matches as usual.

/** Longest keyword accepted, in Unicode characters (code points). */
export const KEYWORD_MAX_LENGTH = 200;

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
  /** `unreadable`: the text read so far holds U+FFFD or NUL, so it was not all UTF-8 text. */
  | { found: false; reachedLimit: boolean; unreadable?: true };

/**
 * Stream `body` as decoded UTF-8 text into `onText`, reading at most
 * `limitBytes` decoded bytes. Stops, cancelling the stream, as soon as
 * `onText` returns true or the limit is reached. The caller owns timeout and
 * abort handling; a read that fails (for example because the response was
 * aborted) rejects.
 */
async function readBody(
  body: ReadableStream<Uint8Array> | null,
  limitBytes: number,
  onText: (text: string) => boolean,
): Promise<{ stopped: boolean; reachedLimit: boolean }> {
  if (body === null) return { stopped: false, reachedLimit: false };
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const tail = decoder.decode();
        return { stopped: tail.length > 0 && onText(tail), reachedLimit: false };
      }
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
 * code units of each chunk are carried into the next.
 */
export async function scanBodyForKeyword(
  body: ReadableStream<Uint8Array> | null,
  keyword: string,
  limitBytes: number,
): Promise<KeywordScanResult> {
  const overlap = keyword.length - 1;
  let carry = "";
  let unreadable = false;
  const read = await readBody(body, limitBytes, (chunk) => {
    const text = carry + chunk;
    if (text.indexOf(keyword) !== -1) return true;
    unreadable ||= /[\0\uFFFD]/.test(chunk);
    carry = overlap > 0 ? text.slice(-overlap) : "";
    return false;
  });
  if (read.stopped) return { found: true };
  return { found: false, reachedLimit: read.reachedLimit, ...(unreadable ? { unreadable } : {}) };
}

export type JsonCheckResult = "match" | "mismatch" | "missing" | "not_json" | "too_large";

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
 */
export async function checkJsonBody(
  body: ReadableStream<Uint8Array> | null,
  path: string,
  expected: string,
  limitBytes: number,
): Promise<JsonCheckResult> {
  const parts: string[] = [];
  const read = await readBody(body, limitBytes, (chunk) => {
    parts.push(chunk);
    return false;
  });
  if (read.reachedLimit) return "too_large";
  let document: unknown;
  try {
    document = JSON.parse(parts.join(""));
  } catch {
    return "not_json";
  }
  const found = valueAtPath(document, path);
  if (found === undefined) return "missing";
  return jsonValueMatches(found, expected) ? "match" : "mismatch";
}
