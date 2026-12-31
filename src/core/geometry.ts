import { createId } from "./ids.ts";
import { isContainerTag } from "./sanitizer.ts";
import { borderSides, SIDES, toPx } from "./tailwind.ts";
import { ancestorsOf, isLocked, subtreeIds, topMost } from "./tree.ts";
import type { CanvasDoc, LayerNode, LayerPatchOp, StyleInput } from "./types.ts";

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SnapGuide {
  /** A vertical line stands at an x position, a horizontal one at a y position. */
  readonly orientation: "horizontal" | "vertical";
  readonly kind: "edge" | "center";
  readonly position: number;
  /** The line runs from `start` to `end` on the other axis and touches every layer that lines up. */
  readonly start: number;
  readonly end: number;
}

export interface SnapSpacing {
  readonly side: (typeof SIDES)[number];
  /** Free space in px between the moving layer and its nearest neighbor on that side, or the artboard's edge. */
  readonly distance: number;
  readonly to: "layer" | "frame";
  /** Place of the neighbor in `siblingRects`, or null for the artboard. */
  readonly index: number | null;
  /** The measured line, for drawing. */
  readonly line: { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number };
}

export interface SnapResult {
  readonly x: number;
  readonly y: number;
  readonly guides: readonly SnapGuide[];
  readonly spacing: readonly SnapSpacing[];
}

type Axis = "x" | "y";
const SIZE = { x: "width", y: "height" } as const;
const OTHER = { x: "y", y: "x" } as const;
const EXACT = 0.01;
const round = (value: number) => Math.round(value * 100) / 100 || 0;
const start = (rect: Rect, axis: Axis) => rect[axis];
const end = (rect: Rect, axis: Axis) => rect[axis] + rect[SIZE[axis]];
const middle = (rect: Rect, axis: Axis) => rect[axis] + rect[SIZE[axis]] / 2;
const isRect = (rect: Rect | null | undefined): rect is Rect => Boolean(rect) && [rect!.x, rect!.y, rect!.width, rect!.height].every(Number.isFinite) && rect!.width >= 0 && rect!.height >= 0;

/** Every way two layers can line up on one axis: edges with edges, centers with centers. */
function pairs(moving: Rect, target: Rect, axis: Axis): { kind: SnapGuide["kind"]; from: number; to: number }[] {
  const edges = [start(target, axis), end(target, axis)];
  return [
    ...[start(moving, axis), end(moving, axis)].flatMap((from) => edges.map((to) => ({ kind: "edge" as const, from, to }))),
    { kind: "center", from: middle(moving, axis), to: middle(target, axis) },
  ];
}

function snapAxis(moving: Rect, targets: readonly Rect[], axis: Axis, threshold: number): number {
  let best: number | null = null;
  for (const target of targets) {
    for (const { from, to } of pairs(moving, target, axis)) {
      const delta = to - from;
      if (Math.abs(delta) <= threshold && (best === null || Math.abs(delta) < Math.abs(best) - 1e-9)) best = delta;
    }
  }
  return round(moving[axis] + (best ?? 0));
}

function guidesOn(moving: Rect, targets: readonly Rect[], axis: Axis): SnapGuide[] {
  const found = new Map<string, SnapGuide>();
  const across = OTHER[axis];
  for (const target of targets) {
    for (const { kind, from, to } of pairs(moving, target, axis)) {
      if (Math.abs(from - to) > EXACT) continue;
      const position = round(to);
      const key = `${kind} ${position}`;
      const known = found.get(key);
      found.set(key, {
        orientation: axis === "x" ? "vertical" : "horizontal", kind, position,
        start: round(Math.min(known?.start ?? Infinity, start(moving, across), start(target, across))), end: round(Math.max(known?.end ?? -Infinity, end(moving, across), end(target, across))),
      });
    }
  }
  return [...found.values()].sort((a, b) => a.position - b.position);
}

function spacingOn(moving: Rect, siblings: readonly (readonly [number, Rect])[], frame: Rect | null, side: SnapSpacing["side"]): SnapSpacing | null {
  const axis: Axis = side === "left" || side === "right" ? "x" : "y";
  const across = OTHER[axis];
  const before = side === "left" || side === "top";
  const gap = (rect: Rect) => (before ? start(moving, axis) - end(rect, axis) : start(rect, axis) - end(moving, axis));
  let near: readonly [number, Rect] | null = null;
  for (const item of siblings) {
    const faces = start(item[1], across) < end(moving, across) && start(moving, across) < end(item[1], across);
    if (faces && gap(item[1]) >= 0 && (!near || gap(item[1]) < gap(near[1]))) near = item;
  }
  const inner = frame && (before ? start(moving, axis) - start(frame, axis) : end(frame, axis) - end(moving, axis));
  const distance = near ? gap(near[1]) : inner;
  if (distance === null || distance < 0) return null;
  const at = near ? (Math.max(start(moving, across), start(near[1], across)) + Math.min(end(moving, across), end(near[1], across))) / 2 : middle(moving, across);
  const from = before ? start(moving, axis) - distance : end(moving, axis);
  const [a, b, c] = [round(from), round(from + distance), round(at)];
  return { side, distance: round(distance), to: near ? "layer" : "frame", index: near ? near[0] : null, line: axis === "x" ? { x1: a, y1: c, x2: b, y2: c } : { x1: c, y1: a, x2: c, y2: b } };
}

/**
 * Where a moving layer snaps, with the lines to draw and the distances to its neighbors. All rectangles share one
 * coordinate system. For a distance that feels the same at every zoom, pass `thresholdPx / zoom`.
 */
export function computeSnapGuides(movingRect: Rect, siblingRects: readonly Rect[], frameRect: Rect | null, thresholdPx: number): SnapResult {
  const { x, y } = movingRect;
  if (!isRect(movingRect)) return { x, y, guides: [], spacing: [] };
  const siblings = siblingRects.map((rect, i) => [i, rect] as const).filter(([, rect]) => isRect(rect));
  const frame = isRect(frameRect) ? frameRect : null;
  const targets = [...siblings.map(([, rect]) => rect), ...(frame ? [frame] : [])];
  const threshold = Number.isFinite(thresholdPx) ? Math.max(0, thresholdPx) : 0;
  const snapped: Rect = { ...movingRect, x: snapAxis(movingRect, targets, "x", threshold), y: snapAxis(movingRect, targets, "y", threshold) };
  return {
    x: snapped.x, y: snapped.y, guides: [...guidesOn(snapped, targets, "x"), ...guidesOn(snapped, targets, "y")],
    spacing: SIDES.map((side) => spacingOn(snapped, siblings, frame, side)).filter((item) => item !== null),
  };
}

export interface GeometryOptions {
  /**
   * Rectangles by layer ID in canvas coordinates, as measured on the screen. The document only knows the place of artboards
   * and of absolute layers with px values, so layers in the flow and layers sized by their text need this.
   */
  readonly measured?: Readonly<Record<string, Rect>>;
  /** Makes the ID of a new box. */
  readonly newId?: (prefix: string) => string;
}

/** The layer an absolute layer is placed in: the nearest one with a position, or the artboard. */
const holderOf = (doc: CanvasDoc, id: string): LayerNode | null => ancestorsOf(doc, id).find((node) => doc.frames[node.id] || /^(relative|absolute)$/.test(node.styles.position ?? "")) ?? null;

/** Positions count from inside the border. */
function innerCorner(doc: CanvasDoc, holder: LayerNode, options: GeometryOptions): { x: number; y: number } | null {
  const rect = layerRect(doc, holder.id, options);
  if (!rect) return null;
  const [top, , , left] = borderSides(holder.styles).map((side) => (/^(none|hidden)$/.test(side.style ?? "") ? 0 : toPx(side.width) ?? 0));
  return { x: rect.x + left!, y: rect.y + top! };
}

/** The rectangle of a layer or artboard in canvas coordinates, or null when only the screen knows it. */
export function layerRect(doc: CanvasDoc, id: string, options: GeometryOptions = {}): Rect | null {
  const frame = Object.hasOwn(doc.frames, id) ? doc.frames[id] : undefined;
  if (frame) return { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
  const measured = options.measured && Object.hasOwn(options.measured, id) ? options.measured[id] : undefined;
  if (isRect(measured)) return measured;
  const node = Object.hasOwn(doc.nodes, id) ? doc.nodes[id]! : null;
  if (node?.styles.position !== "absolute") return null;
  const [width, height, left, top] = ["width", "height", "left", "top"].map((name) => toPx(node.styles[name]));
  if (width == null || height == null || left == null || top == null) return null;
  const holder = holderOf(doc, id);
  const corner = holder && innerCorner(doc, holder, options);
  return corner && { x: corner.x + left, y: corner.y + top, width, height };
}

/** Known layers without those that are inside another one. Words such as `constructor` are no layers. */
const chosenIn = (doc: CanvasDoc, ids: readonly string[]) => topMost(doc, ids.filter((id) => Object.hasOwn(doc.nodes, id)));
const isFree = (doc: CanvasDoc, id: string) => Boolean(doc.frames[id]) || doc.nodes[id]!.styles.position === "absolute";

/** Styles that shift an absolute layer or an artboard on one axis. Null when its present place is unknown. */
function shift(doc: CanvasDoc, id: string, axis: Axis, delta: number, rect: Rect, options: GeometryOptions): StyleInput | null {
  const [near, far] = axis === "x" ? (["left", "right"] as const) : (["top", "bottom"] as const);
  if (doc.frames[id]) return { [near]: `${round(rect[axis] + delta)}px` };
  const styles = doc.nodes[id]!.styles;
  const from = toPx(styles[near]);
  const opposite = toPx(styles[far]);
  if (opposite !== null && (from === null || toPx(styles[SIZE[axis]]) === null)) return { ...(from === null ? {} : { [near]: `${round(from + delta)}px` }), [far]: `${round(opposite - delta)}px` };
  const holder = holderOf(doc, id);
  const corner = from === null && holder ? innerCorner(doc, holder, options) : null;
  const place = from ?? (corner && rect[axis] - corner[axis]);
  return place === null ? null : { [near]: `${round(place + delta)}px`, ...(styles[far] === undefined ? {} : { [far]: null }) };
}

const union = (rects: readonly Rect[]): Rect => {
  const [x, y] = [Math.min(...rects.map((rect) => rect.x)), Math.min(...rects.map((rect) => rect.y))];
  return { x, y, width: Math.max(...rects.map((rect) => end(rect, "x"))) - x, height: Math.max(...rects.map((rect) => end(rect, "y"))) - y };
};

export type AlignMode = "left" | "center-x" | "right" | "top" | "center-y" | "bottom" | "distribute-h" | "distribute-v";

/**
 * Patches that line layers up. One layer lines up with the box it is placed in, several with their common bounds. The two
 * distribute modes keep the outer layers and make the gaps between all of them equal, so they need three.
 * Locked layers and layers in the flow stay where they are. They still count for the common bounds.
 */
export function alignLayerPatches(doc: CanvasDoc, nodeIds: readonly string[], mode: AlignMode, options: GeometryOptions = {}): LayerPatchOp[] {
  const axis: Axis = mode === "left" || mode === "center-x" || mode === "right" || mode === "distribute-h" ? "x" : "y";
  const known = chosenIn(doc, nodeIds).flatMap((id) => {
    const rect = layerRect(doc, id, options);
    return rect ? [{ id, rect, movable: isFree(doc, id) && !isLocked(doc, id) }] : [];
  });
  const movable = known.filter((item) => item.movable);
  const patch = (id: string, rect: Rect, to: number): LayerPatchOp[] => {
    const delta = to - rect[axis];
    const styles = Math.abs(delta) < EXACT ? null : shift(doc, id, axis, delta, rect, options);
    return styles ? [{ op: "update_style", nodeId: id, styles }] : [];
  };
  if (mode === "distribute-h" || mode === "distribute-v") {
    if (movable.length < 3) return [];
    const sorted = [...movable].sort((a, b) => middle(a.rect, axis) - middle(b.rect, axis) || a.rect[axis] - b.rect[axis]);
    const bounds = union(sorted.map((item) => item.rect));
    const gap = (bounds[SIZE[axis]] - sorted.reduce((sum, item) => sum + item.rect[SIZE[axis]], 0)) / (sorted.length - 1);
    let at = bounds[axis];
    return sorted.flatMap(({ id, rect }) => {
      const to = at;
      at += rect[SIZE[axis]] + gap;
      return patch(id, rect, to);
    });
  }
  let bounds: Rect | null = known.length > 1 ? union(known.map((item) => item.rect)) : null;
  if (known.length === 1 && !doc.frames[known[0]!.id]) {
    const holder = holderOf(doc, known[0]!.id);
    bounds = holder && layerRect(doc, holder.id, options);
  }
  if (!bounds) return [];
  const area = bounds;
  return movable.flatMap(({ id, rect }) => {
    if (mode === "left" || mode === "top") return patch(id, rect, start(area, axis));
    if (mode === "right" || mode === "bottom") return patch(id, rect, end(area, axis) - rect[SIZE[axis]]);
    return patch(id, rect, middle(area, axis) - rect[SIZE[axis]] / 2);
  });
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[half]! : ((sorted[half - 1] ?? 0) + (sorted[half] ?? 0)) / 2;
}

/** The gap of a parent that already lays its layers out in this direction. */
function parentGap({ styles }: LayerNode, direction: "row" | "column"): number {
  const flows = /flex/.test(styles.display ?? "") && (styles["flex-direction"] ?? "row").startsWith(direction);
  return flows ? toPx(styles[direction === "row" ? "column-gap" : "row-gap"] ?? styles.gap) ?? 0 : 0;
}

/** How the layers already line up across the direction of the new box. */
function crossAlign(rects: readonly Rect[], axis: Axis): string {
  const same = (read: (rect: Rect, axis: Axis) => number) => rects.every((rect) => Math.abs(read(rect, axis) - read(rects[0]!, axis)) <= 1);
  return same(start) ? "flex-start" : same(middle) ? "center" : same(end) ? "flex-end" : "flex-start";
}

/** An absolute layer that joins a flow. It stays positioned while absolute layers inside it count from it. */
function joinFlow(doc: CanvasDoc, id: string): LayerPatchOp[] {
  if (doc.nodes[id]!.styles.position !== "absolute") return [];
  const holds = subtreeIds(doc.nodes, id).some((inner) => inner !== id && doc.nodes[inner]!.styles.position === "absolute" && holderOf(doc, inner)?.id === id);
  return [{ op: "update_style", nodeId: id, styles: { position: holds ? "relative" : null, left: null, top: null, right: null, bottom: null, "flex-shrink": "0" } }];
}

/** The space between a box and what stands in it, as padding. */
function paddingAround(doc: CanvasDoc, id: string, outer: Rect, content: Rect): StyleInput {
  const [top, right, bottom, left] = borderSides(doc.nodes[id]!.styles).map((side) => toPx(side.width) ?? 0);
  const space = [content.y - outer.y - top!, end(outer, "x") - end(content, "x") - right!, end(outer, "y") - end(content, "y") - bottom!, content.x - outer.x - left!];
  return Object.fromEntries(SIDES.map((side, i) => [`padding-${side}`, `${Math.max(0, round(space[i]!))}px`]));
}

/**
 * Patches that put layers with one parent into a flex box, in the order they stand and with the median of their gaps. An empty
 * box behind all others becomes that flex box. Otherwise the first patch inserts one and holds its ID. Returns no patches for
 * artboards, for layers of different parents, and for absolute layers whose size is unknown.
 */
export function wrapInAutoLayoutPatches(doc: CanvasDoc, nodeIds: readonly string[], direction: "row" | "column", options: GeometryOptions = {}): LayerPatchOp[] {
  const chosen = chosenIn(doc, nodeIds).filter((id) => !isLocked(doc, id));
  const parent = chosen.length > 0 ? doc.nodes[doc.nodes[chosen[0]!]!.parentId ?? ""] : undefined;
  if (!parent || !isContainerTag(parent.tag) || chosen.some((id) => doc.nodes[id]!.parentId !== parent.id)) return [];
  const ids = [...chosen].sort((a, b) => parent.children.indexOf(a) - parent.children.indexOf(b));
  const axis: Axis = direction === "row" ? "x" : "y";
  const across = OTHER[axis];
  const rects = new Map(ids.flatMap((id) => { const rect = layerRect(doc, id, options); return rect ? [[id, rect] as const] : []; }));
  const measured = rects.size === ids.length;
  const free = ids.every((id) => isFree(doc, id));
  if (free && !measured) return [];

  const back = measured && free && ids.length > 1 && isBackdrop(doc, ids, rects) ? ids[0]! : null;
  const items = (back ? ids.slice(1) : ids).sort((a, b) => (measured ? start(rects.get(a)!, axis) - start(rects.get(b)!, axis) : 0));
  const boxes = measured ? items.map((id) => rects.get(id)!) : [];
  const gaps = boxes.slice(1).map((rect, i) => start(rect, axis) - end(boxes[i]!, axis));
  const gap = `${measured ? Math.max(0, Math.round(median(gaps))) : parentGap(parent, direction)}px`;
  const fills = (all: readonly Rect[], on: Axis) => all.every((rect) => Math.abs(start(rect, on) - start(all[0]!, on)) <= 1 && Math.abs(end(rect, on) - end(all[0]!, on)) <= 1);
  const flex: StyleInput = { display: "flex", "flex-direction": direction, gap, "align-items": measured && (free || !fills(boxes, across)) ? crossAlign(boxes, across) : measured || direction === "column" ? "stretch" : "center" };
  const margins = axis === "x" ? (["margin-left", "margin-right"] as const) : (["margin-top", "margin-bottom"] as const);
  // The measured gap already holds the margins between the layers.
  const inside = (parentId: string) => items.flatMap((nodeId, index): LayerPatchOp[] => {
    const doubled = margins.filter((name, i) => measured && doc.nodes[nodeId]!.styles[name] !== undefined && (i === 0 ? index > 0 : index < items.length - 1));
    return [
      { op: "move", nodeId, parentId, index }, ...joinFlow(doc, nodeId),
      ...(doubled.length > 0 ? [{ op: "update_style", nodeId, styles: Object.fromEntries(doubled.map((name) => [name, null])) } as const] : []),
    ];
  });

  if (back) {
    return [{ op: "update_style", nodeId: back, styles: { ...flex, ...paddingAround(doc, back, rects.get(back)!, union(boxes)) } }, ...inside(back)];
  }
  const id = (options.newId ?? createId)("n");
  const places = ids.map((item) => parent.children.indexOf(item));
  let place: StyleInput = {};
  if (free) {
    const holder = holderOf(doc, ids[0]!);
    const corner = holder && innerCorner(doc, holder, options);
    if (!corner) return [];
    const area = union(boxes);
    place = { position: "absolute", left: `${round(area.x - corner.x)}px`, top: `${round(area.y - corner.y)}px`, width: "max-content" };
  }
  return [
    { op: "insert", parentId: parent.id, index: free ? Math.max(...places) + 1 : Math.min(...places), node: { id, tag: "div", name: direction === "row" ? "Row" : "Stack", styles: { ...place, ...flex, padding: "0px" } } },
    ...inside(id),
  ];
}

/** Whether the first layer is an empty box with all others inside it. */
function isBackdrop(doc: CanvasDoc, ids: readonly string[], rects: ReadonlyMap<string, Rect>): boolean {
  const node = doc.nodes[ids[0]!]!;
  const outer = rects.get(node.id)!;
  const inner = union(ids.slice(1).map((id) => rects.get(id)!));
  return isContainerTag(node.tag) && node.children.length === 0 && !node.text?.trim() && (["x", "y"] as const).every((axis) => start(outer, axis) <= start(inner, axis) && end(outer, axis) >= end(inner, axis));
}
