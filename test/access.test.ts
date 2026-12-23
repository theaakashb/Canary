import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { checkCloudflareRequest, dohLookup } from "../src/access/cloudflare.ts";
import { contains, formatAddress, parseAddress, parseNetwork } from "../src/access/ip.ts";
import { checkNodeRequest, createSystemLookup, nodeGatePolicy, withNodeGate } from "../src/access/node.ts";
import { HostnameCache, parseClientList, type Lookup } from "../src/access/rules.ts";
import worker from "../src/cloudflare.ts";
import { applyMigrations } from "../src/db/schema.ts";
import { createSqliteAdapter, type SqliteAdapter } from "../src/db/sqlite.ts";
import { createNodeApp, startServer } from "../src/node.ts";

/**
 * A database whose scheduler ticked just now, so `/api/health` answers 200
 * once the gate lets a request through; the gate tests probe with it.
 */
async function tickedDatabase(): Promise<SqliteAdapter> {
  const db = createSqliteAdapter(":memory:");
  await applyMigrations(db);
  await db.prepare("UPDATE scheduler_state SET last_run_at = ? WHERE id = 1").bind(Date.now()).run();
  return db;
}

// Documentation ranges only: 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32.

function addr(text: string) {
  const parsed = parseAddress(text);
  assert.ok(parsed, `parse ${text}`);
  return parsed;
}

function net(text: string) {
  const parsed = parseNetwork(text);
  assert.ok(parsed, `parse ${text}`);
  return parsed;
}

describe("addresses and ranges", () => {
  test("parses IPv4, IPv6, mapped and zoned addresses", () => {
    assert.equal(formatAddress(addr("192.0.2.1")), "192.0.2.1");
    assert.equal(formatAddress(addr("2001:DB8:0:0:0:0:0:1")), "2001:db8::1");
    assert.equal(formatAddress(addr("2001:db8:0:1:0:0:0:0")), "2001:db8:0:1::");
    assert.equal(formatAddress(addr("2001:db8:1:0:1:0:0:1")), "2001:db8:1:0:1::1");
    assert.equal(formatAddress(addr("::")), "::");
    assert.equal(formatAddress(addr("::1")), "::1");
    assert.equal(formatAddress(addr("::ffff:192.0.2.9")), "192.0.2.9");
    assert.equal(addr("::ffff:192.0.2.9").version, 4);
    assert.equal(formatAddress(addr("fe80::1%eth0")), "fe80::1");
    assert.equal(formatAddress(addr("64:ff9b::192.0.2.1")), "64:ff9b::c000:201");
  });

  test("refuses malformed addresses", () => {
    for (const bad of [
      "", "192.0.2", "192.0.2.1.5", "256.0.2.1", "192.0.02.1", "a.b.c.d",
      ":::", "1::2::3", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7", "12345::", "::g",
      "fe80::1%", "[::1]", "192.0.2.1:80", "192.0.2.1::",
    ]) {
      assert.equal(parseAddress(bad), null, bad);
    }
  });

  test("matches CIDR ranges and masks host bits", () => {
    assert.ok(contains(net("192.0.2.0/24"), addr("192.0.2.200")));
    assert.ok(!contains(net("192.0.2.0/24"), addr("192.0.3.1")));
    assert.ok(contains(net("192.0.2.77/24"), addr("192.0.2.1")));
    assert.ok(contains(net("198.51.100.0/23"), addr("198.51.101.255")));
    assert.ok(!contains(net("198.51.100.0/23"), addr("198.51.102.0")));
    assert.ok(contains(net("0.0.0.0/0"), addr("203.0.113.1")));
    assert.ok(contains(net("2001:db8:abcd::/48"), addr("2001:db8:abcd:12::1")));
    assert.ok(!contains(net("2001:db8:abcd::/48"), addr("2001:db8:abce::1")));
    assert.ok(!contains(net("192.0.2.0/24"), addr("2001:db8::1")));
    // A range of one family never matches an address of the other.
    assert.ok(!contains(net("0.0.0.0/0"), addr("2001:db8::1")));
    assert.ok(!contains(net("::/0"), addr("203.0.113.1")));
    assert.ok(contains(net("::ffff:192.0.2.0/120"), addr("192.0.2.5")));
    assert.equal(parseNetwork("192.0.2.0/33"), null);
    assert.equal(parseNetwork("2001:db8::/129"), null);
    assert.equal(parseNetwork("192.0.2.0/"), null);
    assert.equal(parseNetwork("192.0.2.0/-1"), null);
  });

  test("parses lists of IPs, ranges, hostnames and *", () => {
    assert.equal(parseClientList(undefined), undefined);
    assert.equal(parseClientList("  "), undefined);
    const list = parseClientList(" 192.0.2.1, 2001:db8::/32 ,home.example.com., ,bad host, 300.0.2.1, *");
    assert.ok(list);
    assert.equal(list.everyone, true);
    assert.equal(list.networks.length, 2);
    assert.deepEqual(list.hostnames, ["home.example.com"]);
    assert.deepEqual(list.invalid, ["bad host", "300.0.2.1"]);
    const proxies = parseClientList("*, 192.0.2.1", { allowEveryone: false });
    assert.equal(proxies?.everyone, false);
    assert.deepEqual(proxies?.invalid, ["*"]);
  });
});

describe("hostname cache", () => {
  test("caches results, retries failures sooner, and fails closed", async () => {
    let now = 0;
    let calls = 0;
    let answer: string[] | Error = ["192.0.2.10"];
    const lookup: Lookup = async () => {
      calls++;
      if (answer instanceof Error) throw answer;
      return { addresses: answer, complete: true };
    };
    const cache = new HostnameCache(lookup, { ttlMs: 60_000, failureTtlMs: 10_000, now: () => now });
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["192.0.2.10"]);
    now = 59_000;
    await cache.addresses("home.example.com");
    assert.equal(calls, 1);
    now = 61_000;
    answer = new Error("SERVFAIL");
    assert.deepEqual(await cache.addresses("home.example.com"), []);
    assert.equal(calls, 2);
    now = 70_000;
    await cache.addresses("home.example.com");
    assert.equal(calls, 2);
    now = 71_001;
    answer = ["not an address"];
    assert.deepEqual(await cache.addresses("home.example.com"), []);
    assert.equal(calls, 3);
  });

  test("a lookup that never settles does not block later requests", { timeout: 1000 }, async () => {
    let calls = 0;
    const lookup: Lookup = () => {
      calls++;
      if (calls === 1) return new Promise(() => {});
      return Promise.resolve({ addresses: ["192.0.2.10"], complete: true });
    };
    const cache = new HostnameCache(lookup);
    // The first request's lookup never settles, as a lookup started by a
    // cancelled Workers request would not. A later request starts its own.
    void cache.addresses("home.example.com");
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["192.0.2.10"]);
    assert.equal(calls, 2);
    // Once a lookup finishes, later requests use the cached result.
    await cache.addresses("home.example.com");
    assert.equal(calls, 2);
  });

  test("a late failed or partial lookup does not replace an unexpired answer", async () => {
    let now = 0;
    const pending: ((result: { addresses: string[]; complete: boolean } | Error) => void)[] = [];
    const lookup: Lookup = () =>
      new Promise((resolve, reject) => {
        pending.push((result) => (result instanceof Error ? reject(result) : resolve(result)));
      });
    const cache = new HostnameCache(lookup, { ttlMs: 60_000, failureTtlMs: 10_000, now: () => now });
    const slowFailure = cache.addresses("home.example.com");
    const slowPartial = cache.addresses("home.example.com");
    const success = cache.addresses("home.example.com");
    assert.equal(pending.length, 3);
    pending[2]({ addresses: ["192.0.2.10"], complete: true });
    assert.deepEqual((await success).map(formatAddress), ["192.0.2.10"]);
    now = 3_000;
    pending[0](new Error("timed out"));
    pending[1]({ addresses: ["2001:db8::1"], complete: false });
    // The late results get the cached answer, and the cache keeps it.
    assert.deepEqual((await slowFailure).map(formatAddress), ["192.0.2.10"]);
    assert.deepEqual((await slowPartial).map(formatAddress), ["192.0.2.10"]);
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["192.0.2.10"]);
    assert.equal(pending.length, 3);
  });

  test("a late full answer replaces a failure, but not a newer full answer", async () => {
    let now = 0;
    const pending: ((result: { addresses: string[]; complete: boolean } | Error) => void)[] = [];
    const lookup: Lookup = () =>
      new Promise((resolve, reject) => {
        pending.push((result) => (result instanceof Error ? reject(result) : resolve(result)));
      });
    const cache = new HostnameCache(lookup, { ttlMs: 60_000, failureTtlMs: 10_000, now: () => now });
    // A fast failure, then a slow success: the success replaces the failure.
    const slow = cache.addresses("home.example.com");
    const fast = cache.addresses("home.example.com");
    pending[1](new Error("timed out"));
    assert.deepEqual(await fast, []);
    pending[0]({ addresses: ["192.0.2.10"], complete: true });
    assert.deepEqual((await slow).map(formatAddress), ["192.0.2.10"]);
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["192.0.2.10"]);
    assert.equal(pending.length, 2);
    // After expiry, an older lookup's answer landing after a newer one's is dropped.
    now = 61_000;
    const older = cache.addresses("home.example.com");
    now = 62_000;
    const newer = cache.addresses("home.example.com");
    pending[3]({ addresses: ["192.0.2.12"], complete: true });
    assert.deepEqual((await newer).map(formatAddress), ["192.0.2.12"]);
    pending[2]({ addresses: ["192.0.2.11"], complete: true });
    assert.deepEqual((await older).map(formatAddress), ["192.0.2.12"]);
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["192.0.2.12"]);
    assert.equal(pending.length, 4);
  });

  test("a partly failed lookup is cached only as briefly as a failed one", async () => {
    let now = 0;
    let calls = 0;
    const lookup: Lookup = async () => {
      calls++;
      return { addresses: ["2001:db8::1"], complete: false };
    };
    const cache = new HostnameCache(lookup, { ttlMs: 60_000, failureTtlMs: 10_000, now: () => now });
    assert.deepEqual((await cache.addresses("partial.example.com")).map(formatAddress), ["2001:db8::1"]);
    now = 9_000;
    await cache.addresses("partial.example.com");
    assert.equal(calls, 1);
    now = 10_001;
    await cache.addresses("partial.example.com");
    assert.equal(calls, 2);
  });

  test("a partial answer replaces a cached complete failure", async () => {
    const now = 0;
    const pending: ((result: { addresses: string[]; complete: boolean } | Error) => void)[] = [];
    const lookup: Lookup = () =>
      new Promise((resolve, reject) => {
        pending.push((result) => (result instanceof Error ? reject(result) : resolve(result)));
      });
    const cache = new HostnameCache(lookup, { ttlMs: 60_000, failureTtlMs: 10_000, now: () => now });
    // A complete failure is cached first; an overlapping lookup then gets the
    // A record but not the AAAA record.
    const failure = cache.addresses("home.example.com");
    const partial = cache.addresses("home.example.com");
    assert.equal(pending.length, 2);
    pending[0](new Error("SERVFAIL"));
    assert.deepEqual(await failure, []);
    pending[1]({ addresses: ["198.51.100.20"], complete: false });
    // The records the second lookup got are used, not dropped for the failure.
    assert.deepEqual((await partial).map(formatAddress), ["198.51.100.20"]);
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["198.51.100.20"]);
    assert.equal(pending.length, 2);
  });

  test("answering from a kept entry does not renew its expiry", async () => {
    let now = 0;
    const pending: ((result: { addresses: string[]; complete: boolean } | Error) => void)[] = [];
    const lookup: Lookup = () =>
      new Promise((resolve, reject) => {
        pending.push((result) => (result instanceof Error ? reject(result) : resolve(result)));
      });
    const cache = new HostnameCache(lookup, { ttlMs: 60_000, failureTtlMs: 10_000, now: () => now });
    const success = cache.addresses("home.example.com");
    const lateFailure = cache.addresses("home.example.com");
    pending[0]({ addresses: ["192.0.2.10"], complete: true }); // cached until 60 s
    assert.deepEqual((await success).map(formatAddress), ["192.0.2.10"]);
    now = 50_000;
    pending[1](new Error("timed out"));
    // Answered from the cache; the late failure must not renew the 60 s.
    assert.deepEqual((await lateFailure).map(formatAddress), ["192.0.2.10"]);
    now = 60_001;
    const next = cache.addresses("home.example.com");
    assert.equal(pending.length, 3, "the entry expired at 60 s");
    pending[2]({ addresses: ["192.0.2.11"], complete: true });
    assert.deepEqual((await next).map(formatAddress), ["192.0.2.11"]);
  });

  test("a newer failed lookup does not replace an unexpired answer", async () => {
    let now = 0;
    const pending: ((result: { addresses: string[]; complete: boolean } | Error) => void)[] = [];
    const lookup: Lookup = () =>
      new Promise((resolve, reject) => {
        pending.push((result) => (result instanceof Error ? reject(result) : resolve(result)));
      });
    const cache = new HostnameCache(lookup, { ttlMs: 60_000, failureTtlMs: 10_000, now: () => now });
    const first = cache.addresses("home.example.com");
    now = 1_000;
    const newer = cache.addresses("home.example.com");
    pending[0]({ addresses: ["192.0.2.10"], complete: true }); // cached until 61 s
    assert.deepEqual((await first).map(formatAddress), ["192.0.2.10"]);
    pending[1](new Error("timed out"));
    // The failure started later than the answer, but a failure never wins.
    assert.deepEqual((await newer).map(formatAddress), ["192.0.2.10"]);
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["192.0.2.10"]);
    assert.equal(pending.length, 2);
  });

  test("a newer partial answer does not replace an unexpired full answer", async () => {
    let now = 0;
    const pending: ((result: { addresses: string[]; complete: boolean } | Error) => void)[] = [];
    const lookup: Lookup = () =>
      new Promise((resolve, reject) => {
        pending.push((result) => (result instanceof Error ? reject(result) : resolve(result)));
      });
    const cache = new HostnameCache(lookup, { ttlMs: 60_000, failureTtlMs: 10_000, now: () => now });
    const first = cache.addresses("home.example.com");
    now = 1_000;
    const newer = cache.addresses("home.example.com");
    pending[0]({ addresses: ["192.0.2.10"], complete: true }); // cached until 61 s
    assert.deepEqual((await first).map(formatAddress), ["192.0.2.10"]);
    pending[1]({ addresses: ["2001:db8::1"], complete: false });
    // The newer lookup started later, but a partial answer never replaces an
    // entry that already has addresses, and must not shorten its expiry.
    assert.deepEqual((await newer).map(formatAddress), ["192.0.2.10"]);
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["192.0.2.10"]);
    assert.equal(pending.length, 2);
    now = 61_001;
    const next = cache.addresses("home.example.com");
    assert.equal(pending.length, 3, "the entry still expires 60 s after it was cached");
    pending[2]({ addresses: ["192.0.2.11"], complete: true });
    assert.deepEqual((await next).map(formatAddress), ["192.0.2.11"]);
  });

  test("a late failure does not renew a cached failure's 10 s", async () => {
    let now = 0;
    const pending: ((result: { addresses: string[]; complete: boolean } | Error) => void)[] = [];
    const lookup: Lookup = () =>
      new Promise((resolve, reject) => {
        pending.push((result) => (result instanceof Error ? reject(result) : resolve(result)));
      });
    const cache = new HostnameCache(lookup, { ttlMs: 60_000, failureTtlMs: 10_000, now: () => now });
    const first = cache.addresses("home.example.com");
    const overlapping = cache.addresses("home.example.com");
    pending[0](new Error("SERVFAIL")); // cached until 10 s
    assert.deepEqual(await first, []);
    now = 5_000;
    pending[1](new Error("timed out"));
    // The entry is kept with its original 10 s expiry, not renewed to 15 s.
    assert.deepEqual(await overlapping, []);
    now = 10_001;
    const next = cache.addresses("home.example.com");
    assert.equal(pending.length, 3, "the failure expired at 10 s, not 15 s");
    pending[2]({ addresses: ["192.0.2.10"], complete: true });
    assert.deepEqual((await next).map(formatAddress), ["192.0.2.10"]);
  });

  test("with sharePending, concurrent requests share one lookup", async () => {
    let calls = 0;
    const pending: ((result: { addresses: string[]; complete: boolean }) => void)[] = [];
    const lookup: Lookup = () => {
      calls++;
      return new Promise((resolve) => {
        pending.push(resolve);
      });
    };
    const cache = new HostnameCache(lookup, { sharePending: true });
    const first = cache.addresses("home.example.com");
    const second = cache.addresses("home.example.com");
    const third = cache.addresses("home.example.com");
    assert.equal(calls, 1);
    pending[0]({ addresses: ["192.0.2.10"], complete: true });
    assert.deepEqual((await first).map(formatAddress), ["192.0.2.10"]);
    assert.deepEqual((await second).map(formatAddress), ["192.0.2.10"]);
    assert.deepEqual((await third).map(formatAddress), ["192.0.2.10"]);
    // Once the shared lookup has settled, later requests use the cache.
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["192.0.2.10"]);
    assert.equal(calls, 1);
  });

  test("with sharePending, a shared failure clears the way for a retry", async () => {
    let now = 0;
    let calls = 0;
    let answer: string[] | Error = new Error("SERVFAIL");
    const lookup: Lookup = async () => {
      calls++;
      if (answer instanceof Error) throw answer;
      return { addresses: answer, complete: true };
    };
    const cache = new HostnameCache(lookup, {
      sharePending: true,
      ttlMs: 60_000,
      failureTtlMs: 10_000,
      now: () => now,
    });
    const first = cache.addresses("home.example.com");
    const second = cache.addresses("home.example.com");
    assert.deepEqual(await first, []);
    assert.deepEqual(await second, []);
    assert.equal(calls, 1);
    now = 10_001;
    answer = ["192.0.2.10"];
    assert.deepEqual((await cache.addresses("home.example.com")).map(formatAddress), ["192.0.2.10"]);
    assert.equal(calls, 2);
  });
});

// ---------------------------------------------------------------- Cloudflare

const DNS: Record<string, { A?: string[]; AAAA?: string[] }> = {
  "home4.example.com": { A: ["198.51.100.20"] },
  "home6.example.com": { AAAA: ["2001:db8:aa:bb::1234"] },
  "partial.example.com": { AAAA: ["2001:db8:aa:bb::1234"] },
};

describe("Cloudflare gate", () => {
  let ticked: SqliteAdapter | undefined;
  const realFetch = globalThis.fetch;
  let dohQueries: string[] = [];

  before(() => {
    globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      assert.equal(url.origin + url.pathname, "https://cloudflare-dns.com/dns-query");
      const name = url.searchParams.get("name") ?? "";
      const type = url.searchParams.get("type") as "A" | "AAAA";
      dohQueries.push(`${name} ${type}`);
      if (name === "broken.example.com") throw new TypeError("network error");
      if (name === "partial.example.com" && type === "A") throw new TypeError("network error");
      if (name === "http500.example.com") {
        return Response.json(
          { Status: 0, Answer: [{ name, type: type === "A" ? 1 : 28, TTL: 60, data: "198.51.100.20" }] },
          { status: 500 },
        );
      }
      if (name === "servfail.example.com") {
        return Response.json({
          Status: 2,
          Answer: [{ name, type: type === "A" ? 1 : 28, TTL: 60, data: "198.51.100.20" }],
        });
      }
      if (name === "wrongtype.example.com") {
        return Response.json({
          Status: 0,
          Answer: [
            {
              name,
              type: type === "A" ? 28 : 1,
              TTL: 60,
              data: type === "A" ? "198.51.100.20" : "2001:db8:aa:bb::1234",
            },
          ],
        });
      }
      // Like the real service, leave out Answer when there are no records.
      const records = DNS[name]?.[type] ?? [];
      const body = {
        Status: DNS[name] ? 0 : 3,
        ...(records.length > 0
          ? { Answer: records.map((data) => ({ name, type: type === "A" ? 1 : 28, TTL: 60, data })) }
          : {}),
      };
      return Response.json(body);
    };
  });

  after(() => {
    globalThis.fetch = realFetch;
  });

  afterEach(() => {
    dohQueries = [];
  });

  async function get(path: string, allowed: string | undefined, client?: string, headers: Record<string, string> = {}) {
    const env = {
      DB: (ticked ??= await tickedDatabase()),
      ALLOWED_CLIENTS: allowed,
      ASSETS: { fetch: async () => new Response("asset") },
    } as unknown as Env;
    const request = new Request(`https://canary.example.com${path}`, {
      headers: client === undefined ? headers : { "CF-Connecting-IP": client, ...headers },
    });
    return worker.fetch(request as Parameters<typeof worker.fetch>[0], env, {} as ExecutionContext);
  }

  async function status(allowed: string | undefined, client?: string, path = "/api/health") {
    return (await get(path, allowed, client)).status;
  }

  test("unset lets nobody in: page, asset and health all get 403", async () => {
    for (const path of ["/", "/assets/index.js", "/api/health", "/monitors/example"]) {
      const response = await get(path, undefined, "192.0.2.1");
      assert.equal(response.status, 403, path);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
    assert.equal(await status("", "192.0.2.1"), 403);
  });

  test("* lets everyone in, page and assets included", async () => {
    assert.equal(await status("*", "203.0.113.9"), 200);
    assert.equal(await status("*", undefined), 200);
    const page = await get("/", "*", "203.0.113.9");
    assert.equal(await page.text(), "asset");
  });

  test("IPv4 addresses and ranges", async () => {
    assert.equal(await status("192.0.2.1", "192.0.2.1"), 200);
    assert.equal(await status("192.0.2.1", "192.0.2.2"), 403);
    assert.equal(await status("198.51.100.0/24", "198.51.100.250"), 200);
    assert.equal(await status("198.51.100.0/24", "198.51.101.1"), 403);
    assert.equal(await status("192.0.2.1", "::ffff:192.0.2.1"), 200);
  });

  test("IPv6 addresses and ranges", async () => {
    assert.equal(await status("2001:db8::1", "2001:db8:0:0::1"), 200);
    assert.equal(await status("2001:db8::1", "2001:db8::2"), 403);
    assert.equal(await status("2001:db8:1::/48", "2001:db8:1:ffff::1"), 200);
    assert.equal(await status("2001:db8:1::/48", "2001:db8:2::1"), 403);
  });

  test("hostnames: A records exactly, AAAA records by /64", async () => {
    assert.equal(await status("home4.example.com", "198.51.100.20"), 200);
    assert.equal(await status("home4.example.com", "198.51.100.21"), 403);
    assert.equal(await status("home6.example.com", "2001:db8:aa:bb::1234"), 200);
    assert.equal(await status("home6.example.com", "2001:db8:aa:bb:9:9:9:9"), 200);
    assert.equal(await status("home6.example.com", "2001:db8:aa:bc::1234"), 403);
  });

  test("a failed lookup lets nobody in through that entry", async () => {
    assert.equal(await status("broken.example.com", "198.51.100.20"), 403);
    assert.equal(await status("missing.example.com", "198.51.100.20"), 403);
    assert.equal(await status("broken.example.com, 192.0.2.1", "192.0.2.1"), 200);
    assert.ok(dohQueries.includes("broken.example.com A"));
  });

  test("a DoH error, non-zero Status, wrong record type or HTTP error matches nothing", async () => {
    assert.equal(await status("servfail.example.com", "198.51.100.20"), 403);
    assert.equal(await status("wrongtype.example.com", "198.51.100.20"), 403);
    assert.equal(await status("wrongtype.example.com", "2001:db8:aa:bb::1234"), 403);
    assert.equal(await status("http500.example.com", "198.51.100.20"), 403);
  });

  test("a partial DoH failure still uses the records it got and is marked incomplete", async () => {
    assert.equal(await status("partial.example.com", "2001:db8:aa:bb::1234"), 200);
    assert.equal(await status("partial.example.com", "198.51.100.20"), 403);
    assert.deepEqual(await dohLookup("partial.example.com"), {
      addresses: ["2001:db8:aa:bb::1234"],
      complete: false,
    });
    assert.deepEqual(await dohLookup("home4.example.com"), {
      addresses: ["198.51.100.20"],
      complete: true,
    });
  });

  test("a DoH lookup that never answers times out and refuses", { timeout: 2000 }, async () => {
    const saved = globalThis.fetch;
    globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    try {
      const lookup = (name: string) => dohLookup(name, 50);
      const hostnames = new HostnameCache(lookup);
      const started = Date.now();
      const refusal = await checkCloudflareRequest(
        new Request("https://canary.example.com/api/health", {
          headers: { "CF-Connecting-IP": "198.51.100.20" },
        }),
        "slow.example.com",
        { hostnames },
      );
      assert.deepEqual(refusal, { kind: "not-allowed", address: "198.51.100.20" });
      assert.ok(Date.now() - started >= 40, "waited for the timeout");
      assert.deepEqual(await lookup("slow.example.com"), { addresses: [], complete: false });
    } finally {
      globalThis.fetch = saved;
    }
  });

  test("a pending DoH lookup is not shared between requests", { timeout: 2000 }, async () => {
    const saved = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const name = url.searchParams.get("name") ?? "";
      const type = url.searchParams.get("type") as "A" | "AAAA";
      calls++;
      if (calls <= 2) return new Promise<Response>(() => {});
      return Promise.resolve(
        Response.json({
          Status: 0,
          Answer: [{ name, type: type === "A" ? 1 : 28, TTL: 60, data: "198.51.100.20" }],
        }),
      );
    };
    try {
      // The first request's lookup never settles, as one left pending by a
      // cancelled Workers request would not. The second must start its own
      // lookup rather than wait for the first.
      void checkCloudflareRequest(
        new Request("https://canary.example.com/api/health", {
          headers: { "CF-Connecting-IP": "198.51.100.20" },
        }),
        "independent.example.com",
      );
      assert.equal(calls, 2, "the first request started its lookup");
      const refusal = await checkCloudflareRequest(
        new Request("https://canary.example.com/api/health", {
          headers: { "CF-Connecting-IP": "198.51.100.20" },
        }),
        "independent.example.com",
      );
      assert.equal(refusal, null);
      assert.equal(calls, 4);
    } finally {
      globalThis.fetch = saved;
    }
  });

  test("0.0.0.0/0 matches IPv4 only, not IPv6", async () => {
    assert.equal(await status("0.0.0.0/0", "203.0.113.1"), 200);
    assert.equal(await status("0.0.0.0/0", "2001:db8::1"), 403);
    assert.equal(await status("::/0", "2001:db8::1"), 200);
    assert.equal(await status("::/0", "203.0.113.1"), 403);
  });

  test("addresses that match a literal entry need no DNS lookup", async () => {
    assert.equal(await status("192.0.2.1, nolookup.example.com", "192.0.2.1"), 200);
    assert.deepEqual(dohQueries, []);
  });

  test("a request without CF-Connecting-IP is refused", async () => {
    assert.equal(await status("192.0.2.1", undefined), 403);
    assert.equal(await status("192.0.2.1", "not-an-ip"), 403);
  });

  test("X-Forwarded-For is ignored", async () => {
    const response = await get("/api/health", "192.0.2.1", "203.0.113.5", { "X-Forwarded-For": "192.0.2.1" });
    assert.equal(response.status, 403);
  });

  test("push stays outside the gate, in its exact shapes only", async () => {
    for (const path of [
      "/api/push",
      "/api/push/",
      "/api/push/token",
      "/api/push/token/",
      "/api/push/token?status=up",
      "/api/push/token/?status=up",
    ]) {
      assert.equal(await status(undefined, "203.0.113.5", path), 404, path);
    }
    for (const path of [
      "/api/pushx",
      "/api/v1/push",
      "/api/push/token//",
      "/api/push/token/extra",
      "/api/push/token/extra/",
      "/api/push//token",
      "/api/push///",
      "/api/PUSH/token",
      "/api/push/token%2Fextra",
      "/api/push/token/../api/v1/monitors",
      // Dot segments that leave the push prefix: these reach the admin API.
      "/api/push/../v1/monitors",
      "/api/push/%2e%2e/v1/monitors",
      "/api/push/token/../../v1/monitors",
    ]) {
      assert.equal(await status(undefined, "203.0.113.5", path), 403, path);
    }
  });

  test("the 403 page names the address and the setting, nothing else", async () => {
    const response = await get("/", "192.0.2.1, home4.example.com, 2001:db8::/32", "203.0.113.5");
    assert.equal(response.status, 403);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    const body = await response.text();
    assert.match(body, /203\.0\.113\.5/);
    assert.match(body, /ALLOWED_CLIENTS/);
    for (const secret of ["192.0.2.1", "home4.example.com", "2001:db8", "198.51.100.20"]) {
      assert.ok(!body.includes(secret), `page leaks ${secret}`);
    }
    const unknown = await (await get("/", "192.0.2.1", "<script>")).text();
    assert.ok(!unknown.includes("<script>"));
  });
});

// ---------------------------------------------------------------------- Node

const nodeDns: Lookup = async (name) => {
  if (name === "home4.example.com") return { addresses: ["198.51.100.20"], complete: true };
  if (name === "home6.example.com") return { addresses: ["2001:db8:aa:bb::1234"], complete: true };
  if (name === "proxy.example.com") return { addresses: ["2001:db8:ff::7"], complete: true };
  throw new Error(`ENOTFOUND ${name}`);
};

function policy(env: { ALLOWED_CLIENTS?: string; TRUSTED_PROXIES?: string } = {}) {
  return nodeGatePolicy(env, new HostnameCache(nodeDns));
}

async function nodeCheck(
  env: { ALLOWED_CLIENTS?: string; TRUSTED_PROXIES?: string },
  socket: string | undefined,
  headers: Record<string, string> = {},
  path = "/api/health",
) {
  return checkNodeRequest(new Request(`http://canary.local${path}`, { headers }), socket, policy(env));
}

async function nodeAllowed(...args: Parameters<typeof nodeCheck>) {
  return (await nodeCheck(...args)) === null;
}

describe("Node gate", () => {
  let staticRoot: string;

  before(async () => {
    staticRoot = await mkdtemp(join(tmpdir(), "canary-access-"));
    await writeFile(join(staticRoot, "index.html"), "<h1>Canary</h1>");
    await writeFile(join(staticRoot, "app.js"), "console.log('canary');");
  });

  after(async () => {
    await rm(staticRoot, { recursive: true, force: true });
  });

  test("unset allows loopback and private ranges only", async () => {
    for (const ok of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.20", "169.254.1.2", "::ffff:169.254.1.2", "fd00::5", "fe80::1%eth0", "::ffff:192.168.1.20"]) {
      assert.ok(await nodeAllowed({}, ok), ok);
    }
    for (const bad of ["203.0.113.5", "172.32.0.1", "100.64.0.1", "169.255.0.1", "2001:db8::1", "::ffff:203.0.113.5"]) {
      assert.ok(!(await nodeAllowed({}, bad)), bad);
    }
    assert.ok(await nodeAllowed({ ALLOWED_CLIENTS: "" }, "192.168.1.20"));
  });

  test("* lets everyone in, forwarded or not", async () => {
    assert.ok(await nodeAllowed({ ALLOWED_CLIENTS: "*" }, "203.0.113.5"));
    assert.ok(await nodeAllowed({ ALLOWED_CLIENTS: "*" }, "203.0.113.5", { "X-Forwarded-For": "198.51.100.1" }));
  });

  test("a set list replaces the private default; loopback stays allowed", async () => {
    const env = { ALLOWED_CLIENTS: "203.0.113.5, 198.51.100.0/24, 2001:db8::1, 2001:db8:5::/48" };
    assert.ok(await nodeAllowed(env, "203.0.113.5"));
    assert.ok(!(await nodeAllowed(env, "203.0.113.6")));
    assert.ok(await nodeAllowed(env, "198.51.100.77"));
    assert.ok(!(await nodeAllowed(env, "198.51.101.77")));
    assert.ok(await nodeAllowed(env, "2001:db8::1"));
    assert.ok(!(await nodeAllowed(env, "2001:db8::2")));
    assert.ok(await nodeAllowed(env, "2001:db8:5:1::9"));
    assert.ok(!(await nodeAllowed(env, "192.168.1.20")));
    assert.ok(await nodeAllowed(env, "127.0.0.1"));
    assert.ok(await nodeAllowed(env, "::1"));
  });

  test("hostnames: A records exactly, AAAA by /64, failed lookups match nothing", async () => {
    const env = { ALLOWED_CLIENTS: "home4.example.com, home6.example.com, gone.example.com" };
    assert.ok(await nodeAllowed(env, "198.51.100.20"));
    assert.ok(!(await nodeAllowed(env, "198.51.100.21")));
    assert.ok(await nodeAllowed(env, "2001:db8:aa:bb:1:2:3:4"));
    assert.ok(!(await nodeAllowed(env, "2001:db8:aa:bc::1234")));
    assert.ok(!(await nodeAllowed({ ALLOWED_CLIENTS: "gone.example.com" }, "198.51.100.20")));
  });

  test("a proxied request is refused without a trusted proxy", async () => {
    const headers: Record<string, string> = {
      "CF-Connecting-IP": "192.168.1.20",
      "X-Forwarded-For": "192.168.1.20",
      Forwarded: "for=192.168.1.20",
      "X-Real-IP": "192.168.1.20",
      Via: "1.1 proxy.example.com",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": "canary.example.com",
    };
    for (const [header, value] of Object.entries(headers)) {
      for (const socket of ["127.0.0.1", "172.18.0.3"]) {
        const refusal = await nodeCheck({}, socket, { [header]: value });
        assert.deepEqual(refusal, { kind: "untrusted-proxy", address: socket }, `${header} via ${socket}`);
      }
    }
    const notListed = await nodeCheck({ TRUSTED_PROXIES: "172.18.0.2" }, "172.18.0.3", { "X-Forwarded-For": "192.168.1.20" });
    assert.equal(notListed?.kind, "untrusted-proxy");
  });

  test("a trusted proxy's rightmost X-Forwarded-For is the client", async () => {
    const env = { ALLOWED_CLIENTS: "203.0.113.5", TRUSTED_PROXIES: "172.18.0.0/16" };
    assert.ok(await nodeAllowed(env, "172.18.0.3", { "X-Forwarded-For": "203.0.113.5" }));
    assert.ok(await nodeAllowed(env, "172.18.0.3", { "X-Forwarded-For": "192.0.2.66, 203.0.113.5" }));
    // A visitor cannot pick its address by sending its own header first.
    const spoof = await nodeCheck(env, "172.18.0.3", { "X-Forwarded-For": "203.0.113.5, 198.51.100.9" });
    assert.deepEqual(spoof, { kind: "not-allowed", address: "198.51.100.9" });
    // CF-Connecting-IP is not read on Node: a non-Cloudflare proxy would pass a forged one on.
    const cfOnly = await nodeCheck(env, "172.18.0.3", { "CF-Connecting-IP": "203.0.113.5" });
    assert.deepEqual(cfOnly, { kind: "no-forwarded-address", address: "172.18.0.3" });
    const garbage = await nodeCheck(env, "172.18.0.3", { "X-Forwarded-For": "203.0.113.5, unknown" });
    assert.equal(garbage?.kind, "no-forwarded-address");
    // Tunnel visitors are judged by the list, not by the proxy's private address.
    assert.ok(!(await nodeAllowed({ TRUSTED_PROXIES: "172.18.0.3" }, "172.18.0.3", { "X-Forwarded-For": "198.51.100.9" })));
  });

  test("a trusted proxy without a forwarded address is refused; loopback is exempt only for health", async () => {
    const refusal = await nodeCheck({ TRUSTED_PROXIES: "172.18.0.3" }, "172.18.0.3");
    assert.deepEqual(refusal, { kind: "no-forwarded-address", address: "172.18.0.3" });
    // The container health check comes from loopback with no headers.
    const loopbackProxy = { ALLOWED_CLIENTS: "203.0.113.5", TRUSTED_PROXIES: "127.0.0.1" };
    assert.ok(await nodeAllowed(loopbackProxy, "127.0.0.1", {}, "/api/health"));
    assert.ok(await nodeAllowed(loopbackProxy, "127.0.0.1", {}, "/api/health?probe=1"));
    // A local proxy that sends no X-Forwarded-For must not pass everyone off as local.
    for (const path of ["/", "/api/healthz", "/api/health/", "/api/health/extra"]) {
      assert.deepEqual(await nodeCheck(loopbackProxy, "127.0.0.1", {}, path), {
        kind: "no-forwarded-address",
        address: "127.0.0.1",
      }, path);
    }
    // Whenever TRUSTED_PROXIES is set, loopback is exempt only for the exact
    // health path, even when the list names the other loopback address or a
    // hostname that fails to resolve.
    for (const proxies of ["127.0.0.1", "gone.example.com"]) {
      const env = { ALLOWED_CLIENTS: "203.0.113.5", TRUSTED_PROXIES: proxies };
      for (const socket of ["127.0.0.1", "::1"]) {
        assert.ok(await nodeAllowed(env, socket, {}, "/api/health"), `${proxies} ${socket} health`);
        assert.deepEqual(await nodeCheck(env, socket, {}, "/"), {
          kind: "no-forwarded-address",
          address: socket,
        }, `${proxies} ${socket} /`);
        assert.deepEqual(await nodeCheck(env, socket, {}, "/api/health/extra"), {
          kind: "no-forwarded-address",
          address: socket,
        }, `${proxies} ${socket} /api/health/extra`);
      }
    }
    assert.deepEqual(await nodeCheck({ TRUSTED_PROXIES: "127.0.0.1" }, "127.0.0.1", {}, "/"), {
      kind: "no-forwarded-address",
      address: "127.0.0.1",
    });
    const v6Proxy = { ALLOWED_CLIENTS: "203.0.113.5", TRUSTED_PROXIES: "::1" };
    assert.deepEqual(await nodeCheck(v6Proxy, "::1", {}, "/"), {
      kind: "no-forwarded-address",
      address: "::1",
    });
    // A proxy on loopback that does send X-Forwarded-For is judged by it.
    assert.ok(await nodeAllowed(loopbackProxy, "127.0.0.1", { "X-Forwarded-For": "203.0.113.5" }, "/"));
    assert.deepEqual(await nodeCheck(loopbackProxy, "127.0.0.1", { "X-Forwarded-For": "198.51.100.9" }, "/"), {
      kind: "not-allowed",
      address: "198.51.100.9",
    });
    // Without loopback in TRUSTED_PROXIES a direct loopback request is still allowed.
    assert.ok(await nodeAllowed({ ALLOWED_CLIENTS: "203.0.113.5" }, "127.0.0.1", {}, "/"));
  });

  test("a DNS lookup that never answers times out and refuses", { timeout: 2000 }, async () => {
    const hanging: Lookup = createSystemLookup(() => new Promise<never>(() => {}), 50);
    await assert.rejects(hanging("slow.example.com"), /timed out/);
    const policy = nodeGatePolicy({ ALLOWED_CLIENTS: "slow.example.com" }, new HostnameCache(hanging));
    const started = Date.now();
    const refusal = await checkNodeRequest(
      new Request("http://canary.local/api/health"),
      "198.51.100.20",
      policy,
    );
    assert.deepEqual(refusal, { kind: "not-allowed", address: "198.51.100.20" });
    assert.ok(Date.now() - started >= 40, "waited for the timeout");
  });

  test("the default policy shares one pending lookup", async () => {
    const { hostnames } = nodeGatePolicy({ ALLOWED_CLIENTS: "localhost" });
    const first = hostnames.addresses("localhost");
    const second = hostnames.addresses("localhost");
    // Both start on a cold cache. With sharing they wait on the same lookup
    // and receive its one result; without it each lookup makes its own.
    const [a, b] = await Promise.all([first, second]);
    assert.ok(a.length > 0, "localhost resolved");
    assert.equal(a, b, "both requests share one lookup");
  });

  test("0.0.0.0/0 matches IPv4 only, not IPv6", async () => {
    assert.ok(await nodeAllowed({ ALLOWED_CLIENTS: "0.0.0.0/0" }, "203.0.113.1"));
    assert.ok(!(await nodeAllowed({ ALLOWED_CLIENTS: "0.0.0.0/0" }, "2001:db8::1")));
    assert.ok(await nodeAllowed({ ALLOWED_CLIENTS: "::/0" }, "2001:db8::1"));
    assert.ok(!(await nodeAllowed({ ALLOWED_CLIENTS: "::/0" }, "203.0.113.1")));
  });

  test("trusted proxies by hostname match exactly, and * is not accepted", async () => {
    const env = { ALLOWED_CLIENTS: "203.0.113.5", TRUSTED_PROXIES: "proxy.example.com" };
    assert.ok(await nodeAllowed(env, "2001:db8:ff::7", { "X-Forwarded-For": "203.0.113.5" }));
    assert.equal((await nodeCheck(env, "2001:db8:ff::8", { "X-Forwarded-For": "203.0.113.5" }))?.kind, "untrusted-proxy");
    const star = await nodeCheck({ TRUSTED_PROXIES: "*" }, "172.18.0.3", { "X-Forwarded-For": "192.168.1.20" });
    assert.equal(star?.kind, "untrusted-proxy");
  });

  test("push stays outside the gate, in its exact shapes only", async () => {
    for (const path of [
      "/api/push",
      "/api/push/",
      "/api/push/token",
      "/api/push/token/",
      "/api/push/token?status=up",
      "/api/push/token/?status=up",
    ]) {
      assert.ok(await nodeAllowed({}, "203.0.113.5", {}, path), path);
    }
    assert.ok(await nodeAllowed({}, "203.0.113.5", { "X-Forwarded-For": "198.51.100.1" }, "/api/push"));
    for (const path of [
      "/api/pushx",
      "/api/push/token//",
      "/api/push/token/extra",
      "/api/push/token/extra/",
      "/api/push//token",
      "/api/push///",
      "/api/PUSH/token",
      "/api/push/token%2Fextra",
      "/api/push/token/../api/v1/monitors",
      // Dot segments that leave the push prefix: these reach the admin API.
      "/api/push/../v1/monitors",
      "/api/push/%2e%2e/v1/monitors",
      "/api/push/token/../../v1/monitors",
    ]) {
      assert.ok(!(await nodeAllowed({}, "203.0.113.5", {}, path)), path);
    }
  });

  test("an unknown socket address is refused", async () => {
    assert.deepEqual(await nodeCheck({}, undefined), { kind: "unknown-address" });
  });

  test("the gate wraps page, asset and API with a 403 page", async () => {
    const db = await tickedDatabase();
    const app = createNodeApp(staticRoot);
    const withDb = (request: Request, bindings: object) => app.fetch(request, { ...bindings, DB: db });
    const fetch = withNodeGate(withDb, policy({ ALLOWED_CLIENTS: "192.0.2.1, home4.example.com" }));
    const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
    for (const path of ["/", "/app.js", "/api/health"]) {
      const refused = await fetch(new Request(`http://canary.local${path}`), from("203.0.113.5"));
      assert.ok(refused instanceof Response);
      assert.equal(refused.status, 403, path);
      const body = await refused.text();
      assert.match(body, /203\.0\.113\.5/);
      assert.match(body, /ALLOWED_CLIENTS/);
      assert.ok(!body.includes("192.0.2.1") && !body.includes("home4"), "page leaks the list");
      const allowed = await fetch(new Request(`http://canary.local${path}`), from("192.0.2.1"));
      assert.ok(allowed instanceof Response);
      assert.equal(allowed.status, 200, path);
    }
    const proxied = await fetch(new Request("http://canary.local/", { headers: { "X-Forwarded-For": "192.0.2.1" } }), from("127.0.0.1"));
    assert.ok(proxied instanceof Response);
    assert.equal(proxied.status, 403);
    assert.match(await proxied.text(), /TRUSTED_PROXIES/);
    // With loopback trusted, only the health check skips the proxy rules.
    const loopbackProxy = withNodeGate(
      withDb,
      policy({ ALLOWED_CLIENTS: "192.0.2.1", TRUSTED_PROXIES: "127.0.0.1" }),
    );
    const page = await loopbackProxy(new Request("http://canary.local/"), from("127.0.0.1"));
    assert.ok(page instanceof Response);
    assert.equal(page.status, 403);
    assert.match(await page.text(), /X-Forwarded-For/);
    const health = await loopbackProxy(new Request("http://canary.local/api/health"), from("127.0.0.1"));
    assert.ok(health instanceof Response);
    assert.equal(health.status, 200);
    for (const path of ["/api/health/", "/api/health/extra"]) {
      const sub = await loopbackProxy(new Request(`http://canary.local${path}`), from("127.0.0.1"));
      assert.ok(sub instanceof Response);
      assert.equal(sub.status, 403, path);
    }
  });

  test("the real server lets the loopback health check in and refuses proxied requests", async () => {
    const saved = {
      ALLOWED_CLIENTS: process.env.ALLOWED_CLIENTS,
      TRUSTED_PROXIES: process.env.TRUSTED_PROXIES,
      DATABASE_PATH: process.env.DATABASE_PATH,
    };
    process.env.ALLOWED_CLIENTS = "203.0.113.5";
    process.env.DATABASE_PATH = ":memory:";
    delete process.env.TRUSTED_PROXIES;
    const server = startServer({ port: 0, staticRoot });
    try {
      await new Promise<void>((resolve) => {
        if (server.listening) resolve();
        else server.once("listening", () => resolve());
      });
      const { port } = server.address() as AddressInfo;
      const health = await globalThis.fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { status: "ok" });
      const proxied = await globalThis.fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { "CF-Connecting-IP": "203.0.113.5" },
      });
      assert.equal(proxied.status, 403);
      await proxied.body?.cancel();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
