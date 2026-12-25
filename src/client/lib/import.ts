// The import page's logic, separate from drawing: duplicates against what
// Canary already has, the plan for the ticked monitors with the API's own
// budget check, and the one-at-a-time runner where a refused monitor does not
// block the rest and a lost answer stays unknown until the list is read again.

import { ApiError, problemText } from "./problem.ts";
import type { ApiMonitor } from "./types.ts";
import {
  budgetRate,
  budgetUsage,
  budgetWeight,
  checkCheckBudget,
  shortBudgetRate,
  type BudgetMonitor,
} from "../../budget.ts";
import { isPortUrl } from "../../scheduler/target.ts";
import {
  buildCreateRequests,
  importLimitsFor,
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

export interface FileMonitorKey {
  sourceId: string;
  name: string;
  type: "pull" | "push";
  url?: string | null;
  pushToken?: string | null;
}

/** The key a file monitor is matched by. */
export function previewKey(monitor: MonitorPreview): FileMonitorKey | null {
  if (monitor.action !== "create" || monitor.draft === null) return null;
  return {
    sourceId: monitor.sourceId,
    name: monitor.draft.name,
    type: monitor.draft.type,
    url: monitor.draft.url ?? null,
    pushToken: monitor.draft.push_token ?? null,
  };
}

export function requestKey(request: PlannedRequest): FileMonitorKey {
  return {
    sourceId: request.sourceIds[0] ?? request.body.name,
    name: request.body.name,
    type: request.body.type,
    url: request.body.url ?? null,
    pushToken: request.body.push_token ?? null,
  };
}

function sameName(file: FileMonitorKey, monitor: ApiMonitor): boolean {
  return monitor.name.trim().toLowerCase() === file.name.trim().toLowerCase();
}

/** The same address (web) or the same kept push token (push); a push monitor without a kept token has none. */
function sameTarget(file: FileMonitorKey, monitor: ApiMonitor): boolean {
  if (file.type === "pull") return (monitor.url ?? "").trim() === (file.url ?? "").trim();
  return file.pushToken !== null && file.pushToken !== undefined && file.pushToken !== "" && monitor.push_token === file.pushToken;
}

/**
 * What "Already in Canary" means, in one place. File monitors are matched
 * against the given Canary monitors one to one: name, type and address (web)
 * or kept push token (push) for all rows first, then exact name and type,
 * then the kept push token, then the same name, then the address. Each Canary
 * monitor is used at most once.
 */
export function matchFileMonitors(
  file: readonly FileMonitorKey[],
  existing: readonly ApiMonitor[],
  excludeIds: ReadonlySet<string> = new Set(),
): Map<string, ApiMonitor> {
  const available = existing.filter((m) => !excludeIds.has(m.id));
  const used = new Set<string>();
  const matches = new Map<string, ApiMonitor>();
  const pass = (fits: (key: FileMonitorKey, monitor: ApiMonitor) => boolean): void => {
    for (const key of file) {
      if (matches.has(key.sourceId)) continue;
      const match = available.find((m) => !used.has(m.id) && fits(key, m));
      if (match !== undefined) {
        used.add(match.id);
        matches.set(key.sourceId, match);
      }
    }
  };
  pass((key, m) => sameName(key, m) && m.type === key.type && sameTarget(key, m));
  pass((key, m) => sameName(key, m) && m.type === key.type);
  pass((key, m) => key.pushToken !== null && key.pushToken !== undefined && key.pushToken !== "" && m.type === "push" && m.push_token === key.pushToken);
  pass((key, m) => sameName(key, m));
  pass((key, m) => key.type === "pull" && m.type === "pull" && (m.url ?? "").trim() === (key.url ?? "").trim());
  return matches;
}

/** Pairs whose main half is in the given match map. */
export function blockedPairsFromMatches(preview: KumaPreview, matches: ReadonlyMap<string, ApiMonitor>): Set<string> {
  const blocked = new Set<string>();
  for (const pair of preview.pairSuggestions) {
    if (matches.has(pair.mainSourceId)) blocked.add(pair.id);
  }
  return blocked;
}

export function duplicateText(key: FileMonitorKey, match: ApiMonitor): string {
  if (match.name.trim().toLowerCase() === key.name.trim().toLowerCase()) {
    return `A monitor named "${key.name}" already exists in Canary.`;
  }
  return "A monitor with this address already exists in Canary.";
}

/** Why a single monitor in the file matches one Canary already has, if it does. */
export function duplicateReason(monitor: MonitorPreview, existing: readonly ApiMonitor[]): string | null {
  const key = previewKey(monitor);
  if (key === null) return null;
  const match = matchFileMonitors([key], existing).get(key.sourceId);
  return match === undefined ? null : duplicateText(key, match);
}

/** Pairs whose main half is already in Canary: the Health half is not ticked and cannot be combined. */
export function pairsWithExistingMain(preview: KumaPreview, existing: readonly ApiMonitor[], excludeIds: ReadonlySet<string> = new Set()): Set<string> {
  const keys = preview.monitors.map(previewKey).filter((k): k is FileMonitorKey => k !== null);
  const matches = matchFileMonitors(keys, existing, excludeIds);
  return blockedPairsFromMatches(preview, matches);
}

/** Every create monitor that is not a duplicate is ticked when a file is read; the Health half of a matched main is not. */
export function defaultSelection(preview: KumaPreview, existing: readonly ApiMonitor[]): Set<string> {
  const keys = preview.monitors.map(previewKey).filter((k): k is FileMonitorKey => k !== null);
  const matches = matchFileMonitors(keys, existing);
  const blocked = pairsWithExistingMain(preview, existing);
  const untick = new Set<string>();
  for (const pair of preview.pairSuggestions) {
    if (blocked.has(pair.id)) untick.add(pair.healthSourceId);
  }
  return new Set(
    preview.monitors
      .filter((m) => m.action === "create" && !matches.has(m.sourceId) && !untick.has(m.sourceId))
      .map((m) => m.sourceId),
  );
}

/** Suggested pairs that can be joined right now: both halves are ticked and the main half is not already in Canary. */
export function joinablePairs(preview: KumaPreview, selected: ReadonlySet<string>, existing: readonly ApiMonitor[] = []): Set<string> {
  const blocked = pairsWithExistingMain(preview, existing);
  return new Set(
    preview.pairSuggestions
      .filter((pair) => !blocked.has(pair.id) && selected.has(pair.mainSourceId) && selected.has(pair.healthSourceId))
      .map((pair) => pair.id),
  );
}

export interface NotImported {
  sourceId: string;
  name: string;
  reason: string;
}

export interface BudgetSummary {
  ok: boolean;
  /** Which limit was exceeded, when it is over. */
  over: "pull" | "total" | "keyword" | null;
  pullUsed: number;
  totalUsed: number;
  keywordUsed: number;
  pullAfter: number;
  totalAfter: number;
  keywordAfter: number;
  pullLimit: number | null;
  totalLimit: number | null;
  keywordLimit: number | null;
  /** Active web monitors in this import that follow redirects. */
  redirecting: number;
  /** The exact rate that went over, formatted for the page. */
  overRateText?: string;
}

export interface ImportPlanView {
  requests: PlannedRequest[];
  joinedPairs: JoinedPairSummary[];
  /** Unsupported monitors from the file, with the parser's reason. */
  skipped: NotImported[];
  /** Monitors that could be created but were not chosen or not joined. */
  notSelected: NotImported[];
  budget: BudgetSummary;
}

export interface PlanOptions {
  /** Ticked web monitors whose redirects should not be followed, to save budget. */
  noRedirect?: ReadonlySet<string>;
  /** Current use from /installation, when the page has it. */
  currentUsage?: { pull?: number; total?: number; keyword?: number };
}

function toBudgetMonitor(monitor: ApiMonitor): BudgetMonitor {
  return {
    type: monitor.type,
    interval_seconds: monitor.interval_seconds,
    paused: monitor.paused,
    paused_until: monitor.paused_until,
    follow_redirects: monitor.follow_redirects,
    keyword: Boolean(monitor.keyword || monitor.json_path),
  };
}

function applyNoRedirect(request: PlannedRequest, preview: KumaPreview, noRedirect: ReadonlySet<string>): PlannedRequest {
  if (request.body.type !== "pull" || request.body.follow_redirects !== true) return request;
  const pullSource = request.sourceIds.find((id) => preview.monitors.find((m) => m.sourceId === id)?.draft?.type === "pull");
  if (pullSource === undefined || !noRedirect.has(pullSource)) return request;
  return { ...request, body: { ...request.body, follow_redirects: false } };
}

/**
 * Turn the preview, the ticked monitors and the confirmed pair joins into the
 * exact requests to send. A pair is joined only when it was confirmed and both
 * halves are ticked; nothing is ever merged by default. Redirects are turned
 * off only where the person chose it. The budget is the API's own check over
 * what is already running plus what this import would create.
 */
export function planImport(
  preview: KumaPreview,
  existing: readonly ApiMonitor[],
  selected: ReadonlySet<string>,
  joinedPairs: ReadonlySet<string>,
  options: PlanOptions = {},
): ImportPlanView {
  const joinable = joinablePairs(preview, selected, existing);
  const confirmed = [...joinedPairs].filter((id) => joinable.has(id));
  const plan = buildCreateRequests(preview, { joinPairs: confirmed });
  const noRedirect = options.noRedirect ?? new Set<string>();
  const requests = plan.requests
    .filter((request) => request.sourceIds.every((id) => selected.has(id)))
    .map((request) => applyNoRedirect(request, preview, noRedirect));
  const includedPairs = plan.joinedPairs.filter(
    (pair) => confirmed.includes(pair.id) && selected.has(pair.mainSourceId) && selected.has(pair.healthSourceId),
  );
  const created = new Set(requests.flatMap((request) => request.sourceIds));
  const previewKeys = preview.monitors.map(previewKey).filter((k): k is FileMonitorKey => k !== null);
  const matches = matchFileMonitors(previewKeys, existing);
  const blocked = pairsWithExistingMain(preview, existing);
  const healthOfBlocked = new Set<string>();
  for (const pair of preview.pairSuggestions) if (blocked.has(pair.id)) healthOfBlocked.add(pair.healthSourceId);
  const notSelected: NotImported[] = preview.monitors
    .filter((m) => m.action === "create" && !created.has(m.sourceId))
    .map((m) => {
      const key = previewKey(m);
      const match = matches.get(m.sourceId);
      const reason =
        match !== undefined && key !== null
          ? duplicateText(key, match)
          : healthOfBlocked.has(m.sourceId)
            ? "Its main monitor is already in Canary."
            : selected.has(m.sourceId)
              ? "Not imported because its suggested pair was not joined."
              : "Not chosen in the preview.";
      return { sourceId: m.sourceId, name: m.name, reason };
    });

  const limits = importLimitsFor(preview.target);
  const existingBudget = existing.map(toBudgetMonitor);
  const candidateBudget: BudgetMonitor[] = requests
    .filter((request) => !request.paused)
    .map((request) => ({
      type: request.body.type,
      interval_seconds: request.body.interval_seconds,
      paused: false,
      follow_redirects: request.body.follow_redirects,
      keyword: request.body.keyword ?? request.body.json_path ?? null,
    }));
  const combined = [...existingBudget, ...candidateBudget];
  const check = checkCheckBudget(combined, limits);
  const exactPull = budgetRate(combined, "pull");
  const exactTotal = budgetRate(combined, "total");
  const exactKeyword = budgetRate(combined, "keyword");
  const used = budgetUsage(existingBudget);
  const over: BudgetSummary["over"] =
    check.ok || limits.maxPullPerMinute === null || limits.maxTotalPerMinute === null
      ? null
      : exactPull.numerator > BigInt(limits.maxPullPerMinute) * exactPull.denominator
        ? "pull"
        : exactTotal.numerator > BigInt(limits.maxTotalPerMinute) * exactTotal.denominator
          ? "total"
          : limits.maxKeywordPerMinute !== null && exactKeyword.numerator > BigInt(limits.maxKeywordPerMinute) * exactKeyword.denominator
            ? "keyword"
            : null;
  const redirecting = requests.filter(
    (request) => !request.paused && request.body.type === "pull" && request.body.follow_redirects === true,
  ).length;
  const budget: BudgetSummary = {
    ok: check.ok,
    over,
    pullUsed: options.currentUsage?.pull ?? used.pull,
    totalUsed: options.currentUsage?.total ?? used.total,
    keywordUsed: options.currentUsage?.keyword ?? used.keyword,
    pullAfter: Number(exactPull.numerator) / Number(exactPull.denominator),
    totalAfter: Number(exactTotal.numerator) / Number(exactTotal.denominator),
    keywordAfter: Number(exactKeyword.numerator) / Number(exactKeyword.denominator),
    pullLimit: limits.maxPullPerMinute,
    totalLimit: limits.maxTotalPerMinute,
    keywordLimit: limits.maxKeywordPerMinute,
    redirecting,
  };
  // Keep the exact rate text for the page's one top warning.
  if (!check.ok) {
    const rate = over === "pull" ? exactPull : over === "keyword" ? exactKeyword : exactTotal;
    budget.overRateText = shortBudgetRate(Number(rate.numerator) / Number(rate.denominator));
  }
  return { requests, joinedPairs: includedPairs, skipped: plan.skipped, notSelected, budget };
}

export type OutcomeStatus = "pending" | "created" | "refused" | "skipped" | "unknown";

export interface ImportOutcome {
  sourceIds: string[];
  name: string;
  status: OutcomeStatus;
  monitor?: ApiMonitor;
  pausedRequired: boolean;
  paused: boolean;
  pauseError?: string;
  pauseErrorStatus?: number;
  /** A plain message for the page. */
  error?: string;
  errorCode?: string;
  errorStatus?: number;
  skipReason?: string;
  /** Created on the server even though the first attempt reported an error. */
  recovered?: boolean;
}

export interface ImportStop {
  kind: "session" | "connection" | "server";
  message: string;
}

export interface ImportRun {
  requests: PlannedRequest[];
  outcomes: ImportOutcome[];
  /** Monitors in Canary before the run started. */
  baselineIds: Set<string>;
  /** Monitors in the list at the last read. */
  seenIds: Set<string>;
  /** Monitors this run created; left out of the "already in Canary" comparison. */
  createdIds: Set<string>;
  /** Rows the person ticked after seeing "Already in Canary": these may be created. */
  allowExisting: Set<string>;
  stop?: ImportStop;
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

export function createImportRun(
  requests: readonly PlannedRequest[],
  baseline: readonly ApiMonitor[],
  allowExisting: ReadonlySet<string> = new Set(),
): ImportRun {
  return {
    requests: requests.map((request) => ({ ...request, body: { ...request.body }, sourceIds: [...request.sourceIds] })),
    outcomes: requests.map((request) => ({
      sourceIds: [...request.sourceIds],
      name: outcomeName(request),
      status: "pending",
      pausedRequired: request.paused,
      paused: false,
    })),
    baselineIds: new Set(baseline.map((m) => m.id)),
    seenIds: new Set(baseline.map((m) => m.id)),
    createdIds: new Set(),
    allowExisting: new Set(allowExisting),
  };
}

export function cloneRun(run: ImportRun): ImportRun {
  return {
    requests: run.requests.map((request) => ({ ...request, body: { ...request.body }, sourceIds: [...request.sourceIds] })),
    outcomes: run.outcomes.map((outcome) => ({ ...outcome, sourceIds: [...outcome.sourceIds] })),
    baselineIds: new Set(run.baselineIds),
    seenIds: new Set(run.seenIds),
    createdIds: new Set(run.createdIds),
    allowExisting: new Set(run.allowExisting),
    stop: run.stop ? { ...run.stop } : undefined,
  };
}

/** An unknown answer finds its own monitor: by kept push token, else name and type among new ids. */
export function matchUnknownMonitor(request: CreateMonitorRequest, candidates: readonly ApiMonitor[]): ApiMonitor | undefined {
  if (request.push_token !== undefined) {
    return candidates.find((m) => m.push_token === request.push_token);
  }
  return candidates.find((m) => m.type === request.type && m.name.trim() === request.name.trim());
}

export function remainingCount(run: ImportRun): number {
  return run.outcomes.filter((outcome) => outcome.status === "pending" || outcome.status === "unknown").length;
}

export function refusedCount(run: ImportRun): number {
  return run.outcomes.filter((outcome) => outcome.status === "refused").length;
}

export function createdCount(run: ImportRun): number {
  return run.outcomes.filter((outcome) => outcome.status === "created").length;
}

export function skippedCount(run: ImportRun): number {
  return run.outcomes.filter((outcome) => outcome.status === "skipped").length;
}

/** Every outcome is terminal (created, refused or skipped) and the run did not stop. */
export function allImported(run: ImportRun): boolean {
  return run.stop === undefined && run.outcomes.every((outcome) => outcome.status === "created" || outcome.status === "refused" || outcome.status === "skipped");
}

export type ImportPhase = "idle" | "running" | "finished" | "finished-refused" | "stopped";

export function importPhase(run: ImportRun | undefined, busy: boolean): ImportPhase {
  if (busy) return "running";
  if (!run) return "idle";
  if (run.stop !== undefined) return "stopped";
  if (run.outcomes.some((outcome) => outcome.status === "pending" || outcome.status === "unknown")) return "stopped";
  if (run.outcomes.some((outcome) => outcome.status === "refused")) return "finished-refused";
  return "finished";
}

export const PHASE_TEXT: Readonly<Record<ImportPhase, string>> = {
  idle: "Ready to import",
  running: "Importing…",
  finished: "Import finished",
  "finished-refused": "Import finished with some refused",
  stopped: "Import stopped",
};

function errorStatus(error: unknown): number {
  return error instanceof ApiError ? error.status : 0;
}

function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.code : "error";
}

function stopFor(error: unknown): ImportStop {
  const status = errorStatus(error);
  if (status === 401) return { kind: "session", message: "Your session ended. Sign in again to continue." };
  if (status === 0) return { kind: "connection", message: "Canary could not be reached. Check the connection and try again." };
  return { kind: "server", message: `Canary had a problem (${status}). Try again in a moment.` };
}

/**
 * Read the monitor list before starting or retrying. A lost answer becomes
 * "created" when the list has the monitor and "pending" when it does not; a
 * monitor another tab created since the file was read is skipped instead of
 * created twice. Returns false and sets `run.stop` when the list cannot be read.
 */
async function prepareRun(run: ImportRun, api: ImportApi): Promise<boolean> {
  let current: ApiMonitor[];
  try {
    current = await api.list();
  } catch (error) {
    run.stop = stopFor(error);
    return false;
  }
  // Unknown answers find their own monitor first: by kept push token, else by
  // name and type among monitors new since the last list read.
  const newSinceLast = current.filter((m) => !run.seenIds.has(m.id) && !run.createdIds.has(m.id));
  for (let i = 0; i < run.outcomes.length; i++) {
    const outcome = run.outcomes[i]!;
    if (outcome.status !== "unknown") continue;
    const request = run.requests[i]!;
    const match = matchUnknownMonitor(request.body, newSinceLast);
    if (match !== undefined) {
      newSinceLast.splice(newSinceLast.indexOf(match), 1);
      outcome.status = "created";
      outcome.monitor = match;
      outcome.error = undefined;
      outcome.errorCode = undefined;
      outcome.errorStatus = undefined;
      outcome.recovered = true;
      run.createdIds.add(match.id);
    } else {
      outcome.status = "pending";
      outcome.error = undefined;
      outcome.errorCode = undefined;
      outcome.errorStatus = undefined;
    }
  }
  // Then match the remaining file monitors against monitors this run did not
  // create, one Canary monitor at most once.
  const waiting: number[] = [];
  for (let i = 0; i < run.outcomes.length; i++) {
    const status = run.outcomes[i]!.status;
    if (status === "pending" || status === "refused") waiting.push(i);
  }
  const keys = waiting.map((i) => requestKey(run.requests[i]!));
  const exclude = new Set([...run.baselineIds, ...run.createdIds]);
  const matches = matchFileMonitors(keys, current, exclude);
  for (const i of waiting) {
    const outcome = run.outcomes[i]!;
    const request = run.requests[i]!;
    const key = requestKey(request);
    const allowed = run.allowExisting.has(request.sourceIds[0] ?? "");
    if (matches.has(key.sourceId) && !allowed) {
      outcome.status = "skipped";
      outcome.skipReason = "Already in Canary: another tab or import created it.";
      outcome.error = undefined;
      outcome.errorCode = undefined;
      outcome.errorStatus = undefined;
    }
  }
  run.seenIds = new Set(current.map((m) => m.id));
  return true;
}

/** The pending/refused file monitors that match monitors this run did not create. */
function alreadyThere(run: ImportRun, current: readonly ApiMonitor[]): Map<string, ApiMonitor> {
  const waiting: number[] = [];
  for (let i = 0; i < run.outcomes.length; i++) {
    const status = run.outcomes[i]!.status;
    if (status === "pending" || status === "refused") waiting.push(i);
  }
  const keys = waiting.map((i) => requestKey(run.requests[i]!));
  return matchFileMonitors(keys, current, new Set([...run.baselineIds, ...run.createdIds]));
}

async function pauseOutcome(run: ImportRun, index: number, api: ImportApi): Promise<ImportStop | undefined> {
  const outcome = run.outcomes[index]!;
  if (outcome.monitor === undefined) return undefined;
  try {
    const paused = await api.pause(outcome.monitor.id);
    outcome.monitor = paused;
    outcome.paused = true;
    outcome.pauseError = undefined;
    outcome.pauseErrorStatus = undefined;
    return undefined;
  } catch (error) {
    outcome.paused = false;
    outcome.pauseError = problemText(error);
    outcome.pauseErrorStatus = errorStatus(error);
    const status = errorStatus(error);
    if (status === 401 || status === 0 || status >= 500) return stopFor(error);
    return undefined;
  }
}

export interface RunOptions {
  /** Only these outcome indexes; default is every pending or unknown one. */
  only?: readonly number[];
  onUpdate?: (run: ImportRun) => void;
}

/**
 * Read the list, then run the chosen outcomes one at a time. A definite 4xx
 * refusal (other than 401) is recorded and the run carries on. A lost
 * connection, an ended session or a 5xx stops the run and keeps every outcome
 * exactly as it is, so calling this again continues from there. A monitor
 * already created is never created twice.
 */
export async function runImport(run: ImportRun, api: ImportApi, options: RunOptions = {}): Promise<ImportRun> {
  run.stop = undefined;
  if (!(await prepareRun(run, api))) {
    options.onUpdate?.(run);
    return run;
  }
  options.onUpdate?.(run);
  const indices =
    options.only !== undefined
      ? [...options.only]
      : run.outcomes
          .map((outcome, i) => ({ outcome, i }))
          .filter(
            ({ outcome, i }) =>
              outcome.status === "pending" ||
              outcome.status === "unknown" ||
              (outcome.status === "created" && run.requests[i]!.paused && !outcome.paused) ||
              // A 5xx stopped the run; continuing tries that request again, while
              // a definite 4xx refusal stays for the person to change or skip.
              (outcome.status === "refused" && (outcome.errorStatus ?? 0) >= 500),
          )
          .map(({ i }) => i);
  for (const i of indices) {
    const outcome = run.outcomes[i]!;
    const request = run.requests[i]!;
    if (outcome.status === "created") {
      if (outcome.pausedRequired && !outcome.paused) {
        const stop = await pauseOutcome(run, i, api);
        if (stop !== undefined) {
          run.stop = stop;
          options.onUpdate?.(run);
          return run;
        }
      }
      continue;
    }
    if (outcome.status === "skipped") continue;
    outcome.status = "pending";
    outcome.error = undefined;
    outcome.errorCode = undefined;
    outcome.errorStatus = undefined;
    options.onUpdate?.(run);
    // Read the list again right before this create: another tab or device may
    // have created the same monitor since the run started.
    let current: ApiMonitor[];
    try {
      current = await api.list();
    } catch (error) {
      run.stop = stopFor(error);
      options.onUpdate?.(run);
      return run;
    }
    const key = requestKey(request);
    const allowed = run.allowExisting.has(request.sourceIds[0] ?? "");
    if (alreadyThere(run, current).has(key.sourceId) && !allowed) {
      outcome.status = "skipped";
      outcome.skipReason = "Already in Canary: another tab or import created it.";
      run.seenIds = new Set(current.map((m) => m.id));
      options.onUpdate?.(run);
      continue;
    }
    run.seenIds = new Set(current.map((m) => m.id));
    try {
      const monitor = await api.create(request.body);
      outcome.status = "created";
      outcome.monitor = monitor;
      run.createdIds.add(monitor.id);
      options.onUpdate?.(run);
    } catch (error) {
      const status = errorStatus(error);
      const message = problemText(error);
      if (status === 401) {
        outcome.status = "pending";
        run.stop = stopFor(error);
        options.onUpdate?.(run);
        return run;
      }
      if (status === 0) {
        outcome.status = "unknown";
        outcome.error = message;
        outcome.errorCode = errorCode(error);
        outcome.errorStatus = 0;
        run.stop = stopFor(error);
        options.onUpdate?.(run);
        return run;
      }
      if (status >= 500) {
        // A 5xx may have been sent after the server created the monitor: like
        // a lost answer, it is unknown until the list is read again.
        outcome.status = "unknown";
        outcome.error = message;
        outcome.errorCode = errorCode(error);
        outcome.errorStatus = status;
        run.stop = stopFor(error);
        options.onUpdate?.(run);
        return run;
      }
      outcome.status = "refused";
      outcome.error = message;
      outcome.errorCode = errorCode(error);
      outcome.errorStatus = status;
      // A definite refusal (4xx): record it and carry on with the rest.
      options.onUpdate?.(run);
      continue;
    }
    if (outcome.pausedRequired) {
      const stop = await pauseOutcome(run, i, api);
      if (stop !== undefined) {
        run.stop = stop;
        options.onUpdate?.(run);
        return run;
      }
    }
    options.onUpdate?.(run);
  }
  options.onUpdate?.(run);
  return run;
}

/** Skip one refused outcome (the person chose not to import it). */
export function skipOutcome(run: ImportRun, index: number): ImportRun {
  const next = cloneRun(run);
  const outcome = next.outcomes[index];
  if (outcome !== undefined && outcome.status !== "created") {
    outcome.status = "skipped";
    outcome.skipReason = "Skipped by you.";
    outcome.error = undefined;
    outcome.errorCode = undefined;
    outcome.errorStatus = undefined;
  }
  return next;
}

export interface Correction {
  interval_seconds?: number;
  follow_redirects?: boolean;
  keep_alert?: boolean;
  bot_token?: string;
  chat_id?: string;
  webhook_url?: string;
  /** An ntfy or Gotify token. */
  alert_token?: string;
  new_push_token?: boolean;
}

/** Scheme, host and port: what an alert token is bound to. */
function serverOf(address: string | undefined): string | null {
  try {
    return new URL(address ?? "").origin;
  } catch {
    return null;
  }
}

/** Change a refused request before trying it again. */
export function applyCorrection(body: CreateMonitorRequest, correction: Correction): CreateMonitorRequest {
  const next: CreateMonitorRequest = { ...body };
  if (correction.interval_seconds !== undefined && Number.isInteger(correction.interval_seconds) && correction.interval_seconds > 0) {
    next.interval_seconds = correction.interval_seconds;
  }
  if (correction.follow_redirects !== undefined && next.type === "pull" && !isPortUrl(next.url ?? null)) next.follow_redirects = correction.follow_redirects;
  if (correction.keep_alert === false) {
    delete next.notify_type;
    delete next.notify_webhook_url;
    delete next.notify_telegram_bot_token;
    delete next.notify_telegram_chat_id;
    delete next.notify_telegram_thread_id;
    delete next.notify_telegram_silent;
    delete next.notify_ntfy_token;
    delete next.notify_gotify_token;
    delete next.remind_hours;
  } else if (next.notify_type === "telegram") {
    if (correction.bot_token !== undefined && correction.bot_token.trim() !== "") next.notify_telegram_bot_token = correction.bot_token.trim();
    if (correction.chat_id !== undefined && correction.chat_id.trim() !== "") next.notify_telegram_chat_id = correction.chat_id.trim();
  } else if (next.notify_type !== undefined) {
    const old = next.notify_webhook_url ?? "";
    if (correction.webhook_url !== undefined && correction.webhook_url.trim() !== "") next.notify_webhook_url = correction.webhook_url.trim();
    if (next.notify_type === "ntfy" || next.notify_type === "gotify") {
      const field = next.notify_type === "ntfy" ? "notify_ntfy_token" : "notify_gotify_token";
      const typed = correction.alert_token?.trim() ?? "";
      if (typed !== "") next[field] = typed;
      // As in the form: a token never follows the address to another server.
      else if (next[field] !== undefined && serverOf(next.notify_webhook_url) !== serverOf(old)) delete next[field];
    }
  }
  if (correction.new_push_token === true) delete next.push_token;
  return next;
}

/** One plain sentence about an outcome, used in the progress and result lists. */
export function describeOutcome(outcome: ImportOutcome): string {
  switch (outcome.status) {
    case "created":
      return outcome.recovered
        ? `Created ${outcome.name} (found on Canary after the error; not created twice).`
        : `Created ${outcome.name}.`;
    case "refused":
      return `Refused: ${outcome.name}. ${outcome.error ?? "Canary refused it."}`;
    case "skipped":
      return `Not imported: ${outcome.name}. ${outcome.skipReason ?? "Skipped."}`;
    case "unknown":
      return `Unknown: ${outcome.name}. Canary did not answer, so it is not known yet whether it was created.`;
    case "pending":
      return `Not tried yet: ${outcome.name}.`;
  }
}

/** The alert destination that will be imported, without any secret. */
export function alertDestination(body: CreateMonitorRequest): string | null {
  if (body.notify_type === "telegram") {
    const parts = ["Telegram"];
    if (body.notify_telegram_chat_id !== undefined) parts.push(`chat ${body.notify_telegram_chat_id}`);
    if (body.notify_telegram_thread_id !== undefined) parts.push(`topic ${body.notify_telegram_thread_id}`);
    if (body.notify_telegram_silent === true) parts.push("silent");
    return parts.join(" · ");
  }
  if (body.notify_type === "discord") return "Discord";
  if (body.notify_type !== undefined && body.notify_webhook_url !== undefined) {
    const service = { webhook: "Webhook", ntfy: "ntfy", gotify: "Gotify" }[body.notify_type];
    const token = body.notify_ntfy_token !== undefined || body.notify_gotify_token !== undefined ? " · token set" : "";
    try {
      return `${service} · ${new URL(body.notify_webhook_url).host}${token}`;
    } catch {
      return `${service}${token}`;
    }
  }
  return null;
}

/** Which limit each active monitor adds to, for the per-monitor Details. */
export function monitorBudgetWeight(body: CreateMonitorRequest): number {
  return budgetWeight({ type: body.type, interval_seconds: body.interval_seconds, paused: false, follow_redirects: body.follow_redirects });
}
