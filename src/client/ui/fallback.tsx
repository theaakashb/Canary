// Settings: the email that goes out when a monitor's own alert channel fails.
// Like the agent's, these controls apply at once, apart from the page's Save button.

import { useEffect, useState } from "preact/hooks";
import { api, ApiError, problemText } from "../lib/api.ts";
import { apiProblem, mailBody, type MailValues, NO_MAIL, type Problems } from "../lib/form.ts";
import { sentence } from "../lib/format.ts";
import type { ApiFallbackEmail } from "../lib/types.ts";
import type { Actions, Data } from "./app.tsx";
import { MailFields } from "./mail.tsx";
import { Notice } from "./parts.tsx";

type Action = "save" | "test" | "off";

function valuesOf(email: ApiFallbackEmail | null): MailValues {
  if (email === null) return NO_MAIL;
  return {
    mailHost: email.notify_email_host,
    mailPort: String(email.notify_email_port),
    mailUser: email.notify_email_user ?? "",
    mailPass: "",
    mailFrom: email.notify_email_from,
    mailTo: email.notify_email_to,
  };
}

function failText(what: Action, error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return what === "test" ? "Canary did not answer, so the test may have been sent." : "Canary did not answer, so it may have gone through. Reload this page to see what Canary has now.";
  }
  return sentence(problemText(error));
}

export function FallbackEmail({ data, actions, onUnsaved }: { data: Data; actions: Actions; onUnsaved(unsaved: boolean): void }) {
  // undefined: not loaded; null: off.
  const [saved, setSaved] = useState<ApiFallbackEmail | null>();
  // This server does not have it (the demo).
  const [missing, setMissing] = useState(false);
  const [loadProblem, setLoadProblem] = useState<string>();
  const [values, setValues] = useState(NO_MAIL);
  const [problems, setProblems] = useState<Problems>({});
  const [said, setSaid] = useState<{ lead: string; text?: string; problem?: boolean }>();
  const [busy, setBusy] = useState<Action>();
  const was = valuesOf(saved ?? null);
  const unsaved = (Object.keys(was) as (keyof MailValues)[]).some((field) => values[field] !== was[field]);
  useEffect(() => onUnsaved(unsaved), [unsaved]);

  useEffect(() => {
    let live = true;
    setLoadProblem(undefined);
    api.fallbackEmail().then(
      (email) => {
        if (!live) return;
        setSaved(email);
        // Signing in again keeps what was typed.
        if (!unsaved) setValues(valuesOf(email));
      },
      (error: unknown) => {
        if (!live) return;
        if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
        else if (error instanceof ApiError && error.status === 404) setMissing(true);
        else setLoadProblem(problemText(error));
      },
    );
    return () => {
      live = false;
    };
  }, [data.signInTick]);

  /** One action at a time. A button pressed meanwhile does nothing. */
  async function run(what: Action, failed: string, action: () => Promise<void>) {
    if (busy) return;
    setBusy(what);
    setSaid(undefined);
    try {
      await action();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else {
        const found = what === "save" && error instanceof ApiError && error.status === 400 ? apiProblem(error.code, error.message, "pull") : undefined;
        if (found?.field && found.field in NO_MAIL) setProblems({ [found.field]: found.text });
        else setSaid({ lead: failed, text: failText(what, error), problem: true });
      }
    } finally {
      setBusy(undefined);
    }
  }

  function save() {
    const passwordSaved = saved?.notify_email_password_set === true && values.mailHost === was.mailHost && values.mailPort === was.mailPort;
    const mail = mailBody(values, { platform: data.installation?.platform, passwordSaved });
    if ("problems" in mail) {
      setProblems(mail.problems);
      document.getElementById(`fallback-${Object.keys(mail.problems)[0]}`)?.focus();
      return;
    }
    void run("save", "Not saved.", async () => {
      const email = await api.saveFallbackEmail(mail.body);
      setProblems({});
      setSaved(email);
      // Anything typed while this was saving stays.
      setValues((typed) => (typed === values ? valuesOf(email) : typed));
      setSaid({ lead: "Fallback email saved.", text: "Send a test to check that it arrives." });
    });
  }

  if (missing) return null;
  return (
    <fieldset class="cn-fieldset">
      <legend>Fallback email</legend>
      {loadProblem ? (
        <Notice lead="Not loaded." problem>{loadProblem}</Notice>
      ) : saved === undefined ? (
        <p class="cn-soft">Loading the current setting…</p>
      ) : (
        <>
          <p class="cn-soft">
            {`${saved ? "On." : "Off until you save an address."} If an alert still cannot be sent about a minute after the first failed try, or Canary stops trying, it emails you what the alert says and why sending failed. It keeps trying the usual channel too. This covers every monitor with an alert channel, except those that already alert this address.`}
          </p>
          <p class="cn-hint">A backup Canary needs its own fallback email, because this one is not copied to it. The Save button below does not save this section.</p>
          <div
            class="cn-stack"
            onKeyDown={(e) => {
              // Enter would otherwise save the rest of the page and leave these fields out.
              if (e.key !== "Enter" || !(e.target as HTMLElement).id?.startsWith("fallback-")) return;
              e.preventDefault();
              save();
            }}
          >
            <MailFields
              id="fallback"
              value={values}
              problems={problems}
              passwordPlaceholder={saved?.notify_email_password_set ? "Saved. Type a new one to replace it." : undefined}
              onInput={(field, text) => {
                setValues((v) => ({ ...v, [field]: text }));
                setProblems((p) => ({ ...p, [field]: undefined }));
              }}
            />
          </div>
          <div class="cn-row-actions">
            <button type="button" class="cn-btn cn-btn-outline" onClick={save}>
              {busy === "save" ? "Saving…" : "Save fallback email"}
            </button>
            {saved ? (
              <>
                <button type="button" class="cn-btn cn-btn-outline" onClick={() => void run("test", "Test not sent.", async () => {
                  await api.testFallbackEmail();
                  setSaid({ lead: "Test sent.", text: `Look for it at ${saved.notify_email_to}.` });
                })}>
                  {busy === "test" ? "Sending…" : "Send test"}
                </button>
                <button type="button" class="cn-btn cn-btn-text" onClick={() => void run("off", "Not switched off.", async () => {
                  await api.removeFallbackEmail();
                  setSaved(null);
                  setValues(NO_MAIL);
                  setProblems({});
                  setSaid({ lead: "Switched off.", text: "Canary deleted the address and the password." });
                })}>
                  {busy === "off" ? "Switching off…" : "Switch off and delete"}
                </button>
              </>
            ) : null}
          </div>
          {saved && unsaved ? <p class="cn-hint">You have unsaved changes here. The test uses the saved settings.</p> : null}
          <div class="cn-live" role="status">{said && !said.problem ? <Notice lead={said.lead}>{said.text}</Notice> : null}</div>
          {said?.problem ? <Notice lead={said.lead} problem alert>{said.text}</Notice> : null}
        </>
      )}
    </fieldset>
  );
}
