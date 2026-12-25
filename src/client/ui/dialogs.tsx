// Dialogs for one short decision: how long to pause, and whether to delete.
// Built on the browser's <dialog>, which keeps focus inside and closes on Escape.

import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { api, ApiError, problemText, type Refusal } from "../lib/api.ts";
import { MAX_BULK_IDS } from "../../budget.ts";
import { clock } from "../lib/format.ts";
import { pauseSeconds, type Amount, type PauseChoice, type Unit } from "../lib/form.ts";
import type { ApiMonitor } from "../lib/types.ts";
import { Notice } from "./parts.tsx";

// The last control focused outside any dialog. A button that was clicked and
// then disabled (Save while saving) loses focus to the body, so the element
// focused at mount is not always the one to return to.
let lastFocused: HTMLElement | null = null;
if (typeof document !== "undefined") {
  document.addEventListener(
    "focusin",
    (e) => {
      const t = e.target;
      if (t instanceof HTMLElement && !t.closest("dialog")) lastFocused = t;
    },
    true,
  );
}

/** A modal dialog that opens when shown and gives focus back to where it was when it closes. */
export function Modal({ titleId, onClose, children }: { titleId: string; onClose(): void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const now = document.activeElement;
    const back = now instanceof HTMLElement && now !== document.body ? now : lastFocused;
    ref.current?.showModal();
    return () => {
      // After the dialog is gone from the page, put focus back where it was; retry a
      // few frames in case that control was disabled or redrawn while saving.
      let tries = 0;
      const restore = () => {
        if (back?.isConnected && !back.hasAttribute("disabled")) back.focus();
        if (document.activeElement !== back && tries++ < 10) requestAnimationFrame(restore);
      };
      requestAnimationFrame(restore);
    };
  }, []);
  return (
    <dialog
      ref={ref}
      class="cn-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        // A click on the veil, outside the dialog's box, closes it.
        const d = ref.current;
        if (d && e.target === d) {
          const r = d.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onClose();
        }
      }}
    >
      {children}
    </dialog>
  );
}

const CHOICES: { value: PauseChoice; word: string; note?: string }[] = [
  { value: "30m", word: "30 minutes" },
  { value: "1h", word: "1 hour" },
  { value: "4h", word: "4 hours" },
  { value: "morning", word: "Until tomorrow, 08:00" },
  { value: "custom", word: "Another length" },
  { value: "open", word: "Until I resume it", note: "Stays paused until someone presses Resume" },
];

/** No answer, or a server error: the change may have been made. */
export const isUnknown = (error: unknown) => error instanceof ApiError && (error.status === 0 || error.status >= 500);

/** Pause one or more monitors: for a set time, or until resumed. */
export function PauseDialog({ targets, onClose, onChanged, onBulk, onRefresh, maintenance = false, onExpired }: {
  targets: ApiMonitor[];
  onClose(): void;
  onChanged(changed: ApiMonitor[]): void;
  /** For several monitors: who was left as it was. Without it, they are listed in the dialog. */
  onBulk?(refused: Refusal[]): void;
  /** Read the monitors again: it failed, but some may be paused. */
  onRefresh(): void;
  maintenance?: boolean;
  onExpired?: () => void;
}) {
  const id = useId();
  const [choice, setChoice] = useState<PauseChoice>("1h");
  const [custom, setCustom] = useState<Amount>({ n: "2", unit: "hours" });
  const [problem, setProblem] = useState<string>();
  const [unknown, setUnknown] = useState(false);
  const [fieldProblem, setFieldProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const now = Date.now();
  const title = targets.length === 1 ? `Pause ${targets[0].name}` : `Pause ${targets.length} monitors`;

  async function submit(e: Event) {
    e.preventDefault();
    const seconds = pauseSeconds(choice, Date.now(), custom);
    if (seconds !== null && typeof seconds === "object") {
      setFieldProblem(seconds.problem);
      return;
    }
    setFieldProblem(undefined);
    setBusy(true);
    // Once a batch or an earlier try may have paused some, that stays so whatever happens next.
    let some = unknown;
    try {
      if (targets.length === 1 && !onBulk) {
        onChanged([await api.pause(targets[0].id, seconds ?? undefined)]);
      } else {
        const ids = targets.map((m) => m.id);
        let monitors: ApiMonitor[] = [];
        const refused: Refusal[] = [];
        for (let i = 0; i < ids.length; i += MAX_BULK_IDS) {
          const batch = ids.slice(i, i + MAX_BULK_IDS);
          const answer = await api.bulk(batch, { action: "pause", duration_seconds: seconds ?? undefined });
          monitors = answer.monitors;
          refused.push(...answer.refused);
          some ||= answer.refused.length < batch.length;
        }
        onChanged(monitors.filter((m) => ids.includes(m.id)));
        if (onBulk) onBulk(refused);
        else if (refused.length) {
          setUnknown(some);
          setProblem(refused.map((r) => `${r.name ?? "Deleted monitor"}: ${r.message}`).join(" "));
          return;
        }
      }
      onClose();
    } catch (error) {
      some ||= isUnknown(error);
      setUnknown(some);
      // The session ended: offer sign-in over this dialog instead of an error; press Pause again after.
      if (error instanceof ApiError && error.status === 401) onExpired?.();
      else {
        if (some) onRefresh();
        setProblem(`${targets.length === 1 ? targets[0].name : `${targets.length} monitors`}: ${problemText(error)}`);
      }
    } finally {
      setBusy(false);
    }
  }

  const ends = (c: PauseChoice) => {
    const s = pauseSeconds(c, now, custom);
    return typeof s === "number" ? `Starts again at ${clock(now + s * 1000)}` : undefined;
  };

  return (
    <Modal titleId={`${id}-t`} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <h2 class="cn-h2" id={`${id}-t`}>
          {title}
        </h2>
        <p class="cn-soft">Checks stop and no alerts are sent. The paused time does not count toward uptime.</p>
        {problem ? <Notice lead={!unknown ? "Not paused." : targets.length === 1 ? "It may be paused." : "Some may be paused. Check the list."} problem alert>{problem}</Notice> : null}
        <fieldset class="cn-field">
          <legend class="cn-field-name">For how long</legend>
          <div>
            {CHOICES.map((c) => (
              <label class="cn-choice" key={c.value}>
                <input type="radio" name="pause" value={c.value} checked={choice === c.value} onChange={() => setChoice(c.value)} />
                <span>
                  {c.word}
                  {choice === c.value && (c.note || (c.value !== "custom" && ends(c.value))) ? <small>{c.note ?? ends(c.value)}</small> : null}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        {choice === "custom" ? (
          <div class="cn-field">
            <label for={`${id}-n`}>Length</label>
            <div class="cn-with-unit">
              <input
                class="cn-input"
                id={`${id}-n`}
                type="number"
                min="1"
                inputMode="numeric"
                value={custom.n}
                aria-invalid={fieldProblem ? true : undefined}
                aria-describedby={fieldProblem ? `${id}-e` : undefined}
                onInput={(e) => setCustom({ ...custom, n: e.currentTarget.value })}
              />
              <select class="cn-select" aria-label="Unit" value={custom.unit} onChange={(e) => setCustom({ ...custom, unit: e.currentTarget.value as Unit })}>
                <option value="minutes">minutes</option>
                <option value="hours">hours</option>
                <option value="days">days</option>
              </select>
            </div>
            {fieldProblem ? <p class="cn-error" id={`${id}-e`}>{fieldProblem}</p> : <p class="cn-hint">{ends("custom") ?? ""}</p>}
          </div>
        ) : null}
        {maintenance ? <p class="cn-hint">For work you plan ahead, use a maintenance window.</p> : null}
        <div class="cn-row-actions">
          <button type="button" class="cn-btn cn-btn-text" onClick={onClose}>
            Cancel
          </button>
          <button class="cn-btn cn-btn-primary" disabled={busy}>
            {busy ? "Pausing…" : "Pause"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Confirm a delete. */
export function DeleteDialog({ onClose, onDelete, busy, problem, title = "Delete this monitor?", body = "Its history and waiting alerts are deleted with it. This cannot be undone.", confirm = "Delete monitor" }: {
  onClose(): void;
  onDelete(): void;
  busy: boolean;
  problem?: string;
  title?: string;
  body?: string;
  confirm?: string;
}) {
  const id = useId();
  return (
    <Modal titleId={`${id}-t`} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onDelete();
        }}
      >
        <h2 class="cn-h2" id={`${id}-t`}>
          {title}
        </h2>
        <p class="cn-soft">{body}</p>
        {problem ? <Notice lead="Not deleted." problem alert>{problem}</Notice> : null}
        <div class="cn-row-actions">
          <button type="button" class="cn-btn cn-btn-text" onClick={onClose}>
            Keep it
          </button>
          <button class="cn-btn cn-btn-danger" disabled={busy}>
            {confirm}
          </button>
        </div>
      </form>
    </Modal>
  );
}
