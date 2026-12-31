export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type Axis = "x" | "y";
export const SIZE = { x: "width", y: "height" } as const;
export const OTHER = { x: "y", y: "x" } as const;
export const start = (rect: Rect, axis: Axis) => rect[axis];
export const end = (rect: Rect, axis: Axis) => rect[axis] + rect[SIZE[axis]];
export const middle = (rect: Rect, axis: Axis) => rect[axis] + rect[SIZE[axis]] / 2;

export const union = (rects: readonly Rect[]): Rect => {
  const [x, y] = [Math.min(...rects.map((rect) => rect.x)), Math.min(...rects.map((rect) => rect.y))];
  return { x, y, width: Math.max(...rects.map((rect) => end(rect, "x"))) - x, height: Math.max(...rects.map((rect) => end(rect, "y"))) - y };
};

export type Edge = "left" | "center" | "right" | "top" | "middle" | "bottom";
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
  return items.map(({ id, rect }) => ({ id, by: within[axis] + (within[size] - rect[size]) * part - rect[axis] }));
}

/** The panel fixes the first and last edges. Document layout distributes within the entire bounding box. */
export function spreadShifts(items: readonly Item[], axis: Axis, within: "edges" | "bounds" = "edges"): Shift[] {
  if (items.length < 3) return items.map(({ id }) => ({ id, by: 0 }));
  const size = SIZE[axis];
  const sorted = [...items].sort(({ rect: a }, { rect: b }) => within === "edges"
    ? a[axis] - b[axis] || a[size] - b[size]
    : middle(a, axis) - middle(b, axis) || a[axis] - b[axis]);
  const bounds = within === "bounds" ? union(sorted.map(({ rect }) => rect)) : null;
  let at = bounds?.[axis] ?? sorted[0]!.rect[axis];
  const span = bounds?.[size] ?? end(sorted.at(-1)!.rect, axis) - at;
  const gap = (span - sorted.reduce((sum, { rect }) => sum + rect[size], 0)) / (sorted.length - 1);
  return sorted.map(({ id, rect }, i) => {
    const by = !bounds && (i === 0 || i === sorted.length - 1) ? 0 : at - rect[axis];
    at += rect[size] + gap;
    return { id, by };
  });
}
