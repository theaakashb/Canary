import { copiedRoutesGone, checkMonitor, type CheckTools } from "./tick.ts";
import { tunnelAlive } from "./http-check.ts";
import { readSchedulerContext } from "./last-run.ts";
import type { DbAdapter } from "../db/types.ts";
import { commitOperations, pullCheckKey, type MonitorRecord } from "../state/engine.ts";
import { HOME_ROUTES_SEEN_KEY } from "../sync/state.ts";

/**
 * Check one pull monitor now instead of at its next tick. The check is the
 * tick's own, and its result goes through the state engine like any other:
 * it counts towards `failures_for_down` and an alert it causes is stored for
 * the next tick to send. No lease is needed: of this check and a tick's at the
 * same time the later one decides, and two failures count as one. Nothing is
 * stored when `signal` aborts or when a home route cannot tell; only a tick
 * says "no data".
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
  const { result, needsTunnel } = await checkMonitor(row, tools, goneRoutes(row.id));
  if (!result) return;
  const probe = tools.homeRoutes?.check;
  if (needsTunnel && !(probe && (await tunnelAlive(probe)))) return;
  if (tools.signal?.aborted) return;
  const { status, message, latencyMs } = result;
  const input = { status, message, latencyMs, at, checkedKey: pullCheckKey(row), previousAt: row.own_at };
  await commitOperations(adapter, [{ monitorId: row.id, operation: { kind: "pull", input } }], { ...context, copyOn: tools.copyOn });
}
