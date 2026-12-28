// Choosing several monitors in the list and changing them together.

import { useEffect, useId, useRef, useState } from "preact/hooks";
import { isDiscordWebhook, isSlackWebhook } from "../../alerts/address.ts";
import { CLOUDFLARE_MAX_BULK_DELETE, MAX_BULK_IDS } from "../../budget.ts";
import { api, ApiError, problemText, type BulkAction, type Refusal } from "../lib/api.ts";
import { BULK_REMIND_OPTIONS, bulkRemind, mailBody, NO_MAIL, SLACK_HINT, type FormValues, type MailValues, type Problems, type Remind } from "../lib/form.ts";
import { kindName, kindOf, listing, stateLine, tone } from "../lib/monitor.ts";
import type { ApiMonitor } from "../lib/types.ts";
import type { Actions } from "./app.tsx";
import { DeleteDialog, isUnknown, Modal, PauseDialog } from "./dialogs.tsx";
import { Seg, Switch, TextField } from "./fields.tsx";
import { MailFields } from "./mail.tsx";
import { Chip, Notice } from "./parts.tsx";

const count = (n: number) => `${n} monitor${n === 1 ? "" : "s"}`;

/**
 * The monitors that match the search, as checkboxes, with what can be done to
 * the ticked ones. A ticked monitor that the search hides is never changed.
 */
export function Selection({ monitors, shown, now, actions, maintenance, cloudflare }: {
  monitors: readonly ApiMonitor[];
  shown: readonly ApiMonitor[];
  now: number;
  actions: Actions;
  maintenance: boolean;
  cloudflare: boolean;
}) {
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<"pause" | "group" | "public" | "alerts" | "delete">();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [result, setResult] = useState<{ text: string; refused: Refusal[] }>();
  const status = useRef<HTMLParagraphElement>(null);

  const open = shown.filter((m) => !m.read_only);
  const chosen = open.filter((m) => ticked.has(m.id));
  const hidden = monitors.filter((m) => ticked.has(m.id)).length - chosen.length;
  const { pinned, groups, loose } = listing(shown);
  const ordered = [...new Set([...pinned, ...groups.flatMap((g) => g.monitors), ...loose])];
  const groupNames = [...new Set(monitors.map((m) => m.group).filter((g): g is string => !!g))].sort();

  const set = (ids: string[], on: boolean) => {
    const next = new Set(ticked);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    setTicked(next);
  };

  const show = (verb: string, asked: number, refused: Refusal[]) => {
    setResult({ text: `${count(asked - refused.length)} ${verb}.`, refused });
    setDialog(undefined);
  };

  async function run(action: BulkAction, verb: string) {
    const ids = chosen.map((m) => m.id);
    setBusy(true);
    setProblem(undefined);
    setResult(undefined);
    try {
      const { monitors: after, refused } = await api.bulk(ids, action);
      const kept = new Set(after.map((m) => m.id));
      after.filter((m) => ids.includes(m.id)).forEach(actions.put);
      ids.filter((id) => !kept.has(id)).forEach(actions.drop);
      show(verb, ids.length, refused);
      if (action.action === "delete") {
        set(ids, false);
        // The Delete button is disabled now, so the dialog cannot give focus back to it.
        requestAnimationFrame(() => status.current?.focus());
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) actions.sessionExpired();
      else if (isUnknown(error)) {
        setDialog(undefined);
        setProblem(`${problemText(error)} ${ids.length === 1 ? "The monitor" : "Some monitors"} may have changed, so check the list before trying again.`);
        void actions.refresh();
      } else setProblem(problemText(error));
    } finally {
      setBusy(false);
    }
  }

  const close = () => {
    setDialog(undefined);
    setProblem(undefined);
  };
  const tooMany = chosen.length > MAX_BULK_IDS;
  const tooManyToDelete = cloudflare && chosen.length > CLOUDFLARE_MAX_BULK_DELETE;
  // A new action starts without the last one's error.
  const start = (onClick: () => void) => {
    if (busy) return;
    setProblem(undefined);
    onClick();
  };
  // While a request runs the click is refused without `disabled`, which would drop keyboard focus.
  const button = (label: string, onClick: () => void, extra = "cn-btn-outline", blocked = false) => (
    <button type="button" class={`cn-btn ${extra}`} disabled={chosen.length === 0 || tooMany || blocked} aria-disabled={busy || undefined} onClick={() => start(onClick)}>
      {label}
    </button>
  );

  return (
    <div class="cn-select-list">
      <div class="cn-select-bar" role="group" aria-label="Change the selected monitors">
        <label class="cn-choice">
          <input
            type="checkbox"
            checked={open.length > 0 && chosen.length === open.length}
            disabled={open.length === 0}
            onChange={(e) => set(open.map((m) => m.id), e.currentTarget.checked)}
          />
          <span>Select all shown ({open.length})</span>
        </label>
        <div class="cn-row-actions">
          <span class="cn-data">{chosen.length} selected</span>
          {button("Pause", () => setDialog("pause"))}
          {button("Resume", () => void run({ action: "resume" }, "resumed or already running"))}
          {button("Set group", () => setDialog("group"))}
          {button("Set public page", () => setDialog("public"))}
          {button("Set alerts", () => setDialog("alerts"))}
          {button("Delete", () => setDialog("delete"), "cn-btn-danger", tooManyToDelete)}
        </div>
        {hidden > 0 ? <p class="cn-hint">{count(hidden)} you selected {hidden === 1 ? "is" : "are"} hidden by the search and will not be changed.</p> : null}
        {tooMany ? <p class="cn-hint">Select at most {MAX_BULK_IDS} monitors at once.</p> : null}
        {tooManyToDelete && !tooMany ? <p class="cn-hint">To delete, select at most {CLOUDFLARE_MAX_BULK_DELETE}. Deleting more at once could use up Cloudflare's daily database writes.</p> : null}
        {problem && !dialog ? <Notice lead="Something went wrong." problem alert>{problem}</Notice> : null}
        <p class="cn-live cn-data" role="status" tabIndex={-1} ref={status}>{result?.text}</p>
        {result?.refused.length ? (
          <Notice lead={`${count(result.refused.length)} not changed.`} problem alert>
            <span class="cn-refused">
              {result.refused.map((r) => (
                <span key={r.id}>
                  {r.name ?? "Deleted monitor"}: {r.message}
                </span>
              ))}
            </span>
          </Notice>
        ) : null}
      </div>
      <ul class="cn-select-items" aria-label="Monitors">
        {ordered.map((m) => (
          <li key={m.id}>
            <label class="cn-choice">
              <input type="checkbox" checked={!m.read_only && ticked.has(m.id)} disabled={m.read_only} onChange={(e) => set([m.id], e.currentTarget.checked)} />
              <span>
                {m.name}
                <small class={tone(kindOf(m))}>
                  {stateLine(m, now)} · {kindName(m)}
                  {m.group ? ` · ${m.group}` : ""}
                </small>
              </span>
              {m.read_only ? <Chip>Copied</Chip> : null}
            </label>
          </li>
        ))}
      </ul>
      {dialog === "pause" ? (
        <PauseDialog
          targets={chosen}
          onClose={close}
          onChanged={(changed) => changed.forEach(actions.put)}
          onBulk={(refused) => show("paused", chosen.length, refused)}
          onRefresh={() => void actions.refresh()}
          maintenance={maintenance}
          onExpired={actions.sessionExpired}
        />
      ) : null}
      {dialog === "group" ? (
        <GroupDialog n={chosen.length} names={groupNames} busy={busy} problem={problem} onClose={close} onSave={(group) => void run({ action: "group", group }, "updated")} />
      ) : null}
      {dialog === "public" ? (
        <PublicDialog n={chosen.length} busy={busy} problem={problem} onClose={close} onSave={(show) => void run({ action: "public", on_public_page: show }, "updated")} />
      ) : null}
      {dialog === "alerts" ? (
        <AlertsDialog n={chosen.length} busy={busy} problem={problem} onClose={close} cloudflare={cloudflare} onSave={(alerts) => void run({ action: "alerts", alerts }, "updated")} />
      ) : null}
      {dialog === "delete" ? (
        <DeleteDialog
          title={`Delete ${count(chosen.length)}?`}
          body="Their history and waiting alerts are deleted with them. This cannot be undone."
          confirm={`Delete ${count(chosen.length)}`}
          busy={busy}
          problem={problem}
          onClose={close}
          onDelete={() => void run({ action: "delete" }, "deleted")}
        />
      ) : null}
    </div>
  );
}

function Buttons({ busy, onClose }: { busy: boolean; onClose(): void }) {
  return (
    <div class="cn-row-actions">
      <button type="button" class="cn-btn cn-btn-text" onClick={onClose}>
        Cancel
      </button>
      <button class="cn-btn cn-btn-primary" disabled={busy}>
        {busy ? "Saving…" : "Save"}
      </button>
    </div>
  );
}

function GroupDialog({ n, names, busy, problem, onClose, onSave }: { n: number; names: string[]; busy: boolean; problem?: string; onClose(): void; onSave(group: string | null): void }) {
  const id = useId();
  const [group, setGroup] = useState("");
  return (
    <Modal titleId={`${id}-t`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); onSave(group.trim() || null); }}>
        <h2 class="cn-h2" id={`${id}-t`}>Set the group of {count(n)}</h2>
        {problem ? <Notice lead="Not saved." problem alert>{problem}</Notice> : null}
        <TextField id={`${id}-g`} label="Group" value={group} onInput={setGroup} list={`${id}-l`} hint="Leave it empty to take them out of their groups." />
        <datalist id={`${id}-l`}>
          {names.map((name) => <option key={name} value={name} />)}
        </datalist>
        <Buttons busy={busy} onClose={onClose} />
      </form>
    </Modal>
  );
}

function PublicDialog({ n, busy, problem, onClose, onSave }: { n: number; busy: boolean; problem?: string; onClose(): void; onSave(show: boolean): void }) {
  const id = useId();
  const [choice, setChoice] = useState<"show" | "hide">("show");
  return (
    <Modal titleId={`${id}-t`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); onSave(choice === "show"); }}>
        <h2 class="cn-h2" id={`${id}-t`}>Show {count(n)} on the public page?</h2>
        {problem ? <Notice lead="Not saved." problem alert>{problem}</Notice> : null}
        <Seg<"show" | "hide"> id={`${id}-p`} label="" ariaLabel="Public page" value={choice} options={[["show", "Show"], ["hide", "Hide"]]} onChange={setChoice} hint="Counts only while the public status page is on. A hidden monitor has no badge either." />
        <Buttons busy={busy} onClose={onClose} />
      </form>
    </Modal>
  );
}

type BulkChannel = FormValues["channel"];
const HOOK_LABEL = { webhook: "Webhook address", discord: "Discord webhook address", slack: "Slack webhook address", ntfy: "Topic address", gotify: "Server address" } as const;

function hookProblem(channel: keyof typeof HOOK_LABEL, address: string): string | undefined {
  if (!address) return `Enter the ${HOOK_LABEL[channel].replace("W", "w").replace("T", "t").replace("Server", "server")}.`;
  if (channel === "discord" && !isDiscordWebhook(address)) return "This is not a Discord webhook address. It starts with https://discord.com/api/webhooks/.";
  if (channel === "slack" && !isSlackWebhook(address)) return "This is not a Slack webhook address. It starts with https://hooks.slack.com/services/.";
  return undefined;
}

function AlertsDialog({ n, busy, problem, cloudflare, onClose, onSave }: { n: number; busy: boolean; problem?: string; cloudflare: boolean; onClose(): void; onSave(alerts: Record<string, unknown>): void }) {
  const id = useId();
  const [channel, setChannel] = useState<BulkChannel>("none");
  const [token, setToken] = useState("");
  const [bot, setBot] = useState("");
  const [chat, setChat] = useState("");
  const [thread, setThread] = useState("");
  const [silent, setSilent] = useState(false);
  const [hook, setHook] = useState("");
  const [mail, setMail] = useState<MailValues>(NO_MAIL);
  const [mailProblems, setMailProblems] = useState<Problems>({});
  const [remind, setRemind] = useState<Remind | "keep">(BULK_REMIND_OPTIONS[0][0]);
  const [missing, setMissing] = useState<{ bot?: string; chat?: string; hook?: string; token?: string }>({});
  const form = useRef<HTMLFormElement>(null);
  // Each refused Save sets one of these anew: the first wrong field may be above the view.
  useEffect(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), [missing, mailProblems]);
  const submit = (e: Event) => {
    e.preventDefault();
    if (channel === "email") {
      const built = mailBody(mail, { platform: cloudflare ? "cloudflare" : "node" });
      setMailProblems("problems" in built ? built.problems : {});
      // Without a sign-in there is no password to keep.
      if ("body" in built) onSave({ notify_type: "email", notify_email_password: null, ...built.body, ...bulkRemind(remind) });
      return;
    }
    const empty =
      channel === "telegram"
        ? { bot: bot.trim() ? undefined : "Enter the bot token.", chat: chat.trim() ? undefined : "Enter the chat ID." }
        : channel === "none"
          ? {}
          : { hook: hookProblem(channel, hook.trim()), token: channel === "gotify" && !token.trim() ? "Enter the app token." : undefined };
    setMissing(empty);
    if (Object.values(empty).some(Boolean)) return;
    const reminders = bulkRemind(remind);
    if (channel === "none") onSave({ notify_type: null });
    else if (channel === "webhook" || channel === "discord" || channel === "slack") onSave({ notify_type: channel, notify_webhook_url: hook.trim(), ...reminders });
    else if (channel === "ntfy") onSave({ notify_type: "ntfy", notify_webhook_url: hook.trim(), notify_ntfy_token: token.trim() || null, ...reminders });
    else if (channel === "gotify") onSave({ notify_type: "gotify", notify_webhook_url: hook.trim(), notify_gotify_token: token.trim(), ...reminders });
    else {
      onSave({
        notify_type: "telegram",
        notify_telegram_bot_token: bot.trim(),
        notify_telegram_chat_id: chat.trim(),
        notify_telegram_thread_id: thread.trim() || null,
        notify_telegram_silent: silent,
        ...reminders,
      });
    }
  };
  return (
    <Modal titleId={`${id}-t`} onClose={onClose}>
      <form ref={form} onSubmit={submit} noValidate>
        <h2 class="cn-h2" id={`${id}-t`}>Set alerts for {count(n)}</h2>
        <p class="cn-soft">This replaces the alert settings they have now.</p>
        {problem ? <Notice lead="Not saved." problem alert>{problem}</Notice> : null}
        <Seg<BulkChannel>
          id={`${id}-c`}
          label="Tell me through"
          value={channel}
          options={[["none", "Nothing"], ["telegram", "Telegram"], ["webhook", "Webhook"], ["discord", "Discord"], ["slack", "Slack"], ["ntfy", "ntfy"], ["gotify", "Gotify"], ["email", "Email"]]}
          onChange={(next) => {
            setChannel(next);
            setHook("");
            setToken("");
            setMissing({});
            setMail(NO_MAIL);
            setMailProblems({});
          }}
          hint={channel === "none" ? "Nobody is told when these monitors change state." : undefined}
        />
        {channel === "telegram" ? (
          <div class="cn-stack">
            <TextField id={`${id}-b`} label="Bot token" type="password" mono value={bot} onInput={setBot} problem={missing.bot} />
            <TextField id={`${id}-h`} label="Chat ID" mono secret value={chat} onInput={setChat} problem={missing.chat} />
            <TextField id={`${id}-r`} label="Topic ID" mono inputMode="numeric" placeholder="Optional" value={thread} onInput={setThread} />
            <Switch label="Send silently" note="The message arrives without a sound." checked={silent} onChange={setSilent} />
          </div>
        ) : null}
        {channel === "email" ? (
          <div class="cn-stack">
            <MailFields id={id} value={mail} problems={mailProblems} onInput={(field, text) => setMail((old) => ({ ...old, [field]: text }))} />
          </div>
        ) : null}
        {channel !== "none" && channel !== "telegram" && channel !== "email" ? (
          <TextField id={`${id}-w`} label={HOOK_LABEL[channel]} type="password" mono value={hook} onInput={setHook} problem={missing.hook} hint={channel === "slack" ? SLACK_HINT : undefined} />
        ) : null}
        {channel === "ntfy" || channel === "gotify" ? (
          <TextField key={channel} id={`${id}-n`} label={channel === "ntfy" ? "Access token" : "App token"} type="password" mono placeholder={channel === "ntfy" ? "Optional" : undefined} value={token} onInput={setToken} problem={missing.token} />
        ) : null}
        {channel !== "none" ? (
          <Seg<Remind | "keep"> id={`${id}-m`} label="Remind me while they are down" value={remind} options={BULK_REMIND_OPTIONS} onChange={setRemind} hint="Canary repeats each alert this often until that monitor is up again." />
        ) : null}
        <Buttons busy={busy} onClose={onClose} />
      </form>
    </Modal>
  );
}
