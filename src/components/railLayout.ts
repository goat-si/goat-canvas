import { useSyncExternalStore } from "react";
import { toolRail } from "../app/preferences.ts";
import { useMedia } from "./useMedia.ts";

/** A window as wide as a full tab, and high enough for every button of the rail. Buttons for a finger need more height. */
const FITS = "(min-width: 1024px) and (min-height: 520px) and (pointer: fine), (min-width: 1024px) and (min-height: 680px)";

export const railFits = (): boolean => typeof matchMedia === "function" && matchMedia(FITS).matches;
export const useRailFits = (): boolean => useMedia(FITS);

/** Whether the tools stand in a rail at the left edge instead of a bar above the canvas. */
export function useToolRail(): boolean {
  const fits = useRailFits();
  return useSyncExternalStore(toolRail.subscribe, toolRail.read) === "on" && fits;
}

/** The menu moves with its button, so the focus follows it there. */
export function chooseToolRail(on: boolean): void {
  toolRail.write(on ? "on" : "off");
  requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid="canvas-menu"]')?.focus({ preventScroll: true }));
}
