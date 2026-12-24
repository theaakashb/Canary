// The public status page. It shows only what GET /api/status returns: names,
// states, the three shares and, at the details level, messages and sub-check
// names. Every name and message is set as text, never as HTML.

import "../styles/canary.css";
import { BIRD_LABELS, draw, type Mood } from "../lib/bird.ts";
import { clock, every, isAre, pct, sharesLabel, type Shares } from "../lib/format.ts";
import { applyTheme } from "../lib/prefs.ts";
import { loadPublicStatus, publicAnswerTooOld } from "../lib/public-status.ts";
import type { ApiShares, PublicMonitor } from "../lib/types.ts";
import { refreshSecondsOf, type PublicRefreshSeconds } from "../../public-refresh.ts";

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

function uptime(s: Shares | null): HTMLElement {
  if (!s) return el("span", { class: "cn-is-quiet", "aria-label": "No uptime yet" }, "–");
  const split = el("span", { class: "cn-split", role: "img", "aria-label": sharesLabel(s), title: sharesLabel(s) });
  (["up", "degraded", "down"] as const).forEach((k, i) => {
    if (s[i] > 0) {
      const part = el("i", { class: `cn-split-${k}` });
      part.style.flex = `${s[i]} 1 0`;
      split.append(part);
    }
  });
  return el("span", { class: "cn-uptime" }, pct(s[0]), split);
}

const WORD = { up: "Up", degraded: "Degraded", down: "Down" } as const;
const rank = (m: PublicMonitor) => (m.state === "down" ? 0 : m.state === "degraded" ? 1 : 2);

function headline(list: PublicMonitor[]): { mood: Mood; title: string; lead: string } {
  const down = list.filter((m) => m.state === "down");
  const slow = list.filter((m) => m.state === "degraded");
  if (down.length) return { mood: "down", title: `${isAre(down.length)} down`, lead: down.length === 1 ? `${down[0].name} is not working.` : `${down.length} services are not working.` };
  if (slow.length) return { mood: "degraded", title: `${isAre(slow.length)} slow`, lead: slow.length === 1 ? `${slow[0].name} is answering slowly.` : `${slow.length} services are answering slowly.` };
  if (!list.length) return { mood: "nodata", title: "No services", lead: "Nothing is listed on this page yet." };
  return { mood: "healthy", title: "All up", lead: list.some((m) => m.state === null) ? "Every service with data is answering." : "Every service is answering." };
}

const root = document.getElementById("status")!;
const brand = document.getElementById("brand")!;
let last: { monitors: PublicMonitor[]; updatedAt: number; refreshSeconds: PublicRefreshSeconds } | undefined;

function sideLine(text: string, warn = false): HTMLElement {
  return el("p", { class: `cn-data ${warn ? "cn-is-down" : "cn-soft"}` }, text);
}

function hero(mood: Mood, title: string, lead: string, side: HTMLElement[], label?: string): HTMLElement {
  return el(
    "section",
    { class: "cn-hero" },
    el("div", { class: "cn-hero-bird" }, bird(mood, false, label)),
    el("div", { class: "cn-hero-text" }, el("h1", { class: "cn-headline" }, title), el("p", { class: "cn-lead" }, lead)),
    el("div", { class: "cn-hero-side" }, ...side),
  );
}

function table(list: PublicMonitor[], stale: boolean): HTMLElement {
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
        el("td", { class: "cn-num cn-col-uptime" }, uptime(publicShares(m.uptime))),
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

function show(nodes: HTMLElement[]): void {
  // The small bird in the header stays green on the public page; the large bird carries the state.
  brand.replaceChildren(bird("healthy", true, false), "Status");
  root.replaceChildren(...nodes);
  root.setAttribute("aria-busy", "false");
}

let loadSeq = 0;
let refreshSeconds: PublicRefreshSeconds = 60;
let timer: ReturnType<typeof setTimeout> | undefined;

// The one timer: ask again after the refresh setting of the last answer, while the page is visible.
function schedule(): void {
  clearTimeout(timer);
  timer = undefined;
  if (!document.hidden) timer = setTimeout(() => void load().finally(schedule), refreshSeconds * 1000);
}

async function load(): Promise<void> {
  // A newer load replaces an older one: a slow answer that arrives later is ignored.
  const mine = ++loadSeq;
  try {
    const result = await loadPublicStatus((input, init) => fetch(input, init));
    if (mine !== loadSeq) return;
    if (result.kind === "no-status") {
      last = undefined;
      show([hero("nodata", "No status", "This Canary does not publish a status page.", [], "Grey outline of a canary: no status")]);
      return;
    }
    const body = result.body;
    const refresh = refreshSecondsOf(body.refresh_seconds);
    // Measured on the server's clock when it sent one, so a device clock that is off does not change the age.
    const serverNow = result.serverDate ?? Date.now();
    const skew = serverNow - Date.now();
    const updatedAt = typeof body.updated_at === "number" && Number.isFinite(body.updated_at) ? body.updated_at - skew : Date.now();
    last = { monitors: Array.isArray(body.monitors) ? body.monitors : [], updatedAt, refreshSeconds: refresh };
    refreshSeconds = refresh;
    const stale = publicAnswerTooOld(updatedAt, Date.now(), refresh);
    const h = headline(last.monitors);
    const side = [
      sideLine(`Updated ${clock(updatedAt)}`),
      stale ? sideLine(`Out of date: it should refresh every ${every(refresh)}`, true) : sideLine(`Refreshes every ${every(refresh)}`),
    ];
    show([hero(h.mood, h.title, h.lead, side), ...(last.monitors.length ? [table(last.monitors, stale)] : [])]);
  } catch {
    if (mine !== loadSeq) return;
    const lead = `The status could not be loaded. This page tries again every ${every(refreshSeconds)}.`;
    show([
      hero("nodata", "No status", lead, last ? [sideLine(`Last update ${clock(last.updatedAt)}`)] : [], "Grey outline of a canary: no status"),
      ...(last?.monitors.length ? [table(last.monitors, true)] : []),
    ]);
  }
}

applyTheme();
void load().finally(schedule);
document.addEventListener("visibilitychange", () => {
  clearTimeout(timer);
  timer = undefined;
  if (!document.hidden) void load().finally(schedule);
});
