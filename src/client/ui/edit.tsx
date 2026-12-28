// Add and edit a monitor.

import { useRef, useState } from "preact/hooks";
import { api, ApiError, problemText, saveFailure } from "../lib/api.ts";
import { routeNotice } from "../lib/router.ts";
import { every as everyText, failureText, when } from "../lib/format.ts";
import {
  EVERY_UNITS,
  FIELD_ORDER,
  GRACE_UNITS,
  PUSH_UNITS,
  REMIND_HINT,
  REMIND_OPTIONS,
  SLACK_HINT,
  SLOW_UNITS,
  TIMEOUT_UNITS,
  addressMoved,
  apiProblem,
  buildBody,
  emptyForm,
  failuresHint,
  formFrom,
  type FormKind,
  type FormValues,
  type Problems,
  withChannel,
  withoutChannelProblems,
} from "../lib/form.ts";
import { MAX_REQUEST_HEADERS } from "../../scheduler/request-headers.ts";
import type { ApiMonitor } from "../lib/types.ts";
import type { Actions, Data } from "./app.tsx";
import { DeleteDialog } from "./dialogs.tsx";
import { Seg, Switch, TextField, UnitField, Undone, usePersonInput } from "./fields.tsx";
import { MailFields } from "./mail.tsx";
import { Notice } from "./parts.tsx";
import { HowToPush } from "./side.tsx";

const SAVED = "Saved. Type a new one to replace it.";

const HOOK = {
  webhook: { label: "Webhook address", hint: "Canary sends a JSON message here each time the state changes. It never shows a saved address again." },
  discord: { label: "Discord webhook address", hint: "In Discord, open the channel settings, then Integrations, then Webhooks, and copy the webhook URL. Canary never shows a saved address again." },
  slack: { label: "Slack webhook address", hint: SLACK_HINT },
  ntfy: { label: "Topic address", hint: "The server and your topic, as in https://ntfy.sh/your-topic. Anyone who knows the topic on a public server can read it, so pick one that is hard to guess. Canary never shows a saved address again." },
  gotify: { label: "Server address", hint: "Your Gotify server, as in https://gotify.example.com. Canary never shows a saved address again." },
} as const;

function HeaderRow({ index, header, saved, onChange, onRemove }: {
  index: number;
  header: FormValues["headers"][number];
  saved: boolean;
  onChange(change: Partial<FormValues["headers"][number]>): void;
  onRemove(): void;
}) {
  const name = usePersonInput();
  const value = usePersonInput();
  const id = `f-header-${index}`;
  return (
    <>
      <div class="cn-header-row">
        <input class="cn-input cn-mono" aria-label={`Header ${index + 1} name`} aria-describedby={name.undone ? `${id}-u` : undefined} placeholder="Name" autoComplete="off" spellcheck={false} value={header.name} onInput={(e) => onChange({ name: name.read(e.currentTarget, header.name) ?? header.name })} />
        <input class="cn-input cn-mono" type="password" aria-label={`Header ${index + 1} value`} aria-describedby={value.undone ? `${id}-u` : undefined} placeholder={saved ? SAVED : "Value"} autoComplete="new-password" value={header.value} onInput={(e) => onChange({ value: value.read(e.currentTarget, header.value) ?? header.value })} />
        <button type="button" class="cn-btn cn-btn-text" aria-label={`Remove header ${index + 1}`} onClick={onRemove}>
          Remove
        </button>
      </div>
      {name.undone || value.undone ? <Undone id={id} /> : null}
    </>
  );
}

export function EditPage({ data, actions, existing, kind }: { data: Data; actions: Actions; existing?: ApiMonitor; kind: FormKind }) {
  // The values the form opened with: an edit compares against these, so a
  // field nobody touched is never sent, even after a refresh changes the monitor.
  const [initial] = useState<FormValues>(() => (existing ? formFrom(existing) : emptyForm(kind)));
  const [serverMark] = useState(existing?.notify_server_mark);
  const [v, setV] = useState<FormValues>(initial);
  /** The header rows removed so far, by the number each was added with. */
  const [removed, setRemoved] = useState<number[]>([]);
  const [problems, setProblems] = useState<Problems>({});
  const [formProblem, setFormProblem] = useState<string>();
  const [formLead, setFormLead] = useState("Not saved.");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteProblem, setDeleteProblem] = useState<string>();
  const [tested, setTested] = useState<{ ok: boolean; text: string }>();
  const notice = useRef<HTMLDivElement>(null);
  const inst = data.installation ?? undefined;
  // The API that reports the installation also has groups, so the first monitor can have one too.
  const groups = data.installation !== null && data.installation !== undefined ? true : data.monitors!.some((m) => m.group !== undefined);
  const groupNames = [...new Set(data.monitors!.map((m) => m.group).filter((g): g is string => !!g))].sort();
  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) => setV((old) => ({ ...old, [key]: value }));
  const minText = inst ? (inst.min_interval_seconds === 60 ? "1 minute" : everyText(inst.min_interval_seconds)) : undefined;
  const maxTimeout = inst ? inst.max_timeout_ms / 1000 : undefined;
  const cloudflare = inst?.platform === "cloudflare";
  const keywordHint =
    `The monitor is down if the page's source ${v.inverted ? "contains" : "does not contain"} this text. Capital letters matter. ` +
    "Canary reads the first 64 KB (1 MB on Docker). " +
    (v.inverted ? "A page it cannot read as UTF-8 text counts as down." : "Letters beyond plain English only match on UTF-8 pages.") +
    (cloudflare ? " On Cloudflare, Canary allows 4 keyword checks a minute across all monitors, JSON checks included." : "");
  const back = existing ? `/monitors/${encodeURIComponent(existing.id)}` : "/";

  async function save(e: Event) {
    e.preventDefault();
    const built = buildBody(v, { existing, initial: existing ? initial : undefined, serverMark, installation: inst, groups });
    const showField = (field: string) => {
      // The field may sit in the closed "More options".
      const el = document.getElementById(`f-${field}`);
      el?.closest("details")?.setAttribute("open", "");
      el?.focus();
    };
    if ("problems" in built) {
      setProblems(built.problems);
      setFormProblem(undefined);
      const first = FIELD_ORDER.find((f) => built.problems[f]);
      if (first) showField(first);
      return;
    }
    setProblems({});
    setBusy(true);
    try {
      const saved = existing
        ? Object.keys(built.body).length
          ? await api.update(existing.id, built.body)
          : existing
        : await api.create(built.body);
      actions.put(saved);
      // Show at once whether the address works. If this fails, the next scheduled check tells.
      if (saved.type === "pull" && !saved.paused && !saved.maintenance && saved !== existing) actions.check(saved.id).catch(() => undefined);
      actions.navigate(`/monitors/${encodeURIComponent(saved.id)}`);
      // The API drops a token when the address moves to another server, scheme or port.
      const tokenDropped = existing?.notify_ntfy_token_set && saved.notify_type === "ntfy" && !saved.notify_ntfy_token_set && !("notify_ntfy_token" in built.body);
      const secretsDropped =
        (existing?.basic_auth_set && !saved.basic_auth_set && !("basic_auth" in built.body)) ||
        (existing?.request_header_names?.length && !saved.request_header_names?.length && !("request_headers" in built.body));
      const login = built.body.basic_auth as { password: string } | null | undefined;
      const notes = [
        ...(login?.password === "" ? ["The login has an empty password. If it needs one, type it under Edit."] : []),
        ...(secretsDropped ? ["The saved login and headers were removed, because the address is on another server. Type them again if it needs them."] : []),
        ...(tokenDropped ? ["The access token was removed. Type it again if the topic needs one."] : []),
      ];
      actions.say([existing ? "Saved." : `Added ${saved.name}.`, ...notes].join(" "));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // The session ended: keep the form as it is, sign in again in a dialog, then Save again.
        actions.sessionExpired();
      } else if (error instanceof ApiError && error.status !== 0) {
        // A problem the API pins to a field goes to that field; anything else goes to the notice.
        const found = apiProblem(error.code, error.message, v.kind, inst);
        // The API's budget refusal names keywords; a JSON check shares that budget.
        if (found.field === "keyword" && v.jsonPath.trim()) found.field = "jsonPath";
        if (found.field && document.getElementById(`f-${found.field}`)) {
          setProblems({ [found.field]: found.text });
          setFormProblem(undefined);
          showField(found.field);
        } else {
          setFormLead("Not saved.");
          setFormProblem(found.text);
          requestAnimationFrame(() => notice.current?.focus());
        }
      } else {
        // No answer came: the monitor may already be stored (or changed), so do not say "Not saved.".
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
    if (!existing) return;
    setBusy(true);
    try {
      await api.remove(existing.id);
      actions.drop(existing.id);
      actions.navigate("/");
      actions.say(`Deleted ${existing.name}.`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else setDeleteProblem(problemText(error));
      setBusy(false);
    }
  }

  async function test() {
    if (!existing) return;
    try {
      await api.testAlert(existing.id);
      setTested({ ok: true, text: routeNotice("edit", {}, "Test sent.") });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else setTested({ ok: false, text: problemText(error) });
    }
  }

  if (existing?.copied && (existing.read_only ?? true)) {
    return (
      <>
        <div class="cn-pagehead">
          <div>
            <h1 class="cn-title" id="main-title" tabIndex={-1}>
              Edit monitor
            </h1>
          </div>
        </div>
        <Notice lead="Copied from the main Canary.">Change it there.</Notice>
        <p>
          <a class="cn-btn cn-btn-outline" href={back}>
            Back to monitor
          </a>
        </p>
      </>
    );
  }

  const p = problems;
  const moved = addressMoved(v.url, existing?.url);
  const loginSaved = !!existing?.basic_auth_set && !moved;
  const savedNames = moved ? [] : (existing?.request_header_names ?? []).map((name) => name.toLowerCase());
  const setHeader = (index: number, change: Partial<FormValues["headers"][number]>) => set("headers", v.headers.map((h, i) => (i === index ? { ...h, ...change } : h)));
  /** The numbers of the rows still there: their keys, so each keeps its own note when another goes. */
  const rowKeys = Array.from({ length: v.headers.length + removed.length }, (_, n) => n).filter((n) => !removed.includes(n));
  const sendsSecrets = (loginSaved && !v.dropLogin) || v.user !== "" || v.pass !== "" || v.headers.some((h) => h.value !== "" || savedNames.includes(h.name.trim().toLowerCase()));
  const telegramSaved = existing?.notify_type === "telegram" && existing.notify_telegram_bot_token_set;
  const hookSaved = existing?.notify_type === v.channel && existing?.notify_webhook_url_set;
  const tokenSaved = v.channel === "ntfy" && existing?.notify_type === "ntfy" && existing.notify_ntfy_token_set;

  return (
    <>
    <form class="cn-form" onSubmit={(e) => void save(e)} noValidate>
      <div class="cn-pagehead">
        <div>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            {existing ? "Edit monitor" : "Add monitor"}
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
      {existing?.maintenance ? (
        <Notice lead="In maintenance.">
          Window: <a href={`/maintenance/${encodeURIComponent(existing.maintenance.id)}/edit`}>{existing.maintenance.name}</a>, until{" "}
          {when(existing.maintenance.ends_at, data.now)}. No checks, no alerts, and the time does not count toward uptime.
        </Notice>
      ) : null}

      <fieldset class="cn-fieldset">
        <legend>What to watch</legend>
        {existing ? null : (
          <Seg
            id="f-kind"
            label="Kind"
            value={v.kind}
            options={[["pull", "Web"], ["port", "Port"], ["push", "Push"]]}
            onChange={(k) => set("kind", k)}
            hint={v.kind === "pull" ? "Canary visits an address on a schedule. For websites and APIs." : v.kind === "port" ? "Canary opens a connection to a port on a schedule and closes it again. For databases, mail and game servers." : "Your job calls Canary when it finishes. For backups, scripts and devices."}
          />
        )}
        <div class="cn-field-row">
          <TextField id="f-name" label="Name" value={v.name} onInput={(x) => set("name", x)} problem={p.name} />
          {groups ? (
            <TextField id="f-group" label="Group" value={v.group} onInput={(x) => set("group", x)} problem={p.group} list="f-groups" hint="Optional. Monitors with the same group are listed together." />
          ) : null}
          {groups ? (
            <datalist id="f-groups">
              {groupNames.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          ) : null}
        </div>

        {v.kind !== "push" ? (
          <div class="cn-stack">
            {v.kind === "pull" ? (
              <TextField
                id="f-url"
                label="Address"
                type="url"
                inputMode="url"
                mono
                value={v.url}
                onInput={(x) => set("url", x)}
                problem={p.url}
                hint="Starts with http:// or https://. No user name or password in the address."
              />
            ) : (
              <div class="cn-field-row">
                <TextField
                  id="f-host"
                  label="Host"
                  inputMode="url"
                  mono
                  value={v.host}
                  onInput={(x) => set("host", x)}
                  problem={p.host}
                  hint={cloudflare ? "A name or an IP address. Hosts behind Cloudflare's proxy cannot be reached this way." : "A name or an IP address."}
                />
                <TextField id="f-port" label="Port" inputMode="numeric" mono value={v.port} onInput={(x) => set("port", x)} problem={p.port} hint={cloudflare ? "1 to 65535, except 25." : "1 to 65535."} />
              </div>
            )}
            <div class="cn-field-row">
              <UnitField id="f-every" label="Check every" value={v.every} units={EVERY_UNITS} onInput={(x) => set("every", x)} problem={p.every} hint={minText ? `${minText} or more here.` : undefined} />
              <UnitField id="f-slow" label="Slow after" value={v.slow} units={SLOW_UNITS} onInput={(x) => set("slow", x)} problem={p.slow} hint="A slower answer counts as degraded. Leave it empty to turn this off." />
            </div>
            <TextField id="f-failures" label="Failed checks in a row until down" inputMode="numeric" value={v.failures} onInput={(x) => set("failures", x)} problem={p.failures} hint={failuresHint(v, inst?.platform)} />
            <details class="cn-more" open={!!(p.expected || p.timeout || p.keyword || p.jsonPath || p.jsonValue || p.user || p.pass || p.headers || existing?.keyword || existing?.json_path || existing?.basic_auth_set || existing?.request_header_names?.length)}>
              <summary class="cn-btn cn-btn-text">More options</summary>
              <div class="cn-stack cn-more-body">
                <div class="cn-field-row">
                  {v.kind === "pull" ? (
                    <>
                      <Seg
                        id="f-method"
                        label="Method"
                        value={v.method}
                        options={(["GET", "HEAD"].includes(v.method) ? ["GET", "HEAD"] : ["GET", "HEAD", v.method]).map((x) => [x, x] as const)}
                        onChange={(x) => set("method", x)}
                      />
                      <TextField id="f-expected" label="Expected answer" inputMode="numeric" placeholder="Any 2xx" value={v.expected} onInput={(x) => set("expected", x)} problem={p.expected} hint="Leave empty for any success (200 to 299)." />
                    </>
                  ) : null}
                  <UnitField id="f-timeout" label="Give up after" value={v.timeout} units={TIMEOUT_UNITS} onInput={(x) => set("timeout", x)} problem={p.timeout} hint={maxTimeout ? `${maxTimeout} seconds at most here.` : undefined} />
                </div>
                {v.kind === "pull" ? (
                  <>
                    <TextField
                      id="f-keyword"
                      label="Keyword"
                      placeholder="Optional"
                      value={v.keyword}
                      onInput={(x) => set("keyword", x)}
                      problem={p.keyword}
                      hint={keywordHint}
                    />
                    {v.keyword !== "" ? (
                      <Switch label="Down when the text appears" note="For an error message that should never be on the page." checked={v.inverted} onChange={(x) => set("inverted", x)} />
                    ) : null}
                    <div class="cn-field-row">
                      <TextField id="f-jsonPath" label="JSON path" mono placeholder="Optional" value={v.jsonPath} onInput={(x) => set("jsonPath", x)} problem={p.jsonPath} hint="For an address that answers with JSON. Dots go between keys and list numbers: data.items.0.state" />
                      <TextField id="f-jsonValue" label="Expected value" mono value={v.jsonValue} onInput={(x) => set("jsonValue", x)} problem={p.jsonValue} hint="The monitor is down unless the value is this. Write text without quotes." />
                    </div>
                    {loginSaved ? <Switch label="Remove the saved login" note="Saving then deletes it." checked={v.dropLogin} onChange={(x) => set("dropLogin", x)} /> : null}
                    {loginSaved && v.dropLogin ? null : (
                      <div class="cn-field-row">
                        <TextField id="f-user" label="User name" secret placeholder={loginSaved ? SAVED : "Optional"} value={v.user} onInput={(x) => set("user", x)} problem={p.user} hint="For a page behind basic login, where the browser itself asks for the password. Use an account that can only read." />
                        <TextField id="f-pass" label="Password" type="password" placeholder={loginSaved ? SAVED : undefined} value={v.pass} onInput={(x) => set("pass", x)} problem={p.pass} hint="Canary never shows a saved login again, not even the user name." />
                      </div>
                    )}
                    <div class="cn-field" role="group" aria-labelledby="f-headers-name" aria-describedby={p.headers ? "f-headers-e f-headers-h" : "f-headers-h"}>
                      <span class="cn-field-name" id="f-headers-name">
                        Request headers
                      </span>
                      {v.headers.map((h, i) => (
                        <HeaderRow
                          key={rowKeys[i]}
                          index={i}
                          header={h}
                          saved={savedNames.includes(h.name.trim().toLowerCase())}
                          onChange={(change) => setHeader(i, change)}
                          onRemove={() => {
                            set("headers", v.headers.filter((_, other) => other !== i));
                            setRemoved([...removed, rowKeys[i]]);
                            requestAnimationFrame(() => document.getElementById("f-headers")?.focus());
                          }}
                        />
                      ))}
                      <div>
                        <button type="button" id="f-headers" class="cn-btn cn-btn-outline" disabled={v.headers.length >= MAX_REQUEST_HEADERS} onClick={() => set("headers", [...v.headers, { name: "", value: "" }])}>
                          Add header
                        </button>
                      </div>
                      {p.headers ? (
                        <p class="cn-error" id="f-headers-e">
                          {p.headers}
                        </p>
                      ) : null}
                      <p class="cn-hint" id="f-headers-h">
                        Optional, for example an API key. Canary shows the names again, never the values.
                      </p>
                    </div>
                    {sendsSecrets ? (
                      <p class="cn-hint">If this Canary copies its settings to a backup, this monitor is left out. A copy the backup already has is deleted with its history.</p>
                    ) : null}
                    {moved && (existing?.basic_auth_set || existing?.request_header_names?.length) ? (
                      <Notice lead="New server.">The saved login and header values belong to the old address. Saving deletes them, so type them again if the new address needs them.</Notice>
                    ) : null}
                    {sendsSecrets && /^http:/i.test(v.url.trim()) ? (
                      <Notice lead="Not encrypted.">The address starts with http://, so anyone on the way to it can read the login and headers. Use https:// if the server has it.</Notice>
                    ) : null}
                    {sendsSecrets && v.ignoreTls && /^https:/i.test(v.url.trim()) ? (
                      <Notice lead="Unverified certificate.">Anyone who can intercept the connection can read the login and headers.</Notice>
                    ) : null}
                    <Switch label="Follow redirects" note={cloudflare ? "Up to 3 redirects. Counts as 4 checks toward the limit." : "Up to 3 redirects."} checked={v.follow} onChange={(x) => set("follow", x)} />
                    <Switch
                      label="Accept unverified certificates"
                      note={inst?.unverified_certificates === false ? "Only on Docker. Cloudflare always verifies certificates." : "For self-signed certificates on your own network. Anyone who can intercept the connection can then answer for the host. Canary won't warn you before the certificate expires."}
                      checked={v.ignoreTls}
                      disabled={inst?.unverified_certificates === false && !v.ignoreTls}
                      onChange={(x) => set("ignoreTls", x)}
                    />
                  </>
                ) : null}
              </div>
            </details>
          </div>
        ) : (
          <div class="cn-stack">
            <div class="cn-field-row">
              <UnitField id="f-pushEvery" label="Expect a push every" value={v.pushEvery} units={PUSH_UNITS} onInput={(x) => set("pushEvery", x)} problem={p.pushEvery} hint={minText ? `${minText} or more here.` : undefined} />
              <UnitField id="f-grace" label="Wait this much longer" value={v.grace} units={GRACE_UNITS} onInput={(x) => set("grace", x)} problem={p.grace} hint="After that, a missing push counts as down." />
            </div>
            {existing ? (
              <HowToPush token={existing.push_token} edit />
            ) : (
              <TextField
                id="f-token"
                label="Push token"
                mono
                placeholder="Canary makes one when you save"
                value={v.token}
                onInput={(x) => set("token", x)}
                problem={p.token}
                hint="Or type your own: 10 to 32 letters, digits, _ or -. It cannot be changed later."
              />
            )}
          </div>
        )}
        <Switch label="Show on the public page" note="Counts only while the public status page is on. A hidden monitor has no badge either." checked={v.shown} onChange={(x) => set("shown", x)} />
      </fieldset>

      <fieldset class="cn-fieldset">
        <legend>Alerts</legend>
        {existing?.alert_failure ? (
          <Notice lead={failureText(existing.alert_failure, data.now).lead} problem>
            {failureText(existing.alert_failure, data.now).text}
          </Notice>
        ) : null}
        <Seg
          id="f-channel"
          label="Tell me through"
          value={v.channel}
          options={[["none", "Nothing"], ["telegram", "Telegram"], ["webhook", "Webhook"], ["discord", "Discord"], ["slack", "Slack"], ["ntfy", "ntfy"], ["gotify", "Gotify"], ["email", "Email"]]}
          onChange={(x) => {
            setV((old) => withChannel(old, x, initial));
            setProblems(withoutChannelProblems);
          }}
          hint={v.channel === "none" ? "Nobody is told when this monitor changes state." : undefined}
        />
        {v.channel === "telegram" ? (
          <div class="cn-stack">
            <TextField id="f-bot" label="Bot token" type="password" mono placeholder={telegramSaved ? SAVED : undefined} value={v.bot} onInput={(x) => set("bot", x)} problem={p.bot} hint="Canary never shows a saved token again." />
            <div class="cn-field-row">
              <TextField id="f-chat" label="Chat ID" mono secret value={v.chat} onInput={(x) => set("chat", x)} problem={p.chat} />
              <TextField id="f-thread" label="Topic ID" mono inputMode="numeric" placeholder="Optional" value={v.thread} onInput={(x) => set("thread", x)} problem={p.thread} />
            </div>
            <Switch label="Send silently" note="The message arrives without a sound." checked={v.silent} onChange={(x) => set("silent", x)} />
          </div>
        ) : null}
        {v.channel === "email" ? (
          <div class="cn-stack">
            <MailFields id="f" value={v} problems={p} passwordPlaceholder={existing?.notify_type === "email" && existing.notify_email_password_set ? SAVED : undefined} onInput={(field, x) => set(field, x)} />
          </div>
        ) : null}
        {v.channel !== "none" && v.channel !== "telegram" && v.channel !== "email" ? (
          <div class="cn-stack">
            <TextField
              id="f-hook"
              label={HOOK[v.channel].label}
              type="password"
              mono
              placeholder={hookSaved ? SAVED : undefined}
              value={v.hook}
              onInput={(x) => set("hook", x)}
              problem={p.hook}
              hint={HOOK[v.channel].hint}
            />
            {tokenSaved ? <Switch label="Remove the saved token" note="Saving then deletes it." checked={v.dropToken} onChange={(x) => set("dropToken", x)} /> : null}
            {v.channel === "ntfy" && !(tokenSaved && v.dropToken) ? (
              <TextField
                id="f-ntfyToken"
                label="Access token"
                type="password"
                mono
                placeholder={tokenSaved ? SAVED : "Optional"}
                value={v.ntfyToken}
                onInput={(x) => set("ntfyToken", x)}
                problem={p.ntfyToken}
                hint="Only if your topic needs one. If you move to another server, Canary drops the saved token."
              />
            ) : null}
            {v.channel === "gotify" ? (
              <TextField
                id="f-gotifyToken"
                label="App token"
                type="password"
                mono
                placeholder={existing?.notify_gotify_token_set ? SAVED : undefined}
                value={v.gotifyToken}
                onInput={(x) => set("gotifyToken", x)}
                problem={p.gotifyToken}
                hint="In Gotify, add an application under Apps and copy its token. If you move to another server, type the token again."
              />
            ) : null}
          </div>
        ) : null}
        {v.channel !== "none" ? (
          <Seg id="f-remind" label="Remind me while it is down" value={v.remind} options={REMIND_OPTIONS} onChange={(x) => set("remind", x)} hint={REMIND_HINT} />
        ) : null}
        {v.channel !== "none" ? (
          <div class="cn-row-actions">
            <button type="button" class="cn-btn cn-btn-outline" disabled={!existing || existing.notify_type === null} onClick={() => void test()}>
              Send test alert
            </button>
            <span class="cn-hint" role="status">
              {tested ? tested.text : existing ? "Save first if you changed anything." : "Works after you save."}
            </span>
          </div>
        ) : null}
      </fieldset>

      <div class="cn-row-actions cn-form-actions">
        <div class="cn-row-actions">
          <button class="cn-btn cn-btn-primary" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
          <a class="cn-btn cn-btn-text" href={back}>
            Cancel
          </a>
        </div>
        {existing ? (
          <button type="button" class="cn-btn cn-btn-danger" onClick={() => setDeleting(true)}>
            Delete monitor
          </button>
        ) : null}
      </div>
    </form>
      {deleting ? (
        <DeleteDialog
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
