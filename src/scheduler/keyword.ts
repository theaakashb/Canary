// Keyword checks for pull monitors: an exact, case-sensitive text that must
// appear in the response body.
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

/** Whether a monitor row has a keyword check. */
export function hasKeyword(row: { keyword?: string | null }): boolean {
  return typeof row.keyword === "string" && row.keyword.length > 0;
}

/** `64 KB` or `1 MB` for messages: the limit is a whole number of KB or MB. */
export function keywordBodyLimitLabel(limitBytes: number): string {
  if (limitBytes % (1024 * 1024) === 0) return `${limitBytes / (1024 * 1024)} MB`;
  return `${limitBytes / 1024} KB`;
}

export type KeywordScanResult =
  | { found: true }
  | { found: false; reachedLimit: boolean };

/**
 * Stream `body` looking for the exact, case-sensitive `keyword`. Reads at
 * most `limitBytes` decoded bytes and cancels the stream as soon as it finds
 * a match or reaches the limit. Text spanning two chunks still matches: the
 * last `keyword.length - 1` UTF-16 code units of each chunk are carried into
 * the next. The caller owns timeout and abort handling; a read that fails
 * (for example because the response was aborted) rejects.
 */
export async function scanBodyForKeyword(
  body: ReadableStream<Uint8Array> | null,
  keyword: string,
  limitBytes: number,
): Promise<KeywordScanResult> {
  if (body === null) return { found: false, reachedLimit: false };
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const overlap = keyword.length - 1;
  let carry = "";
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const tail = decoder.decode();
        if (tail.length > 0 && (carry + tail).indexOf(keyword) !== -1) return { found: true };
        return { found: false, reachedLimit: false };
      }
      if (value === undefined || value.length === 0) continue;
      const remaining = limitBytes - total;
      const atLimit = value.length >= remaining;
      const chunk = atLimit ? value.subarray(0, remaining) : value;
      total += chunk.length;
      const text = carry + decoder.decode(chunk, { stream: true });
      if (text.indexOf(keyword) !== -1) return { found: true };
      carry = overlap > 0 ? text.slice(-overlap) : "";
      if (atLimit || total >= limitBytes) return { found: false, reachedLimit: true };
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream is already gone; nothing is left to release.
    }
  }
}
