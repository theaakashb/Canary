// The Settings choice for backup mode: what it offers, what it warns about,
// and what a save sends.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../src/client/lib/api.ts";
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


/** A stand-in Canary: it keeps what a PATCH sends, and can lose the answer or refuse to be read. */
async function withServer(run: (server: Server) => Promise<void>) {
  const server: Server = { has: { visibility: "off", public_refresh_seconds: 60, standby_for: null }, sent: [], lose: false, unreadable: false };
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

const form: SavedSettings = { visibility: "details", public_refresh_seconds: 900, standby_for: null };

test("a save sends the marked fields and no others, whatever their value was", async () => {
  await withServer(async (server) => {
    server.has = { visibility: "status", public_refresh_seconds: 300, standby_for: "zulu" };
    const after = await saveSettingsForm(form, new Set(["standby_for"]));
    assert.deepEqual(server.sent, [{ standby_for: null }], "null turns backup mode off");
    assert.deepEqual(after, { visibility: "status", public_refresh_seconds: 300, standby_for: null });
    await saveSettingsForm(form, new Set(["visibility", "public_refresh_seconds"]));
    assert.deepEqual(server.sent[1], { visibility: "details", public_refresh_seconds: 900 });
  });
});

test("nothing marked: it reads, sends nothing, and says so when the read fails", async () => {
  await withServer(async (server) => {
    assert.deepEqual(await saveSettingsForm(form, new Set()), server.has);
    server.unreadable = true;
    const unread = await saveSettingsForm(form, new Set()).catch((e: unknown) => e);
    assert.deepEqual(saveFailure(unread), { lead: "Could not read the settings.", text: "Canary could not be reached. Check the connection and try again." });
    assert.equal(server.sent.length, 0);
  });
});

test("a lost answer is not called Not saved, a refusal is", () => {
  assert.deepEqual(saveFailure(new ApiError(0, "offline", "")), { lead: "We couldn't tell if this was saved.", text: "Reload this page to see what Canary has now." });
  const refused = saveFailure(new ApiError(400, "invalid_request", "standby_for must be the id of a push monitor, or null"));
  assert.deepEqual(refused, { lead: "Not saved.", text: "That monitor no longer exists. Choose another, or Off." });
});

test("a server error is unclear unless it is Canary's own refusal", () => {
  for (const [status, code] of [[500, "http_error"], [502, "http_error"], [504, "http_error"]] as const) {
    assert.equal(saveFailure(new ApiError(status, code, "")).lead, "We couldn't tell if this was saved.", String(status));
  }
  for (const code of ["admin_disabled", "database_unavailable"]) {
    assert.equal(saveFailure(new ApiError(503, code, "why")).lead, "Not saved.", code);
  }
});

test("warnings: a paused monitor, and a settings copy switched off after it worked", () => {
  assert.match(backupWarnings([monitor("zulu", { paused: true })], "zulu", "backup").join(), /is paused, so this Canary holds no alerts/);
  assert.match(backupWarnings(list, "zulu", "backup", true).join(), /copy is off after it has worked/);
});
