// Enough of a browser to render .tsx screens under node: the DOM below is only
// what Preact touches, so no DOM library is needed. Import it before them.

import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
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

// Work a test waits for: effects and frames not run yet, and requests a test counts itself.
let pending = 0;
let moved = 0;
export function count(by: 1 | -1): void {
  pending += by;
  moved++;
}

/** Until nothing is pending and nothing has moved for a moment, however long the machine stalls. */
export async function settle(): Promise<void> {
  let before: number;
  do {
    before = moved;
    await new Promise((resolve) => setTimeout(resolve, 60));
  } while (pending > 0 || moved !== before);
}

function nextFrame(run: () => void) {
  count(1);
  return setTimeout(() => {
    run();
    count(-1);
  });
}

// Preact runs a drawing's effects through this hook, so `settle` sees them waiting.
const { options } = await import(String("preact"));
(options as { requestAnimationFrame?: typeof nextFrame }).requestAnimationFrame = nextFrame;

export const page = { activeElement: null as El | null, body: null as El | null, focused: undefined as string | undefined };

export class El {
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
  // Preact assigns `id` as a property where the node has one.
  get id(): string {
    return this.attr("id") ?? "";
  }
  set id(value: string) {
    this.setAttribute("id", value);
  }
  focus(): void {
    page.focused = this.text;
    page.activeElement = this;
  }
  get text(): string {
    return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.text).join("");
  }
  /** Only `[name]` and `[name="value"]`. */
  querySelector(selector: string): El | null {
    const [, name, value] = /^\[([\w-]+)(?:="(.*)")?\]$/.exec(selector)!;
    return this.all((el) => (value === undefined ? el.attr(name) != null : el.attr(name) === value))[0] ?? null;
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
  requestAnimationFrame: nextFrame,
  cancelAnimationFrame: clearTimeout,
});
