// The Settings page itself, rendered and driven: what a change marks, what a
// save sends, and what the page shows afterwards. The DOM below is only what
// Preact touches, so no DOM library is needed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

registerHooks({
  load(url, context, next) {
    if (!url.endsWith(".tsx")) return next(url, context);
    const source = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.ReactJSX, jsxImportSource: "preact" },
    }).outputText;
    return { format: "module", source, shortCircuit: true };
  },
});

let focused: string | undefined;
const page = { activeElement: null as El | null, body: null as El | null };

class El {
  childNodes: El[] = [];
  parentNode: El | null = null;
  attributes: { name: string; value: string }[] = [];
  style: Record<string, string> = {};
  value = "";
  checked = false;
  disabled = false;
  listeners: [string, (this: El, event: object) => void][] = [];
  readonly nodeType: number;
  readonly localName: string;
  data: string;
  constructor(localName: string, data = "") {
    this.localName = localName;
    this.nodeType = localName === "#text" ? 3 : 1;
    this.data = data;
  }
  get firstChild(): El | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): El | null {
    return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null;
  }
  insertBefore(node: El, before: El | null): El {
    node.remove();
    node.parentNode = this;
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    return node;
  }
  appendChild(node: El): El {
    return this.insertBefore(node, null);
  }
  removeChild(node: El): void {
    node.remove();
  }
  remove(): void {
    this.parentNode?.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  setAttribute(name: string, value: unknown): void {
    this.removeAttribute(name);
    this.attributes.push({ name, value: String(value) });
  }
  removeAttribute(name: string): void {
    this.attributes = this.attributes.filter((a) => a.name !== name);
  }
  attr(name: string): string | undefined {
    return this.attributes.find((a) => a.name === name)?.value;
  }
  addEventListener(type: string, listener: (this: El, event: object) => void): void {
    this.listeners.push([type, listener]);
  }
  removeEventListener(type: string): void {
    this.listeners = this.listeners.filter(([t]) => t !== type);
  }
  focus(): void {
    focused = this.text;
    page.activeElement = this;
  }
  get text(): string {
    return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.text).join("");
  }
  all(match: (el: El) => boolean): El[] {
    return [...(match(this) ? [this] : []), ...this.childNodes.flatMap((c) => c.all(match))];
  }
}

const stored = new Map<string, string>();
page.body = new El("body");
Object.assign(globalThis, {
  document: Object.assign(page, {
    createElement: (name: string) => new El(name),
    createElementNS: (_ns: string, name: string) => new El(name),
    createTextNode: (data: string) => new El("#text", data),
    documentElement: Object.assign(new El("html"), { dataset: {} }),
    querySelector: () => null,
  }),
  localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) },
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  cancelAnimationFrame: clearTimeout,
});

const { h, render } = await import(String("preact"));
// Computed paths: the server type check must not pull in browser code or its DOM types.
const { SettingsPage } = await import(new URL("../src/client/ui/pages.tsx", import.meta.url).href);

/** Lets answers arrive and Preact render and run its effects. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

interface Settings {
  visibility: string;
  public_refresh_seconds: number;
  standby_for?: string | null;
}
type Outcome = "ok" | "refused" | "lost" | "signed-out" | "held";

async function open(start: Partial<Settings> = {}, copy: object = {}) {
  const server = {
    has: { visibility: "off", public_refresh_seconds: 60, standby_for: null, ...start } as Settings,
    sent: [] as Partial<Settings>[],
    reads: 0,
    next: "ok" as Outcome,
    unreadable: false,
    // Like a server without it, unless a test says otherwise.
    agent: (() => Response.json({ error: "not_found", message: "none" }, { status: 404 })) as (url: string, init: RequestInit) => Response,
    release: () => {},
  };
  const seen = { said: [] as string[], refreshed: 0, expired: 0 };
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/sync")) return Response.json({ configured: true, role: "backup", show: false, last_copy_at: null, skipped: [], unheard_push: [], ...copy });
    if (url.includes("/agent")) return server.agent(url, init);
    if (init.method !== "PATCH") {
      server.reads++;
      if (server.unreadable) throw new TypeError("connection lost");
      return Response.json(server.has);
    }
    const body = JSON.parse(String(init.body)) as Partial<Settings>;
    server.sent.push(body);
    if (server.next === "refused") return Response.json({ error: "unavailable", message: "try later" }, { status: 503 });
    if (server.next === "signed-out") return Response.json({ error: "unauthorized", message: "sign in" }, { status: 401 });
    Object.assign(server.has, body);
    if (server.next === "lost") throw new TypeError("connection lost");
    if (server.next === "held") await new Promise<void>((resolve) => (server.release = resolve));
    return Response.json(server.has);
  }) as typeof fetch;

  const data = {
    monitors: [{ id: "zulu", name: "zulu", type: "push", notify_type: "telegram", copied: false, paused: false }],
    signInTick: 0,
    updatedAt: 0,
    now: 0,
  };
  const actions = {
    say: (text: string) => void seen.said.push(text),
    refresh: async () => void seen.refreshed++,
    sessionExpired: () => void seen.expired++,
  };
  const root = new El("div");
  const draw = () => render(h(SettingsPage as never, { data: { ...data }, actions }), root as never);
  draw();

  const fire = (el: El, type: string, event: object = {}) => {
    for (const [t, listener] of [...el.listeners]) if (t.toLowerCase() === type) listener.call(el, { type: t, currentTarget: el, ...event });
  };
  const radios = (name: string) => root.all((el) => el.localName === "input" && el.attr("name") === name);
  const select = () => root.all((el) => el.localName === "select")[0];
  const checked = (name: string) => radios(name).find((el) => el.checked)?.value;

  return {
    server,
    seen,
    async press(label: string) {
      fire(root.all((el) => el.localName === "button" && el.text === label)[0], "click");
      await settle();
    },
    byId: (id: string) => root.all((el) => el.attr("id") === id)[0] as El | undefined,
    button: (label: string) => root.all((el) => el.localName === "button" && el.text === label)[0] as El | undefined,
    agentSwitch: () => root.all((el) => el.attr("role") === "switch")[0] as El | undefined,
    fire,
    radio: (name: string, value: string) => radios(name).find((el) => el.value === value)!,
    text: () => root.text,
    // Text, never the node: a failed assert would print Preact's whole render tree and run out of memory.
    alert: (): string | undefined => root.all((el) => el.attr("role") === "alert")[0]?.text,
    shown: () => ({ visibility: checked("vis"), public_refresh_seconds: Number(checked("refresh")), standby_for: select() ? select().value || null : undefined }),
    locks: () => [...radios("vis"), ...radios("refresh"), ...(select() ? [select()] : [])].map((el) => el.disabled),
    async pick(name: string, value: string) {
      if (name === "standby_for") {
        select().value = value;
        fire(select(), "change");
      } else {
        for (const radio of radios(name)) radio.checked = radio.value === value;
        fire(radios(name).find((el) => el.value === value)!, "change");
      }
      await settle();
    },
    async save() {
      let prevented = false;
      fire(root.all((el) => el.localName === "form")[0], "submit", { preventDefault: () => (prevented = true) });
      assert.ok(prevented, "the browser does not submit the form itself");
      await settle();
    },
    async signInAgain() {
      data.signInTick++;
      draw();
      await settle();
    },
    close() {
      server.release(); // a failed assert must not leave a held request waiting
      render(null, root as never);
      globalThis.fetch = real;
    },
  };
}

async function onPage(run: (page: Awaited<ReturnType<typeof open>>) => Promise<void>, start?: Partial<Settings>, copy?: object) {
  const page = await open(start, copy);
  try {
    await settle();
    await run(page);
  } finally {
    page.close();
  }
}

const fields = [
  { key: "visibility", name: "vis", mine: "status", theirs: "details" },
  { key: "public_refresh_seconds", name: "refresh", mine: 300, theirs: 900 },
  { key: "standby_for", name: "standby_for", mine: "zulu", theirs: "other" },
] as const;

for (const f of fields) {
  test(`${f.key}: only it is sent, and the other fields keep another tab's changes`, async () => {
    for (const failFirst of [false, true]) {
      await onPage(async (page) => {
        await page.pick(f.name, String(f.mine));
        if (failFirst) {
          page.server.next = "refused";
          await page.save();
          page.server.next = "ok";
        }
        const others = fields.filter((o) => o.key !== f.key);
        for (const o of others) Object.assign(page.server.has, { [o.key]: o.key === "standby_for" ? "zulu" : o.theirs });
        await page.save();
        assert.deepEqual(page.server.sent.at(-1), { [f.key]: f.mine });
        for (const o of others) assert.equal(page.server.has[o.key], o.key === "standby_for" ? "zulu" : o.theirs);
        assert.deepEqual(page.shown(), page.server.has);
        assert.equal(page.seen.said.at(-1), "Saved.");
      });
    }
  });

  test(`${f.key}: a change not yet saved survives a reload after signing in again`, async () => {
    await onPage(async (page) => {
      await page.pick(f.name, String(f.mine));
      page.server.next = "signed-out";
      await page.save();
      assert.equal(page.seen.expired, 1);
      assert.equal(page.alert(), undefined, "signing in again is not a failed save");
      await page.signInAgain();
      assert.equal(page.shown()[f.key], f.mine);
      page.server.next = "ok";
      await page.save();
      assert.deepEqual(page.server.sent.at(-1), { [f.key]: f.mine });
    });
  });
}

for (const [from, to] of [[null, "zulu"], ["zulu", null]]) {
  test(`a lost answer, then going back from ${to ?? "Off"} to ${from ?? "Off"}, is sent`, async () => {
    await onPage(async (page) => {
      await page.pick("standby_for", to ?? "");
      page.server.next = "lost";
      await page.save();
      assert.match(page.text(), /We couldn't tell if this was saved\. Reload this page/);
      await page.pick("standby_for", from ?? "");
      page.server.next = "ok";
      await page.save();
      assert.deepEqual(page.server.sent.at(-1), { standby_for: from });
      assert.equal(page.server.has.standby_for, from);
      assert.equal(page.alert(), undefined, "the old error is gone");
    }, { standby_for: from });
  });
}

test("two failures in a row keep the change, and success clears the mark", async () => {
  await onPage(async (page) => {
    await page.pick("refresh", "300");
    for (const next of ["refused", "lost"] as const) {
      page.server.next = next;
      await page.save();
      assert.ok(!page.seen.said.includes("Saved."));
      assert.equal(page.seen.said.at(-1), "", "an old Saved. is cleared");
      assert.equal(page.shown().public_refresh_seconds, 300);
      assert.equal(focused, page.alert(), "the error has focus");
      assert.deepEqual(page.locks().filter(Boolean), [], "free again");
    }
    assert.equal(page.seen.refreshed, 2, "a failure reads the monitors again");
    page.server.next = "ok";
    await page.save();
    assert.deepEqual(page.server.sent, Array(3).fill({ public_refresh_seconds: 300 }));
    await page.save();
    assert.equal(page.server.sent.length, 3, "nothing is marked any more");
  });
});

test("nothing marked: the page reads, shows the answer and says Saved, or says it could not read", async () => {
  await onPage(async (page) => {
    Object.assign(page.server.has, { visibility: "status", public_refresh_seconds: 900, standby_for: "zulu" });
    await page.save();
    assert.equal(page.server.sent.length, 0);
    assert.match(page.text(), /Open the status page/);
    assert.deepEqual(page.shown(), page.server.has);
    assert.equal(page.seen.said.at(-1), "Saved.");
    page.server.unreadable = true;
    await page.save();
    assert.match(page.text(), /Could not read the settings\./);
    assert.doesNotMatch(page.text(), /Not saved/);
    assert.equal(page.seen.said.at(-1), "");
  });
});

test("all three are locked while a save runs, and a saved backup choice refreshes the monitors", async () => {
  await onPage(async (page) => {
    await page.pick("standby_for", "zulu");
    page.server.next = "held";
    await page.save();
    assert.deepEqual(page.locks(), Array(7).fill(true));
    page.server.release();
    await settle();
    assert.deepEqual(page.locks(), Array(7).fill(false));
    assert.equal(page.seen.refreshed, 1);
  });
});

test("nothing is sent or read by a save before the settings have loaded", async () => {
  const page = await open();
  page.server.unreadable = true;
  try {
    await settle();
    await page.save();
    assert.equal(page.server.reads, 1, "only the load");
    assert.deepEqual(page.seen.said, []);
  } finally {
    page.close();
  }
});

test("a settings copy switched off after it worked is said on the page", async () => {
  await onPage(async (page) => assert.match(page.text(), /copy is off after it has worked/), { standby_for: "zulu" }, { configured: false, last_copy_at: 1 });
});

test("the status page link follows what is saved, not what is chosen", async () => {
  await onPage(async (page) => {
    await page.pick("vis", "status");
    assert.doesNotMatch(page.text(), /Open the status page/);
    await page.save();
    assert.match(page.text(), /Open the status page/);
  });
});

test("after a save, focus goes back to the control that had it, unless the person moved on", async () => {
  for (const movedOn of [false, true]) {
    await onPage(async (view) => {
      const from = view.radio("vis", "status");
      const elsewhere = new El("a");
      await view.pick("vis", "status");
      from.focus();
      view.server.next = "held";
      await view.save();
      // What a browser does when the focused control is disabled.
      page.activeElement = movedOn ? elsewhere : page.body;
      view.server.release();
      await settle();
      assert.ok(page.activeElement === (movedOn ? elsewhere : from));
    });
  }
});

test("a server without the agent shows nothing about it", async () => {
  await onPage(async (page) => assert.doesNotMatch(page.text(), /Your own agent/));
});

test("the agent: address, a secret shown once, the message, a test and the switch, each applied at once", async () => {
  const page = await open();
  const has = { enabled: false, url_origin: null as string | null, secret_set: false, daily_limit: 10, last: null as object | null };
  const calls: string[] = [];
  let testAnswer = () => Response.json({ ok: true });
  page.server.agent = (url, init) => {
    const path = url.replace("/api/v1", "");
    if (init.method !== "GET") calls.push(`${init.method} ${path} ${init.body ?? ""}`.trim());
    if (path === "/agent/secret") {
      has.secret_set = true;
      return Response.json({ secret: "whsec_example" }, { status: 201 });
    }
    if (path.startsWith("/agent/preview")) return Response.json({ type: "monitor.down", asked: path });
    if (path === "/agent/test") {
      has.last = { at: 0, ok: true, error: null };
      return testAnswer();
    }
    if (init.method === "PATCH") {
      const { url: address, enabled } = JSON.parse(String(init.body)) as { url?: string; enabled?: boolean };
      if (address) has.url_origin = new URL(address).origin;
      if (enabled !== undefined) has.enabled = enabled;
    }
    return Response.json(has);
  };
  try {
    await page.signInAgain();
    assert.equal(page.agentSwitch()!.disabled, true);
    assert.equal(page.button("Send test")!.disabled, true);

    const type = async (text: string) => {
      const field = page.byId("agent-url")!;
      field.value = text;
      page.fire(field, "input");
      await settle();
    };
    await type("agent.example");
    await page.press("Save address");
    assert.match(page.text(), /Start the address with http/);
    // The error style adds "Problem: " itself.
    assert.doesNotMatch(page.text(), /Problem:/);
    assert.equal(calls.length, 0);
    await type("https://agent.example/hook?key=url-token");
    await page.save();
    assert.match(page.seen.said.at(-1)!, /except your agent's address/);
    let kept = true;
    // The listener sits on the group around the field; this DOM does not bubble.
    page.fire(page.byId("agent-url")!.parentNode!.parentNode!, "keydown", { key: "Enter", target: { id: "agent-url" }, preventDefault: () => (kept = false) });
    await settle();
    assert.equal(kept, false, "Enter saves the address, not the page");
    assert.match(page.text(), /Address saved\./);
    assert.match(page.text(), /an address at https:\/\/agent\.example\./);
    assert.doesNotMatch(page.text(), /url-token/);
    await page.save();
    assert.equal(page.seen.said.at(-1), "Saved.");

    await page.press("Create secret");
    assert.equal(page.byId("agent-secret")!.value, "whsec_example");
    await page.press("Hide secret");
    assert.equal(page.byId("agent-secret"), undefined);
    await page.press("Create new secret");
    assert.equal(calls.filter((call) => call.includes("secret")).length, 1, "replacing asks first");
    await page.press("Keep it");
    assert.equal(page.button("Replace secret"), undefined);

    await page.press("Show message");
    assert.match(page.text(), /"asked": "\/agent\/preview\?monitor_id=zulu"/);
    await page.press("Send test");
    assert.match(page.text(), /Test accepted\.[\s\S]*Last request/);
    testAnswer = () => Response.json({ error: "delivery_failed", message: "agent answered HTTP 403" }, { status: 502 });
    await page.press("Send test");
    assert.match(page.alert()!, /Test not accepted\. agent answered HTTP 403\./);

    const toggle = page.agentSwitch()!;
    toggle.checked = true;
    page.fire(toggle, "change");
    await settle();
    assert.equal(has.enabled, true);
    assert.equal(page.agentSwitch()!.checked, true);
    assert.deepEqual(calls, [
      'PATCH /agent {"url":"https://agent.example/hook?key=url-token"}',
      "POST /agent/secret",
      'POST /agent/test {"monitor_id":"zulu"}',
      'POST /agent/test {"monitor_id":"zulu"}',
      'PATCH /agent {"enabled":true}',
    ]);
  } finally {
    page.close();
  }
});

test("the agent: while an action is out the switch refuses clicks, and text typed during a save stays", async () => {
  const page = await open();
  const has = { enabled: false, url_origin: "https://agent.example", secret_set: true, daily_limit: 10, last: null };
  page.server.agent = (_url, init) => {
    if (init.method === "GET") return Response.json(has);
    return new Promise<Response>((resolve) => (page.server.release = () => resolve(Response.json(has)))) as unknown as Response;
  };
  const clickRefused = () => {
    let refused = false;
    page.fire(page.agentSwitch()!, "click", { preventDefault: () => (refused = true) });
    return refused;
  };
  try {
    await page.signInAgain();
    assert.equal(clickRefused(), false);
    await page.press("Send test");
    assert.equal(clickRefused(), true);
    assert.equal(page.agentSwitch()!.attr("aria-disabled"), "true");
    assert.equal(page.agentSwitch()!.disabled, false, "it keeps keyboard focus");
    page.server.release();
    await settle();
    assert.equal(clickRefused(), false);

    const type = async (text: string) => {
      const field = page.byId("agent-url")!;
      field.value = text;
      page.fire(field, "input");
      await settle();
    };
    await type("https://agent.example/one");
    await page.press("Save address");
    await type("https://agent.example/two");
    page.server.release();
    await settle();
    assert.equal(page.byId("agent-url")!.value, "https://agent.example/two");
  } finally {
    page.close();
  }
});
