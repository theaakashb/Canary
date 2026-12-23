// The Uptime Kuma import page: choose a kuma.db or a v1 JSON backup, preview
// every monitor, choose what to create, import one at a time, and see what
// was created and what still needs changing.

import { useMemo, useRef, useState } from "preact/hooks";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import { api, problemText } from "../lib/api.ts";
import { every } from "../lib/format.ts";
import {
  HEADER_BYTES,
  allImported,
  createImportRun,
  defaultSelection,
  duplicateReason,
  fileSizeProblem,
  joinablePairs,
  planImport,
  remainingCount,
  runImport,
  startsWithSqliteHeader,
  type ImportPlanView,
  type ImportRun,
} from "../lib/import.ts";
import type { Actions, Data } from "./app.tsx";
import { Switch } from "./fields.tsx";
import { Chip, Notice } from "./parts.tsx";
import { HowToPush } from "./side.tsx";
import {
  KUMA_EXPORT_GUIDANCE,
  KumaImportError,
  buildPreview,
  importLimitsFor,
  readKumaSnapshot,
  type ImportTarget,
  type KumaPreview,
  type MonitorPreview,
  type RawSnapshot,
} from "../../import/kuma.ts";

interface Loaded {
  fileName: string;
  size: number;
  snapshot: RawSnapshot;
}

function bytesText(size: number): string {
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

function intervalText(seconds: number): string {
  return seconds === 60 ? "1 minute" : every(seconds);
}

function formatName(format: KumaPreview["sourceFormat"]): string {
  if (format === "kuma-db-v1") return "Uptime Kuma database (v1)";
  if (format === "kuma-db-v2") return "Uptime Kuma database (v2)";
  return "Uptime Kuma v1 JSON backup";
}

function secretWords(monitor: MonitorPreview, includeSecrets: boolean, keepPushTokens: boolean): string[] {
  const s = monitor.secrets;
  const words: string[] = [];
  if (!includeSecrets) {
    if (s.telegramBotToken) words.push("Telegram bot token");
    if (s.webhookUrl) words.push("webhook address");
    if (s.basicAuth) words.push("basic auth password");
    if (s.headers) words.push("request headers");
    if (s.urlCredentials) words.push("URL credentials");
    if (s.urlQuery) words.push("URL query parameters");
    if (s.oauthClientSecret) words.push("OAuth client secret");
    if (s.clientCertificate) words.push("client certificate");
  }
  if (!keepPushTokens && s.pushToken) words.push("push token");
  return words;
}

function draftSummary(monitor: MonitorPreview): string {
  const d = monitor.draft;
  if (d === null) return "";
  const alert =
    d.notify_type === "telegram" ? "Telegram alert" : d.notify_type === "webhook" ? "Webhook alert" : "no alert channel";
  if (d.type === "push") {
    const wait =
      d.grace_seconds > 0
        ? `waits ${d.grace_seconds} s longer before counting it down`
        : "no grace period after a missed push";
    const token = d.push_token !== undefined ? "keeps its Uptime Kuma push token" : "gets a new push token";
    return `Push monitor · expects a push every ${every(d.interval_seconds)} · ${wait} · ${token} · ${alert}`;
  }
  const bits = [
    `Web monitor · checks ${d.url} every ${every(d.interval_seconds)}`,
    `timeout ${(d.timeout_ms ?? 0) / 1000} s`,
    d.follow_redirects ? "follows redirects" : "does not follow redirects",
  ];
  if (d.method !== undefined && d.method !== "GET") bits.push(`method ${d.method}`);
  if (d.expected_status !== undefined && d.expected_status !== null) bits.push(`expects HTTP ${d.expected_status}`);
  if (d.ignore_tls) bits.push("accepts unverified certificates");
  bits.push(alert);
  return bits.join(" · ");
}

function cloneRun(run: ImportRun): ImportRun {
  return {
    requests: run.requests,
    outcomes: run.outcomes.map((outcome) => ({ ...outcome })),
    baselineIds: new Set(run.baselineIds),
  };
}

export function ImportPage({ data, actions }: { data: Data; actions: Actions }) {
  const existing = data.monitors ?? [];
  const target: ImportTarget = data.installation?.platform ?? "cloudflare";
  const limits = importLimitsFor(target);
  const [loaded, setLoaded] = useState<Loaded>();
  const [reading, setReading] = useState<string>();
  const [fileProblem, setFileProblem] = useState<string>();
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [keepPushTokens, setKeepPushTokens] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [joined, setJoined] = useState<Set<string>>(new Set());
  const [run, setRun] = useState<ImportRun>();
  const [runPreview, setRunPreview] = useState<KumaPreview>();
  const [runPlan, setRunPlan] = useState<ImportPlanView>();
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const preview = useMemo(
    () => (loaded ? buildPreview(loaded.snapshot, { target, includeSecrets, includePushTokens: keepPushTokens }) : undefined),
    [loaded, target, includeSecrets, keepPushTokens],
  );
  const duplicates = useMemo(() => {
    const map = new Map<string, string>();
    if (!preview) return map;
    for (const monitor of preview.monitors) {
      const reason = duplicateReason(monitor, existing);
      if (reason !== null) map.set(monitor.sourceId, reason);
    }
    return map;
  }, [preview, existing]);
  const plan = useMemo(
    () => (preview ? planImport(preview, existing, selected, joined) : undefined),
    [preview, existing, selected, joined],
  );
  const joinable = useMemo(() => (preview ? joinablePairs(preview, selected) : new Set<string>()), [preview, selected]);

  function resetAll() {
    setLoaded(undefined);
    setReading(undefined);
    setFileProblem(undefined);
    setIncludeSecrets(false);
    setKeepPushTokens(false);
    setSelected(new Set());
    setJoined(new Set());
    setRun(undefined);
    setRunPreview(undefined);
    setRunPlan(undefined);
    setBusy(false);
    setFinished(false);
    if (fileInput.current) fileInput.current.value = "";
  }

  async function choose(file: File | undefined) {
    if (!file) return;
    setFileProblem(undefined);
    setLoaded(undefined);
    setRun(undefined);
    setRunPreview(undefined);
    setRunPlan(undefined);
    setFinished(false);
    setReading(file.name);
    try {
      // Read only the first bytes first: a very large file is refused at once
      // with a word and how to shrink a copy, instead of freezing the page.
      const head = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
      const sqlite = startsWithSqliteHeader(head);
      const sizeProblem = fileSizeProblem(file.size, sqlite);
      if (sizeProblem !== null) {
        setFileProblem(sizeProblem);
        return;
      }
      // Let the page paint the reading status before a large read starts.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const bytes = new Uint8Array(await file.arrayBuffer());
      const options = {
        target,
        includeSecrets: false,
        includePushTokens: false,
        sqlJsConfig: { locateFile: () => wasmUrl },
      };
      const snapshot = await readKumaSnapshot(bytes, options);
      const base = buildPreview(snapshot, { target, includeSecrets: false, includePushTokens: false });
      setIncludeSecrets(false);
      setKeepPushTokens(false);
      setJoined(new Set());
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

  async function execute(working: ImportRun) {
    setBusy(true);
    setRun(cloneRun(working));
    const putCreated = (current: ImportRun) => {
      for (const outcome of current.outcomes) {
        if (outcome.status === "created" && outcome.monitor !== undefined) actions.put(outcome.monitor);
      }
    };
    try {
      const finishedRun = await runImport(
        working,
        {
          create: (body) => api.create(body as unknown as Record<string, unknown>),
          pause: (id) => api.pause(id),
          list: () => api.monitors(),
        },
        (current) => {
          setRun(cloneRun(current));
          putCreated(current);
        },
      );
      setRun(cloneRun(finishedRun));
      putCreated(finishedRun);
      if (finishedRun.outcomes.some((o) => o.errorStatus === 401 || o.pauseErrorStatus === 401)) actions.sessionExpired();
      void actions.refresh();
      if (allImported(finishedRun)) setFinished(true);
    } finally {
      setBusy(false);
    }
  }

  function startImport() {
    if (!plan || !preview || plan.requests.length === 0 || busy) return;
    setRunPreview(preview);
    setRunPlan(plan);
    const working = createImportRun(plan.requests, existing);
    void execute(working);
  }

  function retry() {
    if (!run || busy) return;
    void execute(cloneRun(run));
  }

  if (finished && run && runPreview) {
    return <ImportResult run={run} preview={runPreview} plan={runPlan} onRestart={resetAll} />;
  }

  const secretMonitors = preview?.monitors.filter((m) => m.action === "create") ?? [];
  const telegramCount = secretMonitors.filter((m) => m.secrets.telegramBotToken).length;
  const webhookCount = secretMonitors.filter((m) => m.secrets.webhookUrl).length;
  const pushTokenCount = secretMonitors.filter((m) => m.secrets.pushToken).length;
  const otherSecretCount = secretMonitors.filter(
    (m) => m.secrets.basicAuth || m.secrets.headers || m.secrets.urlCredentials || m.secrets.urlQuery || m.secrets.oauthClientSecret || m.secrets.clientCertificate,
  ).length;
  const inst = data.installation ?? undefined;
  const minInterval = inst?.min_interval_seconds ?? limits.minIntervalSeconds;
  const maxTimeout = (inst?.max_timeout_ms ?? limits.maxTimeoutMs) / 1000;
  const frozen = busy || run !== undefined;

  return (
    <div class="cn-stack">
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            Import from Uptime Kuma
          </h1>
          <p class="cn-lead">
            Choose a <code>kuma.db</code> or a Uptime Kuma v1 JSON backup. The file is read in this browser and is never uploaded or stored; only the monitors you choose are sent to Canary.
          </p>
        </div>
        <a class="cn-btn cn-btn-text" href="/settings">
          Back to settings
        </a>
      </div>

      <fieldset class="cn-fieldset">
        <legend>1. Choose a file</legend>
        <div class="cn-field">
          <label for="import-file">Uptime Kuma file</label>
          <input
            ref={fileInput}
            class="cn-input"
            id="import-file"
            type="file"
            accept=".db,.sqlite,.sqlite3,.json,application/json,application/vnd.sqlite3,application/x-sqlite3"
            disabled={frozen}
            onChange={(e) => void choose(e.currentTarget.files?.[0])}
          />
          {loaded ? (
            <p class="cn-hint">
              {loaded.fileName} · {bytesText(loaded.size)} · {preview ? formatName(preview.sourceFormat) : ""}
            </p>
          ) : null}
          {reading ? (
            <p class="cn-hint" role="status">
              Reading {reading}… This can take a moment for a large database.
            </p>
          ) : null}
        </div>
        <p class="cn-hint">{KUMA_EXPORT_GUIDANCE}</p>
      </fieldset>

      {fileProblem ? (
        <Notice lead="Not loaded." problem alert>
          {fileProblem}
        </Notice>
      ) : null}

      {preview && plan ? (
        <>
          <section class="cn-metrics" aria-label="Preview summary">
            {(
              [
                ["In the file", preview.summary.total],
                ["Will be created", plan.requests.length],
                ["Not supported", preview.summary.skip],
                ["Suggested pairs", preview.pairSuggestions.length],
              ] as const
            ).map(([label, value]) => (
              <div class="cn-metric" key={label}>
                <div class="cn-metric-label">{label}</div>
                <div class="cn-metric-value">{value}</div>
              </div>
            ))}
          </section>

          <fieldset class="cn-fieldset">
            <legend>Limits of this installation</legend>
            <p class="cn-hint">These limits are applied in the preview below, not as errors at the end.</p>
            <dl class="cn-facts">
              <dt>Shortest interval</dt>
              <dd>{intervalText(minInterval)}</dd>
              <dt>Longest wait for an answer</dt>
              <dd>{`${maxTimeout} seconds`}</dd>
              <dt>Web checks a minute</dt>
              <dd>
                {limits.maxPullPerMinute === null
                  ? "No fixed budget; limited by the host"
                  : `${limits.maxPullPerMinute} checks a minute` +
                    (inst?.web_checks_per_minute?.allowed != null ? ` (${inst.web_checks_per_minute.used} used now)` : "")}
              </dd>
              <dt>Results a minute, web and push</dt>
              <dd>
                {limits.maxTotalPerMinute === null
                  ? "No fixed budget; limited by the host"
                  : `${limits.maxTotalPerMinute} results a minute` +
                    (inst?.results_per_minute?.allowed != null ? ` (${inst.results_per_minute.used} used now)` : "")}
              </dd>
              <dt>Private addresses</dt>
              <dd>{limits.allowPrivateTargets ? "Reachable" : "Not reachable from Cloudflare"}</dd>
              <dt>Unverified certificates</dt>
              <dd>{limits.target === "node" || inst?.unverified_certificates ? "Can be accepted per monitor" : "Never accepted"}</dd>
            </dl>
          </fieldset>

          <fieldset class="cn-fieldset">
            <legend>2. What to include</legend>
            <Switch
              label="Include alert secrets"
              note="Copies Telegram bot tokens and webhook addresses from the file into the new monitors. Without this, alert channels are not imported; you can add them later in Canary."
              checked={includeSecrets}
              disabled={frozen}
              onChange={setIncludeSecrets}
            />
            <Switch
              label="Keep push tokens"
              note="Push monitors keep their Uptime Kuma token, so senders only change the host address. Without this, Canary issues new tokens and every sender must be updated."
              checked={keepPushTokens}
              disabled={frozen}
              onChange={setKeepPushTokens}
            />
            <p class="cn-hint">
              {telegramCount + webhookCount + otherSecretCount > 0
                ? `This file has ${[
                    telegramCount ? `${telegramCount} Telegram bot token${telegramCount === 1 ? "" : "s"}` : "",
                    webhookCount ? `${webhookCount} webhook address${webhookCount === 1 ? "" : "es"}` : "",
                    otherSecretCount ? `${otherSecretCount} monitor${otherSecretCount === 1 ? "" : "s"} with other secrets` : "",
                  ]
                    .filter(Boolean)
                    .join(", ")}. ${
                    includeSecrets
                      ? "They will be sent to Canary with the monitors you import."
                      : "They are left out because “Include alert secrets” is off."
                  }`
                : "No alert secrets were found in this file."}{" "}
              {pushTokenCount > 0
                ? keepPushTokens
                  ? `${pushTokenCount} push token${pushTokenCount === 1 ? "" : "s"} will be kept; those senders change only the host.`
                  : `${pushTokenCount} push token${pushTokenCount === 1 ? "" : "s"} will be left out; those senders must change both the host and the token.`
                : ""}
            </p>
          </fieldset>

          {preview.warnings.length > 0 ? (
            <fieldset class="cn-fieldset">
              <legend>Warnings</legend>
              <ul class="cn-list">
                {preview.warnings.map((warning, i) => (
                  <li key={i}>
                    <span>{warning}</span>
                  </li>
                ))}
              </ul>
            </fieldset>
          ) : null}

          {preview.gaps.length > 0 ? (
            <fieldset class="cn-fieldset">
              <legend>Not imported from this file</legend>
              <ul class="cn-list">
                {preview.gaps.map((gap, i) => (
                  <li key={i}>
                    <span>{gap}</span>
                  </li>
                ))}
              </ul>
            </fieldset>
          ) : null}

          {preview.pairSuggestions.length > 0 ? (
            <fieldset class="cn-fieldset">
              <legend>Suggested pairs</legend>
              <p class="cn-hint">
                A monitor named “X” and one named “X Health” can become one monitor with a health sub-check. Nothing is merged unless you tick it here.
              </p>
              {preview.pairSuggestions.map((pair) => {
                const canJoin = joinable.has(pair.id);
                return (
                  <label class="cn-choice" key={pair.id}>
                    <input
                      type="checkbox"
                      checked={joined.has(pair.id) && canJoin}
                      disabled={!canJoin || frozen}
                      onChange={() => togglePair(pair.id)}
                    />
                    <span>
                      {`Join “${pair.mainName}” and “${pair.healthName}” into one monitor with a “${pair.subCheckName}” sub-check`}
                      <small>
                        Sub-check TTL: {pair.subCheckTtlSeconds} s. {pair.senderChange}
                      </small>
                      {!canJoin ? <small>Tick both monitors below to join them.</small> : null}
                    </span>
                  </label>
                );
              })}
            </fieldset>
          ) : null}

          <section class="cn-card-list" aria-label="Monitors in this file">
            <div>
              <h2 class="cn-h2">3. Monitors in this file</h2>
              <p class="cn-hint">Untick any monitor you do not want to create. Monitors already in Canary are marked and unticked.</p>
            </div>
            {preview.monitors.map((monitor) => {
              const duplicate = duplicates.get(monitor.sourceId);
              const isCreate = monitor.action === "create";
              const pairSuggestion = monitor.pairId ? preview.pairSuggestions.find((p) => p.id === monitor.pairId) : undefined;
              const pairIsJoined = monitor.pairId !== null && joined.has(monitor.pairId) && joinable.has(monitor.pairId);
              const leftOut = secretWords(monitor, includeSecrets, keepPushTokens);
              return (
                <div class="cn-stack" key={monitor.sourceId}>
                  <label class="cn-choice">
                    <input
                      type="checkbox"
                      checked={isCreate && selected.has(monitor.sourceId)}
                      disabled={!isCreate || frozen}
                      onChange={() => toggleMonitor(monitor.sourceId)}
                    />
                    <span>
                      <span>
                        {monitor.name} <Chip>{monitor.sourceType}</Chip>{" "}
                        {!isCreate ? <Chip down>Not supported</Chip> : null}
                        {duplicate ? <Chip down>Already in Canary</Chip> : null}
                        {pairSuggestion ? (
                          <Chip>
                            {monitor.pairRole === "main" ? "Pair main" : "Pair health"}
                            {pairIsJoined ? " · joined" : " · suggested"}
                          </Chip>
                        ) : null}
                      </span>
                      <small>
                        {!isCreate
                          ? (monitor.skipReason ?? "Not supported.")
                          : pairIsJoined && monitor.pairRole === "health"
                            ? `Not created separately: joined into “${pairSuggestion?.mainName ?? ""}” as the “${pairSuggestion?.subCheckName ?? "health"}” sub-check.`
                            : pairIsJoined && monitor.pairRole === "main"
                              ? `Created as one monitor; “${pairSuggestion?.healthName ?? ""}” becomes its “${pairSuggestion?.subCheckName ?? "health"}” sub-check.`
                              : draftSummary(monitor)}
                      </small>
                    </span>
                  </label>
                  {isCreate ? (
                    <>
                      {duplicate ? (
                        <p class="cn-hint cn-is-down">
                          {duplicate} Unticked by default; tick it to import it anyway.
                        </p>
                      ) : null}
                      {monitor.paused ? <p class="cn-hint">Paused in Uptime Kuma: it will be created and paused right away.</p> : null}
                      {leftOut.length > 0 ? <p class="cn-hint">{`Left out because not opted in: ${leftOut.join(", ")}.`}</p> : null}
                      {monitor.changes.length > 0 ? (
                        <ul class="cn-list">
                          {monitor.changes.map((change, i) => (
                            <li key={`c-${i}`}>
                              <span>{change.reason}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {monitor.warnings.length > 0 ? (
                        <ul class="cn-list">
                          {monitor.warnings.map((warning, i) => (
                            <li key={`w-${i}`}>
                              <span>{warning}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {monitor.gaps.length > 0 ? (
                        <ul class="cn-list">
                          {monitor.gaps.map((gap, i) => (
                            <li key={`g-${i}`}>
                              <span>{gap}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </>
                  ) : null}
                </div>
              );
            })}
          </section>

          {run ? (
            <RunProgress run={run} busy={busy} onRetry={retry} />
          ) : (
            <div class="cn-row-actions cn-form-actions">
              <button type="button" class="cn-btn cn-btn-primary" disabled={busy || plan.requests.length === 0} onClick={startImport}>
                {busy ? "Importing…" : `Import ${plan.requests.length} monitor${plan.requests.length === 1 ? "" : "s"}`}
              </button>
              <span class="cn-hint" role="status">
                {plan.requests.length === 0 ? "Tick at least one monitor to import." : "Monitors are created one at a time. If one fails, the rest are left for you to retry."}
              </span>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

function RunProgress({ run, busy, onRetry }: { run: ImportRun; busy: boolean; onRetry(): void }) {
  const created = run.outcomes.filter((o) => o.status === "created").length;
  const failed = run.outcomes.filter((o) => o.status === "failed").length;
  const pending = run.outcomes.filter((o) => o.status === "pending").length;
  const remaining = remainingCount(run);
  const pauseProblems = run.outcomes.filter((o) => o.status === "created" && o.pausedRequired && !o.paused);
  return (
    <section class="cn-stack" aria-label="Import progress">
      <Notice lead="Import stopped." problem alert>
        {`Created ${created} of ${run.outcomes.length} monitors. ${failed} failed; ${pending} not tried yet.` +
          (pauseProblems.length ? ` ${pauseProblems.length} created monitor${pauseProblems.length === 1 ? " was" : "s were"} not paused.` : "")}
      </Notice>
      <div class="cn-card-list">
        {run.outcomes.map((outcome, i) => {
          const request = run.requests[i]!;
          return (
            <div key={i}>
              {outcome.status === "created" && outcome.monitor !== undefined ? (
                <p>
                  <strong>Created:</strong>{" "}
                  <a href={`/monitors/${encodeURIComponent(outcome.monitor.id)}`}>{outcome.name}</a>
                  {outcome.recovered ? " (found on Canary after the error; not created twice)" : ""}
                  {outcome.pausedRequired
                    ? outcome.paused
                      ? " · paused"
                      : ` · not paused: ${outcome.pauseError ?? "unknown error"}`
                    : ""}
                </p>
              ) : outcome.status === "failed" ? (
                <p>
                  <strong class="cn-is-down">Not created:</strong> {outcome.name} — {outcome.error}
                </p>
              ) : (
                <p>
                  <strong>Not tried:</strong> {outcome.name}
                  {request.paused ? " (will be created paused)" : ""}
                </p>
              )}
            </div>
          );
        })}
      </div>
      {remaining > 0 ? (
        <div class="cn-row-actions cn-form-actions">
          <button type="button" class="cn-btn cn-btn-primary" disabled={busy} onClick={onRetry}>
            {busy ? "Retrying…" : `Retry remaining ${remaining}`}
          </button>
          <span class="cn-hint">
            Already created monitors are skipped. Before retrying a failed monitor, Canary checks whether it was created, so nothing is duplicated.
          </span>
        </div>
      ) : null}
    </section>
  );
}

function ImportResult({ run, preview, plan, onRestart }: { run: ImportRun; preview: KumaPreview; plan: ImportPlanView | undefined; onRestart(): void }) {
  const created = run.outcomes
    .map((outcome, i) => ({ outcome, request: run.requests[i]! }))
    .filter((x) => x.outcome.status === "created" && x.outcome.monitor !== undefined);
  const joinedPairs = plan?.joinedPairs ?? [];
  const skipped = plan?.skipped ?? [];
  const notSelected = plan?.notSelected ?? [];
  const notImported = new Set<string>();
  notImported.add("Monitor history is not imported.");
  for (const gap of preview.gaps) notImported.add(gap);
  for (const { outcome } of created) {
    for (const sourceId of outcome.sourceIds) {
      const monitor = preview.monitors.find((m) => m.sourceId === sourceId);
      if (!monitor) continue;
      if (monitor.pairRole === "health" && monitor.pairId !== null && joinedPairs.some((p) => p.id === monitor.pairId)) continue;
      for (const gap of monitor.gaps) {
        // Paused is a note about how the monitor was created, not something left out;
        // status-page groups are already listed once for the whole file.
        if (gap.startsWith("This monitor is paused in Uptime Kuma.")) continue;
        if (gap.startsWith("Status-page groups not imported") && preview.gaps.some((g) => g.startsWith("Status-page groups are not imported"))) continue;
        notImported.add(gap);
      }
    }
  }
  for (const { outcome } of created) {
    const joined = run.requests.find((r) => r.sourceIds.includes(outcome.sourceIds[0]!))?.joinedPair;
    for (const gap of joined?.droppedFromHealth ?? []) notImported.add(gap);
    if (joined?.notificationAction) notImported.add(joined.notificationAction);
  }
  for (const item of skipped) notImported.add(`${item.name}: ${item.reason}`);
  for (const item of notSelected) notImported.add(`${item.name}: ${item.reason}`);
  const warnings = new Set<string>();
  for (const warning of preview.warnings) if (!/history is not imported/i.test(warning)) warnings.add(warning);
  for (const { outcome } of created) {
    for (const sourceId of outcome.sourceIds) {
      const monitor = preview.monitors.find((m) => m.sourceId === sourceId);
      if (!monitor) continue;
      if (monitor.pairRole === "health" && monitor.pairId !== null && joinedPairs.some((p) => p.id === monitor.pairId)) continue;
      for (const warning of monitor.warnings) warnings.add(warning);
    }
  }

  return (
    <div class="cn-stack">
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            Import finished
          </h1>
          <p class="cn-lead">{`Created ${created.length} monitor${created.length === 1 ? "" : "s"} from ${formatName(preview.sourceFormat)}.`}</p>
        </div>
        <a class="cn-btn cn-btn-outline" href="/">
          Back to monitors
        </a>
      </div>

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
        <legend>What senders must change</legend>
        {joinedPairs.length > 0 ? (
          <p class="cn-hint">
            Switch the main sender before the Health sender. Otherwise a Health failure that arrives before the first main push shows as degraded and never sends an alert.
          </p>
        ) : null}
        {created
          .filter(({ outcome }) => outcome.monitor!.type === "push")
          .map(({ outcome, request }) => {
            const monitor = outcome.monitor!;
            const tokenKept = request.body.push_token !== undefined && request.body.push_token === monitor.push_token;
            const joined = request.joinedPair;
            return (
              <div class="cn-stack" key={monitor.id}>
                {joined !== null ? (
                  <p>
                    <strong>{joined.mainName}:</strong>{" "}
                    {tokenKept
                      ? "the main sender only needs to change the host to Canary; its token is unchanged."
                      : "the main sender must change the host to Canary and use the new token below."}{" "}
                    {joined.senderAction}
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
        {created.every(({ outcome }) => outcome.monitor!.type !== "push") ? <p class="cn-soft">No push monitors were created.</p> : null}
      </fieldset>

      <fieldset class="cn-fieldset">
        <legend>Not imported</legend>
        <ul class="cn-list">
          {[...notImported].map((line, i) => (
            <li key={i}>
              <span>{line}</span>
            </li>
          ))}
        </ul>
      </fieldset>

      {warnings.size > 0 ? (
        <fieldset class="cn-fieldset">
          <legend>Warnings</legend>
          <ul class="cn-list">
            {[...warnings].map((line, i) => (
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
