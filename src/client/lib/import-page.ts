// The import page's behaviour apart from drawing: the file's preview and
// choices, the frozen preview once a run starts, row progress, and the run
// itself. Kept as a controller like AppController so the page's rules are
// tested without a browser.

import { ApiError, problemText } from "./problem.ts";
import { buildPreview, type ImportTarget, type KumaPreview, type RawSnapshot } from "../../import/kuma.ts";
import {
  allImported,
  applyCorrection,
  blockedPairsFromMatches,
  cloneRun,
  createImportRun,
  defaultSelection,
  importPhase,
  joinablePairs,
  matchFileMonitors,
  matchUnknownMonitor,
  planImport,
  previewKey,
  runImport,
  type FileMonitorKey,
  skipOutcome as skipRunOutcome,
  type Correction,
  type ImportApi,
  type ImportPhase,
  type ImportPlanView,
  type ImportRun,
} from "./import.ts";
import {
  buildMonitorViews,
  differencesFor,
  leftOutMonitors,
  runDifferences,
  senderRows,
  withoutAlerts,
  type LeftOutMonitor,
  type MonitorView,
  type SenderRow,
} from "./import-view.ts";
import type { ApiMonitor } from "./types.ts";

export interface PreviewSnapshot {
  preview: KumaPreview;
  plan: ImportPlanView;
  views: MonitorView[];
  differences: string[];
  /** The whole-file-to-Canary matches this preview was made with. */
  matched: Map<string, ApiMonitor>;
}

export interface ImportControllerDeps {
  api: ImportApi;
  target: ImportTarget;
  origin: string;
  existing: ApiMonitor[];
  onUpdate?(): void;
  onCreated?(monitor: ApiMonitor): void;
  onSessionExpired?(): void;
  onRefresh?(): void;
  onInstallation?(): void;
}

export class ImportController {
  snapshot?: RawSnapshot;
  preview?: KumaPreview;
  includeSecrets = false;
  keepPushTokens = false;
  selected = new Set<string>();
  joined = new Set<string>();
  noRedirect = new Set<string>();
  run?: ImportRun;
  /**
   * The refused monitor being corrected and what was typed for it. Dropped
   * whenever the editor opens, closes or applies: the secret fields open
   * empty, and a token left here would go to the next address typed.
   */
  fix: { index: number; correction: Correction } | null = null;
  busy = false;
  /** Rows the person ticked after seeing "Already in Canary". */
  confirmedDuplicates = new Set<string>();
  /** Health halves the person ticked on their own after seeing the main monitor exists. */
  confirmedSoloHealth = new Set<string>();
  /** The preview and plan as they were when Import was pressed. */
  frozen?: PreviewSnapshot;
  runPreview?: KumaPreview;
  runPlan?: ImportPlanView;
  runIncludeSecrets = false;
  runKeepPushTokens = false;
  existing: ApiMonitor[];
  target: ImportTarget;
  private readonly deps: ImportControllerDeps;
  private reported = new Set<string>();

  constructor(deps: ImportControllerDeps) {
    this.deps = deps;
    this.existing = deps.existing;
    this.target = deps.target;
  }

  private notify(): void {
    this.deps.onUpdate?.();
  }

  setExisting(list: ApiMonitor[]): void {
    this.existing = list;
    if (this.run === undefined && !this.busy) this.reconcileSelection();
    this.notify();
  }

  private computeMatched(): Map<string, ApiMonitor> {
    if (!this.preview) return new Map();
    const keys = this.preview.monitors.map(previewKey).filter((k): k is FileMonitorKey => k !== null);
    return matchFileMonitors(keys, this.existing);
  }

  private matchedFile(): Map<string, ApiMonitor> {
    if (this.frozen !== undefined) return this.frozen.matched;
    return this.computeMatched();
  }

  private healthOfMatchedMain(): Set<string> {
    if (!this.preview) return new Set();
    const blocked = blockedPairsFromMatches(this.preview, this.matchedFile());
    const health = new Set<string>();
    for (const pair of this.preview.pairSuggestions) if (blocked.has(pair.id)) health.add(pair.healthSourceId);
    return health;
  }

  /** One guard for every action that sends requests: ignored while one is under way. */
  private beginAction(): boolean {
    if (this.busy) return false;
    this.busy = true;
    this.notify();
    return true;
  }

  /**
   * Rows that now exist in Canary are unticked unless the person ticked that
   * row after seeing "Already in Canary"; a Health half whose main monitor
   * exists is unticked too unless ticked on its own. Returns true when the
   * selection changed.
   */
  private reconcileSelection(): boolean {
    if (!this.preview) return false;
    const matches = this.matchedFile();
    const healthBlocked = this.healthOfMatchedMain();
    let changed = false;
    for (const monitor of this.preview.monitors) {
      if (monitor.action !== "create") continue;
      const id = monitor.sourceId;
      if (matches.has(id)) {
        if (this.selected.has(id) && !this.confirmedDuplicates.has(id)) {
          this.selected.delete(id);
          changed = true;
        }
      } else {
        this.confirmedDuplicates.delete(id);
      }
      if (healthBlocked.has(id)) {
        if (this.selected.has(id) && !this.confirmedSoloHealth.has(id)) {
          this.selected.delete(id);
          changed = true;
        }
      } else {
        this.confirmedSoloHealth.delete(id);
      }
    }
    const joinable = this.joinable();
    for (const pair of this.preview.pairSuggestions) {
      if (this.joined.has(pair.id) && !joinable.has(pair.id)) {
        this.joined.delete(pair.id);
        changed = true;
      }
    }
    return changed;
  }

  /** The only place the stored preview is thawed. */
  private thaw(): void {
    this.frozen = undefined;
  }

  setTarget(target: ImportTarget): void {
    if (this.target === target) return;
    this.target = target;
    if (this.snapshot !== undefined && this.run === undefined && !this.busy) this.rebuildPreview();
    else this.notify();
  }

  /** A new file was read: start with no secrets, no pairs and every non-duplicate ticked. */
  setSnapshot(snapshot: RawSnapshot): void {
    this.snapshot = snapshot;
    this.includeSecrets = false;
    this.keepPushTokens = false;
    this.joined = new Set();
    this.noRedirect = new Set();
    this.run = undefined;
    this.fix = null;
    this.thaw();
    this.runPreview = undefined;
    this.runPlan = undefined;
    this.busy = false;
    this.reported = new Set();
    this.confirmedDuplicates = new Set();
    this.confirmedSoloHealth = new Set();
    this.preview = buildPreview(snapshot, { target: this.target, includeSecrets: false, includePushTokens: false });
    this.selected = defaultSelection(this.preview, this.existing);
    this.notify();
  }

  reset(): void {
    this.snapshot = undefined;
    this.preview = undefined;
    this.includeSecrets = false;
    this.keepPushTokens = false;
    this.selected = new Set();
    this.joined = new Set();
    this.noRedirect = new Set();
    this.run = undefined;
    this.fix = null;
    this.thaw();
    this.runPreview = undefined;
    this.runPlan = undefined;
    this.busy = false;
    this.reported = new Set();
    this.confirmedDuplicates = new Set();
    this.confirmedSoloHealth = new Set();
    this.notify();
  }

  /** Back to the choices with the current list: the one action that thaws a frozen preview. */
  changeChoice(): void {
    if (this.busy) return;
    this.thaw();
    this.run = undefined;
    this.fix = null;
    this.runPreview = undefined;
    this.runPlan = undefined;
    this.confirmedDuplicates = new Set();
    this.confirmedSoloHealth = new Set();
    this.reconcileSelection();
    this.notify();
  }

  private rebuildPreview(): void {
    if (this.snapshot === undefined) return;
    this.preview = buildPreview(this.snapshot, {
      target: this.target,
      includeSecrets: this.includeSecrets,
      includePushTokens: this.keepPushTokens,
    });
    this.notify();
  }

  setIncludeSecrets(value: boolean): void {
    if (this.run !== undefined || this.busy) return;
    this.includeSecrets = value;
    this.rebuildPreview();
  }

  setKeepPushTokens(value: boolean): void {
    if (this.run !== undefined || this.busy) return;
    this.keepPushTokens = value;
    this.rebuildPreview();
  }

  joinable(): Set<string> {
    return this.preview ? joinablePairs(this.preview, this.selected, this.existing) : new Set<string>();
  }

  toggleMonitor(sourceId: string): void {
    if (this.run !== undefined || this.busy) return;
    const next = new Set(this.selected);
    if (next.has(sourceId)) {
      next.delete(sourceId);
      this.confirmedDuplicates.delete(sourceId);
      this.confirmedSoloHealth.delete(sourceId);
    } else {
      next.add(sourceId);
      if (this.matchedFile().has(sourceId)) this.confirmedDuplicates.add(sourceId);
      if (this.healthOfMatchedMain().has(sourceId)) this.confirmedSoloHealth.add(sourceId);
    }
    this.selected = next;
    const joinable = this.joinable();
    for (const pair of this.preview?.pairSuggestions ?? []) {
      if (!joinable.has(pair.id)) this.joined.delete(pair.id);
    }
    this.notify();
  }

  togglePair(id: string): void {
    if (this.run !== undefined || this.busy) return;
    const next = new Set(this.joined);
    if (next.has(id)) next.delete(id);
    else if (this.joinable().has(id)) next.add(id);
    this.joined = next;
    this.notify();
  }

  toggleRedirects(sourceId: string): void {
    if (this.run !== undefined || this.busy) return;
    const next = new Set(this.noRedirect);
    if (next.has(sourceId)) next.delete(sourceId);
    else next.add(sourceId);
    this.noRedirect = next;
    this.notify();
  }

  stopAllRedirects(): void {
    if (this.run !== undefined || this.busy || !this.preview) return;
    const live = this.live();
    const next = new Set(this.noRedirect);
    for (const request of live?.plan.requests ?? []) {
      if (request.body.type !== "pull" || request.body.follow_redirects !== true) continue;
      const sourceId = request.sourceIds.find((id) => this.preview?.monitors.find((m) => m.sourceId === id)?.draft?.type === "pull");
      if (sourceId) next.add(sourceId);
    }
    this.noRedirect = next;
    this.notify();
  }

  clearRedirects(): void {
    if (this.run !== undefined || this.busy) return;
    this.noRedirect = new Set();
    this.notify();
  }

  private live(): PreviewSnapshot | undefined {
    if (!this.preview) return undefined;
    const matched = this.computeMatched();
    const plan = planImport(this.preview, this.existing, this.selected, this.joined, { noRedirect: this.noRedirect });
    const joinable = joinablePairs(this.preview, this.selected, this.existing);
    const { views } = buildMonitorViews(this.preview, {
      target: this.target,
      includeSecrets: this.includeSecrets,
      keepPushTokens: this.keepPushTokens,
      existing: this.existing,
      noRedirect: this.noRedirect,
      joined: this.joined,
      joinable,
      matched,
    });
    const differences = differencesFor(this.preview, {
      target: this.target,
      includeSecrets: this.includeSecrets,
      keepPushTokens: this.keepPushTokens,
      noRedirect: this.noRedirect,
      joined: this.joined,
    });
    return { preview: this.preview, plan, views, differences, matched };
  }

  /** The preview shown now: frozen from Import until the run ends, else worked out from the choices. */
  current(): PreviewSnapshot | undefined {
    return this.frozen ?? this.live();
  }

  withoutAlerts(): number {
    const current = this.current();
    return current ? withoutAlerts(current.plan) : 0;
  }

  phase(): ImportPhase {
    return importPhase(this.run, this.busy);
  }

  showResult(): boolean {
    const phase = this.phase();
    return this.run !== undefined && (phase === "finished" || phase === "finished-refused");
  }

  /** What one row says while a run exists: only its own progress. */
  progressFor(sourceId: string): string | null {
    if (!this.run) return null;
    const index = this.run.outcomes.findIndex((outcome) => outcome.sourceIds.includes(sourceId));
    if (index < 0) return null;
    const outcome = this.run.outcomes[index]!;
    switch (outcome.status) {
      case "created":
        return "Created";
      case "refused":
        return "Refused";
      case "unknown":
        return "Unknown";
      case "skipped":
        return /Already in Canary/i.test(outcome.skipReason ?? "") ? "Already in Canary" : "Not imported";
      case "pending": {
        if (!this.busy) return "Not tried yet";
        const firstPending = this.run.outcomes.findIndex((o) => o.status === "pending");
        return firstPending === index ? "Importing…" : "Not tried yet";
      }
    }
  }

  private async execute(working: ImportRun, only?: number[]): Promise<void> {
    this.busy = true;
    this.run = cloneRun(working);
    this.notify();
    try {
      const finished = await runImport(working, this.deps.api, {
        only,
        onUpdate: (current) => {
          this.run = cloneRun(current);
          for (const outcome of current.outcomes) {
            if (outcome.status === "created" && outcome.monitor !== undefined && !this.reported.has(outcome.monitor.id)) {
              this.reported.add(outcome.monitor.id);
              this.deps.onCreated?.(outcome.monitor);
            }
          }
          this.notify();
        },
      });
      this.run = cloneRun(finished);
      for (const outcome of finished.outcomes) {
        if (outcome.status === "created" && outcome.monitor !== undefined && !this.reported.has(outcome.monitor.id)) {
          this.reported.add(outcome.monitor.id);
          this.deps.onCreated?.(outcome.monitor);
        }
      }
      if (finished.stop?.kind === "session") this.deps.onSessionExpired?.();
      else {
        this.deps.onRefresh?.();
        this.deps.onInstallation?.();
      }
    } finally {
      this.busy = false;
      this.notify();
    }
  }

  /** Start the import from the current choices, freezing the preview as it was. */
  async start(): Promise<void> {
    if (this.run !== undefined) return;
    if (!this.beginAction()) return;
    // Read the list right before the start and leave out anything already there.
    try {
      const latest = await this.deps.api.list();
      this.existing = latest;
      this.reconcileSelection();
    } catch {
      // runImport reads the list again and stops with the reason.
    }
    const live = this.live();
    if (!live || live.plan.requests.length === 0) {
      this.busy = false;
      this.notify();
      return;
    }
    this.runPreview = live.preview;
    this.runPlan = live.plan;
    this.runIncludeSecrets = this.includeSecrets;
    this.runKeepPushTokens = this.keepPushTokens;
    this.frozen = live;
    this.reported = new Set();
    const allowExisting = new Set(this.confirmedDuplicates);
    this.confirmedDuplicates = new Set();
    this.confirmedSoloHealth = new Set();
    await this.execute(createImportRun(live.plan.requests, this.existing, allowExisting));
  }

  /** Read the list and continue what was left after a stop. */
  async continueRun(): Promise<boolean> {
    if (!this.run) return false;
    if (!this.beginAction()) return false;
    await this.execute(cloneRun(this.run));
    return true;
  }

  /** After signing in again, carry on with the same run. */
  async onSignIn(): Promise<boolean> {
    if (!this.run || this.run.stop?.kind !== "session") return false;
    if (!this.beginAction()) return false;
    await this.execute(cloneRun(this.run));
    return true;
  }

  /** Open the correction fields of a refused monitor, always empty; null closes them. */
  editFix(index: number | null): void {
    this.fix = index === null ? null : { index, correction: {} };
    this.notify();
  }

  typeFix(patch: Correction): void {
    if (this.fix) this.fix.correction = { ...this.fix.correction, ...patch };
    this.notify();
  }

  async retryOutcome(index: number, correction?: Correction): Promise<void> {
    if (!this.run) return;
    if (!this.beginAction()) return;
    this.fix = null;
    const working = cloneRun(this.run);
    if (correction !== undefined) working.requests[index]!.body = applyCorrection(working.requests[index]!.body, correction);
    await this.execute(working, [index]);
  }

  skipOutcome(index: number): void {
    if (!this.run) return;
    if (!this.beginAction()) return;
    this.fix = null;
    try {
      this.run = skipRunOutcome(this.run, index);
      if (allImported(this.run)) {
        this.deps.onRefresh?.();
        this.deps.onInstallation?.();
      }
    } finally {
      this.busy = false;
      this.notify();
    }
  }

  /** Skip the unknown monitor that stopped the run, after reading the list once more. */
  async skipStopped(): Promise<boolean> {
    if (!this.run) return false;
    const index = this.run.outcomes.findIndex((o) => o.status === "unknown");
    if (index < 0) return false;
    if (!this.beginAction()) return false;
    let current: ApiMonitor[];
    try {
      current = await this.deps.api.list();
    } catch (error) {
      const working = cloneRun(this.run);
      working.stop =
        error instanceof ApiError && error.status === 401
          ? { kind: "session", message: "Your session ended. Sign in again to continue." }
          : error instanceof ApiError && error.status === 0
            ? { kind: "connection", message: "Canary could not be reached. Check the connection and try again." }
            : { kind: "server", message: problemText(error) };
      this.run = working;
      this.busy = false;
      this.notify();
      return false;
    }
    const working = cloneRun(this.run);
    const outcome = working.outcomes[index]!;
    const request = working.requests[index]!;
    const newSinceLast = current.filter((m) => !working.seenIds.has(m.id) && !working.createdIds.has(m.id));
    const match = matchUnknownMonitor(request.body, newSinceLast);
    if (match !== undefined) {
      outcome.status = "created";
      outcome.monitor = match;
      outcome.recovered = true;
      working.createdIds.add(match.id);
    } else {
      outcome.status = "skipped";
      outcome.skipReason = "Skipped by you.";
    }
    outcome.error = undefined;
    outcome.errorCode = undefined;
    outcome.errorStatus = undefined;
    working.stop = undefined;
    working.seenIds = new Set(current.map((m) => m.id));
    await this.execute(working);
    return true;
  }

  resultSenderRows(): SenderRow[] {
    return this.run ? senderRows(this.run, this.deps.origin) : [];
  }

  resultLeftOut(): LeftOutMonitor[] {
    return this.run && this.runPreview ? leftOutMonitors(this.runPreview, this.runPlan, this.run) : [];
  }

  resultDifferences(): string[] {
    if (!this.run || !this.runPreview) return [];
    return runDifferences(this.run, this.runPreview, {
      target: this.target,
      includeSecrets: this.runIncludeSecrets,
      keepPushTokens: this.runKeepPushTokens,
    });
  }
}
