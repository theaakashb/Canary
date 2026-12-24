// The Settings choice for backup mode: what it offers, what it warns about,
// and what a save sends.

import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../src/client/lib/api.ts";
import { backupChoices, backupWarnings } from "../src/client/lib/backup-mode.ts";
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
