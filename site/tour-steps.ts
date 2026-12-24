// The tour's steps, words and messages, apart from the page's DOM, so they can
// be tested against the stand-in in node:test.

import { alertContent } from "../src/alerts/format.ts";
import type { Route } from "../src/client/lib/route.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { StoredAlert, TourState } from "./standin.ts";

const WORDS = {
  step1: "This is Canary’s real dashboard with made-up monitors. Try adding your own.",
  step2: "Press “Add monitor”.",
  step2b: "We filled this in for you. Press “Save”. The demo won’t contact the address.",
  waiting: (name: string) => `Waiting for the first check of ${name}.`,
  up: (name: string) => `${name} is up. Take it down to see what Canary does.`,
  pausedUp: (name: string) => `${name} is paused. Take it down to see what Canary does.`,
  pausedDown: (name: string) => `${name} is paused. Bring it back to continue the tour.`,
  failed: (name: string, type: "pull" | "push") => (type === "push" ? `${name} missed its deadline.` : `${name} failed two checks in a row.`),
  downTelegram: (base: string) => `${base} Canary would send you this on Telegram:`,
  downWebhook: (base: string) => `${base} Canary would send this to your webhook:`,
  downNone: (base: string) => `${base} It has no alert channel, so nobody is told.`,
  recoveredTelegram: (name: string) => `${name} is back up. You’d get this message, and a ring marks today in its history:`,
  recoveredWebhook: (name: string) => `${name} is back up. You’d get this on your webhook, and a ring marks today in its history:`,
  recoveredNone: (name: string) => `${name} is back up, and a ring marks today in its history. It has no alert channel, so nobody is told.`,
  done: "That’s the tour. The demo is yours to play with.",
  deletedDone: "Your monitor was deleted. That’s the tour. The demo is yours to play with.",
} as const;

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
  return alertContent({ id: monitor.id, name: monitor.name }, [alert], 0).text;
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
export function guideView(tour: TourState, route: Route, monitor: ApiMonitor | undefined, alerts: readonly StoredAlert[], deleted = false): GuideView {
  const telegram = "Telegram message";
  const alertLabel = "Alert message";
  switch (tour.step) {
    case "1":
      return { n: 1, text: WORDS.step1, messageLabel: telegram, action: { label: "Start the tour", kind: "primary" }, skip: "skip" };
    case "2":
      return { n: 2, text: WORDS.step2, messageLabel: telegram, skip: "skip" };
    case "2b":
      // Leaving the form shows the way back to it.
      return { n: 2, text: route.page === "add" ? WORDS.step2b : WORDS.step2, messageLabel: telegram, skip: "skip" };
    case "3": {
      if (!monitor) return { n: 3, text: WORDS.waiting("My site"), messageLabel: telegram, skip: "skip" };
      if (monitor.paused) {
        return { n: 3, text: WORDS.pausedUp(monitor.name), messageLabel: telegram, action: { label: "Take it down", kind: "primary" }, skip: "skip" };
      }
      if (monitor.state !== "up" && monitor.state !== "degraded") {
        return { n: 3, text: WORDS.waiting(monitor.name), messageLabel: telegram, skip: "skip" };
      }
      return { n: 3, text: WORDS.up(monitor.name), messageLabel: telegram, action: { label: "Take it down", kind: "primary" }, skip: "skip" };
    }
    case "4": {
      if (!monitor) return { n: 4, text: WORDS.downTelegram(WORDS.failed("My site", "pull")), messageLabel: telegram, skip: "skip" };
      if (monitor.paused) {
        return { n: 4, text: WORDS.pausedDown(monitor.name), messageLabel: telegram, action: { label: "Bring it back", kind: "primary" }, skip: "skip" };
      }
      const base = WORDS.failed(monitor.name, monitor.type);
      const text = monitor.notify_type === "telegram" ? WORDS.downTelegram(base) : monitor.notify_type === "webhook" ? WORDS.downWebhook(base) : WORDS.downNone(base);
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
      const text =
        monitor.notify_type === "telegram"
          ? WORDS.recoveredTelegram(monitor.name)
          : monitor.notify_type === "webhook"
            ? WORDS.recoveredWebhook(monitor.name)
            : WORDS.recoveredNone(monitor.name);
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
