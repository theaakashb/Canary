// The Uptime Kuma import page: choose a file, check the compact list grouped
// by what the person must do, import one monitor at a time, and see what to
// change next.

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import { api, problemText } from "../lib/api.ts";
import {
  HEADER_BYTES,
  PHASE_TEXT,
  applyCorrection,
  cloneRun,
  createImportRun,
  defaultSelection,
  fileSizeProblem,
  importPhase,
  joinablePairs,
  planImport,
  runImport,
  skipOutcome,
  startsWithSqliteHeader,
  type Correction,
  type ImportOutcome,
  type ImportPlanView,
  type ImportRun,
} from "../lib/import.ts";
import {
  GROUP_ORDER,
  GROUP_TITLE,
  buildMonitorViews,
  fileNotes,
  plainGap,
  plainSkipReason,
  plainWarning,
  type DetailLine,
  type MonitorView,
} from "../lib/import-view.ts";
import type { Actions, Data } from "./app.tsx";
import { Switch } from "./fields.tsx";
import { Chip, Notice } from "./parts.tsx";
import { HowToPush } from "./side.tsx";
import {
  KumaImportError,
  buildPreview,
  readKumaSnapshot,
  type CreateMonitorRequest,
  type ImportTarget,
  type KumaPreview,
  type RawSnapshot,
} from "../../import/kuma.ts";

interface Loaded {
  fileName: string;
  size: number;
  snapshot: RawSnapshot;
}

const GUIDE_URL = "https://github.com/theaakashb/Canary/blob/main/docs/import.md";

function bytesText(size: number): string {
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatName(format: KumaPreview["sourceFormat"]): string {
  if (format === "kuma-db-v1") return "Uptime Kuma database (v1)";
  if (format === "kuma-db-v2") return "Uptime Kuma database (v2)";
  return "Uptime Kuma v1 JSON backup";
}

function countText(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function usageText(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function refusalText(outcome: ImportOutcome): string {
  const message = outcome.error ?? "Canary refused it.";
  if (outcome.errorCode === "push_token_in_use" || /push_token is already in use/i.test(message)) {
    return "That push token is already used by another monitor.";
  }
  if (/telegram bot token/i.test(message)) return "The Telegram bot token is not valid.";
  if (/webhook/i.test(message) && /(private|local|invalid)/i.test(message)) return "Cloudflare cannot send alerts to that webhook address.";
  if (/over the Cloudflare budget/i.test(message)) return "This would go over the Cloudflare limit for checks a minute.";
  return message;
}

export function ImportPage({ data, actions }: { data: Data; actions: Actions }) {
  const existing = data.monitors ?? [];
  const target: ImportTarget = data.installation?.platform ?? "cloudflare";
  const [loaded, setLoaded] = useState<Loaded>();
  const [reading, setReading] = useState<string>();
  const [fileProblem, setFileProblem] = useState<string>();
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [keepPushTokens, setKeepPushTokens] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [joined, setJoined] = useState<Set<string>>(new Set());
  const [noRedirect, setNoRedirect] = useState<Set<string>>(new Set());
  const [openDetails, setOpenDetails] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<number | null>(null);
  const [draftCorrections, setDraftCorrections] = useState<Record<number, Correction>>({});
  const [run, setRun] = useState<ImportRun>();
  const [runPreview, setRunPreview] = useState<KumaPreview>();
  const [runPlan, setRunPlan] = useState<ImportPlanView>();
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const signInTick = useRef(data.signInTick);

  const preview = useMemo(
    () => (loaded ? buildPreview(loaded.snapshot, { target, includeSecrets, includePushTokens: keepPushTokens }) : undefined),
    [loaded, target, includeSecrets, keepPushTokens],
  );
  const joinable = useMemo(() => (preview ? joinablePairs(preview, selected) : new Set<string>()), [preview, selected]);
  const usedPull = data.installation?.web_checks_per_minute?.used;
  const usedTotal = data.installation?.results_per_minute?.used;
  const plan = useMemo(
    () =>
      preview
        ? planImport(preview, existing, selected, joined, {
            noRedirect,
            currentUsage: usedPull !== undefined || usedTotal !== undefined ? { pull: usedPull, total: usedTotal } : undefined,
          })
        : undefined,
    [preview, existing, selected, joined, noRedirect, usedPull, usedTotal],
  );
  const viewContext = useMemo(
    () => ({ target, includeSecrets, keepPushTokens, existing, noRedirect, joined, joinable }),
    [target, includeSecrets, keepPushTokens, existing, noRedirect, joined, joinable],
  );
  const built = useMemo(
    () => (preview ? buildMonitorViews(preview, viewContext) : { views: [] as MonitorView[], commonNotes: [] as string[] }),
    [preview, viewContext],
  );
  const notes = useMemo(() => (preview ? fileNotes(preview, built.commonNotes) : []), [preview, built.commonNotes]);

  const phase = importPhase(run, busy);
  const showResult = run !== undefined && (phase === "finished" || phase === "finished-refused");
  const frozen = busy || run !== undefined;

  function resetAll() {
    setLoaded(undefined);
    setReading(undefined);
    setFileProblem(undefined);
    setIncludeSecrets(false);
    setKeepPushTokens(false);
    setSelected(new Set());
    setJoined(new Set());
    setNoRedirect(new Set());
    setOpenDetails(new Set());
    setEditing(null);
    setDraftCorrections({});
    setRun(undefined);
    setRunPreview(undefined);
    setRunPlan(undefined);
    setBusy(false);
    if (fileInput.current) fileInput.current.value = "";
  }

  async function choose(file: File | undefined) {
    if (!file) return;
    setFileProblem(undefined);
    setLoaded(undefined);
    setRun(undefined);
    setRunPreview(undefined);
    setRunPlan(undefined);
    setReading(file.name);
    try {
      const head = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
      const sqlite = startsWithSqliteHeader(head);
      const sizeProblem = fileSizeProblem(file.size, sqlite);
      if (sizeProblem !== null) {
        setFileProblem(sizeProblem);
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const bytes = new Uint8Array(await file.arrayBuffer());
      const snapshot = await readKumaSnapshot(bytes, {
        target,
        includeSecrets: false,
        includePushTokens: false,
        sqlJsConfig: { locateFile: () => wasmUrl },
      });
      const base = buildPreview(snapshot, { target, includeSecrets: false, includePushTokens: false });
      setIncludeSecrets(false);
      setKeepPushTokens(false);
      setJoined(new Set());
      setNoRedirect(new Set());
      setOpenDetails(new Set());
      setEditing(null);
      setDraftCorrections({});
      setSelected(defaultSelection(base, existing));
      setLoaded({ fileName: file.name, size: file.size, snapshot });
    } catch (error) {
      if (error instanceof KumaImportError) setFileProblem(error.message);
      else setFileProblem(problemText(error));
    } finally {
      setReading(undefined);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  function toggleMonitor(sourceId: string) {
    setSelected((old) => {
      const next = new Set(old);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      if (preview) {
        setJoined((oldJoined) => {
          const nextJoined = new Set(oldJoined);
          for (const pair of preview.pairSuggestions) {
            if (!next.has(pair.mainSourceId) || !next.has(pair.healthSourceId)) nextJoined.delete(pair.id);
          }
          return nextJoined;
        });
      }
      return next;
    });
  }

  function togglePair(id: string) {
    setJoined((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleRedirects(sourceId: string) {
    setNoRedirect((old) => {
      const next = new Set(old);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  }

  function stopAllRedirects() {
    if (!preview) return;
    setNoRedirect((old) => {
      const next = new Set(old);
      for (const request of plan?.requests ?? []) {
        if (request.body.type === "pull" && request.body.follow_redirects === true) {
          const sourceId = request.sourceIds.find((id) => preview.monitors.find((m) => m.sourceId === id)?.draft?.type === "pull");
          if (sourceId) next.add(sourceId);
        }
      }
      return next;
    });
  }

  function toggleDetails(id: string) {
    setOpenDetails((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const apiAdapter = {
    create: (body: CreateMonitorRequest) => api.create(body as unknown as Record<string, unknown>),
    pause: (id: string) => api.pause(id),
    list: () => api.monitors(),
  };

  async function execute(working: ImportRun, only?: number[]) {
    setBusy(true);
    setRun(cloneRun(working));
    const putCreated = (current: ImportRun) => {
      for (const outcome of current.outcomes) {
        if (outcome.status === "created" && outcome.monitor !== undefined) actions.put(outcome.monitor);
      }
    };
    try {
      const finished = await runImport(working, apiAdapter, {
        only,
        onUpdate: (current) => {
          setRun(cloneRun(current));
          putCreated(current);
        },
      });
      setRun(cloneRun(finished));
      putCreated(finished);
      if (finished.stop?.kind === "session") actions.sessionExpired();
      else void actions.refresh();
    } finally {
      setBusy(false);
    }
  }

  function startImport() {
    if (!plan || !preview || plan.requests.length === 0 || busy || run !== undefined) return;
    setRunPreview(preview);
    setRunPlan(plan);
    setEditing(null);
    void execute(createImportRun(plan.requests, existing));
  }

  function continueImport() {
    if (!run || busy) return;
    void execute(cloneRun(run));
  }

  // After the session ends, signing in again carries on with the same run.
  useEffect(() => {
    if (data.signInTick === signInTick.current) return;
    signInTick.current = data.signInTick;
    if (run !== undefined && run.stop?.kind === "session" && !busy) {
      void execute(cloneRun(run));
    }
  }, [data.signInTick, run, busy]);

  if (showResult && run && runPreview) {
    return (
      <ImportResult
        run={run}
        preview={runPreview}
        plan={runPlan}
        phase={phase}
        busy={busy}
        editing={editing}
        corrections={draftCorrections}
        onEditing={(index) => {
          setEditing(index);
          if (index !== null && draftCorrections[index] === undefined) setDraftCorrections((old) => ({ ...old, [index]: {} }));
        }}
        onCorrection={(index, patch) => setDraftCorrections((old) => ({ ...old, [index]: { ...(old[index] ?? {}), ...patch } }))}
        onRetry={(index, corrected) => {
          const working = cloneRun(run);
          if (corrected !== undefined) working.requests[index]!.body = applyCorrection(working.requests[index]!.body, corrected);
          setRun(cloneRun(working));
          setEditing(null);
          void execute(working, [index]);
        }}
        onSkip={(index) => setRun(skipOutcome(run, index))}
        onRestart={resetAll}
      />
    );
  }

  const createMonitors = preview?.monitors.filter((m) => m.action === "create") ?? [];
  const telegramCount = createMonitors.filter((m) => m.secrets.telegramBotToken).length;
  const webhookCount = createMonitors.filter((m) => m.secrets.webhookUrl).length;
  const queryCount = createMonitors.filter((m) => m.secrets.urlQuery).length;
  const pushTokenCount = createMonitors.filter((m) => m.secrets.pushToken).length;
  const hasAlertChoice = telegramCount + webhookCount + queryCount > 0;
  const hasPushChoice = pushTokenCount > 0;
  const stop = run?.stop;
  const createdOutcomes = run?.outcomes.filter((o) => o.status === "created") ?? [];
  const currentOutcome = busy && run ? run.outcomes.find((o) => o.status === "pending") : undefined;

  return (
    <div class="cn-stack">
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            Import from Uptime Kuma
          </h1>
          <p class="cn-lead">Read a kuma.db or a v1 JSON backup here, pick the monitors to keep, and Canary creates them.</p>
        </div>
      </div>

      <section class="cn-card cn-import-step" aria-label="Choose a file">
        <input
          ref={fileInput}
          class="cn-sr"
          id="import-file"
          type="file"
          tabIndex={-1}
          accept=".db,.sqlite,.sqlite3,.json,application/json,application/vnd.sqlite3,application/x-sqlite3"
          disabled={frozen}
          onChange={(e) => void choose(e.currentTarget.files?.[0])}
        />
        {loaded && preview ? (
          <div class="cn-row-actions cn-import-file-line">
            <span class="cn-data">
              {loaded.fileName} · {formatName(preview.sourceFormat)} · {bytesText(loaded.size)}
            </span>
            <button type="button" class="cn-btn cn-btn-text" disabled={frozen} onClick={() => fileInput.current?.click()}>
              Choose another
            </button>
          </div>
        ) : (
          <>
            <div class="cn-row-actions">
              <button type="button" class="cn-btn cn-btn-primary" disabled={frozen || reading !== undefined} onClick={() => fileInput.current?.click()}>
                {reading ? "Reading…" : "Choose file"}
              </button>
            </div>
            <p class="cn-hint">
              Before you copy kuma.db from a running Uptime Kuma, see how to{" "}
              <a href={GUIDE_URL} target="_blank" rel="noreferrer">
                Copy kuma.db safely
              </a>
              . The file stays in this browser.
            </p>
          </>
        )}
        {reading ? (
          <p class="cn-hint" role="status">
            Reading {reading}…
          </p>
        ) : null}
      </section>

      {fileProblem ? (
        <Notice lead="Not loaded." problem alert>
          {fileProblem}
        </Notice>
      ) : null}

      {preview && plan ? (
        <>
          {hasAlertChoice || hasPushChoice ? (
            <section class="cn-import-options" aria-label="What to include">
              {hasAlertChoice ? (
                <Switch
                  label="Include alert channels"
                  note={
                    includeSecrets
                      ? "Telegram and webhook alerts from the file are added to the monitors."
                      : "Telegram and webhook alerts from the file are left out."
                  }
                  checked={includeSecrets}
                  disabled={frozen}
                  onChange={setIncludeSecrets}
                />
              ) : null}
              {hasPushChoice ? (
                <Switch
                  label="Keep push tokens"
                  note={
                    keepPushTokens
                      ? "Senders keep their token and change only the host address."
                      : "New tokens are issued, so senders must change the host and token."
                  }
                  checked={keepPushTokens}
                  disabled={frozen}
                  onChange={setKeepPushTokens}
                />
              ) : null}
            </section>
          ) : null}

          {!plan.budget.ok && plan.budget.over !== null ? (
            <Notice
              lead={`Over the Cloudflare limit: ${plan.budget.overRateText ?? ""} ${plan.budget.over === "pull" ? "web checks" : "results"} a minute.`}
              problem
              alert
            >
              <span>
                Cloudflare allows {plan.budget.over === "pull" ? plan.budget.pullLimit : plan.budget.totalLimit}{" "}
                {plan.budget.over === "pull" ? "web checks" : "results"} a minute.{" "}
                {plan.budget.over === "pull"
                  ? `${usageText(plan.budget.pullUsed)} are in use now and this import would take it to ${plan.budget.overRateText} a minute.`
                  : `${usageText(plan.budget.totalUsed)} are in use now and this import would take it to ${plan.budget.overRateText} a minute.`}{" "}
                Untick some monitors below
                {plan.budget.redirecting > 0
                  ? `, or stop following redirects on ${countText(plan.budget.redirecting, "web monitor")}: an address that redirects will then show as down, and each check counts as 1 instead of 4.`
                  : "."}
              </span>
              {plan.budget.redirecting > 0 ? (
                <div class="cn-row-actions">
                  <button type="button" class="cn-btn cn-btn-outline" disabled={frozen} onClick={stopAllRedirects}>
                    Stop following redirects on {countText(plan.budget.redirecting, "monitor")}
                  </button>
                  {noRedirect.size > 0 ? (
                    <button type="button" class="cn-btn cn-btn-text" disabled={frozen} onClick={() => setNoRedirect(new Set())}>
                      Follow redirects again
                    </button>
                  ) : null}
                </div>
              ) : noRedirect.size > 0 ? (
                <div class="cn-row-actions">
                  <button type="button" class="cn-btn cn-btn-text" disabled={frozen} onClick={() => setNoRedirect(new Set())}>
                    Follow redirects again
                  </button>
                </div>
              ) : null}
            </Notice>
          ) : null}

          {plan.budget.ok && noRedirect.size > 0 ? (
            <div class="cn-row-actions">
              <span class="cn-hint">
                Not following redirects on {countText(noRedirect.size, "web monitor")}. An address that redirects will show as down.
              </span>
              <button type="button" class="cn-btn cn-btn-text" disabled={frozen} onClick={() => setNoRedirect(new Set())}>
                Follow redirects again
              </button>
            </div>
          ) : null}

          <section class="cn-table-card cn-import-card" aria-label="Monitors in this file">
            {GROUP_ORDER.map((group) => {
              const list = built.views.filter((view) => view.group === group);
              if (list.length === 0) return null;
              return (
                <div class="cn-import-group" key={group}>
                  <h2 class="cn-import-group-title">
                    {GROUP_TITLE[group]} <span class="cn-count">{list.length}</span>
                  </h2>
                  <ul class="cn-import-list">
                    {list.map((view) => (
                      <MonitorRow
                        key={view.monitor.sourceId}
                        view={view}
                        frozen={frozen}
                        selected={selected.has(view.monitor.sourceId)}
                        noRedirect={noRedirect.has(view.monitor.sourceId)}
                        joinable={view.pair !== null && joinable.has(view.pair.id)}
                        detailsOpen={openDetails.has(view.monitor.sourceId)}
                        onToggle={() => toggleMonitor(view.monitor.sourceId)}
                        onPair={() => view.pair && togglePair(view.pair.id)}
                        onRedirects={() => toggleRedirects(view.monitor.sourceId)}
                        onDetails={() => toggleDetails(view.monitor.sourceId)}
                      />
                    ))}
                  </ul>
                </div>
              );
            })}
          </section>

          {notes.length > 0 ? (
            <ul class="cn-hint cn-import-notes">
              {notes.map((note, i) => (
                <li key={i}>{note}</li>
              ))}
            </ul>
          ) : null}

          {run && phase === "stopped" ? (
            <section class="cn-stack" aria-label="Import stopped">
              <Notice lead={`${PHASE_TEXT.stopped}.`} problem alert>
                {stop?.message ?? "The import stopped before every monitor was tried."} Created {createdOutcomes.length}, refused{" "}
                {run.outcomes.filter((o) => o.status === "refused").length}, unknown{" "}
                {run.outcomes.filter((o) => o.status === "unknown").length}, not tried{" "}
                {run.outcomes.filter((o) => o.status === "pending").length}.
              </Notice>
              <div class="cn-card-list">
                {run.outcomes.map((outcome, i) => (
                  <OutcomeLine key={i} outcome={outcome} />
                ))}
              </div>
              {stop?.kind === "session" ? (
                <div class="cn-row-actions">
                  <button type="button" class="cn-btn cn-btn-primary" disabled={busy} onClick={() => actions.sessionExpired()}>
                    Sign in again
                  </button>
                </div>
              ) : (
                <div class="cn-row-actions">
                  <button type="button" class="cn-btn cn-btn-primary" disabled={busy} onClick={continueImport}>
                    {busy ? "Importing…" : "Check the list and continue"}
                  </button>
                  <span class="cn-hint">The monitor list is read again first, so nothing is created twice.</span>
                </div>
              )}
              <SenderChanges run={run} />
            </section>
          ) : null}

          {!run || busy ? (
          <div class="cn-import-bar">
            {busy ? (
              <div class="cn-row-actions cn-import-bar-row">
                <span class="cn-btn cn-btn-primary" aria-disabled="true">
                  Importing…
                </span>
                <span class="cn-hint" role="status">
                  {currentOutcome
                    ? `Importing ${run ? run.outcomes.indexOf(currentOutcome) + 1 : 1} of ${run?.outcomes.length ?? 0}: ${currentOutcome.name}…`
                    : "Checking the monitor list…"}
                </span>
              </div>
            ) : (
              <div class="cn-row-actions cn-import-bar-row">
                <button
                  type="button"
                  class="cn-btn cn-btn-primary"
                  disabled={frozen || plan.requests.length === 0}
                  onClick={startImport}
                >
                  Import {countText(plan.requests.length, "monitor")}
                </button>
                <span class="cn-hint" role="status">
                  {plan.requests.length === 0
                    ? "Tick at least one monitor to import."
                    : "Monitors are created one at a time. A refused one does not stop the rest."}
                </span>
              </div>
            )}
          </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function MonitorRow({
  view,
  frozen,
  selected,
  noRedirect,
  joinable,
  detailsOpen,
  onToggle,
  onPair,
  onRedirects,
  onDetails,
}: {
  view: MonitorView;
  frozen: boolean;
  selected: boolean;
  noRedirect: boolean;
  joinable: boolean;
  detailsOpen: boolean;
  onToggle(): void;
  onPair(): void;
  onRedirects(): void;
  onDetails(): void;
}) {
  const m = view.monitor;
  const isCreate = m.action === "create";
  const typeLabel = m.sourceType.trim().toLowerCase() === "http" ? "Web" : m.sourceType.trim().toLowerCase() === "push" ? "Push" : m.sourceType;
  const canChooseRedirects = isCreate && m.draft?.type === "pull" && m.draft.follow_redirects === true && m.pairRole !== "health";
  return (
    <li class="cn-import-item">
      <div class="cn-import-row">
        <label class="cn-import-tick">
          <input
            type="checkbox"
            checked={isCreate && selected}
            disabled={!isCreate || frozen}
            aria-label={`Import ${m.name}`}
            onChange={onToggle}
          />
        </label>
        <div class="cn-import-main">
          <span class="cn-import-line">
            <span class="cn-import-name">{m.name}</span>
            <Chip>{typeLabel}</Chip>
          </span>
          {view.what ? <span class="cn-import-what">{view.what}</span> : null}
        </div>
        <div class="cn-import-side">
          {view.pair !== null && m.pairRole === "main" ? (
            <label class="cn-import-pair">
              <input type="checkbox" checked={view.pairJoined} disabled={!joinable || frozen} onChange={onPair} />
              <span>Combine with “{view.pair.healthName}”?</span>
            </label>
          ) : null}
          {view.note ? <span class="cn-import-note">{view.note}</span> : null}
          <button type="button" class="cn-btn cn-btn-text cn-import-more" aria-expanded={detailsOpen} onClick={onDetails}>
            {detailsOpen ? "Hide details" : "Details"}
            <span class="cn-sr"> for {m.name}</span>
          </button>
        </div>
      </div>
      {detailsOpen ? (
        <div class="cn-import-details">
          {canChooseRedirects ? (
            <label class="cn-choice cn-import-redirects">
              <input type="checkbox" checked={!noRedirect} disabled={frozen} onChange={onRedirects} />
              <span>
                Follow redirects
                <small>On Cloudflare a web check that follows redirects counts as 4 a minute. Off, an address that redirects will show as down.</small>
              </span>
            </label>
          ) : null}
          <dl class="cn-facts cn-import-facts">
            {view.details.map((line, i) => (
              <DetailRow key={i} line={line} />
            ))}
          </dl>
        </div>
      ) : null}
    </li>
  );
}

function DetailRow({ line }: { line: DetailLine }) {
  return (
    <>
      <dt>{line.label}</dt>
      <dd>{line.text}</dd>
    </>
  );
}

function OutcomeLine({ outcome }: { outcome: ImportOutcome }) {
  if (outcome.status === "created" && outcome.monitor !== undefined) {
    return (
      <p>
        <strong>Created:</strong> <a href={`/monitors/${encodeURIComponent(outcome.monitor.id)}`}>{outcome.name}</a>
        {outcome.recovered ? " (found on Canary after the error; not created twice)" : ""}
        {outcome.pausedRequired ? (outcome.paused ? " · paused" : ` · not paused: ${outcome.pauseError ?? "unknown error"}`) : ""}
      </p>
    );
  }
  if (outcome.status === "unknown") {
    return (
      <p>
        <strong>Unknown:</strong> {outcome.name}. Canary did not answer, so it is not known yet whether it was created. Checking the list will tell.
      </p>
    );
  }
  if (outcome.status === "refused") {
    return (
      <p>
        <strong class="cn-is-down">Refused:</strong> {outcome.name}. {refusalText(outcome)}
      </p>
    );
  }
  if (outcome.status === "skipped") {
    return (
      <p>
        <strong>Not imported:</strong> {outcome.name}. {outcome.skipReason ?? "Skipped."}
      </p>
    );
  }
  return (
    <p>
      <strong>Not tried yet:</strong> {outcome.name}.
    </p>
  );
}

function SenderChanges({ run }: { run: ImportRun }) {
  const created = run.outcomes
    .map((outcome, i) => ({ outcome, request: run.requests[i]! }))
    .filter(({ outcome }) => outcome.status === "created" && outcome.monitor !== undefined && outcome.monitor.type === "push");
  if (created.length === 0) return null;
  const joined = created.some(({ request }) => request.joinedPair !== null);
  return (
    <fieldset class="cn-fieldset">
      <legend>What senders must change</legend>
      {joined ? (
        <p class="cn-hint">
          Switch the main sender before the Health sender. Otherwise a Health failure that arrives before the first main push shows as degraded and never sends an alert.
        </p>
      ) : null}
      {created.map(({ outcome, request }) => {
        const monitor = outcome.monitor!;
        const tokenKept = request.body.push_token !== undefined && request.body.push_token === monitor.push_token;
        const joinedPair = request.joinedPair;
        return (
          <div class="cn-stack" key={monitor.id}>
            {joinedPair !== null ? (
              <p>
                <strong>{joinedPair.mainName}:</strong>{" "}
                {tokenKept
                  ? "the main sender only needs to change the host to Canary; its token is unchanged."
                  : "the main sender must change the host to Canary and use the new token below."}{" "}
                {joinedPair.senderAction}
              </p>
            ) : (
              <p>
                <strong>{outcome.name}:</strong>{" "}
                {tokenKept
                  ? "senders only need to change the host to Canary; the token is unchanged."
                  : "senders must change the host to Canary and use the new token below."}
              </p>
            )}
            <HowToPush token={monitor.push_token} />
          </div>
        );
      })}
    </fieldset>
  );
}

function ImportResult({
  run,
  preview,
  plan,
  phase,
  busy,
  editing,
  corrections,
  onEditing,
  onCorrection,
  onRetry,
  onSkip,
  onRestart,
}: {
  run: ImportRun;
  preview: KumaPreview;
  plan: ImportPlanView | undefined;
  phase: "finished" | "finished-refused";
  busy: boolean;
  editing: number | null;
  corrections: Record<number, Correction>;
  onEditing(index: number | null): void;
  onCorrection(index: number, patch: Partial<Correction>): void;
  onRetry(index: number, corrected?: Correction): void;
  onSkip(index: number): void;
  onRestart(): void;
}) {
  const created = run.outcomes
    .map((outcome, i) => ({ outcome, request: run.requests[i]! }))
    .filter((x) => x.outcome.status === "created" && x.outcome.monitor !== undefined);
  const refused = run.outcomes
    .map((outcome, i) => ({ outcome, request: run.requests[i]!, i }))
    .filter((x) => x.outcome.status === "refused");
  const skipped = run.outcomes
    .map((outcome, i) => ({ outcome, request: run.requests[i]!, i }))
    .filter((x) => x.outcome.status === "skipped");
  const joinedPairs = plan?.joinedPairs ?? [];

  const leftOut: string[] = [];
  const add = (line: string) => {
    if (!leftOut.includes(line)) leftOut.push(line);
  };
  add("Monitor history is not imported.");
  for (const gap of preview.gaps) add(plainGap(gap));
  for (const { outcome } of created) {
    for (const sourceId of outcome.sourceIds) {
      const monitor = preview.monitors.find((m) => m.sourceId === sourceId);
      if (!monitor) continue;
      if (monitor.pairRole === "health" && monitor.pairId !== null && joinedPairs.some((p) => p.id === monitor.pairId)) continue;
      for (const gap of monitor.gaps) {
        if (gap.startsWith("This monitor is paused in Uptime Kuma.")) continue;
        if (gap.startsWith("Status-page groups not imported") && preview.gaps.some((g) => g.startsWith("Status-page groups are not imported"))) continue;
        add(`${monitor.name}: ${plainGap(gap)}`);
      }
    }
  }
  for (const { request } of created) {
    for (const gap of request.joinedPair?.droppedFromHealth ?? []) add(`${request.joinedPair?.mainName ?? request.body.name}: ${plainGap(gap)}`);
    if (request.joinedPair?.notificationAction) add(`${request.joinedPair.mainName}: ${request.joinedPair.notificationAction}`);
  }
  for (const item of plan?.skipped ?? []) {
    const monitor = preview.monitors.find((m) => m.sourceId === item.sourceId);
    add(`${item.name}: ${monitor ? plainSkipReason(monitor) : item.reason}`);
  }
  for (const item of plan?.notSelected ?? []) add(`${item.name}: ${item.reason}`);
  for (const { outcome } of skipped) add(`${outcome.name}: ${outcome.skipReason ?? "Skipped."}`);

  const warnings: string[] = [];
  const addWarning = (line: string) => {
    if (!warnings.includes(line)) warnings.push(line);
  };
  for (const warning of preview.warnings) {
    if (/history is not imported/i.test(warning) || warning.startsWith("This import") || warning.startsWith("This plan")) continue;
    addWarning(preview.monitors[0] ? plainWarning(warning, preview.monitors[0], preview.target) : warning);
  }
  for (const { outcome } of created) {
    for (const sourceId of outcome.sourceIds) {
      const monitor = preview.monitors.find((m) => m.sourceId === sourceId);
      if (!monitor) continue;
      if (monitor.pairRole === "health" && monitor.pairId !== null && joinedPairs.some((p) => p.id === monitor.pairId)) continue;
      for (const warning of monitor.warnings) addWarning(`${monitor.name}: ${plainWarning(warning, monitor, preview.target)}`);
    }
  }

  return (
    <div class="cn-stack">
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            {PHASE_TEXT[phase]}
          </h1>
          <p class="cn-lead">
            {refused.length > 0
              ? `Created ${created.length} ${created.length === 1 ? "monitor" : "monitors"}; ${refused.length} ${refused.length === 1 ? "was" : "were"} refused.`
              : `Created ${created.length} ${created.length === 1 ? "monitor" : "monitors"} from ${formatName(preview.sourceFormat)}.`}
          </p>
        </div>
        <a class="cn-btn cn-btn-outline" href="/">
          Back to monitors
        </a>
      </div>

      {refused.length > 0 ? (
        <fieldset class="cn-fieldset">
          <legend>Refused monitors</legend>
          <p class="cn-hint">Fix one and try again, try it as it is, or skip it. Nothing already created is created again.</p>
          {refused.map(({ outcome, request, i }) => {
            const correction = corrections[i] ?? {};
            const isEditing = editing === i;
            const body = request.body;
            return (
              <div class="cn-stack" key={i}>
                <div class="cn-row-actions cn-import-refused-row">
                  <div class="cn-window-who">
                    <h2 class="cn-h2">{outcome.name}</h2>
                    <p class="cn-hint cn-is-down">{refusalText(outcome)}</p>
                  </div>
                  <div class="cn-row-actions">
                    <button type="button" class="cn-btn cn-btn-outline" disabled={busy} onClick={() => onRetry(i)}>
                      Retry
                    </button>
                    <button type="button" class="cn-btn cn-btn-outline" disabled={busy} onClick={() => onEditing(isEditing ? null : i)}>
                      {isEditing ? "Cancel change" : "Change"}
                    </button>
                    <button type="button" class="cn-btn cn-btn-text" disabled={busy} onClick={() => onSkip(i)}>
                      Skip
                    </button>
                  </div>
                </div>
                {isEditing ? (
                  <div class="cn-card cn-stack cn-import-fix">
                    <div class="cn-field-row">
                      <div class="cn-field">
                        <label for={`fix-interval-${i}`}>Check every (seconds)</label>
                        <input
                          class="cn-input"
                          id={`fix-interval-${i}`}
                          type="number"
                          min="1"
                          inputMode="numeric"
                          value={correction.interval_seconds ?? body.interval_seconds}
                          onInput={(e) => onCorrection(i, { interval_seconds: Number(e.currentTarget.value) })}
                        />
                      </div>
                      {body.type === "pull" ? (
                        <label class="cn-choice cn-import-check">
                          <input
                            type="checkbox"
                            checked={correction.follow_redirects ?? body.follow_redirects === true}
                            onChange={(e) => onCorrection(i, { follow_redirects: e.currentTarget.checked })}
                          />
                          <span>
                            Follow redirects
                            <small>Off: an address that redirects shows as down; each check counts as 1 instead of 4.</small>
                          </span>
                        </label>
                      ) : null}
                      {body.push_token !== undefined ? (
                        <label class="cn-choice cn-import-check">
                          <input
                            type="checkbox"
                            checked={correction.new_push_token === true}
                            onChange={(e) => onCorrection(i, { new_push_token: e.currentTarget.checked })}
                          />
                          <span>
                            Use a new push token
                            <small>For a token already used by another monitor. Senders must update the token.</small>
                          </span>
                        </label>
                      ) : null}
                    </div>
                    {body.notify_type !== undefined ? (
                      <div class="cn-stack">
                        <label class="cn-choice cn-import-check">
                          <input
                            type="checkbox"
                            checked={correction.keep_alert !== false}
                            onChange={(e) => onCorrection(i, { keep_alert: e.currentTarget.checked })}
                          />
                          <span>
                            Keep the alert channel
                            <small>Uncheck to import this monitor without alerts, then add a channel later.</small>
                          </span>
                        </label>
                        {correction.keep_alert !== false && body.notify_type === "telegram" ? (
                          <div class="cn-field-row">
                            <div class="cn-field">
                              <label for={`fix-token-${i}`}>New Telegram bot token</label>
                              <input
                                class="cn-input cn-mono"
                                id={`fix-token-${i}`}
                                type="password"
                                autoComplete="off"
                                placeholder="Leave blank to keep the one from the file"
                                onInput={(e) => onCorrection(i, { bot_token: e.currentTarget.value })}
                              />
                            </div>
                            <div class="cn-field">
                              <label for={`fix-chat-${i}`}>Chat ID</label>
                              <input
                                class="cn-input cn-mono"
                                id={`fix-chat-${i}`}
                                value={correction.chat_id ?? body.notify_telegram_chat_id ?? ""}
                                onInput={(e) => onCorrection(i, { chat_id: e.currentTarget.value })}
                              />
                            </div>
                          </div>
                        ) : null}
                        {correction.keep_alert !== false && body.notify_type === "webhook" ? (
                          <div class="cn-field">
                            <label for={`fix-hook-${i}`}>New webhook address</label>
                            <input
                              class="cn-input cn-mono"
                              id={`fix-hook-${i}`}
                              type="password"
                              autoComplete="off"
                              placeholder="Leave blank to keep the one from the file"
                              onInput={(e) => onCorrection(i, { webhook_url: e.currentTarget.value })}
                            />
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                    <div class="cn-row-actions">
                      <button type="button" class="cn-btn cn-btn-primary" disabled={busy} onClick={() => onRetry(i, correction)}>
                        Apply and retry
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </fieldset>
      ) : null}

      <SenderChanges run={run} />

      <fieldset class="cn-fieldset">
        <legend>Created</legend>
        <ul class="cn-list">
          {created.map(({ outcome }) => (
            <li key={outcome.monitor!.id}>
              <span>
                <a href={`/monitors/${encodeURIComponent(outcome.monitor!.id)}`}>{outcome.name}</a>
              </span>
              <span class="cn-data">
                {outcome.monitor!.type === "push" ? "Push" : "Web"}
                {outcome.pausedRequired ? (outcome.paused ? " · paused" : " · not paused") : ""}
              </span>
            </li>
          ))}
        </ul>
      </fieldset>

      <fieldset class="cn-fieldset">
        <legend>Not imported</legend>
        <ul class="cn-list">
          {leftOut.map((line, i) => (
            <li key={i}>
              <span>{line}</span>
            </li>
          ))}
        </ul>
      </fieldset>

      {warnings.length > 0 ? (
        <fieldset class="cn-fieldset">
          <legend>Notes</legend>
          <ul class="cn-list">
            {warnings.map((line, i) => (
              <li key={i}>
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </fieldset>
      ) : null}

      <div class="cn-row-actions">
        <button type="button" class="cn-btn cn-btn-outline" onClick={onRestart}>
          Import another file
        </button>
        <a class="cn-btn cn-btn-text" href="/">
          Back to monitors
        </a>
      </div>
    </div>
  );
}
