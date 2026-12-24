// The guided tour around the demo: five steps, its own buttons, a dotted ring
// on what to press next, and the Telegram message Canary would send (built by
// Canary's own alertContent). It never blocks the dashboard: if the visitor
// does something else, the tour waits on its step, and if the step can no
// longer happen it shows the last state.

import { alertContent } from "../src/alerts/format.ts";
import { parseRoute, type Route } from "../src/client/lib/route.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { Standin, StoredAlert, TourState } from "./standin.ts";

const COUNT = 5;

const WORDS = {
  step1: "This is Canary’s real dashboard with made-up monitors. Try adding your own.",
  step2: "Press “Add monitor”.",
  step2b: "We filled this in for you. Press “Save”. The demo won’t contact the address.",
  waiting: (name: string) => `Waiting for the first check of ${name}.`,
  up: (name: string) => `${name} is up. Take it down to see what Canary does.`,
  down: (name: string) => `${name} failed two checks in a row. Canary would send you this on Telegram:`,
  recovered: (name: string) => `${name} is back up. You’d get this message, and a ring marks today in its history:`,
  done: "That’s the tour. The demo is yours to play with.",
} as const;

const PREFILL = {
  name: "My site",
  url: "https://my-site.example.com/",
  slow: "800",
  bot: "123456789:invented-token-for-demo",
  chat: "-1000000000000",
};

export interface TourOptions {
  app: HTMLElement;
  guide: HTMLElement;
  demo: HTMLElement;
  location(): { pathname: string; search: string };
  go(to: string, replace?: boolean): void;
  refresh(): void;
}

export interface Tour {
  sync(): void;
  destroy(): void;
}

interface GuideModel {
  n: number;
  text: string;
  message?: string;
  action?: { label: string; kind: "primary" | "outline"; disabled?: boolean; run: () => void };
  runOwn?: boolean;
  skip: "skip" | "restart";
}

function reducedMotion(): boolean {
  try {
    return matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function behavior(): ScrollBehavior {
  return reducedMotion() ? "instant" : "smooth";
}

function isTyping(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  if (active.tagName === "TEXTAREA" || active.tagName === "SELECT") return true;
  if (active.tagName !== "INPUT") return false;
  const type = (active as HTMLInputElement).type;
  return type !== "radio" && type !== "checkbox" && type !== "button" && type !== "submit" && type !== "range";
}

export function createTour(standin: Standin, opts: TourOptions): Tour {
  const { app, guide, demo } = opts;

  // The guide's nodes stay in place, so pressing a guide button keeps focus on it.
  guide.replaceChildren();
  const count = document.createElement("p");
  count.className = "st-count";
  const dots = document.createElement("span");
  dots.className = "st-dots";
  dots.setAttribute("aria-hidden", "true");
  const dotNodes = Array.from({ length: COUNT }, () => document.createElement("i"));
  dots.append(...dotNodes);
  const countLabel = document.createElement("span");
  countLabel.className = "cn-label";
  count.append(dots, countLabel);

  const stepText = document.createElement("p");
  stepText.className = "st-step";
  stepText.setAttribute("role", "status");

  const msgs = document.createElement("div");
  msgs.className = "st-msgs";
  msgs.setAttribute("aria-label", "Telegram message");
  msgs.hidden = true;

  const action = document.createElement("button");
  action.type = "button";
  action.className = "cn-btn cn-btn-primary";
  action.hidden = true;

  const runOwn = document.createElement("a");
  runOwn.className = "cn-btn cn-btn-outline";
  runOwn.href = "#run";
  runOwn.textContent = "Run your own";
  runOwn.hidden = true;

  const skip = document.createElement("button");
  skip.type = "button";
  skip.className = "cn-btn cn-btn-text st-skip";

  guide.append(count, stepText, msgs, action, runOwn, skip);

  let currentAction: (() => void) | undefined;
  action.addEventListener("click", () => {
    if (!action.disabled) currentAction?.();
  });
  skip.addEventListener("click", () => {
    const tour = standin.getTour();
    if (tour.step === "done") startOver();
    else {
      standin.setTour({ ...tour, step: "done" });
      scheduleSync();
    }
  });

  let syncScheduled = false;
  let destroyed = false;
  let firstSync = true;
  let lastScrollKey = "";
  let lastGuideSig = "";
  let pendingDown = false;
  let pendingBack = false;
  let lastRoutePath = "";
  let prefilled = new WeakSet<Element>();
  const openedGroups = new Set<string>();

  function scheduleSync(): void {
    if (syncScheduled || destroyed) return;
    syncScheduled = true;
    setTimeout(() => {
      syncScheduled = false;
      sync();
    }, 0);
  }

  function startOver(): void {
    standin.reset();
    prefilled = new WeakSet();
    openedGroups.clear();
    pendingDown = false;
    pendingBack = false;
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = undefined;
    lastScrollKey = "";
    firstSync = false;
    lastGuideSig = "";
    opts.go("/", true);
    // Start at the top of the demo.
    const top = demo.getBoundingClientRect().top + scrollY - 12;
    scrollTo({ top: Math.max(0, top), behavior: behavior() });
    scheduleSync();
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

  function renderMessage(text: string | undefined): void {
    if (!text) {
      if (!msgs.hidden) {
        msgs.hidden = true;
        msgs.replaceChildren();
      }
      return;
    }
    const lines = text.split("\n");
    const bubble = document.createElement("p");
    bubble.className = "st-msg";
    const who = document.createElement("b");
    who.textContent = lines[0];
    bubble.append(who);
    for (let i = 1; i < lines.length; i++) {
      if (i > 1) bubble.append(document.createElement("br"));
      bubble.append(document.createTextNode(lines[i]));
    }
    msgs.replaceChildren(bubble);
    msgs.hidden = false;
  }

  function renderGuide(model: GuideModel): void {
    const sig = `${model.n}|${model.text}|${model.message ?? ""}|${model.action ? `${model.action.label}:${model.action.kind}:${model.action.disabled ? 1 : 0}` : ""}|${model.runOwn ? 1 : 0}|${model.skip}`;
    if (sig === lastGuideSig) return;
    lastGuideSig = sig;

    if (model.n > 0) {
      count.hidden = false;
      dotNodes.forEach((dot, i) => {
        dot.className = i < model.n ? "st-done" : "";
      });
      countLabel.textContent = `${model.n} of ${COUNT}`;
    } else {
      count.hidden = true;
    }
    stepText.textContent = model.text;
    renderMessage(model.message);

    if (model.action) {
      action.hidden = false;
      action.textContent = model.action.label;
      action.className = `cn-btn ${model.action.kind === "primary" ? "cn-btn-primary" : "cn-btn-outline"}`;
      action.disabled = model.action.disabled === true;
      currentAction = model.action.run;
    } else {
      action.hidden = true;
      action.disabled = false;
      currentAction = undefined;
    }
    runOwn.hidden = model.runOwn !== true;
    skip.textContent = model.skip === "restart" ? "Start over" : "Skip the tour";
  }

  function guideModel(tour: TourState, monitor: ApiMonitor | undefined): GuideModel {
    switch (tour.step) {
      case "1":
        return {
          n: 1,
          text: WORDS.step1,
          action: {
            label: "Start the tour",
            kind: "primary",
            run: () => {
              standin.clearLastCreated();
              standin.setTour({ step: "2" });
              scheduleSync();
            },
          },
          skip: "skip",
        };
      case "2":
        return { n: 2, text: WORDS.step2, skip: "skip" };
      case "2b":
        return { n: 2, text: WORDS.step2b, skip: "skip" };
      case "3": {
        if (!monitor) return { n: 3, text: WORDS.waiting("My site"), skip: "skip" };
        const up = monitor.state === "up" || monitor.state === "degraded";
        if (!up) return { n: 3, text: WORDS.waiting(monitor.name), skip: "skip" };
        return {
          n: 3,
          text: WORDS.up(monitor.name),
          action: {
            label: "Take it down",
            kind: "primary",
            disabled: monitor.paused,
            run: () => {
              if (monitor.paused || pendingDown) return;
              pendingDown = true;
              goToMonitors();
              standin.takeDown(monitor.id);
            },
          },
          skip: "skip",
        };
      }
      case "4": {
        if (!monitor) return { n: 4, text: WORDS.down("My site"), skip: "skip" };
        return {
          n: 4,
          text: WORDS.down(monitor.name),
          message: messageText(monitor, alertFor(standin.getAlerts(monitor.id), "4")),
          action: {
            label: "Bring it back",
            kind: "primary",
            disabled: monitor.paused,
            run: () => {
              if (monitor.paused || pendingBack) return;
              pendingBack = true;
              goToMonitors();
              standin.bringBack(monitor.id);
            },
          },
          skip: "skip",
        };
      }
      case "5": {
        if (!monitor) return { n: 5, text: WORDS.recovered("My site"), skip: "skip" };
        return {
          n: 5,
          text: WORDS.recovered(monitor.name),
          message: messageText(monitor, alertFor(standin.getAlerts(monitor.id), "5")),
          action: {
            label: "Finish the tour",
            kind: "primary",
            run: () => {
              standin.setTour({ step: "done" });
              scheduleSync();
            },
          },
          skip: "skip",
        };
      }
      case "done":
        return { n: 0, text: WORDS.done, runOwn: true, skip: "restart" };
    }
  }

  function goToMonitors(): void {
    const here = opts.location();
    const route = parseRoute(here.pathname, here.search);
    if (route.page !== "monitors" || route.open) opts.go("/", true);
  }

  function visible(selector: string): HTMLElement | null {
    const list = app.querySelectorAll<HTMLElement>(selector);
    for (const el of list) {
      if (el.getClientRects().length > 0) return el;
    }
    return null;
  }

  function ringTarget(tour: TourState, route: Route): HTMLElement | null {
    if (tour.step === "2") return visible(".cn-head .cn-btn-primary");
    if (tour.step === "2b") return route.page === "add" ? visible(".cn-form-actions .cn-btn-primary") : null;
    if (tour.step === "3" && tour.monitorId) {
      const anchor = visible(`[data-monitor="${CSS.escape(tour.monitorId)}"]`);
      if (!anchor) return null;
      return (anchor.closest("tr") as HTMLElement | null) ?? (anchor.closest("li") as HTMLElement | null) ?? anchor;
    }
    return null;
  }

  function applyRing(target: HTMLElement | null): void {
    for (const el of document.querySelectorAll<HTMLElement>("[data-ring]")) {
      if (el !== target) el.removeAttribute("data-ring");
    }
    if (target && !target.hasAttribute("data-ring")) target.setAttribute("data-ring", "");
  }

  function maybeOpenGroup(tour: TourState, monitor: ApiMonitor | undefined): void {
    if (tour.step !== "3" || !monitor?.group) return;
    if (visible(`[data-monitor="${CSS.escape(monitor.id)}"]`)) return;
    const key = `${monitor.id}:${monitor.group}`;
    if (openedGroups.has(key)) return;
    const buttons = [...app.querySelectorAll<HTMLButtonElement>("button.cn-group[aria-expanded='false']")];
    const button = buttons.find((b) => b.querySelector(".cn-name")?.textContent === monitor.group);
    if (button) {
      openedGroups.add(key);
      button.click();
      scheduleSync();
    }
  }

  async function prefillForm(form: HTMLFormElement): Promise<void> {
    const set = (selector: string, value: string) => {
      const input = form.querySelector<HTMLInputElement>(selector);
      if (!input) return false;
      if (input.value === value) return true;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    };
    set("#f-name", PREFILL.name);
    set("#f-url", PREFILL.url);
    set("#f-slow", PREFILL.slow);
    const radio = form.querySelector<HTMLInputElement>('input[name="f-channel"][value="telegram"]');
    if (radio && !radio.checked) radio.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    set("#f-bot", PREFILL.bot);
    set("#f-chat", PREFILL.chat);
    scheduleSync();
  }

  let scrollTimer: ReturnType<typeof setTimeout> | undefined;

  function scrollFor(tour: TourState, route: Route, routePath: string, ring: HTMLElement | null): void {
    if (isTyping()) return;
    const phone = innerWidth <= 720;
    let key = "";
    let kind: "frame" | "ring" | "hero" | "" = "";
    if (tour.step === "1") {
      if (firstSync) return;
      key = "1";
      kind = "frame";
    } else if (tour.step === "2") {
      if (!ring) return;
      key = "2";
      kind = "ring";
    } else if (tour.step === "2b") {
      if (!ring || route.page !== "add") return;
      key = `2b:${routePath}`;
      kind = "ring";
    } else if (tour.step === "3") {
      if (!ring || !tour.monitorId) return;
      key = `3:${routePath}:${tour.monitorId}`;
      kind = "ring";
    } else if (tour.step === "4" || tour.step === "5") {
      if (route.page !== "monitors" || route.open) return;
      key = `${tour.step}:${routePath}`;
      kind = phone ? "hero" : "frame";
    }
    if (!key || key === lastScrollKey) return;
    if (scrollTimer) clearTimeout(scrollTimer);
    // Wait for the dashboard's own scroll on a screen change, and for the form to draw.
    scrollTimer = setTimeout(() => {
      scrollTimer = undefined;
      if (destroyed || key === lastScrollKey || isTyping()) return;
      lastScrollKey = key;
      const scroll = behavior();
      if (kind === "frame") {
        const top = demo.getBoundingClientRect().top + scrollY - 12;
        scrollTo({ top: Math.max(0, top), behavior: scroll });
        return;
      }
      if (kind === "hero") {
        const hero = app.querySelector<HTMLElement>(".cn-hero") ?? ring;
        if (!hero) return;
        const top = hero.getBoundingClientRect().top + scrollY - 12;
        scrollTo({ top: Math.max(0, top), behavior: scroll });
        return;
      }
      if (!ring) return;
      if (phone) {
        // Centre the ringed control in the space above the guide's sheet.
        const guideTop = guide.getBoundingClientRect().top;
        const areaBottom = guideTop > 0 ? Math.min(innerHeight, guideTop) : innerHeight;
        const rect = ring.getBoundingClientRect();
        const center = rect.top + rect.height / 2;
        const delta = center - areaBottom / 2;
        if (Math.abs(delta) > 1) scrollBy({ top: delta, behavior: scroll });
        return;
      }
      // Desktop: keep the ringed control clear of the sticky band. On step 3 the
      // new row sits at the end of the list, so bring the frame's top back in too.
      const guideRect = guide.getBoundingClientRect();
      const visibleTop = Math.max(0, guideRect.bottom) + 12;
      const visibleBottom = innerHeight - 16;
      const rect = ring.getBoundingClientRect();
      if (tour.step === "3") {
        const frameTop = demo.getBoundingClientRect().top + scrollY - 12;
        const target = Math.max(frameTop, scrollY + rect.bottom - visibleBottom);
        if (Math.abs(target - scrollY) > 1) scrollTo({ top: target, behavior: scroll });
        return;
      }
      let delta = 0;
      if (rect.top < visibleTop) delta = rect.top - visibleTop;
      else if (rect.bottom > visibleBottom) delta = rect.bottom - visibleBottom;
      if (Math.abs(delta) > 1) scrollBy({ top: delta, behavior: scroll });
    }, 120);
  }

  function sync(): void {
    if (destroyed) return;
    const loc = opts.location();
    const route = parseRoute(loc.pathname, loc.search);
    const routePath = loc.pathname + loc.search;
    if (routePath !== lastRoutePath) {
      openedGroups.clear();
      lastRoutePath = routePath;
    }
    let tour = standin.getTour();
    let changed = false;
    const update = (patch: Partial<TourState>) => {
      tour = { ...tour, ...patch };
      changed = true;
    };

    if (tour.step === "2" && route.page === "add") update({ step: "2b" });

    if (tour.step === "2b") {
      if (route.page === "add") {
        const form = app.querySelector<HTMLFormElement>("form.cn-form");
        if (form && !prefilled.has(form)) {
          prefilled.add(form);
          void prefillForm(form);
        }
      }
      const created = standin.getLastCreated();
      if (created && standin.getMonitor(created)) {
        update({ step: "3", monitorId: created, closeSide: true });
        standin.clearLastCreated();
      }
    }

    if (tour.step === "3" || tour.step === "4" || tour.step === "5") {
      const monitor = tour.monitorId ? standin.getMonitor(tour.monitorId) : undefined;
      if (!monitor) update({ step: "done", monitorId: undefined });
      else if (tour.step === "3" && monitor.state === "down") update({ step: "4" });
      else if (tour.step === "4" && monitor.state === "up") update({ step: "5" });
    }

    if (changed) standin.setTour(tour);
    if (tour.step !== "3") pendingDown = false;
    if (tour.step !== "4") pendingBack = false;

    const monitor = tour.monitorId ? standin.getMonitor(tour.monitorId) : undefined;
    if (tour.step === "3" && tour.monitorId && tour.closeSide) {
      if (route.page === "monitors" && route.open === tour.monitorId) {
        // The dashboard opens the new monitor's side page after saving; show its row instead.
        tour = { ...tour, closeSide: false };
        standin.setTour(tour);
        opts.go("/", true);
        scheduleSync();
        return;
      }
      if (route.page === "monitors" && !route.open) {
        tour = { ...tour, closeSide: false };
        standin.setTour(tour);
      }
    }

    maybeOpenGroup(tour, monitor);
    const ring = ringTarget(tour, route);
    renderGuide(guideModel(tour, monitor));
    applyRing(ring);
    scrollFor(tour, route, routePath, ring);
    firstSync = false;
  }

  const observer = new MutationObserver(() => scheduleSync());
  observer.observe(app, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["aria-expanded", "hidden"],
  });

  const onPop = () => scheduleSync();
  const onResize = () => {
    lastScrollKey = "";
    scheduleSync();
  };
  addEventListener("popstate", onPop);
  addEventListener("hashchange", onPop);
  addEventListener("resize", onResize);

  const unsubscribe = standin.subscribe(() => {
    opts.refresh();
    scheduleSync();
  });

  scheduleSync();

  return {
    sync: scheduleSync,
    destroy() {
      destroyed = true;
      observer.disconnect();
      removeEventListener("popstate", onPop);
      removeEventListener("hashchange", onPop);
      removeEventListener("resize", onResize);
      unsubscribe();
    },
  };
}
