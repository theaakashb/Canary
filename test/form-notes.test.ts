// The edit form and the bulk dialogs, rendered and driven: the note that a
// browser's fill was removed, and what a failed bulk change leaves behind.

import assert from "node:assert/strict";
import { test } from "node:test";
import { El, page, settle } from "./helpers/dom.ts";

// What these screens ask of an element or the page beyond the shared DOM.
Object.assign(El.prototype, { matches: () => false, closest: () => null, hasAttribute: () => false, showModal() {}, close() {} });
Object.assign(page, { addEventListener() {}, getElementById: () => null, querySelectorAll: () => [], documentElement: { classList: { add() {}, remove() {} } } });
Object.assign(globalThis, { HTMLElement: El, CSS: { escape: String } });

const { h, render } = await import(String("preact"));
// Computed paths: the server type check must not pull in browser code or its DOM types.
const { EditPage } = await import(new URL("../src/client/ui/edit.tsx", import.meta.url).href);
const { SidePage } = await import(new URL("../src/client/ui/side.tsx", import.meta.url).href);
const { Selection } = await import(new URL("../src/client/ui/select.tsx", import.meta.url).href);
const { PauseDialog } = await import(new URL("../src/client/ui/dialogs.tsx", import.meta.url).href);
const { ApiError } = await import(new URL("../src/client/lib/api.ts", import.meta.url).href);

const { fillForm } = await import(new URL("../site/tour.ts", import.meta.url).href);

const NOTE = /^Your browser filled this in/;

function drive(root: El) {
  const fire = async (el: El, type: string) => {
    for (const [t, listener] of [...el.listeners]) if (t.toLowerCase() === type) listener.call(el, { type: t, currentTarget: el, target: el, preventDefault() {} });
    await settle();
  };
  const press = (label: string) => fire(root.all((el) => el.localName === "button" && (el.attr("aria-label") ?? el.text) === label).at(-1)!, "click");
  const byLabel = (label: string) => root.all((el) => el.attr("aria-label") === label)[0]!;
  return {
    fire,
    press,
    byLabel,
    field: (label: string) => {
      const id = root.all((el) => el.localName === "label" && el.text === label)[0]!.attr("for");
      return root.all((el) => el.localName === "input" && el.id === id)[0]!;
    },
    choose: (value: string) => fire(root.all((el) => el.localName === "input" && el.value === value)[0]!, "change"),
    type: async (el: El, text: string) => {
      el.focus();
      el.value = text;
      await fire(el, "input");
    },
    /** What a browser or an extension does: the text changes, or not, while the person is elsewhere. */
    fill: async (el: El, text: string) => {
      page.activeElement = page.body;
      el.value = text;
      await fire(el, "input");
    },
    notes: () => root.all((el) => el.attr("role") === "alert" && NOTE.test(el.text)).map((el) => el.id),
  };
}

async function openForm(t: { after(fn: () => void): void }, existing?: object) {
  const root = new El("div");
  render(h(EditPage as never, { kind: "pull", existing, data: { monitors: [], installation: null, now: 0 }, actions: {} }), root as never);
  t.after(() => render(null, root as never));
  await settle();
  return { ...drive(root), root };
}

test("removing a header row keeps the note on the rows that stay, and takes its own along", async (t) => {
  const form = await openForm(t);
  for (let i = 0; i < 3; i++) await form.press("Add header");
  await form.fill(form.byLabel("Header 1 value"), "filled");
  await form.fill(form.byLabel("Header 3 value"), "filled");
  assert.deepEqual(form.notes(), ["f-header-0-u", "f-header-2-u"]);
  assert.equal(form.byLabel("Header 3 value").value, "", "the fill is undone");
  await form.press("Remove header 1");
  assert.deepEqual(form.notes(), ["f-header-1-u"]);
  await form.press("Remove header 2");
  assert.deepEqual(form.notes(), []);
  await form.press("Add header");
  assert.deepEqual(form.notes(), [], "a new row starts without one");
});

test("the note shows only when a fill was undone, and stays until the person types", async (t) => {
  const form = await openForm(t);
  const password = form.field("Password");
  await form.fill(password, "");
  assert.deepEqual(form.notes(), [], "nothing was filled in");
  await form.type(password, "typed");
  await form.fill(password, "typed");
  assert.deepEqual(form.notes(), [], "the text is the person's own");
  await form.fill(password, "filled");
  assert.deepEqual([form.notes(), password.value], [["f-pass-u"], "typed"]);
  await form.fill(password, "typed");
  assert.deepEqual(form.notes(), ["f-pass-u"], "another event does not take the note away");
  await form.type(password, "typed more");
  assert.deepEqual(form.notes(), []);
});

async function openList(t: { after(fn: () => void): void }, ids = ["one", "two"]) {
  const root = new El("div");
  const seen = { refreshed: 0 };
  const monitors = ids.map((id) => ({ id, name: id, type: "push", state: "up", results: [], paused: false }));
  const actions = { put() {}, drop() {}, sessionExpired() {}, refresh: async () => void seen.refreshed++ };
  render(h(Selection as never, { monitors, shown: monitors, now: 0, actions, maintenance: false, cloudflare: false }), root as never);
  t.after(() => render(null, root as never));
  await settle();
  const list = drive(root);
  const all = root.all((el) => el.localName === "input" && el.attr("type") === "checkbox")[0]!;
  all.checked = true;
  await list.fire(all, "change");
  return { ...list, root, seen };
}

test("in the bulk dialog the token's note goes when another service is chosen", async (t) => {
  const list = await openList(t);
  await list.press("Set alerts");
  await list.choose("ntfy");
  await list.fill(list.field("Access token"), "filled");
  assert.equal(list.notes().length, 1);
  await list.choose("gotify");
  assert.deepEqual(list.notes(), []);
});

/** Answers every request with the next of `answers`; without one, the connection is lost. */
function answers(t: { after(fn: () => void): void }, ...next: { status: number; body: object }[]) {
  const real = globalThis.fetch;
  t.after(() => void (globalThis.fetch = real));
  globalThis.fetch = (async () => {
    const answer = next.shift();
    if (!answer) throw new TypeError("connection lost");
    return Response.json(answer.body, { status: answer.status });
  }) as typeof fetch;
}
const alertText = (root: El) => root.all((el) => el.attr("role") === "alert").map((el) => el.text).join(" ");

test("the next bulk dialog opens without the last one's error", async (t) => {
  t.mock.method(console, "error", () => {});
  const list = await openList(t);
  answers(t);
  await list.press("Set group");
  await list.fire(list.root.all((el) => el.localName === "form")[0]!, "submit");
  assert.match(alertText(list.root), /could not be reached/);
  assert.equal(list.seen.refreshed, 1);
  await list.press("Delete");
  assert.match(list.root.text, /Delete 2 monitors\?/);
  assert.equal(alertText(list.root), "");
});

async function openPause(t: { after(fn: () => void): void }, n: number) {
  const root = new El("div");
  const seen = { refreshed: 0 };
  const targets = Array.from({ length: n }, (_, i) => ({ id: `m${i}`, name: `Monitor ${i}` }));
  render(h(PauseDialog as never, { targets, onClose() {}, onChanged() {}, onRefresh: () => seen.refreshed++ }), root as never);
  t.after(() => render(null, root as never));
  await settle();
  const press = async () => {
    await drive(root).fire(root.all((el) => el.localName === "form")[0]!, "submit");
    return { text: alertText(root), refreshed: seen.refreshed };
  };
  return { ...(await press()), press };
}

test("a pause that failed halfway reads the list again and says what may be paused", async (t) => {
  const done = { status: 200, body: { monitors: [], refused: [] } };
  const refusal = { status: 400, body: { error: "invalid_request", message: "no" } };
  answers(t, done, { status: 500, body: {} });
  const second = await openPause(t, 510);
  assert.match(second.text, /^Some may be paused\. Check the list\./);
  assert.equal(second.refreshed, 1);
  answers(t, done, refusal);
  const refusedLater = await openPause(t, 510);
  assert.match(refusedLater.text, /^Some may be paused/, "the first 500 are paused, also when the rest is refused");
  assert.equal(refusedLater.refreshed, 1);
  answers(t, refusal);
  const refused = await openPause(t, 510);
  assert.match(refused.text, /^Not paused\./);
  assert.equal(refused.refreshed, 0);
  answers(t);
  assert.match((await openPause(t, 1)).text, /^It may be paused\./);
});

test("a fill of the chat ID is undone, and a saved one still shows and can be changed", async (t) => {
  const saved = { id: "m", name: "m", type: "pull", url: "https://example.com/", method: "GET", interval_seconds: 60, grace_seconds: 0, timeout_ms: 8000, latency_threshold_ms: null, notify_type: "telegram", notify_telegram_chat_id: "-100123", notify_telegram_bot_token_set: true, results: [] };
  const form = await openForm(t, saved);
  const chat = form.field("Chat ID");
  assert.deepEqual([chat.value, chat.attr("type")], ["-100123", "text"]);
  await form.fill(chat, "admin");
  assert.deepEqual([chat.value, form.notes()], ["-100123", ["f-chat-u"]]);
  await form.type(chat, "-100456");
  assert.deepEqual([chat.value, form.notes()], ["-100456", []]);

  const list = await openList(t);
  await list.press("Set alerts");
  await list.choose("telegram");
  await list.fill(list.field("Chat ID"), "admin");
  assert.deepEqual([list.field("Chat ID").value, list.notes().length], ["", 1]);
});

test("a second try that is refused still says that the first may have paused some", async (t) => {
  const done = { status: 200, body: { monitors: [], refused: [] } };
  const refusal = { status: 400, body: { error: "invalid_request", message: "no" } };
  for (const first of [{ status: 500, body: {} }, { status: 401, body: {} }]) {
    answers(t, done, first, refusal);
    const again = await (await openPause(t, 510)).press();
    assert.match(again.text, /^Some may be paused/, `after ${first.status}`);
    assert.ok(again.refreshed >= 1);
  }
});

test("a pause that refused only some says that the others may be paused, also after a refused retry", async (t) => {
  const no = (id: string) => ({ id, name: id, message: "no" });
  const refusal = { status: 400, body: { error: "invalid_request", message: "no" } };
  answers(t, { status: 200, body: { monitors: [], refused: [no("m0")] } }, refusal);
  const partly = await openPause(t, 2);
  assert.match(partly.text, /^Some may be paused\. Check the list\./);
  assert.match((await partly.press()).text, /^Some may be paused\./);
  answers(t, { status: 200, body: { monitors: [], refused: [no("m0"), no("m1")] } }, refusal);
  const none = await openPause(t, 2);
  assert.match(none.text, /^Not paused\./, "every monitor was refused");
  assert.match((await none.press()).text, /^Not paused\./);
});

test("a lost answer for one monitor speaks of one monitor", async (t) => {
  const list = await openList(t, ["one"]);
  answers(t);
  await list.press("Resume");
  assert.match(alertText(list.root), /The monitor may have changed, so check the list/);
});

/** The form as the public demo's tour sees it: its selectors, a click and an event. */
function tourForm(root: El) {
  const as = (el: El | undefined) =>
    el &&
    Object.assign(el, {
      click: () => as(el)!.dispatchEvent(new Event("change")),
      dispatchEvent(event: Event) {
        for (const [type, listener] of [...el.listeners]) if (type.toLowerCase() === event.type) listener.call(el, { type, currentTarget: el, target: el });
      },
    });
  return {
    querySelector(selector: string) {
      if (selector.startsWith("#")) return as(root.all((el) => el.id === selector.slice(1))[0]) ?? null;
      const value = /value="(\w+)"/.exec(selector)?.[1];
      return as(root.all((el) => el.attr("name") === "f-channel" && (value ? el.value === value : el.checked))[0]) ?? null;
    },
  };
}

test("the demo's tour fills in every field it needs, leaves typed text alone and gives the focus back", async (t) => {
  const form = await openForm(t);
  const title = form.root.all((el) => el.id === "main-title")[0]!;
  title.focus();
  await fillForm(tourForm(form.root));
  await settle();
  assert.deepEqual(
    ["Name", "Address", "Bot token", "Chat ID"].map((label) => form.field(label).value),
    ["My site", "https://my-site.example.com/", "123456789:invented-token-for-demo", "-1000000000000"],
  );
  assert.deepEqual(form.notes(), []);
  assert.equal(page.activeElement, title);
  t.mock.method(console, "error", () => {});
  answers(t);
  await form.fire(form.root.all((el) => el.localName === "form")[0]!, "submit");
  assert.deepEqual(form.root.all((el) => el.attr("aria-invalid") !== undefined).map((el) => el.id), [], "Save finds nothing missing");

  const typed = await openForm(t);
  await typed.type(typed.field("Name"), "Mine");
  await fillForm(tourForm(typed.root));
  await settle();
  assert.deepEqual([typed.field("Name").value, typed.field("Address").value], ["Mine", "https://my-site.example.com/"]);
  assert.equal(typed.root.all((el) => el.id === "f-bot").length, 0, "no channel is picked for a form the visitor started");
  assert.equal(page.activeElement, typed.field("Name"));
});

test("a refused Save in the bulk dialog moves to the first wrong field, on every channel", async (t) => {
  const list = await openList(t);
  await list.press("Set alerts");
  const save = async () => {
    page.activeElement = page.body;
    await list.fire(list.root.all((el) => el.localName === "form")[0]!, "submit");
    return page.activeElement?.id.split("-").at(-1);
  };
  for (const [channel, field] of [["telegram", "b"], ["webhook", "w"], ["discord", "w"], ["slack", "w"], ["ntfy", "w"], ["gotify", "w"], ["email", "mailHost"]]) {
    await list.choose(channel);
    assert.equal(await save(), field, channel);
    assert.equal(await save(), field, `${channel} again`);
  }
  await list.type(list.field("Mail server"), "mail.example.com");
  await list.type(list.field("Mail port"), "25");
  assert.equal(await save(), "mailPort");
});

test("saving a web monitor checks it at once; a push monitor or a save that changed nothing does not", async (t) => {
  const web = { id: "one", name: "Website", type: "pull", url: "https://example.com/", method: "GET", interval_seconds: 60, timeout_ms: 8000, grace_seconds: 0, paused: false, notify_type: null, results: [] };
  const checked: string[] = [];
  const actions = { put() {}, navigate() {}, say() {}, sessionExpired() {}, check: async (id: string) => void checked.push(id) };
  const save = async (kind: string, existing: object | undefined, type: Record<string, string>, body: object) => {
    const root = new El("div");
    render(h(EditPage as never, { kind, existing, data: { monitors: [], installation: null, now: 0 }, actions }), root as never);
    t.after(() => render(null, root as never));
    await settle();
    const form = drive(root);
    for (const [label, text] of Object.entries(type)) await form.type(form.field(label), text);
    answers(t, { status: 200, body });
    await form.fire(root.all((el) => el.localName === "form")[0]!, "submit");
  };
  await save("pull", undefined, { Name: "Website", Address: "https://example.com/" }, web);
  assert.deepEqual(checked, ["one"]);
  await save("pull", web, {}, web);
  await save("pull", web, { Name: "Renamed" }, { ...web, paused: true });
  await save("push", undefined, { Name: "Backup" }, { ...web, type: "push" });
  await save("pull", web, { Name: "Renamed" }, { ...web, maintenance: { id: "w", name: "Works", ends_at: 1 } });
  assert.deepEqual(checked, ["one"], "unchanged, paused, push or in a maintenance window");
});

test("the side page checks on request and says what came back", async (t) => {
  const web = { id: "one", name: "Website", type: "pull", url: "https://example.com/", method: "GET", interval_seconds: 60, timeout_ms: 8000, grace_seconds: 0, paused: false, paused_until: null, notify_type: null, state: null, results: [], subchecks: [], days: [], fail_count: 0, failures_for_down: 2, created_at: 0, rev: "r1" };
  const root = new El("div");
  t.after(() => render(null, root as never));
  let answer: () => Promise<object> = async () => ({ result: null, monitor: web });
  const show = async (monitor: object, more: object = {}) => {
    const actions = { put() {}, navigate() {}, say() {}, sessionExpired() {}, check: () => answer() };
    render(h(SidePage as never, { id: "one", data: { monitors: [monitor], installation: null, now: 1000, ...more }, actions }), root as never);
    await settle();
  };
  const button = () => root.all((el) => el.localName === "button" && /^Check/.test(el.text))[0];
  await show(web, { checking: ["one"] });
  assert.match(root.text, /Checking it now\./);
  assert.equal(button()?.text, "Checking");
  await show(web);
  assert.match(root.text, /Waiting for the first scheduled check\./);
  await drive(root).press("Check now");
  assert.match(root.text, /Checked, without a clear result\./);
  answer = async () => ({ result: { at: 900, status: "up", message: "HTTP 200", latency_ms: 5 }, monitor: web });
  await drive(root).press("Check now");
  assert.match(root.text, /Checked\. HTTP 200\./);
  await show({ ...web, url: "https://example.org/", rev: "r2" });
  assert.doesNotMatch(root.text, /Checked/, "a success says nothing about another address either");
  await show(web);
  const result = { at: 900, status: "down", latency_ms: 5, message: "connection refused" };
  answer = async () => ({ result, monitor: web });
  await drive(root).press("Check now");
  assert.doesNotMatch(root.text, /Checked/);
  const failed = { one: { rev: "r1", result } };
  await show(web, { failed });
  assert.match(root.text, /This check failed: connection refused\. Only scheduled checks can mark the monitor as down\./);
  await show({ ...web, state: "down" }, { failed });
  assert.doesNotMatch(root.text, /Only scheduled checks/);
  await show({ ...web, url: "https://example.org/", rev: "r2" }, { failed });
  assert.doesNotMatch(root.text, /This check failed/, "it says nothing about what the monitor is now");
  await show(web, { failed: { other: failed.one } });
  assert.doesNotMatch(root.text, /This check failed/);
  answer = async () => Promise.reject(new ApiError(409, "paused", "the monitor is paused"));
  await drive(root).press("Check now");
  assert.match(root.text, /That did not work\./);
  await show({ ...web, rev: "r2" });
  assert.doesNotMatch(root.text, /That did not work\./, "a refused check says nothing about what the monitor is now");
  answer = async () => Promise.reject(new ApiError(0, "network", "no contact"));
  await show(web);
  await drive(root).press("Check now");
  await show({ ...web, rev: "r2" });
  assert.match(root.text, /That did not work\. Canary could not be reached\./, "a lost answer is said, also when the list was read meanwhile");
  await show({ ...web, rev: "r3", fail_count: 1, results: [{ at: 900, status: "down", latency_ms: 5, message: "HTTP 503, expected 2xx" }] });
  assert.match(root.text, /1 of 2 failed checks\. Down after 2 in a row\. Last check: HTTP 503, expected 2xx\./);
  assert.doesNotMatch(root.text, /Waiting for the first/, "the first scheduled check has run");
  await show({ ...web, rev: undefined });
  assert.match(root.text, /Website/, "the page also opens with an answer from before this version");
  for (const stopped of [{ paused: true }, { maintenance: { id: "w", name: "Works", ends_at: 5000 } }]) {
    await show({ ...web, ...stopped });
    assert.equal(button(), undefined);
  }
});

test("several monitors are hidden from the public page in one request", async (t) => {
  const list = await openList(t);
  const real = globalThis.fetch;
  t.after(() => void (globalThis.fetch = real));
  const sent: unknown[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ monitors: [], refused: [] });
  }) as typeof fetch;
  await list.press("Set public page");
  await list.choose("hide");
  await list.fire(list.root.all((el) => el.localName === "form")[0]!, "submit");
  assert.deepEqual(sent, [{ action: "public", ids: ["one", "two"], on_public_page: false }]);
});
