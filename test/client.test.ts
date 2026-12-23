// The page's logic that can be wrong: shares, durations, limits, routing,
// form problems, states and the sentences at the top of the page.

import assert from "node:assert/strict";
import { test } from "node:test";
import { draw } from "../src/client/lib/bird.ts";
import { buildBody, emptyForm, formFrom, isPrivateHost, pauseSeconds, saveProblem, toAmount, addressProblem } from "../src/client/lib/form.ts";
import { ago, duration, every, meanShares, meter, names, pct, sentence, sharesFromTime, thousands, when } from "../src/client/lib/format.ts";
import { badSince, bars, barsLabel, changeText, dayDots, dayDotsLabel, detail, hero, kindOf, linkable, listing, matches, mergeDots, stateLine, tally, toShares } from "../src/client/lib/monitor.ts";
import { href, parseRoute } from "../src/client/lib/route.ts";
import type { ApiInstallation, ApiMonitor, ApiResult } from "../src/client/lib/types.ts";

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
  assert.deepEqual(sharesFromTime(0, 0, 0), null);
  assert.deepEqual(sharesFromTime(3, 1, 0), [75, 25, 0]);
  assert.deepEqual(meanShares([[100, 0, 0], null, [98, 1, 1]]), [99, 0.5, 0.5]);
  assert.equal(meanShares([null, undefined]), null);
  assert.deepEqual(toShares({ up: 0.999, degraded: 0.0007, down: 0.0003 })?.map((x) => Math.round(x * 100) / 100), [99.9, 0.07, 0.03]);
  assert.equal(toShares(null), null);
});

test("numbers, durations and times in Canary's words", () => {
  assert.equal(thousands(1840), "1,840");
  assert.equal(thousands(1234567), "1,234,567");
  assert.equal(thousands(12.5), "12.5");
  assert.equal(duration(40_000), "40 s");
  assert.equal(duration(12 * MIN), "12 min");
  assert.equal(duration(65 * MIN), "1 h 5 min");
  assert.equal(duration(120 * MIN), "2 h");
  assert.equal(duration(51 * 60 * MIN), "2 d 3 h");
  assert.equal(duration(-5), "0 s");
  assert.equal(every(60), "minute");
  assert.equal(every(900), "15 minutes");
  assert.equal(every(86_400), "day");
  assert.equal(every(90), "90 seconds");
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
  assert.equal(stateLine(slow, NOW), "Degraded · 1,840 ms");
  const down = monitor({ state: "down", results: results("uuuudd") });
  assert.equal(stateLine(down, NOW), "Down · 1 min");
  // A run of failures that fills all 60 results began earlier: no length is shown.
  assert.equal(stateLine(monitor({ state: "down", results: results("d".repeat(60)) }), NOW), "Down");
  // A change from the server wins.
  assert.equal(detail(down, "down", NOW, [{ at: NOW - 12 * MIN, from: "up", to: "down", message: null, since_change_ms: null }]), "12 min");
  // A missed push: down since its deadline.
  const missed = monitor({ type: "push", state: "down", interval_seconds: 60, grace_seconds: 30, results: results("u", null as unknown as number, NOW - 13 * MIN) });
  assert.equal(badSince(missed, "down"), NOW - 13 * MIN + 90_000);
  assert.equal(stateLine(missed, NOW), "Down · 11 min");
  assert.equal(stateLine(monitor({ paused: true, paused_until: NOW + 48 * MIN }), NOW), "Paused · 48 min left");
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
  assert.deepEqual(l.pinned.map((m) => m.id), ["d", "c"]);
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

test("thirty-day dots: rings for earlier downtime, today only when bad", () => {
  const days = Array.from({ length: 30 }, (_, i) => (i === 3 || i === 29 ? { up_ms: 1, degraded_ms: 0, down_ms: 5 } : i === 4 ? null : { up_ms: 10, degraded_ms: 2, down_ms: 0 }));
  const d = dayDots(days, "down");
  assert.deepEqual(d, { past: [3], today: "down" });
  assert.equal(dayDotsLabel(d), "Down on 1 earlier day, down today");
  assert.deepEqual(dayDots(days, "up"), { past: [3], today: undefined });
  assert.equal(dayDotsLabel({ past: [] }), "No earlier downtime");
  assert.deepEqual(mergeDots([{ past: [3, 5] }, { past: [5, 1], today: "degraded" }]), { past: [1, 3, 5], today: "degraded" });
});

test("the top of the page names the worst state, and the rest are counted", () => {
  const up = monitor();
  assert.deepEqual(hero([up, monitor({ id: "p", paused: true }), monitor({ id: "n", state: null }), monitor({ id: "m", paused: true, pause_reason: "maintenance" })], NOW), {
    mood: "healthy",
    title: "Still singing",
    lead: "1 of 4 are up. 1 paused, 1 in maintenance, 1 has no data yet.",
    down: [],
  });
  assert.equal(hero([up, monitor({ id: "b" })], NOW).lead, "All 2 are up.");
  const slow = monitor({ id: "s", name: "API", state: "degraded", results: [...results("uuuuu", 63), { at: NOW, status: "degraded", message: "", latency_ms: 1840 }] });
  assert.deepEqual(hero([up, slow], NOW).title, "1 is slow");
  assert.equal(hero([up, slow], NOW).lead, "API is taking 1,840 ms. It usually takes 63 ms.");
  const downs = ["One", "Two", "Three"].map((name, i) => monitor({ id: `w${i}`, name, group: "Watchdogs", state: "down" }));
  const h = hero([up, slow, ...downs], NOW);
  assert.equal(h.mood, "down");
  assert.equal(h.title, "3 are down");
  assert.equal(h.lead, "All 3 are in Watchdogs. 1 is slow as well.");
  assert.equal(h.down.length, 3);
  assert.equal(hero([monitor({ name: "Solo", state: "down", results: results("udd") })], NOW).lead, "Solo has been down for 1 min.");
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
  assert.equal(changeText(changes, 0), "Recovered, 1 h 5 min after it became degraded");
  assert.equal(changeText(changes, 1), "Went down: HTTP 503");
  assert.equal(changeText(changes, 2), "Became degraded");
  assert.equal(changeText([{ at: 1, from: "down", to: "up", message: null, since_change_ms: 40_000 }], 0), "Recovered, 40 s after it went down");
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
  assert.deepEqual(parseRoute("/maintenance"), { page: "missing" });
  for (const r of [{ page: "monitors", open: "abc" }, { page: "edit", id: "abc" }, { page: "add", kind: "push" }, { page: "alerts" }] as const) {
    const url = new URL(href(r), "https://canary.example");
    assert.deepEqual(parseRoute(url.pathname, url.search), r);
  }
});

test("amounts with units", () => {
  assert.deepEqual(toAmount(3600, ["seconds", "minutes", "hours"]), { n: "1", unit: "hours" });
  assert.deepEqual(toAmount(90, ["seconds", "minutes", "hours"]), { n: "90", unit: "seconds" });
  assert.deepEqual(toAmount(0.8, ["milliseconds", "seconds"]), { n: "800", unit: "milliseconds" });
  assert.deepEqual(toAmount(0, ["seconds", "minutes"]), { n: "0", unit: "seconds" });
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

test("a new monitor sends a full body; an edit sends only what changed", () => {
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
    notify_type: null,
  });
  // Without group support the field is not sent: an older server refuses unknown fields.
  const old = buildBody({ ...emptyForm("push"), name: "Job", token: "abcdefghij" }, { groups: false });
  assert.ok("body" in old);
  assert.equal("group" in old.body, false);
  assert.equal(old.body.push_token, "abcdefghij");
  assert.equal(old.body.grace_seconds, 60);

  const existing = monitor({ notify_type: "telegram", notify_telegram_bot_token_set: true, notify_telegram_chat_id: "-100", group: "APIs" });
  const same = buildBody(formFrom(existing), { existing, installation: CLOUDFLARE, groups: true });
  assert.ok("body" in same);
  assert.deepEqual(same.body, {});
  const renamed = buildBody({ ...formFrom(existing), name: "API 2", every: { n: "5", unit: "minutes" } }, { existing, installation: CLOUDFLARE, groups: true });
  assert.ok("body" in renamed);
  assert.deepEqual(renamed.body, { name: "API 2", interval_seconds: 300 });
  // A saved bot token is kept when the field stays empty, and replaced when typed.
  const newToken = buildBody({ ...formFrom(existing), bot: "123456:abcdefghijklmnopqrstuvwxyz" }, { existing, groups: true });
  assert.ok("body" in newToken);
  assert.deepEqual(newToken.body, { notify_telegram_bot_token: "123456:abcdefghijklmnopqrstuvwxyz" });
  const off = buildBody({ ...formFrom(existing), channel: "none" }, { existing, groups: true });
  assert.ok("body" in off);
  assert.deepEqual(off.body, { notify_type: null });
  // The kind cannot change, so an edit never sends it.
  assert.equal("type" in renamed.body, false);
});

test("refused saves are said in the page's words", () => {
  assert.equal(
    saveProblem("over_budget", "Pull configuration is over the Cloudflare budget: at most 40 pull checks per minute are allowed, but this configuration would run 41 per minute."),
    "This would take web checks to 41 a minute. Cloudflare Free allows 40. Check less often, or pause another web monitor.",
  );
  assert.match(saveProblem("over_budget", "Configuration is over the Cloudflare budget: at most 50 results per minute (pull and push) are allowed, but this configuration would need 50.50 per minute."), /to 50\.50 a minute\. Cloudflare Free allows 50\./);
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
