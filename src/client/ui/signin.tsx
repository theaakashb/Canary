// Sign in with the admin token. The token goes to Canary once, which answers
// with a session cookie; the page never keeps the token.

import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, problemText } from "../lib/api.ts";
import { Bird, Notice } from "./parts.tsx";

export function SignIn({ unset, onIn }: { unset: boolean; onIn(): void }) {
  const [problem, setProblem] = useState<string>();
  const [other, setOther] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [notSet, setNotSet] = useState(unset);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => setNotSet(unset), [unset]);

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
        setNotSet(true);
      } else {
        setOther(problemText(error));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main class="cn-center">
      <div class="cn-signin-bird">
        {notSet ? <Bird mood="nodata" label="Grey outline of a canary: Canary is not set up" /> : <Bird mood="healthy" />}
      </div>
      <h1 class="cn-title">Canary</h1>
      {notSet ? (
        <div class="cn-fieldset">
          <h2 class="cn-h2">Canary has no admin token yet</h2>
          <p class="cn-soft">Set ADMIN_TOKEN where Canary is installed: 32 characters or more, no spaces. Then open this page again.</p>
        </div>
      ) : (
        <form class="cn-fieldset" onSubmit={(e) => void submit(e)} noValidate>
          {other ? <Notice lead="Not signed in." problem alert>{other}</Notice> : null}
          <div class="cn-field">
            <label for="tok">Admin token</label>
            <input
              ref={input}
              class="cn-input cn-mono"
              id="tok"
              type="password"
              autoComplete="current-password"
              autoFocus
              aria-invalid={problem ? true : undefined}
              aria-describedby={problem ? "tok-error tok-hint" : "tok-hint"}
              onInput={() => problem && setProblem(undefined)}
            />
            {problem ? (
              <p class="cn-error" id="tok-error" role="alert">
                {problem}
              </p>
            ) : null}
            <p class="cn-hint" id="tok-hint">
              The token you chose when you installed Canary. This browser stays signed in for 7 days.
            </p>
          </div>
          <button class="cn-btn cn-btn-primary" disabled={busy}>
            Sign in
          </button>
        </form>
      )}
    </main>
  );
}
