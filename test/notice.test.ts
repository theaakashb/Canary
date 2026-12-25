// The announcement on the public status page.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { app } from "../src/app.ts";
import { PublicStatusCache, resetPublicStatusCache, type PublicAnswer } from "../src/api/public-cache.ts";
import { setPublicNoticeStatement, setVisibility } from "../src/api/settings.ts";
import type { ApiBindings } from "../src/api/types.ts";
import { resetVisibilityCache } from "../src/api/visibility.ts";
import { startPublicPage, type PublicPageView } from "../src/client/lib/public-status.ts";
import { NOTICE_MAX_LENGTH, type PublicNotice } from "../src/public-notice.ts";
import { applySync } from "../src/sync/apply.ts";
import { buildSnapshot, payloadOf } from "../src/sync/snapshot.ts";
import { createD1Backend, createSqliteBackend, insertMonitor, recordingAdapter, resetBackend, type TestBackend } from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
/** 2023-11-15 00:00 UTC. */
const NOW = 1_700_006_400_000;

let d1: TestBackend;
let sqlite: TestBackend;

before(async () => {
  d1 = await createD1Backend();
  sqlite = await createSqliteBackend();
});
after(async () => {
  await d1.close();
  await sqlite.close();
});
beforeEach(async () => {
  resetVisibilityCache();
  resetPublicStatusCache();
  for (const backend of [d1, sqlite]) {
    await resetBackend(backend.adapter);
    await backend.adapter.prepare("DELETE FROM settings").run();
  }
});

function both(name: string, fn: (backend: TestBackend) => Promise<void>): void {
  test(`${name} [d1]`, async () => fn(d1));
  test(`${name} [sqlite]`, async () => fn(sqlite));
}

async function call(backend: TestBackend, method: string, path: string, body?: unknown): Promise<Response> {
  const env: ApiBindings = { DB: backend.adapter, ADMIN_TOKEN, TARGET: backend.name === "d1" ? "cloudflare" : "node" };
  const headers: Record<string, string> = { authorization: `Bearer ${ADMIN_TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.fetch(new Request(`https://canary.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
}

const json = async (response: Response) => (await response.json()) as Record<string, unknown>;
const noticeIn = (answer: PublicAnswer) => (answer.kind === "ok" ? answer.payload.notice : undefined);
const notice = (patch: Partial<PublicNotice> = {}): PublicNotice => ({ text: "Planned work - Example", level: "info", ends_at: null, ...patch });

both("the announcement is saved, shown with no monitors, changed and removed at once", async (backend) => {
  await setVisibility(backend.adapter, "status");
  assert.equal("notice" in (await json(await call(backend, "GET", "/api/status"))), false, "off until the owner writes one");

  const text = '<img src=x onerror=alert(1)>\r\n\n\n\n\u202eword';
  assert.equal((await call(backend, "PATCH", "/api/v1/settings", { public_notice: { text, level: "problem" } })).status, 200);
  const stored = { text: "<img src=x onerror=alert(1)>\n\n\u202eword", level: "problem", ends_at: null };
  assert.deepEqual((await json(await call(backend, "GET", "/api/v1/settings"))).public_notice, stored);
  assert.deepEqual((await json(await call(backend, "GET", "/api/status"))).notice, stored);

  await call(backend, "PATCH", "/api/v1/settings", { public_notice: notice() });
  assert.deepEqual((await json(await call(backend, "GET", "/api/status"))).notice, notice());
  await call(backend, "PATCH", "/api/v1/settings", { public_notice: null });
  assert.equal("notice" in (await json(await call(backend, "GET", "/api/status"))), false);
  assert.equal((await json(await call(backend, "GET", "/api/v1/settings"))).public_notice, null);
});

both("the server refuses a bad announcement and keeps the old one", async (backend) => {
  await call(backend, "PATCH", "/api/v1/settings", { public_notice: notice() });
  for (const bad of [
    "text",
    [],
    { level: "info" },
    { text: "  \n ", level: "info" },
    { text: "a".repeat(NOTICE_MAX_LENGTH + 1), level: "info" },
    { text: "a", level: "warning" },
    { text: "a", level: "info", ends_at: "tomorrow" },
    { text: "a", level: "info", ends_at: Date.now() - 1000 },
    { text: "a", level: "info", link: "https://example.com" },
  ]) {
    assert.equal((await call(backend, "PATCH", "/api/v1/settings", { public_notice: bad })).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual((await json(await call(backend, "GET", "/api/v1/settings"))).public_notice, notice());
  const longest = notice({ text: "a".repeat(NOTICE_MAX_LENGTH) });
  assert.equal((await call(backend, "PATCH", "/api/v1/settings", { public_notice: longest })).status, 200);
});

both("a page that is off gives nothing away, and the badge never carries the announcement", async (backend) => {
  await insertMonitor(backend.adapter, { id: "m1", name: "Website - Example", state: "up" });
  await call(backend, "PATCH", "/api/v1/settings", { public_notice: notice({ text: "Secret words" }) });
  const off = await call(backend, "GET", "/api/status");
  assert.equal(off.status, 404);
  assert.doesNotMatch(await off.text(), /Secret/);

  for (const level of ["status", "details"]) {
    await call(backend, "PATCH", "/api/v1/settings", { visibility: level });
    assert.match(await (await call(backend, "GET", "/api/status")).text(), /Secret words/, level);
    const badge = await call(backend, "GET", "/api/badge/m1.svg");
    assert.doesNotMatch(await badge.text(), /Secret/, level);
  }
  await call(backend, "PATCH", "/api/v1/settings", { visibility: "off" });
  assert.doesNotMatch(await (await call(backend, "GET", "/api/status")).text(), /Secret/);
});

both("the end time holds for every answer, cached or not, and no visit writes for it", async (backend) => {
  let now = NOW;
  const cache = new PublicStatusCache({ now: () => now });
  const meter = recordingAdapter(backend.adapter);
  await setVisibility(backend.adapter, "status");
  await setPublicNoticeStatement(backend.adapter, notice({ ends_at: NOW + 10_500 })).run();

  const get = () => cache.get(meter.adapter, { sharePending: false });
  const first = await get();
  assert.equal(noticeIn(first)?.ends_at, NOW + 10_500);
  assert.equal(cache.cacheControl(first), "public, max-age=10", "no cache may keep it past its end");

  const writes = () => meter.rowsWritten();
  const written = writes();
  now = NOW + 10_499;
  assert.ok(noticeIn(await get()), "a millisecond before the end");
  now = NOW + 10_500;
  const ended = await get();
  assert.equal(noticeIn(ended), undefined, "from the end time on, out of the same stored snapshot");
  assert.equal(cache.cacheControl(ended), "public, max-age=49");
  assert.equal(writes(), written);
});

test("the settings copy leaves the announcement alone, also for a payload from before it existed", async () => {
  const main = d1.adapter;
  const backup = sqlite.adapter;
  await insertMonitor(main, { id: "m1", name: "Website - Example", type: "pull", url: "https://example.com/" });
  await setPublicNoticeStatement(main, notice({ text: "Main words" })).run();
  await setPublicNoticeStatement(backup, notice({ text: "Backup words" })).run();
  const payload = payloadOf(await buildSnapshot(main, "main-1", { resolveHost: async () => ["93.184.216.34"] }));
  assert.doesNotMatch(JSON.stringify(payload), /Main words|notice/);
  await applySync(backup, payload, { target: "node", now: NOW });
  const kept = await backup.prepare("SELECT value FROM settings WHERE key = 'public_notice'").first<{ value: string }>();
  assert.match(kept!.value, /Backup words/);
});

test("an open page takes the announcement down at its end time, also while hidden or offline", async () => {
  for (const mode of ["visible", "hidden", "offline"] as const) {
    const SERVER = 1_800_000_000_000;
    let t = 0;
    let hidden = false;
    let shown = () => {};
    let timer: { at: number; run: () => void } | undefined;
    let view: PublicPageView | undefined;
    let offline = false;
    const flush = async () => {
      for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    // The end is 20 s after the answer; the next request is only due after 15 minutes.
    startPublicPage({
      fetch: async () => {
        if (offline) return new Response("{}", { status: 503 });
        const body = { refresh_seconds: mode === "offline" ? 60 : 900, updated_at: SERVER + t, monitors: [], notice: notice({ ends_at: SERVER + (mode === "offline" ? 90_000 : 20_000) }) };
        return new Response(JSON.stringify(body), { status: 200, headers: { date: new Date(SERVER + t).toUTCString() } });
      },
      show: (next) => {
        view = next;
      },
      setTimer: (run, ms) => (timer = { at: t + ms, run }),
      clearTimer: () => {
        timer = undefined;
      },
      // The device's clock is an hour fast: only the server's clock decides the time left.
      now: () => SERVER + t + 3_600_000,
      mono: () => t,
      doc: {
        get hidden() {
          return hidden;
        },
        addEventListener: (_type, listener) => {
          shown = listener;
        },
      },
    });
    const has = () => (view?.kind === "answer" ? view.answer.notice : view?.kind === "failed" ? view.last?.notice : undefined) !== undefined;
    const runTo = async (end: number) => {
      while (timer && timer.at <= end) {
        const due = timer;
        timer = undefined;
        t = due.at;
        due.run();
        await flush();
      }
      t = end;
    };
    await flush();
    assert.ok(has(), mode);
    if (mode === "hidden") {
      hidden = true;
      shown();
      await runTo(25_000);
      hidden = false;
      shown();
      assert.equal(has(), false, "gone as soon as the page is looked at");
    } else if (mode === "offline") {
      offline = true;
      await runTo(89_999);
      assert.equal(view?.kind, "failed");
      assert.ok(has(), "kept with the last answer until it ends");
      await runTo(90_000);
      assert.equal(has(), false);
    } else {
      await runTo(19_999);
      assert.ok(has());
      await runTo(20_000);
      assert.equal(has(), false);
    }
  }
});

test("a far-off end time never asks for a timer longer than a browser can keep", async () => {
  const SERVER = 1_800_000_000_000;
  const delays: number[] = [];
  let due = () => {};
  let t = 0;
  let release: ((response: Response) => void) | undefined;
  let asked = 0;
  // Already out of date, with an end 30 days away; the next request hangs.
  const body = { refresh_seconds: 60, updated_at: SERVER - 3_600_000, monitors: [], notice: notice({ ends_at: SERVER + 30 * 86_400_000 }) };
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  startPublicPage({
    fetch: async () => {
      if (asked++ > 0) return new Promise<Response>((resolve) => (release = resolve));
      return new Response(JSON.stringify(body), { status: 200, headers: { date: new Date(SERVER).toUTCString() } });
    },
    show: () => {},
    setTimer: (run, ms) => {
      delays.push(ms);
      due = run;
      return 1;
    },
    clearTimer: () => {},
    now: () => SERVER + t,
    mono: () => t,
    doc: { hidden: false, addEventListener: () => {} },
  });
  await flush();
  t = 60_000;
  due();
  await flush();
  assert.equal(asked, 2, "a request is running");
  assert.ok(Math.max(...delays) <= 60_000, `asked for ${Math.max(...delays)} ms`);
  release!(new Response("{}", { status: 503 }));
  await flush();
});
