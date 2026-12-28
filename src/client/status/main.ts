// The public status page. It shows only what GET /api/status returns: names,
// states, the three shares and, at the details level, messages and sub-check
// names. Every name and message is set as text, never as HTML.

import "../styles/canary.css";
import { BIRD_LABELS, draw, type Mood } from "../lib/bird.ts";
import { clock, every, isAre, pct, sharesLabel, type Shares } from "../lib/format.ts";
import { applyTheme } from "../lib/prefs.ts";
import { startPublicPage, type PublicPageView, type ReadAnswer } from "../lib/public-status.ts";
import type { ApiShares, PublicMonitor } from "../lib/types.ts";

const SVG = "http://www.w3.org/2000/svg";

type Child = Node | string | null | undefined | false;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  for (const c of children) if (c) node.append(c);
  return node;
}

function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function bird(mood: Mood, mini: boolean, label: string | false = BIRD_LABELS[mood]): SVGElement {
  const d = draw(mood, mini);
  const root = svg("svg", { class: `cn-bird cn-${mood}`, viewBox: d.box });
  if (label === false) root.setAttribute("aria-hidden", "true");
  else {
    root.setAttribute("role", "img");
    root.setAttribute("aria-label", label);
  }
  if (d.disc) root.append(svg("circle", { class: "cn-disc", cx: 21, cy: 21, r: d.disc }));
  if (d.off) root.append(svg("path", { class: "cn-off", d: d.off }));
  for (const part of ["perch", "body", "wing", "beak"] as const) root.append(svg("path", { class: `cn-${part}`, d: d[part] }));
  return root;
}

/** Shares from the public answer; all zero means no data yet. */
export function publicShares(u: ApiShares | undefined): Shares | null {
  if (!u) return null;
  const total = u.up + u.degraded + u.down;
  return total > 0 ? [(u.up / total) * 100, (u.degraded / total) * 100, (u.down / total) * 100] : null;
}

/** With a chosen history length, the days without data are said in words: the shares cover only the days with data. */
function uptime(s: Shares | null, noData: number | undefined, days: number | null): HTMLElement {
  const gap = days && noData ? el("span", { class: "cn-uptime-gap" }, `No data: ${noData} ${noData === 1 ? "day" : "days"}`) : null;
  if (!s) {
    const dash = el("span", { class: "cn-is-quiet", "aria-label": days ? "No uptime figure" : "No uptime yet" }, "–");
    return gap ? el("span", { class: "cn-uptime" }, dash, gap) : dash;
  }
  const split = el("span", { class: "cn-split", role: "img", "aria-label": sharesLabel(s), title: sharesLabel(s) });
  (["up", "degraded", "down"] as const).forEach((k, i) => {
    if (s[i] > 0) {
      const part = el("i", { class: `cn-split-${k}` });
      part.style.flex = `${s[i]} 1 0`;
      split.append(part);
    }
  });
  return el("span", { class: "cn-uptime" }, pct(s[0]), split, gap);
}

const WORD = { up: "Up", degraded: "Degraded", down: "Down" } as const;
const rank = (m: PublicMonitor) => (m.state === "down" ? 0 : m.state === "degraded" ? 1 : 2);

function headline(list: PublicMonitor[]): { mood: Mood; title: string; lead: string } {
  const down = list.filter((m) => m.state === "down");
  const slow = list.filter((m) => m.state === "degraded");
  if (down.length) return { mood: "down", title: `${isAre(down.length)} down`, lead: down.length === 1 ? `${down[0].name} is not working.` : `${down.length} services are not working.` };
  if (slow.length) return { mood: "degraded", title: `${isAre(slow.length)} degraded`, lead: slow.length === 1 ? `${slow[0].name} is working, but with a problem.` : `${slow.length} services are working, but with a problem.` };
  if (!list.length) return { mood: "nodata", title: "No services", lead: "Nothing is listed on this page yet." };
  return { mood: "healthy", title: "All up", lead: list.some((m) => m.state === null) ? "Every service with data is answering." : "Every service is answering." };
}

const root = document.getElementById("status")!;
const brand = document.getElementById("brand")!;

function sideLine(text: string, warn = false): HTMLElement {
  return el("p", { class: `cn-data ${warn ? "cn-is-down" : "cn-soft"}` }, text);
}

function hero(mood: Mood, title: string, lead: string, side: HTMLElement[], named: string | undefined, label?: string): HTMLElement {
  return el(
    "section",
    { class: "cn-hero" },
    el("div", { class: "cn-hero-bird" }, bird(mood, false, label)),
    el("div", { class: "cn-hero-text" }, el(named ? "h2" : "h1", { class: "cn-headline" }, title), el("p", { class: "cn-lead" }, lead)),
    el("div", { class: "cn-hero-side" }, ...side),
  );
}

function table(list: PublicMonitor[], stale: boolean, days: number | null): HTMLElement {
  const body = el("tbody");
  for (const m of [...list].sort((a, b) => rank(a) - rank(b))) {
    const bad = m.state === "down" || m.state === "degraded";
    const notes = [m.message, ...(m.checks ?? []).filter((c) => c.state !== "up").map((c) => `${c.name}: ${c.message || WORD[c.state].toLowerCase()}`)].filter(Boolean).join(" · ");
    const name = el("span", { class: "cn-name" }, m.name, notes && bad ? el("span", { class: "cn-tile-now" }, notes) : null);
    body.append(
      el(
        "tr",
        { class: "cn-row cn-row-monitor" },
        el("th", { scope: "row" }, el("span", { class: "cn-monitor" }, bad ? bird(m.state === "down" ? "down" : "degraded", true, false) : null, name)),
        el("td", { class: "cn-num cn-col-uptime" }, uptime(publicShares(m.uptime), m.no_data_days, days)),
        el("td", { class: `cn-num cn-col-now${bad ? ` cn-is-${m.state}` : m.state === null ? " cn-is-quiet" : ""}` }, m.state ? WORD[m.state] : "No data"),
      ),
    );
  }
  const head = el(
    "thead",
    {},
    el("tr", {}, el("th", { scope: "col" }, "Service"), el("th", { scope: "col", class: "cn-num cn-w-uptime" }, "Uptime"), el("th", { scope: "col", class: "cn-num cn-w-now" }, "Now")),
  );
  return el("section", { class: `cn-table-card cn-table-card-top${stale ? " cn-is-stale" : ""}`, "aria-label": "Services" }, el("table", { class: "cn-table cn-table-rows" }, head, body));
}

/** The level is said in words, not by the border colour alone. The text is set as text, never as HTML. */
function announcement(n: ReadAnswer["notice"]): HTMLElement[] {
  if (!n) return [];
  const problem = n.level === "problem";
  return [
    el(
      "section",
      { class: `cn-notice cn-announcement${problem ? " cn-is-down" : ""}`, "aria-label": "Announcement" },
      el("p", {}, el("strong", {}, problem ? "Problem" : "Notice"), el("span", { dir: "auto" }, n.text)),
    ),
  ];
}

const period = (days: number | null) => (days ? [sideLine(`Uptime over the last ${days} days`)] : []);

/** `title` is the owner's name for the page, set as text: then it is the page's heading, and the state comes under it. */
function show(nodes: HTMLElement[], title?: string): void {
  document.title = title ?? "Status";
  // The small bird in the header stays green on the public page; the large bird carries the state.
  brand.replaceChildren(bird("healthy", true, false), title ? el("h1", { dir: "auto" }, title) : "Status");
  root.replaceChildren(...nodes);
  root.setAttribute("aria-busy", "false");
}

function render(view: PublicPageView): void {
  if (view.kind === "no-status") {
    show([hero("nodata", "No status", "This Canary does not publish a status page.", [], undefined, "Grey outline of a canary: no status")]);
    return;
  }
  if (view.kind === "failed") {
    const last = view.last;
    show([
      hero("nodata", "No status", "The status could not be loaded. This page tries again every minute.", last ? [sideLine(`Last update ${clock(last.updatedAt)}`), ...period(last.historyDays)] : [], last?.title, "Grey outline of a canary: no status"),
      ...announcement(last?.notice),
      ...(last?.monitors.length ? [table(last.monitors, true, last.historyDays)] : []),
    ], last?.title);
    return;
  }
  const { answer, outOfDate } = view;
  const h = headline(answer.monitors);
  const side = [
    sideLine(`Updated ${clock(answer.updatedAt)}`),
    outOfDate
      ? sideLine(`Out of date: it should refresh every ${every(answer.refreshSeconds)}`, true)
      : sideLine(`Refreshes every ${every(answer.refreshSeconds)}`),
    ...period(answer.historyDays),
  ];
  show([hero(h.mood, h.title, h.lead, side, answer.title), ...announcement(answer.notice), ...(answer.monitors.length ? [table(answer.monitors, outOfDate, answer.historyDays)] : [])], answer.title);
}

applyTheme();
startPublicPage({
  fetch: (input, init) => fetch(input, init),
  show: render,
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
  mono: () => performance.now(),
  doc: document,
});
