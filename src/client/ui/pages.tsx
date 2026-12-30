// Alerts and Settings.

import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, problemText } from "../lib/api.ts";
import { saveFailure, saveSettingsForm, type SavedSettings } from "../lib/settings-save.ts";
import { backupChoices, backupWarnings } from "../lib/backup-mode.ts";
import { every, failureText, meter, when } from "../lib/format.ts";
import * as prefs from "../lib/prefs.ts";
import { routeNotice } from "../lib/router.ts";
import type { ApiMeter, ApiMonitor, ApiSyncSkipped, ApiSyncStatus, Visibility } from "../lib/types.ts";
import { refreshSecondsOf, type PublicRefreshSeconds } from "../../public-refresh.ts";
import { TITLE_MAX_LENGTH } from "../../public-title.ts";
import { NOTICE_MAX_LENGTH, type PublicNotice } from "../../public-notice.ts";
import { localInput } from "../lib/maintenance.ts";
import { historyDaysOf, type PublicHistoryDays } from "../../public-history.ts";
import { isOwnMachine } from "../../canary-url.ts";
import { AgentSettings } from "./agent.tsx";
import type { Actions, Data } from "./app.tsx";
import { FallbackEmail } from "./fallback.tsx";
import { Seg, TextField } from "./fields.tsx";
import { Chip, Fig, Notice } from "./parts.tsx";

const CHANNEL = { telegram: "Telegram", webhook: "Webhook", discord: "Discord", slack: "Slack", ntfy: "ntfy", gotify: "Gotify", email: "Email" } as const;

function rank(m: ApiMonitor): number {
  return m.alert_failure ? 0 : m.notify_type === null ? 1 : 2;
}

export function AlertsPage({ data, actions }: { data: Data; actions: Actions }) {
  const monitors = [...data.monitors!].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
  const [said, setSaid] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState<string>();
  const withChannel = monitors.filter((m) => m.notify_type !== null).length;
  const failed = monitors.filter((m) => m.alert_failure).length;
  const inst = data.installation;

  async function test(m: ApiMonitor) {
    setBusy(m.id);
    try {
      await api.testAlert(m.id);
      setSaid({ ok: true, text: routeNotice("alerts", { name: m.name }, `Test sent for ${m.name}.`) });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else setSaid({ ok: false, text: `${m.name}: ${problemText(error)}` });
    } finally {
      setBusy(undefined);
    }
  }

  const edit = (m: ApiMonitor) => `/monitors/${encodeURIComponent(m.id)}/edit`;
  return (
    <>
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            Alerts
          </h1>
          <p class="cn-lead">Canary sends a message when a monitor changes state. Each monitor has one alert channel, set on its edit page. A backup Canary holds its alerts while the main Canary is alive.</p>
        </div>
      </div>
      <section class="cn-metrics" aria-label="Alert channels">
        {([["With a channel", withChannel], ["No channel", monitors.length - withChannel], ["Failed", failed]] as const).map(([label, n]) => (
          <div class="cn-metric" key={label}>
            <div class="cn-metric-label">{label}</div>
            <div class="cn-metric-value">
              <Fig text={String(n)} />
            </div>
          </div>
        ))}
      </section>
      <div class="cn-live" role="status">
        {said?.ok ? <Notice lead={said.text} /> : null}
      </div>
      {said && !said.ok ? <Notice lead="Test not sent." problem alert>{said.text}</Notice> : null}
      <section class="cn-table-card cn-table-card-top" aria-label="Alerts by monitor">
        {monitors.length === 0 ? (
          <p class="cn-empty">No monitors yet, so no alerts. <a href="/add">Add a monitor</a></p>
        ) : (
          <table class="cn-table cn-table-plain">
            <thead>
              <tr>
                <th scope="col" style={{ width: "30%" }}>Monitor</th>
                <th scope="col" style={{ width: "16%" }}>Channel</th>
                <th scope="col">Delivery</th>
                <th scope="col" class="cn-num" style={{ width: "170px" }}>
                  <span class="cn-sr">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {monitors.map((m) => {
                const f = m.alert_failure;
                const channel = m.notify_type ? CHANNEL[m.notify_type] : "None";
                return (
                  <tr key={m.id}>
                    <th scope="row">{m.name}</th>
                    <td>{f ? <Chip down>{`${channel} · failed`}</Chip> : <Chip>{channel}</Chip>}</td>
                    <td>
                      {f ? (
                        <span class="cn-is-down">{`${failureText(f, data.now).lead} ${failureText(f, data.now).text}`}</span>
                      ) : m.notify_type === null ? (
                        <span class="cn-is-quiet">Nobody is told when this changes state.</span>
                      ) : (
                        <span class="cn-is-quiet">No failed alerts</span>
                      )}
                    </td>
                    <td class="cn-num">
                      {f ? (
                        <a class="cn-btn cn-btn-outline" href={edit(m)}>Fix</a>
                      ) : m.notify_type === null ? (
                        <a class="cn-btn cn-btn-outline" href={edit(m)}>Add a channel</a>
                      ) : (
                        <button type="button" class="cn-btn cn-btn-text" disabled={busy === m.id} onClick={() => void test(m)}>
                          Send test<span class="cn-sr"> alert for {m.name}</span>
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
      {inst && inst.heartbeat_configured !== undefined ? (
        <section class="cn-card cn-stack" aria-labelledby="hb">
          <div>
            <h2 class="cn-h2" id="hb">Who watches Canary</h2>
            <p class="cn-soft">After every successful round of checks, Canary can call an address of your choice. An outside service then notices when Canary itself stops.</p>
          </div>
          <dl class="cn-facts">
            <dt>Self-heartbeat</dt>
            <dd>{inst.heartbeat_configured ? "On" : "Off"}</dd>
            <dt>Where to change it</dt>
            <dd>HEARTBEAT_URL, where Canary is installed</dd>
          </dl>
        </section>
      ) : null}
    </>
  );
}

function bytesLabel(bytes: number): string {
  return bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MB` : `${bytes / 1024} KB`;
}

function Meter({ name, m }: { name: string; m: ApiMeter }) {
  if (m.allowed === null) return null;
  const x = meter(m.used, m.allowed);
  return (
    <div class="cn-meter">
      <div class="cn-meter-top">
        <span>{name}</span>
        <span class={`cn-data${x.over ? " cn-is-down" : ""}`}>{x.text}</span>
      </div>
      <div class="cn-meter-track" role="img" aria-label={`${x.text} ${name.toLowerCase()} used`}>
        <span class="cn-meter-fill" style={{ width: `${x.share * 100}%` }} />
      </div>
    </div>
  );
}

// Why a monitor was not copied: the words for the count, and after its name. Counts are listed in this order.
const SKIPPED = new Map<ApiSyncSkipped["reason"], [total: string, each: string]>([
  ["home", ["at home", "at home"]],
  ["self-signed", ["with unverified certificates", "unverified certificate"]],
  ["backup", ["is the backup itself", "this is the backup itself"]],
  ["unknown", ["couldn't be looked up", "couldn't look up its address yet"]],
  ["port", ["blocked by Cloudflare", "Cloudflare does not allow this connection"]],
  ["old-backup", ["until the backup is updated", "port checks need a newer version on the backup"]],
  ["login", ["with a login or request headers", "its login or headers are never sent"]],
]);

const LEVELS: [Visibility, string, string][] = [
  ["off", "Off", "Only you can see anything. The status page shows “not found”."],
  ["status", "State and uptime", "Anyone with the link sees the name, state and uptime of every shown monitor."],
  ["details", "State, uptime and details", "Also shows messages and the names of sub-checks."],
];

const REFRESH: [PublicRefreshSeconds, string][] = [
  [60, "Every minute"],
  [300, "Every 5 minutes"],
  [900, "Every 15 minutes"],
];

/** How many monitors the page shows, said before it is switched on. */
function publicCount(shown: number, all: number): string {
  if (all === 0) return "There are no monitors to show yet.";
  const how = "To change that, use “Show on the public page” on a monitor's edit page, or Select in the list for several at once.";
  return `When it is on, the page shows ${shown < all ? `${shown} of ${all} monitors` : all === 1 ? "your one monitor" : `all ${all} monitors`}. ${how}`;
}

export function SettingsPage({ data, actions }: { data: Data; actions: Actions }) {
  const [saved, setSaved] = useState<Visibility>();
  const [vis, setVis] = useState<Visibility>();
  const [refresh, setRefresh] = useState<PublicRefreshSeconds>();
  const [history, setHistory] = useState<PublicHistoryDays | null>(null);
  // undefined: not offered.
  const [title, setTitle] = useState<string>();
  // undefined: not offered.
  const [address, setAddress] = useState<string>();
  // The announcement as typed; `ends` is a datetime-local value in this device's time zone. undefined: not offered.
  const [notice, setNotice] = useState<{ text: string; level: PublicNotice["level"]; ends: string; saved: number | null }>();
  // undefined: not loaded; null: off.
  const [backup, setBackup] = useState<string | null>();
  const [loadProblem, setLoadProblem] = useState<string>();
  const [problem, setProblem] = useState<{ lead: string; text: string }>();
  const [signOutProblem, setSignOutProblem] = useState<string>();
  const [theme, setTheme] = useState(prefs.theme());
  const [view, setView] = useState(prefs.view());
  const [busy, setBusy] = useState(false);
  // The fields changed on this page and not yet saved: only these are sent.
  const marked = useRef(new Set<keyof SavedSettings>());
  // These sections have their own save buttons; Save says when something typed there is still waiting.
  const agentUnsaved = useRef(false);
  const fallbackUnsaved = useRef(false);
  const problemBox = useRef<HTMLDivElement>(null);
  useEffect(() => problemBox.current?.focus(), [problem]);
  // A save disables the controls, which drops keyboard focus; this is where it goes back.
  const refocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = refocus.current;
    if (busy || !el) return;
    refocus.current = null;
    // Not if the person has moved on to something else meanwhile.
    if (document.activeElement === document.body || document.activeElement === el) el.focus();
  }, [busy]);
  const [sync, setSync] = useState<ApiSyncStatus>();
  const [syncProblem, setSyncProblem] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [confirmProblem, setConfirmProblem] = useState<string>();
  const inst = data.installation;
  const loaded = vis !== undefined;

  /** Fills the form from the server, leaving the fields changed here and not yet saved. */
  function show(s: SavedSettings) {
    setSaved(s.visibility);
    if (!marked.current.has("visibility")) setVis(s.visibility);
    if (!marked.current.has("public_refresh_seconds")) setRefresh(refreshSecondsOf(s.public_refresh_seconds));
    if (!marked.current.has("public_history_days")) setHistory(historyDaysOf(s.public_history_days));
    if (!marked.current.has("public_title") && s.public_title !== undefined) setTitle(s.public_title ?? "");
    if (!marked.current.has("public_notice") && s.public_notice !== undefined) {
      const n = s.public_notice;
      setNotice({ text: n?.text ?? "", level: n?.level ?? "info", ends: n?.ends_at ? localInput(n.ends_at) : "", saved: n?.ends_at ?? null });
    }
    if (!marked.current.has("canary_url") && s.canary_url !== undefined) setAddress(s.canary_url ?? "");
    if (!marked.current.has("standby_for")) setBackup(s.standby_for);
  }

  // Load the visibility; a 401 asks the person to sign in and the load runs again once they have.
  useEffect(() => {
    let live = true;
    setLoadProblem(undefined);
    api.settings().then(
      (s) => {
        if (!live) return;
        show(s);
      },
      (error: unknown) => {
        if (!live) return;
        if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
        else setLoadProblem(problemText(error));
      },
    );
    return () => {
      live = false;
    };
  }, [data.signInTick]);

  // The copy's state refreshes with the page's monitor poll, without touching the form.
  useEffect(() => {
    let live = true;
    setSyncProblem(undefined);
    api.sync().then(
      (status) => {
        if (!live) return;
        setSync(status);
      },
      (error: unknown) => {
        if (!live) return;
        if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
        else setSyncProblem(problemText(error));
      },
    );
    return () => {
      live = false;
    };
  }, [data.signInTick, data.updatedAt]);

  async function confirmCopy() {
    if (!sync?.pending_confirm) return;
    setConfirming(true);
    setConfirmProblem(undefined);
    try {
      const status = await api.confirmSync(sync.pending_confirm.main_id, sync.pending_confirm.empty);
      setSync(status);
      actions.say("Confirmed.");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else setConfirmProblem(problemText(error));
    } finally {
      setConfirming(false);
    }
  }

  // The field shows a local minute. Until it is edited, the saved time is kept: it may have
  // seconds, or be the second pass through an hour that clocks repeat.
  function noticeEndsAt(): number | null {
    if (!notice?.ends) return null;
    return notice.saved !== null && notice.ends === localInput(notice.saved) ? notice.saved : new Date(notice.ends).getTime();
  }

  function noticeValue(): PublicNotice | null {
    if (!notice?.text.trim()) return null;
    return { text: notice.text, level: notice.level, ends_at: noticeEndsAt() };
  }

  function editNotice(change: Partial<NonNullable<typeof notice>>) {
    marked.current.add("public_notice");
    setNotice((n) => n && { ...n, ...change });
  }

  function editAddress(text: string) {
    marked.current.add("canary_url");
    setAddress(text);
  }

  async function save(e: Event) {
    e.preventDefault();
    // Never say "Saved." for a public-page setting that was never loaded or sent.
    if (!loaded || refresh === undefined) return;
    setProblem(undefined);
    actions.say("");
    prefs.setTheme(theme);
    prefs.setView(view);
    const had = document.activeElement as HTMLElement | null;
    setBusy(true);
    try {
      const next = await saveSettingsForm({ visibility: vis, public_refresh_seconds: refresh, public_history_days: history, standby_for: backup, public_title: title, public_notice: noticeValue(), canary_url: address }, marked.current);
      // The settings copy's warning about this monitor is read with the next refresh.
      if (marked.current.has("standby_for")) void actions.refresh();
      marked.current.clear();
      show(next);
      refocus.current = had;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else {
        setProblem(saveFailure(error));
        // A deleted monitor leaves the list.
        void actions.refresh();
      }
      return;
    } finally {
      setBusy(false);
    }
    const waiting = [
      fallbackUnsaved.current ? "Saved, except the fallback email. Press Save fallback email for that." : "",
      agentUnsaved.current ? "Saved, except your agent's address. Press Save address for that." : "",
    ].filter(Boolean);
    actions.say(waiting.length === 2 ? "Saved, except the fallback email and your agent's address. Each has its own save button." : (waiting[0] ?? "Saved."));
  }

  const here = globalThis.location;
  const offered = here && !isOwnMachine(here.hostname) && here.origin !== address ? here.origin : null;
  const cloudflare = inst?.platform === "cloudflare";
  const shown = data.monitors!.filter((m) => m.on_public_page !== false).length;
  const choices = backup === undefined ? [] : backupChoices(data.monitors!, backup);
  return (
    <form class="cn-form" onSubmit={(e) => void save(e)}>
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            Settings
          </h1>
        </div>
      </div>
      {problem ? (
        <div ref={problemBox} tabIndex={-1}>
          <Notice lead={problem.lead} problem alert>{problem.text}</Notice>
        </div>
      ) : null}
      {signOutProblem ? <Notice lead="Not signed out." problem alert>{signOutProblem}</Notice> : null}

      <fieldset class="cn-fieldset">
        <legend>Public status page</legend>
        {loadProblem ? (
          <Notice lead="Not loaded." problem>{loadProblem}</Notice>
        ) : !loaded ? (
          <p class="cn-soft">Loading the current setting…</p>
        ) : (
          <div>
            {LEVELS.map(([value, word, note]) => (
              <label class="cn-choice" key={value}>
                <input type="radio" name="vis" value={value} checked={vis === value} disabled={busy} onChange={() => { marked.current.add("visibility"); setVis(value); }} />
                <span>
                  {word}
                  <small>{note}</small>
                </span>
              </label>
            ))}
            {refresh !== undefined ? (
              <div class="cn-stack">
                <p class="cn-hint">{publicCount(shown, data.monitors!.length)}</p>
                {title !== undefined ? (
                  <TextField
                    id="public-title"
                    label="Page title (optional)"
                    value={title}
                    maxLength={TITLE_MAX_LENGTH}
                    disabled={busy}
                    onInput={(text) => {
                      marked.current.add("public_title");
                      setTitle(text);
                    }}
                    hint={`The heading of the status page and the name of its browser tab. Plain text, up to ${TITLE_MAX_LENGTH} characters. Empty shows “Status”.`}
                  />
                ) : null}
                <Seg
                  id="refresh"
                  label="Refresh"
                  value={String(refresh)}
                  options={REFRESH.map(([seconds, word]) => [String(seconds), word] as const)}
                  disabled={busy}
                  onChange={(v) => {
                    marked.current.add("public_refresh_seconds");
                    setRefresh(refreshSecondsOf(Number(v)));
                  }}
                  hint="How often the status page and its badges update. Updating less often uses fewer requests and database reads. After you switch the page off, a page that is already open stays visible until its next refresh."
                />
                <Seg
                  id="history"
                  label="Uptime history"
                  value={String(history ?? "all")}
                  options={[["all", "All stored"], ["7", "7 days"], ["30", "30 days"], ["90", "90 days"]]}
                  disabled={busy}
                  onChange={(v) => {
                    marked.current.add("public_history_days");
                    setHistory(historyDaysOf(Number(v)));
                  }}
                  hint="How far back the uptime figures on the status page go. All stored is up to a year. With 7, 30 or 90 days, the page also says how many of those days have no data."
                />
                {notice ? (
                  <>
                    <div class="cn-field">
                      <label for="notice">Announcement</label>
                      <textarea class="cn-input cn-area" id="notice" rows={3} maxLength={NOTICE_MAX_LENGTH} dir="auto" aria-describedby="notice-h" disabled={busy} value={notice.text} onInput={(e) => editNotice({ text: e.currentTarget.value })} />
                      <p class="cn-hint" id="notice-h">Shown above the services while the status page is on, at either level. Plain text, up to {NOTICE_MAX_LENGTH} characters. Clear it and save to take it down.</p>
                    </div>
                    <Seg<PublicNotice["level"]> id="notice-level" label="Announcement level" value={notice.level} options={[["info", "Notice"], ["problem", "Problem"]]} disabled={busy} onChange={(level) => editNotice({ level })} />
                    <TextField id="notice-ends" label="Announcement ends (optional)" type="datetime-local" value={notice.ends} disabled={busy} onInput={(ends) => editNotice({ ends })} hint={notice.ends && noticeEndsAt()! <= Date.now() ? "This time has passed, so the announcement is not shown." : "In your own time zone. Leave empty to keep it up until you clear it."} />
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
        {vis === "status" || vis === "details" ? (
          <p class="cn-hint">
            Addresses, tokens and alert settings are never public. A change can take up to{" "}
            {refresh === 60 ? "a minute" : every(refresh ?? 60)} to show on an open page.{" "}
            {saved !== "off" ? <a href="/status">Open the status page</a> : null}
          </p>
        ) : null}
      </fieldset>

      {backup !== undefined ? (
        <fieldset class="cn-fieldset">
          <legend>Backup mode</legend>
          <p class="cn-soft" id="backup-what">Only for a backup Canary. While the main Canary reports that it is up, this Canary does not send its other alerts, because the main one does. If the main one goes silent or reports a problem, this Canary sends them. When settings are copied from the main Canary, this applies only to copied monitors.</p>
          {choices.length > 1 ? (
            <div class="cn-field">
              <label for="backup">Monitor that watches the main Canary</label>
              <select class="cn-select" id="backup" aria-describedby="backup-what" disabled={busy} value={backup ?? ""} onChange={(e) => {
                marked.current.add("standby_for");
                setBackup(e.currentTarget.value || null);
              }}>
                {choices.map(([value, word]) => (
                  <option key={value} value={value}>
                    {word}
                  </option>
                ))}
              </select>
              <div class="cn-field" role="status">
                {backupWarnings(data.monitors!, backup, sync?.role, sync?.role === "backup" && !sync.configured && sync.last_copy_at !== null).map((text) => (
                  <p class="cn-hint cn-is-down" key={text}>
                    {text}
                  </p>
                ))}
              </div>
            </div>
          ) : (
            <p class="cn-hint">
              To use it, first <a href="/add?type=push">add a push monitor</a> for the main Canary to report to.
            </p>
          )}
        </fieldset>
      ) : null}

      {address !== undefined ? (
        <fieldset class="cn-fieldset">
          <legend>Link in Telegram alerts</legend>
          <TextField
            id="canary-url"
            label="Address of this Canary (optional)"
            inputMode="url"
            mono
            value={address}
            disabled={busy}
            onInput={editAddress}
            hint="Adds the button “Open in Canary” to Telegram alerts. It opens the monitor's page here. Use an address that works on your phone; one from your home network works only while the phone is on it. Leave it empty for no button."
          />
          {offered ? (
            <div class="cn-row-actions">
              <button type="button" class="cn-btn cn-btn-outline" disabled={busy} onClick={() => editAddress(offered)}>
                Use the address of this page
              </button>
            </div>
          ) : null}
        </fieldset>
      ) : null}

      <FallbackEmail data={data} actions={actions} onUnsaved={(unsaved) => (fallbackUnsaved.current = unsaved)} />

      <AgentSettings data={data} actions={actions} onUnsaved={(unsaved) => (agentUnsaved.current = unsaved)} />

      <fieldset class="cn-fieldset">
        <legend>Import from Uptime Kuma</legend>
        <p class="cn-soft">Bring monitors over from an Uptime Kuma <code>kuma.db</code> or a v1 JSON backup. The file is read in your browser, never uploaded.</p>
        <div class="cn-row-actions">
          <a class="cn-btn cn-btn-outline" href="/import">Open the importer</a>
        </div>
      </fieldset>

      <fieldset class="cn-fieldset">
        <legend>Look</legend>
        <Seg<prefs.Theme> id="theme" label="Theme" value={theme} options={[["system", "Same as device"], ["dark", "Dark"], ["light", "Light"]]} onChange={setTheme} />
        <Seg<prefs.View> id="view" label="Monitors page" value={view} options={[["timeline", "Timeline"], ["tiles", "Tiles"]]} onChange={setView} hint="Timeline is a list with the last 30 days. Tiles are cards, one per monitor. Theme and view are saved in this browser." />
      </fieldset>

      {syncProblem || (sync && sync.show) ? (
      <section class="cn-fieldset" aria-labelledby="copy">
        <h2 class="cn-h2" id="copy">Settings copy</h2>
        {syncProblem ? (
          <Notice lead="Not loaded." problem>{syncProblem}</Notice>
        ) : !sync ? null : !sync.configured ? (
          <div class="cn-stack">
            {sync.has_settings ? (
              <Notice lead="Settings copy is off." problem>
                {[sync.url_problem, sync.token_problem].filter(Boolean).join(". ")}
              </Notice>
            ) : (
              <p class="cn-soft">{`Settings copy is off. ${[sync.url_problem, sync.token_problem].filter(Boolean).join(". ")}`}</p>
            )}
            <p class="cn-hint">On the main Canary, set SYNC_URL and SYNC_TOKEN. On the backup, set SYNC_TOKEN only.</p>
            {sync.stale ? (
              <Notice lead="No successful copy for 2 days." problem>
                The backup's monitor for this Canary turns degraded and alerts you.
              </Notice>
            ) : null}
          </div>
        ) : (
          <div class="cn-stack">
            <p class="cn-soft">
              {sync.role === "main"
                ? "This Canary sends its settings to the backup at SYNC_URL. It does not accept copies."
                : "This Canary gets its settings from the main Canary. Under Backup mode, choose the monitor that watches the main Canary, and give it an alert channel. Copied monitors are read-only here: change them on the main Canary."}
            </p>
            <dl class="cn-facts">
              <dt>Last copy</dt>
              <dd>{sync.last_copy_at ? when(sync.last_copy_at, data.now) : "Never"}</dd>
              {sync.monitors !== null ? (
                <>
                  <dt>Copied</dt>
                  <dd>
                    {`${sync.monitors} ${sync.monitors === 1 ? "monitor" : "monitors"}, ${sync.windows ?? 0} ${(sync.windows ?? 0) === 1 ? "window" : "windows"}`}
                  </dd>
                </>
              ) : null}
              <dt>Where to change it</dt>
              <dd>{sync.role === "main" ? "SYNC_URL and SYNC_TOKEN, where Canary is installed" : "SYNC_TOKEN, where Canary is installed"}</dd>
              {sync.skipped.length > 0 ? (
                <>
                  <dt>Not copied</dt>
                  <dd>
                    {[...SKIPPED].map(([reason, [total]]) => {
                      const n = sync.skipped.filter((s) => s.reason === reason).length;
                      return n ? `${n} ${total}` : "";
                    }).filter(Boolean).join(", ")}
                  </dd>
                </>
              ) : null}
            </dl>
            {sync.skipped.length > 0 ? (
              <p class="cn-hint">
                {sync.skipped
                  .map((s) => `${s.name} (${(SKIPPED.get(s.reason) ?? SKIPPED.get("unknown")!)[1]})`)
                  .join(", ")}
              </p>
            ) : null}
            {(sync.keep ?? []).some((k) => k.kept) ? (
              <Notice lead="Copies kept as they were.">
                {`Their address couldn't be looked up, so these copies stay as they were: ${(sync.keep ?? [])
                  .filter((k) => k.kept)
                  .map((k) => `${k.name} (since ${when(k.since, data.now)})`)
                  .join(", ")}.`}
              </Notice>
            ) : null}
            {sync.pending_confirm ? (
              <Notice
                lead="Copy waiting for confirmation."
                action={
                  <button type="button" class="cn-btn cn-btn-outline" disabled={confirming} onClick={() => void confirmCopy()}>
                    {sync.pending_confirm.empty ? "Accept empty copy" : "Use this main Canary"}
                  </button>
                }
              >
                {sync.pending_confirm.empty
                  ? "The main Canary sent an empty copy. Accepting it removes the copied monitors."
                  : "A different main Canary wants to copy its settings. Accepting it replaces the copied monitors."}
              </Notice>
            ) : sync.error ? (
              <Notice lead="Copy not working." problem>{sync.error.message}</Notice>
            ) : null}
            {confirmProblem ? <Notice lead="Not confirmed." problem alert>{confirmProblem}</Notice> : null}
            {sync.channel_problem ? (
              <Notice lead="Backup mode needs a monitor with an alert channel." problem>{sync.channel_problem}</Notice>
            ) : null}
            {sync.stale ? (
              <Notice lead="No successful copy for 2 days." problem>
                The backup's monitor for this Canary turns degraded and alerts you. Check the reason above.
              </Notice>
            ) : null}
            {sync.unheard_push.length > 0 ? (
              <Notice lead="Push senders not heard by the backup yet.">
                {`${sync.unheard_push.join(", ")}. Each sender must report to both Canaries.`}
              </Notice>
            ) : null}
          </div>
        )}
      </section>
      ) : null}

      {inst ? (
        <section class="cn-fieldset" aria-labelledby="inst">
          <h2 class="cn-h2" id="inst">This installation</h2>
          <div class="cn-stack">
            <p class="cn-soft">{cloudflare ? "Runs on Cloudflare Free. These limits come from Cloudflare, except the keyword check limit, which Canary sets." : "Runs on Docker or Node. The limits are those of this machine."}</p>
            {inst.web_checks_per_minute ? <Meter name="Web checks a minute" m={inst.web_checks_per_minute} /> : null}
            {inst.results_per_minute ? <Meter name="Results a minute, web and push" m={inst.results_per_minute} /> : null}
            {inst.keyword_checks_per_minute ? <Meter name="Keyword checks a minute" m={inst.keyword_checks_per_minute} /> : null}
            <dl class="cn-facts">
              <dt>Shortest interval</dt>
              <dd>{inst.min_interval_seconds === 60 ? "1 minute" : every(inst.min_interval_seconds)}</dd>
              <dt>Longest wait for an answer</dt>
              <dd>{`${inst.max_timeout_ms / 1000} seconds`}</dd>
              <dt>Reads at most</dt>
              <dd>{inst.keyword_body_limit_bytes !== undefined ? bytesLabel(inst.keyword_body_limit_bytes) : cloudflare ? "64 KB" : "1 MB"}</dd>
              <dt>Private addresses</dt>
              <dd>{cloudflare ? "Not reachable" : "Reachable"}</dd>
              <dt>Unverified certificates</dt>
              <dd>{inst.unverified_certificates ? "Can be accepted per monitor" : "Never accepted"}</dd>
              <dt>Certificate expiry</dt>
              <dd>{cloudflare ? "No warning, only on Docker" : "Warns from 14 days before"}</dd>
              <dt>Who may open Canary</dt>
              <dd>ALLOWED_CLIENTS, where Canary is installed</dd>
            </dl>
          </div>
        </section>
      ) : null}

      <div class="cn-row-actions cn-form-actions">
        <button class="cn-btn cn-btn-primary" disabled={busy || !loaded}>
          Save
        </button>
        <button
          type="button"
          class="cn-btn cn-btn-outline"
          onClick={() => {
            setSignOutProblem(undefined);
            void actions.signOut().then((failed) => {
              if (failed) setSignOutProblem(failed);
            });
          }}
        >
          Sign out
        </button>
      </div>
    </form>
  );
}
