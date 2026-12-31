import type { Rect } from "../renderer/camera.ts";

export type Edge = "left" | "center" | "right" | "top" | "middle" | "bottom";
export type Axis = "x" | "y";
export interface Item {
  readonly id: string;
  readonly rect: Rect;
}
export interface Shift {
  readonly id: string;
  readonly by: number;
}

export const axisOf = (edge: Edge): Axis => (edge === "left" || edge === "center" || edge === "right" ? "x" : "y");

/** How far each item moves so that all of them meet at one edge or the middle of `within`. */
export function alignShifts(items: readonly Item[], edge: Edge, within: Rect): Shift[] {
  const axis = axisOf(edge);
  const size = axis === "x" ? "width" : "height";
  const part = edge === "left" || edge === "top" ? 0 : edge === "center" || edge === "middle" ? 0.5 : 1;
  return items.map(({ id, rect }) => ({ id, by: Math.round(within[axis] + (within[size] - rect[size]) * part - rect[axis]) }));
}

/** Makes the gaps between the items equal. The first and the last one stay where they are. */
export function spreadShifts(items: readonly Item[], axis: Axis): Shift[] {
  const size = axis === "x" ? "width" : "height";
  const sorted = [...items].sort((a, b) => a.rect[axis] - b.rect[axis] || a.rect[size] - b.rect[size]);
  const first = sorted[0];
  const last = sorted.at(-1);
  if (!first || !last || sorted.length < 3) return items.map(({ id }) => ({ id, by: 0 }));
  const taken = sorted.reduce((sum, { rect }) => sum + rect[size], 0);
  const gap = (last.rect[axis] + last.rect[size] - first.rect[axis] - taken) / (sorted.length - 1);
  let at = first.rect[axis];
  return sorted.map(({ id, rect }, i) => {
    const by = i === 0 || i === sorted.length - 1 ? 0 : Math.round(at - rect[axis]);
    at += rect[size] + gap;
    return { id, by };
  });
}
