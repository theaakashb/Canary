// The public page's stand-in API, its storage and its static rules: the demo's
// monitors, checks, alerts, maintenance windows and the promise that nothing
// leaves the browser.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { alertContent } from "../src/alerts/format.ts";
import { api, ApiError, setRequest } from "../src/client/lib/api.ts";
import { browserRouter, currentLocation, ownsLocation, pushRoute, routeNotice, routeTitle, setRouter, type Router } from "../src/client/lib/router.ts";
import { parseRoute } from "../src/client/lib/route.ts";
import type { ApiCheck, ApiFigure, ApiHistory, ApiInstallation, ApiMonitor, ApiShares, ApiUptime } from "../src/client/lib/types.ts";
import { createStandin, type MaintenanceWindow, type StorageLike } from "../site/standin.ts";
import { boardOnly, fromHashString, hashHref, initialHash } from "../site/demo-route.ts";
import { advanceTour, guideName, guideView, howFilled, prefillPlan } from "../site/tour-steps.ts";
import { IMPORT_PAGE_STUB, NO_WASM, readFont, siteResolveId } from "../vite.site.config.ts";

const ROOT = join(import.meta.dirname, "..");
const START = new Date(2026, 11, 23, 10, 0, 0).getTime();

class MemoryStorage implements StorageLike {
  map = new Map<string, string>();
  failSet = false;
  failRemove = false;
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.failSet) throw new Error("QuotaExceededError");
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    if (this.failRemove) throw new Error("blocked");
    this.map.delete(key);
  }
}

function setup(storage: StorageLike = new MemoryStorage()) {
  let clock = START;
  const standin = createStandin({ storage, now: () => clock, autoTick: false });
  return {
    standin,
    storage,
    get now() {
      return clock;
    },
    advance(ms: number) {
      clock += ms;
      standin.tick();
    },
    async call(method: string, path: string, body?: unknown) {
      const response = await standin.request(`/api/v1${path}`, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = response.status === 204 ? undefined : ((await response.json()) as Record<string, unknown>);
      return { status: response.status, data: data as Record<string, unknown> };
    },
  };
}

function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

test("the stand-in seeds the invented board: 18 monitors in four groups with 30 days", async () => {
  const { call } = setup();
  const { data } = await call("GET", "/monitors");
  const monitors = data.monitors as ApiMonitor[];
  assert.equal(monitors.length, 18);
  const groups = new Map<string, number>();
  for (const m of monitors) groups.set(m.group ?? "", (groups.get(m.group ?? "") ?? 0) + 1);
  assert.deepEqual(Object.fromEntries(groups), { Websites: 5, APIs: 5, Jobs: 5, Watchdogs: 3 });
  for (const m of monitors) {
    assert.equal(m.days?.length, 30, m.id);
    assert.equal(m.results.length <= 60, true);
    if (m.id === "cert") {
      assert.equal(m.state, null);
      assert.equal(m.uptime_30d, null);
      assert.equal(m.results.length, 0);
      assert.equal(m.days?.every((d) => d === null), true);
    } else {
      assert.ok(m.uptime_30d, m.id);
      const total = m.uptime_30d.up + m.uptime_30d.degraded + m.uptime_30d.down;
      assert.ok(Math.abs(total - 1) < 1e-9, m.id);
      assert.equal(m.days?.filter((d) => d !== null).length, 30, m.id);
    }
  }
  // The whole board's mean shares match the design's invented history.
  const withShares = monitors.filter((m) => m.uptime_30d);
  const mean = (k: "up" | "degraded" | "down") => withShares.reduce((s, m) => s + (m.uptime_30d?.[k] ?? 0), 0) / withShares.length;
  assert.ok(Math.abs(mean("up") * 100 - 99.92) < 0.02);
  assert.ok(Math.abs(mean("degraded") * 100 - 0.03) < 0.02);
  assert.ok(Math.abs(mean("down") * 100 - 0.05) < 0.02);
  // One paused, one in maintenance and one with no data.
  const byId = new Map(monitors.map((m) => [m.id, m]));
  assert.equal(byId.get("mailer")?.paused, true);
  assert.equal(byId.get("mailer")?.pause_reason, "manual");
  assert.equal(byId.get("img")?.paused, true);
  assert.equal(byId.get("img")?.pause_reason, "maintenance");
  assert.ok(byId.get("img")?.maintenance?.ends_at);
  assert.equal(byId.get("help")?.notify_type, null);
  assert.equal(byId.get("shop")?.keyword, "Add to cart");
  // The newest result is 40 seconds old, so the board reads "Checked 40 seconds ago".
  const newest = Math.max(...monitors.flatMap((m) => m.results.map((r) => r.at)));
  assert.equal(START - newest, 40_000);
});

test("time passes: checks run, timed pauses end, maintenance windows end and uptime accrues", async () => {
  const env = setup();
  const before = (await env.call("GET", "/monitors")).data.monitors as ApiMonitor[];
  const shopBefore = before.find((m) => m.id === "shop")!;
  // Shop front checks every minute; its next check is 20 s away.
  env.advance(21_000);
  const after = (await env.call("GET", "/monitors")).data.monitors as ApiMonitor[];
  const shopAfter = after.find((m) => m.id === "shop")!;
  assert.ok(shopAfter.results.at(-1)!.at > shopBefore.results.at(-1)!.at);
  assert.equal(shopAfter.results.length, 60);
  assert.equal(shopAfter.state, "up");
  assert.ok(shopAfter.days![29]!.up_ms > shopBefore.days![29]!.up_ms);

  // A timed pause ends by itself and stops counting time while paused.
  const paused = (await env.call("POST", "/monitors/docs/pause", { duration_seconds: 60 })).data as unknown as ApiMonitor;
  assert.equal(paused.paused, true);
  assert.equal(paused.paused_until, env.now + 60_000);
  env.advance(30_000);
  assert.equal(((await env.call("GET", "/monitors")).data.monitors as ApiMonitor[]).find((m) => m.id === "docs")!.paused, true);
  env.advance(31_000);
  const resumed = ((await env.call("GET", "/monitors")).data.monitors as ApiMonitor[]).find((m) => m.id === "docs")!;
  assert.equal(resumed.paused, false);
  assert.equal(resumed.pause_reason, null);

  // The seed maintenance window ends at 03:00 and Image resizer starts again.
  const end = ((await env.call("GET", "/monitors")).data.monitors as ApiMonitor[]).find((m) => m.id === "img")!.maintenance!.ends_at;
  env.advance(Math.max(0, end - env.now) + 1000);
  const img = ((await env.call("GET", "/monitors")).data.monitors as ApiMonitor[]).find((m) => m.id === "img")!;
  assert.equal(img.paused, false);
  assert.equal(img.maintenance, null);
});

test("add, edit, pause, resume and delete work against the stand-in", async () => {
  const env = setup();
  const created = await env.call("POST", "/monitors", {
    name: "My site",
    type: "pull",
    url: "https://my-site.example.com/",
    interval_seconds: 60,
    latency_threshold_ms: 800,
    notify_type: "telegram",
    notify_telegram_bot_token: "123456789:invented-token-for-demo",
    notify_telegram_chat_id: "-1000000000000",
  });
  assert.equal(created.status, 201);
  const m = created.data as unknown as ApiMonitor;
  assert.equal(m.name, "My site");
  assert.equal(m.state, null);
  assert.equal(m.uptime_30d, null);
  assert.equal(m.notify_telegram_bot_token_set, true);
  assert.equal(m.days?.every((d) => d === null), true);

  // The first check arrives a moment later and passes.
  env.advance(1300);
  const up = (await env.call("GET", `/monitors/${m.id}`)).data as unknown as ApiMonitor;
  assert.equal(up.state, "up");
  assert.equal(up.results.length, 1);
  assert.equal(up.uptime_30d?.up, 1);

  const edited = (await env.call("PATCH", `/monitors/${m.id}`, { name: "Shop watch", group: "Typed group" })).data as unknown as ApiMonitor;
  assert.equal(edited.name, "Shop watch");
  assert.equal(edited.group, "Typed group");

  const paused = (await env.call("POST", `/monitors/${m.id}/pause`, { duration_seconds: 3600 })).data as unknown as ApiMonitor;
  assert.equal(paused.paused, true);
  assert.equal(paused.pause_reason, "manual");
  const resumed = (await env.call("POST", `/monitors/${m.id}/resume`)).data as unknown as ApiMonitor;
  assert.equal(resumed.paused, false);

  assert.equal((await env.call("DELETE", `/monitors/${m.id}`)).status, 204);
  assert.equal((await env.call("GET", `/monitors/${m.id}`)).status, 404);
  assert.equal(((await env.call("GET", "/monitors")).data.monitors as ApiMonitor[]).length, 18);
});

test("the stand-in checks a monitor on request, and leaves a check that is about to come to its own moment", async () => {
  const env = setup();
  const made = (await env.call("POST", "/monitors", { name: "My site", type: "pull", url: "https://my-site.example.com/", interval_seconds: 60 })).data as unknown as ApiMonitor;
  const check = async () => (await env.call("POST", `/monitors/${made.id}/check`)).data as unknown as ApiCheck;
  assert.equal((await check()).monitor.state, null, "the first check comes a second after saving, as the tour shows it");
  env.advance(1200);
  const before = env.standin.getMonitor(made.id)!.results.length;
  env.advance(5000);
  const { result, monitor } = await check();
  assert.deepEqual([result?.status, monitor.state, monitor.results.length], ["up", "up", before + 1]);
  env.standin.takeDown(made.id);
  assert.deepEqual([(await check()).result?.status, (await check()).monitor.state], ["down", "up"], "a failure is said and not counted");
  await env.call("POST", `/monitors/${made.id}/pause`, {});
  assert.equal((await env.call("POST", `/monitors/${made.id}/check`)).status, 409);
  const push = (await env.call("POST", "/monitors", { name: "Backup", type: "push", interval_seconds: 3600 })).data;
  assert.equal((await env.call("POST", `/monitors/${push.id as string}/check`)).status, 400);
});

test("the tour's failures and recovery make the real alert text and a ring on today", async () => {
  const env = setup();
  const created = (await env.call("POST", "/monitors", { name: "My site", type: "pull", url: "https://my-site.example.com/", interval_seconds: 60 })).data as unknown as ApiMonitor;
  env.advance(1200);
  assert.equal(((await env.call("GET", `/monitors/${created.id}`)).data as unknown as ApiMonitor).state, "up");

  // Take it down: the first failure changes nothing; the second makes it down.
  env.standin.takeDown(created.id);
  const t0 = env.now;
  env.advance(800);
  let m = (await env.call("GET", `/monitors/${created.id}`)).data as unknown as ApiMonitor;
  assert.equal(m.state, "up");
  assert.equal(m.results.at(-1)!.status, "down");
  assert.equal(env.standin.getAlerts(created.id).length, 0);
  env.advance(1000);
  m = (await env.call("GET", `/monitors/${created.id}`)).data as unknown as ApiMonitor;
  assert.equal(m.state, "down");
  assert.equal(m.results.at(-1)!.status, "down");
  const downAlert = env.standin.getAlerts(created.id).at(-1)!;
  assert.equal(downAlert.from_state, "up");
  assert.equal(downAlert.to_state, "down");
  assert.equal(downAlert.created_at, t0 + 1800);
  assert.equal(alertContent({ id: m.id, name: m.name }, [downAlert]).text, `My site\ndown (was up), ${utc(t0 + 1800)}`);

  // Bring it back: one passing check recovers it, with the time since it went down.
  env.advance(2000);
  env.standin.bringBack(created.id);
  env.advance(800);
  m = (await env.call("GET", `/monitors/${created.id}`)).data as unknown as ApiMonitor;
  assert.equal(m.state, "up");
  const recovery = env.standin.getAlerts(created.id).at(-1)!;
  assert.equal(recovery.from_state, "down");
  assert.equal(recovery.to_state, "up");
  assert.ok(recovery.spell && recovery.spell.ms > 0);
  assert.deepEqual(recovery.spell.states, ["down"]);
  const text = alertContent({ id: m.id, name: m.name }, [recovery]).text;
  assert.match(text, /^My site\nrecovered \(was down\), \d+ s after it went down, \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  assert.ok(m.days![29]!.down_ms > 0, "today keeps the downtime");
  assert.ok((m.uptime_30d?.down ?? 0) > 0);
  // The side page's uptime answer lists the two changes, newest first.
  const uptime = (await env.call("GET", `/monitors/${created.id}/uptime`)).data as unknown as ApiUptime;
  assert.equal(uptime.changes[0].to, "up");
  assert.equal(uptime.changes[1].to, "down");
  assert.ok(uptime.uptime["24h"] && uptime.uptime["30d"]);
});

test("a switched-off window stops covering its monitors in the demo, and on covers them again", async () => {
  const env = setup();
  const img = async () => (await env.call("GET", "/monitors/img")).data as unknown as ApiMonitor;
  assert.equal((await env.call("PATCH", "/maintenance-windows/w-seed", { enabled: false })).status, 200);
  assert.equal((await img()).paused, false);
  assert.equal((await env.call("PATCH", "/maintenance-windows/w-seed", { enabled: true })).status, 200);
  assert.equal((await img()).pause_reason, "maintenance");
});

test("maintenance windows run, cover their monitors, end and repeat", async () => {
  const env = setup();
  const list = (await env.call("GET", "/maintenance-windows")).data.windows as MaintenanceWindow[];
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "Nightly maintenance");
  assert.ok(list[0].current);

  const start = env.now + 60_000;
  const created = await env.call("POST", "/maintenance-windows", {
    name: "Shop quiet",
    monitor_ids: ["shop"],
    mode: "once",
    starts_at: start,
    ends_at: start + 600_000,
  });
  assert.equal(created.status, 201);
  const w = created.data as unknown as MaintenanceWindow;
  assert.equal(w.current, null);
  env.advance(61_000);
  const shop = (await env.call("GET", "/monitors/shop")).data as unknown as ApiMonitor;
  assert.equal(shop.paused, true);
  assert.equal(shop.pause_reason, "maintenance");
  assert.equal(shop.maintenance?.name, "Shop quiet");
  assert.equal(shop.maintenance?.ends_at, start + 600_000);
  const running = ((await env.call("GET", "/maintenance-windows")).data.windows as MaintenanceWindow[]).find((x) => x.id === w.id)!;
  assert.ok(running.current);
  const ended = (await env.call("POST", `/maintenance-windows/${w.id}/end`)).data as unknown as MaintenanceWindow;
  assert.equal(ended.current, null);
  const shopAfter = (await env.call("GET", "/monitors/shop")).data as unknown as ApiMonitor;
  assert.equal(shopAfter.paused, false);
  assert.equal((await env.call("POST", `/maintenance-windows/${w.id}/end`)).status, 400);
  assert.equal((await env.call("DELETE", `/maintenance-windows/${w.id}`)).status, 204);

  // A repeating window runs during its own time zone's clock.
  const repeating = await env.call("POST", "/maintenance-windows", {
    name: "Nightly",
    monitor_ids: null,
    mode: "repeating",
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    local_start: "03:00",
    duration_seconds: 900,
    timezone: "UTC",
  });
  const rw = repeating.data as unknown as MaintenanceWindow;
  const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 24, h, m, 0)).getTime();
  env.advance(at(3, 5) - env.now);
  const during = ((await env.call("GET", "/maintenance-windows")).data.windows as MaintenanceWindow[]).find((x) => x.id === rw.id)!;
  assert.ok(during.current);
  assert.equal(during.current?.ends_at, at(3, 15));
  env.advance(at(3, 16) - env.now);
  const after = ((await env.call("GET", "/maintenance-windows")).data.windows as MaintenanceWindow[]).find((x) => x.id === rw.id)!;
  assert.equal(after.current, null);
});

test("settings, installation, session and test alerts answer locally", async () => {
  const env = setup();
  assert.deepEqual((await env.call("GET", "/settings")).data, { visibility: "off", public_refresh_seconds: 60, public_history_days: null });
  assert.deepEqual((await env.call("PATCH", "/settings", { visibility: "details" })).data, { visibility: "details", public_refresh_seconds: 60, public_history_days: null });
  assert.deepEqual((await env.call("PATCH", "/settings", { public_refresh_seconds: 300 })).data, { visibility: "details", public_refresh_seconds: 300, public_history_days: null });
  assert.equal((await env.call("PATCH", "/settings", { visibility: "bogus" })).status, 400);
  assert.equal((await env.call("PATCH", "/settings", { public_refresh_seconds: 120 })).status, 400);
  assert.equal((await env.call("PATCH", "/settings", { public_refresh_seconds: "60" })).status, 400);

  const inst = (await env.call("GET", "/installation")).data as unknown as ApiInstallation;
  assert.equal(inst.platform, "cloudflare");
  assert.equal(inst.min_interval_seconds, 60);
  assert.equal(inst.unverified_certificates, false);
  assert.equal(inst.web_checks_per_minute?.allowed, 40);
  assert.equal(inst.results_per_minute?.allowed, 50);

  assert.equal((await env.call("POST", "/session", { token: "anything" })).status, 200);
  assert.equal((await env.call("DELETE", "/session")).status, 204);
  // A monitor with no channel refuses a test; one with a channel accepts it locally.
  assert.equal((await env.call("POST", "/monitors/help/test-alert")).status, 400);
  assert.deepEqual((await env.call("POST", "/monitors/api/test-alert")).data, { ok: true });
});

test("state survives a reload in this browser; Start over resets it; blocked storage does not break it", async () => {
  const storage = new MemoryStorage();
  const first = setup(storage);
  await first.call("POST", "/monitors", { name: "Kept", type: "pull", url: "https://kept.example.com/", interval_seconds: 60 });
  await first.call("PATCH", "/settings", { visibility: "status", public_refresh_seconds: 900 });
  first.standin.setTour({ step: "3", monitorId: "m19" });

  const second = setup(storage);
  const monitors = (await second.call("GET", "/monitors")).data.monitors as ApiMonitor[];
  assert.equal(monitors.length, 19);
  assert.equal(monitors.at(-1)!.name, "Kept");
  assert.deepEqual((await second.call("GET", "/settings")).data, { visibility: "status", public_refresh_seconds: 900, public_history_days: null });
  assert.deepEqual(second.standin.getTour(), { step: "3", monitorId: "m19" });

  second.standin.reset();
  assert.equal(((await second.call("GET", "/monitors")).data.monitors as ApiMonitor[]).length, 18);
  assert.deepEqual((await second.call("GET", "/settings")).data, { visibility: "off", public_refresh_seconds: 60, public_history_days: null });
  assert.deepEqual(second.standin.getTour(), { step: "1" });

  // Storage that throws on every call: the page keeps working in memory.
  const blocked: StorageLike = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
    removeItem() {
      throw new Error("blocked");
    },
  };
  const offline = setup(blocked);
  assert.equal(((await offline.call("GET", "/monitors")).data.monitors as ApiMonitor[]).length, 18);
  const added = await offline.call("POST", "/monitors", { name: "In memory", type: "pull", url: "https://memory.example.com/", interval_seconds: 60 });
  assert.equal(added.status, 201);
  offline.standin.reset();
  assert.equal(((await offline.call("GET", "/monitors")).data.monitors as ApiMonitor[]).length, 18);

  // Storage that is full after a point: saves fail silently, the demo continues.
  const full = new MemoryStorage();
  full.failSet = true;
  full.failRemove = true;
  const cramped = setup(full);
  assert.equal((await cramped.call("POST", "/monitors", { name: "Still here", type: "pull", url: "https://full.example.com/", interval_seconds: 60 })).status, 201);
  assert.equal(((await cramped.call("GET", "/monitors")).data.monitors as ApiMonitor[]).length, 19);
  cramped.standin.reset();
  assert.equal(((await cramped.call("GET", "/monitors")).data.monitors as ApiMonitor[]).length, 18);
});

test("the dashboard's API calls go through the one injected request function", async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("fetch must not be called when a request function is injected");
  }) as typeof fetch;
  try {
    setRequest(async (url, init) => {
      calls.push(`${init.method} ${url}`);
      if (url === "/api/v1/monitors") return new Response(JSON.stringify({ monitors: [] }), { status: 200 });
      if (url === "/api/v1/maintenance-windows") return new Response(JSON.stringify({ windows: [] }), { status: 200 });
      if (url === "/api/v1/monitors/x/pause") return new Response(JSON.stringify({ error: "not_found", message: "gone" }), { status: 404 });
      return new Response(null, { status: 204 });
    });
    assert.deepEqual(await api.monitors(), []);
    assert.deepEqual(await api.windows(), []);
    await assert.rejects(() => api.pause("x"), (error: unknown) => error instanceof ApiError && error.status === 404 && error.code === "not_found");
    assert.deepEqual(calls, ["GET /api/v1/monitors", "GET /api/v1/maintenance-windows", "POST /api/v1/monitors/x/pause"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the page's sources keep their strict CSP, relative addresses and notices", () => {
  const headers = readFileSync(join(ROOT, "site/public/_headers"), "utf8");
  for (const directive of [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ]) {
    assert.ok(headers.includes(directive), `missing CSP directive ${directive}`);
  }
  const html = readFileSync(join(ROOT, "site/index.html"), "utf8");
  assert.ok(!html.includes("https://canary."), "a real domain is in the page");
  assert.equal((html.match(/https:\/\/YOUR-DOMAIN/g) ?? []).length, 2, "og:image and og:url keep the placeholder");
  assert.ok(html.includes('name="twitter:card" content="summary_large_image"'));
  assert.ok(html.includes('export ADMIN_TOKEN=$(node -p "crypto.randomUUID()")'));
  assert.ok(!html.includes("canary-demo-token"), "a fixed admin token is published on the page");
  assert.ok(html.includes("Keep that token"));
  assert.ok(html.includes('name="twitter:image:alt" content="Canary: a green bird'));
  for (const url of [...html.matchAll(/<script[^>]+src="([^"]+)"/g), ...html.matchAll(/<link[^>]+href="([^"]+)"/g)]) {
    assert.ok(!url[1].startsWith("/") && !url[1].includes("://"), `absolute asset address ${url[1]}`);
  }
  // No source file fetches, keeps cookies or reads storage without a guard.
  for (const file of ["main.tsx", "standin.ts", "tour.ts"]) {
    const text = readFileSync(join(ROOT, "site", file), "utf8");
    for (const banned of ["fetch(", "XMLHttpRequest", "WebSocket", "sendBeacon", "document.cookie", "navigator.send"]) {
      assert.ok(!text.includes(banned), `site/${file} uses ${banned}`);
    }
  }
  // Fonts and licences sit together; the bundled Preact notice is kept; the card is 1200 x 630.
  for (const name of ["Doto.woff2", "Geist.woff2", "GeistMono.woff2", "Doto-OFL.txt", "Geist-OFL.txt", "GeistMono-OFL.txt"]) {
    assert.ok(readFont(name).length > 0, `empty ${name}`);
  }
  assert.throws(() => readFont("Geist.woff2", join(ROOT, "no-fonts")), /needs the font file .*Geist\.woff2/);
  const notices = readFileSync(join(ROOT, "site/public/third-party-notices.txt"), "utf8");
  assert.ok(notices.includes("Preact") && notices.includes("MIT License") && notices.includes("SIL Open Font License"));
  const png = readFileSync(join(ROOT, "site/public/card.png"));
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
  // The site is separate from the app: its own output folder, its own Worker
  // config and name, and the container build leaves it out.
  const siteConfig = readFileSync(join(ROOT, "vite.site.config.ts"), "utf8");
  assert.ok(siteConfig.includes('outDir: "../dist-site"'));
  assert.ok(readFileSync(join(ROOT, "site/cloudflare.config.ts"), "utf8").includes('name: "canary-site"'));
  assert.ok(readFileSync(join(ROOT, "cloudflare.config.ts"), "utf8").includes('name: "canary"'));
  const dockerignore = readFileSync(join(ROOT, ".dockerignore"), "utf8").split(/\r?\n/);
  assert.ok(dockerignore.includes("site") && dockerignore.includes("dist-site"));
  assert.ok(!headers.includes("unsafe-inline"), "the CSP allows inline styles");
  const css = readFileSync(join(ROOT, "site/site.css"), "utf8");
  assert.ok(css.includes('a[href="/status"]'), "the demo does not hide the status page link");
  assert.ok(css.includes(".st-app { min-width: 0; min-height:"), "the demo does not reserve its height");
  assert.ok(css.includes(".st-step { min-width: 0;") && css.includes("overflow-wrap: anywhere;"), "the guide does not break long words");
  assert.ok(css.includes('a[href="/import"]'), "the demo does not hide the import page links");
  assert.ok(readFileSync(join(ROOT, "src/client/ui/app.tsx"), "utf8").includes("setRoute(pushRoute(to, replace))"), "navigate no longer reads the router's route");
  const mainSource = readFileSync(join(ROOT, "site/main.tsx"), "utf8");
  assert.ok(mainSource.includes("initialHash(last, location.hash)"), "the first screen gets no hash address");
  assert.ok(mainSource.includes('history.replaceState(null, "", firstHash)'), "the first screen's hash address is not written");
  assert.ok(mainSource.includes('if (location.hash && location.hash !== "#")'), "a plain anchor no longer returns to the board");
  assert.ok(mainSource.includes("hashLinks(app)"), "demo links do not carry hash addresses");
  assert.ok(mainSource.includes("new MutationObserver(() => hashLinks(app))"), "new demo links are not rewritten");
  assert.ok(css.includes(".st-app .cn-badge { display: none; }"), "the badge section is not hidden in the demo");
  assert.ok(!readFileSync(join(ROOT, "site/index.html"), "utf8").includes('rel="canonical"'), "the source page has a canonical link without SITE_URL");
  const appCss = readFileSync(join(ROOT, "src/client/styles/canary.css"), "utf8");
  assert.ok(appCss.includes(".cn-headline {") && appCss.includes("letter-spacing: -0.03em; overflow-wrap: anywhere;"), "headlines do not break long words");
  assert.ok(appCss.includes(".cn-lead { max-width: 560px; font-size: 18px; color: var(--soft); overflow-wrap: anywhere; }"), "lead text does not break long words");
  assert.ok(appCss.includes(".cn-notice p { flex: 1 1 300px; min-width: 0; overflow-wrap: anywhere; }"), "notices do not break long words");
  assert.ok(appCss.includes(".cn-pname > span { min-width: 0; overflow-wrap: anywhere; }"), "phone list names do not break long words");
});

test("the site build refuses to run without SITE_URL and says why", () => {
  const env = { ...process.env };
  delete env.SITE_URL;
  const vite = join(ROOT, "node_modules", ".bin", "vite");
  const result = spawnSync(vite, ["build", "--config", "vite.site.config.ts"], { cwd: ROOT, env, encoding: "utf8", timeout: 30_000 });
  assert.notEqual(result.status, 0);
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  assert.match(output, /SITE_URL is required for the site build/);
});


test("saved state with the wrong version, a missing field or a broken shape starts fresh", () => {
  const cases: [string, (raw: string) => string][] = [
    ["missing field", (raw) => {
      const s = JSON.parse(raw);
      delete s.monitors[0].scripted;
      return JSON.stringify(s);
    }],
    ["null monitor", (raw) => {
      const s = JSON.parse(raw);
      s.monitors[0] = null;
      return JSON.stringify(s);
    }],
    ["null window", (raw) => {
      const s = JSON.parse(raw);
      s.windows[0] = null;
      return JSON.stringify(s);
    }],
    ["missing results", (raw) => {
      const s = JSON.parse(raw);
      delete s.monitors[0].results;
      return JSON.stringify(s);
    }],
    ["missing alert failure field", (raw) => {
      const s = JSON.parse(raw);
      delete s.monitors[0].alert_failure;
      return JSON.stringify(s);
    }],
    ["unknown tour step", (raw) => {
      const s = JSON.parse(raw);
      s.tour.step = "6";
      return JSON.stringify(s);
    }],
    ["old format v1", (raw) => {
      const s = JSON.parse(raw);
      s.v = 1;
      return JSON.stringify(s);
    }],
    ["old format v2", (raw) => {
      const s = JSON.parse(raw);
      s.v = 2;
      return JSON.stringify(s);
    }],
    ["old format v3", (raw) => {
      const s = JSON.parse(raw);
      s.v = 3;
      return JSON.stringify(s);
    }],
    ["old format v4", (raw) => {
      const s = JSON.parse(raw);
      s.v = 4;
      return JSON.stringify(s);
    }],
    ["invalid refresh", (raw) => {
      const s = JSON.parse(raw);
      s.public_refresh_seconds = 120;
      return JSON.stringify(s);
    }],
    ["missing keyword field", (raw) => {
      const s = JSON.parse(raw);
      delete s.monitors[0].keyword;
      return JSON.stringify(s);
    }],
    ["alert time out of range", (raw) => {
      const s = JSON.parse(raw);
      s.monitors[0].alerts = [{ id: 1, from_state: "up", to_state: "down", created_at: 9_000_000_000_000_000, spell: null }];
      return JSON.stringify(s);
    }],
    ["fractional alert time", (raw) => {
      const s = JSON.parse(raw);
      s.monitors[0].alerts = [{ id: 1, from_state: "up", to_state: "down", created_at: 1.5, spell: null }];
      return JSON.stringify(s);
    }],
    ["too many alerts", (raw) => {
      const s = JSON.parse(raw);
      s.monitors[0].alerts = Array.from({ length: 21 }, (_, i) => ({ id: i, from_state: "up", to_state: "down", created_at: START, spell: null }));
      return JSON.stringify(s);
    }],
    ["too many sub-checks", (raw) => {
      const s = JSON.parse(raw);
      s.monitors[0].subchecks = Array.from({ length: 21 }, (_, i) => ({ name: `check ${i}`, state: "up", message: "ok", updated_at: START, ttl_seconds: null, expires_at: null }));
      return JSON.stringify(s);
    }],
    ["too many windows", (raw) => {
      const s = JSON.parse(raw);
      s.windows = Array.from({ length: 201 }, (_, i) => ({ ...s.windows[0], id: `w${i}` }));
      return JSON.stringify(s);
    }],
    ["very long name", (raw) => {
      const s = JSON.parse(raw);
      s.monitors[0].name = "A".repeat(100_000);
      return JSON.stringify(s);
    }],
    ["too many monitors", (raw) => {
      const s = JSON.parse(raw);
      s.monitors = Array.from({ length: 201 }, (_, i) => ({
        ...s.monitors[0],
        id: `m${i}`,
        results: [],
        alerts: [],
        days: Array.from({ length: 30 }, () => null),
      }));
      return JSON.stringify(s);
    }],
    ["too many results", (raw) => {
      const s = JSON.parse(raw);
      s.monitors[0].results = Array.from({ length: 61 }, () => ({ ...s.monitors[0].results[0] }));
      return JSON.stringify(s);
    }],
    ["oversized saved state", (raw) => raw],
    ["wrong days length", (raw) => {
      const s = JSON.parse(raw);
      s.monitors[0].days = [];
      return JSON.stringify(s);
    }],
    ["wrong hours length", (raw) => {
      const s = JSON.parse(raw);
      s.monitors[0].hours = [];
      return JSON.stringify(s);
    }],
    ["missing hours", (raw) => {
      const s = JSON.parse(raw);
      delete s.monitors[0].hours;
      return JSON.stringify(s);
    }],
    ["invalid visibility", (raw) => {
      const s = JSON.parse(raw);
      s.visibility = "public";
      return JSON.stringify(s);
    }],
    ["broken JSON", () => "{not json"],
    ["wrong root shape", () => "[]"],
  ];
  for (const [name, mutate] of cases) {
    const storage = new MemoryStorage();
    createStandin({ storage, now: () => START, autoTick: false });
    const raw = storage.getItem("canary.demo.v1");
    assert.ok(raw, name);
    let altered = mutate(raw);
    let marked = false;
    try {
      const parsed: unknown = JSON.parse(altered);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const state = parsed as { monitors?: unknown[] };
        if (Array.isArray(state.monitors)) {
          const index = state.monitors.findIndex((m) => typeof m === "object" && m !== null);
          if (index >= 0) {
            (state.monitors[index] as { id: string }).id = "marker";
            marked = true;
          }
        }
        altered = JSON.stringify(state);
        // Keep the oversized case over the raw character limit after re-serialising.
        if (name === "oversized saved state") altered += " ".repeat(1_000_001);
      }
    } catch {
      // Broken JSON has no monitor to mark; the fresh board below is the check.
    }
    storage.setItem("canary.demo.v1", altered);
    const fresh = createStandin({ storage, now: () => START, autoTick: false });
    assert.equal(fresh.listMonitors().length, 18, name);
    assert.deepEqual(fresh.getTour(), { step: "1" }, name);
    if (marked) assert.equal(fresh.listMonitors().some((m) => m.id === "marker"), false, `${name}: altered state was accepted`);
    const saved = JSON.parse(storage.getItem("canary.demo.v1") ?? "{}") as { v?: number; monitors?: unknown[] };
    assert.equal(saved.v, 5, name);
    assert.equal(saved.monitors?.length, 18, name);
  }
});

test("the demo takes a monitor down after the number of failed checks it is set to", async () => {
  for (const [n, words] of [[1, "failed a check"], [3, "failed 3 checks in a row"]] as const) {
    const env = setup();
    const made = (await env.call("POST", "/monitors", { name: "My site", type: "pull", url: "https://my-site.example.com/", interval_seconds: 60, failures_for_down: n })).data as unknown as ApiMonitor;
    assert.equal(made.failures_for_down, n);
    env.advance(1200);
    env.standin.takeDown(made.id);
    for (let i = 1; i <= n; i++) {
      env.advance(i === 1 ? 800 : 1000);
      const now = env.standin.getMonitor(made.id)!;
      assert.deepEqual([now.fail_count, now.state], [i, i === n ? "down" : "up"]);
    }
    const view = guideView({ step: "4", monitorId: made.id }, parseRoute("/", ""), env.standin.getMonitor(made.id), env.standin.getAlerts(made.id));
    assert.ok(view.text.startsWith(`My site ${words}.`), view.text);
    assert.equal((await env.call("PATCH", `/monitors/${made.id}`, { failures_for_down: 11 })).status, 400);
  }
});

test("tour steps follow the stand-in, including failures, recovery, pause, channel and deletion", async () => {
  const env = setup();
  const route = (path: string) => parseRoute(path, "");
  // Opening the form at step 1 starts the tour at step 2, using the visitor's own monitor.
  assert.deepEqual(advanceTour({ step: "1" }, route("/add"), undefined, null), { tour: { step: "2b" }, changed: true, deleted: false });
  // Step 2 opens the form; leaving it shows the way back to Add monitor.
  assert.deepEqual(advanceTour({ step: "2" }, route("/add"), undefined, null), { tour: { step: "2b" }, changed: true, deleted: false });
  assert.equal(guideView({ step: "2b" }, route("/"), undefined, []).text, "Press “Add monitor”.");
  assert.equal(guideView({ step: "2b" }, route("/add"), undefined, []).text, "We filled this in for you. Press “Save”. The demo won’t contact the address.");
  assert.match(guideView({ step: "2b" }, route("/add"), undefined, [], false, "rest").text, /^We filled in the rest for you\. Press “Save”\./);
  assert.match(guideView({ step: "2b" }, route("/add"), undefined, [], false, "nothing").text, /^Fill in the form, then press “Save”\./);
  const [name, url, slow, bot, chat] = Object.values(prefillPlan({ name: "", url: "", group: "", slow: "", channel: "none" })).filter((v) => typeof v === "string");
  assert.equal(howFilled([name, url, bot, chat], slow), "all");
  assert.equal(howFilled([name, bot, chat]), "all", "a push monitor has no address and no slow time");
  assert.equal(howFilled([name, url, "hook.example.com/x"], slow), "rest");
  assert.equal(howFilled(["Mine", "https://mine.example.com/"], slow), "rest", "only the slow time is the tour's");
  assert.equal(howFilled([name, url, ""], slow), "nothing");
  assert.equal(howFilled(["Night job", "hook.example.com/x"]), "nothing", "all of it is the visitor's");

  // Save: step 3, waiting, then up.
  const created = (await env.call("POST", "/monitors", {
    name: "My site",
    type: "pull",
    url: "https://my-site.example.com/",
    interval_seconds: 60,
    notify_type: "telegram",
    notify_telegram_bot_token: "123456789:invented-token-for-demo",
    notify_telegram_chat_id: "-1000000000000",
  })).data as unknown as ApiMonitor;
  const saved = advanceTour({ step: "2b" }, route("/monitors/" + created.id), undefined, created.id);
  assert.deepEqual(saved, { tour: { step: "3", monitorId: created.id, closeSide: true }, changed: true, deleted: false });
  let monitor = env.standin.getMonitor(created.id)!;
  assert.equal(guideView(saved.tour, route("/"), monitor, []).text, "Waiting for the first check of My site.");
  env.advance(1200);
  monitor = env.standin.getMonitor(created.id)!;
  assert.equal(monitor.state, "up");
  const upView = guideView(saved.tour, route("/"), monitor, []);
  assert.equal(upView.text, "My site is up. Take it down to see what Canary does.");
  assert.equal(upView.action?.label, "Take it down");

  // Two failures: step 3 to 4, with the message Canary would send.
  env.standin.takeDown(created.id);
  env.advance(800);
  assert.equal(env.standin.getMonitor(created.id)!.state, "up", "the first failure changes nothing");
  env.advance(1000);
  monitor = env.standin.getMonitor(created.id)!;
  assert.equal(monitor.state, "down");
  const at4 = advanceTour(saved.tour, route("/"), monitor, null);
  assert.deepEqual(at4.tour, { step: "4", monitorId: created.id, closeSide: true });
  const downView = guideView(at4.tour, route("/"), monitor, env.standin.getAlerts(created.id));
  assert.match(downView.text, /^My site failed two checks in a row\. Canary would send you this on Telegram:$/);
  assert.match(downView.message ?? "", /^My site\ndown \(was up\), \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  assert.equal(downView.messageLabel, "Telegram message");

  // Recovery: step 4 to 5, with the recovery message.
  env.standin.bringBack(created.id);
  env.advance(800);
  monitor = env.standin.getMonitor(created.id)!;
  assert.equal(monitor.state, "up");
  const at5 = advanceTour(at4.tour, route("/"), monitor, null);
  assert.equal(at5.tour.step, "5");
  const backView = guideView(at5.tour, route("/"), monitor, env.standin.getAlerts(created.id));
  assert.match(backView.text, /^My site is back up\. You’d get this message, and a ring marks today in its history:$/);
  assert.match(backView.message ?? "", /recovered \(was down\), \d+ s after it went down/);

  // Deleting the monitor ends the tour and says so.
  assert.equal((await env.call("DELETE", `/monitors/${created.id}`)).status, 204);
  const gone = advanceTour(at5.tour, route("/"), env.standin.getMonitor(created.id), null);
  assert.equal(gone.deleted, true);
  assert.equal(gone.tour.step, "done");
  assert.equal(guideView(gone.tour, route("/"), undefined, [], gone.deleted).text, "Your monitor was deleted. That’s the tour. The demo is yours to play with.");
});

test("pausing, editing the channel or using a push monitor changes the guide's words and keeps the way forward", async () => {
  const env = setup();
  const route = parseRoute("/", "");
  const created = (await env.call("POST", "/monitors", {
    name: "My site",
    type: "pull",
    url: "https://my-site.example.com/",
    interval_seconds: 60,
    notify_type: "telegram",
    notify_telegram_bot_token: "123456789:invented-token-for-demo",
    notify_telegram_chat_id: "-1000000000000",
  })).data as unknown as ApiMonitor;
  env.advance(1200);
  const tour = { step: "3" as const, monitorId: created.id };

  // Pause at step 3: the guide says so and Take it down still works (it resumes first).
  await env.call("POST", `/monitors/${created.id}/pause`, { duration_seconds: 3600 });
  let monitor = env.standin.getMonitor(created.id)!;
  assert.equal(monitor.paused, true);
  const pausedUp = guideView(tour, route, monitor, []);
  assert.equal(pausedUp.text, "My site is paused. Take it down to see what Canary does.");
  assert.equal(pausedUp.action?.label, "Take it down");
  env.standin.takeDown(created.id);
  assert.equal(env.standin.getMonitor(created.id)!.paused, false, "Take it down resumes the monitor");
  env.advance(1800);
  monitor = env.standin.getMonitor(created.id)!;
  assert.equal(monitor.state, "down");
  const at4 = advanceTour(tour, route, monitor, null).tour;
  assert.equal(at4.step, "4");

  // Pause at step 4: the guide says so, hides the message, and Bring it back still works.
  await env.call("POST", `/monitors/${created.id}/pause`, { duration_seconds: 3600 });
  monitor = env.standin.getMonitor(created.id)!;
  assert.equal(monitor.paused, true);
  const pausedDown = guideView(at4, route, monitor, env.standin.getAlerts(created.id));
  assert.equal(pausedDown.text, "My site is paused. Bring it back to continue the tour.");
  assert.equal(pausedDown.message, undefined);
  assert.equal(pausedDown.action?.label, "Bring it back");
  env.standin.bringBack(created.id);
  assert.equal(env.standin.getMonitor(created.id)!.paused, false, "Bring it back resumes the monitor");
  env.advance(800);
  assert.equal(env.standin.getMonitor(created.id)!.state, "up");

  // Channel None: no Telegram claim and no bubble.
  await env.call("PATCH", `/monitors/${created.id}`, { notify_type: null });
  env.standin.takeDown(created.id);
  env.advance(1800);
  monitor = env.standin.getMonitor(created.id)!;
  const noneView = guideView(at4, route, monitor, env.standin.getAlerts(created.id));
  assert.equal(noneView.text, "My site failed two checks in a row. It has no alert channel, so nobody is told.");
  assert.equal(noneView.message, undefined);
  // Webhook: says webhook and keeps the message.
  await env.call("PATCH", `/monitors/${created.id}`, { notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/canary" });
  monitor = env.standin.getMonitor(created.id)!;
  const hookView = guideView(at4, route, monitor, env.standin.getAlerts(created.id));
  assert.equal(hookView.text, "My site failed two checks in a row. Canary would send this to your webhook:");
  assert.ok(hookView.message);

  // A push monitor goes down on a missed deadline, and the guide says that.
  const push = (await env.call("POST", "/monitors", { name: "Night job", type: "push", interval_seconds: 3600 })).data as unknown as ApiMonitor;
  env.advance(1200);
  env.standin.takeDown(push.id);
  env.advance(1800);
  const pushMonitor = env.standin.getMonitor(push.id)!;
  assert.equal(pushMonitor.state, "down");
  const pushView = guideView({ step: "4", monitorId: push.id }, route, pushMonitor, env.standin.getAlerts(push.id));
  assert.equal(pushView.text, "Night job missed its deadline. It has no alert channel, so nobody is told.");
});

test("paused time does not count for uptime", async () => {
  const env = setup();
  const created = (await env.call("POST", "/monitors", { name: "My site", type: "pull", url: "https://my-site.example.com/", interval_seconds: 60 })).data as unknown as ApiMonitor;
  env.advance(1200);
  env.advance(10_000);
  const before = env.standin.getMonitor(created.id)!.days![29]!.up_ms;
  await env.call("POST", `/monitors/${created.id}/pause`, { duration_seconds: 60_000 });
  env.advance(60_000);
  await env.call("POST", `/monitors/${created.id}/resume`);
  env.advance(10_000);
  const after = env.standin.getMonitor(created.id)!.days![29]!.up_ms;
  const added = after - before;
  assert.ok(added > 8_000 && added < 15_000, `paused minute was counted: added ${added} ms`);
});

test("router: push and replace, the /status rule and the title hook", () => {
  const calls: string[] = [];
  const g = globalThis as unknown as {
    location?: { pathname: string; search: string };
    history?: { pushState(...args: unknown[]): void; replaceState(...args: unknown[]): void };
  };
  const oldLocation = g.location;
  const oldHistory = g.history;
  g.location = { pathname: "/settings", search: "?from=test" };
  g.history = {
    pushState: (...args: unknown[]) => {
      const to = new URL(String(args[2]), "https://example.com");
      g.location = { pathname: to.pathname, search: to.search };
      calls.push(`push:${String(args[2])}`);
    },
    replaceState: (...args: unknown[]) => {
      const to = new URL(String(args[2]), "https://example.com");
      g.location = { pathname: to.pathname, search: to.search };
      calls.push(`replace:${String(args[2])}`);
    },
  };
  try {
    setRouter(browserRouter);
    assert.deepEqual(currentLocation(), { pathname: "/settings", search: "?from=test" });
    assert.deepEqual(pushRoute("/alerts"), { page: "alerts" });
    assert.deepEqual(pushRoute("/settings", true), { page: "settings" });
    assert.deepEqual(calls, ["push:/alerts", "replace:/settings"]);
    assert.equal(ownsLocation(new URL("https://example.com/status")), false);
    assert.equal(ownsLocation(new URL("https://example.com/status/app.js")), false);
    assert.equal(ownsLocation(new URL("https://example.com/api/v1/monitors")), false);
    assert.equal(ownsLocation(new URL("https://example.com/alerts")), true);
    assert.equal(routeTitle("Monitors · Canary"), "Monitors · Canary");
    assert.equal(routeNotice("side", { channel: "Telegram" }, "Test sent through Telegram."), "Test sent through Telegram.");
    const demo: Router = {
      current: () => ({ pathname: "/", search: "" }),
      push() {},
      owns: (url) => url.pathname !== "/api",
      title: () => "Canary: an uptime monitor you run yourself",
      notice: (surface, detail) =>
        surface === "side"
          ? `The demo sends nothing. The real Canary would send a test through ${detail.channel} now.`
          : surface === "alerts"
            ? `The demo sends nothing. The real Canary would send a test for ${detail.name} now.`
            : "The demo sends nothing. The real Canary would send a test alert now.",
    };
    let current: { pathname: string; search: string } = { pathname: "/", search: "" };
    const normalizing: Router = {
      current: () => current,
      push(to) {
        current = to.replace(/\/+$/, "") === "/import" ? { pathname: "/", search: "" } : { pathname: to, search: "" };
      },
      owns: () => true,
    };
    setRouter(normalizing);
    // A router that sends /import to the board decides the route, not the address that was asked for.
    assert.deepEqual(pushRoute("/import"), { page: "monitors" });
    setRouter(demo);
    assert.equal(ownsLocation(new URL("https://example.com/status")), true);
    assert.equal(routeTitle("Monitors · Canary"), "Canary: an uptime monitor you run yourself");
    assert.equal(routeNotice("side", { channel: "Telegram" }, "Test sent through Telegram."), "The demo sends nothing. The real Canary would send a test through Telegram now.");
    assert.equal(routeNotice("alerts", { name: "API" }, "Test sent for API."), "The demo sends nothing. The real Canary would send a test for API now.");
    assert.equal(routeNotice("edit", {}, "Test sent."), "The demo sends nothing. The real Canary would send a test alert now.");
  } finally {
    setRouter(browserRouter);
    g.location = oldLocation;
    g.history = oldHistory;
  }
});

test("groups join ignoring case, push tokens cannot repeat, and the Cloudflare budget is enforced", async () => {
  const env = setup();
  const lower = (await env.call("POST", "/monitors", { name: "Lower", type: "pull", url: "https://lower.example.com/", interval_seconds: 3600, group: "websites" })).data as unknown as ApiMonitor;
  assert.equal(lower.group, "Websites");
  const renamed = (await env.call("PATCH", "/monitors/docs", { group: "websites" })).data as unknown as ApiMonitor;
  assert.equal(renamed.group, "Websites");

  const token = "same-token-123";
  const firstPush = await env.call("POST", "/monitors", { name: "Push one", type: "push", interval_seconds: 3600, push_token: token });
  assert.equal(firstPush.status, 201);
  const secondPush = await env.call("POST", "/monitors", { name: "Push two", type: "push", interval_seconds: 3600, push_token: token });
  assert.equal(secondPush.status, 409);
  assert.equal(secondPush.data.error, "push_token_in_use");

  // One-minute pull monitors are refused once the Cloudflare budget of 40 a minute is full.
  let refused: { status: number; data: Record<string, unknown> } | undefined;
  for (let i = 0; i < 60; i++) {
    const added = await env.call("POST", "/monitors", { name: `Budget ${i}`, type: "pull", url: "https://budget.example.com/", interval_seconds: 60 });
    if (added.status !== 201) {
      refused = added;
      break;
    }
  }
  assert.ok(refused, "the budget never refused a monitor");
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error, "over_budget");
  assert.match(String(refused.data.message), /at most 40 pull checks per minute are allowed, but this configuration would run [\d.]+ per minute/);
  const inst = (await env.call("GET", "/installation")).data as unknown as ApiInstallation;
  assert.ok((inst.web_checks_per_minute?.used ?? 0) <= 40);
});


test("keywords are kept, changed and cleared; HEAD and push monitors are refused; the keyword budget is enforced", async () => {
  const env = setup();
  const created = await env.call("POST", "/monitors", { name: "Keyword site", type: "pull", url: "https://keyword.example.com/", interval_seconds: 3600, keyword: "Buy now" });
  assert.equal(created.status, 201);
  const m = created.data as unknown as ApiMonitor;
  assert.equal(m.keyword, "Buy now");
  // Exact text, not trimmed; changed; cleared with null or empty string.
  assert.equal(((await env.call("PATCH", `/monitors/${m.id}`, { keyword: "  Buy now  " })).data as unknown as ApiMonitor).keyword, "  Buy now  ");
  assert.equal(((await env.call("PATCH", `/monitors/${m.id}`, { keyword: "Checkout" })).data as unknown as ApiMonitor).keyword, "Checkout");
  assert.equal(((await env.call("PATCH", `/monitors/${m.id}`, { keyword: null })).data as unknown as ApiMonitor).keyword, null);
  await env.call("PATCH", `/monitors/${m.id}`, { keyword: "Again" });
  assert.equal(((await env.call("PATCH", `/monitors/${m.id}`, { keyword: "" })).data as unknown as ApiMonitor).keyword, null);

  // HEAD cannot check a keyword, on create or on change; clearing it while switching to HEAD is allowed.
  const headCreate = await env.call("POST", "/monitors", { name: "Head site", type: "pull", url: "https://head.example.com/", interval_seconds: 3600, method: "HEAD", keyword: "x" });
  assert.equal(headCreate.status, 400);
  assert.match(String(headCreate.data.message), /keyword cannot be checked with method HEAD/);
  const headEdit = (await env.call("POST", "/monitors", { name: "Head edit", type: "pull", url: "https://head-edit.example.com/", interval_seconds: 3600, keyword: "x" })).data as unknown as ApiMonitor;
  assert.equal((await env.call("PATCH", `/monitors/${headEdit.id}`, { method: "HEAD" })).status, 400);
  assert.equal((await env.call("PATCH", `/monitors/${headEdit.id}`, { method: "HEAD", keyword: null })).status, 200);

  // Push monitors cannot have one; length and control characters are checked.
  const pushKeyword = await env.call("POST", "/monitors", { name: "Push keyword", type: "push", interval_seconds: 3600, keyword: "x" });
  assert.equal(pushKeyword.status, 400);
  assert.match(String(pushKeyword.data.message), /keyword is only allowed for pull monitors/);
  assert.equal((await env.call("POST", "/monitors", { name: "Long", type: "pull", url: "https://long.example.com/", interval_seconds: 3600, keyword: "a".repeat(200) })).status, 201);
  assert.equal((await env.call("POST", "/monitors", { name: "Too long", type: "pull", url: "https://long2.example.com/", interval_seconds: 3600, keyword: "a".repeat(201) })).status, 400);
  assert.equal((await env.call("POST", "/monitors", { name: "Control", type: "pull", url: "https://control.example.com/", interval_seconds: 3600, keyword: "a\u0007b" })).status, 400);

  // Keyword budget on Cloudflare: 4 a minute. Seed has one; three more fit, a fourth is refused.
  const kw = setup();
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const added = await kw.call("POST", "/monitors", { name: `Keyword ${i}`, type: "pull", url: `https://keyword-${i}.example.com/`, interval_seconds: 60, keyword: "ok" });
    assert.equal(added.status, 201);
    ids.push((added.data as unknown as ApiMonitor).id);
  }
  const over = await kw.call("POST", "/monitors", { name: "Keyword five", type: "pull", url: "https://keyword-five.example.com/", interval_seconds: 60, keyword: "ok" });
  assert.equal(over.status, 400);
  assert.equal(over.data.error, "over_budget");
  assert.match(String(over.data.message), /at most 4 keyword checks per minute are allowed, but this configuration would run 5 per minute/);
  // An open-ended pause frees its place; a timed pause still counts.
  await kw.call("POST", `/monitors/${ids[0]}/pause`);
  assert.equal((await kw.call("POST", "/monitors", { name: "Keyword five", type: "pull", url: "https://keyword-five.example.com/", interval_seconds: 60, keyword: "ok" })).status, 201);
  await kw.call("POST", `/monitors/${ids[1]}/pause`, { duration_seconds: 3600 });
  const timed = await kw.call("POST", "/monitors", { name: "Keyword six", type: "pull", url: "https://keyword-six.example.com/", interval_seconds: 60, keyword: "ok" });
  assert.equal(timed.status, 400);
  assert.equal(timed.data.error, "over_budget");
});


test("the guide shortens very long names and the prefill leaves typed text alone", () => {
  const long = "A".repeat(200);
  const short = guideName(long);
  assert.equal(Array.from(short).length, 40);
  assert.ok(short.endsWith("…"));
  assert.equal(guideName("My site"), "My site");
  assert.equal(guideName("B".repeat(40)), "B".repeat(40));
  assert.equal(guideName("B".repeat(41)), "B".repeat(39) + "…");

  const monitor = (name: string): ApiMonitor => ({
    id: "m1",
    name,
    type: "pull",
    interval_seconds: 60,
    grace_seconds: 0,
    url: "https://my-site.example.com/",
    method: "GET",
    expected_status: null,
    timeout_ms: 8000,
    latency_threshold_ms: 800,
    follow_redirects: false,
    ignore_tls: false,
    keyword: null,
    push_token: null,
    notify_type: "telegram",
    notify_webhook_url_set: false,
    notify_telegram_bot_token_set: true,
    notify_telegram_chat_id: "-1000000000000",
    notify_telegram_thread_id: null,
    notify_telegram_silent: false,
    paused: false,
    paused_until: null,
    push_limit_per_hour: 120,
    state: "up",
    own_state: "up",
    own_message: null,
    own_at: START,
    subchecks: [],
    results: [],
    deadline_at: null,
    created_at: START, updated_at: 0,
    alert_failure: null,
  });
  const view = guideView({ step: "3", monitorId: "m1" }, parseRoute("/", ""), monitor(long), []);
  assert.ok(view.text.includes(short));
  assert.equal(view.text.includes("A".repeat(41)), false);
  const downAlert = { id: 1, from_state: "up" as const, to_state: "down" as const, created_at: START, spell: null };
  const down = guideView({ step: "4", monitorId: "m1" }, parseRoute("/", ""), monitor(long), [downAlert]);
  assert.ok(down.text.includes(short));
  assert.ok((down.message ?? "").startsWith(`${short}\n`));
  assert.equal((down.message ?? "").includes("A".repeat(41)), false);

  // Empty form: everything is filled and Telegram is chosen.
  assert.deepEqual(prefillPlan({ name: "", url: "", group: "", slow: "", channel: "none" }), {
    telegram: true,
    name: "My site",
    url: "https://my-site.example.com/",
    slow: "800",
    bot: "123456789:invented-token-for-demo",
    chat: "-1000000000000",
  });
  // Typed name and address stay; only the empty slow field is filled and the channel is left alone.
  const typed = prefillPlan({ name: "Mine own", url: "https://mine.example.com/", group: "", slow: "", channel: "none" });
  assert.deepEqual(typed, { telegram: false, slow: "800" });
  assert.equal("name" in typed, false);
  assert.equal("url" in typed, false);
  // A chosen channel is kept even when the text fields are empty.
  assert.equal(prefillPlan({ name: "", url: "", group: "", slow: "", channel: "webhook" }).telegram, false);
});

test("the stand-in refuses an address over 2,048 characters, as the API does, and keeps 2,048", async () => {
  const env = setup();
  const base = "https://long.example.com/";
  const at = (n: number) => base + "a".repeat(n - base.length);
  const over = await env.call("POST", "/monitors", { name: "Too long", type: "pull", url: at(2049), interval_seconds: 3600 });
  assert.equal(over.status, 400);
  assert.match(String(over.data.message), /url must be at most 2048 characters/);
  const ok = await env.call("POST", "/monitors", { name: "Long enough", type: "pull", url: at(2048), interval_seconds: 3600 });
  assert.equal(ok.status, 201);
  const id = (ok.data as unknown as ApiMonitor).id;
  assert.equal((await env.call("PATCH", `/monitors/${id}`, { url: at(2049) })).status, 400);
  assert.equal((await env.call("PATCH", `/monitors/${id}`, { url: at(2048) })).status, 200);
  // The 2,048-character address survives a reload.
  const again = createStandin({ storage: env.storage, now: () => env.now, autoTick: false });
  assert.equal(again.getMonitor(id)?.url, at(2048));
});


test("demo address rules: /import with trailing slashes, unknown hashes and hash links", () => {
  assert.deepEqual(boardOnly({ pathname: "/import", search: "" }), { pathname: "/", search: "" });
  assert.deepEqual(boardOnly({ pathname: "/import/", search: "" }), { pathname: "/", search: "" });
  assert.deepEqual(boardOnly({ pathname: "/import///", search: "?a=1" }), { pathname: "/", search: "" });
  assert.deepEqual(boardOnly({ pathname: "/imports", search: "" }), { pathname: "/imports", search: "" });
  assert.deepEqual(boardOnly({ pathname: "/settings/", search: "" }), { pathname: "/settings/", search: "" });
  assert.equal(initialHash({ pathname: "/", search: "" }, ""), "#/");
  assert.equal(initialHash({ pathname: "/settings", search: "?a=1" }, "#demo"), "#/settings?a=1");
  assert.equal(initialHash({ pathname: "/", search: "" }, "#/monitors/api"), null);
  assert.deepEqual(fromHashString("#/monitors/api"), { pathname: "/monitors/api", search: "" });
  assert.deepEqual(fromHashString("#/add?type=push"), { pathname: "/add", search: "?type=push" });
  assert.equal(fromHashString("#demo"), null);
  assert.equal(fromHashString(""), null);
  const origin = "https://example.com";
  assert.equal(hashHref("/monitors/api", origin), "#/monitors/api");
  assert.equal(hashHref("/add?type=push", origin), "#/add?type=push");
  assert.equal(hashHref("/", origin), "#/");
  assert.equal(hashHref("/import", origin), null);
  assert.equal(hashHref("/import/", origin), null);
  assert.equal(hashHref("/import///", origin), null);
  assert.equal(hashHref("https://github.com/theaakashb/Canary", origin), null);
  assert.equal(hashHref("#/settings", origin), null);
  assert.equal(hashHref("/api/v1/monitors", origin), null);
  assert.equal(hashHref("/status", origin), null);
});

test("the demo hides every importer link and the card or settings group around it", () => {
  const css = readFileSync(join(ROOT, "site/site.css"), "utf8");
  assert.ok(
    css.includes('.st-app a[href="/import"], .st-app .cn-fieldset:has(a[href="/import"]), .st-app .cn-card:has(a[href="/import"]) { display: none; }'),
    "the demo no longer hides the importer",
  );
  // Every link to the importer in the dashboard is written as the CSS expects it, inside a settings group or a card.
  const ui = join(ROOT, "src/client/ui");
  const found: string[] = [];
  for (const file of readdirSync(ui).filter((name) => name.endsWith(".tsx") && name !== "import.tsx")) {
    const source = readFileSync(join(ui, file), "utf8");
    for (const link of source.matchAll(/href=\{?["'`][^"'`]*\bimport\b[^"'`]*["'`]/g)) {
      assert.equal(link[0], 'href="/import"', `${file}: an importer link the demo's CSS does not hide`);
      // The containers open at the link: an unclosed fieldset or div.
      const open: string[] = [];
      for (const tag of source.slice(0, link.index).matchAll(/<(\/?)(div|fieldset)\b([^>]*?)(\/?)>/g)) {
        if (tag[4] === "/") continue;
        if (tag[1] === "/") open.pop();
        else open.push(tag[3]);
      }
      assert.ok(
        open.some((attributes) => /class="[^"]*\bcn-(fieldset|card)\b/.test(attributes)),
        `${file}: the importer link is not inside a .cn-fieldset or .cn-card the demo hides`,
      );
      found.push(file);
    }
  }
  assert.deepEqual(found.sort(), ["overview.tsx", "pages.tsx"], "the importer links are the empty board's card and the Settings group");
});

test("the site build swaps the import page for a stub and emits no WASM", () => {
  assert.equal(siteResolveId("./import.tsx", "/repo/src/client/ui/app.tsx"), IMPORT_PAGE_STUB);
  assert.equal(siteResolveId("sql.js/dist/sql-wasm.wasm?url", "/repo/src/client/ui/app.tsx"), NO_WASM);
  assert.equal(siteResolveId("./import.tsx", "/repo/src/client/ui/other.tsx"), null);
  assert.equal(siteResolveId("./other.tsx", "/repo/src/client/ui/app.tsx"), null);
  const vite = join(ROOT, "node_modules", ".bin", "vite");
  const result = spawnSync(vite, ["build", "--config", "vite.site.config.ts"], {
    cwd: ROOT,
    env: { ...process.env, SITE_URL: "https://example.com" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const files = readdirSync(join(ROOT, "dist-site"), { recursive: true, encoding: "utf8" }) as string[];
  for (const name of ["Doto.woff2", "Geist.woff2", "GeistMono.woff2", "Doto-OFL.txt", "Geist-OFL.txt", "GeistMono-OFL.txt"]) {
    assert.ok(files.includes(join("fonts", name)), `${name} was not built`);
  }
  assert.equal(files.some((f) => f.endsWith(".wasm")), false, "a WASM file was built");
  assert.equal(files.some((f) => f.includes("sql-wasm")), false, "the sql.js chunk was built");
  const script = files.find((f) => f.startsWith("assets/site-") && f.endsWith(".js"));
  assert.ok(script, "the site script was not built");
  const text = readFileSync(join(ROOT, "dist-site", script), "utf8");
  assert.equal(text.includes("sql-wasm"), false, "the site script contains sql.js");
  assert.equal(text.includes("Uptime Kuma database (v1)"), false, "the import page is still in the site script");
  assert.equal(text.includes("readKumaSnapshot"), false, "the import page code is still in the site script");
  const builtHtml = readFileSync(join(ROOT, "dist-site", "index.html"), "utf8");
  assert.ok(builtHtml.includes('<link rel="canonical" href="https://example.com/" />'), "the built page has no canonical link with SITE_URL");
});


test("history figures agree with the 60 results, days, uptime split and incidents", async () => {
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const sharesOf = (figures: readonly (ApiFigure | null)[]): ApiShares | null => {
    let up = 0;
    let degraded = 0;
    let down = 0;
    for (const f of figures) {
      if (!f) continue;
      up += f.up_ms;
      degraded += f.degraded_ms;
      down += f.down_ms;
    }
    const total = up + degraded + down;
    return total > 0 ? { up: up / total, degraded: degraded / total, down: down / total } : null;
  };
  const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;
  const env = setup();
  const monitors = (await env.call("GET", "/monitors")).data.monitors as ApiMonitor[];
  for (const m of monitors) {
    const history = (await env.call("GET", `/monitors/${m.id}/history`)).data as unknown as ApiHistory;
    assert.equal(history.hours.length, 168, m.id);
    assert.equal(history.days.length, 365, m.id);
    assert.equal(history.hours_start, Math.floor(env.now / HOUR) * HOUR - 167 * HOUR, m.id);
    assert.equal(history.days_start, Math.floor(env.now / DAY) * DAY - 364 * DAY, m.id);
    assert.deepEqual(history.days.slice(-30), m.days, m.id);
    const last30 = sharesOf(history.days.slice(-30));
    if (m.uptime_30d === null) assert.equal(last30, null, m.id);
    else {
      assert.ok(last30, m.id);
      assert.ok(close(last30.up, m.uptime_30d!.up) && close(last30.degraded, m.uptime_30d!.degraded) && close(last30.down, m.uptime_30d!.down), m.id);
    }
    // Every hour belongs to a day with data and never exceeds that day.
    for (let i = 0; i < history.hours.length; i++) {
      const hour = history.hours[i];
      if (!hour) continue;
      const ds = Math.floor((history.hours_start + i * HOUR) / DAY) * DAY;
      const day = history.days[Math.round((ds - history.days_start) / DAY)];
      assert.ok(day, `${m.id}: hour without a day`);
      assert.ok(hour.up_ms <= day.up_ms && hour.degraded_ms <= day.degraded_ms && hour.down_ms <= day.down_ms, `${m.id}: hour exceeds day`);
    }
    // A day fully inside the 168-hour window adds up to its daily figure.
    for (let d = 0; d < history.days.length; d++) {
      const ds = history.days_start + d * DAY;
      if (ds < history.hours_start || ds + DAY > env.now) continue;
      const sum: ApiFigure = { up_ms: 0, degraded_ms: 0, down_ms: 0 };
      for (let i = 0; i < history.hours.length; i++) {
        const hs = history.hours_start + i * HOUR;
        if (hs < ds || hs >= ds + DAY) continue;
        const hour = history.hours[i];
        if (hour) {
          sum.up_ms += hour.up_ms;
          sum.degraded_ms += hour.degraded_ms;
          sum.down_ms += hour.down_ms;
        }
      }
      assert.deepEqual(history.days[d] ?? { up_ms: 0, degraded_ms: 0, down_ms: 0 }, sum, `${m.id}: day ${d} does not match its hours`);
    }
    // Uptime rows come from the same figures the bars show.
    const uptime = (await env.call("GET", `/monitors/${m.id}/uptime`)).data as unknown as ApiUptime;
    const last24 = sharesOf(history.hours.slice(-24));
    const week = sharesOf(history.hours);
    if (last24 === null) assert.equal(uptime.uptime["24h"], null, m.id);
    else assert.ok(uptime.uptime["24h"] && close(uptime.uptime["24h"]!.up, last24.up) && close(uptime.uptime["24h"]!.down, last24.down), `${m.id}: 24h`);
    if (week === null) assert.equal(uptime.uptime["7d"], null, m.id);
    else assert.ok(uptime.uptime["7d"] && close(uptime.uptime["7d"]!.up, week.up) && close(uptime.uptime["7d"]!.down, week.down), `${m.id}: 7d`);
    // Every result agrees with its hour and day, not just the newest one.
    for (const result of m.results) {
      const ds = Math.floor(result.at / DAY) * DAY;
      const day = history.days[Math.round((ds - history.days_start) / DAY)];
      assert.ok(day, `${m.id}: result without a day`);
      const key = result.status === "up" ? "up_ms" : result.status === "degraded" ? "degraded_ms" : "down_ms";
      assert.ok(day[key] > 0, `${m.id}: ${result.status} result on a day without it`);
      if (result.at >= history.hours_start && result.at < history.hours_start + 168 * HOUR) {
        const hour = history.hours[Math.floor((result.at - history.hours_start) / HOUR)];
        assert.ok(hour && hour[key] > 0, `${m.id}: ${result.status} result in an hour without it`);
      }
    }
    // Every seeded change sits in an hour and day that show it.
    for (const alert of env.standin.getAlerts(m.id)) {
      if (alert.to_state === "up") continue;
      const key = alert.to_state === "down" ? "down_ms" : "degraded_ms";
      const ds = Math.floor(alert.created_at / DAY) * DAY;
      const day = history.days[Math.round((ds - history.days_start) / DAY)];
      assert.ok(day && day[key] > 0, `${m.id}: ${alert.to_state} change on a day without it`);
      if (alert.created_at >= history.hours_start && alert.created_at < history.hours_start + 168 * HOUR) {
        const hour = history.hours[Math.floor((alert.created_at - history.hours_start) / HOUR)];
        assert.ok(hour && hour[key] > 0, `${m.id}: ${alert.to_state} change in an hour without it`);
      }
    }
    // The newest result and newest change agree with the monitor's state.
    if (m.state !== null) {
      assert.ok(m.results.length > 0, m.id);
      assert.equal(m.results.at(-1)!.status, m.state, `${m.id}: last result`);
      const alerts = env.standin.getAlerts(m.id);
      if (alerts.length) assert.equal(alerts.at(-1)!.to_state, m.state, `${m.id}: last change`);
    }
  }
  // Seed incidents appear in the history, the changes and the 60 results together.
  const backupHistory = (await env.call("GET", "/monitors/backup/history")).data as unknown as ApiHistory;
  assert.ok(backupHistory.days.some((d) => d && d.down_ms > 0));
  assert.ok(env.standin.getAlerts("backup").some((a) => a.to_state === "down"));
  assert.ok(env.standin.getAlerts("backup").some((a) => a.to_state === "up"));
  assert.ok((monitors.find((m) => m.id === "backup")!.results ?? []).some((r) => r.status === "down"));
  const watchdogHistory = (await env.call("GET", "/monitors/wd1/history")).data as unknown as ApiHistory;
  assert.ok(watchdogHistory.hours.some((h) => h && h.down_ms > 0));

  // A monitor added in the demo fills the same figures as it goes down and recovers.
  const created = (await env.call("POST", "/monitors", { name: "My site", type: "pull", url: "https://my-site.example.com/", interval_seconds: 60 })).data as unknown as ApiMonitor;
  env.advance(1200);
  env.advance(5000);
  let history = (await env.call("GET", `/monitors/${created.id}/history`)).data as unknown as ApiHistory;
  assert.ok((history.hours.at(-1)?.up_ms ?? 0) > 0);
  assert.ok((history.days.at(-1)?.up_ms ?? 0) > 0);
  env.standin.takeDown(created.id);
  env.advance(1800);
  env.advance(2000);
  history = (await env.call("GET", `/monitors/${created.id}/history`)).data as unknown as ApiHistory;
  assert.ok((history.hours.at(-1)?.down_ms ?? 0) > 0);
  assert.ok((history.days.at(-1)?.down_ms ?? 0) > 0);
  const down = (await env.call("GET", `/monitors/${created.id}`)).data as unknown as ApiMonitor;
  assert.equal(down.state, "down");
  assert.ok((down.uptime_30d?.down ?? 0) > 0);
  assert.equal(down.uptime_30d ? close(sharesOf(history.days.slice(-30))!.down, down.uptime_30d.down) : false, true);
  env.standin.bringBack(created.id);
  env.advance(800);
  env.advance(2000);
  history = (await env.call("GET", `/monitors/${created.id}/history`)).data as unknown as ApiHistory;
  const up = (await env.call("GET", `/monitors/${created.id}`)).data as unknown as ApiMonitor;
  assert.equal(up.state, "up");
  assert.ok((history.days.at(-1)?.down_ms ?? 0) > 0 && (history.days.at(-1)?.up_ms ?? 0) > 0);
  const uptime = (await env.call("GET", `/monitors/${created.id}/uptime`)).data as unknown as ApiUptime;
  assert.equal(uptime.changes[0].to, "up");
  assert.equal(uptime.changes[1].to, "down");
  assert.ok(uptime.uptime["24h"] && uptime.uptime["7d"] && uptime.uptime["30d"]);
  assert.equal(env.standin.getAlerts(created.id).at(-1)!.to_state, "up");
});


test("seeded changes are ordered and recovery spells match at 00:01, 12:00 and 23:59 UTC", async () => {
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const sharesOf = (figures: readonly (ApiFigure | null)[]): ApiShares | null => {
    let up = 0;
    let degraded = 0;
    let down = 0;
    for (const f of figures) {
      if (!f) continue;
      up += f.up_ms;
      degraded += f.degraded_ms;
      down += f.down_ms;
    }
    const total = up + degraded + down;
    return total > 0 ? { up: up / total, degraded: degraded / total, down: down / total } : null;
  };
  for (const iso of ["2026-12-23T00:01:00Z", "2026-12-23T12:00:00Z", "2026-12-23T23:59:00Z"]) {
    const now = Date.parse(iso);
    const standin = createStandin({ storage: new MemoryStorage(), now: () => now, autoTick: false });
    for (const m of standin.listMonitors()) {
      const alerts = standin.getAlerts(m.id);
      for (let i = 1; i < alerts.length; i++) {
        assert.ok(alerts[i].created_at >= alerts[i - 1].created_at, `${iso} ${m.id}: changes out of order`);
      }
      for (let i = 0; i < alerts.length; i++) {
        const alert = alerts[i];
        if (alert.to_state !== "up" || !alert.spell) continue;
        let first = i;
        while (first > 0 && alerts[first - 1].to_state !== "up") first--;
        assert.equal(alert.spell.ms, alert.created_at - alerts[first].created_at, `${iso} ${m.id}: recovery spell`);
      }
      const history = (await (await standin.request(`/api/v1/monitors/${m.id}/history`, { method: "GET" })).json()) as ApiHistory;
      const uptime = (await (await standin.request(`/api/v1/monitors/${m.id}/uptime`, { method: "GET" })).json()) as ApiUptime;
      assert.deepEqual(uptime.uptime["7d"], sharesOf(history.hours), `${iso} ${m.id}: 7d row is not the 168 hours`);
      assert.deepEqual(history.days.slice(-30), m.days, `${iso} ${m.id}: 30-day slice`);
      for (let i = 0; i < history.hours.length; i++) {
        const hour = history.hours[i];
        if (!hour) continue;
        const ds = Math.floor((history.hours_start + i * HOUR) / DAY) * DAY;
        const day = history.days[Math.round((ds - history.days_start) / DAY)];
        assert.ok(day && hour.up_ms <= day.up_ms && hour.degraded_ms <= day.degraded_ms && hour.down_ms <= day.down_ms, `${iso} ${m.id}: hour exceeds day`);
      }
    }
  }
});

test("hour bars move on with time and saved hours are checked", async () => {
  const env = setup();
  const first = (await env.call("GET", "/monitors/shop/history")).data as unknown as ApiHistory;
  env.advance(2 * 3_600_000 + 5000);
  const later = (await env.call("GET", "/monitors/shop/history")).data as unknown as ApiHistory;
  assert.equal(later.hours_start, first.hours_start + 2 * 3_600_000);
  assert.ok((later.hours.at(-1)?.up_ms ?? 0) > 0);
  assert.equal(later.hours.length, 168);
  assert.deepEqual(later.days.slice(-30), (await env.call("GET", "/monitors/shop")).data.days);
});

test("several monitors at once work against the stand-in", async () => {
  const env = setup();
  const list = async () => (await env.call("GET", "/monitors")).data.monitors as ApiMonitor[];
  const ids = (await list()).slice(0, 2).map((m) => m.id);
  const bulk = (action: Record<string, unknown>) => env.call("POST", "/monitors/bulk", { ids, ...action });
  assert.equal((await bulk({ action: "group", group: "Moved" })).status, 200);
  assert.ok((await list()).filter((m) => ids.includes(m.id)).every((m) => m.group === "Moved"));
  const hook = { notify_type: "webhook", notify_webhook_url: "https://hooks.example.com/x" };
  const reminders = async (alerts: Record<string, unknown>) =>
    ((await bulk({ action: "alerts", alerts })).data.monitors as ApiMonitor[]).filter((m) => ids.includes(m.id)).map((m) => m.remind_hours);
  assert.deepEqual(await reminders({ ...hook, remind_hours: 6 }), ids.map(() => 6));
  assert.deepEqual(await reminders({ notify_type: null }), ids.map(() => null));
  await bulk({ action: "delete" });
  assert.ok((await list()).every((m) => !ids.includes(m.id)));
});
