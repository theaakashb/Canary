// Look settings kept per browser: the theme and the monitors view. Never the
// admin token.

export type Theme = "system" | "dark" | "light";
export type View = "timeline" | "tiles";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be off; the choice then lasts until the page is closed.
  }
}

export function theme(): Theme {
  const t = read("canary.theme");
  return t === "dark" || t === "light" ? t : "system";
}

export function view(): View {
  return read("canary.view") === "tiles" ? "tiles" : "timeline";
}

export function setView(v: View): void {
  write("canary.view", v);
}

const light = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : undefined;

/** Put the theme on <html>: the chosen one, or the device's. */
export function applyTheme(t: Theme = theme()): void {
  const dark = t === "system" ? !light?.matches : t === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

export function setTheme(t: Theme): void {
  write("canary.theme", t);
  applyTheme(t);
}

/** Follow the device while the theme is "same as device". */
export function followDevice(): void {
  light?.addEventListener("change", () => {
    if (theme() === "system") applyTheme("system");
  });
}
