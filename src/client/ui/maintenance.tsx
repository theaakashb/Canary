// Maintenance windows: the list with each window's status and "End now",
// and the form for a new or changed window.

import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, problemText, saveFailure, serverNow } from "../lib/api.ts";
import {
  LENGTH_UNITS,
  WINDOW_FIELD_ORDER,
  changeWindowForm,
  describePlan,
  describeStatus,
  deviceTimeZone,
  autoReadFailure,
  emptyWindowForm,
  nextRefreshDelay,
  planWindowSave,
  rebaseWindowForm,
  saveWindowRequest,
  timeZoneChoices,
  windowFormFrom,
  windowProblem,
  type WindowField,
  type WindowForm,
  type WindowProblems,
} from "../lib/maintenance.ts";
import type { ApiMaintenanceWindow } from "../lib/types.ts";
import type { Actions, Data } from "./app.tsx";
import { DeleteDialog } from "./dialogs.tsx";
import { Seg, Switch, TextField, UnitField } from "./fields.tsx";
import { Bird, Notice } from "./parts.tsx";

const DAYS: [number, string][] = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]];

export function MaintenancePage({ data, actions, kind, id }: { data: Data; actions: Actions; kind?: "new" | "edit"; id?: string }) {
  const [windows, setWindows] = useState<ApiMaintenanceWindow[]>();
  const [loadProblem, setLoadProblem] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [focusEdit, setFocusEdit] = useState<string>();
  // How far this device's clock is from the server's (from the Date header):
  // rows are judged by the server's clock, so a fast or slow device shows the right state.
  const [skew, setSkew] = useState(0);
  const tick = data.signInTick;
  const updatedAt = data.updatedAt;

  // Read the windows now, with each refresh of the monitors, and again after signing in.
  useEffect(() => {
    let live = true;
    api.windowsWithClock().then(
      (answer) => {
        if (!live) return;
        setWindows(answer.windows);
        setSkew(answer.skew);
        setLoadProblem(undefined);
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
  }, [tick, updatedAt]);

  // A window that starts or ends while the list is open changes its row at once:
  // read the windows again when the next start or end passes, and when the tab comes back.
  useEffect(() => {
    if (!windows) return;
    let live = true;
    const again = () => {
      api.windowsWithClock().then(
        (answer) => {
          if (!live) return;
          setWindows(answer.windows);
          setSkew(answer.skew);
          setLoadProblem(undefined);
        },
        (error: unknown) => {
          if (!live) return;
          // An automatic read that meets an ended session refreshes the page's session the quiet way:
          // a sign-in dialog the person cancelled stays closed until they act.
          if (autoReadFailure(error) === "refresh") void actions.refresh();
          else setLoadProblem(problemText(error));
        },
      );
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const delay = nextRefreshDelay(windows, serverNow(Date.now(), skew));
    if (delay !== null) timer = setTimeout(again, Math.min(2_147_000_000, delay));
    const onVisible = () => {
      if (!document.hidden) again();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [windows, data.now, skew]);

  /** Read the windows after another change came first. Undefined when that fails too. */
  async function reload(): Promise<ApiMaintenanceWindow[] | undefined> {
    try {
      const answer = await api.windowsWithClock();
      setWindows(answer.windows);
      setSkew(answer.skew);
      return answer.windows;
    } catch {
      return undefined;
    }
  }

  if (kind) return <WindowFormPage data={data} actions={actions} kind={kind} id={id} windows={windows} loadProblem={loadProblem} reload={reload} />;

  // The server's clock, read at render time: a window that just ended reads "Ended" and one just starting "Running".
  const now = serverNow(Date.now(), skew);
  // After End now the button becomes an Edit link in the same row: put keyboard focus there.
  useEffect(() => {
    if (!focusEdit) return;
    document.querySelector<HTMLElement>(`[data-edit-window="${CSS.escape(focusEdit)}"]`)?.focus();
    setFocusEdit(undefined);
  }, [focusEdit, windows]);
  async function end(w: ApiMaintenanceWindow) {
    setBusy(w.id);
    setProblem(undefined);
    try {
      const ended = await api.endWindow(w.id);
      setWindows((list) => list?.map((x) => (x.id === ended.id ? ended : x)));
      setFocusEdit(ended.id);
      actions.say(`Ended ${ended.name}.`);
      // The monitors it covered are resumed at once: read them again so their pages agree.
      void actions.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else if (error instanceof ApiError && error.code === "conflict" && (await reload())) {
        setProblem("This window was changed elsewhere at the same moment. The list now shows the change. Try again if you still want to end it.");
      } else if (error instanceof ApiError) setProblem(windowProblem(error.code, error.message).text);
      else setProblem(problemText(error));
    } finally {
      setBusy(undefined);
    }
  }

  async function toggle(w: ApiMaintenanceWindow, enabled: boolean) {
    setBusy(w.id);
    setProblem(undefined);
    try {
      const changed = await api.updateWindow(w.id, { enabled });
      setWindows((list) => list?.map((x) => (x.id === changed.id ? changed : x)));
      actions.say(`Switched ${enabled ? "on" : "off"} ${changed.name}.`);
      // The monitors it covers are paused or resumed at once.
      void actions.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else if (error instanceof ApiError && error.status !== 0) setProblem(windowProblem(error.code, error.message).text);
      else setProblem(problemText(error));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <>
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            Maintenance
          </h1>
          <p class="cn-lead">Plan quiet time ahead. During a window the chosen monitors show Maintenance, send no alerts, and the time does not count toward uptime.</p>
        </div>
        <a class="cn-btn cn-btn-primary" href="/maintenance/new">
          New window
        </a>
      </div>
      {problem ? (
        <Notice lead="That did not work." problem alert>
          {problem}
        </Notice>
      ) : null}
      {loadProblem ? (
        <Notice lead="Not loaded." problem>
          {loadProblem}
        </Notice>
      ) : !windows ? (
        <p class="cn-soft">Loading windows…</p>
      ) : windows.length === 0 ? (
        <p class="cn-card cn-soft">No windows planned. To pause something right now, open the monitor and press Pause.</p>
      ) : (
        <ul class="cn-card-list">
          {windows.map((w) => {
            const status = describeStatus(w, now);
            const edit = `/maintenance/${encodeURIComponent(w.id)}/edit`;
            const readOnly = w.read_only ?? w.copied === true;
            return (
              <li key={w.id}>
                <div class="cn-row-actions cn-window-row">
                  <div class="cn-window-who">
                    <h2 class="cn-h2">{w.name}</h2>
                    <p class="cn-data cn-soft">{describePlan(w, data.monitors ?? [], now)}</p>
                  </div>
                  <div class="cn-row-actions">
                    {status.kind === "running" ? (
                      <>
                        <span class="cn-tag">
                          <Bird mood="resting" mini label={false} />
                          {status.text}
                        </span>
                        {readOnly ? null : (
                          <button type="button" class="cn-btn cn-btn-outline" disabled={busy === w.id} onClick={() => void end(w)}>
                            End now
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        <span class={`cn-tag${status.kind === "ended" ? " cn-is-quiet" : ""}`}>{status.text}</span>
                        {w.copied ? <span class="cn-chip">Copied</span> : null}
                        {readOnly ? null : (
                          <a class="cn-btn cn-btn-outline" href={edit} data-edit-window={w.id}>
                            Edit<span class="cn-sr"> {w.name}</span>
                          </a>
                        )}
                      </>
                    )}
                    {readOnly || status.kind === "ended" ? null : (
                      <Switch
                        label={<>Enabled<span class="cn-sr">: {w.name}</span></>}
                        checked={w.enabled !== false}
                        busy={busy === w.id}
                        onChange={(on) => void toggle(w, on)}
                      />
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

function WindowFormPage({ data, actions, kind, id, windows, loadProblem, reload }: {
  data: Data;
  actions: Actions;
  kind: "new" | "edit";
  id?: string;
  windows?: ApiMaintenanceWindow[];
  loadProblem?: string;
  reload: () => Promise<ApiMaintenanceWindow[] | undefined>;
}) {
  const device = useRef(deviceTimeZone()).current;
  const isEdit = kind === "edit";
  const existing = isEdit ? windows?.find((w) => w.id === id) : undefined;
  const [initial, setInitial] = useState<WindowForm | null>(kind === "new" ? emptyWindowForm(Date.now(), device) : null);
  const [v, setV] = useState<WindowForm | null>(initial);
  const [problems, setProblems] = useState<WindowProblems>({});
  const [formProblem, setFormProblem] = useState<string>();
  const [formLead, setFormLead] = useState("Not saved.");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteProblem, setDeleteProblem] = useState<string>();
  const notice = useRef<HTMLDivElement>(null);
  const monitors = data.monitors ?? [];

  useEffect(() => {
    if (isEdit && existing && !initial) {
      const form = windowFormFrom(existing, device);
      setInitial(form);
      setV(form);
    }
  }, [isEdit, existing, initial, device]);

  // Change one field; problems of that field (and of the ones it decides) go away at once.
  const set = <K extends keyof WindowForm>(key: K, value: WindowForm[K]) => {
    if (!v) return;
    const next = changeWindowForm(v, problems, key, value);
    setV(next.form);
    setProblems(next.problems);
  };
  const focusField = (field: WindowField) => {
    const ids: Partial<Record<WindowField, string>> = {
      name: "w-name",
      repeat: "w-repeat-once",
      starts: "w-starts",
      ends: "w-ends",
      weekdays: "w-day-1",
      at: "w-at",
      length: "w-length",
      timezone: "w-timezone",
      monitors: "w-scope-all",
    };
    const el = document.getElementById(ids[field] ?? "");
    el?.focus();
  };

  if (isEdit && !v) {
    return (
      <>
        <div class="cn-pagehead">
          <div>
            <h1 class="cn-title" id="main-title" tabIndex={-1}>
              Edit window
            </h1>
          </div>
        </div>
        {loadProblem ? (
          <Notice lead="Not loaded." problem>{loadProblem}</Notice>
        ) : windows && !existing ? (
          <p class="cn-card cn-soft">
            This window does not exist, or it was deleted. <a href="/maintenance">Back to maintenance</a>
          </p>
        ) : (
          <p class="cn-soft">Loading the window…</p>
        )}
      </>
    );
  }
  if (!v) return null;

  async function save(e: Event) {
    e.preventDefault();
    const plan = planWindowSave(v!, isEdit ? initial : null, existing ?? undefined, monitors);
    if ("problems" in plan) {
      setProblems(plan.problems);
      setFormProblem(undefined);
      const first = WINDOW_FIELD_ORDER.find((f) => plan.problems[f]);
      if (first) focusField(first);
      return;
    }
    setProblems({});
    setFormProblem(undefined);
    // "Saved." without a request only when the form and the window are truly equal.
    if (plan.request === "none") {
      actions.navigate("/maintenance");
      actions.say("Saved.");
      return;
    }
    setBusy(true);
    try {
      // The request, then the monitors read again: a window that started, changed or ended affects them.
      await saveWindowRequest(
        { create: (body) => api.createWindow(body), update: (body) => api.updateWindow(id!, body), refresh: () => void actions.refresh() },
        plan,
      );
      actions.navigate("/maintenance");
      actions.say(isEdit ? "Saved." : `Added ${String(plan.body.name)}.`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        actions.sessionExpired();
      } else if (error instanceof ApiError && error.status !== 0) {
        let found = windowProblem(error.code, error.message);
        const now = error.code === "conflict" ? await reload() : undefined;
        if (now) {
          const stored = now.find((w) => w.id === id);
          if (stored) {
            const form = windowFormFrom(stored, device);
            setInitial(form);
            setV((typed) => rebaseWindowForm(typed!, initial!, form));
            found = { text: "This window was changed elsewhere at the same moment. The form now shows that change together with yours. Check it, then save again." };
          } else found = windowProblem("not_found", "");
        }
        if (found.field) {
          setProblems({ [found.field]: found.text });
          setFormProblem(undefined);
          focusField(found.field);
        } else {
          setFormLead("Not saved.");
          setFormProblem(found.text);
          requestAnimationFrame(() => notice.current?.focus());
        }
      } else {
        // No answer came: the window may already be stored (or changed), so do not say "Not saved.".
        const failed = saveFailure(error);
        setFormLead(failed.lead);
        setFormProblem(failed.text);
        requestAnimationFrame(() => notice.current?.focus());
      }
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!isEdit) return;
    setBusy(true);
    try {
      await api.removeWindow(id!);
      void actions.refresh();
      actions.navigate("/maintenance");
      actions.say(`Deleted ${existing?.name ?? "the window"}.`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else if (error instanceof ApiError && error.status !== 0) setDeleteProblem(windowProblem(error.code, error.message).text);
      else setDeleteProblem(problemText(error));
      setBusy(false);
    }
  }

  if (isEdit && existing?.copied && (existing.read_only ?? true)) {
    return (
      <>
        <div class="cn-pagehead">
          <div>
            <h1 class="cn-title" id="main-title" tabIndex={-1}>
              Edit window
            </h1>
          </div>
        </div>
        <Notice lead="Copied from the main Canary.">Change it there.</Notice>
        <p>
          <a class="cn-btn cn-btn-outline" href="/maintenance">
            Back to maintenance
          </a>
        </p>
      </>
    );
  }

  const p = problems;
  const repeating = v.repeat !== "once";
  return (
    <>
      <form class="cn-form" onSubmit={(e) => void save(e)} noValidate>
        <div class="cn-pagehead">
          <div>
            <h1 class="cn-title" id="main-title" tabIndex={-1}>
              {isEdit ? "Edit window" : "New window"}
            </h1>
          </div>
        </div>
        {formProblem ? (
          <div ref={notice} tabIndex={-1}>
            <Notice lead={formLead} problem alert>
              {formProblem}
            </Notice>
          </div>
        ) : null}
        {existing?.enabled === false ? (
          <Notice lead="This window is off.">
            It pauses nothing, also after you save. Switch it on in the <a href="/maintenance">maintenance list</a>.
          </Notice>
        ) : null}
        <fieldset class="cn-fieldset">
          <legend>When it runs</legend>
          <TextField id="w-name" label="Name" value={v.name} onInput={(x) => set("name", x)} problem={p.name} />
          <Seg
            id="w-repeat"
            label="Repeats"
            value={v.repeat}
            options={[["once", "Once"], ["daily", "Every day"], ["weekly", "Every week"]]}
            onChange={(x) => set("repeat", x)}
          />
          {v.repeat === "once" ? (
            <>
              <div class="cn-field-row">
                <TextField id="w-starts" label="Starts" type="datetime-local" value={v.starts} onInput={(x) => set("starts", x)} problem={p.starts} />
                <TextField id="w-ends" label="Ends" type="datetime-local" value={v.ends} onInput={(x) => set("ends", x)} problem={p.ends} />
              </div>
              <p class="cn-hint">Starts and Ends are in this device's time zone ({device}).</p>
            </>
          ) : null}
          {v.repeat === "weekly" ? (
            <fieldset class="cn-field">
              <legend class="cn-field-name">On</legend>
              <div class="cn-seg cn-seg-days">
                {DAYS.map(([day, word]) => (
                  <label key={day}>
                    <input
                      id={`w-day-${day}`}
                      type="checkbox"
                      checked={v.weekdays.includes(day)}
                      aria-describedby={p.weekdays ? "w-weekdays-e" : undefined}
                      aria-invalid={p.weekdays ? true : undefined}
                      onChange={(e) => {
                        const next = e.currentTarget.checked ? [...v.weekdays, day] : v.weekdays.filter((d) => d !== day);
                        set("weekdays", next);
                      }}
                    />
                    {word}
                  </label>
                ))}
              </div>
              {p.weekdays ? <p class="cn-error" id="w-weekdays-e">{p.weekdays}</p> : null}
            </fieldset>
          ) : null}
          {repeating ? (
            <div class="cn-field-row">
              <TextField id="w-at" label="Starts at" type="time" value={v.at} onInput={(x) => set("at", x)} problem={p.at} />
              <UnitField id="w-length" label="Lasts" value={v.length} units={LENGTH_UNITS} onInput={(x) => set("length", x)} problem={p.length} hint="1 minute or more, up to 7 days." />
            </div>
          ) : null}
          {repeating ? (
            <div class="cn-field">
              <label for="w-timezone">Time zone</label>
              <select
                class="cn-select"
                id="w-timezone"
                value={v.timezone}
                aria-invalid={p.timezone ? true : undefined}
                aria-describedby={p.timezone ? "w-timezone-e w-timezone-h" : "w-timezone-h"}
                onChange={(e) => set("timezone", e.currentTarget.value)}
              >
                {timeZoneChoices(device, v.timezone).map((z) => (
                  <option key={z.value} value={z.value}>
                    {z.label}
                  </option>
                ))}
              </select>
              {p.timezone ? <p class="cn-error" id="w-timezone-e">{p.timezone}</p> : null}
              <p class="cn-hint" id="w-timezone-h">The window starts at this clock time on each chosen day, even when the clocks change for daylight saving.</p>
            </div>
          ) : null}
        </fieldset>

        <fieldset class="cn-fieldset">
          <legend>Which monitors</legend>
          <Seg
            id="w-scope"
            label=""
            ariaLabel="Which monitors"
            value={v.scope}
            options={[["all", "All monitors"], ["some", "Chosen monitors"]]}
            onChange={(x) => set("scope", x)}
            hint={v.scope === "all" ? "Monitors you add later are included." : undefined}
            describedBy={p.monitors ? "w-monitors-e" : undefined}
            invalid={!!p.monitors}
          />
          {p.monitors ? <p class="cn-error" id="w-monitors-e">{p.monitors}</p> : null}
          {v.scope === "some" ? (
            monitors.length ? (
              <div class="cn-checks" role="group" aria-label="Monitors in this window" aria-describedby={p.monitors ? "w-monitors-e" : undefined}>
                {monitors.map((m) => (
                  <label class="cn-choice" key={m.id}>
                    <input
                      type="checkbox"
                      checked={v.monitorIds.includes(m.id)}
                      onChange={(e) => {
                        const next = e.currentTarget.checked ? [...v.monitorIds, m.id] : v.monitorIds.filter((x) => x !== m.id);
                        set("monitorIds", next);
                      }}
                    />
                    <span>
                      {m.name}
                      <small>{m.group ?? "No group"}</small>
                    </span>
                  </label>
                ))}
              </div>
            ) : (
              <p class="cn-hint">There are no monitors yet. Choose All monitors, or add a monitor first.</p>
            )
          ) : null}
        </fieldset>

        <div class="cn-row-actions cn-form-actions">
          <div class="cn-row-actions">
            <button class="cn-btn cn-btn-primary" disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </button>
            <a class="cn-btn cn-btn-text" href="/maintenance">
              Cancel
            </a>
          </div>
          {isEdit ? (
            <button type="button" class="cn-btn cn-btn-danger" onClick={() => setDeleting(true)}>
              Delete window
            </button>
          ) : null}
        </div>
      </form>
      {deleting ? (
        <DeleteDialog
          title="Delete this window?"
          body="Its planned times are removed, and the monitors it covers leave maintenance. This cannot be undone."
          confirm="Delete window"
          busy={busy}
          problem={deleteProblem}
          onClose={() => {
            setDeleting(false);
            setDeleteProblem(undefined);
          }}
          onDelete={() => void remove()}
        />
      ) : null}
    </>
  );
}
