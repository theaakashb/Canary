// Keyword checks for pull monitors: an exact, case-sensitive text that must
// appear in the response body.
//
// The body is read as a stream and scanning stops at the first match. At most
// KEYWORD_BODY_LIMIT_BYTES decoded bytes are read, so an endless or huge body
// costs bounded CPU: measured in local workerd, scanning the full 64 KB limit
// with no match took about 56 us CPU per check (87 us in 4 KB chunks), so 40
// checks at the full limit take about 2.2 to 3.5 ms, inside the 10 ms CPU
// budget of a Workers Free scheduled run. See docs/SPEC.md.
//
// The body is decoded as UTF-8 with streaming TextDecoder, as `fetch().text()`
// does: a multi-byte character split across two chunks is decoded whole, and
// invalid bytes become U+FFFD. Other charsets are not transcoded (Workers'
// TextDecoder supports UTF-8 only); their ASCII text matches as usual.

/** Longest keyword accepted, in Unicode characters (code points). */
export const KEYWORD_MAX_LENGTH = 200;

/**
 * Bytes of decoded body read at most when looking for a keyword: 64 KB.
 * Chosen from measured local workerd CPU time, not guessed: 40 checks at
 * this limit take about 2.2 to 3.5 ms CPU, inside Workers Free's 10 ms per
 * scheduled run; 128 KB would take most of the budget by itself.
 */
export const KEYWORD_BODY_LIMIT_BYTES = 64 * 1024;

/** `64 KB` for messages: the limit is a whole number of kilobytes. */
export const KEYWORD_BODY_LIMIT_LABEL = `${KEYWORD_BODY_LIMIT_BYTES / 1024} KB`;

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
  limitBytes: number = KEYWORD_BODY_LIMIT_BYTES,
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
