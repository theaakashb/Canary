// Settings: asking the owner's own agent about an outage. Every control here
// applies at once, apart from the page's Save button.

import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, problemText } from "../lib/api.ts";
import { copyText } from "../lib/copy.ts";
import { addressProblem } from "../lib/form.ts";
import { sentence, when } from "../lib/format.ts";
import type { ApiAgent } from "../lib/types.ts";
import type { Actions, Data } from "./app.tsx";
import { Switch, TextField } from "./fields.tsx";
import { Notice } from "./parts.tsx";

type Action = "address" | "secret" | "message" | "test" | "switch";
/** What came of an action, shown under the controls it belongs to. */
type Said = { at: Action; lead: string; text?: string; problem?: boolean };

function failText(what: Action, error: unknown): string {
  if (error instanceof ApiError && what !== "message") {
    if (error.status === 0 && what === "secret") return "Canary did not answer. An old secret may have stopped working, so create a new one.";
    if (error.status === 0) return "Canary did not answer, so it may have gone through. Reload this page to see what Canary has now.";
    if (error.code === "rate_limited") return `Your agent was sent a request less than 30 seconds ago. Try again in ${error.retryAfter ?? 30} s.`;
    if (error.code === "daily_limit") return "Today's requests are used up. The count starts again at 00:00 UTC.";
    if (error.code === "not_configured") return "Save the address and create a secret first.";
  }
  return sentence(problemText(error));
}

export function AgentSettings({ data, actions, onUnsaved }: { data: Data; actions: Actions; onUnsaved(unsaved: boolean): void }) {
  // undefined: not loaded; null: this server does not have it (the demo).
  const [agent, setAgent] = useState<ApiAgent | null>();
  const [loadProblem, setLoadProblem] = useState<string>();
  const [address, setAddress] = useState("");
  const [addressError, setAddressError] = useState<string>();
  // Held only until it is hidden or the page is left; Canary never returns it again.
  const [secret, setSecret] = useState<string>();
  const [replacing, setReplacing] = useState(false);
  const [chosen, setChosen] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [said, setSaid] = useState<Said>();
  const [busy, setBusy] = useState<Action>();
  const secretField = useRef<HTMLTextAreaElement>(null);
  const secretButton = useRef<HTMLButtonElement>(null);
  useEffect(() => secretField.current?.focus(), [secret]);
  useEffect(() => onUnsaved(address.trim() !== ""), [address]);

  useEffect(() => {
    let live = true;
    setLoadProblem(undefined);
    api.agent().then(
      (a) => {
        if (live) setAgent(a);
      },
      (error: unknown) => {
        if (!live) return;
        if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
        else if (error instanceof ApiError && error.status === 404) setAgent(null);
        else setLoadProblem(problemText(error));
      },
    );
    return () => {
      live = false;
    };
  }, [data.signInTick]);

  /** One action at a time. A button pressed meanwhile does nothing; the switch also shows that it is waiting. */
  async function run(what: Action, failed: string, action: () => Promise<void>) {
    if (busy) return;
    setBusy(what);
    setSaid(undefined);
    try {
      await action();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else setSaid({ at: what, lead: failed, text: failText(what, error), problem: true });
    } finally {
      setBusy(undefined);
    }
  }

  function typeAddress(text: string) {
    setAddress(text);
    setAddressError(undefined);
  }

  function saveAddress() {
    const problem = addressProblem(address, data.installation?.platform);
    if (problem) {
      setAddressError(problem.replace("Type the address Canary should visit.", "Type your agent's address."));
      return;
    }
    void run("address", "Address not saved.", async () => {
      setAgent(await api.saveAgent({ url: address.trim() }));
      // Anything typed while this was saving stays.
      setAddress((typed) => (typed === address ? "" : typed));
      setSaid({ at: "address", lead: "Address saved." });
    });
  }

  function createSecret() {
    void run("secret", "No new secret to show.", async () => {
      setSecret(await api.createAgentSecret());
      setReplacing(false);
      setAgent((a) => a && { ...a, secret_set: true });
    });
  }

  async function copySecret() {
    const result = await copyText(secret!);
    if (result === "manual") {
      secretField.current?.focus();
      secretField.current?.select();
      setSaid({ at: "secret", lead: "Not copied.", text: "This browser did not let the page copy. The secret is selected: copy it by hand.", problem: true });
    } else setSaid({ at: "secret", lead: "Secret copied." });
  }

  const monitors = [...data.monitors!].sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
  // A monitor that is down shows what a real message looks like.
  const example = monitors.find((m) => m.id === chosen) ?? monitors.find((m) => m.state === "down") ?? monitors[0];

  function sendTest() {
    void run("test", "Test not accepted.", async () => {
      try {
        await api.testAgent(example.id);
        setSaid({ at: "test", lead: "Test accepted.", text: "Your agent has it. Its answer should arrive wherever the agent posts." });
      } finally {
        // The last request changed. A failure to read it says nothing about the test.
        await api.agent().then(setAgent, () => undefined);
      }
    });
  }

  const result = (...at: Action[]) => {
    const here = said && at.includes(said.at) ? said : undefined;
    return (
      <>
        <div class="cn-live" role="status">{here && !here.problem ? <Notice lead={here.lead}>{here.text}</Notice> : null}</div>
        {here?.problem ? <Notice lead={here.lead} problem alert>{here.text}</Notice> : null}
      </>
    );
  };

  if (agent === null) return null;
  const ready = agent !== undefined && agent.url_origin !== null && agent.secret_set;
  const last = agent?.last;
  return (
    <fieldset class="cn-fieldset cn-agent">
      <legend>Your own agent</legend>
      {loadProblem ? (
        <Notice lead="Not loaded." problem>{loadProblem}</Notice>
      ) : agent === undefined ? (
        <p class="cn-soft">Loading the current setting…</p>
      ) : (
        <>
          <p class="cn-soft">
            {`When a monitor goes down, Canary can ask an AI agent you run to look into it. The alert goes out first. The agent posts what it finds by itself, for example in your chat. Canary sends it at most ${agent.daily_limit} ${agent.daily_limit === 1 ? "request" : "requests"} a day, tests included.`}
          </p>
          <p class="cn-hint">Changes in this section apply at once, without the Save button below.</p>

          <div
            class="cn-field"
            onKeyDown={(e) => {
              // Enter would otherwise save the rest of the page and leave the address out.
              if (e.key !== "Enter" || (e.target as HTMLElement).id !== "agent-url") return;
              e.preventDefault();
              saveAddress();
            }}
          >
            <TextField
              id="agent-url"
              label="Agent's address"
              type="url"
              inputMode="url"
              mono
              value={address}
              problem={addressError}
              placeholder={agent.url_origin ? "Saved. Type a new one to replace it." : undefined}
              hint={
                agent.url_origin
                  ? `Saved: an address at ${agent.url_origin}. The rest is not shown, because it can hold a token.`
                  : `The webhook address your agent listens on.${data.installation?.platform === "cloudflare" ? " Canary on Cloudflare can only reach a public address." : ""}`
              }
              onInput={typeAddress}
            />
            <div class="cn-row-actions">
              <button type="button" class="cn-btn cn-btn-outline" onClick={saveAddress}>
                {busy === "address" ? "Saving…" : "Save address"}
              </button>
            </div>
            {result("address")}
          </div>

          <div class="cn-field">
            <span class="cn-field-name">Shared secret</span>
            <p class="cn-hint">
              {`Canary signs each request with it, so your agent can check that the request came from here.${agent.secret_set && !secret ? " A secret is saved and cannot be shown again." : ""}`}
            </p>
            {secret ? (
              <>
                <textarea
                  class="cn-input cn-mono cn-reveal"
                  id="agent-secret"
                  aria-label="New shared secret"
                  aria-describedby="agent-secret-h"
                  ref={secretField}
                  readOnly
                  rows={2}
                  value={secret}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <p class="cn-hint" id="agent-secret-h">Copy it into your agent now. Canary shows it only this once.</p>
              </>
            ) : null}
            {replacing ? (
              <Notice
                lead="Replace the secret?"
                alert
                action={
                  <div class="cn-row-actions">
                    <button type="button" class="cn-btn cn-btn-outline" onClick={createSecret}>
                      Replace secret
                    </button>
                    <button
                      type="button"
                      class="cn-btn cn-btn-text"
                      onClick={() => {
                        setReplacing(false);
                        secretButton.current?.focus();
                      }}
                    >
                      Keep it
                    </button>
                  </div>
                }
              >
                The old one stops working at once. Your agent refuses requests until you give it the new one.
              </Notice>
            ) : null}
            <div class="cn-row-actions">
              {secret ? (
                <>
                  <button type="button" class="cn-btn cn-btn-outline" onClick={() => void copySecret()}>
                    Copy secret
                  </button>
                  <button
                    type="button"
                    class="cn-btn cn-btn-text"
                    onClick={() => {
                      setSecret(undefined);
                      requestAnimationFrame(() => secretButton.current?.focus());
                    }}
                  >
                    Hide secret
                  </button>
                </>
              ) : (
                <button type="button" class="cn-btn cn-btn-outline" ref={secretButton} onClick={() => (agent.secret_set ? setReplacing(true) : createSecret())}>
                  {agent.secret_set ? "Create new secret" : "Create secret"}
                </button>
              )}
            </div>
            {result("secret")}
          </div>

          {example ? (
            <div class="cn-field">
              <label for="agent-example">Example monitor</label>
              <select
                class="cn-select"
                id="agent-example"
                aria-describedby="agent-example-h"
                value={example.id}
                onChange={(e) => {
                  setChosen(e.currentTarget.value);
                  setMessage(undefined);
                }}
              >
                {monitors.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
              <p class="cn-hint" id="agent-example-h">
                {`See the message your agent would get if this monitor were down, with the time and reason of its last outage. A test sends the same message, marked as a test.${ready ? "" : " To send one, save the address and create a secret first."}`}
              </p>
              <div class="cn-row-actions">
                <button
                  type="button"
                  class="cn-btn cn-btn-outline"
                  aria-expanded={message !== undefined}
                  onClick={() => {
                    if (message !== undefined) setMessage(undefined);
                    else void run("message", "Message not loaded.", async () => setMessage(JSON.stringify(await api.agentPreview(example.id), null, 2)));
                  }}
                >
                  {message === undefined ? "Show message" : "Hide message"}
                </button>
                <button type="button" class="cn-btn cn-btn-outline" disabled={!ready} onClick={sendTest}>
                  {busy === "test" ? "Sending…" : "Send test"}
                </button>
              </div>
              {result("message", "test")}
              {message !== undefined ? (
                <>
                  <pre class="cn-code cn-code-tall" tabIndex={0} aria-label="Message to your agent">
                    {message}
                  </pre>
                  <p class="cn-hint">Canary leaves out web addresses, keywords, tokens and alert settings. A text pushed by one of your scripts is sent as written. It can hold an address, or instructions meant for your agent, so give the agent read-only access and no terminal.</p>
                </>
              ) : null}
            </div>
          ) : (
            <p class="cn-hint">
              To see the message and send a test, first <a href="/add">add a monitor</a>.
            </p>
          )}

          <Switch
            label="Ask my agent when a monitor goes down"
            note={ready ? "Only for monitors with an alert channel, once the alert has been delivered." : "Save the address and create a secret first."}
            checked={agent.enabled}
            disabled={!ready}
            busy={busy !== undefined}
            onChange={(enabled) =>
              void run("switch", "Not switched.", async () => {
                setAgent(await api.saveAgent({ enabled }));
                setSaid({ at: "switch", lead: enabled ? "Switched on." : "Switched off." });
              })
            }
          />
          {result("switch")}
          {last ? (
            <dl class="cn-facts">
              <dt>Last request</dt>
              <dd class={last.ok === false ? "cn-is-down" : undefined}>
                {`${when(last.at, data.now)}. ${last.ok === null ? "No answer stored." : last.ok ? "Accepted." : `Not accepted: ${sentence(last.error ?? "")}`}`}
              </dd>
            </dl>
          ) : null}
        </>
      )}
    </fieldset>
  );
}
