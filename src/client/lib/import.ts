// The import page's logic, separate from drawing: duplicates against what
// Canary already has, the plan for the ticked monitors, the one-at-a-time
// runner with retry that never duplicates, and the size guard before reading.

import { ApiError, problemText } from "./problem.ts";
import type { ApiMonitor } from "./types.ts";
import {
  buildCreateRequests,
  KUMA_SHRINK_GUIDANCE,
  MAX_DATABASE_BYTES,
  MAX_JSON_BYTES,
  type CreateMonitorRequest,
  type JoinedPairSummary,
  type KumaPreview,
  type MonitorPreview,
  type PlannedRequest,
} from "../../import/kuma.ts";

const SQLITE_HEADER = [
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
];

/** Bytes needed to tell a SQLite database from a JSON backup. */
export const HEADER_BYTES = SQLITE_HEADER.length;

export function startsWithSqliteHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SQLITE_HEADER.length) return false;
  for (let i = 0; i < SQLITE_HEADER.length; i++) {
    if (bytes[i] !== SQLITE_HEADER[i]) return false;
  }
  return true;
}

function bytesToMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * Check a file's size before reading it into memory. A 500 MB file is refused
 * at once, with how to shrink a copy, instead of freezing the tab while it is
 * read. `sqlite` is known from the first bytes of the file.
 */
export function fileSizeProblem(size: number, sqlite: boolean): string | null {
  if (sqlite && size > MAX_DATABASE_BYTES) {
    return `Database file is ${bytesToMiB(size)}; the import limit is ${bytesToMiB(MAX_DATABASE_BYTES)}. ${KUMA_SHRINK_GUIDANCE}`;
  }
  if (!sqlite && size > MAX_JSON_BYTES) {
    return `Backup file is ${bytesToMiB(size)}; the import limit is ${bytesToMiB(MAX_JSON_BYTES)}.`;
  }
  return null;
}

/** Why a monitor in the file matches one Canary already has, if it does. */
export function duplicateReason(monitor: MonitorPreview, existing: readonly ApiMonitor[]): string | null {
  if (monitor.action !== "create" || monitor.draft === null) return null;
  const name = monitor.draft.name.trim().toLowerCase();
  if (existing.some((m) => m.name.trim().toLowerCase() === name)) {
    return `A monitor named "${monitor.draft.name}" already exists in Canary.`;
  }
  if (monitor.draft.type === "pull" && monitor.draft.url !== undefined) {
    const url = monitor.draft.url.trim();
    if (existing.some((m) => m.type === "pull" && (m.url ?? "").trim() === url)) {
      return "A monitor with this address already exists in Canary.";
    }
  }
  return null;
}

/** Every create monitor that is not a duplicate is ticked when a file is read. */
export function defaultSelection(preview: KumaPreview, existing: readonly ApiMonitor[]): Set<string> {
  return new Set(
    preview.monitors
      .filter((m) => m.action === "create" && duplicateReason(m, existing) === null)
      .map((m) => m.sourceId),
  );
}

/** Suggested pairs that can be joined right now: both halves are ticked. */
export function joinablePairs(preview: KumaPreview, selected: ReadonlySet<string>): Set<string> {
  return new Set(
    preview.pairSuggestions
      .filter((pair) => selected.has(pair.mainSourceId) && selected.has(pair.healthSourceId))
      .map((pair) => pair.id),
  );
}

export interface NotImported {
  sourceId: string;
  name: string;
  reason: string;
}

export interface ImportPlanView {
  requests: PlannedRequest[];
  joinedPairs: JoinedPairSummary[];
  /** Unsupported monitors from the file, with the parser's reason. */
  skipped: NotImported[];
  /** Monitors that could be created but were not chosen or not joined. */
  notSelected: NotImported[];
}

/**
 * Turn the preview, the ticked monitors and the confirmed pair joins into the
 * exact requests to send. A pair is joined only when it was confirmed and both
 * halves are ticked; nothing is ever merged by default.
 */
export function planImport(
  preview: KumaPreview,
  existing: readonly ApiMonitor[],
  selected: ReadonlySet<string>,
  joinedPairs: ReadonlySet<string>,
): ImportPlanView {
  const joinable = joinablePairs(preview, selected);
  const confirmed = [...joinedPairs].filter((id) => joinable.has(id));
  const plan = buildCreateRequests(preview, { joinPairs: confirmed });
  const requests = plan.requests.filter((request) => request.sourceIds.every((id) => selected.has(id)));
  const includedPairs = plan.joinedPairs.filter(
    (pair) => confirmed.includes(pair.id) && selected.has(pair.mainSourceId) && selected.has(pair.healthSourceId),
  );
  const created = new Set(requests.flatMap((request) => request.sourceIds));
  const notSelected: NotImported[] = preview.monitors
    .filter((m) => m.action === "create" && !created.has(m.sourceId))
    .map((m) => ({
      sourceId: m.sourceId,
      name: m.name,
      reason:
        duplicateReason(m, existing) ??
        (selected.has(m.sourceId) ? "Not imported because its suggested pair was not joined." : "Not chosen in the preview."),
    }));
  return { requests, joinedPairs: includedPairs, skipped: plan.skipped, notSelected };
}

export interface ImportOutcome {
  sourceIds: string[];
  name: string;
  status: "pending" | "created" | "failed";
  monitor?: ApiMonitor;
  pausedRequired: boolean;
  paused: boolean;
  pauseError?: string;
  pauseErrorStatus?: number;
  error?: string;
  errorStatus?: number;
  /** Created on the server even though the first attempt reported an error. */
  recovered?: boolean;
}

export interface ImportRun {
  requests: PlannedRequest[];
  outcomes: ImportOutcome[];
  baselineIds: Set<string>;
}

export interface ImportApi {
  create(body: CreateMonitorRequest): Promise<ApiMonitor>;
  pause(id: string): Promise<ApiMonitor>;
  list(): Promise<ApiMonitor[]>;
}

function outcomeName(request: PlannedRequest): string {
  if (request.joinedPair !== null) return request.joinedPair.mainName;
  return request.body.name;
}

export function createImportRun(requests: readonly PlannedRequest[], baseline: readonly ApiMonitor[]): ImportRun {
  return {
    requests: [...requests],
    outcomes: requests.map((request) => ({
      sourceIds: [...request.sourceIds],
      name: outcomeName(request),
      status: "pending",
      pausedRequired: request.paused,
      paused: false,
    })),
    baselineIds: new Set(baseline.map((m) => m.id)),
  };
}

function sameCreatedMonitor(request: CreateMonitorRequest, monitor: ApiMonitor): boolean {
  if (monitor.type !== request.type) return false;
  if (monitor.name.trim() !== request.name.trim()) return false;
  if (request.type === "pull") return (monitor.url ?? "").trim() === (request.url ?? "").trim();
  if (request.push_token !== undefined) return monitor.push_token === request.push_token;
  return true;
}

export function remainingCount(run: ImportRun): number {
  return run.outcomes.filter(
    (outcome, i) => outcome.status !== "created" || (run.requests[i]!.paused && !outcome.paused),
  ).length;
}

export function allImported(run: ImportRun): boolean {
  return remainingCount(run) === 0;
}

function errorStatus(error: unknown): number {
  return error instanceof ApiError ? error.status : 0;
}

async function pauseOutcome(run: ImportRun, index: number, api: ImportApi, onUpdate?: (run: ImportRun) => void): Promise<void> {
  const outcome = run.outcomes[index]!;
  if (outcome.monitor === undefined) return;
  try {
    const paused = await api.pause(outcome.monitor.id);
    outcome.monitor = paused;
    outcome.paused = true;
    outcome.pauseError = undefined;
    outcome.pauseErrorStatus = undefined;
  } catch (error) {
    outcome.paused = false;
    outcome.pauseError = problemText(error);
    outcome.pauseErrorStatus = errorStatus(error);
  }
  onUpdate?.(run);
}

/**
 * Run the pending requests one at a time, in plan order (paused monitors
 * first). On a create failure the run stops and keeps exactly which monitors
 * were and were not created. Calling it again retries only what is left: a
 * monitor already created is never created twice, and a failed request is
 * checked against the monitor list first, in case the server created it and
 * only the answer was lost.
 */
export async function runImport(
  run: ImportRun,
  api: ImportApi,
  onUpdate?: (run: ImportRun) => void,
): Promise<ImportRun> {
  // Before retrying any failed create, find out whether it was created after
  // all. If the list cannot be read, refuse to retry rather than risk a duplicate.
  if (run.outcomes.some((outcome) => outcome.status === "failed")) {
    let current: ApiMonitor[];
    try {
      current = await api.list();
    } catch (error) {
      const text = problemText(error);
      for (const outcome of run.outcomes) {
        if (outcome.status === "failed") outcome.error = `${text} Canary could not check whether it was created, so it was not retried.`;
      }
      onUpdate?.(run);
      return run;
    }
    for (let i = 0; i < run.outcomes.length; i++) {
      const outcome = run.outcomes[i]!;
      const request = run.requests[i]!;
      if (outcome.status !== "failed") continue;
      const match = current.find((m) => !run.baselineIds.has(m.id) && sameCreatedMonitor(request.body, m));
      if (match !== undefined) {
        outcome.status = "created";
        outcome.monitor = match;
        outcome.error = undefined;
        outcome.errorStatus = undefined;
        outcome.recovered = true;
        // It exists now: make sure it is in the baseline so no later check confuses it.
        run.baselineIds.add(match.id);
      }
    }
    onUpdate?.(run);
  }

  for (let i = 0; i < run.outcomes.length; i++) {
    const outcome = run.outcomes[i]!;
    const request = run.requests[i]!;
    if (outcome.status === "created") {
      if (outcome.pausedRequired && !outcome.paused) {
        await pauseOutcome(run, i, api, onUpdate);
        if (outcome.pauseErrorStatus === 401) return run;
      }
      continue;
    }
    try {
      const monitor = await api.create(request.body);
      outcome.status = "created";
      outcome.monitor = monitor;
      outcome.error = undefined;
      outcome.errorStatus = undefined;
      run.baselineIds.add(monitor.id);
      onUpdate?.(run);
    } catch (error) {
      outcome.status = "failed";
      outcome.error = problemText(error);
      outcome.errorStatus = errorStatus(error);
      onUpdate?.(run);
      // Stop at the first create failure: what follows was not tried.
      return run;
    }
    if (outcome.pausedRequired) {
      await pauseOutcome(run, i, api, onUpdate);
      if (outcome.pauseErrorStatus === 401) return run;
    }
  }
  return run;
}
