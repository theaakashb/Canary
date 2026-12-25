import { parseAddress } from "../access/ip.ts";
import type { MonitorRecord } from "../state/engine.ts";
import { failureMessage } from "./failure.ts";
import { effectiveTimeoutMs, errorText, type CheckOutcome } from "./http-check.ts";
import type { TickLimits } from "./limits.ts";
import { checkPortTarget, isRefusedAddress } from "./target.ts";

/** What a port check needs of a socket. The Workers `connect()` gives one; `nodeConnect` makes one. */
export interface PortSocket {
  /** Resolves when the connection is open, rejects when it cannot be opened. */
  opened: Promise<{ remoteAddress?: string }>;
  closed?: Promise<unknown>;
  close(): Promise<unknown> | void;
}

/** Opens a TCP connection. An IPv6 `hostname` is in brackets, as in a URL. */
export type ConnectLike = (address: { hostname: string; port: number }) => PortSocket;

export interface PortCheckOutcome extends CheckOutcome {
  /** The port stayed silent until the timeout, so on a Worker the connection may still be waiting. */
  silent?: boolean;
}

/** Node's errors carry a code; the Workers runtime has only a text, the same one for a closed port, an unknown name and a refused address. */
function portFailure(error: unknown): string {
  if (typeof (error as { code?: unknown } | null)?.code === "string") return failureMessage(error);
  const text = errorText(error);
  if (text.startsWith("proxy request failed, cannot connect")) {
    return "could not connect: the port is closed, the name does not exist, or Cloudflare does not allow this address";
  }
  return `network error: ${text}`;
}

/**
 * Run one port check: open a TCP connection, time it, close it. Nothing is
 * sent and nothing is read. The latency is the time until the connection is
 * open, name lookup included. The connection is closed on every way out.
 */
export async function runPortCheck(
  row: MonitorRecord,
  limits: TickLimits,
  options: { connect?: ConnectLike; signal?: AbortSignal; now?: () => number },
): Promise<PortCheckOutcome> {
  const now = options.now ?? Date.now;
  let subrequests = 0;
  const fail = (message: string): PortCheckOutcome => ({ result: { status: "down", message, latencyMs: null }, subrequests });

  const target = checkPortTarget(row.url ?? "", limits.allowPrivateTargets);
  if (!target.ok) return fail(`target refused: ${target.reason}`);
  if (options.connect === undefined) return fail("this check is not supported on this target");
  if (options.signal?.aborted) return { result: null, subrequests };

  const timeoutMs = effectiveTimeoutMs(row, limits);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStop = (): void => {};
  const ended = new Promise<"timeout" | "stopped">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    onStop = () => resolve("stopped");
    options.signal?.addEventListener("abort", onStop, { once: true });
  });
  let socket: PortSocket | undefined;
  const started = now();
  try {
    subrequests = 1;
    socket = options.connect({ hostname: target.hostname, port: target.port });
    const first = await Promise.race([socket.opened, ended]);
    const latencyMs = now() - started;
    if (first === "timeout") return { ...fail(`timeout after ${timeoutMs} ms`), silent: true };
    if (first === "stopped") return { result: null, subrequests };
    // The address really connected to, where the runtime tells it (a Worker gives back the name).
    const remote = parseAddress(first.remoteAddress ?? "");
    if (!limits.allowPrivateTargets && remote && isRefusedAddress(remote)) {
      return fail("target refused: the name leads to a private-network or local address");
    }
    const slow = row.latency_threshold_ms !== null && latencyMs > row.latency_threshold_ms;
    return {
      result: {
        status: slow ? "degraded" : "up",
        message: `port open${slow ? ` in ${latencyMs} ms, over ${row.latency_threshold_ms} ms` : ""}`,
        latencyMs,
      },
      subrequests,
    };
  } catch (error) {
    return fail(portFailure(error));
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onStop);
    // Not awaited: a Worker's close() waits until the connection is open or has failed.
    socket?.closed?.catch(() => undefined);
    void Promise.resolve(socket?.close()).catch(() => undefined);
  }
}
