// Copying text to the clipboard. Browsers offer navigator.clipboard only on
// https and localhost, so a plain http page falls back to a selected,
// temporary text area and the old copy command; when that fails too the
// caller shows the text for the person to copy by hand.

export type CopyResult = "clipboard" | "selected" | "manual";

interface Area {
  value: string;
  tabIndex: number;
  style: { position: string; top: string; left: string };
  setAttribute(name: string, value: string): void;
  focus(): void;
  select(): void;
  setSelectionRange(start: number, end: number): void;
  remove(): void;
}

interface CopyDocument {
  createElement(tag: "textarea"): Area;
  body: { appendChild(node: Area): void };
  /** The element that really has focus; a field inside an inert page behind a modal dialog cannot get it. */
  activeElement?: unknown;
  execCommand?(command: string): boolean;
}

/** Where the temporary field is put: an open modal dialog when there is one, else the page body. */
export interface CopyContainer {
  appendChild(node: Area): void;
}

interface CopyNavigator {
  clipboard?: { writeText(text: string): Promise<void> };
}

export async function copyText(text: string, container?: CopyContainer): Promise<CopyResult> {
  const nav = (globalThis as unknown as { navigator?: CopyNavigator }).navigator;
  try {
    if (nav?.clipboard?.writeText) {
      await nav.clipboard.writeText(text);
      return "clipboard";
    }
  } catch {
    // Not allowed here (plain http, or refused): try the older way.
  }
  const doc = (globalThis as unknown as { document?: CopyDocument }).document;
  let area: Area | undefined;
  try {
    if (!doc) return "manual";
    area = doc.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.setAttribute("aria-hidden", "true");
    area.tabIndex = -1;
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    (container ?? doc.body).appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    // Only a field that really has focus is copied: inside an open modal dialog
    // it does, while a field put in the page behind the dialog cannot take focus.
    if (doc.activeElement !== area) return "manual";
    const ok = typeof doc.execCommand === "function" && doc.execCommand("copy");
    return ok ? "selected" : "manual";
  } catch {
    return "manual";
  } finally {
    area?.remove();
  }
}
