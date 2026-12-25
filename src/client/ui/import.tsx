// The Uptime Kuma import page: choose a file, check the compact list grouped
// by what the person must do, import one monitor at a time, and see what to
// change next. The page's rules live in ImportController.

import { Fragment } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import { api, problemText } from "../lib/api.ts";
import { copyText } from "../lib/copy.ts";
import { ImportController } from "../lib/import-page.ts";
import {
  HEADER_BYTES,
  PHASE_TEXT,
  fileSizeProblem,
  startsWithSqliteHeader,
  type Correction,
  type ImportOutcome,
  type ImportRun,
} from "../lib/import.ts";
import {
  GROUP_ORDER,
  GROUP_TITLE,
  certificateExpiryLine,
  monitorTypeLabel,
  pushTokenChoiceNote,
  type DetailLine,
  type LeftOutMonitor,
  type MonitorView,
  type SenderRow,
} from "../lib/import-view.ts";
import { kindName } from "../lib/monitor.ts";
import type { Actions, Data } from "./app.tsx";
import { Switch } from "./fields.tsx";
import { Chip, Notice } from "./parts.tsx";
import { KumaImportError, readKumaSnapshot, type ImportTarget, type KumaPreview } from "../../import/kuma.ts";

interface Loaded {
  fileName: string;
  size: number;
  snapshot: Parameters<ImportController["setSnapshot"]>[0];
}

const GUIDE_URL = "https://github.com/theaakashb/Canary/blob/main/docs/import.md";

// The controller and the chosen file's name stay alive while the person visits
// another page, so a running import is not lost or repeated on the way back.
let sharedController: ImportController | null = null;
let sharedNotify: (() => void) | null = null;
let sharedActions: Actions | null = null;
let sharedLoaded: Loaded | null = null;
let sharedSignInTick: number | null = null;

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

const NEW_ADDRESS = { webhook: "New webhook address", discord: "New Discord webhook address", ntfy: "New topic address", gotify: "New server address" };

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
  const target: ImportTarget = data.installation?.platform ?? "cloudflare";
  const [, setTick] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | undefined>(() => sharedLoaded ?? undefined);
  const [reading, setReading] = useState<string>();
  const [fileProblem, setFileProblem] = useState<string>();
  const [openDetails, setOpenDetails] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<number | null>(null);
  const [draftCorrections, setDraftCorrections] = useState<Record<number, Correction>>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const stoppedRef = useRef<HTMLDivElement>(null);
  sharedActions = actions;
  sharedNotify = () => setTick((t) => t + 1);
  if (sharedController === null) {
    sharedController = new ImportController({
      api: {
        create: (body) => api.create(body as unknown as Record<string, unknown>),
        pause: (id) => api.pause(id),
        list: () => api.monitors(),
      },
      target,
      origin: location.origin,
      existing: data.monitors ?? [],
      onUpdate: () => sharedNotify?.(),
      onCreated: (monitor) => sharedActions?.put(monitor),
      onSessionExpired: () => sharedActions?.sessionExpired(),
      onRefresh: () => void sharedActions?.refresh(),
      onInstallation: () => sharedActions?.loadInstallation(),
    });
  }
  const c = sharedController;
  useEffect(
    () => () => {
      sharedNotify = null;
    },
    [],
  );

  useEffect(() => {
    c.setExisting(data.monitors ?? []);
  }, [data.monitors]);

  useEffect(() => {
    c.setTarget(target);
  }, [target]);

  // After the session ends, signing in again carries on with the same run,
  // whether the person signed in over this page or from another page.
  useEffect(() => {
    if (sharedSignInTick === data.signInTick) return;
    sharedSignInTick = data.signInTick;
    void c.onSignIn();
  }, [data.signInTick]);

  const phase = c.phase();
  const showResult = c.showResult();
  const stop = c.run?.stop;

  // A stop in a long list comes into view and takes focus, so it is not missed.
  useEffect(() => {
    if (phase !== "stopped") return;
    const el = stoppedRef.current;
    if (!el) return;
    el.scrollIntoView({ block: "start" });
    el.focus({ preventScroll: true });
  }, [phase, stop?.kind]);

  function resetAll() {
    c.reset();
    sharedLoaded = null;
    setLoaded(undefined);
    setReading(undefined);
    setFileProblem(undefined);
    setOpenDetails(new Set());
    setEditing(null);
    setDraftCorrections({});
    if (fileInput.current) fileInput.current.value = "";
  }

  async function choose(file: File | undefined) {
    if (!file) return;
    c.reset();
    sharedLoaded = null;
    setFileProblem(undefined);
    setLoaded(undefined);
    setEditing(null);
    setDraftCorrections({});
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
      setOpenDetails(new Set());
      setEditing(null);
      setDraftCorrections({});
      c.setSnapshot(snapshot);
      const info = { fileName: file.name, size: file.size, snapshot };
      sharedLoaded = info;
      setLoaded(info);
    } catch (error) {
      if (error instanceof KumaImportError) setFileProblem(error.message);
      else setFileProblem(problemText(error));
    } finally {
      setReading(undefined);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  function toggleDetails(id: string) {
    setOpenDetails((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function startImport() {
    setEditing(null);
    void c.start();
  }

  function continueImport() {
    void c.continueRun();
  }

  function changeChoice() {
    c.changeChoice();
    setEditing(null);
    setDraftCorrections({});
  }

  if (showResult && c.run && c.runPreview) {
    return (
      <ImportResult
        run={c.run}
        preview={c.runPreview}
        phase={phase === "finished-refused" ? "finished-refused" : "finished"}
        busy={c.busy}
        editing={editing}
        corrections={draftCorrections}
        senderRows={c.resultSenderRows()}
        leftOut={c.resultLeftOut()}
        differences={c.resultDifferences()}
        onEditing={(index) => {
          setEditing(index);
          if (index !== null && draftCorrections[index] === undefined) setDraftCorrections((old) => ({ ...old, [index]: {} }));
        }}
        onCorrection={(index, patch) => setDraftCorrections((old) => ({ ...old, [index]: { ...(old[index] ?? {}), ...patch } }))}
        onRetry={(index, corrected) => {
          setEditing(null);
          void c.retryOutcome(index, corrected);
        }}
        onSkip={(index) => c.skipOutcome(index)}
        onRestart={resetAll}
        onChangeChoice={changeChoice}
      />
    );
  }

  const preview = c.preview;
  const current = c.current();
  const plan = current?.plan;
  const views = current?.views ?? [];
  const differences = current?.differences ?? [];
  const joinable = c.joinable();
  const frozen = c.busy || c.run !== undefined;
  const createMonitors = preview?.monitors.filter((m) => m.action === "create") ?? [];
  const telegramCount = createMonitors.filter((m) => m.secrets.telegramBotToken).length;
  const webhookCount = createMonitors.filter((m) => m.secrets.webhookUrl).length;
  const channelCount = createMonitors.filter((m) => m.secrets.alertChannel).length;
  const queryCount = createMonitors.filter((m) => m.secrets.urlQuery).length;
  const pushTokenCount = createMonitors.filter((m) => m.secrets.pushToken).length;
  const hasAlertChoice = telegramCount + webhookCount + channelCount + queryCount > 0;
  const hasPushChoice = pushTokenCount > 0;
  const currentOutcome = c.busy && c.run ? c.run.outcomes.find((o) => o.status === "pending") : undefined;
  const noAlerts = c.withoutAlerts();
  const certExpiry = preview && plan ? certificateExpiryLine(preview, plan.requests.map((r) => r.sourceIds[0]!)) : null;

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
              Is Uptime Kuma still running? Read how to{" "}
              <a href={GUIDE_URL} target="_blank" rel="noreferrer">
                copy kuma.db safely
              </a>{" "}
              first. The file stays in this browser.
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
                    c.includeSecrets
                      ? "Alert channels from the file are added to the monitors, with their addresses and tokens."
                      : "Alert channels from the file are left out."
                  }
                  checked={c.includeSecrets}
                  disabled={frozen}
                  onChange={(v) => c.setIncludeSecrets(v)}
                />
              ) : null}
              {hasPushChoice ? (
                <Switch
                  label="Keep push tokens"
                  note={pushTokenChoiceNote(c.keepPushTokens)}
                  checked={c.keepPushTokens}
                  disabled={frozen}
                  onChange={(v) => c.setKeepPushTokens(v)}
                />
              ) : null}
            </section>
          ) : null}

          {!plan.budget.ok && plan.budget.over !== null ? (
            <Notice
              lead={`Over the Cloudflare limit: ${plan.budget.overRateText ?? ""} ${
                plan.budget.over === "pull" ? "web checks" : plan.budget.over === "total" ? "results" : "keyword checks"
              } a minute.`}
              problem
              alert
            >
              <span>
                {plan.budget.over === "keyword"
                  ? `Canary allows ${plan.budget.keywordLimit} keyword checks a minute. ${usageText(plan.budget.keywordUsed)} are in use now and this import would take it to ${plan.budget.overRateText} a minute. Untick some keyword or JSON monitors below.`
                  : `Cloudflare allows ${plan.budget.over === "pull" ? plan.budget.pullLimit : plan.budget.totalLimit} ${
                      plan.budget.over === "pull" ? "web checks" : "results"
                    } a minute. ${usageText(plan.budget.over === "pull" ? plan.budget.pullUsed : plan.budget.totalUsed)} are in use now and this import would take it to ${plan.budget.overRateText} a minute. Untick some monitors below${
                      plan.budget.redirecting > 0
                        ? `, or stop following redirects on ${countText(plan.budget.redirecting, "web monitor")}: an address that redirects will then show as down, and each check counts as 1 instead of 4.`
                        : "."
                    }`}
              </span>
              {plan.budget.over !== "keyword" && plan.budget.redirecting > 0 ? (
                <div class="cn-row-actions">
                  <button type="button" class="cn-btn cn-btn-outline" disabled={frozen} onClick={() => c.stopAllRedirects()}>
                    Stop following redirects on {countText(plan.budget.redirecting, "monitor")}
                  </button>
                  {c.noRedirect.size > 0 ? (
                    <button type="button" class="cn-btn cn-btn-text" disabled={frozen} onClick={() => c.clearRedirects()}>
                      Follow redirects again
                    </button>
                  ) : null}
                </div>
              ) : c.noRedirect.size > 0 ? (
                <div class="cn-row-actions">
                  <button type="button" class="cn-btn cn-btn-text" disabled={frozen} onClick={() => c.clearRedirects()}>
                    Follow redirects again
                  </button>
                </div>
              ) : null}
            </Notice>
          ) : null}

          {plan.budget.ok && c.noRedirect.size > 0 ? (
            <div class="cn-row-actions">
              <span class="cn-hint">
                Not following redirects on {countText(c.noRedirect.size, "web monitor")}. An address that redirects will show as down.
              </span>
              <button type="button" class="cn-btn cn-btn-text" disabled={frozen} onClick={() => c.clearRedirects()}>
                Follow redirects again
              </button>
            </div>
          ) : null}

          {noAlerts > 0 ? <p class="cn-hint cn-import-no-alerts">{countText(noAlerts, "monitor")} will have no alerts.</p> : null}
          {certExpiry !== null ? <p class="cn-hint cn-import-no-alerts">{certExpiry}</p> : null}

          <section class="cn-table-card cn-import-card" aria-label="Monitors in this file">
            {GROUP_ORDER.map((group) => {
              const list = views.filter((view) => view.group === group);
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
                        selected={c.selected.has(view.monitor.sourceId)}
                        noRedirect={c.noRedirect.has(view.monitor.sourceId)}
                        joinable={view.pair !== null && joinable.has(view.pair.id)}
                        detailsOpen={openDetails.has(view.monitor.sourceId)}
                        progress={c.progressFor(view.monitor.sourceId)}
                        onToggle={() => c.toggleMonitor(view.monitor.sourceId)}
                        onPair={() => view.pair && c.togglePair(view.pair.id)}
                        onRedirects={() => c.toggleRedirects(view.monitor.sourceId)}
                        onDetails={() => toggleDetails(view.monitor.sourceId)}
                      />
                    ))}
                  </ul>
                </div>
              );
            })}
          </section>

          <details class="cn-more cn-import-differences">
            <summary class="cn-btn cn-btn-text">What's different from Uptime Kuma</summary>
            <div class="cn-more-body">
              {differences.length > 0 ? (
                <ul class="cn-list">
                  {differences.map((line, i) => (
                    <li key={i}>
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p class="cn-soft">Nothing is different for the monitors you chose.</p>
              )}
            </div>
          </details>

          {c.run && phase === "stopped" ? (
            <section class="cn-stack" aria-label="Import stopped" ref={stoppedRef} tabIndex={-1}>
              <Notice lead={`${PHASE_TEXT[phase]}.`} problem alert>
                {stop?.message ?? "The import stopped before every monitor was tried."} Created {createdOutcomesCount(c.run)}, refused{" "}
                {c.run.outcomes.filter((o) => o.status === "refused").length}, unknown{" "}
                {c.run.outcomes.filter((o) => o.status === "unknown").length}, not tried{" "}
                {c.run.outcomes.filter((o) => o.status === "pending").length}.
              </Notice>
              <div class="cn-row-actions">
                {stop?.kind === "session" ? (
                  <button type="button" class="cn-btn cn-btn-primary" disabled={c.busy} onClick={() => actions.sessionExpired()}>
                    Sign in again
                  </button>
                ) : (
                  <button type="button" class="cn-btn cn-btn-primary" disabled={c.busy} onClick={continueImport}>
                    {c.busy ? "Importing…" : "Check the list and continue"}
                  </button>
                )}
                {c.run.outcomes.some((o) => o.status === "unknown") ? (
                  <button type="button" class="cn-btn cn-btn-outline" disabled={c.busy} onClick={() => void c.skipStopped()}>
                    Skip this monitor and continue
                  </button>
                ) : null}
                <button type="button" class="cn-btn cn-btn-text" disabled={c.busy} onClick={changeChoice}>
                  Change my choice
                </button>
              </div>
              <p class="cn-hint">The monitor list is read again first, so nothing is created twice.</p>
              <div class="cn-card-list">
                {c.run.outcomes.map((outcome, i) => (
                  <OutcomeLine key={i} outcome={outcome} />
                ))}
              </div>
              <SenderTodo rows={c.resultSenderRows()} />
            </section>
          ) : null}

          {!c.run || c.busy ? (
            <div class="cn-import-bar">
              {c.busy ? (
                <div class="cn-row-actions cn-import-bar-row">
                  <span class="cn-btn cn-btn-primary" aria-disabled="true">
                    Importing…
                  </span>
                  <span class="cn-hint" role="status">
                    {currentOutcome
                      ? `Importing ${c.run ? c.run.outcomes.indexOf(currentOutcome) + 1 : 1} of ${c.run?.outcomes.length ?? 0}: ${currentOutcome.name}…`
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

function createdOutcomesCount(run: ImportRun): number {
  return run.outcomes.filter((o) => o.status === "created").length;
}

function MonitorRow({
  view,
  frozen,
  selected,
  noRedirect,
  joinable,
  detailsOpen,
  progress,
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
  progress: string | null;
  onToggle(): void;
  onPair(): void;
  onRedirects(): void;
  onDetails(): void;
}) {
  const m = view.monitor;
  const isCreate = m.action === "create";
  const typeLabel = monitorTypeLabel(m);
  const canChooseRedirects = isCreate && m.draft?.type === "pull" && m.draft.follow_redirects === true && m.pairRole !== "health";
  return (
    <li class="cn-import-item">
      <div class="cn-import-row">
        <label class="cn-import-tick">
          <input
            type="checkbox"
            checked={isCreate && selected && progress !== "Already in Canary"}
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
          {progress !== null ? (
            <span class="cn-import-note cn-import-progress">{progress}</span>
          ) : (
            <>
              {view.pair !== null && m.pairRole === "main" ? (
                <label class="cn-import-pair">
                  <input type="checkbox" checked={view.pairJoined} disabled={!joinable || frozen || view.pairBlockedByMain} onChange={onPair} />
                  <span>Combine with “{view.pair.healthName}”?</span>
                </label>
              ) : null}
              {view.note ? <span class="cn-import-note">{view.note}</span> : null}
              {view.pairJoined && view.alertDropped !== null && view.pair !== null && m.pairRole === "health" ? (
                <button type="button" class="cn-btn cn-btn-text" disabled={frozen} onClick={onPair}>
                  Don't combine
                </button>
              ) : null}
            </>
          )}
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
        <strong>Unknown:</strong> {outcome.name}. Canary did not answer clearly, so it is not known yet whether it was created. Checking the list will tell.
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

function CopyField({ label, address, name }: { label: string; address: string; name: string }) {
  const [said, setSaid] = useState<string>();
  const [revealed, setRevealed] = useState(false);
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!revealed) return;
    field.current?.focus();
    field.current?.select();
  }, [revealed]);
  async function copy() {
    const result = await copyText(address);
    if (result === "manual") {
      setSaid(undefined);
      setRevealed(true);
    } else {
      setRevealed(false);
      setSaid("Copied.");
    }
  }
  return (
    <span class="cn-import-copy">
      <button type="button" class="cn-btn cn-btn-outline" onClick={() => void copy()}>
        {label}
        <span class="cn-sr"> for {name}</span>
      </button>
      {said ? (
        <span class="cn-hint" role="status">
          {said}
        </span>
      ) : null}
      {revealed ? (
        <span class="cn-field cn-import-copy-manual">
          <input
            ref={field}
            id={id}
            class="cn-input cn-mono"
            readOnly
            value={address}
            aria-label={`Command for ${name}`}
            onFocus={(e) => e.currentTarget.select()}
            onClick={(e) => e.currentTarget.select()}
          />
          <span class="cn-hint">This browser did not let the page copy. Select the command and copy it by hand.</span>
        </span>
      ) : null}
    </span>
  );
}

function SenderTodo({ rows }: { rows: SenderRow[] }) {
  if (rows.length === 0) return null;
  const hasPair = rows.some((row) => row.step !== null);
  return (
    <fieldset class="cn-fieldset">
      <legend>What senders must change</legend>
      {hasPair ? (
        <p class="cn-hint">
          Change the main sender first: until the main monitor has heard from its sender, a health problem shows as degraded and sends no alert.{" "}
          <a href={`${GUIDE_URL}#what-senders-must-change`} target="_blank" rel="noreferrer">
            How these push addresses work
          </a>
        </p>
      ) : null}
      <p class="cn-hint">If your script also reports failures, keep its status and msg and change only the address.</p>
      <ul class="cn-list cn-import-todo">
        {rows.map((row) => (
          <li key={row.key}>
            <span class="cn-import-todo-line">
              {row.step !== null ? <strong>{row.step}. </strong> : null}
              <strong>{row.name}:</strong>{" "}
              {row.parts.map((part, i) => (
                <Fragment key={i}>
                  {i > 0 ? " " : null}
                  {part.text}{" "}
                  <CopyField label={part.copyLabel} address={part.address} name={row.name} />
                </Fragment>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

function ImportResult({
  run,
  preview,
  phase,
  busy,
  editing,
  corrections,
  senderRows,
  leftOut,
  differences,
  onEditing,
  onCorrection,
  onRetry,
  onSkip,
  onRestart,
  onChangeChoice,
}: {
  run: ImportRun;
  preview: KumaPreview;
  phase: "finished" | "finished-refused";
  busy: boolean;
  editing: number | null;
  corrections: Record<number, Correction>;
  senderRows: SenderRow[];
  leftOut: LeftOutMonitor[];
  differences: string[];
  onEditing(index: number | null): void;
  onCorrection(index: number, patch: Partial<Correction>): void;
  onRetry(index: number, corrected?: Correction): void;
  onSkip(index: number): void;
  onRestart(): void;
  onChangeChoice(): void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const el = heading.current;
    if (!el) return;
    el.scrollIntoView({ block: "start" });
    el.focus({ preventScroll: true });
  }, []);

  const created = run.outcomes
    .map((outcome, i) => ({ outcome, request: run.requests[i]! }))
    .filter((x) => x.outcome.status === "created" && x.outcome.monitor !== undefined);
  const refused = run.outcomes
    .map((outcome, i) => ({ outcome, request: run.requests[i]!, i }))
    .filter((x) => x.outcome.status === "refused");

  return (
    <div class="cn-stack">
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" ref={heading} tabIndex={-1}>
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
                      {body.type === "pull" && body.follow_redirects !== undefined ? (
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
                            <small>Untick to import this monitor without alerts, then add a channel later.</small>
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
                        {correction.keep_alert !== false && body.notify_type !== "telegram" ? (
                          <div class="cn-field-row">
                            <div class="cn-field">
                              <label for={`fix-hook-${i}`}>{NEW_ADDRESS[body.notify_type]}</label>
                              <input
                                class="cn-input cn-mono"
                                id={`fix-hook-${i}`}
                                type="password"
                                autoComplete="off"
                                placeholder="Leave blank to keep the one from the file"
                                onInput={(e) => onCorrection(i, { webhook_url: e.currentTarget.value })}
                              />
                            </div>
                            {body.notify_type === "ntfy" || body.notify_type === "gotify" ? (
                              <div class="cn-field">
                                <label for={`fix-alert-token-${i}`}>New {body.notify_type === "ntfy" ? "access" : "app"} token</label>
                                <input
                                  class="cn-input cn-mono"
                                  id={`fix-alert-token-${i}`}
                                  type="password"
                                  autoComplete="off"
                                  placeholder="Kept only for the same server"
                                  onInput={(e) => onCorrection(i, { alert_token: e.currentTarget.value })}
                                />
                              </div>
                            ) : null}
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

      <SenderTodo rows={senderRows} />

      <fieldset class="cn-fieldset">
        <legend>Created</legend>
        <ul class="cn-list">
          {created.map(({ outcome }) => (
            <li key={outcome.monitor!.id}>
              <span>
                <a href={`/monitors/${encodeURIComponent(outcome.monitor!.id)}`}>{outcome.name}</a>
              </span>
              <span class="cn-data">
                {kindName(outcome.monitor!)}
                {outcome.pausedRequired ? (outcome.paused ? " · paused" : " · not paused") : ""}
              </span>
            </li>
          ))}
        </ul>
      </fieldset>

      <fieldset class="cn-fieldset">
        <legend>Not imported</legend>
        {leftOut.length > 0 ? (
          <ul class="cn-list">
            {leftOut.map((item, i) => (
              <li key={i}>
                <span>
                  <strong>{item.name}:</strong> {item.reason}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p class="cn-soft">No monitors were left out.</p>
        )}
      </fieldset>

      <details class="cn-more cn-import-differences">
        <summary class="cn-btn cn-btn-text">What's different from Uptime Kuma</summary>
        <div class="cn-more-body">
          {differences.length > 0 ? (
            <ul class="cn-list">
              {differences.map((line, i) => (
                <li key={i}>
                  <span>{line}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p class="cn-soft">No differences.</p>
          )}
        </div>
      </details>

      <div class="cn-row-actions">
        <button type="button" class="cn-btn cn-btn-outline" onClick={onRestart}>
          Import another file
        </button>
        <button type="button" class="cn-btn cn-btn-text" onClick={onChangeChoice}>
          Change my choice
        </button>
        <a class="cn-btn cn-btn-text" href="/">
          Back to monitors
        </a>
      </div>
    </div>
  );
}
