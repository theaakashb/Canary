// A screen whose code is fetched when it is first opened: what shows while it
// loads, when it fails, and when the person has moved on.

import assert from "node:assert/strict";
import { test } from "node:test";
import { El, page } from "./helpers/dom.ts";

const { h, render, options } = await import(String("preact"));
const { useEffect } = await import(String("preact/hooks"));
// A computed path: the server type check must not pull in browser code or its DOM types.
const { lazyScreen } = await import(new URL("../src/client/ui/lazy.tsx", import.meta.url).href);

// Effects wait here until a test lets them run, as they would for the next frame.
const effects: (() => void)[] = [];
(options as { requestAnimationFrame?: (run: () => void) => void }).requestAnimationFrame = (run) => void effects.push(run);

const root = new El("div");
const title = () => root.all((el) => el.id === "main-title")[0];
Object.assign(page, { getElementById: (id: string) => root.all((el) => el.id === id)[0] ?? null });
let reloads = 0;
Object.assign(globalThis, { location: { reload: () => void reloads++ } });

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
async function runEffects() {
  await settle();
  for (const run of effects.splice(0)) run();
  await settle();
}

/** A screen whose file arrives, or fails, when the test says. */
function screen() {
  let arrive = () => {};
  let fail = () => {};
  const Loaded = () => h("h1", { id: "main-title", tabindex: -1 }, "The screen");
  // One promise for every call, as `import()` gives.
  const file = new Promise((resolve, reject) => {
    arrive = () => resolve(Loaded);
    fail = () => reject(new Error("no file"));
  });
  const Lazy = lazyScreen(() => file);
  // As the app does: it focuses the title from a parent's effect.
  const App = () => {
    useEffect(() => title().focus(), []);
    return h(Lazy, {});
  };
  return { open: () => render(h(Lazy, {}), root as never), openInApp: () => render(h(App, {}), root as never), leave: (to?: unknown) => render(to ?? null, root as never), arrive: () => arrive(), fail: () => fail() };
}

test("the screen replaces the loading title and takes over its focus", async (t) => {
  const s = screen();
  t.after(() => s.leave());
  s.open();
  await runEffects();
  assert.equal(title().text, "Loading");
  title().focus();
  s.arrive();
  await settle();
  assert.equal(title().text, "The screen");
  assert.equal(page.focused, "The screen");
});

test("a file that arrives between a second visit's drawing and its effect still shows", async (t) => {
  const s = screen();
  t.after(() => s.leave());
  s.open();
  await runEffects();
  s.leave();
  // A browser moves focus off a removed element; this DOM does not.
  page.activeElement = page.body;
  page.focused = undefined;
  s.openInApp();
  s.arrive();
  await runEffects();
  assert.equal(title().text, "The screen");
  assert.equal(page.focused, "The screen");
});

test("a file that arrives after the person has left changes nothing on their screen", async (t) => {
  const s = screen();
  t.after(() => s.leave());
  s.open();
  await runEffects();
  s.leave(h("h1", { id: "main-title", tabindex: -1 }, "Elsewhere"));
  // Preact runs the cleanup of a screen that was left with the next frame's effects.
  await runEffects();
  title().focus();
  page.focused = undefined;
  s.arrive();
  await settle();
  assert.equal(title().text, "Elsewhere");
  assert.equal(page.focused, undefined, "focus is not touched");
});

test("a failed load says so and reloads only when the person asks", async (t) => {
  t.mock.method(console, "error", () => {});
  const s = screen();
  t.after(() => s.leave());
  s.open();
  await runEffects();
  s.fail();
  await settle();
  assert.equal(title().text, "This screen did not load");
  assert.equal(reloads, 0);
  const button = root.all((el) => el.localName === "button")[0];
  for (const [type, listener] of button.listeners) if (type.toLowerCase() === "click") listener.call(button, { type });
  assert.equal(reloads, 1);
});
