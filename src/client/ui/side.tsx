// One monitor's details, as a side page over the list with its own address.
// A modal <dialog>: focus stays inside, Escape or the veil closes it, and
// focus goes back to the monitor's row.

import type { JSX } from "preact";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, problemText } from "../lib/api.ts";
import { copyContainerFor, copyText } from "../lib/copy.ts";
import { routeNotice } from "../lib/router.ts";
import { clock, duration, every, failureText, ms, pct, sentence, thousands, when } from "../lib/format.ts";
import {
  kindName,
  certificateNote,
  MOOD,
  WORD,
  bars,
  barsLabel,
  changeText,
  dayDots,
  detail,
  kindOf,
  linkable,
  slowAnswer,
  stateLine,
  toShares,
  tone,
  where,
  type Kind,
} from "../lib/monitor.ts";
import {
  badgeUrl,
  createHistoryReader,
  historyBarHeight,
  historyKeyScroll,
  historyReadPending,
  historyView,
  historyWordsState,
  newestChangeKey,
  showsBadge,
  type HistoryReader,
} from "../lib/history.ts";
import { deviceTimeZone } from "../lib/maintenance.ts";
import type { ApiHistory, ApiMonitor, ApiState, ApiUptime, Visibility } from "../lib/types.ts";
import type { Actions, Data } from "./app.tsx";
import { PauseDialog } from "./dialogs.tsx";
import { Bird, Chip, CloseIcon, Days, Notice, Split } from "./parts.tsx";

type Loaded = { state: "loading" } | { state: "ok"; value: ApiUptime; for: number | undefined } | { state: "absent" } | { state: "failed"; text: string };
type HistoryLoaded =
  | { state: "loading" }
  | { state: "ok"; value: ApiHistory; at: number; seq: number; kind: Kind; latest?: ApiState }
  | { state: "absent" }
  | { state: "failed" };

const CHANNEL = { telegram: "Telegram", webhook: "Webhook", discord: "Discord", slack: "Slack", ntfy: "ntfy", gotify: "Gotify", email: "Email" } as const;

export function SidePage({ id, data, actions }: { id: string; data: Data; actions: Actions }) {
  const ref = useRef<HTMLDialogElement>(null);
  const m = data.monitors?.find((x) => x.id === id);
  const close = () => actions.navigate("/");

  useLayoutEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>("[data-close]")?.focus();
    const root = document.documentElement;
    root.classList.add("cn-locked");
    return () => {
      root.classList.remove("cn-locked");
      // After the dialog is gone from the page, so the browser does not move focus to the body.
      requestAnimationFrame(() => {
        const row = [...document.querySelectorAll<HTMLElement>(`[data-monitor="${CSS.escape(id)}"]`)].find((el) => el.offsetParent !== null);
        (back?.isConnected && back !== document.body ? back : row)?.focus();
      });
    };
  }, [id]);

  return (
    <dialog
      ref={ref}
      class="cn-side"
      aria-labelledby="side-name"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        const d = ref.current;
        if (!d || e.target !== d) return;
        const r = d.getBoundingClientRect();
        if (e.clientX < r.left) close();
      }}
    >
      <div class="cn-live" role="status">{data.flash ? <Notice lead={data.flash} /> : null}</div>
      {m ? (
        <Details m={m} data={data} actions={actions} close={close} />
      ) : (
        <>
          <div class="cn-side-head">
            <div class="cn-side-who">
              <div>
                <h2 class="cn-title" id="side-name">
                  Not found
                </h2>
                <p class="cn-soft">This monitor does not exist, or it was deleted.</p>
              </div>
            </div>
            <button type="button" class="cn-btn cn-btn-outline cn-btn-icon" aria-label="Close" data-close onClick={close}>
              <CloseIcon />
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}

function Details({ m, data, actions, close }: { m: ApiMonitor; data: Data; actions: Actions; close(): void }) {
  const now = data.now;
  const kind = kindOf(m);
  const push = m.type === "push";
  const [extra, setExtra] = useState<Loaded>({ state: "loading" });
  const [history, setHistory] = useState<HistoryLoaded>({ state: "loading" });
  const [visibility, setVisibility] = useState<Visibility>();
  const [pausing, setPausing] = useState(false);
  /** With a `rev`, it counts only while the monitor is as it was then. */
  const [said, setSaid] = useState<{ ok: boolean; text: string; rev?: string }>();
  const [busy, setBusy] = useState(false);

  // Reload with the monitor list, so the changes and the down time stay right
  // while the side page is open; the figures on screen stay until the new ones arrive.
  useEffect(() => {
    let live = true;
    const asked = data.updatedAt;
    api.uptime(m.id).then(
      (value) => live && setExtra({ state: "ok", value, for: asked }),
      (error: unknown) => {
        if (!live) return;
        setExtra((old) => {
          if (old.state === "ok") return old;
          // An older Canary has no such route: leave the parts out.
          if (error instanceof ApiError && error.status === 404 && error.code !== "not_found") return { state: "absent" };
          return { state: "failed", text: problemText(error) };
        });
      },
    );
    return () => {
      live = false;
    };
  }, [m.id, data.updatedAt]);

  // The longer history is about 530 rows a read, so it is read only when the side page
  // opens and when its key changes: the monitor's state and the newest entry of
  // "Changes" from this refresh. The strips keep the last answer, with the state it was
  // read for, until the new one arrives; a late answer for an earlier key or another
  // monitor is ignored.
  const reader = useRef<HistoryReader | undefined>(undefined);
  const readFor = useRef<{ kind: Kind; latest?: ApiState }>({ kind });
  const [readSeq, setReadSeq] = useState(0);
  useEffect(() => {
    const r = createHistoryReader(
      () => api.history(m.id),
      (result) => {
        if (result.ok) {
          setHistory({ state: "ok", value: result.value, at: Date.now(), seq: result.seq, ...readFor.current });
          return;
        }
        const error = result.error;
        // An older Canary has no such route: leave the bars out.
        if (error instanceof ApiError && error.status === 404 && error.code !== "not_found") setHistory({ state: "absent" });
        else setHistory({ state: "failed" });
      },
    );
    reader.current = r;
    return () => r.close();
  }, [m.id]);
  const newestChange = extra.state === "ok" && extra.for === data.updatedAt ? newestChangeKey(extra.value.changes) : undefined;
  useEffect(() => {
    const r = reader.current;
    if (!r) return;
    if (!r.see({ kind, change: newestChange, refresh: data.updatedAt })) return;
    // The answer arrives later, so the state it was read for is noted now.
    readFor.current = { kind, latest: m.results.at(-1)?.status };
    setReadSeq(r.seq);
  }, [m.id, kind, newestChange, data.updatedAt]);

  // Whether the public status page is on: the badge button is offered only then.
  useEffect(() => {
    let live = true;
    api.settings().then(
      (s) => live && setVisibility(s.visibility),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [m.id]);

  const changes = extra.state === "ok" ? extra.value.changes : undefined;
  const last = m.results.at(-1);
  const lastPush = push ? m.own_at : null;
  const historyWords =
    history.state === "ok"
      ? historyWordsState({ state: history.kind, latest: history.latest }, { state: kind, latest: last?.status }, historyReadPending(history, readSeq, kind))
      : { state: kind, latest: last?.status };

  const notices: JSX.Element[] = [];
  const d = detail(m, kind, now, changes);
  const readOnly = m.read_only ?? m.copied === true;
  if (readOnly) {
    notices.push(<Notice key="copied" lead="Copied from the main Canary.">Change it there.</Notice>);
  }
  if (kind === "down") {
    const why = push && last?.status !== "down" && lastPush
      ? `No push arrived since ${clock(lastPush)}. Canary expected one every ${every(m.interval_seconds)}.`
      : last?.message
        ? `Last ${push ? "push" : "check"}: ${sentence(last.message)}`
        : "";
    notices.push(<Notice key="down" lead={d ? `Down for ${d}.` : "Down."} problem>{why}</Notice>);
  }
  if (kind === "degraded") {
    const slow = slowAnswer(m);
    const certificate = certificateNote(m);
    if (certificate) {
      notices.push(
        <Notice key="cert" lead={`${certificate.charAt(0).toUpperCase()}${certificate.slice(1)}.`}>
          Renew it on the server. The monitor goes down if it runs out.
        </Notice>,
      );
    }
    if (slow !== undefined || !certificate) notices.push(
      <Notice key="slow" lead={slow !== undefined ? "Slow." : "Degraded."}>
        {slow !== undefined
          ? `Answers take ${ms(slow)}.` + (m.latency_threshold_ms !== null ? ` Anything over ${ms(m.latency_threshold_ms)} counts as degraded.` : "")
          : d ? `The sub-check ${d}.` : (last?.message ?? "")}
      </Notice>,
    );
  }
  const stops = "No checks, no alerts, and the time does not count toward uptime.";
  if (kind === "maintenance") {
    notices.push(
      <Notice key="mt" lead={d ? `In maintenance ${d}.` : "In maintenance."}>
        {m.maintenance ? (
          <>
            Window: <a href={`/maintenance/${encodeURIComponent(m.maintenance.id)}/edit`}>{m.maintenance.name}</a>.{" "}
          </>
        ) : null}
        {stops}
      </Notice>,
    );
  }
  if (kind === "paused") {
    notices.push(
      <Notice key="pause" lead={m.paused_until ? `Paused until ${when(m.paused_until, now)}.` : "Paused until you resume it."}>
        {stops}
      </Notice>,
    );
  }
  const checking = data.checking?.includes(m.id) === true;
  // Counting failures: with 1 there is nothing to count, and at 2 the next check decides. A monitor without
  // a result yet shows the count anyway: it is the only place that says why its first check failed.
  const needed = m.failures_for_down ?? 2;
  const counting = !push && (needed > 2 || kind === "nodata") && (m.fail_count ?? 0) > 0 && m.fail_count! < needed && (kind === "up" || kind === "degraded" || kind === "nodata");
  if (counting) {
    notices.push(
      <Notice key="count" lead={`${m.fail_count} of ${needed} failed checks.`}>
        {`Down after ${needed} in a row.${last?.message ? ` Last check: ${sentence(last.message)}` : ""}`}
      </Notice>,
    );
  }
  if (counting && kind === "nodata") {
    // The count above says more than "Waiting for the first check".
  } else if (kind === "nodata" && !push && m.own_message) {
    notices.push(<Notice key="nd" lead={`${m.own_message}.`}>{last ? `Last result: ${when(last.at, now)}.` : "No check has worked yet."}</Notice>);
  } else if (kind === "nodata") notices.push(<Notice key="nd" lead="No data yet.">{push ? "Waiting for the first push." : checking ? "Checking it now." : "Waiting for the first scheduled check."}</Notice>);
  if (m.alert_failure) {
    const f = failureText(m.alert_failure, now);
    notices.push(
      <Notice key="af" lead={f.lead} problem action={<a class="cn-btn cn-btn-outline" href={`/monitors/${encodeURIComponent(m.id)}/edit`}>Fix alerts</a>}>
        {f.text}
      </Notice>,
    );
  }
  if (m.notify_type === null) {
    notices.push(
      <Notice key="na" lead="No alerts." action={<a class="cn-btn cn-btn-outline" href={`/monitors/${encodeURIComponent(m.id)}/edit`}>Add a channel</a>}>
        Nobody is told when this monitor changes state.
      </Notice>,
    );
  }

  const asked = data.failed?.[m.id];
  const failed = asked && asked.rev === m.rev ? asked.result : undefined;
  // What a check said counts until the monitor changes; other messages stay.
  const news = said && (said.rev ?? m.rev) === m.rev ? said : undefined;

  async function resume() {
    setBusy(true);
    try {
      const resumed = await api.resume(m.id);
      actions.put(resumed);
      setSaid({ ok: true, text: "Resumed." });
      if (!push && !resumed.paused) actions.check(m.id).catch(() => undefined);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else setSaid({ ok: false, text: problemText(error) });
    } finally {
      setBusy(false);
    }
  }

  async function check() {
    setSaid(undefined);
    try {
      const { result, monitor } = await actions.check(m.id);
      // A failure is said below, also when the check after a save or a resume finds it.
      if (result?.status !== "down") setSaid({ ok: true, text: result ? `Checked. ${sentence(result.message || WORD[result.status])}` : "Checked, without a clear result.", rev: monitor.rev });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      // Only a refusal is about what the monitor was; a lost connection is still news after the next read.
      else setSaid({ ok: false, text: problemText(error), rev: error instanceof ApiError && error.status === 409 ? m.rev : undefined });
    }
  }

  async function test() {
    setBusy(true);
    try {
      await api.testAlert(m.id);
      const channel = CHANNEL[m.notify_type!];
      setSaid({ ok: true, text: routeNotice("side", { channel }, `Test sent through ${channel}.`) });
    } catch (error) {
      setSaid({ ok: false, text: problemText(error) });
    } finally {
      setBusy(false);
    }
  }

  const reminders: [string, string][] = m.remind_hours ? [["Reminders", `every ${m.remind_hours} h while down`]] : [];
  const facts: [string, string][] = push
    ? [
        ["Expects a push", `every ${every(m.interval_seconds)}`],
        ["Waits longer", m.grace_seconds ? duration(m.grace_seconds * 1000) : "no"],
        ["Last push", lastPush ? when(lastPush, now) : "never"],
        ["Pushes an hour", `at most ${thousands(m.push_limit_per_hour)}`],
        ["Alerts", m.notify_type ? CHANNEL[m.notify_type] : "None"],
        ...reminders,
      ]
    : [
        ["Checks", `every ${every(m.interval_seconds)}`],
        ["Method", m.method],
        ["Expected answer", m.expected_status === null ? "any 2xx" : String(m.expected_status)],
        ["Slow after", m.latency_threshold_ms === null ? "never" : ms(m.latency_threshold_ms)],
        ...(m.failures_for_down ? [["Down after", m.failures_for_down === 1 ? "1 failed check" : `${m.failures_for_down} failed checks in a row`] as [string, string]] : []),
        ["Gives up after", duration(m.timeout_ms)],
        ["Redirects", m.follow_redirects ? "followed, up to 3" : "not followed"],
        ...(m.keyword ? [["Keyword", `"${m.keyword}"${m.keyword_inverted ? " must not appear" : ""}`] as [string, string]] : []),
        ...(m.json_path ? [["JSON check", `${m.json_path} is ${m.json_value}`] as [string, string]] : []),
        ...(m.basic_auth_set ? [["Login", "sent"] as [string, string]] : []),
        ...(m.request_header_names?.length ? [["Request headers", m.request_header_names.join(", ")] as [string, string]] : []),
        ...(m.ignore_tls ? [["Certificates", "unverified accepted"] as [string, string]] : []),
        ["Alerts", m.notify_type ? CHANNEL[m.notify_type] : "None"],
        ...reminders,
      ];

  if (m.on_public_page === false) facts.push(["Public page", "hidden"]);

  const showBars = bars(m);
  const periods = extra.state === "ok" ? ([["24 hours", extra.value.uptime["24h"]], ["7 days", extra.value.uptime["7d"]], ["30 days", extra.value.uptime["30d"]]] as const) : undefined;

  return (
    <>
      <div class="cn-side-head">
        <div class="cn-side-who">
          <Bird mood={MOOD[kind]} label={false} />
          <div>
            <h2 class="cn-title" id="side-name">
              {m.name}
            </h2>
            <p class={`cn-data ${tone(kind)}`}>{stateLine(m, now, changes)}</p>
            <p class="cn-data cn-soft">
              <Chip>{kindName(m)}</Chip>{" "}
              {!push && linkable(m.url) ? (
                <a href={m.url} rel="noopener noreferrer nofollow" referrerpolicy="no-referrer" target="_blank">
                  {m.url}
                </a>
              ) : (
                where(m)
              )}
            </p>
          </div>
        </div>
        <button type="button" class="cn-btn cn-btn-outline cn-btn-icon" aria-label="Close" data-close onClick={close}>
          <CloseIcon />
        </button>
      </div>
      {notices.slice(0, 2)}
      <div class="cn-row-actions">
        {push || m.paused || m.maintenance ? null : (
          <button type="button" class="cn-btn cn-btn-outline" disabled={busy} aria-disabled={checking || undefined} onClick={() => checking || void check()}>
            {checking ? "Checking" : "Check now"}
          </button>
        )}
        {readOnly ? null : m.paused && kind !== "maintenance" ? (
          <button type="button" class="cn-btn cn-btn-outline" disabled={busy} onClick={() => void resume()}>
            Resume
          </button>
        ) : (
          <button type="button" class="cn-btn cn-btn-outline" disabled={busy} onClick={() => setPausing(true)}>
            Pause
          </button>
        )}
        {readOnly ? null : (
          <a class="cn-btn cn-btn-outline" href={`/monitors/${encodeURIComponent(m.id)}/edit`}>
            Edit
          </a>
        )}
        <button type="button" class="cn-btn cn-btn-text" disabled={busy || m.notify_type === null} onClick={() => void test()}>
          Send test alert
        </button>
      </div>
      <div class="cn-live" role="status">
        {news?.ok ? <Notice lead={news.text} /> : null}
        {failed ? (
          <Notice lead={`This check failed: ${sentence(failed.message)}`} problem>
            {kind === "down" ? "" : "Only scheduled checks can mark the monitor as down."}
          </Notice>
        ) : null}
      </div>
      {news && !news.ok ? <Notice lead="That did not work." problem alert>{news.text}</Notice> : null}

      <section class="cn-section">
        <h3 class="cn-caption">
          <span>Last 60 checks</span>
          <span>{push ? "newest on the right" : "taller is slower"}</span>
        </h3>
        <div class="cn-bars" role="img" aria-label={barsLabel(m)}>
          {showBars.map((b, i) => (
            <i key={i} class={b.kind === "up" ? undefined : `cn-bar-${b.kind}`} style={b.kind === "up" || b.kind === "degraded" ? { height: `${b.height}%` } : undefined} />
          ))}
        </div>
      </section>

      {history.state === "ok" ? (
        <>
          <HistoryBars caption="Last 7 days" view={historyView("hours", { ...history.value, created_at: m.created_at, state: historyWords.state, latest: historyWords.latest }, now, deviceTimeZone(), history.at)} />
          <HistoryBars caption="Last year" view={historyView("days", { ...history.value, created_at: m.created_at, state: historyWords.state, latest: historyWords.latest }, now, deviceTimeZone(), history.at)} />
        </>
      ) : history.state === "failed" ? (
        <p class="cn-hint">The longer history could not be loaded. Close and open this monitor to try again.</p>
      ) : null}

      {m.days ? (
        <section class="cn-section">
          <h3 class="cn-caption">Last 30 days</h3>
          <Days dots={dayDots(m.days, kind)} />
        </section>
      ) : null}

      {periods ? (
        <section class="cn-section">
          <h3 class="cn-caption">Uptime</h3>
          <table class="cn-table">
            <thead>
              <tr>
                <th scope="col">Period</th>
                <th scope="col" class="cn-num">Up</th>
                <th scope="col" class="cn-num">Degraded</th>
                <th scope="col" class="cn-num">Down</th>
                <th scope="col" class="cn-num cn-col-split" style={{ width: "88px" }}>Split</th>
              </tr>
            </thead>
            <tbody>
              {periods.map(([label, raw]) => {
                const s = toShares(raw);
                return (
                  <tr key={label}>
                    <th scope="row">{label}</th>
                    {s ? (
                      <>
                        {s.map((v, i) => (
                          <td class="cn-num" key={i}>{pct(v)}</td>
                        ))}
                        <td class="cn-num cn-col-split">
                          <Split shares={s} />
                        </td>
                      </>
                    ) : (
                      <td class="cn-num cn-is-quiet" colSpan={4}>No data</td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      ) : extra.state === "failed" ? (
        <Notice lead="Uptime not loaded." problem>{extra.text}</Notice>
      ) : null}

      {m.subchecks.length ? (
        <section class="cn-section">
          <h3 class="cn-caption">Sub-checks</h3>
          <ul class="cn-list">
            {m.subchecks.map((s) => {
              const left = s.expires_at === null ? "no end time" : s.expires_at > now ? `ends in ${duration(s.expires_at - now)}` : "expired";
              return (
                <li key={s.name}>
                  <span>{s.name}</span>
                  <span class={`cn-data ${tone(s.state)}`}>{`${WORD[s.state]} · ${left}`}</span>
                </li>
              );
            })}
          </ul>
          <p class="cn-hint">A sub-check is not a push. The sender must also push the monitor itself.</p>
        </section>
      ) : null}

      {changes ? (
        <section class="cn-section">
          <h3 class="cn-caption">Changes</h3>
          <ul class="cn-list">
            {changes.length ? (
              changes.map((c, i) => (
                <li key={`${c.at}-${i}`}>
                  <span>{changeText(changes, i)}</span>
                  <span class="cn-data">{when(c.at, now)}</span>
                </li>
              ))
            ) : (
              <li>
                <span class="cn-soft">{kind === "nodata" ? "Nothing yet." : "No changes in the last 90 days."}</span>
              </li>
            )}
          </ul>
        </section>
      ) : null}

      <section class="cn-section">
        <h3 class="cn-caption">Setup</h3>
        <dl class="cn-facts">
          {facts.map(([k, v]) => [<dt key={`t-${k}`}>{k}</dt>, <dd key={`d-${k}`}>{v}</dd>])}
        </dl>
      </section>

      {push ? <HowToPush token={m.push_token} /> : null}
      {showsBadge(visibility) && m.on_public_page !== false ? <CopyBadge id={m.id} /> : null}

      {pausing ? <PauseDialog targets={[m]} onClose={() => setPausing(false)} onChanged={(list) => list.forEach(actions.put)} onRefresh={() => void actions.refresh()} maintenance={m.pause_reason !== undefined} onExpired={actions.sessionExpired} /> : null}
    </>
  );
}

/** One longer-history strip: the same check bars, oldest left, opened scrolled to the newest. */
function HistoryBars({ caption, view }: { caption: string; view: ReturnType<typeof historyView> }) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = strip.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [view.bars.length]);
  return (
    <section class="cn-section">
      <h3 class="cn-caption">
        <span>{caption}</span>
        <span>newest on the right · scrolls sideways</span>
      </h3>
      <div
        class="cn-bars cn-bars-history"
        ref={strip}
        role="img"
        aria-label={view.label}
        title={view.summary}
        tabIndex={0}
        onKeyDown={(e) => {
          const el = strip.current;
          if (!el) return;
          const next = historyKeyScroll(e.key, { scrollLeft: el.scrollLeft, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth }, e);
          if (next === null) return;
          e.preventDefault();
          el.scrollLeft = next;
        }}
      >
        {view.bars.map((b, i) => (
          <i key={i} class={b === "up" ? undefined : `cn-bar-${b}`} style={b === "up" || b === "degraded" ? { height: historyBarHeight(b) } : undefined} />
        ))}
      </div>
      <p class="cn-hint">{view.hint}</p>
    </section>
  );
}

/**
 * Copy the monitor's status badge address. Offered only while the public
 * status page is on, because the badge is public then and anyone with the link
 * sees the monitor's name and state.
 */
function CopyBadge({ id }: { id: string }) {
  const [said, setSaid] = useState<string>();
  const [revealed, setRevealed] = useState(false);
  const uid = useId();
  const section = useRef<HTMLElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const url = badgeUrl(location.origin, id);
  useEffect(() => {
    if (!revealed) return;
    field.current?.focus();
    field.current?.select();
  }, [revealed]);
  async function copy() {
    const result = await copyText(url, copyContainerFor(section.current));
    if (result === "manual") {
      setSaid(undefined);
      setRevealed(true);
    } else {
      setRevealed(false);
      setSaid("Copied the badge link.");
    }
  }
  function hide() {
    setRevealed(false);
    setSaid(undefined);
    requestAnimationFrame(() => copyButton.current?.focus());
  }
  return (
    <section class="cn-section cn-badge" ref={section}>
      <h3 class="cn-caption">Status badge</h3>
      <div class="cn-row-actions">
        <button type="button" class="cn-btn cn-btn-outline" ref={copyButton} onClick={() => void copy()}>
          Copy badge
        </button>
        <span class="cn-hint" role="status">
          {said ?? ""}
        </span>
      </div>
      <p class="cn-hint">Anyone with the link can see this monitor's name and state.</p>
      {revealed ? (
        <>
          <div class="cn-field">
            <label for={`${uid}-badge`}>Badge link</label>
            <textarea
              class="cn-input cn-mono cn-reveal"
              id={`${uid}-badge`}
              ref={field}
              readOnly
              rows={2}
              value={url}
              onFocus={(e) => e.currentTarget.select()}
              onClick={(e) => e.currentTarget.select()}
            />
            <p class="cn-hint">This browser did not let the page copy. The link is selected: copy it by hand, then press Hide.</p>
          </div>
          <div class="cn-row-actions">
            <button type="button" class="cn-btn cn-btn-outline" onClick={hide}>
              Hide
            </button>
          </div>
        </>
      ) : null}
    </section>
  );
}

/**
 * How a sender pushes. The token is copied, never shown: over plain http,
 * where the browser has no clipboard API, the copy uses a temporary selected
 * field inside the open dialog and the old copy command; if that fails too,
 * or the field could not take focus, the command is shown once in a
 * selectable field with a Hide button.
 */
export function HowToPush({ token, edit = false }: { token: string | null; edit?: boolean }) {
  const [said, setSaid] = useState<string>();
  const [revealed, setRevealed] = useState(false);
  const id = useId();
  const section = useRef<HTMLElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const revealedField = useRef<HTMLTextAreaElement>(null);
  const base = `${location.origin}/api/push`;
  // Built from parts so the example is never taken for a leaked credential by secret scanners.
  const header = "Authorization";
  const shown = `curl -X POST ${base} \\\n  -H "${header}: Bearer YOUR-PUSH-TOKEN"`;
  const command = token ? shown.replace("YOUR-PUSH-TOKEN", token) : "";
  useEffect(() => {
    if (!revealed) return;
    const field = revealedField.current;
    field?.focus();
    field?.select();
  }, [revealed]);
  async function copy() {
    if (!token) return;
    // The field must sit inside the open modal dialog, or the dialog's focus trap keeps it from taking focus.
    const result = await copyText(command, copyContainerFor(section.current));
    if (result === "manual") {
      setSaid(undefined);
      setRevealed(true);
    } else {
      setRevealed(false);
      setSaid("Copied, with the token.");
    }
  }
  function hide() {
    setRevealed(false);
    setSaid(undefined);
    // The Hide button disappears with the field: put focus back on the copy button.
    requestAnimationFrame(() => copyButton.current?.focus());
  }
  return (
    <section class="cn-section" ref={section}>
      {edit ? <span class="cn-field-name">How to push</span> : <h3 class="cn-caption">How to push</h3>}
      <pre class="cn-code" tabIndex={0} aria-label="Push command">
        {shown}
      </pre>
      <div class="cn-row-actions">
        <button type="button" class="cn-btn cn-btn-outline" ref={copyButton} disabled={!token} onClick={() => void copy()}>
          Copy with token
        </button>
        <span class="cn-hint" role="status">
          {said ?? ""}
        </span>
      </div>
      {revealed ? (
        <>
          <div class="cn-field">
            <label for={`${id}-cmd`}>Command with your token</label>
            <textarea
              class="cn-input cn-mono cn-reveal"
              id={`${id}-cmd`}
              ref={revealedField}
              readOnly
              rows={2}
              value={command}
              onFocus={(e) => e.currentTarget.select()}
              onClick={(e) => e.currentTarget.select()}
            />
            <p class="cn-hint">This browser did not let the page copy. The command is selected: copy it by hand, then press Hide.</p>
          </div>
          <div class="cn-row-actions">
            <button type="button" class="cn-btn cn-btn-outline" onClick={hide}>
              Hide
            </button>
          </div>
        </>
      ) : null}
      {edit ? <p class="cn-hint">A sub-check is not a push. The sender must also push the monitor itself.</p> : null}
    </section>
  );
}
