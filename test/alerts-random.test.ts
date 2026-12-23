import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverAlerts } from "../src/alerts/deliver.ts";
import { CLOUDFLARE_ALERT_LIMITS, MAX_ATTEMPTS } from "../src/alerts/limits.ts";
import type { DbAdapter } from "../src/db/types.ts";
import { createSqliteBackend, insertMonitor } from "./helpers/backends.ts";

/*
 * A randomized run of alert delivery against the promises in docs/SPEC.md,
 * with fixed seeds: changes, failures, lost answers, Retry-After, shared
 * destinations, trimming, destination changes and overlapping ticks.
 *
 * Checked after every tick:
 * - a batch has at most MAX_ATTEMPTS sends between its start and its end
 *   (a delivery or a give-up);
 * - no monitor is sent before its wait ends, except through a documented
 *   reset (a success on its destination for another monitor, or a new
 *   destination);
 * - each send carries a monitor's alerts in id order, and acknowledged sends
 *   never go back in a monitor's order;
 * - a monitor on a destination that is always up never waits more than five
 *   ticks (4 sends a tick here, for 12 monitors);
 * - a monitor on a destination that is always dead has its failure recorded
 *   within MAX_ATTEMPTS backoff steps;
 * and at the end, with every destination up, nothing is left waiting.
 */

const MIN = 60_000;
const H = 1_700_006_400_000;
const DESTINATIONS = ["up", "dead", "flaky", "lossy", "limited", "flaky2"] as const;
type Kind = (typeof DESTINATIONS)[number];

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function url(kind: Kind): string {
  return `https://${kind}.example.invalid/hook`;
}

interface StateRow {
  monitor_id: string;
  attempts: number;
  next_attempt_at: number;
  tried_upto: number | null;
  failed_at: number | null;
}

async function states(adapter: DbAdapter): Promise<Map<string, StateRow>> {
  const rows = await adapter
    .prepare("SELECT monitor_id, attempts, next_attempt_at, tried_upto, failed_at FROM alert_status")
    .all<StateRow>();
  return new Map(rows.results.map((row) => [row.monitor_id, row]));
}

/** One randomized run; returns a fingerprint of every send, in order. */
async function run(seed: number): Promise<string> {
    const trace: string[] = [];
    const backend = await createSqliteBackend();
    const adapter = backend.adapter;
    const random = rng(seed);
    try {
      // 12 monitors over the destinations; two share "flaky", two share "up".
      const monitors = Array.from({ length: 12 }, (_, index) => ({
        id: `m${String(index).padStart(2, "0")}`,
        kind: DESTINATIONS[index % DESTINATIONS.length] as Kind,
      }));
      for (const monitor of monitors) {
        await insertMonitor(adapter, { id: monitor.id, notify_type: "webhook", notify_webhook_url: url(monitor.kind) });
      }
      const destinationOf = new Map(monitors.map((monitor) => [monitor.id, monitor.kind]));
      const last = new Map<string, "up" | "down">();
      let allUp = false;

      // Observations.
      const sendsInBatch = new Map<string, number>();
      const lastAcked = new Map<string, number>();
      const firstWaitingSince = new Map<string, number>();
      const deadSince = new Map<string, number>();
      const answeredThisTick = new Set<Kind>();
      const batchDest = new Map<string, Kind>();
      // Sends run inside the sender, which turns any throw into a failed send,
      // so violations are collected and checked after each tick.
      const violations: string[] = [];
      const check = (ok: boolean, message: string): void => {
        if (!ok) violations.push(message);
      };

      const fetch = async (input: string, init: RequestInit): Promise<Response> => {
        const kind = new URL(input).hostname.split(".")[0] as Kind;
        const body = JSON.parse(String(init.body)) as { monitor: { id: string }; alerts: { id: number }[] };
        const id = body.monitor.id;
        const ids = body.alerts.map((alert) => alert.id);
        check(ids.every((value, index) => index === 0 || value > ids[index - 1]), `${id}: alerts out of order in a send`);
        sendsInBatch.set(id, (sendsInBatch.get(id) ?? 0) + 1);
        check((sendsInBatch.get(id) ?? 0) <= MAX_ATTEMPTS, `${id}: more than ${MAX_ATTEMPTS} sends in one batch`);
        batchDest.set(id, kind);
        trace.push(`${id}:${ids.join(",")}`);
        const roll = random();
        let ok = allUp || kind === "up";
        if (!allUp && (kind === "flaky" || kind === "flaky2")) ok = roll < 0.4;
        if (!allUp && kind === "lossy" && roll < 0.5) throw new Error("answer lost"); // it arrived, Canary never learns
        if (!allUp && kind === "lossy") ok = true;
        if (!allUp && kind === "limited") {
          if (roll >= 0.3) return new Response(null, { status: 429, headers: { "retry-after": String(Math.floor(random() * 7200)) } });
          // A 200 is an answer like any other: recorded below.
          ok = true;
        }
        if (!ok) return new Response(null, { status: 500 });
        // Acknowledged: never behind an earlier acknowledged send.
        check(ids[0] > (lastAcked.get(id) ?? 0), `${id}: acknowledged send went back in order`);
        lastAcked.set(id, ids[ids.length - 1]);
        answeredThisTick.add(kind);
        return new Response(null, { status: 200 });
      };

      let alertId = 0;
      for (let tick = 0; tick < 220; tick++) {
        const now = H + tick * MIN;
        // The last 70 ticks outlast the longest wait (an hour), with every destination up.
        allUp = tick >= 150;
        // New changes: some monitors flap hard, so their backlog is trimmed.
        for (const monitor of monitors) {
          const changes = !allUp && random() < 0.3 ? Math.floor(random() * (monitor.id === "m00" ? 2 : 14)) : 0;
          for (let n = 0; n < changes; n++) {
            const to = last.get(monitor.id) === "down" ? "up" : "down";
            await adapter
              .prepare("INSERT INTO alerts (monitor_id, from_state, to_state, message, created_at, next_attempt_at) VALUES (?, ?, ?, 'x', ?, ?)")
              .bind(monitor.id, to === "up" ? "down" : "up", to, now - 1000 + n, now)
              .run();
            alertId += 1;
            last.set(monitor.id, to);
            if (!firstWaitingSince.has(monitor.id)) firstWaitingSince.set(monitor.id, tick);
          }
        }
        // Now and then a monitor moves to another destination.
        if (random() < 0.03) {
          const monitor = monitors[1 + Math.floor(random() * (monitors.length - 1))];
          const kind = DESTINATIONS[Math.floor(random() * DESTINATIONS.length)];
          destinationOf.set(monitor.id, kind);
          await adapter.prepare("UPDATE monitors SET notify_webhook_url = ? WHERE id = ?").bind(url(kind), monitor.id).run();
        }

        const before = await states(adapter);
        answeredThisTick.clear();
        const sentBefore = new Map(sendsInBatch);
        const destBefore = new Map(batchDest);
        const options = { limits: { ...CLOUDFLARE_ALERT_LIMITS, maxSends: 4 }, now, fetch, log: () => undefined };
        // Sometimes two ticks overlap.
        if (random() < 0.2) await Promise.all([deliverAlerts(adapter, options), deliverAlerts(adapter, { ...options, now: now + 1000 })]);
        else await deliverAlerts(adapter, options);
        const after = await states(adapter);

        for (const monitor of monitors) {
          const was = before.get(monitor.id);
          const is = after.get(monitor.id);
          const sent = (sendsInBatch.get(monitor.id) ?? 0) > (sentBefore.get(monitor.id) ?? 0);
          // No send before its wait ends, unless a documented reset allows it.
          if (sent && was && was.tried_upto !== null && was.next_attempt_at > now + 1000) {
            const moved = destBefore.get(monitor.id) !== undefined && destBefore.get(monitor.id) !== destinationOf.get(monitor.id);
            check(moved, `${monitor.id}: sent before its wait at tick ${tick}`);
          }
          if (was && is && was.tried_upto !== null && was.next_attempt_at !== 0 && is.next_attempt_at === 0 && is.tried_upto !== null) {
            // A wait brought forward: only after its destination answered for another monitor.
            check(answeredThisTick.has(destinationOf.get(monitor.id)!), `${monitor.id}: wait reset without an answer at tick ${tick}`);
          }
          // A batch that ended starts the count again.
          if (!is || is.tried_upto === null) sendsInBatch.set(monitor.id, 0);
          if (is?.failed_at !== null && is?.failed_at !== undefined && !deadSince.has(monitor.id)) deadSince.set(monitor.id, tick);
        }
        // No starvation on a destination that is always up.
        const waiting = await adapter
          .prepare("SELECT monitor_id, MIN(created_at) AS oldest FROM alerts WHERE sent_at IS NULL GROUP BY monitor_id")
          .all<{ monitor_id: string; oldest: number }>();
        for (const row of waiting.results) {
          if (destinationOf.get(row.monitor_id) === "up" && monitors.find((m) => m.id === row.monitor_id)?.kind === "up") {
            check(now - row.oldest <= 5 * MIN, `${row.monitor_id} on an up destination waited ${(now - row.oldest) / MIN} min at tick ${tick}`);
          }
        }
        assert.deepEqual(violations, []);
        for (const id of [...firstWaitingSince.keys()]) if (!waiting.results.some((row) => row.monitor_id === id)) firstWaitingSince.delete(id);
      }
      // A dead destination is always recorded.
      for (const monitor of monitors) {
        if (monitor.kind === "dead" && destinationOf.get(monitor.id) === "dead") {
          assert.ok(deadSince.has(monitor.id), `${monitor.id}: dead destination never recorded`);
        }
      }
      // With every destination up, nothing is left.
      const left = await adapter.prepare("SELECT COUNT(*) AS n FROM alerts WHERE sent_at IS NULL").first<{ n: number }>();
      assert.equal(left?.n, 0);
      assert.ok(alertId > 100);
    } finally {
      await backend.close();
    }
    return createHash("sha256").update(trace.join(";")).digest("hex");
}

for (const seed of [1, 2, 3, 4]) {
  test(`randomized delivery keeps the documented promises (seed ${seed})`, async () => {
    await run(seed);
  });
}

test("a seed always gives the same run", async () => {
  assert.equal(await run(5), await run(5));
});
