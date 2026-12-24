// The public page's stand-in API, its storage and its static rules: the demo's
// monitors, checks, alerts, maintenance windows and the promise that nothing
// leaves the browser.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { alertContent } from "../src/alerts/format.ts";
import { api, ApiError, setRequest } from "../src/client/lib/api.ts";
import type { ApiInstallation, ApiMonitor, ApiUptime } from "../src/client/lib/types.ts";
import { createStandin, type MaintenanceWindow, type StorageLike } from "../site/standin.ts";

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
  assert.equal(alertContent({ id: m.id, name: m.name }, [downAlert]).text, `My site\nup to down, ${utc(t0 + 1800)}`);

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
  assert.match(text, /^My site\nrecovered \(down to up\), \d+ s after it went down, \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  assert.ok(m.days![29]!.down_ms > 0, "today keeps the downtime");
  assert.ok((m.uptime_30d?.down ?? 0) > 0);
  // The side page's uptime answer lists the two changes, newest first.
  const uptime = (await env.call("GET", `/monitors/${created.id}/uptime`)).data as unknown as ApiUptime;
  assert.equal(uptime.changes[0].to, "up");
  assert.equal(uptime.changes[1].to, "down");
  assert.ok(uptime.uptime["24h"] && uptime.uptime["30d"]);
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
  assert.deepEqual((await env.call("GET", "/settings")).data, { visibility: "off" });
  assert.deepEqual((await env.call("PATCH", "/settings", { visibility: "details" })).data, { visibility: "details" });
  assert.equal((await env.call("PATCH", "/settings", { visibility: "bogus" })).status, 400);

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
  await first.call("PATCH", "/settings", { visibility: "status" });
  first.standin.setTour({ step: "3", monitorId: "m19" });

  const second = setup(storage);
  const monitors = (await second.call("GET", "/monitors")).data.monitors as ApiMonitor[];
  assert.equal(monitors.length, 19);
  assert.equal(monitors.at(-1)!.name, "Kept");
  assert.deepEqual((await second.call("GET", "/settings")).data, { visibility: "status" });
  assert.deepEqual(second.standin.getTour(), { step: "3", monitorId: "m19" });

  second.standin.reset();
  assert.equal(((await second.call("GET", "/monitors")).data.monitors as ApiMonitor[]).length, 18);
  assert.deepEqual((await second.call("GET", "/settings")).data, { visibility: "off" });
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
    "style-src 'self' 'unsafe-inline'",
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
    assert.ok(existsSync(join(ROOT, "site/public/fonts", name)), `missing ${name}`);
  }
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
