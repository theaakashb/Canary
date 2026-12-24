// The import page's behaviour apart from drawing: the file's preview and
// choices, the frozen preview once a run starts, row progress, and the run
// itself. Kept as a controller like AppController so the page's rules are
// tested without a browser.

import { buildPreview, type ImportTarget, type KumaPreview, type RawSnapshot } from "../../import/kuma.ts";
import {
  allImported,
  applyCorrection,
  cloneRun,
  createImportRun,
  defaultSelection,
  importPhase,
  joinablePairs,
  planImport,
  runImport,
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
  busy = false;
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
    this.notify();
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
    this.frozen = undefined;
    this.runPreview = undefined;
    this.runPlan = undefined;
    this.busy = false;
    this.reported = new Set();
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
    this.frozen = undefined;
    this.runPreview = undefined;
    this.runPlan = undefined;
    this.busy = false;
    this.reported = new Set();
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
    return this.preview ? joinablePairs(this.preview, this.selected) : new Set<string>();
  }

  toggleMonitor(sourceId: string): void {
    if (this.run !== undefined || this.busy) return;
    const next = new Set(this.selected);
    if (next.has(sourceId)) next.delete(sourceId);
    else next.add(sourceId);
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
    else next.add(id);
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
    const plan = planImport(this.preview, this.existing, this.selected, this.joined, { noRedirect: this.noRedirect });
    const joinable = joinablePairs(this.preview, this.selected);
    const { views } = buildMonitorViews(this.preview, {
      target: this.target,
      includeSecrets: this.includeSecrets,
      keepPushTokens: this.keepPushTokens,
      existing: this.existing,
      noRedirect: this.noRedirect,
      joined: this.joined,
      joinable,
    });
    const differences = differencesFor(this.preview, {
      target: this.target,
      includeSecrets: this.includeSecrets,
      keepPushTokens: this.keepPushTokens,
      noRedirect: this.noRedirect,
      joined: this.joined,
    });
    return { preview: this.preview, plan, views, differences };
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
        return "Not imported";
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
      if (allImported(finished)) this.frozen = undefined;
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
    if (this.run !== undefined || this.busy) return;
    const live = this.live();
    if (!live || live.plan.requests.length === 0) return;
    this.runPreview = live.preview;
    this.runPlan = live.plan;
    this.runIncludeSecrets = this.includeSecrets;
    this.runKeepPushTokens = this.keepPushTokens;
    this.frozen = live;
    this.reported = new Set();
    await this.execute(createImportRun(live.plan.requests, this.existing));
  }

  /** Read the list and continue what was left after a stop. */
  async continueRun(): Promise<boolean> {
    if (!this.run || this.busy) return false;
    await this.execute(cloneRun(this.run));
    return true;
  }

  /** After signing in again, carry on with the same run. */
  async onSignIn(): Promise<boolean> {
    if (!this.run || this.busy || this.run.stop?.kind !== "session") return false;
    await this.execute(cloneRun(this.run));
    return true;
  }

  async retryOutcome(index: number, correction?: Correction): Promise<void> {
    if (!this.run || this.busy) return;
    const working = cloneRun(this.run);
    if (correction !== undefined) working.requests[index]!.body = applyCorrection(working.requests[index]!.body, correction);
    await this.execute(working, [index]);
  }

  skipOutcome(index: number): void {
    if (!this.run || this.busy) return;
    this.run = skipRunOutcome(this.run, index);
    if (allImported(this.run)) {
      this.frozen = undefined;
      this.deps.onRefresh?.();
      this.deps.onInstallation?.();
    }
    this.notify();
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
