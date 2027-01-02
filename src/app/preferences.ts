import type { WheelMode } from "../renderer/camera.ts";

export type Theme = "light" | "dark" | "system";
const PREFIX = "goat-canvas:";

/** Preferences of this browser. A sandboxed frame has no localStorage, and then each start uses the defaults. */
export function readPreference(name: string): string | null {
  try {
    return localStorage.getItem(PREFIX + name);
  } catch {
    return null;
  }
}
export function writePreference(name: string, value: string): void {
  try {
    localStorage.setItem(PREFIX + name, value);
  } catch {
    // Kept for this visit only.
  }
}

export interface LivePreference {
  read(): string;
  write(value: string): void;
  subscribe(listener: () => void): () => void;
}

/** A preference that the interface follows at once. Without storage it still holds for this visit. */
function livePreference(name: string): LivePreference {
  const listeners = new Set<() => void>();
  let value = readPreference(name) ?? "";
  return {
    read: () => value,
    write(next) {
      if (next === value) return;
      value = next;
      writePreference(name, next);
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** "on" puts the tools of a wide window in a rail at the left edge. Off by default. */
export const toolRail = livePreference("tool-rail");

/** The titles of the inspector sections that are closed, one per line. */
export const closedSections = livePreference("closed-sections");

export function setSectionOpen(title: string, open: boolean): void {
  const closed = new Set(closedSections.read().split("\n").filter(Boolean));
  if (open) closed.delete(title);
  else closed.add(title);
  closedSections.write([...closed].join("\n"));
}

export function readTheme(): Theme {
  const theme = document.documentElement.dataset.theme;
  return theme === "light" || theme === "dark" ? theme : "system";
}
export function applyTheme(theme: Theme): void {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  writePreference("theme", theme);
}

export function readWheelMode(): WheelMode {
  const mode = readPreference("wheel");
  return mode === "zoom" || mode === "pan" ? mode : "auto";
}
