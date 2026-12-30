// The page's logic that can be wrong: shares, durations, limits, routing,
// form problems, states and the sentences at the top of the page.

// Time zone arithmetic is tested against UTC, so results do not depend on the machine.
process.env.TZ = "UTC";
import assert from "node:assert/strict";
import { test } from "node:test";
import { draw, hopFrames, PERCHES } from "../src/client/lib/bird.ts";
import { copyContainerFor, copyText } from "../src/client/lib/copy.ts";
import {
  LENGTH_UNITS,
  buildWindowBody,
  describePlan,
  describeStatus,
  emptyWindowForm,
  nextOccurrence,
  rangePhrase,
  resolveLocal,
  startPhrase,
  timeZoneChoices,
  windowFormFrom,
  windowProblem,
  zoneOffset,
  sameZone,
  zoneName,
  windowSavePlan,
  saveWindowRequest,
  changeWindowForm,
  nextBoundary,
  nextRefreshDelay,
  planWindowSave,
  rebaseWindowForm,
  autoReadFailure,
  type WindowForm,
  lengthPhrase,
} from "../src/client/lib/maintenance.ts";
import { AppController } from "../src/client/lib/app-state.ts";
import {
  badgeUrl,
  createHistoryReader,
  historyBarHeight,
  historyBars,
  historyKeyScroll,
  historyReadPending,
  historySummary,
  historyView,
  historyWordsState,
  newestChangeKey,
  nextHistoryRead,
  showsBadge,
  type HistoryKey,
} from "../src/client/lib/history.ts";
import { ApiError, api, saveFailure, serverNow, serverSkew } from "../src/client/lib/api.ts";
import { loadPublicStatus, readPublicAnswer, startPublicPage, type PublicPageView } from "../src/client/lib/public-status.ts";
import { BULK_REMIND_OPTIONS, bulkRemind, wellFormed } from "../src/client/lib/form.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  INITIAL_MODEL,
  INITIAL_SESSION,
  actionExpired,
  answerAccepted,
  applySessionState,
  signOutWith,
  adminDisabled,
  dialogCancelled,
  dialogSignedIn,
  isStaleAnswer,
  nextEpoch,
  refreshSucceeded,
  refreshUnauthorized,
  signedOut,
} from "../src/client/lib/session.ts";
import { shortBudgetRate } from "../src/budget.ts";
import { apiProblem, buildBody, emptyForm, formFrom, isPrivateHost, pauseSeconds, saveProblem, toAmount, toMsAmount, addressProblem, PUSH_UNITS, TIMEOUT_UNITS } from "../src/client/lib/form.ts";
import { ago, duration, every, failureText, meanShares, meter, ms as msText, names, NBSP, pct, sentence, thousands, when } from "../src/client/lib/format.ts";
import { badSince, bars, barsLabel, certificateNote, changeText, dayDots, dayDotsLabel, detail, hero, kindOf, linkable, listing, matches, mergeDots, stateLine, tally, toShares } from "../src/client/lib/monitor.ts";
import { href, onUnauthorized, parseRoute } from "../src/client/lib/route.ts";
import type { ApiCheck, ApiInstallation, ApiMonitor, ApiResult } from "../src/client/lib/types.ts";

const NOW = new Date(2026, 11, 23, 10, 13, 0).getTime();
const MIN = 60_000;

function monitor(extra: Partial<ApiMonitor> = {}): ApiMonitor {
  return {
    id: "m1",
    name: "API - Example",
    type: "pull",
    interval_seconds: 60,
    grace_seconds: 0,
    url: "https://api.example.com/health",
    method: "GET",
    expected_status: null,
    timeout_ms: 8000,
    latency_threshold_ms: 800,
    follow_redirects: false,
    ignore_tls: false,
    push_token: null,
    notify_type: "webhook",
    notify_webhook_url_set: true,
    notify_telegram_bot_token_set: false,
    notify_telegram_chat_id: null,
    notify_telegram_thread_id: null,
    notify_telegram_silent: false,
    paused: false,
    paused_until: null,
    push_limit_per_hour: 120,
    state: "up",
    own_state: "up",
    own_message: null,
    own_at: NOW - MIN,
    subchecks: [],
    results: [],
    deadline_at: null,
    created_at: NOW - 1000 * MIN,
    rev: "r1",
    alert_failure: null,
    ...extra,
  };
}

function results(statuses: string, latency = 100, end = NOW): ApiResult[] {
  return [...statuses].map((c, i) => ({
    at: end - (statuses.length - 1 - i) * MIN,
    status: c === "u" ? "up" : c === "s" ? "degraded" : "down",
    message: c === "d" ? "HTTP 503" : "",
    latency_ms: latency,
  }));
}

const CLOUDFLARE: ApiInstallation = {
  platform: "cloudflare",
  min_interval_seconds: 60,
  max_timeout_ms: 8000,
  max_push_limit_per_hour: 120,
  unverified_certificates: false,
};

test("shares: two decimals, 100% and 0% only when exact, tiny shares stay visible", () => {
  assert.equal(pct(100), "100%");
  assert.equal(pct(0), "0%");
  assert.equal(pct(99.934), "99.93%");
  assert.equal(pct(99.999), "99.99%");
  assert.equal(pct(0.001), "0.01%");
  assert.equal(pct(50), "50.00%");
  assert.equal(pct(Number.NaN), "0%");
  assert.deepEqual(meanShares([[100, 0, 0], null, [98, 1, 1]]), [99, 0.5, 0.5]);
  assert.equal(meanShares([null, undefined]), null);
  assert.deepEqual(toShares({ up: 0.999, degraded: 0.0007, down: 0.0003 })?.map((x) => Math.round(x * 100) / 100), [99.9, 0.07, 0.03]);
  assert.equal(toShares(null), null);
});

test("numbers, durations and times in Canary's words", () => {
  assert.equal(thousands(1840), "1,840");
  assert.equal(thousands(1234567), "1,234,567");
  assert.equal(thousands(12.5), "12.5");
  // A number and its unit never break apart: they are joined by a non-breaking space.
  assert.equal(msText(1840), `1,840${NBSP}ms`);
  assert.equal(duration(40_000), `40${NBSP}s`);
  assert.equal(duration(12 * MIN), `12${NBSP}min`);
  assert.equal(duration(65 * MIN), `1${NBSP}h 5${NBSP}min`);
  assert.equal(duration(120 * MIN), `2${NBSP}h`);
  assert.equal(duration(51 * 60 * MIN), `2${NBSP}d 3${NBSP}h`);
  assert.equal(duration(-5), `0${NBSP}s`);
  assert.equal(every(60), "minute");
  assert.equal(every(900), `15${NBSP}minutes`);
  assert.equal(every(86_400), "day");
  assert.equal(every(90), `90${NBSP}seconds`);
  assert.equal(ago(NOW - 40_000, NOW), "40 seconds ago");
  assert.equal(ago(NOW - 2000, NOW), "just now");
  assert.equal(ago(NOW - MIN, NOW), "1 minute ago");
  assert.equal(when(NOW - 13 * MIN, NOW), "today 10:00");
  assert.equal(when(new Date(2026, 11, 11, 4, 12).getTime(), NOW), "11 Dec 04:12");
  assert.equal(when(new Date(2025, 0, 2, 4, 12).getTime(), NOW), "2 Jan 2025 04:12");
  assert.equal(names(["A", "B", "C"]), "A, B and C");
  assert.equal(names(["A", "B", "C", "D", "E"]), "A, B and 3 others");
  assert.equal(sentence("HTTP 400"), "HTTP 400.");
  assert.equal(sentence("Done."), "Done.");
  const failed = (alerts: number) => failureText({ at: 0, alerts, error: "webhook answered HTTP 500" }, 60_000);
  assert.equal(failed(0).lead, "Reminder failed.");
  assert.ok(!/not sent|next reminder/.test(failed(0).text));
  assert.equal(failed(2).lead, "Alert failed.");
  assert.match(failed(2).text, /2 alerts were not sent\.$/);
  const mailed = failureText({ at: 0, alerts: 1, error: "webhook answered HTTP 500", emailed: 1 }, 60_000);
  assert.equal(mailed.lead, "Alert failed.");
  assert.match(mailed.text, /^Webhook answered HTTP 500\.|^webhook answered HTTP 500\./);
  assert.match(mailed.text, /\. 1 alert was sent by fallback email\.$/);
  const some = (emailed: number, alerts: number) => failureText({ at: 0, alerts, error: "x", emailed }, 60_000).text;
  assert.match(some(2, 2), /\. 2 alerts were sent by fallback email\.$/);
  assert.match(some(1, 2), /\. 1 of 2 alerts was sent by fallback email\.$/);
  assert.match(some(2, 3), /\. 2 of 3 alerts were sent by fallback email\.$/);
});

test("limits: a meter says how much is used and never fills past its end", () => {
  assert.deepEqual(meter(14, 40), { text: "14 of 40", share: 0.35, over: false });
  assert.deepEqual(meter(12.5, 40), { text: "12.5 of 40", share: 0.3125, over: false });
  assert.deepEqual(meter(41, 40), { text: "41 of 40", share: 1, over: true });
});

test("a monitor has exactly one state", () => {
  assert.equal(kindOf(monitor()), "up");
  assert.equal(kindOf(monitor({ state: null })), "nodata");
  assert.equal(kindOf(monitor({ paused: true, state: "down" })), "paused");
  assert.equal(kindOf(monitor({ paused: true, pause_reason: "maintenance" })), "maintenance");
  assert.equal(kindOf(monitor({ paused: true, pause_reason: "manual", maintenance: { id: "w", name: "Move", ends_at: NOW } })), "paused");
  assert.equal(kindOf(monitor({ paused: true, maintenance: { id: "w", name: "Move", ends_at: NOW } })), "maintenance");
});

test("the detail after the state word comes only from Canary's data", () => {
  const slow = monitor({ state: "degraded", results: [...results("uuuuu", 63), { at: NOW, status: "degraded", message: "", latency_ms: 1840 }] });
  assert.equal(stateLine(slow, NOW), `Degraded · 1,840${NBSP}ms`);
  const down = monitor({ state: "down", results: results("uuuudd") });
  assert.equal(stateLine(down, NOW), `Down · 1${NBSP}min`);
  // A run of failures that fills all 60 results began earlier: no length is shown.
  assert.equal(stateLine(monitor({ state: "down", results: results("d".repeat(60)) }), NOW), "Down");
  // A change from the server wins when it is the newest evidence: results 15 min old, change 12 min old.
  const older = monitor({ state: "down", results: results("uuuudd", 100, NOW - 15 * MIN) });
  assert.equal(detail(older, "down", NOW, [{ at: NOW - 12 * MIN, from: "up", to: "down", message: null, since_change_ms: null }]), `12${NBSP}min`);
  // A missed push: down since its deadline.
  const missed = monitor({ type: "push", state: "down", interval_seconds: 60, grace_seconds: 30, results: results("u", null as unknown as number, NOW - 13 * MIN) });
  assert.equal(badSince(missed, "down", undefined, NOW), NOW - 13 * MIN + 90_000);
  assert.equal(stateLine(missed, NOW), `Down · 11${NBSP}min`);
  assert.equal(stateLine(monitor({ paused: true, paused_until: NOW + 48 * MIN }), NOW), `Paused · 48${NBSP}min left`);
  assert.equal(stateLine(monitor({ paused: true }), NOW), "Paused");
  const until3 = new Date(2026, 11, 23, 23, 0).getTime();
  assert.equal(stateLine(monitor({ paused: true, pause_reason: "maintenance", maintenance: { id: "w", name: "Move", ends_at: until3 } }), NOW), "Maintenance · until 23:00");
  assert.equal(stateLine(monitor({ state: null }), NOW), "No data");
  const expired = monitor({ type: "push", state: "degraded", subchecks: [{ name: "disk", state: "degraded", message: "expired", updated_at: NOW, ttl_seconds: 60, expires_at: NOW }] });
  assert.equal(stateLine(expired, NOW), "Degraded · disk expired");
});

test("the list: pinned problems, groups by name, ungrouped after them, and search", () => {
  const list = [
    monitor({ id: "a", name: "b-site", group: "Websites" }),
    monitor({ id: "b", name: "A-site", group: "websites2" }),
    monitor({ id: "c", name: "Slow", group: "Websites", state: "degraded" }),
    monitor({ id: "d", name: "Dead", group: null, state: "down" }),
    monitor({ id: "e", name: "Quiet", group: null, paused: true }),
  ];
  const l = listing(list);
  // Down comes before degraded among the pinned rows, whatever the names.
  assert.deepEqual(l.pinned.map((m) => m.id), ["d", "c"]);
  const named = listing([monitor({ id: "a", name: "A slow", state: "degraded" }), monitor({ id: "z", name: "Z dead", state: "down" })]);
  assert.deepEqual(named.pinned.map((m) => m.id), ["z", "a"]);
  assert.deepEqual(l.groups.map((g) => g.name), ["Websites", "websites2"]);
  assert.deepEqual(l.groups[0].monitors.map((m) => m.id), ["a", "c"]);
  assert.deepEqual(l.loose.map((m) => m.id), ["d", "e"]);
  assert.deepEqual(tally(l.groups[0].monitors), { text: "1 of 2 up", worst: "degraded" });
  assert.deepEqual(tally(l.groups[1].monitors), { text: "1 up", worst: undefined });
  assert.ok(matches(list[0], "B-SI"));
  assert.ok(matches(list[4], "paused"));
  assert.ok(!matches(list[4], "pause"));
  assert.ok(matches(list[3], " down "));
});

test("thirty-day dots: rings for downtime, dashes for days without data, and both in words", () => {
  const days = Array.from({ length: 30 }, (_, i) => (i === 3 || i === 29 ? { up_ms: 1, degraded_ms: 0, down_ms: 5 } : i === 4 || i === 10 ? null : { up_ms: 10, degraded_ms: 2, down_ms: 0 }));
  // Down right now: today is the larger filled dot; the earlier ring stays.
  const bad = dayDots(days, "down");
  assert.deepEqual(bad, { rings: [3], nodata: [4, 10], today: "down" });
  assert.equal(dayDotsLabel(bad), "Down on 1 earlier day, no data on 2 days, down today");
  // Up now, but down earlier today: today gets the same ring as a past day with downtime.
  const up = dayDots(days, "up");
  assert.deepEqual(up, { rings: [3, 29], nodata: [4, 10] });
  assert.equal(dayDotsLabel(up), "Down on 1 earlier day, no data on 2 days, down earlier today");
  assert.equal(dayDotsLabel({ rings: [], nodata: [1, 2, 3] }), "No data on 3 days");
  assert.equal(dayDotsLabel({ rings: [], nodata: [] }), "No earlier downtime");
  // A shorter list still ends at today.
  assert.deepEqual(dayDots([null, { up_ms: 1, degraded_ms: 0, down_ms: 2 }, { up_ms: 1, degraded_ms: 0, down_ms: 0 }], "up"), { rings: [28], nodata: [27] });
  assert.deepEqual(mergeDots([{ rings: [3, 5], nodata: [1, 2] }, { rings: [5, 1], nodata: [2, 3], today: "degraded" }]), { rings: [1, 3, 5], nodata: [2], today: "degraded" });
});

test("down time uses the newest evidence, so a stale list of changes cannot stretch it", () => {
  // Down 8 h ago in the changes loaded when the page opened, but the results show a fresh failure 2 min ago.
  const m = monitor({ state: "down", results: results("uuuudd", 100, NOW) });
  const stale = [{ at: NOW - 8 * 60 * MIN, from: "up" as const, to: "down" as const, message: null, since_change_ms: null }];
  assert.equal(badSince(m, "down", stale), NOW - MIN);
  assert.equal(stateLine(m, NOW, stale), `Down · 1${NBSP}min`);
  // A fresh change with results that fill all 60 checks still gives the change's time.
  const full = monitor({ state: "down", results: results("d".repeat(60), 100, NOW) });
  const fresh = [{ at: NOW - 2 * MIN, from: "up" as const, to: "down" as const, message: null, since_change_ms: null }];
  assert.equal(badSince(full, "down", fresh), NOW - 2 * MIN);
});

test("the top of the page names the worst state, and the rest are counted", () => {
  const up = monitor();
  assert.deepEqual(hero([up, monitor({ id: "p", paused: true }), monitor({ id: "n", state: null }), monitor({ id: "m", paused: true, pause_reason: "maintenance" })], NOW), {
    mood: "healthy",
    title: "Still singing",
    lead: "1 of 4 are up. 1 paused, 1 in maintenance, 1 has no data yet.",
    down: [],
  });
  const lost = monitor({ id: "n", state: null, own_state: null, own_message: "Home can't be reached right now" });
  assert.equal(hero([up, lost], NOW).lead, "1 of 2 are up. 1 has no data right now.");
  const never = monitor({ id: "n", state: null, own_state: null, own_at: null });
  assert.equal(hero([up, never], NOW).lead, "1 of 2 are up. 1 has no data yet.");
  assert.equal(hero([up, monitor({ id: "b" })], NOW).lead, "All 2 are up.");
  const slow = monitor({ id: "s", name: "API", state: "degraded", results: [...results("uuuuu", 63), { at: NOW, status: "degraded", message: "", latency_ms: 1840 }] });
  assert.deepEqual(hero([up, slow], NOW).title, "1 is slow");
  assert.equal(hero([up, slow], NOW).lead, `API is taking 1,840${NBSP}ms. It usually takes 63${NBSP}ms.`);
  const downs = ["One", "Two", "Three"].map((name, i) => monitor({ id: `w${i}`, name, group: "Watchdogs", state: "down" }));
  const h = hero([up, slow, ...downs], NOW);
  assert.equal(h.mood, "down");
  assert.equal(h.title, "3 are down");
  assert.equal(h.lead, "All 3 are in Watchdogs. 1 is slow as well.");
  assert.equal(h.down.length, 3);
  assert.equal(hero([monitor({ name: "Solo", state: "down", results: results("udd") })], NOW).lead, `Solo has been down for 1${NBSP}min.`);
});

test("a certificate that ends soon is not called slow", () => {
  const degraded = (message: string, more = {}) =>
    monitor({ id: "c", name: "Shop", state: "degraded", results: [...results("uuuuu", 63), { at: NOW, status: "degraded", message, latency_ms: 70 }], ...more });
  const soon = degraded("HTTP 200, certificate expires in 9 days");
  assert.equal(stateLine(soon, NOW), "Degraded · certificate");
  assert.deepEqual([hero([soon], NOW).title, hero([soon], NOW).lead], ["1 is degraded", "Shop: the certificate expires in 9 days."]);
  assert.equal(barsLabel(soon), "Last 60 checks. The last check was degraded.");
  const both = degraded("HTTP 200 in 70 ms, over 50 ms, certificate expires in 9 days");
  assert.equal(stateLine(both, NOW), `Degraded · 70${NBSP}ms`);
  assert.equal(certificateNote(both), "certificate expires in 9 days");
  assert.equal(hero([both], NOW).title, "1 is slow");
  assert.equal(certificateNote(degraded("backup, certificate expires in 9 days", { type: "push" })), undefined);
});

test("check bars: sixty, oldest first, stubs where there was no check, and said in words", () => {
  const m = monitor({ results: results("uuud", 100) });
  const b = bars(m);
  assert.equal(b.length, 60);
  assert.equal(b[0].kind, "none");
  assert.equal(b[59].kind, "down");
  assert.equal(b[56].height, 100);
  assert.equal(barsLabel(m), "Last 60 checks. The last check failed.");
  assert.equal(barsLabel(monitor({ results: results("uduu") })), "Last 60 checks. 1 of the last 4 checks failed.");
  assert.equal(barsLabel(monitor({ results: [] })), "Last 60 checks. No checks yet.");
  assert.equal(barsLabel(monitor({ type: "push", results: results("uss") })), "Last 60 checks. The last 2 pushes were slow.");
});

test("changes are written in Canary's own words", () => {
  const changes = [
    { at: 3, from: "down" as const, to: "up" as const, message: null, since_change_ms: 65 * MIN },
    { at: 2, from: "degraded" as const, to: "down" as const, message: "HTTP 503", since_change_ms: null },
    { at: 1, from: "up" as const, to: "degraded" as const, message: null, since_change_ms: null },
  ];
  assert.equal(changeText(changes, 0), `Recovered, 1${NBSP}h 5${NBSP}min after it became degraded`);
  assert.equal(changeText(changes, 1), "Went down: HTTP 503");
  assert.equal(changeText(changes, 2), "Became degraded");
  assert.equal(changeText([{ at: 1, from: "down", to: "up", message: null, since_change_ms: 40_000 }], 0), `Recovered, 40${NBSP}s after it went down`);
  assert.equal(changeText([{ at: 1, from: "down", to: "up", message: null, since_change_ms: null }], 0), "Recovered");
  assert.equal(changeText([{ at: 1, from: null, to: "up", message: null, since_change_ms: null }], 0), "First result: up");
});

test("only http and https addresses become links", () => {
  assert.ok(linkable("https://example.com/"));
  assert.ok(linkable("http://example.com/"));
  assert.ok(!linkable("javascript:alert(1)"));
  assert.ok(!linkable("data:text/html,x"));
  assert.ok(!linkable("not a url"));
  assert.ok(!linkable(null));
});

test("routes: each screen has an address, and odd ones are not found", () => {
  assert.deepEqual(parseRoute("/"), { page: "monitors" });
  assert.deepEqual(parseRoute("/monitors/abc-123"), { page: "monitors", open: "abc-123" });
  assert.deepEqual(parseRoute("/monitors/abc-123/edit"), { page: "edit", id: "abc-123" });
  assert.deepEqual(parseRoute("/add", "?type=push"), { page: "add", kind: "push" });
  assert.deepEqual(parseRoute("/add"), { page: "add", kind: "pull" });
  assert.deepEqual(parseRoute("/alerts/"), { page: "alerts" });
  assert.deepEqual(parseRoute("/settings"), { page: "settings" });
  assert.deepEqual(parseRoute("/monitors/%3Cscript%3E"), { page: "missing" });
  assert.deepEqual(parseRoute("/monitors/%E0%A4%A"), { page: "missing" });
  assert.deepEqual(parseRoute("/maintenance"), { page: "maintenance" });
  assert.deepEqual(parseRoute("/maintenance/new"), { page: "maintenance-new" });
  assert.deepEqual(parseRoute("/maintenance/w-1/edit"), { page: "maintenance-edit", id: "w-1" });
  assert.deepEqual(parseRoute("/maintenance/%3Cx%3E/edit"), { page: "missing" });
  for (const r of [{ page: "monitors", open: "abc" }, { page: "edit", id: "abc" }, { page: "add", kind: "push" }, { page: "alerts" }, { page: "maintenance" }, { page: "maintenance-new" }, { page: "maintenance-edit", id: "w1" }] as const) {
    const url = new URL(href(r), "https://canary.example");
    assert.deepEqual(parseRoute(url.pathname, url.search), r);
  }
});

test("amounts with units", () => {
  assert.deepEqual(toAmount(3600, ["seconds", "minutes", "hours"]), { n: "1", unit: "hours" });
  assert.deepEqual(toAmount(90, ["seconds", "minutes", "hours"]), { n: "90", unit: "seconds" });
  assert.deepEqual(toAmount(0.8, ["milliseconds", "seconds"]), { n: "800", unit: "milliseconds" });
  assert.deepEqual(toAmount(0, ["seconds", "minutes"]), { n: "0", unit: "seconds" });
  // Push intervals offer seconds, so a 10 s or 90 s monitor shows as stored.
  assert.deepEqual(toAmount(10, PUSH_UNITS), { n: "10", unit: "seconds" });
  assert.deepEqual(toAmount(90, PUSH_UNITS), { n: "90", unit: "seconds" });
  // Timeouts and latency thresholds show whole seconds as seconds and anything else in milliseconds.
  assert.deepEqual(toMsAmount(8000), { n: "8", unit: "seconds" });
  assert.deepEqual(toMsAmount(2500), { n: "2500", unit: "milliseconds" });
  assert.deepEqual(toMsAmount(500), { n: "500", unit: "milliseconds" });
  assert.deepEqual(TIMEOUT_UNITS, ["milliseconds", "seconds"]);
});

test("form problems say what is wrong and what to do", () => {
  const v = { ...emptyForm("pull"), name: " ", url: "ftp://example.com", every: { n: "30", unit: "seconds" as const }, expected: "700", timeout: { n: "9", unit: "seconds" as const } };
  const r = buildBody(v, { installation: CLOUDFLARE, groups: true });
  assert.ok("problems" in r);
  assert.equal(r.problems.name, "Give the monitor a name.");
  assert.equal(r.problems.url, "Start the address with http:// or https://.");
  assert.equal(r.problems.every, "Check every 1 minute or more here.");
  assert.match(r.problems.expected!, /100 to 599/);
  assert.equal(r.problems.timeout, "Give up after 1 to 8 seconds here.");
  assert.equal(addressProblem("https://user:pw@example.com/"), "Take the user name and password out of the address.");
  assert.match(addressProblem("http://192.168.1.20/health", "cloudflare")!, /private network/);
  assert.equal(addressProblem("http://192.168.1.20/health", "node"), undefined);
  const tg = buildBody({ ...emptyForm("push"), name: "Job", channel: "telegram", bot: "nope", thread: "x" }, { groups: false });
  assert.ok("problems" in tg);
  assert.match(tg.problems.bot!, /digits, a colon/);
  assert.match(tg.problems.chat!, /chat ID/);
  assert.match(tg.problems.thread!, /number/);
  const hook = buildBody({ ...emptyForm("push"), name: "Job", channel: "webhook" }, { groups: false });
  assert.ok("problems" in hook && hook.problems.hook);
  const token = buildBody({ ...emptyForm("push"), name: "Job", token: "short" }, { groups: false });
  assert.ok("problems" in token && token.problems.token);
});

test("a new monitor sends a full body", () => {
  const add = buildBody({ ...emptyForm("pull"), name: " API ", group: "  Web   apps ", url: "https://api.example.com/", slow: { n: "1", unit: "seconds" } }, { installation: CLOUDFLARE, groups: true });
  assert.ok("body" in add);
  assert.deepEqual(add.body, {
    name: "API",
    group: "Web apps",
    type: "pull",
    url: "https://api.example.com/",
    interval_seconds: 60,
    latency_threshold_ms: 1000,
    method: "GET",
    expected_status: null,
    timeout_ms: 8000,
    follow_redirects: false,
    ignore_tls: false,
    keyword: null,
    notify_type: null,
  });
  // Without group support the field is not sent: an older server refuses unknown fields.
  const old = buildBody({ ...emptyForm("push"), name: "Job", token: "abcdefghij" }, { groups: false });
  assert.ok("body" in old);
  assert.equal("group" in old.body, false);
  assert.equal(old.body.push_token, "abcdefghij");
  assert.equal(old.body.grace_seconds, 60);
  // 64 emoji are 64 characters for the API, not 128.
  const emoji = buildBody({ ...emptyForm("pull"), name: "E", url: "https://example.com/", group: "😀".repeat(64) }, { groups: true });
  assert.ok("body" in emoji);
  const tooLong = buildBody({ ...emptyForm("pull"), name: "E", url: "https://example.com/", group: "😀".repeat(65) }, { groups: true });
  assert.ok("problems" in tooLong && tooLong.problems.group === "Use 64 characters or fewer.");
});

/** An edit form opened on `m`, then changed with `change`. */
function edit(m: ApiMonitor, change: (v: ReturnType<typeof formFrom>) => ReturnType<typeof formFrom>, inst: ApiInstallation | undefined = CLOUDFLARE, groups = true) {
  const initial = formFrom(m);
  return buildBody(change({ ...initial }), { existing: m, initial, installation: inst, groups });
}

test("an edit sends only the fields the person touched, compared with what the form opened with", () => {
  const existing = monitor({ notify_type: "telegram", notify_telegram_bot_token_set: true, notify_telegram_chat_id: "-100", group: "APIs" });
  const same = edit(existing, (v) => v);
  assert.ok("body" in same);
  assert.deepEqual(same.body, {});
  const renamed = edit(existing, (v) => ({ ...v, name: "API 2" }));
  assert.ok("body" in renamed);
  assert.deepEqual(renamed.body, { name: "API 2" });
  const reEvery = edit(existing, (v) => ({ ...v, every: { n: "5", unit: "minutes" } }));
  assert.ok("body" in reEvery);
  assert.deepEqual(reEvery.body, { interval_seconds: 300 });
  // Changing the unit without changing the value is not a change.
  const unitOnly = edit(existing, (v) => ({ ...v, every: { n: "60", unit: "seconds" } }));
  assert.ok("body" in unitOnly);
  assert.deepEqual(unitOnly.body, {});
  // The kind cannot change, so an edit never sends it.
  assert.equal("type" in renamed.body, false);

  // A form left open while someone else renamed the monitor: the name still shows the old value
  // and was not touched, so it is not sent; only the interval the person changed goes out.
  const refreshed = { ...existing, name: "Renamed elsewhere" };
  const initial = formFrom(existing);
  const body = buildBody({ ...initial, every: { n: "5", unit: "minutes" } }, { existing: refreshed, initial, installation: CLOUDFLARE, groups: true });
  assert.ok("body" in body);
  assert.deepEqual(body.body, { interval_seconds: 300 });
});

test("an edit shows every stored value exactly, so renaming does not round timing", () => {
  // A push monitor expected every 90 s: the form offers seconds and shows 90 seconds.
  const push = monitor({ type: "push", url: null, interval_seconds: 90, grace_seconds: 0, timeout_ms: 8000, latency_threshold_ms: null, push_token: "tok", notify_type: "webhook", notify_webhook_url_set: true });
  const pf = formFrom(push);
  assert.deepEqual(pf.pushEvery, { n: "90", unit: "seconds" });
  const pRename = edit(push, (v) => ({ ...v, name: "Renamed" }), { ...CLOUDFLARE, min_interval_seconds: 10 });
  assert.ok("body" in pRename);
  assert.deepEqual(pRename.body, { name: "Renamed" });
  // A 10 s push monitor (allowed on Docker) shows as 10 seconds and can be renamed.
  const fast = monitor({ ...push, interval_seconds: 10 });
  assert.deepEqual(formFrom(fast).pushEvery, { n: "10", unit: "seconds" });
  const fRename = edit(fast, (v) => ({ ...v, name: "Fast" }), { ...CLOUDFLARE, min_interval_seconds: 10 });
  assert.ok("body" in fRename);
  assert.deepEqual(fRename.body, { name: "Fast" });
  // Timeouts show exactly: 2,500 ms and 500 ms stay milliseconds, 8,000 ms is 8 seconds.
  const slowTimeout = monitor({ timeout_ms: 2500 });
  assert.deepEqual(formFrom(slowTimeout).timeout, { n: "2500", unit: "milliseconds" });
  const tRename = edit(slowTimeout, (v) => ({ ...v, name: "T" }));
  assert.ok("body" in tRename);
  assert.deepEqual(tRename.body, { name: "T" });
  assert.deepEqual(formFrom(monitor({ timeout_ms: 500 })).timeout, { n: "500", unit: "milliseconds" });
  assert.deepEqual(formFrom(monitor({ timeout_ms: 8000 })).timeout, { n: "8", unit: "seconds" });
  assert.deepEqual(formFrom(monitor({ latency_threshold_ms: 1500 })).slow, { n: "1500", unit: "milliseconds" });
  // A timeout the person does change is sent exactly, in ms or seconds.
  const changed = edit(slowTimeout, (v) => ({ ...v, timeout: { n: "3", unit: "seconds" } }));
  assert.ok("body" in changed);
  assert.deepEqual(changed.body, { timeout_ms: 3000 });
  const msChanged = edit(slowTimeout, (v) => ({ ...v, timeout: { n: "1200", unit: "milliseconds" } }));
  assert.ok("body" in msChanged);
  assert.deepEqual(msChanged.body, { timeout_ms: 1200 });
});

test("a stored value this installation does not allow blocks saving only when the person touches it", () => {
  // Moved from Docker to Cloudflare: 10 s push interval, 10 s timeout, unverified certificates on.
  const moved = monitor({ interval_seconds: 10, timeout_ms: 10_000, ignore_tls: true });
  const renamed = edit(moved, (v) => ({ ...v, name: "Moved" }), CLOUDFLARE);
  assert.ok("body" in renamed);
  assert.deepEqual(renamed.body, { name: "Moved" });
  // Touching the interval or the timeout now checks them against Cloudflare's limits.
  const touchedEvery = edit(moved, (v) => ({ ...v, every: { n: "30", unit: "seconds" } }), CLOUDFLARE);
  assert.ok("problems" in touchedEvery && touchedEvery.problems.every === "Check every 1 minute or more here.");
  const touchedTimeout = edit(moved, (v) => ({ ...v, timeout: { n: "12", unit: "seconds" } }), CLOUDFLARE);
  assert.ok("problems" in touchedTimeout && touchedTimeout.problems.timeout === "Give up after 1 to 8 seconds here.");
  // Turning unverified certificates off is allowed; the untouched true value was not sent.
  const off = edit(moved, (v) => ({ ...v, ignoreTls: false }), CLOUDFLARE);
  assert.ok("body" in off);
  assert.deepEqual(off.body, { ignore_tls: false });
  const on = edit(moved, (v) => ({ ...v, ignoreTls: true, follow: true }), { ...CLOUDFLARE, unverified_certificates: true });
  assert.ok("body" in on);
  assert.deepEqual(on.body, { follow_redirects: true });
  // On a fresh form, a value Cloudflare never allows is refused before sending.
  const fresh = buildBody({ ...emptyForm("pull"), name: "X", url: "https://example.com/", ignoreTls: true }, { installation: CLOUDFLARE, groups: true });
  assert.ok("problems" in fresh && fresh.problems.ignoreTls === "Only on Docker. Cloudflare always verifies certificates.");
});

test("keyword: sent exactly, cleared as null, validated at the field, and only sent when touched", () => {
  const fresh = buildBody(
    { ...emptyForm("pull"), name: "Web", url: "https://example.com/", keyword: "  Needle case  " },
    { installation: CLOUDFLARE, groups: true },
  );
  assert.ok("body" in fresh);
  assert.equal(fresh.body.keyword, "  Needle case  ", "spaces are part of the keyword");
  const empty = buildBody(
    { ...emptyForm("pull"), name: "Web", url: "https://example.com/", keyword: "" },
    { installation: CLOUDFLARE, groups: true },
  );
  assert.ok("body" in empty);
  assert.equal(empty.body.keyword, null);
  const max = buildBody(
    { ...emptyForm("pull"), name: "Web", url: "https://example.com/", keyword: "😀".repeat(200) },
    { installation: CLOUDFLARE, groups: true },
  );
  assert.ok("body" in max);
  const tooLong = buildBody(
    { ...emptyForm("pull"), name: "Web", url: "https://example.com/", keyword: "😀".repeat(201) },
    { installation: CLOUDFLARE, groups: true },
  );
  assert.ok("problems" in tooLong && tooLong.problems.keyword === "Use 200 characters or fewer.");
  const control = buildBody(
    { ...emptyForm("pull"), name: "Web", url: "https://example.com/", keyword: "a\nb" },
    { installation: CLOUDFLARE, groups: true },
  );
  assert.ok("problems" in control && control.problems.keyword === "Remove control characters from the keyword.");
  // A stored keyword shows in the form; an edit sends it only when changed, and clearing sends null.
  const existing = monitor({ keyword: "ok" });
  assert.equal(formFrom(existing).keyword, "ok");
  assert.equal(formFrom(monitor()).keyword, "");
  const same = edit(existing, (v) => ({ ...v, name: "Renamed" }));
  assert.ok("body" in same);
  assert.equal("keyword" in same.body, false);
  const changed = edit(existing, (v) => ({ ...v, keyword: "NEEDLE" }));
  assert.ok("body" in changed);
  assert.deepEqual(changed.body, { keyword: "NEEDLE" });
  const cleared = edit(existing, (v) => ({ ...v, keyword: "" }));
  assert.ok("body" in cleared);
  assert.deepEqual(cleared.body, { keyword: null });
  // Server refusals pinned to the field.
  assert.deepEqual(apiProblem("invalid_request", "keyword must be at most 200 characters", "pull", CLOUDFLARE), {
    field: "keyword",
    text: "Use 200 characters or fewer.",
  });
  assert.equal(apiProblem("invalid_request", "keyword must not contain control characters", "pull", CLOUDFLARE).field, "keyword");
  assert.deepEqual(apiProblem("invalid_request", "keyword is only for web checks, not for a port check", "pull", CLOUDFLARE), {
    field: "keyword",
    text: "Keywords are only for web monitors.",
  });

  // HEAD has no body: a keyword is refused at the field, in both orders of changing them.
  const headWithKeyword = buildBody(
    { ...emptyForm("pull"), name: "Web", url: "https://example.com/", method: "HEAD", keyword: "ok" },
    { installation: CLOUDFLARE, groups: true },
  );
  assert.ok("problems" in headWithKeyword && headWithKeyword.problems.keyword === "A HEAD request has no body. Use GET or clear the keyword.");
  const toHead = edit(existing, (v) => ({ ...v, method: "HEAD" }));
  assert.ok("problems" in toHead && toHead.problems.keyword === "A HEAD request has no body. Use GET or clear the keyword.");
  const headExisting = monitor({ method: "HEAD", keyword: null });
  const addKeyword = edit(headExisting, (v) => ({ ...v, keyword: "ok" }));
  assert.ok("problems" in addKeyword && addKeyword.problems.keyword === "A HEAD request has no body. Use GET or clear the keyword.");
  // Clearing the keyword while choosing HEAD is fine, and a rename of a row that already holds both is not blocked.
  const clearedWithHead = edit(existing, (v) => ({ ...v, method: "HEAD", keyword: "" }));
  assert.ok("body" in clearedWithHead);
  assert.deepEqual(clearedWithHead.body, { method: "HEAD", keyword: null });
  const legacy = monitor({ method: "HEAD", keyword: "ok" });
  const renamed = edit(legacy, (v) => ({ ...v, name: "Renamed" }));
  assert.ok("body" in renamed);
  assert.deepEqual(renamed.body, { name: "Renamed" });
  assert.deepEqual(apiProblem("invalid_request", "keyword cannot be checked with method HEAD; use GET or clear the keyword", "pull", CLOUDFLARE), {
    field: "keyword",
    text: "A HEAD request has no body. Use GET or clear the keyword.",
  });
  // The keyword budget refusal is pinned to the keyword field, in the page's words.
  assert.deepEqual(
    apiProblem(
      "over_budget",
      "Keyword checks are over Canary's limit on Cloudflare: at most 4 keyword checks per minute are allowed, but this configuration would run 5 per minute.",
      "pull",
      CLOUDFLARE,
    ),
    {
      field: "keyword",
      text: "This would take keyword checks to 5 a minute. Canary allows 4. Check less often, or remove the keyword from another web monitor.",
    },
  );
  assert.equal(
    saveProblem(
      "over_budget",
      "Keyword checks are over Canary's limit on Cloudflare: at most 4 keyword checks per minute are allowed, but this configuration would run 4.2 per minute.",
    ),
    "This would take keyword checks to 4.2 a minute. Canary allows 4. Check less often, or remove the keyword from another web monitor.",
  );
  // A rate barely over the limit is rounded up to two decimals instead of printing "4.00" against "at most 4".
  assert.equal(
    saveProblem(
      "over_budget",
      "Keyword checks are over Canary's limit on Cloudflare: at most 4 keyword checks per minute are allowed, but this configuration would run 4.000694 per minute.",
    ),
    "This would take keyword checks to 4.01 a minute. Canary allows 4. Check less often, or remove the keyword from another web monitor.",
  );
  // A full but allowed budget is not shown as over.
  assert.deepEqual(meter(4, 4), { text: "4 of 4", share: 1, over: false });
});

test("the bulk dialog starts by leaving reminders as they are", () => {
  assert.deepEqual(BULK_REMIND_OPTIONS[0], ["keep", "Leave as it is"]);
  assert.deepEqual(bulkRemind("keep"), {});
  assert.deepEqual(bulkRemind("off"), { remind_hours: null });
  assert.deepEqual(bulkRemind("6"), { remind_hours: 6 });
});

test("reminders: off unless chosen, sent only when changed, and gone with the channel", () => {
  const existing = monitor({ notify_type: "telegram", notify_telegram_bot_token_set: true, notify_telegram_chat_id: "-100", remind_hours: 6 });
  assert.equal(formFrom(existing).remind, "6");
  assert.equal(formFrom(monitor({ remind_hours: undefined })).remind, "off");
  assert.deepEqual(edit(existing, (v) => ({ ...v, remind: "24" })), { body: { remind_hours: 24 } });
  assert.deepEqual(edit(existing, (v) => ({ ...v, remind: "off" })), { body: { remind_hours: null } });
  assert.deepEqual(edit(existing, (v) => ({ ...v, channel: "none", remind: "1" })), { body: { notify_type: null } });
});

test("telegram settings: topic ID and silent are sent when changed, and saved secrets stay saved", () => {
  const existing = monitor({ notify_type: "telegram", notify_telegram_bot_token_set: true, notify_telegram_chat_id: "-100", notify_telegram_thread_id: "7", notify_telegram_silent: false });
  // Topic ID changed: sent on its own; the saved bot token and chat ID are untouched.
  const topic = edit(existing, (v) => ({ ...v, thread: "8" }));
  assert.ok("body" in topic);
  assert.deepEqual(topic.body, { notify_telegram_thread_id: "8" });
  // Topic ID cleared: sent as null.
  const clearTopic = edit(existing, (v) => ({ ...v, thread: "" }));
  assert.ok("body" in clearTopic);
  assert.deepEqual(clearTopic.body, { notify_telegram_thread_id: null });
  // Send silently switched on: sent on its own.
  const silent = edit(existing, (v) => ({ ...v, silent: true }));
  assert.ok("body" in silent);
  assert.deepEqual(silent.body, { notify_telegram_silent: true });
  // Saved bot token: an empty field keeps it when another setting changes.
  const chat = edit(existing, (v) => ({ ...v, chat: "-200" }));
  assert.ok("body" in chat);
  assert.deepEqual(chat.body, { notify_telegram_chat_id: "-200" });
  // Typed bot token replaces it.
  const newToken = edit(existing, (v) => ({ ...v, bot: "123456:abcdefghijklmnopqrstuvwxyz" }));
  assert.ok("body" in newToken);
  assert.deepEqual(newToken.body, { notify_telegram_bot_token: "123456:abcdefghijklmnopqrstuvwxyz" });
  // Switching the channel to Nothing clears it on the server.
  const off = edit(existing, (v) => ({ ...v, channel: "none" }));
  assert.ok("body" in off);
  assert.deepEqual(off.body, { notify_type: null });
  // Switching to Telegram from another channel needs the bot token, even though it was saved for the other one.
  const webhook = monitor({ notify_type: "webhook", notify_webhook_url_set: true });
  const toTelegram = edit(webhook, (v) => ({ ...v, channel: "telegram", chat: "-100" }));
  assert.ok("problems" in toTelegram && toTelegram.problems.bot === "Paste the bot token BotFather gave you.");
  const webhookSaved = edit(existing, (v) => ({ ...v, channel: "webhook" }));
  assert.ok("problems" in webhookSaved && webhookSaved.problems.hook === "Type the address Canary should send alerts to.");
  // The saved webhook address is kept when another webhook setting... a typed one replaces it.
  const newHook = edit(webhook, (v) => ({ ...v, hook: "https://hooks.example.com/x" }));
  assert.ok("body" in newHook);
  assert.deepEqual(newHook.body, { notify_webhook_url: "https://hooks.example.com/x" });
});

test("changing the grace time or slow-after sends that field on its own", () => {
  const push = monitor({ type: "push", url: null, interval_seconds: 60, grace_seconds: 0, push_token: "tok", notify_type: null });
  const grace = edit(push, (v) => ({ ...v, grace: { n: "2", unit: "minutes" } }), { ...CLOUDFLARE, min_interval_seconds: 10 });
  assert.ok("body" in grace);
  assert.deepEqual(grace.body, { grace_seconds: 120 });
  const graceSeconds = edit(push, (v) => ({ ...v, grace: { n: "30", unit: "seconds" } }), { ...CLOUDFLARE, min_interval_seconds: 10 });
  assert.ok("body" in graceSeconds);
  assert.deepEqual(graceSeconds.body, { grace_seconds: 30 });
  const pull = monitor({ latency_threshold_ms: 800 });
  const slow = edit(pull, (v) => ({ ...v, slow: { n: "500", unit: "milliseconds" } }));
  assert.ok("body" in slow);
  assert.deepEqual(slow.body, { latency_threshold_ms: 500 });
  const slowSeconds = edit(pull, (v) => ({ ...v, slow: { n: "2", unit: "seconds" } }));
  assert.ok("body" in slowSeconds);
  assert.deepEqual(slowSeconds.body, { latency_threshold_ms: 2000 });
  const slowCleared = edit(pull, (v) => ({ ...v, slow: { n: "", unit: "milliseconds" } }));
  assert.ok("body" in slowCleared);
  assert.deepEqual(slowCleared.body, { latency_threshold_ms: null });
});

test("a 401 shows the sign-in page when signed out, and the dialog only over a form already open", () => {
  const routes = [parseRoute("/"), parseRoute("/settings"), parseRoute("/add"), parseRoute("/add", "?type=push"), parseRoute("/monitors/abc/edit"), parseRoute("/alerts"), parseRoute("/monitors/abc")];
  for (const route of routes) {
    // Opening or reloading any address while signed out: the sign-in page, then the page asked for.
    assert.equal(onUnauthorized(route, false), "sign-in-page", `signed out ${JSON.stringify(route)}`);
  }
  // Signed in and on a form: the dialog over it, keeping what was typed.
  for (const route of [parseRoute("/settings"), parseRoute("/add"), parseRoute("/monitors/abc/edit")]) {
    assert.equal(onUnauthorized(route, true), "sign-in-dialog", `signed in ${JSON.stringify(route)}`);
  }
  // Signed in on a list or a side page: the sign-in page.
  for (const route of [parseRoute("/"), parseRoute("/alerts"), parseRoute("/monitors/abc")]) {
    assert.equal(onUnauthorized(route, true), "sign-in-page", `signed in ${JSON.stringify(route)}`);
  }
});

test("refused saves go to the field the API names, otherwise to the notice", () => {
  assert.deepEqual(apiProblem("invalid_request", "name must be at most 200 characters", "pull", CLOUDFLARE), { field: "name", text: "Use 200 characters or fewer." });
  assert.deepEqual(apiProblem("invalid_request", "group must be at most 64 characters", "pull", CLOUDFLARE), { field: "group", text: "Use 64 characters or fewer." });
  assert.deepEqual(apiProblem("invalid_request", "group must contain a visible character", "pull", CLOUDFLARE).field, "group");
  assert.deepEqual(apiProblem("invalid_request", "url must be at most 2048 characters", "pull", CLOUDFLARE).field, "url");
  assert.deepEqual(apiProblem("invalid_request", "url must use http or https", "pull", CLOUDFLARE), { field: "url", text: "Start the address with http:// or https://." });
  assert.deepEqual(apiProblem("invalid_request", "interval_seconds must be at least 60 on Cloudflare", "pull", CLOUDFLARE), { field: "every", text: "Check every 1 minute or more here." });
  assert.deepEqual(apiProblem("invalid_request", "interval_seconds must be at least 10 on Docker/Node", "push", CLOUDFLARE), { field: "pushEvery", text: `Expect a push every 10${NBSP}seconds or more here.` });
  assert.deepEqual(apiProblem("invalid_request", "timeout_ms must be an integer between 1 and 8000", "pull", CLOUDFLARE), { field: "timeout", text: "Give up after 1 to 8 seconds here." });
  assert.deepEqual(apiProblem("invalid_request", "notify_telegram_thread_id must be a number", "pull", CLOUDFLARE).field, "thread");
  assert.deepEqual(apiProblem("invalid_request", "notify_telegram_bot_token is required when notify_type is telegram", "pull", CLOUDFLARE), { field: "bot", text: "Paste the bot token BotFather gave you." });
  assert.deepEqual(apiProblem("invalid_request", "notify_webhook_url is refused: private-network and local hosts cannot be checked from Cloudflare", "pull", CLOUDFLARE), { field: "hook", text: "Cloudflare cannot reach addresses on a private network. Use a public address, or run Canary on Docker." });
  assert.deepEqual(apiProblem("invalid_request", "notify_webhook_url is refused: only http and https URLs are checked", "pull", CLOUDFLARE).field, "hook");
  assert.deepEqual(apiProblem("push_token_in_use", "push_token is already in use", "push", CLOUDFLARE).field, "token");
  assert.deepEqual(apiProblem("invalid_request", "pull monitors need a url", "pull", CLOUDFLARE).field, "url");
  // Nothing names a field: the notice.
  const budget = apiProblem("over_budget", "Pull configuration is over the Cloudflare budget: at most 40 pull checks per minute are allowed, but this configuration would run 41 per minute.", "pull", CLOUDFLARE);
  assert.equal(budget.field, undefined);
  assert.match(budget.text, /This would take web checks to 41 a minute/);
  const unknown = apiProblem("invalid_request", "no fields to update", "pull", CLOUDFLARE);
  assert.equal(unknown.field, undefined);
  assert.match(unknown.text, /Canary answered/);
});

test("budget rates for people have at most two decimals, rounded up", () => {
  assert.equal(shortBudgetRate(41), "41");
  assert.equal(shortBudgetRate(4.2), "4.2");
  assert.equal(shortBudgetRate(50.5), "50.5");
  assert.equal(shortBudgetRate(4.000694), "4.01", "just over 4 never reads as 4");
  assert.equal(shortBudgetRate(40.142857), "40.15");
  assert.equal(shortBudgetRate(4.000000000000001), "4", "floating-point noise is not a hundredth");
  assert.equal(shortBudgetRate(60 / 31_536_000), "0.01");
});

test("refused saves are said in the page's words", () => {
  assert.equal(
    saveProblem("over_budget", "Pull configuration is over the Cloudflare budget: at most 40 pull checks per minute are allowed, but this configuration would run 41 per minute."),
    "This would take web checks to 41 a minute. Cloudflare Free allows 40. Check less often, or pause another web monitor.",
  );
  assert.match(saveProblem("over_budget", "Configuration is over the Cloudflare budget: at most 50 results per minute (pull and push) are allowed, but this configuration would need 50.50 per minute."), /to 50\.5 a minute\. Cloudflare Free allows 50\./);
  assert.match(saveProblem("over_budget", "Pull configuration is over the Cloudflare budget: at most 40 pull checks per minute are allowed, but this configuration would run 40.142857 per minute."), /to 40\.15 a minute\. Cloudflare Free allows 40\./);
  assert.match(saveProblem("push_token_in_use", "push_token is already in use"), /Another monitor/);
  assert.equal(saveProblem("invalid_request", "name must be 1 to 200 characters"), "Canary answered: name must be 1 to 200 characters");
});

test("pause lengths", () => {
  const custom = { n: "2", unit: "hours" as const };
  assert.equal(pauseSeconds("30m", NOW, custom), 1800);
  assert.equal(pauseSeconds("1h", NOW, custom), 3600);
  assert.equal(pauseSeconds("open", NOW, custom), null);
  assert.equal(pauseSeconds("custom", NOW, custom), 7200);
  assert.deepEqual(pauseSeconds("custom", NOW, { n: "0", unit: "hours" }), { problem: "Type a whole number above 0." });
  assert.ok(typeof pauseSeconds("custom", NOW, { n: "400", unit: "days" }) === "object");
  // 10:13 today to 08:00 tomorrow.
  assert.equal(pauseSeconds("morning", NOW, custom), (21 * 60 + 47) * 60);
});

test("private and local hosts are recognised", () => {
  for (const h of ["localhost", "printer", "nas.local", "box.home.arpa", "10.0.0.1", "172.20.1.1", "192.168.1.20", "127.0.0.1", "169.254.1.1", "100.64.0.1", "[::1]", "fd00::1", "fe80::1"]) {
    assert.ok(isPrivateHost(h), h);
  }
  for (const h of ["example.com", "8.8.8.8", "172.32.0.1", "2001:db8::1"]) assert.ok(!isPrivateHost(h), h);
});

test("a private address is accepted on Cloudflare only when it has a home route", () => {
  const routes = ["http://10.0.0.5:8080"];
  assert.equal(addressProblem("http://10.0.0.5:8080/ping", "cloudflare", routes), undefined);
  assert.match(addressProblem("http://10.0.0.5/ping", "cloudflare", routes) ?? "", /private network/);
  assert.match(addressProblem("http://10.0.0.5:8080/ping", "cloudflare") ?? "", /private network/);
});

test("the bird on Add monitor hops from place to place, beak first, and stays on the button", () => {
  assert.deepEqual(hopFrames(0, 1).map((f) => f.transform), ["translate(0px, 0px) scaleX(-1)", "translate(-7.5px, -5px) scaleX(-1)", "translate(-15px, 0px) scaleX(-1)"]);
  for (let from = 0; from < PERCHES; from++) {
    for (let to = 0; to < PERCHES; to++) {
      if (from === to) continue;
      const frames = hopFrames(from, to).map((f) => f.transform);
      assert.equal(frames.length, 2 * Math.abs(to - from) + 1);
      assert.equal(frames.at(-1), `translate(${-15 * to}px, 0px) scaleX(${to > from ? -1 : 1})`);
    }
  }
});

test("the bird: five different shapes, and only the large healthy one sings", () => {
  const shapes = new Set(["healthy", "degraded", "down", "resting", "nodata"].map((m) => draw(m as "healthy", false).body + draw(m as "healthy", false).wing));
  assert.equal(shapes.size, 5);
  assert.notEqual(draw("healthy", false, 2).beak, draw("healthy", false, 0).beak);
  assert.notEqual(draw("healthy", false, 12).body, draw("healthy", false, 0).body);
  assert.equal(draw("degraded", false, 2).beak, draw("degraded", false, 0).beak);
  assert.equal(draw("healthy", true).disc, 0);
  assert.equal(draw("healthy", false).box, "0 0 42 42");
});

test("the public page paths the gate lets through are exactly the files the page build produces", async () => {
  const { PUBLIC_STATUS_PATHS, isPublicStatusPagePath } = await import("../src/access/gate.ts");
  const { publicPageFile } = await import("../src/page-headers.ts");
  const { PUBLIC_PAGE_FILES } = await import("../vite.client.ts");
  const files = PUBLIC_STATUS_PATHS.filter(isPublicStatusPagePath).map((p) => publicPageFile(p).file);
  assert.deepEqual(files, [
    "status.html",
    "status/app.js",
    "status/shared.js",
    "status/app.css",
    "status/fonts/Doto.woff2",
    "status/fonts/Geist.woff2",
    "status/fonts/GeistMono.woff2",
  ]);
  for (const f of PUBLIC_PAGE_FILES) assert.ok(files.includes(f), f);
});

test("copying: clipboard first, then a temporary selected field, then asking the person to copy", async () => {
  const calls: string[] = [];
  const clear = () => {
    calls.length = 0;
  };
  const area = {
    value: "",
    style: {} as Record<string, string>,
    tabIndex: 0,
    setAttribute() {},
    focus: () => {
      calls.push("focus");
      doc.activeElement = area;
    },
    select: () => calls.push("select"),
    setSelectionRange() {},
    remove: () => {
      calls.push("remove");
      if (doc.activeElement === area) doc.activeElement = undefined;
    },
  };
  const button = { focus: () => calls.push("restore") };
  const doc: { copyOk: boolean; activeElement?: unknown; canFocus: boolean; createElement: () => typeof area; body: { appendChild: () => void }; execCommand: (command: string) => boolean } = {
    copyOk: true,
    canFocus: true,
    activeElement: button,
    createElement: () => area,
    body: { appendChild: () => calls.push("append") },
    execCommand: (command: string) => {
      calls.push(command);
      return doc.copyOk;
    },
  };
  const nav: { clipboard?: { writeText(text: string): Promise<void> } } = {
    clipboard: {
      writeText: async () => {
        throw new Error("not allowed on plain http");
      },
    },
  };
  const originalNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  try {
    // The clipboard API refuses (plain http): the temporary field is selected and copied.
    assert.equal(await copyText("curl with token"), "selected");
    assert.equal(area.value, "curl with token");
    assert.deepEqual(calls, ["append", "focus", "select", "copy", "remove", "restore"]);
    // The old copy command fails too: the caller must show the text.
    clear();
    doc.copyOk = false;
    assert.equal(await copyText("curl with token"), "manual");
    assert.deepEqual(calls, ["append", "focus", "select", "copy", "remove"]);
    // Where the clipboard API works it is used, and no field is made.
    clear();
    let copied = "";
    nav.clipboard = { writeText: async (t) => void (copied = t) };
    assert.equal(await copyText("via clipboard"), "clipboard");
    assert.equal(copied, "via clipboard");
    assert.equal(calls.length, 0);
    // No clipboard API at all (an older browser on plain http) still falls back.
    delete nav.clipboard;
    doc.copyOk = true;
    assert.equal(await copyText("again"), "selected");
    // A field that cannot take focus (put outside an open modal dialog) is not copied:
    // the caller must show the text instead of claiming success.
    clear();
    area.focus = () => calls.push("focus");
    assert.equal(await copyText("blocked"), "manual");
    assert.ok(!calls.includes("copy"), "no copy command runs on a field that has no focus");
    // Inside an open dialog the field is put there and takes focus; focus returns to the button after.
    clear();
    doc.activeElement = button;
    const inside: string[] = [];
    area.focus = () => {
      calls.push("focus");
      doc.activeElement = area;
    };
    assert.equal(await copyText("in dialog", { appendChild: () => inside.push("append") }), "selected");
    assert.deepEqual(inside, ["append"]);
    assert.deepEqual(calls, ["focus", "select", "copy", "remove", "restore"]);
    // The temporary field goes into the open dialog that holds the section, never into the page body.
    const dialog = { tag: "dialog" };
    assert.equal(copyContainerFor({ closest: (sel: string) => (sel === "dialog" ? dialog : null) }), dialog);
    assert.equal(copyContainerFor({ closest: () => null }), undefined);
    assert.equal(copyContainerFor(null), undefined);
  } finally {
    delete (globalThis as { document?: unknown }).document;
    if (originalNav) Object.defineProperty(globalThis, "navigator", originalNav);
  }
});

test("session state: signed out addresses show sign-in; an open form keeps its dialog until cancelled", () => {
  let s = INITIAL_SESSION;
  // Signed out (auth is not "in"): every address, including the forms, gets the sign-in page.
  for (const r of [parseRoute("/"), parseRoute("/settings"), parseRoute("/add"), parseRoute("/monitors/x/edit"), parseRoute("/alerts"), parseRoute("/monitors/x"), parseRoute("/maintenance/new"), parseRoute("/maintenance/w/edit")]) {
    const next = refreshUnauthorized(s, r);
    assert.equal(next.auth, "out", JSON.stringify(r));
    assert.equal(next.expired, false, JSON.stringify(r));
  }
  // Signed in on a form: the dialog opens over it.
  s = refreshSucceeded();
  const opened = refreshUnauthorized(s, parseRoute("/monitors/x/edit"));
  assert.deepEqual(opened, { auth: "in", expired: true, dismissed: false });
  assert.equal(refreshUnauthorized(s, parseRoute("/maintenance/new")).expired, true);
  // Signed in elsewhere: the sign-in page, not the dialog.
  assert.equal(refreshUnauthorized(s, parseRoute("/alerts")).auth, "out");
  // Cancel closes the dialog and later refreshes leave it closed, keeping the form signed in.
  const cancelled = dialogCancelled(opened);
  assert.equal(cancelled.expired, false);
  assert.equal(cancelled.dismissed, true);
  const later = refreshUnauthorized(cancelled, parseRoute("/monitors/x/edit"));
  assert.equal(later.expired, false);
  assert.equal(later.auth, "in");
  // Pressing Save again opens it; signing in closes it and clears the dismissal.
  const again = actionExpired(later);
  assert.equal(again.expired, true);
  assert.equal(again.dismissed, false);
  assert.deepEqual(dialogSignedIn(), { auth: "in", expired: false, dismissed: false });
  assert.equal(refreshSucceeded().dismissed, false);
  assert.equal(adminDisabled().auth, "unset");
  assert.equal(signedOut().auth, "out");
  // A slow answer that started before signing out is stale and must be dropped.
  let epoch = 0;
  const started = epoch;
  epoch = nextEpoch(epoch);
  assert.equal(isStaleAnswer(started, epoch), true);
  assert.equal(isStaleAnswer(epoch, epoch), false);
});

function windowOf(extra: Partial<import("../src/client/lib/types.ts").ApiMaintenanceWindow> = {}): import("../src/client/lib/types.ts").ApiMaintenanceWindow {
  return {
    id: "w1",
    name: "Nightly restart",
    monitor_ids: null,
    mode: "repeating",
    starts_at: null,
    ends_at: null,
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    local_start: "03:00",
    duration_seconds: 900,
    timezone: "UTC",
    current: null,
    created_at: 1,
    updated_at: 1,
    ...extra,
  };
}

const T0 = Date.UTC(2026, 11, 23, 10, 13); // Wednesday 23 Dec 2026, 10:13 UTC

test("maintenance time zones: wall-clock times resolve as the API schedules them, including daylight saving", () => {
  assert.equal(resolveLocal("UTC", 2027, 1, 12, 8, 0), Date.UTC(2027, 0, 12, 8, 0));
  // Berlin: winter is UTC+1, summer UTC+2.
  assert.equal(zoneOffset("Europe/Berlin", Date.UTC(2027, 0, 12, 12, 0)), 3_600_000);
  assert.equal(zoneOffset("Europe/Berlin", Date.UTC(2027, 6, 12, 12, 0)), 7_200_000);
  assert.equal(resolveLocal("Europe/Berlin", 2027, 1, 12, 8, 0), Date.UTC(2027, 0, 12, 7, 0));
  assert.equal(resolveLocal("Europe/Berlin", 2027, 7, 12, 8, 0), Date.UTC(2027, 6, 12, 6, 0));
  // Fall back: 02:30 happens twice on 31 Oct 2027; the earlier instant is used.
  assert.equal(resolveLocal("Europe/Berlin", 2027, 10, 31, 2, 30), Date.UTC(2027, 9, 31, 0, 30));
  // Spring forward: 02:30 does not happen on 28 Mar 2027; it moves forward by the gap to 03:30 CEST.
  assert.equal(resolveLocal("Europe/Berlin", 2027, 3, 28, 2, 30), Date.UTC(2027, 2, 28, 1, 30));
  assert.equal(resolveLocal("Europe/Berlin", 2027, 3, 28, 1, 30), Date.UTC(2027, 2, 28, 0, 30));
  assert.equal(resolveLocal("Europe/Berlin", 2027, 3, 28, 3, 30), Date.UTC(2027, 2, 28, 1, 30));
  // New York and a half-hour zone.
  assert.equal(resolveLocal("America/New_York", 2027, 1, 12, 8, 0), Date.UTC(2027, 0, 12, 13, 0));
  assert.equal(resolveLocal("Asia/Kolkata", 2027, 1, 12, 8, 0), Date.UTC(2027, 0, 12, 2, 30));
});

test("a switched-off window reads Off, or Ended once over, and has nothing coming", () => {
  const off = windowOf({ enabled: false });
  assert.deepEqual(describeStatus(off, T0), { kind: "off", text: "Off" });
  assert.equal(nextBoundary([off], T0), null);
  const over = windowOf({ enabled: false, mode: "once", starts_at: T0 - 7_200_000, ends_at: T0 - 3_600_000 });
  assert.equal(describeStatus(over, T0).kind, "ended");
});

test("maintenance occurrences: next start and running in the reader's time", () => {
  // Daily at 03:00 UTC, now Wednesday 10:13 UTC: the next is Thursday 03:00.
  const daily = windowOf();
  assert.deepEqual(nextOccurrence(daily, T0), { start: Date.UTC(2026, 11, 24, 3, 0), end: Date.UTC(2026, 11, 24, 3, 15) });
  // At 10:13 the next 03:00 is tomorrow morning: "tomorrow", not "tonight".
  assert.equal(describeStatus(daily, T0).text, `Next · tomorrow 03:00`);
  // In the evening, the same 03:00 is the coming night.
  assert.equal(describeStatus(daily, Date.UTC(2026, 11, 23, 20, 0)).text, `Next · tonight 03:00`);
  // At 01:00, a start 26 hours away (03:00 tomorrow) is tomorrow, not tonight; one in 2 hours is tonight.
  assert.equal(startPhrase(Date.UTC(2026, 11, 24, 3, 0), Date.UTC(2026, 11, 23, 1, 0)), "tomorrow 03:00");
  assert.equal(startPhrase(Date.UTC(2026, 11, 23, 3, 0), Date.UTC(2026, 11, 23, 1, 0)), "tonight 03:00");
  // Tomorrow evening is "tomorrow 22:00", never tonight.
  assert.equal(startPhrase(Date.UTC(2026, 11, 24, 22, 0), T0), "tomorrow 22:00");
  assert.equal(startPhrase(Date.UTC(2026, 11, 23, 22, 0), T0), "tonight 22:00");
  assert.equal(startPhrase(Date.UTC(2026, 11, 24, 9, 0), T0), "tomorrow 09:00");
  // After End now on a daily window that started at 23:31, the next start is tomorrow's, never the ended one.
  const lateDaily = windowOf({ local_start: "23:31", duration_seconds: 3600 });
  const afterEnd = Date.UTC(2026, 11, 23, 23, 36);
  assert.deepEqual(nextOccurrence(lateDaily, afterEnd), { start: Date.UTC(2026, 11, 24, 23, 31), end: Date.UTC(2026, 11, 25, 0, 31) });
  assert.equal(describeStatus(lateDaily, afterEnd).text, `Next · tomorrow 23:31`);
  // A window whose planned end has passed while the page is open is no longer "Running · ends in 0 s".
  const ending = windowOf({ mode: "once", starts_at: T0 - 3_600_000, ends_at: T0, current: { starts_at: T0 - 3_600_000, ends_at: T0 } });
  assert.equal(describeStatus(ending, T0).text, "Ended");
  // A once window ended early has ends_at now and no next start.
  assert.equal(describeStatus(windowOf({ mode: "once", starts_at: T0 - 600_000, ends_at: T0, current: null }), T0).text, "Ended");
  // Weekly on Sunday at 01:00 UTC: next is Sunday 27 December.
  const weekly = windowOf({ weekdays: [0], local_start: "01:00", duration_seconds: 3600 });
  assert.equal(describeStatus(weekly, T0).text, "Next · Sun 27 Dec 01:00");
  // A window in another zone: 03:00 Berlin (winter, UTC+1) is 02:00 UTC.
  const berlin = windowOf({ timezone: "Europe/Berlin" });
  assert.equal(nextOccurrence(berlin, T0)?.start, Date.UTC(2026, 11, 24, 2, 0));
  // An occurrence that began before midnight and is active is running; the next one is the following night's.
  const late = windowOf({ local_start: "23:30", duration_seconds: 3600, current: { starts_at: Date.UTC(2026, 11, 23, 23, 30), ends_at: Date.UTC(2026, 11, 24, 0, 30) } });
  const lateNow = Date.UTC(2026, 11, 24, 0, 0); // 00:00 UTC on the 24th, inside the window that started 23:30 on the 23rd
  assert.equal(describeStatus(late, lateNow).text, `Running · ends in 30${NBSP}min`);
  assert.deepEqual(nextOccurrence(late, lateNow), { start: Date.UTC(2026, 11, 24, 23, 30), end: Date.UTC(2026, 11, 25, 0, 30) });
  // Running: the API's current occurrence; ended once window has no next.
  const running = windowOf({ mode: "once", starts_at: T0 - 3_600_000, ends_at: T0 + 22 * MIN, current: { starts_at: T0 - 3_600_000, ends_at: T0 + 22 * MIN } });
  assert.equal(describeStatus(running, T0).text, `Running · ends in 22${NBSP}min`);
  assert.equal(describeStatus(windowOf({ mode: "once", starts_at: T0 - 2 * 3_600_000, ends_at: T0 - 3_600_000 }), T0).text, "Ended");
  // Plans in words, in the reader's own time.
  const monitors = [monitor({ id: "m1", name: "API" }), monitor({ id: "m2", name: "Payments" })];
  assert.equal(describePlan(windowOf({ mode: "once", starts_at: T0 - 9 * 3_600_000 - 13 * MIN, ends_at: T0 - 7 * 3_600_000 - 13 * MIN, monitor_ids: ["m1"] }), monitors, T0, "UTC"), "Once · today 01:00 to 03:00 · API");
  assert.equal(describePlan(windowOf({ monitor_ids: ["m1", "m2", "gone"] }), monitors, T0, "UTC"), "Every day · 03:00 to 03:15 · API, Payments");
  assert.equal(describePlan(windowOf({ weekdays: [0], local_start: "01:00", duration_seconds: 3600 }), monitors, T0, "UTC"), "Every Sunday · 01:00 to 02:00 · All monitors");
  assert.equal(describePlan(windowOf({ weekdays: [1, 3], monitor_ids: ["gone"] }), monitors, T0, "UTC"), "Every Monday and Wednesday · 03:00 to 03:15 · No monitors left");
  // A repeating window's plan is in its own zone, named when that differs from the reader's.
  const berlinPlan = windowOf({ timezone: "Europe/Berlin", monitor_ids: ["m1"] });
  assert.equal(describePlan(berlinPlan, monitors, T0, "UTC"), "Every day · 03:00 to 03:15 · Berlin time · API");
  assert.equal(describePlan(berlinPlan, monitors, T0, "Europe/Berlin"), "Every day · 03:00 to 03:15 · API");
  const nyMonday = windowOf({ weekdays: [1], local_start: "23:00", duration_seconds: 7200, timezone: "America/New_York" });
  // Reader in Berlin: the weekday and clock stay New York's, so they belong together.
  assert.equal(describePlan(nyMonday, monitors, T0, "Europe/Berlin"), "Every Monday · 23:00 to 01:00 · New York time · All monitors");
  // Next stays in the reader's own time: Monday 23:00 New York is Tuesday 05:00 in Berlin.
  const nyNext = nextOccurrence(nyMonday, T0)!;
  assert.equal(describeStatus(nyMonday, T0).text, `Next · ${startPhrase(nyNext.start, T0)}`);
  // A UTC window late on Sunday stays "Every Sunday" for a Berlin reader, named UTC time.
  const sundayUtc = windowOf({ weekdays: [0], local_start: "23:30", duration_seconds: 3600, timezone: "UTC" });
  assert.equal(describePlan(sundayUtc, monitors, T0, "Europe/Berlin"), "Every Sunday · 23:30 to 00:30 · UTC time · All monitors");
  assert.equal(zoneName("America/New_York"), "New York time");
  assert.ok(sameZone("Asia/Calcutta", "Asia/Kolkata", T0));
  assert.ok(!sameZone("UTC", "Europe/Berlin", T0));
  // Cross-midnight and future once windows.
  assert.equal(rangePhrase(Date.UTC(2026, 11, 23, 23, 0), Date.UTC(2026, 11, 24, 1, 0), T0), "today 23:00 to 24 Dec 01:00");
  assert.equal(startPhrase(Date.UTC(2027, 0, 12, 8, 0), T0), "Tue 12 Jan 2027 08:00");
  assert.ok(timeZoneChoices("UTC").some((z) => z.label === "UTC (this device)"));
  // A stored zone the browser's list leaves out (Asia/Kolkata where Chromium lists Asia/Calcutta) is still offered.
  assert.ok(timeZoneChoices("UTC", "Asia/Kolkata").some((z) => z.value === "Asia/Kolkata"));
});

test("maintenance form: checks, request bodies and API refusals at their field", () => {
  const form = { ...emptyWindowForm(T0, "UTC"), name: "Nightly restart" };
  assert.equal(form.timezone, "UTC");
  assert.deepEqual(form.length, { n: "15", unit: "minutes" });
  const daily = buildWindowBody(form);
  assert.ok("body" in daily);
  assert.deepEqual(daily.body, { name: "Nightly restart", monitor_ids: null, mode: "repeating", weekdays: [0, 1, 2, 3, 4, 5, 6], local_start: "03:00", duration_seconds: 900, timezone: "UTC" });
  const weekly = buildWindowBody({ ...form, repeat: "weekly", weekdays: [5, 1], at: "23:30", length: { n: "2", unit: "hours" }, scope: "some", monitorIds: ["m1", "m2"] });
  assert.ok("body" in weekly);
  assert.deepEqual(weekly.body, { name: "Nightly restart", monitor_ids: ["m1", "m2"], mode: "repeating", weekdays: [1, 5], local_start: "23:30", duration_seconds: 7200, timezone: "UTC" });
  const once = buildWindowBody({ ...form, repeat: "once", starts: "2027-01-12T08:00", ends: "2027-01-12T12:00", scope: "all" });
  assert.ok("body" in once);
  assert.deepEqual(once.body, { name: "Nightly restart", monitor_ids: null, mode: "once", starts_at: Date.UTC(2027, 0, 12, 8, 0), ends_at: Date.UTC(2027, 0, 12, 12, 0) });
  // Problems at their fields.
  const bad = buildWindowBody({ ...form, name: " ", repeat: "weekly", weekdays: [], at: "25:00", length: { n: "30", unit: "seconds" }, timezone: "Mars/Olympus", scope: "some", monitorIds: [] });
  assert.ok("problems" in bad);
  assert.equal(bad.problems.name, "Give the window a name.");
  assert.equal(bad.problems.weekdays, "Choose at least one day.");
  assert.equal(bad.problems.at, "Starts at needs a time like 03:00.");
  assert.equal(bad.problems.length, "Lasts 1 minute or more.");
  assert.equal(bad.problems.timezone, "Choose a time zone from the list.");
  assert.equal(bad.problems.monitors, "Choose at least one monitor, or pick All monitors.");
  const onceBad = buildWindowBody({ ...form, repeat: "once", starts: "2027-01-12T12:00", ends: "2027-01-12T08:00" });
  assert.ok("problems" in onceBad && onceBad.problems.ends === "Ends must be after it starts.");
  const tooLong = buildWindowBody({ ...form, repeat: "once", starts: "2027-01-12T08:00", ends: "2028-06-12T08:00" });
  assert.ok("problems" in tooLong && tooLong.problems.ends === "A one-time window can last at most 1 year.");
  const tooLongRepeat = buildWindowBody({ ...form, length: { n: "200", unit: "hours" } });
  assert.ok("problems" in tooLongRepeat && tooLongRepeat.problems.length === "Lasts 7 days or less.");
  // API refusals: named fields go to their field, the window limit and not_active to the notice.
  assert.deepEqual(windowProblem("invalid_request", "ends_at must be after starts_at"), { field: "ends", text: "Ends must be after it starts." });
  assert.deepEqual(windowProblem("invalid_request", "weekdays must be a non-empty array of numbers 0 (Sunday) to 6 (Saturday)"), { field: "weekdays", text: "Choose at least one day." });
  assert.deepEqual(windowProblem("invalid_request", "duration_seconds must be an integer between 60 and 604800"), { field: "length", text: "Lasts 1 minute or more, up to 7 days." });
  assert.deepEqual(windowProblem("invalid_request", "monitor_ids must be null (all monitors) or a non-empty array of monitor ids").field, "monitors");
  assert.equal(windowProblem("invalid_request", "at most 20 active or upcoming maintenance windows, and 40 stored in all (ended once windows are deleted a day after they end)").field, undefined);
  assert.match(windowProblem("invalid_request", "at most 20 maintenance windows that have not ended").text, /at most 20 windows/);
  assert.equal(windowProblem("not_active", "maintenance window is not active now").field, undefined);
  // An edit form shows the stored schedule exactly.
  const stored = windowOf({ mode: "once", starts_at: Date.UTC(2027, 0, 12, 8, 0), ends_at: Date.UTC(2027, 0, 12, 12, 0), weekdays: null, local_start: null, duration_seconds: null, timezone: null, monitor_ids: ["m1"] });
  const editForm = windowFormFrom(stored, "UTC");
  assert.equal(editForm.repeat, "once");
  assert.equal(editForm.starts, "2027-01-12T08:00");
  assert.equal(editForm.ends, "2027-01-12T12:00");
  assert.equal(editForm.scope, "some");
  assert.deepEqual(editForm.monitorIds, ["m1"]);
  const storedRepeat = windowOf({ weekdays: [1, 3], local_start: "23:30", duration_seconds: 5400, timezone: "Europe/Berlin" });
  const repForm = windowFormFrom(storedRepeat, "UTC");
  assert.equal(repForm.repeat, "weekly");
  assert.deepEqual(repForm.weekdays, [1, 3]);
  assert.equal(repForm.at, "23:30");
  assert.deepEqual(repForm.length, { n: "90", unit: "minutes" });
  assert.equal(repForm.timezone, "Europe/Berlin");
  assert.ok(LENGTH_UNITS.includes("hours"));
});


test("maintenance edits send only touched fields, so opening and saving shifts nothing", () => {
  const storedOnce = windowOf({ mode: "once", starts_at: Date.UTC(2027, 0, 12, 8, 0, 14), ends_at: Date.UTC(2027, 0, 12, 12, 0, 37), weekdays: null, local_start: null, duration_seconds: null, timezone: null });
  const form = windowFormFrom(storedOnce, "UTC");
  const initial = form;
  // No changes: nothing to send.
  const same = buildWindowBody(form, { initial });
  assert.ok("body" in same);
  assert.deepEqual(same.body, {});
  // Rename only: the stored seconds and instant are not rewritten.
  const renamed = buildWindowBody({ ...form, name: "Office power work" }, { initial });
  assert.ok("body" in renamed);
  assert.deepEqual(renamed.body, { name: "Office power work" });
  // Change only the end: the start is not sent.
  const endChanged = buildWindowBody({ ...form, ends: "2027-01-12T13:00" }, { initial });
  assert.ok("body" in endChanged);
  assert.deepEqual(endChanged.body, { ends_at: Date.UTC(2027, 0, 12, 13, 0) });
  // Repeating: rename only, change time only, change zone only.
  const storedRepeat = windowOf({ weekdays: [1], local_start: "23:00", duration_seconds: 7200, timezone: "Asia/Kolkata" });
  const rform = windowFormFrom(storedRepeat, "UTC");
  const rname = buildWindowBody({ ...rform, name: "Renamed" }, { initial: rform });
  assert.ok("body" in rname);
  assert.deepEqual(rname.body, { name: "Renamed" });
  const rat = buildWindowBody({ ...rform, at: "23:30" }, { initial: rform });
  assert.ok("body" in rat);
  assert.deepEqual(rat.body, { local_start: "23:30" });
  const rzone = buildWindowBody({ ...rform, timezone: "UTC" }, { initial: rform });
  assert.ok("body" in rzone);
  assert.deepEqual(rzone.body, { timezone: "UTC" });
  // Switching between once and repeating sends the mode and the new mode's fields.
  const toOnce = buildWindowBody({ ...rform, repeat: "once", starts: "2027-02-01T08:00", ends: "2027-02-01T09:00" }, { initial: rform });
  assert.ok("body" in toOnce);
  assert.deepEqual(toOnce.body, { mode: "once", starts_at: Date.UTC(2027, 1, 1, 8, 0), ends_at: Date.UTC(2027, 1, 1, 9, 0) });
  const toDaily = buildWindowBody({ ...form, repeat: "daily", at: "04:00", length: { n: "30", unit: "minutes" }, timezone: "UTC" }, { initial: form });
  assert.ok("body" in toDaily);
  assert.deepEqual(toDaily.body, { mode: "repeating", weekdays: [0, 1, 2, 3, 4, 5, 6], local_start: "04:00", duration_seconds: 1800, timezone: "UTC" });
});

test("a window whose monitors were deleted can still be saved; ids that are gone are dropped", () => {
  const stored = windowOf({ monitor_ids: ["gone1", "m1"] });
  const form = windowFormFrom(stored, "UTC");
  const known = ["m1", "m2", "m3"];
  // Renaming does not touch the monitor choice: nothing about monitors is sent, so the deleted id never blocks it.
  const renamed = buildWindowBody({ ...form, name: "Renamed" }, { initial: form, knownMonitorIds: known });
  assert.ok("body" in renamed);
  assert.deepEqual(renamed.body, { name: "Renamed" });
  // Choosing another monitor drops the deleted id and keeps the existing ones.
  const added = buildWindowBody({ ...form, monitorIds: ["gone1", "m1", "m3"] }, { initial: form, knownMonitorIds: known });
  assert.ok("body" in added);
  assert.deepEqual(added.body, { monitor_ids: ["m1", "m3"] });
  // When only deleted monitors are left, the person is asked to choose.
  const noneLeft = buildWindowBody({ ...form, monitorIds: ["gone1", "gone2"] }, { initial: form, knownMonitorIds: known });
  assert.ok("problems" in noneLeft);
  assert.equal(noneLeft.problems.monitors, "The monitors this window chose were deleted. Choose at least one monitor, or pick All monitors.");
  // A new window with no monitor chosen asks plainly.
  const fresh = buildWindowBody({ ...emptyWindowForm(T0, "UTC"), name: "X", scope: "some", monitorIds: [] });
  assert.ok("problems" in fresh && fresh.problems.monitors === "Choose at least one monitor, or pick All monitors.");
  // The API's own refusal of an unknown monitor has its own message at the field.
  assert.deepEqual(windowProblem("invalid_request", "monitor_ids contains an unknown monitor"), { field: "monitors", text: "One of the chosen monitors no longer exists. Choose again." });
  assert.match(windowProblem("not_found", "maintenance window not found").text, /no longer exists/);
});

test("sign-out handling: the epoch moves, stale answers are dropped and a failure has a reason", () => {
  // A signed-in model; a list request starts in its epoch.
  let { model } = applySessionState(INITIAL_MODEL, refreshSucceeded());
  const started = model.epoch;
  assert.equal(answerAccepted(model, started), true);
  // Signing out moves the epoch on and clears the page.
  const out = applySessionState(model, signedOut());
  assert.equal(out.cleared, true);
  model = out.model;
  assert.equal(model.epoch, started + 1);
  // The answer to the request that started before signing out is dropped.
  assert.equal(answerAccepted(model, started), false);
  assert.equal(answerAccepted(model, model.epoch), true);
  // Other transitions do not move the epoch or clear data.
  const back = applySessionState(model, refreshSucceeded());
  assert.equal(back.cleared, false);
  assert.equal(back.model.epoch, model.epoch);
  // A failed sign-out returns a reason, never undefined; a successful one returns undefined.
  const failed = signOutWith(async () => {
    throw new Error("offline");
  }, () => "Canary could not be reached.");
  return failed.then(async (reason) => {
    assert.equal(reason, "Canary could not be reached.");
    assert.ok(await signOutWith(async () => {}, () => "unused") === undefined);
    // Even an empty description leaves a reason to show.
    const empty = await signOutWith(async () => {
      throw new Error("x");
    }, () => "");
    assert.ok(typeof empty === "string" && empty.length > 0);
  });
});


test("every change of a window's schedule or monitors sends exactly the fields it changes", () => {
  const known = ["m1", "m2", "m3"];
  const weekly = windowOf({ weekdays: [1], local_start: "03:00", duration_seconds: 900, timezone: "UTC", monitor_ids: ["m1"] });
  const weeklyForm = windowFormFrom(weekly, "UTC");
  const once = windowOf({ mode: "once", starts_at: Date.UTC(2027, 1, 1, 8, 0), ends_at: Date.UTC(2027, 1, 1, 9, 0), weekdays: null, local_start: null, duration_seconds: null, timezone: null, monitor_ids: null });
  const onceForm = windowFormFrom(once, "UTC");
  const daily = windowOf({ weekdays: [0, 1, 2, 3, 4, 5, 6], local_start: "03:00", duration_seconds: 900, timezone: "UTC", monitor_ids: null });
  const dailyForm = windowFormFrom(daily, "UTC");
  const all = [0, 1, 2, 3, 4, 5, 6];

  const plan = (stored: typeof weekly, initial: ReturnType<typeof windowFormFrom>, next: ReturnType<typeof windowFormFrom>) => {
    const p = windowSavePlan(next, { initial, existing: stored, knownMonitorIds: known });
    assert.ok(!("problems" in p), JSON.stringify(p));
    return p;
  };
  // Weekly Monday → every day: the weekdays change and are sent (this was the blocker).
  const toDaily = plan(weekly, weeklyForm, { ...weeklyForm, repeat: "daily" });
  assert.equal(toDaily.request, "update");
  assert.deepEqual("body" in toDaily ? toDaily.body : null, { weekdays: all });
  // Every day → weekly on chosen days.
  const toWeekly = plan(daily, dailyForm, { ...dailyForm, repeat: "weekly", weekdays: [2, 4] });
  assert.deepEqual("body" in toWeekly ? toWeekly.body : null, { weekdays: [2, 4] });
  // Changing one weekday.
  const day = plan(weekly, weeklyForm, { ...weeklyForm, weekdays: [1, 5] });
  assert.deepEqual("body" in day ? day.body : null, { weekdays: [1, 5] });
  // Changing the time, the length, the zone.
  const at = plan(weekly, weeklyForm, { ...weeklyForm, at: "04:30" });
  assert.deepEqual("body" in at ? at.body : null, { local_start: "04:30" });
  const len = plan(weekly, weeklyForm, { ...weeklyForm, length: { n: "30", unit: "minutes" } });
  assert.deepEqual("body" in len ? len.body : null, { duration_seconds: 1800 });
  const zone = plan(weekly, weeklyForm, { ...weeklyForm, timezone: "Europe/Berlin" });
  assert.deepEqual("body" in zone ? zone.body : null, { timezone: "Europe/Berlin" });
  // Monitors: all → chosen, chosen → all, and one choice for another.
  const toSome = plan(daily, dailyForm, { ...dailyForm, scope: "some", monitorIds: ["m1", "m2"] });
  assert.deepEqual("body" in toSome ? toSome.body : null, { monitor_ids: ["m1", "m2"] });
  const toAll = plan(weekly, weeklyForm, { ...weeklyForm, scope: "all" });
  assert.deepEqual("body" in toAll ? toAll.body : null, { monitor_ids: null });
  const swap = plan(weekly, weeklyForm, { ...weeklyForm, monitorIds: ["m1", "m3"] });
  assert.deepEqual("body" in swap ? swap.body : null, { monitor_ids: ["m1", "m3"] });
  // Once → daily and weekly; daily and weekly → once.
  const onceToDaily = plan(once, onceForm, { ...onceForm, repeat: "daily", at: "03:00", length: { n: "15", unit: "minutes" }, timezone: "UTC" });
  assert.deepEqual("body" in onceToDaily ? onceToDaily.body : null, { mode: "repeating", weekdays: all, local_start: "03:00", duration_seconds: 900, timezone: "UTC" });
  const onceToWeekly = plan(once, onceForm, { ...onceForm, repeat: "weekly", weekdays: [3], at: "23:00", length: { n: "2", unit: "hours" }, timezone: "Europe/Berlin" });
  assert.deepEqual("body" in onceToWeekly ? onceToWeekly.body : null, { mode: "repeating", weekdays: [3], local_start: "23:00", duration_seconds: 7200, timezone: "Europe/Berlin" });
  const dailyToOnce = plan(daily, dailyForm, { ...dailyForm, repeat: "once", starts: "2027-02-01T08:00", ends: "2027-02-01T09:00" });
  assert.deepEqual("body" in dailyToOnce ? dailyToOnce.body : null, { mode: "once", starts_at: Date.UTC(2027, 1, 1, 8, 0), ends_at: Date.UTC(2027, 1, 1, 9, 0) });
  const weeklyToOnce = plan(weekly, weeklyForm, { ...weeklyForm, repeat: "once", starts: "2027-02-01T08:00", ends: "2027-02-01T09:00" });
  assert.deepEqual("body" in weeklyToOnce ? weeklyToOnce.body : null, { mode: "once", starts_at: Date.UTC(2027, 1, 1, 8, 0), ends_at: Date.UTC(2027, 1, 1, 9, 0) });
  // A switch with another change sends both.
  const both = plan(weekly, weeklyForm, { ...weeklyForm, name: "Renamed", repeat: "daily" });
  assert.deepEqual("body" in both ? both.body : null, { name: "Renamed", weekdays: all });
  // Changing only the name of a once window sends only the name.
  const rename = plan(once, onceForm, { ...onceForm, name: "Renamed" });
  assert.deepEqual("body" in rename ? rename.body : null, { name: "Renamed" });
  // Truly equal: nothing to send.
  const same = plan(weekly, weeklyForm, { ...weeklyForm });
  assert.deepEqual(same, { request: "none" });
});

test("once windows that cannot be shown exactly can still be renamed", () => {
  // Ended in the minute it started: stored 12:00:10 to 12:00:50, shown as 12:00 to 12:00.
  const sameMinute = windowOf({ mode: "once", starts_at: Date.UTC(2027, 0, 12, 12, 0, 10), ends_at: Date.UTC(2027, 0, 12, 12, 0, 50), weekdays: null, local_start: null, duration_seconds: null, timezone: null });
  const f1 = windowFormFrom(sameMinute, "UTC");
  assert.equal(f1.starts, f1.ends);
  const p1 = windowSavePlan({ ...f1, name: "Renamed" }, { initial: f1, existing: sameMinute });
  assert.deepEqual(p1, { request: "update", body: { name: "Renamed" }, refreshMonitors: true });
  // A window from the first 02:50 to the second 02:10 when clocks go back: the minute strings compare backwards.
  const fallBack = windowOf({ mode: "once", starts_at: Date.UTC(2027, 9, 31, 0, 50), ends_at: Date.UTC(2027, 9, 31, 1, 10), weekdays: null, local_start: null, duration_seconds: null, timezone: null });
  const f2 = windowFormFrom(fallBack, "UTC");
  const p2 = windowSavePlan({ ...f2, name: "Renamed" }, { initial: f2, existing: fallBack });
  assert.deepEqual(p2, { request: "update", body: { name: "Renamed" }, refreshMonitors: true });
  // Changing a time does check the pair against the stored other end.
  const p3 = windowSavePlan({ ...f1, starts: "2027-01-12T11:00" }, { initial: f1, existing: sameMinute });
  assert.deepEqual(p3, { request: "update", body: { starts_at: Date.UTC(2027, 0, 12, 11, 0) }, refreshMonitors: true });
  // Changing a time to after the stored end is refused, against the exact stored end.
  const p4 = windowSavePlan({ ...f1, starts: "2027-01-12T13:00" }, { initial: f1, existing: sameMinute });
  assert.ok("problems" in p4 && p4.problems.ends === "Ends must be after it starts.");
});

test("applying what a random edit sends gives back exactly the schedule the form shows", () => {
  const zones = ["UTC", "Europe/Berlin", "America/New_York", "Asia/Kolkata"];
  const known = ["m1", "m2", "m3"];
  let seed = 20261223;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)];
  const day = () => `2027-0${1 + Math.floor(rnd() * 8)}-1${Math.floor(rnd() * 9)}T${String(Math.floor(rnd() * 20)).padStart(2, "0")}:${pick(["00", "15", "30", "45"])}`;
  const makeForm = () => {
    const repeat = pick(["once", "daily", "weekly"] as const);
    const days = [...new Set(Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => Math.floor(rnd() * 7)))];
    if (repeat === "weekly" && days.length === 7) days.pop();
    const starts = day();
    let ends = day();
    if (new Date(ends).getTime() <= new Date(starts).getTime()) ends = day().replace("T", "T") + "";
    if (new Date(ends).getTime() <= new Date(starts).getTime()) ends = starts.slice(0, 11) + "23:45";
    const scope = pick(["all", "some"] as const);
    return {
      name: pick(["Nightly restart", "Weekly updates", "Office power work", "Patch"]),
      repeat,
      starts,
      ends,
      weekdays: repeat === "weekly" ? days : [0],
      at: pick(["00:00", "03:00", "12:30", "23:30"]),
      length: pick([{ n: "15", unit: "minutes" as const }, { n: "2", unit: "hours" as const }, { n: "48", unit: "hours" as const }]),
      timezone: pick(zones),
      scope,
      monitorIds: scope === "some" ? [...new Set([pick(known), ...(rnd() > 0.5 ? [pick(known)] : [])])] : [],
    };
  };
  const storedFrom = (f: ReturnType<typeof makeForm>) => {
    const built = buildWindowBody(f, { knownMonitorIds: known });
    assert.ok("body" in built);
    const b = built.body as Record<string, unknown>;
    return windowOf({
      name: b.name as string,
      monitor_ids: b.monitor_ids as string[] | null,
      mode: b.mode as "once" | "repeating",
      starts_at: (b.starts_at as number | undefined) ?? null,
      ends_at: (b.ends_at as number | undefined) ?? null,
      weekdays: (b.weekdays as number[] | undefined) ?? null,
      local_start: (b.local_start as string | undefined) ?? null,
      duration_seconds: (b.duration_seconds as number | undefined) ?? null,
      timezone: (b.timezone as string | undefined) ?? null,
    });
  };
  for (let i = 0; i < 400; i++) {
    const opened = makeForm();
    const stored = storedFrom(opened);
    const initial = windowFormFrom(stored, "UTC");
    const next = makeForm();
    const p = windowSavePlan(next, { initial, existing: stored, knownMonitorIds: known });
    assert.ok(!("problems" in p), JSON.stringify({ next, p }));
    // Apply what was sent as the API does: set fields, and a mode switch clears the other mode's fields.
    const applied = { ...stored };
    const body = "body" in p ? p.body : {};
    for (const [k, v] of Object.entries(body)) (applied as unknown as Record<string, unknown>)[k] = v;
    if (body.mode === "once") Object.assign(applied, { weekdays: null, local_start: null, duration_seconds: null, timezone: null });
    if (body.mode === "repeating") Object.assign(applied, { starts_at: null, ends_at: null });
    // What the form shows, as the API would store it.
    const expected = storedFrom(next);
    const shown = windowFormFrom(applied, "UTC");
    assert.equal(applied.name, expected.name);
    assert.deepEqual(applied.monitor_ids === null ? null : [...applied.monitor_ids].sort(), expected.monitor_ids === null ? null : [...expected.monitor_ids].sort());
    assert.equal(applied.mode, expected.mode);
    if (expected.mode === "once") {
      assert.equal(applied.starts_at, expected.starts_at);
      assert.equal(applied.ends_at, expected.ends_at);
    } else {
      assert.deepEqual(applied.weekdays, expected.weekdays);
      assert.equal(applied.local_start, expected.local_start);
      assert.equal(applied.duration_seconds, expected.duration_seconds);
      assert.equal(applied.timezone, expected.timezone);
      assert.equal(shown.at, next.at);
      assert.equal(shown.timezone, next.timezone);
    }
    assert.equal(shown.name, next.name);
  }
});

test("long windows state their length; the list knows when the next start or end passes", () => {
  assert.equal(lengthPhrase(48 * 3600), `48${NBSP}h`);
  assert.equal(lengthPhrase(36 * 3600), `36${NBSP}h`);
  assert.equal(lengthPhrase(7 * 86_400), `7${NBSP}d`);
  const monitors = [monitor({ id: "m1", name: "API" })];
  assert.equal(describePlan(windowOf({ local_start: "03:00", duration_seconds: 48 * 3600 }), monitors, T0, "UTC"), `Every day · 03:00, for 48${NBSP}h · All monitors`);
  assert.equal(describePlan(windowOf({ weekdays: [1], local_start: "12:00", duration_seconds: 36 * 3600 }), monitors, T0, "UTC"), `Every Monday · 12:00, for 36${NBSP}h · All monitors`);
  assert.equal(describePlan(windowOf({ local_start: "03:00", duration_seconds: 7 * 86_400 }), monitors, T0, "UTC"), `Every day · 03:00, for 7${NBSP}d · All monitors`);
  assert.equal(describePlan(windowOf({ local_start: "03:00", duration_seconds: 900 }), monitors, T0, "UTC"), "Every day · 03:00 to 03:15 · All monitors");
  // The next moment a row changes: a running window's end, else the next start; the earliest of all.
  const start1 = T0 + 5_000;
  const start2 = T0 + 3_000;
  const end1 = T0 + 2_000;
  const windows = [
    windowOf({ id: "a", mode: "once", starts_at: start1, ends_at: start1 + 60_000 }),
    windowOf({ id: "b", current: { starts_at: T0 - 1000, ends_at: end1 } }),
    windowOf({ id: "c", weekdays: [new Date(start2).getUTCDay()], local_start: `${String(new Date(start2).getUTCHours()).padStart(2, "0")}:${String(new Date(start2).getUTCMinutes()).padStart(2, "0")}`, duration_seconds: 600 }),
  ];
  assert.equal(nextBoundary(windows, T0), end1);
  // Once that start has passed, the running window is gone and the next start is chosen.
  assert.equal(nextBoundary(windows, end1 + 1000), start1);
  assert.equal(nextBoundary([], T0), null);
});

test("changing Starts or Ends clears the shared error; the save request refreshes monitors only on success", async () => {
  const form = emptyWindowForm(T0, "UTC");
  const problems = { starts: "Choose when the window starts.", ends: "Ends must be after it starts.", name: "Give the window a name.", monitors: "Choose at least one monitor, or pick All monitors." };
  const a = changeWindowForm(form, problems, "starts", "2027-01-01T08:00");
  assert.equal(a.problems.ends, undefined);
  assert.equal(a.problems.starts, undefined);
  assert.equal(a.problems.name, "Give the window a name.");
  const b = changeWindowForm(form, problems, "ends", "2027-01-01T09:00");
  assert.equal(b.problems.ends, undefined);
  assert.equal(b.problems.starts, undefined);
  const c = changeWindowForm(form, problems, "name", "X");
  assert.equal(c.problems.name, undefined);
  assert.ok(c.problems.ends);
  const d = changeWindowForm(form, problems, "monitorIds", ["m1"]);
  assert.equal(d.problems.monitors, undefined);
  assert.equal(d.form.monitorIds[0], "m1");
  // Saving: the request goes out, then the monitors are read again; a failure does not refresh.
  const calls: string[] = [];
  await saveWindowRequest({ create: async () => calls.push("create"), update: async () => calls.push("update"), refresh: () => calls.push("refresh") }, { request: "create", body: { name: "X" }, refreshMonitors: true });
  assert.deepEqual(calls, ["create", "refresh"]);
  calls.length = 0;
  await saveWindowRequest({ create: async () => calls.push("create"), update: async () => calls.push("update"), refresh: () => calls.push("refresh") }, { request: "update", body: { name: "X" }, refreshMonitors: true });
  assert.deepEqual(calls, ["update", "refresh"]);
  calls.length = 0;
  await assert.rejects(saveWindowRequest({ create: async () => { throw new Error("no"); }, update: async () => {}, refresh: () => calls.push("refresh") }, { request: "create", body: {}, refreshMonitors: true }));
  assert.deepEqual(calls, []);
});

test("the page controller drops stale lists, clears data on sign-out, queues refreshes, aborts and reports a failed sign-out", async () => {
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const m1 = monitor({ id: "m1", name: "One" });
  const m2 = monitor({ id: "m2", name: "Two" });

  // 1. A slow list that answers after signing out is dropped, and the request is aborted.
  const d1 = deferred<ApiMonitor[]>();
  let signals: (AbortSignal | undefined)[] = [];
  const c1 = new AppController({
    monitors: (signal) => {
      signals.push(signal);
      return d1.promise;
    },
    signOut: async () => {},
    describe: () => "failed",
  });
  const p1 = c1.refresh();
  c1.applySession(signedOut());
  assert.equal(signals[0]?.aborted, true, "sign-out aborts the request in flight");
  d1.resolve([m1]);
  await p1;
  assert.equal(c1.model.state.auth, "out");
  assert.equal(c1.data.monitors, undefined, "stale list is not shown");

  // 2. Signing out clears the list already shown.
  const c2 = new AppController({ monitors: async () => [m1], signOut: async () => {}, describe: () => "failed" });
  await c2.refresh();
  assert.equal(c2.model.state.auth, "in");
  assert.equal(c2.data.monitors?.[0].id, "m1");
  assert.equal(await c2.signOut(), undefined);
  assert.equal(c2.model.state.auth, "out");
  assert.deepEqual(c2.data, {}, "sign-out clears the page's data");

  // 3. A refresh asked for while one is running is queued and runs when the first finishes.
  const first = deferred<ApiMonitor[]>();
  let calls = 0;
  const c3 = new AppController({
    monitors: async () => {
      calls++;
      return calls === 1 ? first.promise : [m2];
    },
    signOut: async () => {},
    describe: () => "failed",
  });
  const r1 = c3.refresh();
  const r2 = c3.refresh();
  first.resolve([m1]);
  await Promise.all([r1, r2]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls, 2, "the queued refresh ran");
  assert.equal(c3.data.monitors?.[0].id, "m2");

  // 4. A failed sign-out keeps the session and the data, and returns the reason.
  const c4 = new AppController({
    monitors: async () => [m1],
    signOut: async () => {
      throw new Error("offline");
    },
    describe: () => "Canary could not be reached.",
  });
  await c4.refresh();
  const reason = await c4.signOut();
  assert.equal(reason, "Canary could not be reached.");
  assert.equal(c4.model.state.auth, "in");
  assert.equal(c4.data.monitors?.[0].id, "m1");

  // 5. Signing in again after a sign-out starts a new request at once while the old one is still hanging.
  const hung = deferred<ApiMonitor[]>();
  signals = [];
  let n = 0;
  const c5 = new AppController({
    monitors: (signal) => {
      signals.push(signal);
      n++;
      return n === 1 ? hung.promise : Promise.resolve([m2]);
    },
    signOut: async () => {},
    describe: () => "failed",
  });
  const old = c5.refresh();
  assert.equal(await c5.signOut(), undefined);
  c5.applySession(dialogSignedIn());
  await c5.refresh();
  assert.equal(n, 2, "the new request started without waiting for the hung one");
  assert.equal(c5.model.state.auth, "in");
  assert.equal(c5.data.monitors?.[0].id, "m2");
  // The hung request finally failing changes nothing.
  hung.reject(new ApiError(0, "aborted", "The request was cancelled."));
  await old;
  assert.equal(c5.model.state.auth, "in");
  assert.equal(c5.data.monitors?.[0].id, "m2");
});


test("the client needs nothing newer than Safari 16.4: no AbortSignal.any or timeout, no newer helpers", () => {
  const root = join(import.meta.dirname, "..", "src", "client");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name)) files.push(path);
    }
  };
  walk(root);
  const banned = ["AbortSignal.any", "AbortSignal.timeout", "Object.groupBy", "Map.groupBy", "Promise.withResolvers", "URL.canParse", "isWellFormed", "toSorted", "toReversed", "toSpliced"];
  for (const file of files) {
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const name of banned) assert.ok(!text.includes(name), `${file} uses ${name}`);
  }
  // The API call carries its own timeout and cancel through one AbortController.
  assert.ok(files.some((f) => f.endsWith("lib/api.ts")));
});

test("the API call's 20-second limit and cancel cover the whole answer, body included", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalAny = Object.getOwnPropertyDescriptor(AbortSignal, "any");
  const originalTimeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
  Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true });
  Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true });
  const hanging = () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // 1. A response whose headers arrive and whose body never ends is reported offline at 20 s.
    (globalThis as unknown as { fetch: unknown }).fetch = async () => hanging();
    const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
    const settled = async (p: Promise<unknown>): Promise<"pending" | "ok" | unknown> => {
      let state: "pending" | "ok" | unknown = "pending";
      p.then(() => { state = "ok"; }, (e: unknown) => { state = e; });
      await flush();
      return state;
    };
    const p1 = api.monitors();
    await flush();
    assert.equal(await settled(p1), "pending", "not settled before the limit");
    t.mock.timers.tick(20_000);
    const r1 = await settled(p1);
    assert.ok(r1 instanceof ApiError && r1.code === "offline", "a hanging body is offline at 20 s");
    // 2. A request that never answers at all is reported offline at 20 s.
    (globalThis as unknown as { fetch: unknown }).fetch = () => new Promise(() => {});
    const p2 = api.monitors();
    t.mock.timers.tick(20_000);
    const r2 = await settled(p2);
    assert.ok(r2 instanceof ApiError && r2.code === "offline", "a request that never answers is offline at 20 s");
    // 3. A body cut off by the network is a lost connection, never an empty answer.
    (globalThis as unknown as { fetch: unknown }).fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"monitors": ['));
            controller.error(new Error("network stopped"));
          },
        }),
        { status: 200 },
      );
    await assert.rejects(api.monitors(), (error: unknown) => error instanceof ApiError && error.code === "offline");
    // 3b. A refusal whose reason body stops halfway is still a refusal (its status), never an uncertain save.
    (globalThis as unknown as { fetch: unknown }).fetch = async () => new Response(new ReadableStream({ start() {} }), { status: 400 });
    const p3b = api.monitors();
    await flush();
    t.mock.timers.tick(20_000);
    const r3b = await settled(p3b);
    assert.ok(r3b instanceof ApiError && r3b.status === 400 && r3b.code === "http_error", "a refusal whose body is lost is still a refusal");
    // 4. Cancelling aborts at once, without waiting for the limit, even while the body is being read.
    (globalThis as unknown as { fetch: unknown }).fetch = async () => hanging();
    const cancel = new AbortController();
    const p3 = api.monitors(cancel.signal);
    await Promise.resolve();
    await Promise.resolve();
    cancel.abort();
    await assert.rejects(p3, (error: unknown) => error instanceof ApiError && error.code === "aborted");
  } finally {
    t.mock.timers.reset();
    (globalThis as unknown as { fetch: unknown }).fetch = originalFetch;
    if (originalAny) Object.defineProperty(AbortSignal, "any", originalAny);
    if (originalTimeout) Object.defineProperty(AbortSignal, "timeout", originalTimeout);
  }
});

test("clock skew has the right sign, ignores a wrong or old Date header, and automatic read failures stay quiet", () => {
  // Server clock 5 minutes behind this device: skew is negative and the server's now is 5 minutes earlier.
  const client = Date.UTC(2027, 0, 12, 12, 0);
  const skew = serverSkew(client - 300_000, client);
  assert.equal(skew, -300_000);
  assert.equal(serverNow(client, skew), client - 300_000);
  // Server clock ahead: positive.
  assert.equal(serverNow(client, serverSkew(client + 120_000, client)), client + 120_000);
  // Missing, unreadable or more than 5 minutes off: ignored, the device clock is used unchanged.
  assert.equal(serverSkew(null, client), 0);
  assert.equal(serverSkew(client + 10 * 60_000, client), 0);
  assert.equal(serverSkew(client - 10 * 60_000, client), 0);
  assert.equal(serverNow(client, 0), client);
  // Automatic reads of the windows: an ended session goes through the quiet refresh; other errors are load problems.
  assert.equal(autoReadFailure({ status: 401 }), "refresh");
  assert.equal(autoReadFailure({ status: 500 }), "problem");
  assert.equal(autoReadFailure(new Error("offline")), "problem");
  assert.equal(autoReadFailure(null), "problem");
  // Copy badge only while public status is on.
  assert.equal(showsBadge("status"), true);
  assert.equal(showsBadge("details"), true);
  assert.equal(showsBadge("off"), false);
  assert.equal(showsBadge(undefined), false);
});

test("the maintenance page and the side page wire the tested helpers in place", () => {
  const root = join(import.meta.dirname, "..", "src", "client", "ui");
  const maintenance = readFileSync(join(root, "maintenance.tsx"), "utf8");
  // The list reads the windows again when the next start or end passes, on the server's clock.
  assert.ok(maintenance.includes("nextRefreshDelay(windows, serverNow(Date.now(), skew))"), "boundary refresh scheduled");
  assert.ok(maintenance.includes("setTimeout(again,"), "the scheduled read is started");
  // Save passes the values the form opened with.
  assert.ok(maintenance.includes("planWindowSave(v!, isEdit ? initial : null, existing ?? undefined, monitors)"), "opened values passed to Save");
  // Automatic reads keep a cancelled sign-in dialog closed.
  assert.ok(maintenance.includes('autoReadFailure(error) === "refresh"'), "automatic 401 uses the quiet refresh");
  const side = readFileSync(join(root, "side.tsx"), "utf8");
  assert.ok(side.includes("showsBadge(visibility)"), "Copy badge follows public visibility");
  assert.ok(side.includes("createHistoryReader(\n      () => api.history(m.id),"), "the history is read through the tested reader");
  assert.ok(side.includes("return () => r.close();\n  }, [m.id]);"), "answers for another monitor are dropped");
  assert.ok(side.includes('extra.state === "ok" && extra.for === data.updatedAt ? newestChangeKey(extra.value.changes) : undefined'), "only this refresh's Changes list counts for the key");
  assert.ok(side.includes("r.see({ kind, change: newestChange, refresh: data.updatedAt })") && side.includes("}, [m.id, kind, newestChange, data.updatedAt]);"), "the key is the state, the newest change and its refresh");
  assert.ok(side.includes("historyWordsState({ state: history.kind, latest: history.latest }, { state: kind, latest: last?.status }, historyReadPending(history, readSeq, kind))"), "saved state counts only while a newer read is pending");
  // The Changes list is noted with the refresh it was asked for, and each read with the state it was read for.
  assert.ok(side.includes("const asked = data.updatedAt;") && side.includes('setExtra({ state: "ok", value, for: asked })'), "the list is noted with its own refresh");
  assert.ok(
    side.includes("if (!r.see({ kind, change: newestChange, refresh: data.updatedAt })) return;\n    // The answer arrives later, so the state it was read for is noted now.\n    readFor.current = { kind, latest: m.results.at(-1)?.status };\n    setReadSeq(r.seq);"),
    "a started read notes its state and its number",
  );
  assert.ok(side.includes('historyView("hours", { ...history.value, created_at: m.created_at, state: historyWords.state, latest: historyWords.latest }'), "hourly strip gets the history data and the current state");
  assert.ok(side.includes('historyView("days", { ...history.value, created_at: m.created_at, state: historyWords.state, latest: historyWords.latest }'), "daily strip gets the history data and the current state");
  assert.ok(side.includes('history.state === "failed" ?') && side.includes("The longer history could not be loaded."), "a failed history read shows an error, not strips that could say No failures");
});

test("window edits use the stored exact end when only Starts changes; save plans and refresh delays", () => {
  // Stored 12:00:10 to 12:01:50, shown as 12:00 to 12:01. Setting Starts to 12:01 is valid against 12:01:50.
  const stored = windowOf({ mode: "once", starts_at: Date.UTC(2027, 0, 12, 12, 0, 10), ends_at: Date.UTC(2027, 0, 12, 12, 1, 50), weekdays: null, local_start: null, duration_seconds: null, timezone: null });
  const form = windowFormFrom(stored, "UTC");
  const ok = buildWindowBody({ ...form, starts: "2027-01-12T12:01" }, { initial: form, existing: stored });
  assert.deepEqual(ok, { body: { starts_at: Date.UTC(2027, 0, 12, 12, 1) } });
  const bad = buildWindowBody({ ...form, starts: "2027-01-12T12:02" }, { initial: form, existing: stored });
  assert.ok("problems" in bad && bad.problems.ends === "Ends must be after it starts.");
  // The save plan gets the opened values: renaming sends the name only; without them it would be a create.
  const rename = planWindowSave({ ...form, name: "Renamed" }, form, stored, []);
  assert.deepEqual(rename, { request: "update", body: { name: "Renamed" }, refreshMonitors: true });
  const fresh = planWindowSave(form, null, undefined, []);
  assert.ok("request" in fresh && fresh.request === "create");
  // The list reads again when the next start or end passes.
  const now = T0;
  const startsIn5s = windowOf({ mode: "once", starts_at: now + 5000, ends_at: now + 60_000 });
  assert.equal(nextRefreshDelay([startsIn5s], now), 5050);
  const running = windowOf({ current: { starts_at: now - 1000, ends_at: now + 2000 } });
  assert.equal(nextRefreshDelay([running], now), 2050);
  assert.equal(nextRefreshDelay([windowOf({ mode: "once", starts_at: now - 60_000, ends_at: now - 1000 })], now), null);
  // A length just over a day is exact, not rounded.
  assert.equal(lengthPhrase(86_461), `1${NBSP}d 1${NBSP}min 1${NBSP}s`);
  assert.equal(lengthPhrase(86_401), `1${NBSP}d 1${NBSP}s`);
  assert.equal(lengthPhrase(86_460), `1${NBSP}d 1${NBSP}min`);
  assert.equal(lengthPhrase(90_061), `1${NBSP}d 1${NBSP}h 1${NBSP}min 1${NBSP}s`);
  assert.equal(lengthPhrase(5400), `1${NBSP}h 30${NBSP}min`);
  assert.equal(lengthPhrase(86_400), `24${NBSP}h`);
  // A fast device clock does not make a once window read Ended before it has ended.
  const soon = windowOf({ mode: "once", starts_at: T0 + 5000, ends_at: T0 + 3_600_000 });
  assert.equal(describeStatus(soon, T0).text, "Next · today 10:13");
  assert.equal(describeStatus(soon, T0 + 8000).kind, "running");
  assert.equal(describeStatus(soon, T0 + 3_600_001).text, "Ended");
});

test("controller: a check shows its result; one that outlives a sign-out or its monitor changes nothing", async () => {
  const fresh = monitor({ id: "m1", state: null });
  let list = [fresh];
  let reads = 0;
  const settle = () => new Promise((r) => setTimeout(r, 0));
  let resolveCheck!: (checked: ApiCheck) => void;
  const answer = (m: ApiMonitor, status: "up" | "down" = "up") => resolveCheck({ result: { at: 5, status, message: "HTTP 503", latency_ms: null }, monitor: m });
  let refuse!: (e: unknown) => void;
  const c = new AppController({
    monitors: async () => (reads++, list),
    check: () => new Promise((resolve, reject) => void ([resolveCheck, refuse] = [resolve, reject])),
    signOut: async () => {},
    describe: () => "failed",
  });
  await c.refresh();
  const checked = c.check("m1");
  assert.deepEqual(c.data.checking, ["m1"]);
  list = [monitor({ id: "m1", state: "up" })];
  answer(list[0]);
  await checked;
  assert.deepEqual([c.data.checking, c.data.monitors?.[0].state], [[], "up"]);
  await settle();
  assert.equal(reads, 2, "the list is read again, and the side page's changes with it");

  const before = c.check("m1");
  list = [monitor({ id: "m1", state: "up", url: "https://new.example.com/", rev: "r3" })];
  c.put(list[0]);
  const shown = new Set<unknown>();
  c.onChange = () => shown.add(c.data.monitors?.[0].url);
  answer(monitor({ id: "m1", state: "up", url: "https://old.example.com/", rev: "r2" }), "down");
  await before;
  await settle();
  assert.deepEqual([...shown], ["https://new.example.com/"], "an answer from before an edit is never shown");
  assert.equal(c.data.failed?.m1?.rev, "r2", "and its failure belongs to the monitor as it was then");
  c.onChange = undefined;

  const [first, resolveFirst] = [c.check("m1"), resolveCheck];
  const second = c.check("m1");
  resolveFirst({ result: null, monitor: list[0] });
  await first;
  assert.deepEqual(c.data.checking, ["m1"], "the second check is still out");
  answer(list[0]);
  await second;
  assert.deepEqual(c.data.checking, []);

  // Nothing is stored about a failure, so the page keeps it, for each monitor by itself.
  const other = monitor({ id: "m2", state: null, rev: "r7" });
  list = [list[0], other];
  await c.refresh();
  const [down, resolveDown] = [c.check("m2"), resolveCheck];
  const meanwhile = c.check("m1");
  answer(list[0]);
  await meanwhile;
  // A scheduled result came between the page's last read and the check.
  list = [list[0], { ...other, state: "up", rev: "r8" }];
  resolveDown({ result: { at: 5, status: "down", message: "HTTP 503", latency_ms: null }, monitor: list[1] });
  await down;
  await settle();
  assert.deepEqual([c.data.failed?.m2?.rev, c.data.failed?.m2?.result.message], ["r8", "HTTP 503"], "also when another monitor was checked meanwhile");
  assert.equal(c.data.monitors?.[1].rev, "r8");
  const again = c.check("m1");
  answer(list[0]);
  await again;
  assert.equal(c.data.failed?.m2?.rev, "r8");
  const passes = c.check("m2");
  assert.equal(c.data.failed?.m2, undefined);
  answer(other);
  await passes;
  c.drop("m2");
  list = [list[0]];
  await settle();

  // The address is changed while a check is out, and the check after the save fails first.
  const old = list[0];
  const [slow, resolveSlow] = [c.check("m1"), resolveCheck];
  list = [{ ...old, rev: "r9" }];
  c.put(list[0]);
  const last = c.check("m1");
  answer(list[0], "down");
  await last;
  resolveSlow({ result: { at: 4, status: "down", message: "HTTP 502", latency_ms: null }, monitor: old });
  await slow;
  await settle();
  assert.deepEqual([c.data.failed?.m1?.rev, c.data.failed?.m1?.result.message], ["r9", "HTTP 503"], "a late answer does not replace the failure of the last check");

  const failed = c.check("m1");
  refuse(new ApiError(0, "offline", "x"));
  await assert.rejects(failed);
  assert.deepEqual([c.data.checking, c.data.monitors?.length], [[], 1], "a failed check leaves the list");

  const deleted = c.check("m1");
  c.drop("m1");
  list = [];
  answer(fresh);
  await deleted;
  await settle();
  assert.deepEqual(c.data.monitors, [], "a monitor deleted meanwhile does not come back");

  const late = c.check("m1");
  await c.signOut();
  answer(fresh);
  await late;
  assert.deepEqual(c.data, {}, "nothing from before a sign-out");
});

test("controller: a list read before a monitor was added, checked or deleted here is read again, never shown", async () => {
  const reads: ((list: ApiMonitor[]) => void)[] = [];
  const failures: ((e: unknown) => void)[] = [];
  const c = new AppController({
    monitors: () => new Promise((resolve, reject) => void (reads.push(resolve), failures.push(reject))),
    signOut: async () => {},
    describe: () => "failed",
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  void c.refresh();
  c.put(monitor({ id: "new", state: "up" }));
  reads[0]([]);
  await settle();
  assert.deepEqual([c.data.monitors?.map((m) => m.id), reads.length], [["new"], 2]);
  failures[1](new ApiError(0, "offline", "x"));
  await settle();
  assert.deepEqual(c.data.monitors?.map((m) => m.id), ["new"], "also when the second read fails");
  void c.refresh();
  c.drop("new");
  reads[2]([monitor({ id: "new" })]);
  await settle();
  assert.equal(c.data.monitors?.length, 0);
  reads[3]([monitor({ id: "other" })]);
  await settle();
  assert.deepEqual([c.data.monitors?.map((m) => m.id), reads.length], [["other"], 4]);
});

test("controller: a cancelled request is not an error, a good read clears the error, and an old request cannot release the new one", async () => {
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const m1 = monitor({ id: "m1", name: "One" });
  // A failed read is reported; the next good read clears the error.
  let fail = true;
  const c = new AppController({
    monitors: async () => {
      if (fail) throw new ApiError(0, "offline", "Canary could not be reached.");
      return [m1];
    },
    signOut: async () => {},
    describe: () => "failed",
  });
  await c.refresh();
  assert.equal(c.data.error?.code, "offline");
  fail = false;
  await c.refresh();
  assert.equal(c.data.error, undefined);
  assert.equal(c.data.monitors?.[0].id, "m1");
  // A cancelled request (sign-out abort) leaves no error behind.
  const hung = deferred<ApiMonitor[]>();
  let signal: AbortSignal | undefined;
  const c2 = new AppController({
    monitors: (s) => {
      signal = s;
      return hung.promise;
    },
    signOut: async () => {},
    describe: () => "failed",
  });
  const old = c2.refresh();
  await c2.signOut();
  hung.reject(new ApiError(0, "aborted", "The request was cancelled."));
  await old;
  assert.equal(c2.data.error, undefined);
  assert.deepEqual(c2.data, {});
  assert.equal(signal?.aborted, true);
  // An old request finishing while the new one is still running must not release the new one's busy flag.
  const first = deferred<ApiMonitor[]>();
  const second = deferred<ApiMonitor[]>();
  let n = 0;
  const c3 = new AppController({
    monitors: async () => {
      n++;
      return n === 1 ? first.promise : n === 2 ? second.promise : [m1];
    },
    signOut: async () => {},
    describe: () => "failed",
  });
  const p1 = c3.refresh();
  await c3.signOut();
  c3.applySession(dialogSignedIn());
  const p2 = c3.refresh();
  assert.equal(n, 2);
  first.reject(new ApiError(0, "aborted", "The request was cancelled."));
  await p1;
  await c3.refresh(); // queued: the second refresh is still running
  assert.equal(n, 2, "no third request while the second is still running");
  second.resolve([m1]);
  await p2;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(n, 3, "the queued refresh ran after the second finished");
  assert.equal(c3.data.monitors?.[0].id, "m1");
  assert.equal(c3.model.state.auth, "in");
});


test("history bars: failures and time in words, no data said as such, never No failures without data", () => {
  const up = { up_ms: 3_600_000, degraded_ms: 0, down_ms: 0 };
  const slow = { up_ms: 3_000_000, degraded_ms: 600_000, down_ms: 0 };
  const bad = { up_ms: 3_000_000, degraded_ms: 0, down_ms: 600_000 };
  assert.deepEqual(historyBars([null, up, slow, bad, { up_ms: 0, degraded_ms: 1, down_ms: 1 }]), ["none", "up", "degraded", "down", "down"]);
  assert.equal(historyBarHeight("up"), "50%");
  assert.equal(historyBarHeight("degraded"), "50%");
  assert.equal(historyBarHeight("down"), undefined);
  assert.equal(historyBarHeight("none"), undefined);
  // A short failure does not read as the whole hour or day down: 10 days with a 42-second failure each.
  const brief = { up_ms: 86_400_000 - 42_000, degraded_ms: 0, down_ms: 42_000 };
  const tenDays = [...Array(355).fill(up), ...Array(10).fill(brief)];
  assert.equal(historySummary("days", tenDays), `10 days with a failure, 7${NBSP}min down in all.`);
  const twoHours = [...Array(166).fill(up), bad, bad];
  assert.equal(historySummary("hours", twoHours), `2 hours with a failure, 20${NBSP}min down in all.`);
  // With degraded and no-data bars too.
  const mixedHours = [...Array(162).fill(up), bad, bad, slow, null, null, null];
  assert.equal(historySummary("hours", mixedHours), `2 hours with a failure, 20${NBSP}min down in all, 1 hour degraded and 3 hours without data.`);
  const mixedDays = [...Array(362).fill(up), brief, null, null];
  assert.equal(historySummary("days", mixedDays), `1 day with a failure, 42${NBSP}s down in all and 2 days without data.`);
  // Good data only: No failures is allowed.
  assert.equal(historySummary("hours", Array(168).fill(up)), "No failures in the last 7 days.");
  assert.equal(historySummary("days", Array(365).fill(up)), "No failures in the last year.");
  assert.equal(historySummary("hours", [...Array(165).fill(up), null, null, null]), "No failures in the last 7 days. 3 hours without data.");
  // Nothing recorded at all (a monitor that never reported): says so and never "No failures".
  assert.equal(historySummary("hours", Array(168).fill(null)), "Nothing recorded yet.");
  assert.equal(historySummary("days", Array(365).fill(null)), "Nothing recorded yet.");
  // The view: hours in the reader's zone with the read time, days as UTC days and said so.
  const start = Date.UTC(2026, 11, 20, 0, 0);
  const hours = [...Array(162).fill(up), bad, bad, slow, null, null, null];
  const hv = historyView("hours", { hours_start: start, hours, days_start: 0, days: [] }, T0, "Europe/Berlin", T0);
  assert.equal(hv.bars.length, 168);
  assert.match(hv.label, /^Last 7 days, one bar per hour\. From Sun 20 Dec 00:00 to Sat 26 Dec 23:00\. 2 hours with a failure/);
  assert.match(hv.hint, /One bar per hour, oldest left\. 2 hours with a failure, 20.min down in all, 1 hour degraded and 3 hours without data\. Times are in Europe\/Berlin\. Read at 10:13\./);
  const dStart = Date.UTC(2025, 11, 26, 0, 0);
  const dv = historyView("days", { hours_start: 0, hours: [], days_start: dStart, days: tenDays }, T0, "UTC");
  assert.equal(dv.bars.length, 365);
  assert.match(dv.label, /^Last year, one bar per UTC day\. From 26 Dec 2025 to 25 Dec 2026, UTC days\. 10 days with a failure, 7.min down in all\./);
  assert.match(dv.hint, /One bar per UTC day, oldest left\. 10 days with a failure, 7.min down in all\. Days are UTC days\./);
  // Every bar empty: the view says nothing is recorded, and never No failures.
  const emptyHours = historyView("hours", { hours_start: start, hours: Array(168).fill(null), days_start: 0, days: [] }, T0, "UTC");
  assert.equal(emptyHours.summary, "Nothing recorded yet.");
  assert.ok(emptyHours.hint.startsWith("Nothing recorded yet.") && !emptyHours.hint.includes("No failures"));
  assert.ok(!emptyHours.label.includes("No failures"));
  const emptyDays = historyView("days", { hours_start: 0, hours: [], days_start: dStart, days: Array(365).fill(null) }, T0, "UTC");
  assert.ok(emptyDays.hint.includes("Days are UTC days.") && !emptyDays.hint.includes("No failures"));
  assert.equal(historyView("hours", { hours: [], days: [] }, T0, "UTC").label, "No history yet.");
  // The badge address.
  assert.equal(badgeUrl("https://canary.example", "abc-123"), "https://canary.example/api/badge/abc-123.svg");
});


test("history words for short failures, new monitors and gaps; keyboard paging across a strip", () => {
  const up = { up_ms: 3_600_000, degraded_ms: 0, down_ms: 0 };
  // Under a second of failure: no "0 s down in all".
  const blip = { up_ms: 86_399_600, degraded_ms: 0, down_ms: 400 };
  assert.equal(historySummary("days", [...Array(364).fill(up), blip]), "1 day with a failure.");
  assert.equal(historySummary("hours", [...Array(167).fill(up), blip]), "1 hour with a failure.");
  // A monitor added today: empty days before it was added are named as such, and it is not "No failures in the last year".
  const day0 = Date.UTC(2025, 11, 26);
  const newDays = [...Array(364).fill(null), up];
  assert.equal(historySummary("days", newDays, { createdAt: day0 + 364 * 86_400_000 + 1000, first: day0 }), "No failures since it was added. 364 days without data before it was added.");
  const hour0 = T0 - 167 * 3_600_000;
  const newHours = [...Array(167).fill(null), up];
  assert.equal(historySummary("hours", newHours, { createdAt: hour0 + 167 * 3_600_000 + 1000, first: hour0 }), "No failures since it was added. 167 hours without data before it was added.");
  // Empty time before it was added plus a failure after.
  const brief = { up_ms: 86_358_000, degraded_ms: 0, down_ms: 42_000 };
  assert.equal(
    historySummary("days", [...Array(100).fill(null), ...Array(264).fill(up), brief], { createdAt: day0 + 100 * 86_400_000 + 1000, first: day0 }),
    "1 day with a failure, 42\u00a0s down in all and 100 days without data before it was added.",
  );
  // Gaps inside the recorded time are "without data", not "before it was added".
  assert.equal(
    historySummary("days", [...Array(362).fill(up), brief, null, null]),
    "1 day with a failure, 42\u00a0s down in all and 2 days without data.",
  );
  // Keyboard: Right and Left move by most of the visible width, Home and End go to the ends.
  const view = { scrollLeft: 0, clientWidth: 326, scrollWidth: 2190 };
  const page = Math.round(326 * 0.8);
  assert.equal(historyKeyScroll("ArrowRight", view), page);
  assert.equal(historyKeyScroll("ArrowLeft", { ...view, scrollLeft: page }), 0);
  let at = 0;
  let presses = 0;
  while (at < view.scrollWidth - view.clientWidth) {
    const next = historyKeyScroll("ArrowRight", { ...view, scrollLeft: at });
    assert.ok(next !== null && next > at);
    at = next;
    presses++;
  }
  assert.ok(presses <= 10, `the year is crossed in ${presses} presses, not 46`);
  assert.equal(historyKeyScroll("End", view), 2190 - 326);
  assert.equal(historyKeyScroll("Home", { ...view, scrollLeft: 1200 }), 0);
  assert.equal(historyKeyScroll("ArrowUp", view), null);
  assert.equal(historyKeyScroll("a", view), null);
});

test("the public page's 20-second limit covers the whole answer, body included", async (t) => {
  const hanging = () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
    const settled = async (p: Promise<unknown>): Promise<"pending" | "ok" | unknown> => {
      let state: "pending" | "ok" | unknown = "pending";
      p.then(() => { state = "ok"; }, (e: unknown) => { state = e; });
      await flush();
      return state;
    };
    // 1. Headers arrive, body never ends: an error at 20 s, not an empty answer.
    const p1 = loadPublicStatus(async () => hanging());
    await flush();
    t.mock.timers.tick(19_999);
    assert.equal(await settled(p1), "pending", "not settled before 20 s");
    t.mock.timers.tick(1);
    const r1 = await settled(p1);
    assert.ok(r1 !== "pending" && r1 !== "ok", "settled with an error at 20 s");
    // 2. A fetch that never answers: an error at 20 s.
    const p2 = loadPublicStatus(() => new Promise(() => {}));
    t.mock.timers.tick(20_000);
    const r2 = await settled(p2);
    assert.ok(r2 !== "pending" && r2 !== "ok", "a fetch that never answers errors at 20 s");
    // 3. A body cut off by the network: an error, never ok.
    const p3 = loadPublicStatus(async () =>
      new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); c.error(new Error("network")); } }), { status: 200 }),
    );
    await assert.rejects(p3);
    // 4. A good answer and a 404.
    const good = await loadPublicStatus(async () => new Response(JSON.stringify({ monitors: [{ name: "Example" }] }), { status: 200 }));
    assert.equal(good.kind, "ok");
    assert.equal(good.kind === "ok" && good.serverDate, null, "no Date header, no server clock");
    const dated = await loadPublicStatus(async () =>
      new Response("{}", { status: 200, headers: { date: "Thu, 24 Dec 2026 10:00:00 GMT" } }),
    );
    assert.equal(dated.kind === "ok" && dated.serverDate, Date.UTC(2026, 11, 24, 10));
    const gone = await loadPublicStatus(async () => new Response("Not Found", { status: 404 }));
    assert.equal(gone.kind, "no-status");
  } finally {
    t.mock.timers.reset();
  }
});

test("the public page marks an answer older than its setting as out of date, measured on the server's clock", () => {
  const server = 1_800_000_000_000;
  for (const refresh of [60, 300, 900]) {
    const at = (ageMs: number) => readPublicAnswer({ refresh_seconds: refresh, updated_at: server - ageMs, monitors: [] }, server, server);
    assert.equal(at(refresh * 1000).outOfDate, false, `${refresh}: at the setting`);
    assert.equal(at(refresh * 1000 + 5_000).outOfDate, false, `${refresh}: within the 5 s tolerance`);
    assert.equal(at(refresh * 1000 + 5_001).outOfDate, true, `${refresh}: past it`);
  }
  // 14 minutes old is fine at 900 and out of date at 60 and 300.
  assert.equal(readPublicAnswer({ refresh_seconds: 900, updated_at: server - 840_000 }, server, server).outOfDate, false);
  assert.equal(readPublicAnswer({ refresh_seconds: 300, updated_at: server - 840_000 }, server, server).outOfDate, true);
  assert.equal(readPublicAnswer({ refresh_seconds: 60, updated_at: server - 840_000 }, server, server).outOfDate, true);
  // A device clock 90 minutes off either way: the age comes from the server's Date, the time shown is on the device's clock.
  for (const off of [-90 * 60_000, 90 * 60_000]) {
    const device = server + off;
    const answer = readPublicAnswer({ refresh_seconds: 300, updated_at: server - 400_000 }, server, device);
    assert.equal(answer.ageMs, 400_000);
    assert.equal(answer.outOfDate, true);
    assert.equal(answer.updatedAt, device - 400_000);
    const fresh = readPublicAnswer({ refresh_seconds: 300, updated_at: server - 10_000 }, server, device);
    assert.equal(fresh.outOfDate, false, "no false warning from a device clock that is off");
  }
  // Without a Date header the device clock is used.
  assert.equal(readPublicAnswer({ refresh_seconds: 60, updated_at: server - 70_000 }, null, server).outOfDate, true);
  // A missing or unknown setting reads as 60.
  assert.equal(readPublicAnswer({ refresh_seconds: 120, updated_at: server }, server, server).refreshSeconds, 60);
});

test("the public page waits the rest of the answer's setting, at least a minute", () => {
  const server = 1_800_000_000_000;
  const wait = (refresh: number, ageMs: number) =>
    readPublicAnswer({ refresh_seconds: refresh, updated_at: server - ageMs }, server, server).waitMs;
  // At 60 always a minute, as before.
  for (const age of [0, 29_000, 59_000, 90_000]) assert.equal(wait(60, age), 60_000);
  // At 300 and 900 the rest of the setting, so a shown answer is at most the setting plus a minute old.
  assert.equal(wait(300, 0), 300_000);
  assert.equal(wait(300, 149_000), 151_000);
  assert.equal(wait(300, 280_000), 60_000);
  assert.equal(wait(900, 0), 900_000);
  assert.equal(wait(900, 445_000), 455_000);
  assert.equal(wait(900, 840_000), 60_000, "a 14-minute-old answer at 900: ask again in a minute");
  assert.equal(wait(900, 2_000_000), 60_000);
  // The setting comes from the answer: the same age waits differently under each setting.
  assert.notEqual(wait(300, 10_000), wait(900, 10_000));
});

/**
 * The public page with fake clocks, timers, document and server. `t` is the
 * true time (the server's clock and the timers' clock); the device's wall clock
 * can be set back or forward, and a sleep pauses timers.
 */
type HarnessAnswer = { refresh: number; age: number; latency?: number } | "fail" | "none";

function pageHarness(
  answers: HarnessAnswer[],
  options: { startHidden?: boolean; throwOn?: (view: PublicPageView) => boolean; repeat?: HarnessAnswer } = {},
) {
  const SERVER = 1_800_000_000_000;
  let t = 0;
  let wallOffset = 0;
  let monoOffset = 0;
  let hidden = options.startHidden ?? false;
  const network: { at: number; resolve: () => void }[] = [];
  const listeners: (() => void)[] = [];
  const timers = new Map<number, { at: number; run: () => void }>();
  let nextId = 1;
  const asked: number[] = [];
  const views: { at: number; view: PublicPageView }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let hold: Promise<void> | undefined;
  const doc = {
    get hidden() {
      return hidden;
    },
    addEventListener: (_type: "visibilitychange", listener: () => void) => {
      listeners.push(listener);
    },
  };
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  startPublicPage({
    fetch: async () => {
      asked.push(t);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (hold) await hold;
        const next = answers.shift() ?? options.repeat ?? { refresh: 60, age: 0 };
        const latency = typeof next === "object" ? (next.latency ?? 0) : 0;
        if (latency > 0) await new Promise<void>((resolve) => network.push({ at: t + latency, resolve }));
        const date = new Date(SERVER + t).toUTCString();
        if (next === "fail") return new Response("{}", { status: 503, headers: { date } });
        if (next === "none") return new Response("Not Found", { status: 404, headers: { date } });
        const body = { refresh_seconds: next.refresh, updated_at: SERVER + t - next.age, monitors: [] };
        return new Response(JSON.stringify(body), { status: 200, headers: { date } });
      } finally {
        inFlight -= 1;
      }
    },
    show: (view) => {
      views.push({ at: t, view });
      if (options.throwOn?.(view)) throw new Error("drawing failed");
    },
    setTimer: (run, ms) => {
      const id = nextId++;
      timers.set(id, { at: t + ms, run });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id as number);
    },
    now: () => SERVER + t + wallOffset,
    mono: () => t + monoOffset,
    doc,
  });
  return {
    asked,
    views,
    timers,
    get maxInFlight() {
      return maxInFlight;
    },
    get listeners() {
      return listeners.length;
    },
    flush,
    /** Hold the next answers until `release` is called. */
    holdAnswers() {
      let release: () => void = () => {};
      hold = new Promise<void>((resolve) => (release = resolve));
      return () => {
        hold = undefined;
        release();
      };
    },
    async setHidden(value: boolean) {
      hidden = value;
      for (const listener of listeners) listener();
      await flush();
    },
    /** Set the device's wall clock by `ms`; nothing else moves. */
    setClock(ms: number) {
      wallOffset += ms;
    },
    /** A sleep that pauses timers (and, if `monoPaused`, performance.now) and fires no event. */
    sleep(ms: number, monoPaused: boolean) {
      t += ms;
      if (monoPaused) monoOffset -= ms;
      for (const timer of timers.values()) timer.at += ms;
    },
    async advance(ms: number) {
      const until = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((x, y) => x[1].at - y[1].at)[0];
        const reply = network.filter((n) => n.at <= until).sort((x, y) => x.at - y.at)[0];
        if (!due && !reply) break;
        if (reply && (!due || reply.at <= due[1].at)) {
          network.splice(network.indexOf(reply), 1);
          t = reply.at;
          reply.resolve();
        } else {
          timers.delete(due![0]);
          t = due![1].at;
          due![1].run();
        }
        await flush();
        assert.ok(timers.size <= 1, "never two timers");
      }
      t = until;
      await flush();
    },
    get t() {
      return t;
    },
  };
}

const lastView = (h: { views: { view: PublicPageView }[] }) => h.views[h.views.length - 1].view;

test("the page waits the rest of the setting after an answer and a minute after a failed load", async () => {
  const h = pageHarness([{ refresh: 900, age: 445_000 }, "fail", { refresh: 900, age: 0 }]);
  await h.flush();
  assert.deepEqual(h.asked, [0]);
  assert.equal(lastView(h).kind, "answer");
  await h.advance(454_999);
  assert.deepEqual(h.asked, [0], "not before the rest of the setting");
  await h.advance(1);
  assert.deepEqual(h.asked, [0, 455_000]);
  assert.equal(lastView(h).kind, "failed");
  await h.advance(59_999);
  assert.equal(h.asked.length, 2, "not before a minute");
  await h.advance(1);
  assert.deepEqual(h.asked, [0, 455_000, 515_000], "a failed load is retried after a minute");
  assert.equal(lastView(h).kind, "answer");
  await h.advance(900_000);
  assert.equal(h.asked.length, 4);
  assert.equal(h.maxInFlight, 1);
});

test("a hidden page asks nothing, starts no timer for an answer that arrives hidden, and asks when shown if due", async () => {
  const h = pageHarness([{ refresh: 300, age: 0 }, { refresh: 300, age: 0 }, { refresh: 300, age: 0 }]);
  assert.equal(h.listeners, 1, "the page listens for visibilitychange");
  await h.flush();
  await h.setHidden(true);
  assert.equal(h.timers.size, 0);
  await h.advance(2 * 3_600_000);
  assert.equal(h.asked.length, 1, "nothing while hidden");
  await h.setHidden(false);
  assert.equal(h.asked.length, 2, "asks at once when shown with its answer due");
  // Shown again before the answer is due: no ask until the rest has passed.
  await h.setHidden(true);
  await h.advance(10_000);
  await h.setHidden(false);
  assert.equal(h.asked.length, 2);
  await h.advance(289_999);
  assert.equal(h.asked.length, 2);
  await h.advance(1);
  assert.equal(h.asked.length, 3);
  // An answer that arrives while hidden starts no timer.
  const release = h.holdAnswers();
  await h.advance(300_000);
  assert.equal(h.asked.length, 4);
  await h.setHidden(true);
  release();
  await h.flush();
  assert.equal(h.timers.size, 0, "no timer while hidden");
  // Quick hide and show never starts a second request.
  const release2 = h.holdAnswers();
  await h.advance(10 * 3_600_000);
  await h.setHidden(false);
  for (let i = 0; i < 5; i++) {
    await h.setHidden(true);
    await h.setHidden(false);
  }
  release2();
  await h.flush();
  assert.equal(h.maxInFlight, 1, "one request at a time");
});

for (const refresh of [60, 300, 900]) {
  test(`a clock set back or forward by 2 hours does not hold the page (${refresh} s)`, async () => {
    const wait = refresh * 1000;
    // Set back while hidden, then shown after the wait: asks at once.
    let h = pageHarness([{ refresh, age: 0 }, { refresh, age: 0 }]);
    await h.flush();
    await h.setHidden(true);
    h.setClock(-2 * 3_600_000);
    await h.advance(wait);
    await h.setHidden(false);
    assert.deepEqual(h.asked, [0, wait], "set back while hidden: asks when shown");

    // Set back while visible: asks after the normal wait, not 2 hours later.
    h = pageHarness([{ refresh, age: 0 }, { refresh, age: 0 }]);
    await h.flush();
    await h.advance(10_000);
    h.setClock(-2 * 3_600_000);
    await h.advance(wait);
    assert.deepEqual(h.asked, [0, wait], "set back while visible: the normal wait");

    // Set forward while visible: asks at the next look, within a minute, and shows the answer out of date first.
    h = pageHarness([{ refresh, age: 0 }, "fail"]);
    await h.flush();
    await h.advance(10_000);
    h.setClock(2 * 3_600_000);
    await h.advance(60_000);
    assert.equal(h.asked.length, 2, "set forward while visible: asks within a minute");
    assert.ok(h.asked[1] <= 70_000);
    assert.ok(
      h.views.some((v) => v.view.kind === "answer" && v.view.outOfDate),
      "the shown answer is marked out of date at that look",
    );

    // Set forward while hidden, then shown: asks at once.
    h = pageHarness([{ refresh, age: 0 }, { refresh, age: 0 }]);
    await h.flush();
    await h.setHidden(true);
    await h.advance(1_000);
    h.setClock(2 * 3_600_000);
    await h.setHidden(false);
    assert.deepEqual(h.asked, [0, 1_000], "set forward while hidden: asks when shown");
  });

  test(`after a sleep with no "shown" event the page asks within a minute and marks the answer out of date (${refresh} s)`, async () => {
    for (const monoPaused of [true, false]) {
      const h = pageHarness([{ refresh, age: 0 }, "fail"]);
      await h.flush();
      await h.advance(10_000);
      h.sleep(8 * 3_600_000, monoPaused);
      const woke = h.t;
      await h.advance(60_000);
      assert.equal(h.asked.length, 2, `asks within a minute of waking (performance.now ${monoPaused ? "paused" : "running"})`);
      assert.ok(h.asked[1] - woke <= 60_000);
      const outOfDate = h.views.find((v) => v.view.kind === "answer" && v.view.outOfDate);
      assert.ok(outOfDate, "the old answer is marked out of date");
      assert.ok(outOfDate.at <= h.asked[1], "before or as the page asks");
    }
  });
}

test("a save that got no answer says it could not be told, never Not saved; a real refusal keeps Not saved", () => {
  const offline = saveFailure(new ApiError(0, "offline", "Canary could not be reached."));
  assert.deepEqual(offline, { lead: "We couldn't tell if this was saved.", text: "Check the list before you try again." });
  const refused = saveFailure(new ApiError(400, "invalid_request", "name is required"));
  assert.equal(refused.lead, "Not saved.");
  assert.ok(refused.text.includes("name is required"));
  const notFound = saveFailure(new ApiError(404, "not_found", "monitor not found"));
  assert.equal(notFound.lead, "Not saved.");
  const other = saveFailure(new Error("boom"));
  assert.equal(other.lead, "Not saved.");
  // Cancelled by signing out is not an uncertain save.
  const aborted = saveFailure(new ApiError(0, "aborted", "The request was cancelled."));
  assert.equal(aborted.lead, "Not saved.");
});

test("wellFormed rejects lone high and low surrogates and accepts valid pairs", () => {
  assert.equal(wellFormed("plain text"), true);
  assert.equal(wellFormed(""), true);
  assert.equal(wellFormed("emoji 😀 ok"), true);
  assert.equal(wellFormed("\uD83D\uDE00"), true);
  assert.equal(wellFormed("a\uD800"), false, "lone high surrogate");
  assert.equal(wellFormed("\uD800b"), false, "lone high surrogate first");
  assert.equal(wellFormed("\uDC00"), false, "lone low surrogate");
  assert.equal(wellFormed("a\uDC00b"), false, "lone low surrogate inside");
  assert.equal(wellFormed("\uDE00\uD83D"), false, "low before high");
  assert.equal(wellFormed("\uD800\uD800\uDC00"), false, "lone high before a valid pair");
});

const marked = (h: { views: { at: number; view: PublicPageView }[] }) =>
  h.views.filter((v) => v.view.kind === "answer" && v.view.outOfDate);

for (const refresh of [60, 300, 900]) {
  for (const age of [0, 20_000, 55_000]) {
    test(`a normal hour at ${refresh} s with answers ${age / 1000} s old shows no mark and asks as the spec says`, async () => {
      // A 1.5 s network: the due request is under the 5 s tolerance.
      const h = pageHarness([], { repeat: { refresh, age, latency: 1_500 } });
      await h.advance(3_600_000);
      assert.deepEqual(marked(h), [], "never out of date");
      const wait = Math.max(60_000, refresh * 1000 - age);
      // Each cycle is the wait plus the 1.5 s the answer takes.
      const expected = Math.floor(3_600_000 / (wait + 1_500)) + 1;
      assert.equal(h.asked.length, expected);
      // Within SPEC's range: every R alone, up to twice as often when others keep the answer fresh, and every minute at 60.
      const perHour = 3_600 / refresh;
      assert.ok(h.asked.length >= Math.floor(perHour * (refresh * 1000) / (refresh * 1000 + 1_500)));
      assert.ok(h.asked.length <= 2 * perHour + 1);
    });
  }
}

test("the mark still comes when the due request takes longer than 5 s, and the answer's age counts", async () => {
  // At 60 an answer 20 s old: the page asks after 60 s, when the answer is 80 s old; a request that takes 10 s
  // marks it once it is past 85 s, that is 5 s into the request, not 25 s in.
  const h = pageHarness([{ refresh: 60, age: 20_000 }, { refresh: 60, age: 0, latency: 10_000 }]);
  await h.flush();
  await h.advance(60_000);
  assert.equal(h.asked.length, 2);
  assert.deepEqual(marked(h), []);
  await h.advance(4_999);
  assert.deepEqual(marked(h), [], "not before the tolerance");
  await h.advance(2);
  assert.equal(marked(h).length, 1, "marked 5 s into a slow request");
  assert.ok(marked(h)[0].at <= 65_001);
  await h.advance(10_000);
  assert.equal(lastView(h).kind === "answer" && (lastView(h) as { outOfDate: boolean }).outOfDate, false, "the new answer is not marked");
});

test("a failing server still shows the failure, and a failed load or no status is never drawn over by the old answer", async () => {
  for (const second of ["fail", "none"] as const) {
    const h = pageHarness([{ refresh: 60, age: 0 }, second, { refresh: 60, age: 0 }]);
    await h.flush();
    await h.advance(60_000);
    const failedAt = h.views.length - 1;
    assert.equal(h.views[failedAt].view.kind, second === "fail" ? "failed" : "no-status");
    // Hidden, the clock jumps 2 hours, shown again: the look must not redraw the old answer as out of date.
    await h.setHidden(true);
    h.setClock(2 * 3_600_000);
    await h.setHidden(false);
    assert.equal(h.asked.length, 3);
    const after = h.views.slice(failedAt + 1);
    assert.equal(after.length, 1, `${second}: only the new answer is drawn`);
    assert.equal(after[0].view.kind, "answer");
  }
});

test("a page opened in a background tab loads once, then asks nothing while hidden", async () => {
  const h = pageHarness([{ refresh: 60, age: 0 }, { refresh: 60, age: 0 }], { startHidden: true });
  await h.flush();
  assert.deepEqual(h.asked, [0], "one load so it is not empty when shown");
  assert.equal(lastView(h).kind, "answer");
  assert.equal(h.timers.size, 0);
  await h.advance(3_600_000);
  assert.equal(h.asked.length, 1);
  // A visibility event that leaves the tab hidden, with the answer long due: still nothing.
  h.setClock(2 * 3_600_000);
  await h.setHidden(true);
  assert.equal(h.asked.length, 1, "a look while hidden never asks");
  await h.setHidden(false);
  assert.equal(h.asked.length, 2, "asks when shown with its answer due");
});

test("an error while drawing never makes the page ask before the next normal wait", async () => {
  // Drawing the answer and drawing the failure both throw.
  const h = pageHarness([{ refresh: 900, age: 0 }], { throwOn: (view) => view.kind !== "no-status" });
  await h.flush();
  assert.equal(h.asked.length, 1);
  await h.advance(59_999);
  assert.equal(h.asked.length, 1, "no request before a minute");
  await h.advance(1);
  assert.equal(h.asked.length, 2, "then the minute's retry");
  await h.advance(10 * 60_000);
  assert.equal(h.asked.length, 12, "one a minute, never a tight loop");
});

test("hiding and showing the page during a slow request keeps the out-of-date mark", async () => {
  // At 60 the due request takes 15 s; the tab is hidden and shown 1 s in. The mark is due 5 s into the request.
  const h = pageHarness([{ refresh: 60, age: 0 }, { refresh: 60, age: 0, latency: 15_000 }]);
  await h.flush();
  await h.advance(61_000);
  assert.equal(h.asked.length, 2);
  await h.setHidden(true);
  await h.setHidden(false);
  assert.deepEqual(marked(h), [], "not due yet when shown");
  await h.advance(4_001);
  assert.equal(marked(h).length, 1, "marked 5 s into the request");
  assert.ok(marked(h)[0].at <= 65_001);

  // The device sleeps 8 hours during a request that never finishes, then the page is shown: marked at once.
  const s = pageHarness([{ refresh: 60, age: 0 }, { refresh: 60, age: 0, latency: 100 * 3_600_000 }]);
  await s.flush();
  await s.advance(61_000);
  await s.setHidden(true);
  s.sleep(8 * 3_600_000, true);
  const woke = s.t;
  await s.setHidden(false);
  assert.equal(marked(s).length, 1, "the 8-hour-old answer is marked when shown");
  assert.equal(marked(s)[0].at, woke);
});

test("an answer that cannot be drawn is a failed load, and the last good answer stays the one shown with it", async () => {
  // The second answer (refresh 300) throws whenever it is drawn, as an answer or behind a failure.
  const broken = (view: PublicPageView) =>
    (view.kind === "answer" && view.answer.refreshSeconds === 300) || (view.kind === "failed" && view.last?.refreshSeconds === 300);
  const h = pageHarness([{ refresh: 60, age: 0 }, { refresh: 300, age: 0 }, { refresh: 60, age: 0 }], { throwOn: broken });
  await h.flush();
  await h.advance(60_000);
  const failed = lastView(h);
  assert.equal(failed.kind, "failed", "the page says it could not be loaded");
  assert.equal(failed.kind === "failed" ? failed.last?.refreshSeconds : undefined, 60, "with the last good answer, not the broken one");
  await h.advance(60_000);
  assert.equal(h.asked.length, 3, "and asks again a minute later");
  assert.equal(lastView(h).kind, "answer");
});

test("an answer that arrives too old is drawn out of date once, and no status forgets the last answer", async () => {
  // At 60 an answer 70 s old is past 60 + 5 s when it arrives: marked on arrival, and not drawn again
  // before the next answer, also while the next request takes 10 s.
  const h = pageHarness([{ refresh: 60, age: 70_000 }, { refresh: 60, age: 0, latency: 10_000 }]);
  await h.flush();
  assert.equal(h.views.length, 1);
  const first = lastView(h);
  assert.equal(first.kind === "answer" && first.outOfDate, true, "marked as it arrives");
  await h.advance(69_000);
  assert.equal(h.asked.length, 2);
  assert.equal(h.views.length, 1, "the mark is not drawn a second time");
  await h.advance(1_000);
  assert.equal(h.views.length, 2);
  const next = lastView(h);
  assert.equal(next.kind === "answer" && next.outOfDate, false, "the new answer is not marked");

  // A page switched off: the list it showed is not brought back by a later failure.
  const off = pageHarness([{ refresh: 60, age: 0 }, "none", "fail"]);
  await off.flush();
  await off.advance(60_000);
  assert.equal(lastView(off).kind, "no-status");
  await off.advance(60_000);
  const after = lastView(off);
  assert.equal(after.kind, "failed");
  assert.equal(after.kind === "failed" ? after.last : "not failed", undefined, "no last answer after no status");
});

test("long monitor names wrap whole on Alerts and are cut with an ellipsis on the tiles", () => {
  const css = readFileSync(join(import.meta.dirname, "..", "src", "client", "styles", "canary.css"), "utf8");
  const pages = readFileSync(join(import.meta.dirname, "..", "src", "client", "ui", "pages.tsx"), "utf8");
  const overview = readFileSync(join(import.meta.dirname, "..", "src", "client", "ui", "overview.tsx"), "utf8");
  // Alerts: the name is the row header of the only plain table, and wraps anywhere inside its column.
  assert.ok(pages.includes('<table class="cn-table cn-table-plain">') && pages.includes('<th scope="row">{m.name}</th>'), "the Alerts name cell moved");
  assert.ok(css.includes(".cn-table-plain tbody th { overflow-wrap: anywhere; }"), "a long name runs out of its Alerts column");
  // Tiles: one line cut with an ellipsis; the link still holds the whole name, and the side page shows it.
  assert.ok(overview.includes('<span class="cn-name">\n                        {m.name}'), "the tile name moved");
  assert.ok(css.includes(".cn-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }"), "a long tile name is not cut cleanly");
  assert.ok(css.includes(".cn-tiles > li > .cn-tile { flex: 1 1 auto; min-width: 0; }"), "a long tile name can widen its tile");
});

test("the side page and public page wire the tested helpers in place", () => {
  const ui = join(import.meta.dirname, "..", "src", "client", "ui");
  const side = readFileSync(join(ui, "side.tsx"), "utf8");
  assert.ok(side.includes("el.scrollLeft = el.scrollWidth"), "the strips open at the newest end");
  assert.ok(side.includes("historyKeyScroll(e.key,"), "the strips page with the keyboard");
  const status =
    readFileSync(join(import.meta.dirname, "..", "src", "client", "status", "main.ts"), "utf8") +
    readFileSync(join(import.meta.dirname, "..", "src", "client", "lib", "public-status.ts"), "utf8");
  assert.ok(status.includes("loadPublicStatus("), "the public page uses the tested 20-second load");
  assert.ok(status.includes("if (mine !== loadSeq) return;"), "a slow old answer is ignored");
  const routes = readFileSync(join(import.meta.dirname, "..", "src", "api", "routes.ts"), "utf8");
  assert.ok(routes.includes("publicStatusCache.badge(c.env.DB!, { waitUntil: workersWaitUntil(c) })"), "a badge rebuild is kept alive with waitUntil");
  const edit = readFileSync(join(ui, "edit.tsx"), "utf8");
  const maint = readFileSync(join(ui, "maintenance.tsx"), "utf8");
  const pages = readFileSync(join(ui, "pages.tsx"), "utf8");
  assert.ok(edit.includes("saveFailure(error)") && maint.includes("saveFailure(error)") && pages.includes("saveFailure(error)"), "saves that got no answer use the uncertain wording");
});


test("history words: since it was added only when created_at lies inside the period shown; gaps stay gaps", () => {
  const up = { up_ms: 3_600_000, degraded_ms: 0, down_ms: 0 };
  const downHour = { up_ms: 0, degraded_ms: 0, down_ms: 3_600_000 };
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  // The review's case: added on day 1, down for an hour on day 1, paused days 2 to 5, resumed day 6, opened day 10.
  const day10 = Date.UTC(2026, 11, 10);
  const yearStart = day10 - 364 * DAY;
  const createdDay1 = yearStart + 355 * DAY; // day 1 is 9 days before day 10
  const yearFigures: (typeof up | null)[] = Array(365).fill(up);
  yearFigures[355] = downHour;
  for (const i of [356, 357, 358, 359]) yearFigures[i] = null;
  // The 7-day strip starts on day 4, after the monitor was added: its empty hours are a pause, not "before it was added".
  const weekStart = day10 - 6 * DAY;
  const weekHours: (typeof up | null)[] = Array(168).fill(up);
  for (let i = 0; i < 48; i++) weekHours[i] = null; // paused from day 4 00:00 to day 6 00:00
  const weekView = historyView("hours", { hours_start: weekStart, hours: weekHours, days_start: 0, days: [], created_at: createdDay1 }, day10, "UTC");
  assert.equal(weekView.summary, "No failures in the recorded time. 48 hours without data.");
  assert.ok(!weekView.hint.includes("since it was added") && !weekView.hint.includes("before it was added"));
  const yearView = historyView("days", { hours_start: 0, hours: [], days_start: yearStart, days: yearFigures, created_at: createdDay1 }, day10, "UTC");
  assert.equal(yearView.summary, `1 day with a failure, 1${NBSP}h down in all and 4 days without data.`);
  assert.ok(!yearView.hint.includes("before it was added"));
  // A monitor added today: its empty bars before today are before it was added.
  const addedToday = day10 + 12 * HOUR;
  const newYear: (typeof up | null)[] = [...Array(364).fill(null), up];
  assert.equal(
    historySummary("days", newYear, { createdAt: addedToday, first: day10 - 364 * DAY }),
    "No failures since it was added. 364 days without data before it was added.",
  );
  // Added two hours ago on the hourly strip, with one empty hour after it was added (a gap).
  const hourNow = day10 + 12 * HOUR;
  const hoursStart = hourNow - 167 * HOUR;
  const newHours: (typeof up | null)[] = Array(168).fill(up);
  newHours[0] = null; // before it was added
  newHours[1] = null; // before it was added
  newHours[2] = null; // a gap after it was added
  assert.equal(
    historySummary("hours", newHours, { createdAt: hourNow - 165 * HOUR, first: hoursStart }),
    "No failures since it was added. 1 hour without data and 2 hours without data before it was added.",
  );
  // Added long ago with a pause at the start of the strip: a gap, never "since it was added".
  const oldCreated = hoursStart - 10 * DAY;
  const pausedHours: (typeof up | null)[] = [...Array(48).fill(null), ...Array(120).fill(up)];
  assert.equal(historySummary("hours", pausedHours, { createdAt: oldCreated, first: hoursStart }), "No failures in the recorded time. 48 hours without data.");
  const pausedDays: (typeof up | null)[] = [...Array(7).fill(null), ...Array(358).fill(up)];
  assert.equal(historySummary("days", pausedDays, { createdAt: yearStart - 35 * DAY, first: yearStart }), "No failures in the recorded time. 7 days without data.");
  const oldView = historyView("hours", { hours_start: hoursStart, hours: pausedHours, days_start: 0, days: [], created_at: oldCreated }, hourNow, "UTC");
  assert.ok(oldView.label.includes("No failures in the recorded time.") && !oldView.label.includes("since it was added"));
  // created_at before the strip and no gap: the whole strip is recorded.
  assert.equal(historySummary("hours", Array(168).fill(up), { createdAt: oldCreated, first: hoursStart }), "No failures in the last 7 days.");
  // Without created_at, a leading gap is a gap.
  assert.equal(historySummary("hours", pausedHours), "No failures in the recorded time. 48 hours without data.");
});

test("history words never deny a failure going on now or a failed latest result, on either strip", () => {
  const up = { up_ms: 3_600_000, degraded_ms: 0, down_ms: 0 };
  const hours = Array(168).fill(up);
  const days = Array(365).fill(up);
  assert.equal(historySummary("hours", hours, { state: "down" }), "Down now.");
  assert.equal(historySummary("days", days, { state: "down" }), "Down now.");
  assert.equal(historySummary("hours", [...Array(165).fill(up), null, null, null], { state: "down" }), "Down now. 3 hours without data.");
  assert.equal(historySummary("days", days, { latest: "down" }), "Latest result failed.");
  // Paused with a failed latest result still never says No failures.
  assert.equal(historySummary("hours", hours, { state: "paused", latest: "down" }), "Latest result failed.");
  // Up and healthy still says No failures.
  assert.equal(historySummary("hours", hours, { state: "up", latest: "up" }), "No failures in the last 7 days.");
  // historyView passes both to the summary on both strips.
  const start = Date.UTC(2026, 11, 20, 0, 0);
  const hourView = historyView("hours", { hours_start: start, hours, days_start: 0, days: [], state: "down", latest: "down" }, T0, "UTC");
  assert.equal(hourView.summary, "Down now.");
  assert.ok(!hourView.hint.includes("No failures") && !hourView.label.includes("No failures"));
  const dStart = Date.UTC(2025, 11, 26, 0, 0);
  const dayView = historyView("days", { hours_start: 0, hours: [], days_start: dStart, days, state: "paused", latest: "down" }, T0, "UTC");
  assert.equal(dayView.summary, "Latest result failed.");
  assert.ok(!dayView.hint.includes("No failures") && !dayView.label.includes("No failures"));
});

test("history words while a state change is being read keep a failure lead and never say No failures", () => {
  const up = { up_ms: 3_600_000, degraded_ms: 0, down_ms: 0 };
  const hours = Array(168).fill(up);
  const days = Array(365).fill(up);
  // Recovery with the new read pending: the old answer still leads with Down now.
  const afterRecovery = historyWordsState({ state: "down", latest: "up" }, { state: "up", latest: "up" }, true);
  assert.equal(historySummary("hours", hours, afterRecovery), "Down now.");
  assert.equal(historySummary("days", days, afterRecovery), "Down now.");
  // Going down with the new read pending: never No failures meanwhile.
  const whileDown = historyWordsState({ state: "up", latest: "up" }, { state: "down", latest: "up" }, true);
  assert.equal(historySummary("hours", hours, whileDown), "Down now.");
  assert.equal(historySummary("days", days, whileDown), "Down now.");
  const latestRead = historyWordsState({ state: "up", latest: "down" }, { state: "up", latest: "up" }, true);
  assert.equal(historySummary("hours", hours, latestRead), "Latest result failed.");
  // Healthy at both times still says No failures.
  const healthy = historyWordsState({ state: "up", latest: "up" }, { state: "up", latest: "up" }, true);
  assert.equal(historySummary("hours", hours, healthy), "No failures in the last 7 days.");
});

test("a single failed check that never changed the state: Latest result failed, gone at the next good check without a read", () => {
  const up = { up_ms: 3_600_000, degraded_ms: 0, down_ms: 0 };
  const hours = Array(168).fill(up);
  const days = Array(365).fill(up);
  // The panel opens right after one failed check of an up web monitor: one read, saved with that result.
  const saved = { state: "up" as const, latest: "down" as const };
  const opened = historyWordsState(saved, { state: "up", latest: "down" }, false);
  assert.equal(historySummary("hours", hours, opened), "Latest result failed.");
  assert.equal(historySummary("days", days, opened), "Latest result failed.");
  // The next check succeeds: the state and the newest change are the same, so no read.
  const key: HistoryKey = { kind: "up", change: "1000:up" };
  assert.equal(nextHistoryRead(key, { kind: "up", change: "1000:up" }).read, false);
  // No read is pending, so the live good result counts and both strips lose the lead.
  const after = historyWordsState(saved, { state: "up", latest: "up" }, false);
  assert.equal(historySummary("hours", hours, after), "No failures in the last 7 days.");
  assert.equal(historySummary("days", days, after), "No failures in the last year.");
});

test("history reads: once on opening, none without a change, one per change, and a hidden outage reads again", () => {
  const reads = (keys: HistoryKey[]): number => {
    let known: HistoryKey | undefined;
    let n = 0;
    for (const key of keys) {
      const step = nextHistoryRead(known, key);
      known = step.known;
      if (step.read) n++;
    }
    return n;
  };
  const opened: HistoryKey = { kind: "up", change: undefined };
  const list: HistoryKey = { kind: "up", change: "1000:up" };
  // Opening reads once; the first list after it sets the key without a second read.
  assert.equal(reads([opened]), 1);
  assert.equal(reads([opened, list]), 1);
  // Eight refreshes in the same state: each new list is pending, then the same newest change. No extra read.
  const same: HistoryKey[] = [opened, list];
  for (let i = 0; i < 8; i++) same.push({ kind: "up", change: undefined }, list);
  assert.equal(reads(same), 1);
  // One change of state: the new state arrives with the refresh, then its list. One read, not two.
  assert.equal(reads([opened, list, { kind: "down", change: undefined }, { kind: "down", change: "2000:down" }]), 2);
  // Both parts in the same step also read once.
  assert.equal(reads([opened, list, { kind: "down", change: "2000:down" }]), 2);
  // Down and up again between two refreshes (a background tab): same state, a newer change. It reads.
  assert.equal(reads([opened, list, { kind: "up", change: undefined }, { kind: "up", change: "3000:up" }]), 2);
  // Two changes seen in separate refreshes read twice.
  assert.equal(reads([opened, list, { kind: "down", change: "2000:down" }, { kind: "up", change: "3000:up" }]), 3);
  // The newest change's identity: its time and new state, "" for no changes.
  assert.equal(newestChangeKey([{ at: 3000, to: "up" }, { at: 2000, to: "down" }]), "3000:up");
  assert.equal(newestChangeKey([]), "");
});

test("history reads: a first list from a later refresh than the read reads again", () => {
  // Opened at refresh 1, whose Changes list failed; the history was read then.
  const opened: HistoryKey = { kind: "up", change: undefined, refresh: 1 };
  const first = nextHistoryRead(undefined, opened);
  assert.equal(first.read, true);
  // Refresh 1's list arrives late but still belongs to it: no second read.
  assert.equal(nextHistoryRead(first.known, { kind: "up", change: "1000:up", refresh: 1 }).read, false);
  // Refreshes 2 to 4 have no list either: nothing changes.
  let known = first.known;
  for (const refresh of [2, 3, 4]) {
    const step = nextHistoryRead(known, { kind: "up", change: undefined, refresh });
    assert.equal(step.read, false);
    known = step.known;
  }
  // Refresh 5's list shows an outage that started and ended while the tab was hidden: it reads.
  assert.equal(nextHistoryRead(known, { kind: "up", change: "5000:up", refresh: 5 }).read, true);
  // A new state from refresh 6, then refresh 6's list: one read, not two.
  const down = nextHistoryRead({ kind: "up", change: "5000:up", refresh: 5 }, { kind: "down", change: undefined, refresh: 6 });
  assert.equal(down.read, true);
  assert.equal(nextHistoryRead(down.known, { kind: "down", change: "6000:down", refresh: 6 }).read, false);
});

test("history reader: the key sequences read as nextHistoryRead says, and keep the key of the last read", () => {
  const count = (keys: HistoryKey[]): number => {
    let loads = 0;
    const reader = createHistoryReader(
      () => {
        loads++;
        return new Promise<never>(() => undefined);
      },
      () => undefined,
    );
    for (const key of keys) reader.see(key);
    assert.equal(reader.seq, loads);
    return loads;
  };
  const opened: HistoryKey = { kind: "up", change: undefined, refresh: 1 };
  const list: HistoryKey = { kind: "up", change: "1000:up", refresh: 1 };
  assert.equal(count([opened, list]), 1);
  // An ordinary refresh, its list not there yet, then its list with a newer change: a second read.
  assert.equal(count([opened, list, { kind: "up", change: undefined, refresh: 2 }, { kind: "up", change: "2000:up", refresh: 2 }]), 2);
  // The same newest change at every refresh: no more reads.
  const same: HistoryKey[] = [opened, list];
  for (let refresh = 2; refresh < 10; refresh++) same.push({ kind: "up", change: undefined, refresh }, { kind: "up", change: "1000:up", refresh });
  assert.equal(count(same), 1);
  // A new state and then its list, from one refresh: one more read.
  assert.equal(count([opened, list, { kind: "down", change: undefined, refresh: 2 }, { kind: "down", change: "2000:down", refresh: 2 }]), 2);
});

test("history words: a read counts as pending while the state it was read for is not the live state", () => {
  // The read for the new state has not started yet (the frame before the effect): still pending.
  assert.equal(historyReadPending({ seq: 1, kind: "down" }, 1, "up"), true);
  // A newer read is under way.
  assert.equal(historyReadPending({ seq: 1, kind: "up" }, 2, "up"), true);
  // The shown answer is the newest read, for the live state.
  assert.equal(historyReadPending({ seq: 2, kind: "up" }, 2, "up"), false);
  // At a recovery, that frame keeps "Down now." instead of the live state's words.
  const up = { up_ms: 3_600_000, degraded_ms: 0, down_ms: 0 };
  const words = historyWordsState({ state: "down", latest: "down" }, { state: "up", latest: "up" }, historyReadPending({ seq: 1, kind: "down" }, 1, "up"));
  assert.equal(historySummary("hours", Array(168).fill(up), words), "Down now.");
});

test("history reader: a late answer or error for an earlier key or after close is ignored", async () => {
  const pending: { resolve(value: string): void; reject(error: unknown): void }[] = [];
  const delivered: string[] = [];
  const reader = createHistoryReader(
    () => new Promise<string>((resolve, reject) => pending.push({ resolve, reject })),
    (result) => delivered.push(result.ok ? `${result.seq}:${result.value}` : `${result.seq}:error`),
  );
  assert.equal(reader.see({ kind: "down", change: undefined }), true);
  assert.equal(reader.see({ kind: "up", change: undefined }), true);
  assert.equal(reader.seq, 2);
  // The read for the earlier key answers after the newer one started: dropped, answer and error alike.
  pending[0].resolve("old");
  pending[0].reject(new Error("late"));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(delivered, []);
  pending[1].resolve("new");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(delivered, ["2:new"]);
  // A late error for an earlier key is dropped too.
  assert.equal(reader.see({ kind: "down", change: undefined }), true);
  assert.equal(reader.see({ kind: "up", change: undefined }), true);
  pending[2].reject(new Error("late"));
  pending[3].reject(new Error("now"));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(delivered, ["2:new", "4:error"]);
  // Another monitor: the panel closes this reader, and its answer in flight is dropped.
  assert.equal(reader.see({ kind: "down", change: undefined }), true);
  reader.close();
  pending[4].resolve("other monitor");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(delivered, ["2:new", "4:error"]);
  assert.equal(reader.see({ kind: "up", change: undefined }), false, "a closed reader starts no read");
});

test("history sentence leads with the current failure on both strips, before the counts or empty words", () => {
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const up = { up_ms: HOUR, degraded_ms: 0, down_ms: 0 };
  const downHour = { up_ms: 0, degraded_ms: 0, down_ms: HOUR };
  const downDay = { up_ms: DAY - HOUR, degraded_ms: 0, down_ms: HOUR };
  // Down now with failures recorded in both strips: lead first, then the counts.
  assert.equal(historySummary("hours", [...Array(167).fill(up), downHour], { state: "down", latest: "down" }), `Down now. 1 hour with a failure, 1${NBSP}h down in all.`);
  assert.equal(historySummary("days", [...Array(364).fill(up), downDay], { state: "down", latest: "down" }), `Down now. 1 day with a failure, 1${NBSP}h down in all.`);
  // Latest result failed while not down now: its lead comes first too.
  assert.equal(historySummary("hours", [...Array(167).fill(up), downHour], { state: "paused", latest: "down" }), `Latest result failed. 1 hour with a failure, 1${NBSP}h down in all.`);
  assert.equal(historySummary("days", [...Array(364).fill(up), downDay], { state: "paused", latest: "down" }), `Latest result failed. 1 day with a failure, 1${NBSP}h down in all.`);
  // A first push that fails: lead first, then Nothing recorded yet, on both strips.
  assert.equal(historySummary("hours", Array(168).fill(null), { createdAt: T0 - 1000, first: T0 - 167 * HOUR, state: "down", latest: "down" }), "Down now. Nothing recorded yet.");
  assert.equal(historySummary("days", Array(365).fill(null), { createdAt: T0 - 1000, first: T0 - 364 * DAY, state: "down", latest: "down" }), "Down now. Nothing recorded yet.");
  // Older monitor: the week has nothing recorded, the year has an earlier failure; both start the same way.
  const olderCreated = T0 - 30 * DAY;
  assert.equal(historySummary("hours", Array(168).fill(null), { createdAt: olderCreated, first: T0 - 6 * DAY, state: "down" }), "Down now. Nothing recorded in the last 7 days.");
  assert.equal(historySummary("days", [...Array(364).fill(up), downDay], { createdAt: olderCreated, first: T0 - 364 * DAY, state: "down" }), `Down now. 1 day with a failure, 1${NBSP}h down in all.`);
  // Degraded earlier in the year and down now: both strips lead with Down now.
  const slowDay = { up_ms: 0, degraded_ms: DAY, down_ms: 0 };
  assert.equal(historySummary("hours", Array(168).fill(up), { state: "down", latest: "up" }), "Down now.");
  assert.equal(historySummary("days", [...Array(363).fill(up), slowDay, up], { state: "down", latest: "up" }), "Down now. 1 day degraded.");
  // historyView passes the same lead through on both strips.
  const hourView = historyView("hours", { hours_start: T0 - 167 * HOUR, hours: Array(168).fill(up), days_start: 0, days: [], state: "down", latest: "down" }, T0, "UTC");
  const dayView = historyView("days", { hours_start: 0, hours: [], days_start: T0 - 364 * DAY, days: Array(365).fill(up), state: "down", latest: "down" }, T0, "UTC");
  assert.ok(hourView.summary.startsWith("Down now.") && dayView.summary.startsWith("Down now."));
  assert.ok(hourView.label.startsWith("Last 7 days, one bar per hour.") && hourView.hint.includes("Down now."));
  assert.ok(dayView.label.includes("Down now.") && dayView.hint.includes("Down now."));
});

test("a strip empty in its own period says so truthfully for a monitor older than it", () => {
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const day10 = Date.UTC(2026, 11, 10);
  const weekStart = day10 - 6 * DAY;
  const created = day10 - 12 * DAY;
  const hours = Array(168).fill(null);
  const week = historyView("hours", { hours_start: weekStart, hours, days_start: 0, days: [], created_at: created }, day10, "UTC");
  assert.equal(week.summary, "Nothing recorded in the last 7 days.");
  assert.ok(week.hint.startsWith("Nothing recorded in the last 7 days."));
  assert.ok(week.label.includes("Nothing recorded in the last 7 days."));
  assert.ok(!week.hint.includes("Nothing recorded yet") && !week.label.includes("Nothing recorded yet"));
  const yearStart = day10 - 364 * DAY;
  const year = historyView("days", { hours_start: 0, hours: [], days_start: yearStart, days: Array(365).fill(null), created_at: day10 - 365 * DAY }, day10, "UTC");
  assert.equal(year.summary, "Nothing recorded in the last year.");
  assert.ok(!year.hint.includes("Nothing recorded yet"));
  // A monitor added inside the period still says Nothing recorded yet.
  assert.equal(historySummary("hours", hours, { createdAt: day10 - 2 * HOUR, first: weekStart }), "Nothing recorded yet.");
});

test("history words: historyView passes created_at on, and its period edges are respected", () => {
  const up = { up_ms: 3_600_000, degraded_ms: 0, down_ms: 0 };
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const hourNow = Date.UTC(2026, 11, 10, 12);
  const hoursStart = hourNow - 167 * HOUR;
  // A monitor added two hours ago: the 166 empty hours before it are before it was added.
  const hours = [...Array(166).fill(null), up, up];
  const created = hourNow - 2 * HOUR + 1000;
  const view = historyView("hours", { hours_start: hoursStart, hours, days_start: 0, days: [], created_at: created }, hourNow, "UTC");
  assert.equal(view.summary, "No failures since it was added. 166 hours without data before it was added.");
  assert.ok(view.hint.includes("before it was added") && view.label.includes("since it was added"));
  // Added exactly at the start of the period is inside it.
  assert.equal(historySummary("hours", Array(168).fill(up), { createdAt: hoursStart, first: hoursStart }), "No failures since it was added.");
  // Added exactly at the end of the period is outside it.
  const dayStart = Date.UTC(2025, 11, 26);
  const days = [...Array(100).fill(null), ...Array(265).fill(up)];
  assert.equal(
    historySummary("days", days, { createdAt: dayStart + 365 * DAY, first: dayStart }),
    "No failures in the recorded time. 100 days without data.",
  );
});

test("history strips react only to plain Left, Right, Home and End, never with Alt, Ctrl, Meta or Shift", () => {
  const view = { scrollLeft: 500, clientWidth: 326, scrollWidth: 2190 };
  for (const key of ["ArrowLeft", "ArrowRight", "Home", "End"]) {
    assert.notEqual(historyKeyScroll(key, view), null, `${key} plain works`);
    for (const mod of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
      assert.equal(historyKeyScroll(key, view, mod), null, `${key} with ${Object.keys(mod)[0]} is left alone`);
    }
    assert.equal(historyKeyScroll(key, view, { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }), historyKeyScroll(key, view));
  }
  assert.equal(historyKeyScroll("ArrowLeft", view, { altKey: true }), null, "Alt+Left keeps browser back");
  assert.equal(historyKeyScroll("ArrowRight", view, { altKey: true }), null, "Alt+Right keeps browser forward");
  assert.equal(historyKeyScroll("End", view, { shiftKey: true }), null, "Shift+End is not taken");
  assert.equal(historyKeyScroll("Home", view, { ctrlKey: true }), null, "Ctrl+Home is not taken");
});

test("save wording wiring: the forms show the uncertain lead from saveFailure, and Settings its own notice", () => {
  const ui = join(import.meta.dirname, "..", "src", "client", "ui");
  const edit = readFileSync(join(ui, "edit.tsx"), "utf8");
  const maint = readFileSync(join(ui, "maintenance.tsx"), "utf8");
  const pages = readFileSync(join(ui, "pages.tsx"), "utf8");
  // Removing setFormLead(failed.lead) would leave the monitor form always saying "Not saved.".
  assert.ok(edit.includes("setFormLead(failed.lead)") && edit.includes("lead={formLead}"), "monitor form uses the uncertain lead");
  assert.ok(maint.includes("setFormLead(failed.lead)") && maint.includes("lead={formLead}"), "window form uses the uncertain lead");
  // Removing the lead in Settings would leave it always saying "Not saved.".
  assert.ok(pages.includes("setProblem(saveFailure(error))") && pages.includes("lead={problem.lead}"), "Settings uses the uncertain lead");
  const side = readFileSync(join(ui, "side.tsx"), "utf8");
  assert.ok(side.includes("historyKeyScroll(e.key,") && side.includes(", e)"), "the strips pass the key modifiers");
  assert.ok(side.includes("created_at: m.created_at"), "the strips get the monitor's creation time");
});

test("after the window was changed elsewhere, the form shows that change with what the person typed", () => {
  const opened: WindowForm = {
    ...emptyWindowForm(Date.UTC(2027, 0, 12), "UTC"),
    name: "Power work", repeat: "once", starts: "2027-01-12T08:00", ends: "2027-01-12T12:00", scope: "some", monitorIds: ["m1"],
  };
  const stored: WindowForm = { ...opened, name: "Renamed", starts: "2027-01-13T08:00", ends: "2027-01-13T12:00", scope: "all", monitorIds: [] };
  assert.deepEqual(rebaseWindowForm({ ...opened }, opened, stored), stored, "nothing typed");
  assert.deepEqual(rebaseWindowForm({ ...opened, ends: "2027-01-12T13:00" }, opened, stored), { ...stored, ends: "2027-01-12T13:00" });
  assert.deepEqual(rebaseWindowForm({ ...opened, monitorIds: ["m1", "m2"] }, opened, stored), { ...stored, scope: "some", monitorIds: ["m1", "m2"] });
  assert.match(windowProblem("conflict", "maintenance window was changed concurrently; try again").text, /Reload the page/);
});
