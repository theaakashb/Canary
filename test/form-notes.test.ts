// The edit form and the bulk dialogs, rendered and driven: the note that a
// browser's fill was removed, and what a failed bulk change leaves behind.

import assert from "node:assert/strict";
import { test } from "node:test";
import { El, page, settle } from "./helpers/dom.ts";

// What these screens ask of an element or the page beyond the shared DOM.
Object.assign(El.prototype, { matches: () => false, closest: () => null, hasAttribute: () => false, showModal() {}, close() {} });
Object.assign(page, { addEventListener() {}, getElementById: () => null });
Object.assign(globalThis, { HTMLElement: El });

const { h, render } = await import(String("preact"));
// Computed paths: the server type check must not pull in browser code or its DOM types.
const { EditPage } = await import(new URL("../src/client/ui/edit.tsx", import.meta.url).href);
const { Selection } = await import(new URL("../src/client/ui/select.tsx", import.meta.url).href);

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

async function openForm(t: { after(fn: () => void): void }) {
  const root = new El("div");
  render(h(EditPage as never, { kind: "pull", data: { monitors: [], installation: null, now: 0 }, actions: {} }), root as never);
  t.after(() => render(null, root as never));
  await settle();
  return drive(root);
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

async function openList(t: { after(fn: () => void): void }) {
  const root = new El("div");
  const seen = { refreshed: 0 };
  const monitors = ["one", "two"].map((id) => ({ id, name: id, type: "push", state: "up", results: [], paused: false }));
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
