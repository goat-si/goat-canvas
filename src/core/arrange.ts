import { middle, OTHER, SIZE, type Axis, type Item, union } from "./rects.ts";

export const ARRANGE_MODES = ["tidy", "align-left", "align-center", "align-right", "align-top", "align-middle", "align-bottom", "distribute-h", "distribute-v"] as const;
export type ArrangeMode = (typeof ARRANGE_MODES)[number];

export const dominantAxis = (items: readonly Item[]): Axis => {
  if (items.length < 2) return "x";
  const bounds = union(items.map(({ rect }) => rect));
  return bounds.width >= bounds.height ? "x" : "y";
};

/** Places items in their existing order with a regular gap and centers them on the other axis. */
export function tidyShifts(items: readonly Item[], axis: Axis, minGap = 16): { id: string; x: number; y: number }[] {
  if (items.length < 2) return items.map(({ id }) => ({ id, x: 0, y: 0 }));
  const cross = OTHER[axis];
  const size = SIZE[axis];
  const sorted = [...items].sort(({ rect: a }, { rect: b }) => a[axis] - b[axis] || a[cross] - b[cross]);
  const first = sorted[0]!.rect[axis];
  const last = sorted.at(-1)!.rect;
  const available = last[axis] + last[size] - first;
  const total = sorted.reduce((sum, item) => sum + item.rect[size], 0);
  const gap = Math.max(minGap, (available - total) / (sorted.length - 1));
  const bounds = union(items.map(({ rect }) => rect));
  const crossAt = middle(bounds, cross);
  let at = first;
  return sorted.map(({ id, rect }) => {
    const result = axis === "x"
      ? { id, x: at - rect.x, y: crossAt - middle(rect, cross) }
      : { id, x: crossAt - middle(rect, cross), y: at - rect.y };
    at += rect[size] + gap;
    return result;
  });
}
