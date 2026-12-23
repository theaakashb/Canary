// Sign in with the admin token. The token goes to Canary once, which answers
// with a session cookie; the page never keeps the token. The same form opens
// as a dialog over an open form when the session has ended, so nothing typed
// is lost.

import { useEffect, useId, useRef, useState } from "preact/hooks";
import { api, ApiError, problemText } from "../lib/api.ts";
import { Modal } from "./dialogs.tsx";
import { Bird, Notice } from "./parts.tsx";

function TokenForm({ onIn, onUnset, lead, inDialog = false }: { onIn(): void; onUnset(): void; lead?: string; inDialog?: boolean }) {
  const [problem, setProblem] = useState<string>();
  const [other, setOther] = useState<string>();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();

  async function submit(e: Event) {
    e.preventDefault();
    const field = input.current!;
    const token = field.value;
    if (!token) {
      setProblem("Type the admin token.");
      field.focus();
      return;
    }
    setBusy(true);
    setOther(undefined);
    try {
      await api.signIn(token);
      field.value = "";
      setProblem(undefined);
      onIn();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setProblem("That token is not right.");
        field.select();
      } else if (error instanceof ApiError && error.code === "admin_disabled") {
        onUnset();
      } else {
        setOther(problemText(error));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form class={inDialog ? "cn-form" : "cn-fieldset"} onSubmit={(e) => void submit(e)} noValidate>
      {lead ? <p class="cn-soft">{lead}</p> : null}
      {other ? (
        <Notice lead="Not signed in." problem alert>
          {other}
        </Notice>
      ) : null}
      <div class="cn-field">
        <label for={id}>Admin token</label>
        <input
          ref={input}
          class="cn-input cn-mono"
          id={id}
          type="password"
          autoComplete="current-password"
          autoFocus
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? `${id}-error ${id}-hint` : `${id}-hint`}
          onInput={() => problem && setProblem(undefined)}
        />
        {problem ? (
          <p class="cn-error" id={`${id}-error`} role="alert">
            {problem}
          </p>
        ) : null}
        <p class="cn-hint" id={`${id}-hint`}>
          The token you chose when you installed Canary. This browser stays signed in for 7 days.
        </p>
      </div>
      <button class="cn-btn cn-btn-primary" disabled={busy}>
        Sign in
      </button>
    </form>
  );
}

export function SignIn({ unset, onIn }: { unset: boolean; onIn(): void }) {
  const [notSet, setNotSet] = useState(unset);
  useEffect(() => setNotSet(unset), [unset]);
  return (
    <main class="cn-center">
      <div class="cn-signin-bird">{notSet ? <Bird mood="nodata" label="Grey outline of a canary: Canary is not set up" /> : <Bird mood="healthy" />}</div>
      <h1 class="cn-title">Canary</h1>
      {notSet ? (
        <div class="cn-fieldset">
          <h2 class="cn-h2">Canary has no admin token yet</h2>
          <p class="cn-soft">Set ADMIN_TOKEN where Canary is installed: 32 characters or more, no spaces. Then open this page again.</p>
        </div>
      ) : (
        <TokenForm onIn={onIn} onUnset={() => setNotSet(true)} />
      )}
    </main>
  );
}

/** Sign in again over the form that is open; its contents stay as they are. */
export function SignInDialog({ onIn, onClose, onUnset }: { onIn(): void; onClose(): void; onUnset(): void }) {
  const id = useId();
  return (
    <Modal titleId={`${id}-t`} onClose={onClose}>
      <div class="cn-stack">
        <h2 class="cn-h2" id={`${id}-t`}>
          Sign in again
        </h2>
        <TokenForm
          onIn={onIn}
          onUnset={onUnset}
          inDialog
          lead="Your session has ended. Sign in again to keep saving. Nothing you typed here is lost."
        />
        <div class="cn-row-actions">
          <button type="button" class="cn-btn cn-btn-text" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );
}
