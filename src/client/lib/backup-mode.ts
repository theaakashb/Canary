// The Settings choice for backup mode (`standby_for`): which monitors can be
// picked, and what to say about the one that is.

import type { ApiMonitor } from "./types.ts";

/**
 * Off, then each push monitor made here (a copy from the main Canary cannot
 * be the one that watches it), then the stored choice if it is none of those.
 */
export function backupChoices(monitors: readonly ApiMonitor[], current: string | null): [string, string][] {
  const list = monitors
    .filter((m) => m.type === "push" && (!m.copied || m.id === current))
    .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }))
    .map((m): [string, string] => [m.id, m.name]);
  if (current !== null && !list.some(([id]) => id === current)) list.push([current, "A monitor that no longer exists"]);
  return [["", "Off"], ...list];
}

/** What is wrong with the chosen monitor, or with choosing one here. */
export function backupWarnings(monitors: readonly ApiMonitor[], chosen: string | null, role: "main" | "backup" | undefined, copyStopped = false): string[] {
  if (chosen === null) return [];
  const out: string[] = [];
  if (role === "main") out.push("This is the main Canary (SYNC_URL is set), so backup mode does nothing here. Choose Off.");
  if (copyStopped) out.push("The settings copy is off after it has worked, so this Canary holds no alerts.");
  const m = monitors.find((x) => x.id === chosen);
  if (!m) out.push("That monitor no longer exists, so this Canary holds no alerts. Choose another, or Off.");
  if (m?.paused) out.push("This monitor is paused, so this Canary holds no alerts and will not tell you when the main Canary stops. Resume it, or choose another.");
  if (m && m.notify_type === null) out.push("This monitor has no alert channel. You will not be told when the main Canary stops, and the main Canary cannot copy monitors that have alerts to this one.");
  return out;
}
