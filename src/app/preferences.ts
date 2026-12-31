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
