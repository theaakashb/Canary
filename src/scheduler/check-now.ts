import { copiedRoutesGone, checkMonitor, type CheckTools } from "./tick.ts";
import { tunnelAlive, type CheckResult } from "./http-check.ts";
import { readSchedulerContext } from "./last-run.ts";
import type { DbAdapter } from "../db/types.ts";
import { planOperation, writeStatements, type MonitorRecord } from "../state/engine.ts";
import { HOME_ROUTES_SEEN_KEY } from "../sync/state.ts";

/**
 * Check one pull monitor now instead of at its next tick, and say what came
 * back: null when a home route cannot tell. An answer is stored as a tick's is,
 * so it can bring a monitor back up. A failure is stored nowhere: only the
 * tick's checks, which never overlap, count towards `down`.
 */
export async function checkNow(
  adapter: DbAdapter,
  row: MonitorRecord,
  tools: CheckTools & { signal?: AbortSignal; copyOn: boolean },
): Promise<CheckResult | null> {
  const at = Date.now();
  const [context, seen] = await Promise.all([
    readSchedulerContext(adapter),
    adapter.prepare("SELECT value FROM settings WHERE key = ?").bind(HOME_ROUTES_SEEN_KEY).first<{ value: string }>(),
  ]);
  const goneRoutes = await copiedRoutesGone(adapter, tools.homeRoutes, seen?.value);
  const { result, needsTunnel } = await checkMonitor(row, tools, goneRoutes(row.id));
  if (!result) return null;
  const probe = tools.homeRoutes?.check;
  if (needsTunnel && !(probe && (await tunnelAlive(probe)))) return null;
  if (result.status !== "down") {
    // Guarded by the `rev` read before the check: whatever changed the monitor meanwhile wins.
    const plan = planOperation({ ...row }, { kind: "pull", input: { ...result, at } }, { ...context, copyOn: tools.copyOn });
    if (plan.kind === "write") await adapter.batch(writeStatements(adapter, plan.write));
  }
  return result;
}
