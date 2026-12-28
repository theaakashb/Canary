// The tour's steps, words and messages, apart from the page's DOM, so they can
// be tested against the stand-in in node:test.

import { alertContent } from "../src/alerts/format.ts";
import type { Route } from "../src/client/lib/route.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { StoredAlert, TourState } from "./standin.ts";

const WORDS = {
  step1: "This is Canary’s real dashboard with made-up monitors. Try adding your own.",
  step2: "Press “Add monitor”.",
  step2b: {
    all: "We filled this in for you. Press “Save”. The demo won’t contact the address.",
    rest: "We filled in the rest for you. Press “Save”. The demo won’t contact the address.",
    nothing: "Fill in the form, then press “Save”. The demo won’t contact the address.",
  },
  waiting: (name: string) => `Waiting for the first check of ${name}.`,
  up: (name: string) => `${name} is up. Take it down to see what Canary does.`,
  pausedUp: (name: string) => `${name} is paused. Take it down to see what Canary does.`,
  pausedDown: (name: string) => `${name} is paused. Bring it back to continue the tour.`,
  failed: (name: string, type: "pull" | "push", checks = 2) =>
    type === "push" ? `${name} missed its deadline.` : checks === 1 ? `${name} failed a check.` : `${name} failed ${checks === 2 ? "two" : checks} checks in a row.`,
  downTelegram: (base: string) => `${base} Canary would send you this on Telegram:`,
  downWebhook: (base: string) => `${base} Canary would send this to your webhook:`,
  downOther: (base: string, service: string) => `${base} Canary would send this to ${service}:`,
  downNone: (base: string) => `${base} It has no alert channel, so nobody is told.`,
  recoveredTelegram: (name: string) => `${name} is back up. You’d get this message, and a ring marks today in its history:`,
  recoveredWebhook: (name: string) => `${name} is back up. You’d get this on your webhook, and a ring marks today in its history:`,
  recoveredOther: (name: string, service: string) => `${name} is back up. You’d get this on ${service}, and a ring marks today in its history:`,
  recoveredNone: (name: string) => `${name} is back up, and a ring marks today in its history. It has no alert channel, so nobody is told.`,
  done: "That’s the tour. The demo is yours to play with.",
  deletedDone: "Your monitor was deleted. That’s the tour. The demo is yours to play with.",
} as const;

const SERVICE = { discord: "Discord", slack: "Slack", ntfy: "ntfy", gotify: "Gotify", email: "email" } as const;

const PREFILL = {
  name: "My site",
  url: "https://my-site.example.com/",
  slow: "800",
  bot: "123456789:invented-token-for-demo",
  chat: "-1000000000000",
};

/** How much of the add form the tour filled in. */
export type Filled = keyof typeof WORDS.step2b;

export interface PrefillInput {
  name: string;
  url: string;
  group: string;
  slow: string;
  channel: string;
}

export interface PrefillPlan {
  name?: string;
  url?: string;
  slow?: string;
  telegram: boolean;
  bot?: string;
  chat?: string;
}

/** What the tour fills into the add form: empty fields only, and Telegram only on an untouched form. */
export function prefillPlan(current: PrefillInput): PrefillPlan {
  const typed = current.name !== "" || current.url !== "" || current.group !== "" || current.slow !== "";
  const telegram = !typed && current.channel === "none";
  const plan: PrefillPlan = { telegram };
  if (current.name === "") plan.name = PREFILL.name;
  if (current.url === "") plan.url = PREFILL.url;
  if (current.slow === "") plan.slow = PREFILL.slow;
  if (telegram) {
    plan.bot = PREFILL.bot;
    plan.chat = PREFILL.chat;
  }
  return plan;
}

/** How much of the form is the tour's, from what its needed fields and the optional "Slow after" hold now. */
export function howFilled(needed: readonly string[], slow = ""): Filled {
  const texts = slow === "" ? needed : [...needed, slow];
  const ours = texts.filter((text) => Object.values(PREFILL).includes(text)).length;
  if (needed.includes("") || ours === 0) return "nothing";
  return ours === texts.length ? "all" : "rest";
}

/** A monitor name as the guide shows it: shortened with an ellipsis past 40 characters. */
export const GUIDE_NAME_LIMIT = 40;

export function guideName(name: string): string {
  const points = Array.from(name);
  return points.length > GUIDE_NAME_LIMIT ? `${points.slice(0, GUIDE_NAME_LIMIT - 1).join("")}…` : name;
}

export type GuideActionLabel = "Start the tour" | "Take it down" | "Bring it back" | "Finish the tour";

export interface GuideView {
  n: number;
  text: string;
  message?: string;
  messageLabel: string;
  action?: { label: GuideActionLabel; kind: "primary" | "outline" };
  runOwn?: boolean;
  skip: "skip" | "restart";
}

export interface TourAdvance {
  tour: TourState;
  changed: boolean;
  deleted: boolean;
}

function alertFor(alerts: readonly StoredAlert[], step: "4" | "5"): StoredAlert | undefined {
  for (let i = alerts.length - 1; i >= 0; i--) {
    const a = alerts[i];
    if (step === "4" && a.to_state === "down") return a;
    if (step === "5" && a.to_state === "up" && a.from_state !== null) return a;
  }
  return undefined;
}

function messageText(monitor: ApiMonitor, alert: StoredAlert | undefined): string | undefined {
  if (!alert) return undefined;
  return alertContent({ id: monitor.id, name: guideName(monitor.name) }, [alert], 0).text;
}

/** The next step for the tour, given where the dashboard is and what its monitor is doing. */
export function advanceTour(tour: TourState, route: Route, monitor: ApiMonitor | undefined, createdId: string | null): TourAdvance {
  let next = tour;
  let changed = false;
  let deleted = false;
  const update = (patch: Partial<TourState>) => {
    next = { ...next, ...patch };
    changed = true;
  };
  if (next.step === "1" && route.page === "add") update({ step: "2b" });
  if (next.step === "2" && route.page === "add") update({ step: "2b" });
  if (next.step === "2b" && createdId !== null) {
    update({ step: "3", monitorId: createdId, closeSide: true });
  } else if (next.step === "3" || next.step === "4" || next.step === "5") {
    if (!monitor) {
      deleted = next.monitorId !== undefined;
      update({ step: "done", monitorId: undefined, closeSide: undefined });
    } else if (next.step === "3" && monitor.state === "down") {
      update({ step: "4" });
    } else if (next.step === "4" && monitor.state === "up") {
      update({ step: "5" });
    }
  }
  return { tour: next, changed, deleted };
}

/** The guide's words, message and button for a step, with no DOM. */
export function guideView(tour: TourState, route: Route, monitor: ApiMonitor | undefined, alerts: readonly StoredAlert[], deleted = false, filled: Filled = "all"): GuideView {
  const telegram = "Telegram message";
  const alertLabel = "Alert message";
  switch (tour.step) {
    case "1":
      return { n: 1, text: WORDS.step1, messageLabel: telegram, action: { label: "Start the tour", kind: "primary" }, skip: "skip" };
    case "2":
      return { n: 2, text: WORDS.step2, messageLabel: telegram, skip: "skip" };
    case "2b":
      // Leaving the form shows the way back to it.
      return { n: 2, text: route.page === "add" ? WORDS.step2b[filled] : WORDS.step2, messageLabel: telegram, skip: "skip" };
    case "3": {
      if (!monitor) return { n: 3, text: WORDS.waiting("My site"), messageLabel: telegram, skip: "skip" };
      const name = guideName(monitor.name);
      if (monitor.paused) {
        return { n: 3, text: WORDS.pausedUp(name), messageLabel: telegram, action: { label: "Take it down", kind: "primary" }, skip: "skip" };
      }
      if (monitor.state !== "up" && monitor.state !== "degraded") {
        return { n: 3, text: WORDS.waiting(name), messageLabel: telegram, skip: "skip" };
      }
      return { n: 3, text: WORDS.up(name), messageLabel: telegram, action: { label: "Take it down", kind: "primary" }, skip: "skip" };
    }
    case "4": {
      if (!monitor) return { n: 4, text: WORDS.downTelegram(WORDS.failed("My site", "pull")), messageLabel: telegram, skip: "skip" };
      const name = guideName(monitor.name);
      if (monitor.paused) {
        return { n: 4, text: WORDS.pausedDown(name), messageLabel: telegram, action: { label: "Bring it back", kind: "primary" }, skip: "skip" };
      }
      const base = WORDS.failed(name, monitor.type, monitor.failures_for_down ?? undefined);
      const text = monitor.notify_type === "telegram" ? WORDS.downTelegram(base) : monitor.notify_type === "webhook" ? WORDS.downWebhook(base) : monitor.notify_type === null ? WORDS.downNone(base) : WORDS.downOther(base, SERVICE[monitor.notify_type]);
      const message = monitor.notify_type === null ? undefined : messageText(monitor, alertFor(alerts, "4"));
      return {
        n: 4,
        text,
        message,
        messageLabel: monitor.notify_type === "telegram" ? telegram : alertLabel,
        action: { label: "Bring it back", kind: "primary" },
        skip: "skip",
      };
    }
    case "5": {
      if (!monitor) return { n: 5, text: WORDS.recoveredTelegram("My site"), messageLabel: telegram, skip: "skip" };
      const name = guideName(monitor.name);
      const text =
        monitor.notify_type === "telegram"
          ? WORDS.recoveredTelegram(name)
          : monitor.notify_type === "webhook"
            ? WORDS.recoveredWebhook(name)
            : monitor.notify_type === null
              ? WORDS.recoveredNone(name)
              : WORDS.recoveredOther(name, SERVICE[monitor.notify_type]);
      const message = monitor.notify_type === null ? undefined : messageText(monitor, alertFor(alerts, "5"));
      return {
        n: 5,
        text,
        message,
        messageLabel: monitor.notify_type === "telegram" ? telegram : alertLabel,
        action: { label: "Finish the tour", kind: "primary" },
        skip: "skip",
      };
    }
    case "done":
      return { n: 0, text: deleted ? WORDS.deletedDone : WORDS.done, messageLabel: telegram, runOwn: true, skip: "restart" };
  }
}
