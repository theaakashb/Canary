import { copiedRoutesGone, checkMonitor, type CheckTools } from "./tick.ts";
import { HOME_UNREACHABLE, tunnelAlive } from "./http-check.ts";
import { readSchedulerContext } from "./last-run.ts";
import type { DbAdapter } from "../db/types.ts";
import { commitOperations, pullCheckKey, type MonitorOperation, type MonitorRecord } from "../state/engine.ts";
import { HOME_ROUTES_SEEN_KEY } from "../sync/state.ts";

/**
 * Check one pull monitor now instead of at its next tick. The check is the
 * tick's own, and its result goes through the state engine like any other:
 * it counts towards `failures_for_down` and an alert it causes is stored for
 * the next tick to send. No lease is needed: of this check and a tick's at the
 * same time only the first to end counts (`pullCheckKey`). Aborting `signal`
 * drops the check without a result.
 */
export async function checkNow(
  adapter: DbAdapter,
  row: MonitorRecord,
  tools: CheckTools & { signal?: AbortSignal; copyOn: boolean },
): Promise<void> {
  const at = Date.now();
  const [context, seen] = await Promise.all([
    readSchedulerContext(adapter),
    adapter.prepare("SELECT value FROM settings WHERE key = ?").bind(HOME_ROUTES_SEEN_KEY).first<{ value: string }>(),
  ]);
  const goneRoutes = await copiedRoutesGone(adapter, tools.homeRoutes, seen?.value);
  const outcome = await checkMonitor(row, tools, goneRoutes(row.id));
  let operation: MonitorOperation | undefined;
  const checkedKey = pullCheckKey(row);
  const noResult = (message: string): MonitorOperation => ({ kind: "no_result", at, message, checkedKey });
  if (outcome.result) {
    const probe = tools.homeRoutes?.check ?? null;
    const { status, message, latencyMs } = outcome.result;
    operation =
      outcome.needsTunnel && !(probe !== null && (await tunnelAlive(probe)))
        ? noResult(HOME_UNREACHABLE)
        : { kind: "pull", input: { status, message, latencyMs, at, checkedKey } };
  } else if (outcome.unclear !== undefined) operation = noResult(outcome.unclear);
  if (operation && !tools.signal?.aborted) await commitOperations(adapter, [{ monitorId: row.id, operation }], { ...context, copyOn: tools.copyOn });
}
