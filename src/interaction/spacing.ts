import { type Axis, end, middle, OTHER, type Rect, union } from "../core/rects.ts";
import type { GapHandle, Side } from "./overlay.ts";

/** A gap is between facing edges. Two touching edges still have a draggable gap. */
function between(a: Rect, b: Rect, axis: Axis): GapHandle | null {
  const cross = OTHER[axis];
  const start = end(a, axis);
  const span = b[axis] - start;
  const top = Math.max(a[cross], b[cross]);
  const height = Math.min(end(a, cross), end(b, cross)) - top;
  if (span < -0.01 || height <= 0) return null;
  const width = Math.max(0, span);
  return { axis, rect: axis === "x" ? { x: start, y: top, width, height } : { x: top, y: start, width: height, height: width } };
}

/** Group by overlap across the flow before sorting along it. This also handles reversed lines. */
export function flexGaps(items: Rect[], axis: Axis, wrap: boolean): GapHandle[] {
  const cross = OTHER[axis];
  const lines: Rect[][] = [];
  let limit = -Infinity;
  if (wrap) items.sort((a, b) => a[cross] - b[cross]);
  for (const item of items) {
    if (!lines.length || (wrap && item[cross] >= limit - 0.01)) lines.push([]);
    lines.at(-1)!.push(item);
    limit = Math.max(limit, end(item, cross));
  }
  const gaps: GapHandle[] = [];
  let previous: Rect | null = null;
  for (const line of lines) {
    line.sort((a, b) => a[axis] - b[axis]);
    for (let i = 1; i < line.length; i++) {
      const gap = between(line[i - 1]!, line[i]!, axis);
      if (gap) gaps.push(gap);
    }
    if (lines.length > 1) {
      const bounds = union(line);
      const gap = previous && between(previous, bounds, cross);
      if (gap) gaps.push(gap);
      previous = bounds;
    }
  }
  return gaps;
}

export interface SpacingHandle extends GapHandle {
  readonly side?: Side;
  readonly value: string;
}

/** Leave the outer resize strips free, and slide a pad along its edge if a gap occupies its midpoint. */
export function gripOffset(handle: SpacingHandle, bounds: Rect, handles: SpacingHandle[]) {
  const { rect, axis, side } = handle;
  const center = (a: Axis) => Math.max(bounds[a] + 14, Math.min(middle(rect, a), end(bounds, a) - 14));
  const point = { x: center("x"), y: center("y") };
  const along = OTHER[axis];
  if (side) {
    for (const shift of [0, -24, 24, -48, 48]) {
      const at = point[along] + shift;
      if (at < bounds[along] + 20 || at > end(bounds, along) - 20) continue;
      const occupied = handles.some((gap) => !gap.side && Math.abs(middle(gap.rect, axis) - point[axis]) < 20
        && Math.abs(middle(gap.rect, along) - at) < 20);
      if (!occupied) {
        point[along] = at;
        break;
      }
    }
  }
  return { x: point.x - rect.x, y: point.y - rect.y };
}

export function measureSpacing(element: Element, rect: Rect, zoom: number, origin: DOMRect): SpacingHandle[] {
  const style = getComputedStyle(element);
  const flex = style.display.includes("flex");
  const handles: SpacingHandle[] = [];
  for (const side of ["top", "right", "bottom", "left"] as const) {
    const amount = Number.parseFloat(style.getPropertyValue(`padding-${side}`));
    if (!flex && !amount) continue;
    const border = Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) * zoom;
    const depth = amount * zoom;
    const axis = side === "top" || side === "bottom" ? "y" : "x";
    const band = axis === "y"
      ? { x: rect.x, y: side === "top" ? rect.y + border : end(rect, "y") - depth - border, width: rect.width, height: depth }
      : { x: side === "left" ? rect.x + border : end(rect, "x") - depth - border, y: rect.y, width: depth, height: rect.height };
    handles.push({ side, axis, rect: band, value: `${Math.round(amount)}px` });
  }
  if (!flex || element.children.length < 2) return handles;
  const items: Rect[] = [];
  for (const child of element.children) {
    const position = getComputedStyle(child).position;
    if (position === "absolute" || position === "fixed") continue;
    const { left, top, width, height } = child.getBoundingClientRect();
    if (width && height) items.push({ x: left - origin.left, y: top - origin.top, width, height });
  }
  const gaps = flexGaps(items, style.flexDirection.startsWith("row") ? "x" : "y", style.flexWrap !== "nowrap");
  for (const gap of gaps) {
    const value = gap.axis === "x" ? style.columnGap : style.rowGap;
    handles.push({ ...gap, value: value === "normal" ? "0px" : value });
  }
  return handles;
}
