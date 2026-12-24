// Alerts and Settings.

import { useEffect, useState } from "preact/hooks";
import { api, ApiError, problemText, saveFailure } from "../lib/api.ts";
import { every, meter, sentence, when } from "../lib/format.ts";
import * as prefs from "../lib/prefs.ts";
import { routeNotice } from "../lib/router.ts";
import type { ApiMeter, ApiMonitor, Visibility } from "../lib/types.ts";
import type { Actions, Data } from "./app.tsx";
import { Seg } from "./fields.tsx";
import { Chip, Fig, Notice } from "./parts.tsx";

const CHANNEL = { telegram: "Telegram", webhook: "Webhook" } as const;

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
          <p class="cn-lead">Canary sends a message when a monitor changes state. Each monitor has one channel, set on its own page. A backup Canary holds its alerts while the main Canary is alive.</p>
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
                        <span class="cn-is-down">{`Failed ${when(f.at, data.now)}. ${sentence(f.error)} ${f.alerts} alert${f.alerts === 1 ? "" : "s"} dropped.`}</span>
                      ) : m.notify_type === null ? (
                        <span class="cn-is-quiet">Nobody is told when this changes state.</span>
                      ) : (
                        <span class="cn-is-quiet">No failure on record</span>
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

const LEVELS: [Visibility, string, string][] = [
  ["off", "Off", "Only you can see anything. The page answers “not found”."],
  ["status", "State and uptime", "Anyone with the link sees each monitor’s name, state and uptime."],
  ["details", "State, uptime and details", "Also shows messages and the names of sub-checks."],
];

export function SettingsPage({ data, actions }: { data: Data; actions: Actions }) {
  const [saved, setSaved] = useState<Visibility>();
  const [vis, setVis] = useState<Visibility>();
  const [loadProblem, setLoadProblem] = useState<string>();
  const [problem, setProblem] = useState<{ lead: string; text: string }>();
  const [signOutProblem, setSignOutProblem] = useState<string>();
  const [theme, setTheme] = useState(prefs.theme());
  const [view, setView] = useState(prefs.view());
  const [busy, setBusy] = useState(false);
  const inst = data.installation;
  const loaded = vis !== undefined;

  // Load the visibility; a 401 asks the person to sign in and the load runs again once they have.
  useEffect(() => {
    let live = true;
    setLoadProblem(undefined);
    api.settings().then(
      (s) => {
        if (!live) return;
        setSaved(s.visibility);
        setVis(s.visibility);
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

  async function save(e: Event) {
    e.preventDefault();
    // Never say "Saved." for a public-page setting that was never loaded or sent.
    if (!loaded) return;
    setProblem(undefined);
    prefs.setTheme(theme);
    prefs.setView(view);
    if (vis && vis !== saved) {
      setBusy(true);
      try {
        const s = await api.saveSettings(vis);
        setSaved(s.visibility);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
        else setProblem(saveFailure(error));
        setBusy(false);
        return;
      }
      setBusy(false);
    }
    actions.say("Saved.");
  }

  const cloudflare = inst?.platform === "cloudflare";
  return (
    <form class="cn-form" onSubmit={(e) => void save(e)}>
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            Settings
          </h1>
        </div>
      </div>
      {problem ? <Notice lead={problem.lead} problem alert>{problem.text}</Notice> : null}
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
                <input type="radio" name="vis" value={value} checked={vis === value} disabled={vis === undefined} onChange={() => setVis(value)} />
                <span>
                  {word}
                  <small>{note}</small>
                </span>
              </label>
            ))}
          </div>
        )}
        {vis === "status" || vis === "details" ? (
          <p class="cn-hint">
            Addresses, tokens and alert settings are never public. A change can take a minute to show.{" "}
            {saved !== "off" ? <a href="/status">Open the status page</a> : null}
          </p>
        ) : null}
      </fieldset>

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
        <Seg<prefs.View> id="view" label="Monitors page" value={view} options={[["timeline", "Timeline"], ["tiles", "Tiles"]]} onChange={setView} hint="Timeline is a list with the last 30 days. Tiles are cards, one per monitor. Both are kept in this browser." />
      </fieldset>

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
