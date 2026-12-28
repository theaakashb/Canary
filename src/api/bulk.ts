// One action on several monitors. Each follows the rules of the single-monitor
// action. A monitor the action cannot change is left as it is and listed in
// `refused`; the others are changed.

import type { DbAdapter } from "../db/types.ts";
import { commitOperations, readMonitors, type EngineContext, type MonitorRecord, type OperationRequest } from "../state/engine.ts";
import { activeMaintenanceByMonitor, maintenancePause, readMaintenanceWindows } from "../state/maintenance.ts";
import { clearSentStateForRevStatement } from "../alerts/status.ts";
import { CLOUDFLARE_MAX_BULK_DELETE, MAX_BULK_IDS } from "../budget.ts";
import { checkCheckBudget, type TargetLimits } from "./limits.ts";
import { hideFromPublicSnapshotStatement } from "./public-snapshot.ts";
import {
  canonicalGroupName,
  deleteMonitorRows,
  MAIL_FIELDS,
  parseGroup,
  parseUpdateBody,
  storedBudgetMonitor,
  type ParseResult,
} from "./monitors.ts";

export const MAX_PAUSE_SECONDS = 31_536_000;

const ALERT_FIELDS = [
  "notify_type",
  "notify_ntfy_token",
  "notify_webhook_url",
  "notify_telegram_bot_token",
  "notify_telegram_chat_id",
  "notify_telegram_thread_id",
  "notify_telegram_silent",
  "remind_hours",
] as const;
/** What an alerts change may write: the request's fields, and the service `notify_type` is stored with. */
const ALERT_COLUMNS = [...ALERT_FIELDS, "notify_service"] as const;
/** Fields stored in another one's column: the tokens where the ntfy one is, the email settings as one address. */
const STORED_AS: Record<string, (typeof ALERT_FIELDS)[number]> = {
  notify_gotify_token: "notify_ntfy_token",
  notify_email_password: "notify_ntfy_token",
  ...Object.fromEntries(MAIL_FIELDS.map((field) => [field, "notify_webhook_url"])),
};

export type BulkRequest = { ids: string[] } & (
  | { action: "pause"; durationSeconds: number | null }
  | { action: "resume" }
  | { action: "group"; group: string | null }
  | { action: "public"; show: boolean }
  | { action: "alerts"; alerts: Record<string, unknown> }
  | { action: "delete" }
);

export interface Refusal {
  id: string;
  /** Null when no monitor has this id. */
  name: string | null;
  message: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isPauseDuration(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_PAUSE_SECONDS;
}

export function parseBulkBody(body: unknown, target: TargetLimits["target"]): ParseResult<BulkRequest> {
  const fail = (message: string) => ({ ok: false as const, message });
  if (!isRecord(body)) return fail("request body must be a JSON object");
  const { action, ids } = body;
  const extra = { pause: "duration_seconds", resume: null, group: "group", public: "on_public_page", alerts: "alerts", delete: null };
  if (typeof action !== "string" || !Object.hasOwn(extra, action)) {
    return fail("action must be 'pause', 'resume', 'group', 'public', 'alerts' or 'delete'");
  }
  const own = extra[action as keyof typeof extra];
  const unknown = Object.keys(body).find((key) => key !== "action" && key !== "ids" && key !== own);
  if (unknown !== undefined) return fail(`unknown field: ${unknown}`);
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_BULK_IDS) {
    return fail(`ids must be a list of 1 to ${MAX_BULK_IDS} monitor ids`);
  }
  if (!ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 64)) {
    return fail("every id must be a monitor id");
  }
  const unique = [...new Set(ids as string[])];
  if (action === "delete" && target === "cloudflare" && unique.length > CLOUDFLARE_MAX_BULK_DELETE) {
    return fail(
      `On Cloudflare, delete at most ${CLOUDFLARE_MAX_BULK_DELETE} monitors at once: their history counts against the daily D1 write quota, and checks stop saving when it runs out.`,
    );
  }
  if (action === "pause") {
    const duration = body.duration_seconds ?? null;
    if (duration !== null && !isPauseDuration(duration)) {
      return fail(`duration_seconds must be an integer between 1 and ${MAX_PAUSE_SECONDS}`);
    }
    return { ok: true, value: { action, ids: unique, durationSeconds: duration } };
  }
  if (action === "group") {
    if (!Object.hasOwn(body, "group")) return fail("group is required; null removes it");
    const group = parseGroup(body.group);
    return group.ok ? { ok: true, value: { action, ids: unique, group: group.value } } : group;
  }
  if (action === "public") {
    if (typeof body.on_public_page !== "boolean") return fail("on_public_page must be a boolean");
    return { ok: true, value: { action, ids: unique, show: body.on_public_page } };
  }
  if (action === "alerts") {
    const alerts = body.alerts;
    if (!isRecord(alerts) || !Object.hasOwn(alerts, "notify_type")) return fail("alerts needs notify_type");
    const other = Object.keys(alerts).find((key) => !Object.hasOwn(STORED_AS, key) && !(ALERT_FIELDS as readonly string[]).includes(key));
    if (other !== undefined) return fail(`unknown field: alerts.${other}`);
    return { ok: true, value: { action, ids: unique, alerts } };
  }
  return { ok: true, value: { action: action as "resume" | "delete", ids: unique } };
}

/** Resume these paused monitors; one under an active maintenance window stays paused for maintenance. */
export async function resumeOperations(db: DbAdapter, rows: readonly MonitorRecord[], now: number): Promise<OperationRequest[]> {
  const active = activeMaintenanceByMonitor(await readMaintenanceWindows(db), rows.map((row) => row.id), now);
  return rows.map((row) => {
    const window = active.get(row.id);
    return {
      monitorId: row.id,
      operation: window ? maintenancePause(window, now, true) : { kind: "set_paused", paused: false, at: now },
    };
  });
}

export async function applyBulk(
  db: DbAdapter,
  request: BulkRequest,
  options: {
    /** Every stored monitor: the budget is over all of them. */
    rows: readonly MonitorRecord[];
    limits: TargetLimits;
    readOnlyCopies: boolean;
    readOnlyMessage: string;
    context: EngineContext;
    now: number;
  },
): Promise<Refusal[]> {
  const { rows, limits, context, now } = options;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const refused: Refusal[] = [];
  const refuse = (row: MonitorRecord, message: string) => refused.push({ id: row.id, name: row.name, message });
  let targets: MonitorRecord[] = [];
  for (const id of request.ids) {
    const row = byId.get(id);
    if (row === undefined) refused.push({ id, name: null, message: "This monitor no longer exists." });
    else if (row.copied_from !== null && options.readOnlyCopies) refuse(row, options.readOnlyMessage);
    else targets.push(row);
  }

  const commit = async (operations: OperationRequest[]) => {
    const outcomes = await commitOperations(db, operations, context);
    outcomes.forEach((outcome, i) => {
      if (outcome.ok) return;
      const id = operations[i].monitorId;
      refuse(
        byId.get(id)!,
        outcome.reason === "conflict" ? "Changed at the same time. Try again." : (outcome.message ?? "This monitor no longer exists."),
      );
    });
  };

  if (request.action === "delete") {
    if (targets.length) await deleteMonitorRows(db, targets.map((row) => row.id));
  } else if (request.action === "pause") {
    const until = request.durationSeconds === null ? null : now + request.durationSeconds * 1000;
    if (until !== null) {
      // As pause-all: a time limit does not turn an open-ended pause into a timed one.
      targets = targets.filter((row) => {
        const openEnded = row.paused !== 0 && row.paused_until === null && row.pause_reason !== "maintenance";
        if (openEnded) refuse(row, "Already paused until resumed, and left that way.");
        return !openEnded;
      });
    }
    await commit(
      targets.map((row) => ({
        monitorId: row.id,
        operation: { kind: "set_paused", paused: true, until, at: now, keepOpenEnded: true },
      })),
    );
  } else if (request.action === "resume") {
    let paused = targets.filter((row) => row.paused !== 0);
    const chosen = new Set(paused.map((row) => row.id));
    const budget = checkCheckBudget(
      rows.map((row) => (chosen.has(row.id) ? { ...storedBudgetMonitor(row), paused: false, paused_until: null } : storedBudgetMonitor(row))),
      limits,
      rows.map(storedBudgetMonitor),
    );
    if (!budget.ok) {
      // Only an open-ended pause takes a new place; all of those stay, so none is picked over another.
      paused = paused.filter((row) => {
        if (row.paused_until !== null) return true;
        refuse(row, budget.message);
        return false;
      });
    }
    if (paused.length) await commit(await resumeOperations(db, paused, now));
  } else if (request.action === "group") {
    if (targets.length) {
      const ids = targets.map((row) => row.id);
      const group = await canonicalGroupName(db, request.group, ids);
      await db
        .prepare("UPDATE monitors SET group_name = ?, rev = ?, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))")
        .bind(group, crypto.randomUUID(), now, JSON.stringify(ids))
        .run();
    }
  } else if (request.action === "public") {
    if (targets.length) {
      await db.batch([
        db
          .prepare("UPDATE monitors SET on_public_page = ?, rev = ?, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))")
          .bind(request.show ? 1 : 0, crypto.randomUUID(), now, JSON.stringify(targets.map((row) => row.id))),
        ...(request.show ? [] : [hideFromPublicSnapshotStatement(db)]),
      ]);
    }
  } else {
    await writeAlerts(db, request.alerts, targets, { limits, now, refuse, refused });
  }
  return refused;
}

/**
 * The one write of bulk alert settings. Each value is worked out for its own
 * row from the request and that row, never from another one, which could copy
 * one monitor's secret onto another; rows that come out alike share a
 * statement. A field the request did not name is written only when the
 * change empties it (an address or token that does not carry over). Guarded by
 * `rev` like a single edit: a row that changed meanwhile is read, checked and
 * written again.
 */
async function writeAlerts(
  db: DbAdapter,
  alerts: Record<string, unknown>,
  targets: readonly MonitorRecord[],
  { limits, now, refuse, refused }: {
    limits: TargetLimits;
    now: number;
    refuse(row: MonitorRecord, message: string): void;
    refused: Refusal[];
  },
): Promise<void> {
  const named = new Set(Object.keys(alerts).map((field) => STORED_AS[field] ?? field));
  let pending = targets;
  for (let attempt = 0; attempt < 3 && pending.length > 0; attempt += 1) {
    const accepted: { row: MonitorRecord; columns: (typeof ALERT_COLUMNS)[number][]; values: unknown[] }[] = [];
    const writes = new Map<string, { columns: string[]; values: unknown[]; rows: [string, string][] }>();
    for (const row of pending) {
      const parsed = parseUpdateBody(alerts, row, limits);
      if (!parsed.ok) {
        refuse(row, parsed.message);
        continue;
      }
      const { config } = parsed.value;
      const off = config.notify_type === null;
      const columns = ALERT_COLUMNS.filter(
        (field) =>
          off ||
          field === "notify_service" ||
          named.has(field) ||
          (config[field] === null && row[field] !== null),
      );
      const values = columns.map((field) => (off ? (field === "notify_telegram_silent" ? 0 : null) : config[field]));
      const key = JSON.stringify([columns, values]);
      const write = writes.get(key) ?? { columns, values, rows: [] };
      write.rows.push([row.id, row.rev]);
      writes.set(key, write);
      accepted.push({ row, columns, values });
    }
    if (accepted.length === 0) return;
    const rev = crypto.randomUUID();
    const updates = [...writes.values()].map(({ columns, values, rows }) =>
      db
        .prepare(
          `UPDATE monitors SET ${columns.map((column) => `${column} = ?`).join(", ")}, rev = ?, updated_at = ?
           WHERE (id, rev) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`,
        )
        .bind(...values, rev, now, JSON.stringify(rows)),
    );
    const off = alerts.notify_type === null;
    const results = await db.batch([...updates, ...(off ? [clearSentStateForRevStatement(db, rev)] : [])]);
    const changed = results.slice(0, updates.length).reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
    if (changed === accepted.length) return;
    const current = await readMonitors(db, accepted.map(({ row }) => row.id));
    pending = accepted.flatMap(({ row, columns, values }) => {
      const next = current.get(row.id);
      if (next === undefined) refused.push({ id: row.id, name: row.name, message: "This monitor no longer exists." });
      if (next === undefined || next.rev === rev) return [];
      // Written, and then a check moved its rev: it has the new settings.
      return columns.every((field, i) => next[field] === values[i]) ? [] : [next];
    });
  }
  for (const row of pending) refuse(row, "Changed at the same time. Try again.");
}
