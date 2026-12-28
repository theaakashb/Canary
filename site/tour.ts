// The guided tour around the demo: five steps, its own buttons, a dotted ring
// on what to press next, and the Telegram message Canary would send (built by
// Canary's own alertContent). It never blocks the dashboard: if the visitor
// does something else, the tour waits on its step, and if the step can no
// longer happen it shows the last state.

import { parseRoute, type Route } from "../src/client/lib/route.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";
import type { Standin, TourState } from "./standin.ts";
import { advanceTour, guideView, howFilled, prefillPlan, type Filled, type GuideActionLabel, type GuideView } from "./tour-steps.ts";

const COUNT = 5;


export interface TourOptions {
  app: HTMLElement;
  guide: HTMLElement;
  demo: HTMLElement;
  location(): { pathname: string; search: string };
  go(to: string, replace?: boolean): void;
  refresh(): void;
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

/** Fields Save cannot do without, for every kind and channel. */
const NEEDED = "#f-name, #f-url, #f-host, #f-port, #f-bot, #f-chat, #f-hook, #f-gotifyToken, #f-mailHost, #f-mailFrom, #f-mailTo";

/**
 * Fills in the add form's empty fields.
 * Secret fields keep only what is entered while they have the focus, so each
 * field gets it for its turn, and then it goes back to where the visitor was.
 */
export async function fillForm(form: HTMLFormElement): Promise<void> {
  const value = (selector: string) => form.querySelector<HTMLInputElement>(selector)?.value ?? "";
  const plan = prefillPlan({
    name: value("#f-name"),
    url: value("#f-url"),
    group: value("#f-group"),
    slow: value("#f-slow"),
    channel: form.querySelector<HTMLInputElement>('input[name="f-channel"]:checked')?.value ?? "none",
  });
  const enter = (fields: Record<string, string | undefined>) => {
    const before = document.activeElement;
    for (const [selector, next] of Object.entries(fields)) {
      if (next === undefined) continue;
      const input = form.querySelector<HTMLInputElement>(selector);
      if (input?.value !== "") continue;
      input.focus({ preventScroll: true });
      input.value = next;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    // Nothing had the focus, as after a reload: the title gets it, as on any new screen.
    const back = before === document.body ? form.querySelector<HTMLElement>("#main-title") : (before as HTMLElement | null);
    back?.focus({ preventScroll: true });
  };
  if (plan.telegram) form.querySelector<HTMLInputElement>('input[name="f-channel"][value="telegram"]')?.click();
  enter({ "#f-name": plan.name, "#f-url": plan.url, "#f-slow": plan.slow });
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  enter({ "#f-bot": plan.bot, "#f-chat": plan.chat });
}

export function createTour(standin: Standin, opts: TourOptions): void {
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
  msgs.setAttribute("role", "status");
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
    currentAction?.();
  });
  let deletedMonitor = false;
  skip.addEventListener("click", () => {
    const tour = standin.getTour();
    if (tour.step === "done") startOver();
    else {
      deletedMonitor = false;
      standin.setTour({ ...tour, step: "done" });
      scheduleSync();
    }
  });

  let syncScheduled = false;
  let firstSync = true;
  let lastScrollKey = "";
  let lastGuideSig = "";
  let pendingDown = false;
  let pendingBack = false;
  let lastRoutePath = "";
  /** The forms the tour has seen; false while it is filling one in. */
  let prefilled = new WeakMap<Element, boolean>();
  const openedGroups = new Set<string>();

  function scheduleSync(): void {
    if (syncScheduled) return;
    syncScheduled = true;
    setTimeout(() => {
      syncScheduled = false;
      sync();
    }, 0);
  }

  function startOver(): void {
    standin.reset();
    prefilled = new WeakMap();
    openedGroups.clear();
    pendingDown = false;
    pendingBack = false;
    deletedMonitor = false;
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

  function runAction(label: GuideActionLabel): void {
    const tour = standin.getTour();
    const monitor = tour.monitorId ? standin.getMonitor(tour.monitorId) : undefined;
    switch (label) {
      case "Start the tour":
        standin.clearLastCreated();
        standin.setTour({ step: "2" });
        scheduleSync();
        break;
      case "Take it down":
        if (!monitor || pendingDown) return;
        pendingDown = true;
        goToMonitors();
        standin.takeDown(monitor.id);
        break;
      case "Bring it back":
        if (!monitor || pendingBack) return;
        pendingBack = true;
        goToMonitors();
        standin.bringBack(monitor.id);
        break;
      case "Finish the tour":
        deletedMonitor = false;
        standin.setTour({ step: "done" });
        scheduleSync();
        break;
    }
  }

  function renderGuide(model: GuideView): void {
    const sig = `${model.n}|${model.text}|${model.message ?? ""}|${model.messageLabel}|${model.action ? `${model.action.label}:${model.action.kind}` : ""}|${model.runOwn ? 1 : 0}|${model.skip}`;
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
    msgs.setAttribute("aria-label", model.messageLabel);
    renderMessage(model.message);

    if (model.action) {
      action.hidden = false;
      action.textContent = model.action.label;
      action.className = `cn-btn ${model.action.kind === "primary" ? "cn-btn-primary" : "cn-btn-outline"}`;
      action.disabled = false;
      const label = model.action.label;
      currentAction = () => runAction(label);
    } else {
      action.hidden = true;
      action.disabled = false;
      currentAction = undefined;
    }
    runOwn.hidden = model.runOwn !== true;
    skip.textContent = model.skip === "restart" ? "Start over" : "Skip the tour";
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
    if (tour.step === "2b") return route.page === "add" ? visible(".cn-form-actions .cn-btn-primary") : visible(".cn-head .cn-btn-primary");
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
      if (!ring) return;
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
      if (key === lastScrollKey || isTyping()) return;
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
    const loc = opts.location();
    const route = parseRoute(loc.pathname, loc.search);
    const routePath = loc.pathname + loc.search;
    if (routePath !== lastRoutePath) {
      openedGroups.clear();
      lastRoutePath = routePath;
    }
    let tour = standin.getTour();
    let changed = false;

    const created = standin.getLastCreated();
    const createdId = created && standin.getMonitor(created) ? created : null;
    const advance = advanceTour(tour, route, tour.monitorId ? standin.getMonitor(tour.monitorId) : undefined, createdId);
    if (createdId) standin.clearLastCreated();
    if (advance.deleted) deletedMonitor = true;
    if (advance.changed) {
      tour = advance.tour;
      changed = true;
    }
    if (changed) standin.setTour(tour);

    const filling = tour.step === "2b" && route.page === "add";
    let filled: Filled | undefined;
    if (filling) {
      const form = app.querySelector<HTMLFormElement>("form.cn-form");
      if (form && !prefilled.has(form)) {
        prefilled.set(form, false);
        void fillForm(form).then(() => {
          prefilled.set(form, true);
          scheduleSync();
        });
      }
      if (form && prefilled.get(form)) {
        const needed = [...form.querySelectorAll<HTMLInputElement>(NEEDED)].map((input) => input.value);
        filled = howFilled(needed, form.querySelector<HTMLInputElement>("#f-slow")?.value);
      }
    }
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
    // While the form is being filled in, the guide keeps its last words.
    if (!filling || filled) renderGuide(guideView(tour, route, monitor, monitor ? standin.getAlerts(monitor.id) : [], deletedMonitor, filled));
    applyRing(ring);
    scrollFor(tour, route, routePath, ring);
    firstSync = false;
  }

  new MutationObserver(() => scheduleSync()).observe(app, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["aria-expanded", "hidden"],
  });

  const onPop = () => scheduleSync();
  addEventListener("popstate", onPop);
  addEventListener("hashchange", onPop);
  addEventListener("resize", () => {
    lastScrollKey = "";
    scheduleSync();
  });

  standin.subscribe(() => {
    opts.refresh();
    scheduleSync();
  });

  scheduleSync();
}
