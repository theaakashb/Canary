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
  execCommand?(command: string): boolean;
}

interface CopyNavigator {
  clipboard?: { writeText(text: string): Promise<void> };
}

export async function copyText(text: string): Promise<CopyResult> {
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
    doc.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = typeof doc.execCommand === "function" && doc.execCommand("copy");
    return ok ? "selected" : "manual";
  } catch {
    return "manual";
  } finally {
    area?.remove();
  }
}
