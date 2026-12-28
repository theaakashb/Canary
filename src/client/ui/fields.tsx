// Form parts: fields with a visible label, a hint and a problem line.

import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { typedByPerson, type Amount, type Unit } from "../lib/form.ts";

export interface FieldProps {
  id: string;
  label: string;
  hint?: ComponentChildren;
  problem?: string;
}

function described(id: string, hint: unknown, problem?: string, undone = false): string | undefined {
  return [undone ? `${id}-u` : "", problem ? `${id}-e` : "", hint ? `${id}-h` : ""].filter(Boolean).join(" ") || undefined;
}

function Below({ id, hint, problem }: { id: string; hint?: ComponentChildren; problem?: string }) {
  return (
    <>
      {problem ? (
        <p class="cn-error" id={`${id}-e`}>
          {problem}
        </p>
      ) : null}
      {hint ? (
        <p class="cn-hint" id={`${id}-h`}>
          {hint}
        </p>
      ) : null}
    </>
  );
}

/**
 * For a secret field: `read` gives the input's text, or null after undoing a
 * fill the person did not make; `undone` is true from then until they type.
 * An event that leaves the text as it was undoes nothing, and keeps the note of an earlier fill.
 */
export function usePersonInput(): { undone: boolean; read(input: HTMLInputElement, value: string): string | null } {
  const [undone, setUndone] = useState(false);
  return {
    undone,
    read(input, value) {
      const typed = typedByPerson(input, document.activeElement);
      if (typed) setUndone(false);
      else if (input.value !== value) setUndone(true);
      if (typed) return input.value;
      input.value = value;
      return null;
    },
  };
}

/** Says that a fill was undone. An alert, so a screen reader reads it when it appears. */
export function Undone({ id }: { id: string }) {
  return (
    <p class="cn-hint" id={`${id}-u`} role="alert">
      Your browser filled this in, and Canary removed it: it could be your Canary sign-in. Type or paste the text instead.
    </p>
  );
}

export function TextField({ id, label, hint, problem, value, onInput, mono, type = "text", secret = type === "password", placeholder, list, inputMode, maxLength, disabled }: FieldProps & {
  value: string;
  onInput(v: string): void;
  mono?: boolean;
  type?: "text" | "url" | "password" | "datetime-local" | "time";
  /** Takes only what the person types: always so for a password field. */
  secret?: boolean;
  placeholder?: string;
  list?: string;
  inputMode?: "numeric" | "url" | "text" | "email";
  maxLength?: number;
  disabled?: boolean;
}) {
  const { undone, read } = usePersonInput();
  // Preact's types tie `list` to some input types only; both are plain attributes here.
  const kind = { type, list } as Record<string, string | undefined>;
  return (
    <div class="cn-field">
      <label for={id}>{label}</label>
      <input
        {...kind}
        class={`cn-input${mono ? " cn-mono" : ""}`}
        id={id}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        inputMode={inputMode}
        maxLength={maxLength}
        // Browsers ignore "off" on a password field and may fill in Canary's own sign-in.
        autoComplete={type === "password" ? "new-password" : "off"}
        spellcheck={false}
        aria-invalid={problem ? true : undefined}
        aria-describedby={described(id, hint, problem, undone)}
        onInput={(e) => {
          const text = secret ? read(e.currentTarget, value) : e.currentTarget.value;
          if (text !== null) onInput(text);
        }}
      />
      {undone ? <Undone id={id} /> : null}
      <Below id={id} hint={hint} problem={problem} />
    </div>
  );
}

export function UnitField({ id, label, hint, problem, value, units, onInput, max }: FieldProps & {
  value: Amount;
  units: readonly Unit[];
  onInput(v: Amount): void;
  max?: number;
}) {
  return (
    <div class="cn-field">
      <label for={id}>{label}</label>
      <div class="cn-with-unit">
        <input
          class="cn-input"
          id={id}
          type="number"
          min="0"
          max={max}
          inputMode="numeric"
          value={value.n}
          aria-invalid={problem ? true : undefined}
          aria-describedby={described(id, hint, problem)}
          onInput={(e) => onInput({ ...value, n: e.currentTarget.value })}
        />
        <select class="cn-select" aria-label={`${label}: unit`} value={value.unit} disabled={units.length === 1} onChange={(e) => onInput({ ...value, unit: e.currentTarget.value as Unit })}>
          {units.map((u) => (
            <option key={u} value={u}>
              {u}
            </option>
          ))}
        </select>
      </div>
      <Below id={id} hint={hint} problem={problem} />
    </div>
  );
}

export function Seg<T extends string>({ id, label, value, options, onChange, hint, ariaLabel, describedBy, invalid, disabled }: {
  id: string;
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange(v: T): void;
  hint?: ComponentChildren;
  /** A name for the group when no visible label is shown (the fieldset legend already names it). */
  ariaLabel?: string;
  /** The id of an error line that belongs to this group. */
  describedBy?: string;
  invalid?: boolean;
  disabled?: boolean;
}) {
  return (
    <div class="cn-field">
      {label ? (
        <span class="cn-field-name" id={`${id}-name`}>
          {label}
        </span>
      ) : null}
      <div class="cn-seg" role="radiogroup" aria-labelledby={label ? `${id}-name` : undefined} aria-label={label ? undefined : ariaLabel}>
        {options.map(([v, word]) => (
          <label key={v}>
            <input type="radio" name={id} value={v} checked={value === v} disabled={disabled} aria-describedby={describedBy} aria-invalid={invalid ? true : undefined} onChange={() => onChange(v)} />
            {word}
          </label>
        ))}
      </div>
      {hint ? <p class="cn-hint">{hint}</p> : null}
    </div>
  );
}

/** `busy` refuses a click without `disabled`, which would drop keyboard focus. */
export function Switch({ label, note, checked, onChange, disabled, busy }: { label: ComponentChildren; note?: string; checked: boolean; onChange(v: boolean): void; disabled?: boolean; busy?: boolean }) {
  return (
    <label class="cn-switch">
      <span>
        {label}
        {note ? <small>{note}</small> : null}
      </span>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} aria-disabled={busy || undefined} onClick={(e) => busy && e.preventDefault()} onChange={(e) => onChange(e.currentTarget.checked)} />
    </label>
  );
}
