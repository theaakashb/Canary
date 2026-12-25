// Cloudflare only: the request function for checks. When a check reads the
// body and it arrives as `gzip`, this file unpacks it itself and counts the
// compressed bytes. The runtime would unpack it unseen, and data that unpacks
// to nothing would cost CPU time until the monitor's timeout.

import type { FetchLike, FetchOptions } from "./http-check.ts";
import { BodyNotChecked, COMPRESSED_TOO_LONG, TOO_MANY_READS, maxBodyReads, maxCompressedBytes } from "./keyword.ts";

/**
 * Compressed bytes unpacked at a time. `DecompressionStream` holds all output
 * of one write, about 1,000 times its size at most, so this limits the memory.
 * Smaller reads would count a 1 KB chunk as more than one piece.
 */
const READ_BYTES = 2048;

function gunzip(body: ReadableStream<Uint8Array>, limitBytes: number): ReadableStream<Uint8Array> {
  const packed = body.getReader({ mode: "byob" });
  const unzip = new DecompressionStream("gzip");
  const input = unzip.writable.getWriter();
  const output = unzip.readable.getReader();
  const maxBytes = maxCompressedBytes(limitBytes);
  const maxReads = maxBodyReads(limitBytes);
  let bytes = 0;
  let reads = 0;
  let ended = false;
  let closed = false;
  // One read of the output is always waiting; `ready` says that it has an answer.
  let ready = false;
  let next: ReturnType<typeof output.read>;
  let answered: Promise<void>;
  let incoming: ReturnType<typeof packed.read<Uint8Array>> | undefined;
  const readOutput = (): void => {
    ready = false;
    next = output.read();
    const settled = (): void => {
      ready = true;
    };
    answered = next.then(settled, settled);
  };
  readOutput();
  const stop = async (reason?: unknown): Promise<void> => {
    await Promise.allSettled([packed.cancel(reason), output.cancel(reason), input.abort(reason)]);
  };

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          for (;;) {
            if (ready || closed) {
              const { done, value } = await next.catch(() => {
                throw new TypeError(`Gzip ${closed ? "compressed stream ended prematurely" : "decompression failed"}.`);
              });
              if (done) {
                controller.close();
                return;
              }
              readOutput();
              controller.enqueue(value);
              return;
            }
            if (ended) {
              closed = true;
              input.close().catch(() => undefined); // The waiting read reports it.
              continue;
            }
            // The server may send nothing more for a while, so output of the last write counts as well.
            if (incoming === undefined) {
              incoming = packed.read(new Uint8Array(READ_BYTES));
              incoming.catch(() => undefined);
            }
            const arrived = await Promise.race([incoming, answered]);
            if (!arrived) continue;
            incoming = undefined;
            const { done, value } = arrived;
            if (done) {
              ended = true;
              continue;
            }
            reads += 1;
            bytes += value.length;
            if (reads > maxReads) throw new BodyNotChecked(TOO_MANY_READS);
            if (bytes > maxBytes) throw new BodyNotChecked(COMPRESSED_TOO_LONG);
            await input.write(value).catch(() => {
              throw new TypeError("Gzip decompression failed.");
            });
          }
        } catch (error) {
          await stop(error);
          throw error;
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 },
  );
}

/**
 * `send`, asking for an uncompressed answer when the check reads the body.
 * Cloudflare's network asks HTTPS origins for `gzip, br` all the same, and is
 * reported to unpack the answer before the Worker sees it. What still arrives
 * as `gzip` is unpacked here. `br` fails when read, because a hundred bytes of
 * it can unpack to 64 MB in one write. Any other encoding stays as it came, as
 * the runtime leaves it.
 */
export function countingFetch(send: (input: string, init: RequestInit) => Promise<Response>): FetchLike {
  return async (input: string, init: RequestInit, options?: FetchOptions) => {
    const limitBytes = options?.bodyLimitBytes;
    if (limitBytes === undefined) return send(input, init);
    const headers = new Headers(init.headers);
    headers.set("accept-encoding", "identity");
    const response = await send(input, { ...init, headers, encodeResponseBody: "manual" } as RequestInit);
    const encoding = response.headers.get("content-encoding");
    const packed = response.body;
    if (packed === null || (encoding !== "gzip" && encoding !== "br")) return response;
    const body =
      encoding === "gzip"
        ? gunzip(packed, limitBytes)
        : new ReadableStream<Uint8Array>(
            {
              async pull() {
                await packed.cancel();
                throw new BodyNotChecked("not checked, the answer arrived compressed with brotli");
              },
              cancel: (reason) => packed.cancel(reason),
            },
            { highWaterMark: 0 },
          );
    // `new Response` would refuse a status outside 200 to 599.
    return Object.defineProperty(response, "body", { value: body });
  };
}

export const workerFetch = countingFetch((input, init) => fetch(input, init));
