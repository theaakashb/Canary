// The Settings choice for backup mode: what it offers, what it warns about,
// and what a save sends.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { api, ApiError } from "../src/client/lib/api.ts";
import { backupChoices, backupWarnings } from "../src/client/lib/backup-mode.ts";
import { saveFailure, saveSettingsForm, type SavedSettings } from "../src/client/lib/settings-save.ts";
import type { ApiMonitor } from "../src/client/lib/types.ts";

const monitor = (id: string, over: Partial<ApiMonitor> = {}) =>
  ({ id, name: id, type: "push", notify_type: "telegram", copied: false, ...over }) as ApiMonitor;

const list = [
  monitor("zulu"),
  monitor("Alpha"),
  monitor("web", { type: "pull" }),
  monitor("copy", { copied: true }),
  monitor("quiet", { notify_type: null }),
];
const ids = (current: string | null) => backupChoices(list, current).map(([id]) => id);

test("off, then the push monitors made here, by name", () => {
  assert.deepEqual(ids(null), ["", "Alpha", "quiet", "zulu"]);
  assert.deepEqual(backupChoices([monitor("web", { type: "pull" })], null), [["", "Off"]], "no push monitor: only Off");
});

test("the stored choice stays listed, so it can be seen and turned off", () => {
  assert.ok(ids("copy").includes("copy"), "a copy already chosen");
  assert.deepEqual(backupChoices(list, "gone").at(-1), ["gone", "A monitor that no longer exists"]);
});

test("warnings: no alert channel, a deleted monitor, and a main Canary", () => {
  assert.deepEqual(backupWarnings(list, null, "main"), []);
  assert.deepEqual(backupWarnings(list, "zulu", "backup"), []);
  assert.match(backupWarnings(list, "quiet", "backup").join(), /no alert channel/);
  assert.match(backupWarnings(list, "gone", "backup").join(), /no longer exists/);
  assert.match(backupWarnings(list, "zulu", "main").join(), /SYNC_URL is set/);
});

test("a save sends standby_for only when it changed, and null turns it off", async () => {
  const sent: unknown[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({});
  }) as typeof fetch;
  try {
    await api.saveSettings("off", 60);
    await api.saveSettings("off", 60, "zulu");
    await api.saveSettings("off", 60, null);
  } finally {
    globalThis.fetch = real;
  }
  const same = { visibility: "off", public_refresh_seconds: 60 };
  assert.deepEqual(sent, [same, { ...same, standby_for: "zulu" }, { ...same, standby_for: null }]);
});

/** A stand-in Canary: it keeps what a PATCH sends, and can lose the answer or refuse to be read. */
async function withServer(standbyFor: string | null, run: (server: Server) => Promise<void>) {
  const server: Server = { has: { visibility: "off", public_refresh_seconds: 60, standby_for: standbyFor }, sent: [], lose: false, unreadable: false };
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    if (init.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Partial<SavedSettings>;
      server.sent.push(body);
      Object.assign(server.has, body);
      if (server.lose) throw new TypeError("connection lost");
    } else if (server.unreadable) throw new TypeError("connection lost");
    return Response.json(server.has);
  }) as typeof fetch;
  try {
    await run(server);
  } finally {
    globalThis.fetch = real;
  }
}
interface Server {
  has: SavedSettings;
  sent: Partial<SavedSettings>[];
  lose: boolean;
  unreadable: boolean;
}

for (const [from, to] of [[null, "zulu"], ["zulu", null]]) {
  test(`after a lost answer, going back from ${to ?? "Off"} to ${from ?? "Off"} is still sent`, async () => {
    await withServer(from!, async (server) => {
      const before = { ...server.has };
      server.lose = true;
      const error = await saveSettingsForm({ ...before, standby_for: to }, before, false, () => {}).catch((e: unknown) => e);
      assert.deepEqual(saveFailure(error), { lead: "We couldn't tell if this was saved.", text: "Reload this page to see what Canary has now." });

      // The read fails too: nothing is sent, and it does not count as saved.
      server.lose = false;
      server.unreadable = true;
      const unread = await saveSettingsForm(before, before, true, () => {}).catch((e: unknown) => e);
      assert.equal(saveFailure(unread).lead, "Not saved.");
      assert.match(saveFailure(unread).text, /could not be read first/);
      assert.equal(server.sent.length, 1);

      server.unreadable = false;
      let read: SavedSettings | undefined;
      const after = await saveSettingsForm(before, before, true, (s) => (read = s));
      assert.equal(read?.standby_for, to);
      assert.equal(server.sent.at(-1)?.standby_for, from);
      assert.equal(after.standby_for, from);
      assert.equal(server.has.standby_for, from);
    });
  });
}

test("the same rule sends public visibility and refresh again", async () => {
  await withServer(null, async (server) => {
    const off = { ...server.has };
    server.has = { ...off, visibility: "status", public_refresh_seconds: 300 };
    await saveSettingsForm(off, off, true, () => {});
    assert.deepEqual(server.sent, [{ visibility: "off", public_refresh_seconds: 60 }]);
  });
});

test("a save returns what Canary answered, sends only what changed, and the page shows it", async () => {
  await withServer(null, async (server) => {
    const before = { ...server.has };
    assert.equal(await saveSettingsForm(before, before, false, () => {}), before);
    assert.equal(server.sent.length, 0);
    const after = await saveSettingsForm({ ...before, standby_for: "zulu" }, before, false, () => {});
    assert.deepEqual(server.sent, [{ visibility: "off", public_refresh_seconds: 60, standby_for: "zulu" }]);
    assert.deepEqual(after, server.has);
  });
  const page = readFileSync(join(import.meta.dirname, "..", "src", "client", "ui", "pages.tsx"), "utf8");
  assert.match(page, /const next = await saveSettingsForm\(form, before, unsure\.current, showSaved\);[^}]*showSaved\(next\);\s*show\(next\);/);
});

test("a deleted monitor's refusal reads in the page's words", () => {
  const refused = new ApiError(400, "invalid_request", "standby_for must be the id of a push monitor, or null");
  assert.equal(saveFailure(refused).text, "That monitor no longer exists. Choose another, or Off.");
});

test("warnings: a paused monitor, and a settings copy switched off after it worked", () => {
  assert.match(backupWarnings([monitor("zulu", { paused: true })], "zulu", "backup").join(), /is paused, so this Canary holds no alerts/);
  assert.match(backupWarnings(list, "zulu", "backup", true).join(), /copy is off after it has worked/);
});
