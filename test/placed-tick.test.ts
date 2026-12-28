// The tick that a Worker asks itself for (PLACEMENT_REGION, src/placed-tick.ts):
// the real Worker, bundled and run in the local Workers runtime. Where
// Cloudflare runs it cannot be seen here.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { convertV4MiniflareOptions, Miniflare, type Request as MfRequest, Response as MfResponse } from "miniflare";
import { build } from "vite";
import { mailUrl } from "../src/alerts/address.ts";
import { signTickCall } from "../src/api/auth.ts";
import { applyMigrations } from "../src/db/schema.ts";
import { insertMonitor } from "./helpers/backends.ts";

const ADMIN_TOKEN = "unit-test-admin-token-aaaaaaaaaaaaaaaa";
const URL_OF_TICK = "https://tick.invalid/";

let script: string;
const open: Miniflare[] = [];

before(async () => {
  const output = await build({
    configFile: false,
    logLevel: "error",
    ssr: { noExternal: true, target: "webworker" },
    build: { ssr: "src/cloudflare.ts", write: false, minify: false, rollupOptions: { external: [/^cloudflare:/], output: { codeSplitting: false } } },
  });
  const [chunk] = (Array.isArray(output) ? output[0]! : (output as Exclude<typeof output, { close: unknown }>)).output;
  script = (chunk as { code: string }).code;
});

after(async () => {
  await Promise.all(open.map((mf) => mf.dispose()));
});

type Self = (request: MfRequest, forward: () => Promise<MfResponse>) => Promise<MfResponse>;

/**
 * A Canary with one web monitor. Every tick that ran sends one heartbeat, so
 * `ticks` counts them. `self` stands between the Worker and itself; "direct"
 * is a plain service binding, undefined is a Canary without the setting.
 * `selfName` is the name the build writes with it, null for a SELF bound by hand.
 */
async function canary(options: { self?: Self | "direct"; selfName?: string | null; adminToken?: string; allowed?: string; home?: () => void; siteDown?: boolean } = {}) {
  const calls: { url: string; header: string }[] = [];
  const seen = { ticks: 0, checks: 0 };
  const alerts = { sent: 0 };
  const { self, selfName = "canary" } = options;
  const mf: Miniflare = new Miniflare(
    convertV4MiniflareOptions({
      name: "canary",
      modules: true,
      script,
      compatibilityDate: "2026-12-22",
      d1Databases: { DB: "canary-placed" },
      bindings: {
        ADMIN_TOKEN: options.adminToken ?? ADMIN_TOKEN,
        ALLOWED_CLIENTS: options.allowed ?? "192.0.2.1",
        HEARTBEAT_URL: "https://heartbeat.example.com/",
        ...(self === undefined || selfName === null ? {} : { SELF_NAME: selfName }),
        ...(options.home ? { HOME_ROUTES: { "http://10.0.0.5": "HOME_ROUTE_1" } } : {}),
      },
      serviceBindings: {
        ASSETS: () => new MfResponse("<!doctype html>", { headers: { "Content-Type": "text/html" } }),
        ...(options.home ? { HOME_ROUTE_1: () => (options.home!(), new MfResponse("ok")) } : {}),
        ...(self === undefined ? {} : {
          SELF: self === "direct" ? "canary" : async (request: MfRequest) => {
            const header = request.headers.get("Canary-Tick") ?? "";
            calls.push({ url: request.url, header });
            return self(request, () => mf.dispatchFetch(request.url, { method: request.method, headers: { "Canary-Tick": header } }));
          },
        }),
      },
      outboundService: (request: MfRequest) => {
        const { hostname } = new URL(request.url);
        if (hostname === "heartbeat.example.com") seen.ticks += 1;
        else if (hostname === "hooks.example.com") alerts.sent += 1;
        else seen.checks += 1;
        return new MfResponse("ok", { status: options.siteDown && hostname === "site.example.com" ? 500 : 200 });
      },
    } as Parameters<typeof convertV4MiniflareOptions>[0]),
  );
  open.push(mf);
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  await insertMonitor(db, { type: "pull", url: "https://site.example.com/" });
  const worker = await mf.getWorker();
  return { mf, calls, seen, alerts, db, cron: () => worker.scheduled({ cron: "* * * * *" }) as Promise<{ outcome: string }> };
}

const steps = (calls: { header: string }[]) => calls.map(({ header }) => header.split(".")[0]);
const signed = async (step: string, at = Date.now(), token = ADMIN_TOKEN, as = "canary.call") => `${step}.${at}.${await signTickCall(`${as}.${step}.${at}`, token)}`;

describe("placed tick", { concurrency: 4 }, () => {
  test("without the setting the tick runs where Cloudflare starts it", async () => {
    const { cron, seen } = await canary();
    assert.equal((await cron()).outcome, "ok");
    assert.deepEqual(seen, { ticks: 1, checks: 1 });
  });

  test("a Worker bound to itself runs one tick", async () => {
    const { cron, seen } = await canary({ self: "direct" });
    assert.equal((await cron()).outcome, "ok");
    assert.deepEqual(seen, { ticks: 1, checks: 1 });
  });

  test("the tick runs behind the second call", async () => {
    const before: number[] = [];
    const { cron, seen, calls } = await canary({
      self: async (_request, forward) => {
        before.push(seen.ticks);
        const response = await forward();
        before.push(seen.ticks);
        return response;
      },
    });
    assert.equal((await cron()).outcome, "ok");
    assert.deepEqual(steps(calls), ["ready", "run"]);
    assert.deepEqual(before, [0, 0, 0, 1]);
  });

  const failures: [string, Self][] = [
    ["throws", () => Promise.reject(new Error("no such Worker"))],
    ["is refused", async () => new MfResponse("no", { status: 403 })],
    ["gets a page", async () => new MfResponse("<!doctype html>")],
    ["another Worker answers with 204", async () => new MfResponse(null, { status: 204 })],
    ["another Worker sends back", async (request) => new MfResponse(null, { status: 204, headers: { "Canary-Tick": request.headers.get("Canary-Tick")! } })],
    ["never answers", () => new Promise(() => undefined)],
  ];
  for (const [name, fail] of failures) {
    test(`a first call that ${name}: one tick, where Cloudflare started it`, async () => {
      const { cron, seen, calls } = await canary({ self: fail });
      assert.equal((await cron()).outcome, "ok");
      assert.deepEqual(steps(calls), ["ready"]);
      assert.deepEqual(seen, { ticks: 1, checks: 1 });
    });
  }

  test("a SELF bound by hand is not called when the build did not place the Worker", async () => {
    const { cron, seen, calls } = await canary({ self: (_request, forward) => forward(), selfName: null });
    assert.equal((await cron()).outcome, "ok");
    assert.deepEqual(calls, []);
    assert.deepEqual(seen, { ticks: 1, checks: 1 });
  });

  test("another Canary with the same admin token, placed or not, runs no tick for this one", async () => {
    for (const selfName of ["canary-2", null]) {
      const other = await canary({ self: "direct", selfName });
      const { cron, seen, calls } = await canary({
        self: (request) => other.mf.dispatchFetch(request.url, { method: request.method, headers: { "Canary-Tick": request.headers.get("Canary-Tick")! } }),
      });
      assert.equal((await cron()).outcome, "ok");
      assert.deepEqual(steps(calls), ["ready"]);
      assert.deepEqual(seen, { ticks: 1, checks: 1 });
      assert.deepEqual(other.seen, { ticks: 0, checks: 0 });
    }
  });

  test("a second call that fails is never repeated, whether or not its tick ran", async () => {
    for (const ran of [false, true]) {
      for (const answer of [() => Promise.reject(new Error("lost")), async () => new MfResponse("", { status: 503 })]) {
        const { cron, seen, calls } = await canary({
          self: async (_request, forward) => {
            if (calls.length === 1) return forward();
            if (ran) await forward();
            return answer();
          },
        });
        assert.notEqual((await cron()).outcome, "ok", "the run is reported as failed");
        assert.deepEqual(steps(calls), ["ready", "run"]);
        assert.equal(seen.ticks, ran ? 1 : 0);
      }
    }
  });

  test("a second call without an answer starts no other tick, and the next minute's run goes on", async () => {
    let hang = true;
    const { cron, seen, calls } = await canary({
      self: (request, forward) => (hang && calls.length === 2 ? new Promise(() => undefined) : forward()),
    });
    void cron().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    assert.deepEqual(steps(calls), ["ready", "run"]);
    assert.equal(seen.ticks, 0);
    hang = false;
    assert.equal((await cron()).outcome, "ok");
    assert.equal(seen.ticks, 1);
  });

  test("a tick that finds the lease taken checks and sends nothing, also when placed", async () => {
    const { cron, seen, db } = await canary({ self: "direct" });
    await db.prepare("INSERT OR REPLACE INTO scheduler_state (id, lease_id, lease_until) VALUES (1, 'other', ?)").bind(Date.now() + 60_000).run();
    assert.equal((await cron()).outcome, "ok");
    assert.deepEqual(seen, { ticks: 0, checks: 0 });
  });

  test("a tick whose database fails after it started is reported and not repeated", async () => {
    const { cron, seen, calls, db } = await canary({ self: (_request, forward) => forward() });
    await db.prepare("CREATE TRIGGER broken BEFORE UPDATE ON monitors BEGIN SELECT RAISE(ABORT, 'broken'); END").run();
    assert.notEqual((await cron()).outcome, "ok");
    assert.deepEqual(steps(calls), ["ready", "run"]);
    assert.deepEqual(seen, { ticks: 0, checks: 1 });
  });

  test("without a usable admin token the Worker calls nobody", async () => {
    const { cron, seen, calls } = await canary({ self: (_request, forward) => forward(), adminToken: "short" });
    assert.equal((await cron()).outcome, "ok");
    assert.equal(calls.length, 0);
    assert.equal(seen.ticks, 1);
  });

  test("nobody else can start a tick, and every try gets the answer of an ordinary request", async () => {
    // `*` lets everyone past the network gate, so only the call itself is tested.
    for (const allowed of ["192.0.2.1", "*"]) {
      const { mf, seen } = await canary({ self: "direct", allowed });
      const answer = async (url: string, method: string, header?: string) => {
        const response = await mf.dispatchFetch(url, { method, headers: header === undefined ? {} : { "Canary-Tick": header } });
        return { status: response.status, headers: [...response.headers].filter(([name]) => name !== "date"), body: await response.text() };
      };
      const valid = await signed("run");
      const old = Date.now() - 61_000;
      const forged = [
        "",
        "run",
        `run.${Date.now()}.`,
        `run.${Date.now()}.${"A".repeat(43)}`,
        ADMIN_TOKEN,
        `run.${Date.now()}.${ADMIN_TOKEN}`,
        await signed("run", Date.now(), "another-token-of-32-characters-or-more"),
        (await signed("ready")).replace("ready", "run"),
        valid.replace(/\d+/, (at) => String(Number(at) + 1)),
        await signed("run", old),
        await signed("run", Date.now() + 120_000),
        await signed("stop"),
        await signed("run", Date.now(), ADMIN_TOKEN, "canary-2.call"),
        await signed("run", Date.now(), ADMIN_TOKEN, "canary.answer"),
      ];
      for (const method of ["GET", "POST"]) {
        const usual = await answer(URL_OF_TICK, method);
        assert.notEqual(usual.status, 204);
        for (const header of forged) assert.deepEqual(await answer(URL_OF_TICK, method, header), usual, header);
        // The right signature under any address the internet can reach, as from somebody who knows the admin token.
        for (const url of ["https://canary.example.com/", "http://tick.invalid/", "https://tick.invalid/api/health", "https://tick.invalid/?a"]) {
          assert.deepEqual(await answer(url, method, valid), await answer(url, method), url);
        }
      }
      assert.deepEqual(seen, { ticks: 0, checks: 0 });
      // The same signature is good where it belongs, so the refusals above mean something.
      assert.equal((await answer(URL_OF_TICK, "POST", valid)).status, 204);
      assert.equal(seen.ticks, 1);
    }
  });

  test("a full tick and the calls before it make 50 requests at most", async () => {
    const cases: [string, Self | "direct" | undefined, number][] = [
      ["no setting", undefined, 0],
      ["placed", "direct", 2],
      ["after a failed first call", () => Promise.reject(new Error("gone")), 1],
    ];
    for (const [name, self, calls] of cases) {
      const { cron, seen, alerts, db } = await canary({ self, siteDown: true });
      for (let n = 1; n < 40; n += 1) {
        const hook = `https://hooks.example.com/${n}`;
        await insertMonitor(db, { type: "pull", url: "https://site.example.com/", state: "up", own_state: "up", fail_count: 1, notify_type: "webhook", notify_webhook_url: hook });
      }
      assert.equal((await cron()).outcome, "ok");
      assert.deepEqual(seen, { ticks: 1, checks: 40 }, name);
      assert.equal(calls + seen.ticks + seen.checks + alerts.sent, 50, name);
    }
  });

  test("home routes and port checks work in a placed tick", async () => {
    let home = 0;
    const { cron, db } = await canary({ self: "direct", home: () => (home += 1) });
    await insertMonitor(db, { id: "home", type: "pull", url: "http://10.0.0.5/" });
    await insertMonitor(db, { id: "port", type: "pull", url: "tcp://port.example.invalid:443", failures_for_down: 1 });
    assert.equal((await cron()).outcome, "ok");
    assert.equal(home, 1);
    const rows = await db.prepare("SELECT id, own_state, own_message FROM monitors WHERE id IN ('home', 'port') ORDER BY id").all();
    const [device, port] = rows.results;
    assert.equal(device!.own_state, "up");
    // The name does not exist, so the check fails, but it did try to connect.
    assert.equal(port!.own_state, "down");
    assert.doesNotMatch(String(port!.own_message), /not supported/);
  });

  for (const self of [undefined, "direct"] as const) {
    test(`a tick can open a mail connection, ${self ? "placed" : "not placed"}`, async () => {
      const { cron, db } = await canary({ self, siteDown: true });
      const settings = mailUrl({ host: "mail.example.invalid", port: 587, user: "", from: "canary@example.com", to: "you@example.com" });
      await insertMonitor(db, { type: "pull", url: "https://site.example.com/", state: "up", own_state: "up", fail_count: 1, notify_type: "webhook", notify_service: "email", notify_webhook_url: settings });
      assert.equal((await cron()).outcome, "ok");
      // The name does not exist, so the alert waits for its next try. Without a way to connect it would be given up.
      const waiting = await db.prepare("SELECT attempts FROM alert_status WHERE next_attempt_at > 0").all();
      assert.deepEqual(waiting.results, [{ attempts: 1 }]);
    });
  }
});
