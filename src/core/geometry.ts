import { createId } from "./ids.ts";
import { isContainerTag } from "./sanitizer.ts";
import { borderSides, SIDES, toPx } from "./tailwind.ts";
import { ancestorsOf, isLocked, subtreeIds, topMost } from "./tree.ts";
import type { CanvasDoc, LayerNode, LayerPatchOp, StyleInput, StyleMap } from "./types.ts";

import { type Axis, type Rect, end, middle, OTHER, SIZE, start, union, alignShifts, spreadShifts } from "./rects.ts";
export type { Rect } from "./rects.ts";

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

const EXACT = 0.01;
const round = (value: number) => Math.round(value * 100) / 100 || 0;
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
  return moving[axis] + (best ?? 0);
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
    if (faces && gap(item[1]) > -EXACT && (!near || gap(item[1]) < gap(near[1]))) near = item;
  }
  const inner = frame && (before ? start(moving, axis) - start(frame, axis) : end(frame, axis) - end(moving, axis));
  const space = near ? gap(near[1]) : inner;
  if (space === null || space <= -EXACT) return null;
  const distance = Math.max(0, space);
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
    x: round(snapped.x), y: round(snapped.y), guides: [...guidesOn(snapped, targets, "x"), ...guidesOn(snapped, targets, "y")],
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

const isNone = (value: string | undefined) => value === undefined || value === "none";
/** Properties that draw a layer somewhere else than its place says. */
const MOVED = ["transform", "translate", "rotate", "scale"] as const;
const isMoved = (styles: StyleMap) => MOVED.some((name) => !isNone(styles[name]));
/** Whether absolute layers inside count from this one. Besides a position, some effects do that too. */
const holds = ({ styles }: LayerNode) => /^(relative|absolute)$/.test(styles.position ?? "") || isMoved(styles) || ["perspective", "filter", "backdrop-filter"].some((name) => !isNone(styles[name]));

/** The layer an absolute layer is placed in: the nearest one with a position, or the artboard. */
const holderOf = (doc: CanvasDoc, id: string): LayerNode | null =>
  ancestorsOf(doc, id).find((node) => doc.frames[node.id] || holds(node)) ?? null;

const NAMED_WIDTHS: StyleMap = { thin: "1px", medium: "3px", thick: "5px" };

/** Border widths in px in the order top, right, bottom, left, or null when one of them is not in px. */
function borderWidths(styles: StyleMap): number[] | null {
  const widths = borderSides(styles).map(({ width, style }) => (width === undefined || /^(none|hidden)$/i.test(style ?? "") ? 0 : toPx(NAMED_WIDTHS[width] ?? width)));
  return widths.every((width) => width !== null) ? widths : null;
}

/** The area positions count from, which lies inside the border. */
function innerArea(doc: CanvasDoc, holder: LayerNode, options: GeometryOptions): Rect | null {
  const rect = layerRect(doc, holder.id, options);
  const borders = borderWidths(holder.styles);
  if (!rect || !borders || isMoved(holder.styles)) return null;
  const [top, right, bottom, left] = borders as [number, number, number, number];
  return { x: rect.x + left, y: rect.y + top, width: rect.width - left - right, height: rect.height - top - bottom };
}

/** A size in px within its limits, or null when a part of it is not in px. */
function pxSize(styles: StyleMap, name: "width" | "height"): number | null {
  const [size, least, most] = [toPx(styles[name]), toPx(styles[`min-${name}`] ?? "0"), isNone(styles[`max-${name}`]) ? Infinity : toPx(styles[`max-${name}`])];
  return size === null || least === null || most === null ? null : Math.max(least, Math.min(most, size));
}

/** The rectangle of a layer or artboard in canvas coordinates, or null when only the screen knows it. */
export function layerRect(doc: CanvasDoc, id: string, options: GeometryOptions = {}): Rect | null {
  const frame = Object.hasOwn(doc.frames, id) ? doc.frames[id] : undefined;
  if (frame) return { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
  const measured = options.measured && Object.hasOwn(options.measured, id) ? options.measured[id] : undefined;
  if (isRect(measured)) return measured;
  const styles = Object.hasOwn(doc.nodes, id) ? doc.nodes[id]!.styles : null;
  if (styles?.position !== "absolute" || isMoved(styles) || styles["box-sizing"] === "content-box") return null;
  const [width, height] = [pxSize(styles, "width"), pxSize(styles, "height")];
  const [left, top, aside, above] = [toPx(styles.left), toPx(styles.top), toPx(styles["margin-left"] ?? "0"), toPx(styles["margin-top"] ?? "0")];
  if (width === null || height === null || left === null || top === null || aside === null || above === null) return null;
  const holder = holderOf(doc, id);
  const area = holder && innerArea(doc, holder, options);
  return area && { x: area.x + left + aside, y: area.y + top + above, width, height };
}

/** Known layers without those that are inside another one. Words such as `constructor` are no layers. */
const chosenIn = (doc: CanvasDoc, ids: readonly string[]) => topMost(doc, ids.filter((id) => Object.hasOwn(doc.nodes, id)));
const isFree = (doc: CanvasDoc, id: string) => Boolean(doc.frames[id]) || doc.nodes[id]!.styles.position === "absolute";

/** A position moved by px. Positions in other units keep their unit: `50%` becomes `calc(50% + 8px)`. */
function moveBy(value: string, delta: number): string {
  const px = toPx(value);
  if (px !== null) return `${round(px + delta)}px`;
  const before = /^calc\(([^()]+) ([+-]) ([\d.]+)px\)$/.exec(value);
  const sum = round((before ? Number(`${before[2]}${before[3]}`) : 0) + delta);
  const base = before ? before[1]! : value;
  return sum === 0 ? base : `calc(${base} ${sum < 0 ? "-" : "+"} ${Math.abs(sum)}px)`;
}

/** Styles that shift an absolute layer or an artboard on one axis. Null when its present place cannot be told. */
function shift(doc: CanvasDoc, id: string, axis: Axis, delta: number, rect: Rect, options: GeometryOptions): StyleInput | null {
  const [near, far] = axis === "x" ? (["left", "right"] as const) : (["top", "bottom"] as const);
  if (doc.frames[id]) return { [near]: `${round(rect[axis] + delta)}px` };
  const styles = doc.nodes[id]!.styles;
  const from = isAuto(styles[near]) ? null : styles[near]!;
  const opposite = isAuto(styles[far]) ? null : styles[far]!;
  // A layer that is held on both sides is stretched without a size and centered by automatic margins, so both sides move.
  const spans = opposite !== null && (isAuto(styles[SIZE[axis]]) || [near, far].some((side) => styles[`margin-${side}`] === "auto"));
  if (from !== null) return { [near]: moveBy(from, delta), ...(spans ? { [far]: moveBy(opposite, -delta) } : {}) };
  if (opposite !== null) return { [far]: moveBy(opposite, -delta) };
  const holder = holderOf(doc, id);
  const area = holder && innerArea(doc, holder, options);
  const margin = toPx(styles[`margin-${near}`] ?? "0");
  return area && margin !== null && !isMoved(styles) ? { [near]: `${round(rect[axis] - area[axis] - margin + delta)}px` } : null;
}

const isAuto = (value: string | undefined) => value === undefined || value === "auto";

export type AlignMode = "left" | "center-x" | "right" | "top" | "center-y" | "bottom" | "distribute-h" | "distribute-v";

/**
 * Patches that line layers up. One layer lines up with the box it is placed in, several with their common bounds. The two
 * distribute modes keep the outer layers and make the gaps between all of them equal, so they need three.
 * Locked layers, layers in the flow and layers in a turned or scaled box stay where they are, but count for the common bounds.
 */
export function alignLayerPatches(doc: CanvasDoc, nodeIds: readonly string[], mode: AlignMode, options: GeometryOptions = {}): LayerPatchOp[] {
  const axis: Axis = mode === "left" || mode === "center-x" || mode === "right" || mode === "distribute-h" ? "x" : "y";
  const known = chosenIn(doc, nodeIds).flatMap((id) => {
    const rect = layerRect(doc, id, options);
    return rect ? [{ id, rect, movable: isFree(doc, id) && !isLocked(doc, id) && isUpright(doc, id) }] : [];
  });
  const movable = known.filter((item) => item.movable);
  let bounds: Rect | null = known.length > 1 ? union(known.map((item) => item.rect)) : null;
  if (known.length === 1 && !doc.frames[known[0]!.id]) {
    const holder = holderOf(doc, known[0]!.id);
    bounds = holder && layerRect(doc, holder.id, options);
  }
  if (!bounds) return [];
  const shifts = mode === "distribute-h" || mode === "distribute-v"
    ? spreadShifts(movable, axis, "bounds")
    : alignShifts(movable, mode === "center-x" ? "center" : mode === "center-y" ? "middle" : mode, bounds);
  const measured = new Map(movable.map(({ id, rect }) => [id, rect]));
  return shifts.flatMap(({ id, by }): LayerPatchOp[] => {
    const styles = Math.abs(by) < EXACT ? null : shift(doc, id, axis, by, measured.get(id)!, options);
    return styles ? [{ op: "update_style", nodeId: id, styles }] : [];
  });
}

/** Patches that move artboards and absolute layers by these distances in px. Layers whose place cannot be told are left out. */
export function moveLayerPatches(doc: CanvasDoc, moves: readonly { readonly id: string; readonly x: number; readonly y: number }[], options: GeometryOptions = {}): LayerPatchOp[] {
  return moves.flatMap(({ id, x, y }): LayerPatchOp[] => {
    const rect = layerRect(doc, id, options);
    if (!rect || !isFree(doc, id)) return [];
    const styles = Object.assign({}, ...([["x", x], ["y", y]] as const).map(([axis, by]) => (Math.abs(by) < EXACT ? {} : shift(doc, id, axis, by, rect, options) ?? {}))) as StyleInput;
    return Object.keys(styles).length > 0 ? [{ op: "update_style", nodeId: id, styles }] : [];
  });
}
/** Whether a layer can be moved on this axis by changing its styles. A layer that stands where a transform puts it cannot, without a place in px. */
export function canMove(doc: CanvasDoc, id: string, axis: Axis, options: GeometryOptions = {}): boolean {
  const rect = layerRect(doc, id, options);
  return rect !== null && isFree(doc, id) && shift(doc, id, axis, 1, rect, options) !== null;
}
/** The box that a layer on its own lines up with, or null when its place cannot be told. */
export function areaAround(doc: CanvasDoc, id: string, options: GeometryOptions = {}): Rect | null {
  const holder = Object.hasOwn(doc.nodes, id) ? holderOf(doc, id) : null;
  return holder && layerRect(doc, holder.id, options);
}
/** Artboards and absolute layers have a place of their own. Everything else follows the layout of its parent. */
export const hasOwnPlace = (doc: CanvasDoc, id: string): boolean => Object.hasOwn(doc.nodes, id) && isFree(doc, id);

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[half]! : ((sorted[half - 1] ?? 0) + (sorted[half] ?? 0)) / 2;
}

/** The gap of a parent that already lays its layers out in this direction. */
const parentGap = (parent: LayerNode, direction: "row" | "column") => (layoutOf(parent) === direction ? toPx(parent.styles[direction === "row" ? "column-gap" : "row-gap"] ?? parent.styles.gap) ?? 0 : 0);

/** How the layers already line up across the direction of the new box. */
function crossAlign(rects: readonly Rect[], axis: Axis): string {
  const same = (read: (rect: Rect, axis: Axis) => number) => rects.every((rect) => Math.abs(read(rect, axis) - read(rects[0]!, axis)) <= 1);
  return same(start) ? "flex-start" : same(middle) ? "center" : same(end) ? "flex-end" : "flex-start";
}

/** Whether a transform only moves its layer, so that a measured place already holds all of it. */
const onlyShifts = (styles: StyleMap) => MOVED.every((name) => isNone(styles[name]) || name === "translate" || (name === "scale" && /^1( 1)*$/.test(styles[name]!)) || (name === "rotate" && /^0(deg)?$/.test(styles[name]!)) || (name === "transform" && /^(translate(X|Y|Z|3d)?\([^()]*\) ?)+$/i.test(styles[name]!)));
/** Inside a turned or scaled box, distances on the canvas are not the distances of its layers. */
export const isUpright = (doc: CanvasDoc, id: string) => ancestorsOf(doc, id).every((node) => onlyShifts(node.styles));

const inPx = (rect: Rect, axis: Axis): StyleInput => ({ [SIZE[axis]]: `${round(rect[SIZE[axis]])}px` });

/** A position or margin in px. Percentages count from the box around the layer. */
const resolvePx = (value: string | undefined, whole: number) => (isAuto(value) ? 0 : /^-?[\d.]+%$/.test(value!) ? (Number.parseFloat(value!) / 100) * whole : toPx(value));

/** The size of an absolute layer for the flow. A size that came from the box around it is written down as measured. */
function sizeOfFree(styles: StyleMap, axis: Axis, rect: Rect, area: Rect | null): StyleInput {
  const name = SIZE[axis];
  const [near, far] = axis === "x" ? ["left", "right"] : ["top", "bottom"];
  const limits = [`min-${name}`, `max-${name}`].filter((limit) => /%/.test(styles[limit] ?? ""));
  let fixed = /%/.test(styles[name] ?? "") || limits.length > 0;
  if (isAuto(styles[name])) {
    fixed ||= !isAuto(styles[near!]) && !isAuto(styles[far!]);
    // Text takes the room that is left and then breaks into lines. A layer as wide as that room would grow without it.
    const taken = [near!, far!, `margin-${near}`, `margin-${far}`].map((side) => resolvePx(styles[side], area?.[name] ?? 0));
    if (axis === "x") fixed ||= !area || taken.includes(null) || rect.width >= area.width - taken.reduce<number>((sum, amount) => sum + amount!, 0) - 1;
  }
  return fixed ? { ...inPx(rect, axis), ...Object.fromEntries(limits.map((limit) => [limit, null])) } : {};
}

type Layout = "row" | "column" | "grid" | "block";
function layoutOf({ styles }: LayerNode): Layout {
  if (/flex/.test(styles.display ?? "")) return (styles["flex-direction"] ?? "row").startsWith("column") ? "column" : "row";
  return /grid/.test(styles.display ?? "") ? "grid" : "block";
}

/** The share of free space that a layer takes in a flex box. */
function growth(styles: StyleMap): number {
  const share = styles["flex-grow"] ?? (/^(none|initial)$/.test(styles.flex ?? "none") ? "0" : styles.flex === "auto" ? "1" : styles.flex!.split(/\s+/)[0]!);
  return Number.isNaN(Number(share)) ? 1 : Number(share);
}

/** Whether a flex box sizes this layer by its flex values and not by its content. */
const isShared = (styles: StyleMap) => growth(styles) > 0 || !/^(auto|content)$/.test(styles["flex-basis"] ?? /^\S+ \S+ (.+)$/.exec(styles.flex ?? "")?.[1] ?? "auto");
const stretches = (value: string | undefined) => /^(stretch|normal)$/.test(value ?? "stretch");

const cleared = (styles: StyleMap, names: readonly string[]): StyleInput => Object.fromEntries(names.filter((name) => styles[name] !== undefined).map((name) => [name, null]));
const GRID_PLACE = ["grid-column", "grid-column-start", "grid-column-end", "grid-row", "grid-row-start", "grid-row-end"];

/** The size of a layer in the flow for its new box. Sizes that its old parent gave it are written down as measured. */
function sizeInFlow(styles: StyleMap, rect: Rect, parent: LayerNode, direction: "row" | "column", stretched: boolean): StyleInput {
  const layout = layoutOf(parent);
  const axis: Axis = direction === "row" ? "x" : "y";
  const amount = `${round(rect[SIZE[axis]])}px`;
  const boxFills = layout === "block" || (layout === "column" && stretches(parent.styles["align-items"]));
  let sizes: StyleInput = { ...(/%/.test(styles.width ?? "") && !boxFills ? inPx(rect, "x") : {}), ...(/%/.test(styles.height ?? "") ? inPx(rect, "y") : {}) };
  if (layout === "grid") sizes = { ...sizes, ...(isAuto(styles[SIZE[axis]]) ? inPx(rect, axis) : {}), ...(!stretched && isAuto(styles[SIZE[OTHER[axis]]]) ? inPx(rect, OTHER[axis]) : {}), ...cleared(styles, GRID_PLACE), "flex-shrink": "0" };
  else if (layout === direction) {
    if (/%/.test(styles["flex-basis"] ?? "")) sizes = { ...sizes, "flex-basis": amount };
    if (/ (?!0%)[\d.]+%$/.test(styles.flex ?? "")) sizes = { ...sizes, flex: styles.flex!.replace(/[\d.]+%$/, amount) };
  } else if (layout !== "block" && isShared(styles)) sizes = { ...sizes, ...inPx(rect, layout === "row" ? "x" : "y"), ...cleared(styles, ["flex", "flex-grow", "flex-basis"]) };
  const resized = "width" in sizes || "height" in sizes;
  return resized && styles["box-sizing"] === "content-box" ? { ...sizes, ...inPx(rect, "x"), ...inPx(rect, "y"), "box-sizing": null } : sizes;
}

interface Track {
  /** The grid line it starts at, if it names one. */
  readonly line: number | null;
  readonly span: number;
  readonly whole: boolean;
}

/** Reads `2 / 4`, `span 2 / span 2`, `1 / -1` and the longhands of one grid axis. */
function readTrack(styles: StyleMap, name: "grid-column" | "grid-row"): Track {
  const [first, second] = (styles[name] ?? "").split("/").map((part) => part.trim());
  const from = styles[`${name}-start`] ?? first ?? "";
  const to = styles[`${name}-end`] ?? second ?? "";
  const [line, end] = [from, to].map((text) => (/^-?\d+$/.test(text) ? Number(text) : null));
  const span = Number(/^span (\d+)$/.exec(from)?.[1] ?? /^span (\d+)$/.exec(to)?.[1] ?? 1);
  if (line != null && end != null && line > 0 === end > 0) return { line: Math.min(line, end), span: Math.max(1, Math.abs(end - line)), whole: false };
  return { line: line ?? (end != null && end > span ? end - span : null), span, whole: line === 1 && end === -1 };
}

/** The place in the grid that covers all these layers on one axis. */
function gridPlace(items: readonly LayerNode[], rects: readonly Rect[], on: Axis): StyleInput {
  const name = on === "x" ? "grid-column" : "grid-row";
  const tracks = items.map(({ styles }, i) => ({ ...readTrack(styles, name), at: Math.round(rects[i]![on]) }));
  if (tracks.some((track) => track.whole)) return { [name]: "1 / -1" };
  const lines = tracks.map((track) => track.line);
  // Layers that share a part of the axis share tracks, so only the widest of them counts.
  const groups: { until: number; span: number }[] = [];
  for (const i of rects.map((_, index) => index).sort((a, b) => start(rects[a]!, on) - start(rects[b]!, on))) {
    const last = groups.at(-1);
    if (last && start(rects[i]!, on) < last.until - 1) Object.assign(last, { until: Math.max(last.until, end(rects[i]!, on)), span: Math.max(last.span, tracks[i]!.span) });
    else groups.push({ until: end(rects[i]!, on), span: tracks[i]!.span });
  }
  const first = tracks.reduce((a, b) => (b.at < a.at ? b : a)).line;
  const named = lines.every((line) => line !== null);
  const total = named ? Math.max(...tracks.map(({ line, span }) => line! + span)) - Math.min(...(lines as number[])) : groups.reduce((sum, { span }) => sum + span, 0);
  return first !== null ? { [name]: `${first} / span ${total}` } : total > 1 ? { [name]: `span ${total} / span ${total}` } : {};
}

/** What the new box needs so that it takes exactly the room its layers had in the old parent. */
function boxInFlow(items: readonly LayerNode[], rects: readonly Rect[], parent: LayerNode, direction: "row" | "column"): StyleInput {
  const layout = layoutOf(parent);
  const axis: Axis = direction === "row" ? "x" : "y";
  const measured = rects.length === items.length;
  if (layout === "grid") return measured ? { ...gridPlace(items, rects, "x"), ...gridPlace(items, rects, "y") } : {};
  if (layout !== direction) return {};
  const [near, far] = axis === "x" ? ["margin-left", "margin-right"] : ["margin-top", "margin-bottom"];
  const [before, after] = [items[0]!.styles[near!], items.at(-1)!.styles[far!]];
  const pushed: StyleInput = { ...(before === "auto" ? { [near!]: "auto" } : {}), ...(after === "auto" ? { [far!]: "auto" } : {}) };
  if (!items.some(({ styles }) => isShared(styles))) return pushed;
  const shares = items.reduce((sum, { styles }) => sum + growth(styles), 0);
  if (!measured) return shares > 0 ? { flex: String(shares) } : {};
  return { ...pushed, [SIZE[axis]]: `${round(union(rects)[SIZE[axis]] + (toPx(before) ?? 0) + (toPx(after) ?? 0))}px`, "flex-shrink": "0" };
}

/** A layer that enters the new box. An absolute one joins the flow, but stays positioned while absolute layers count from it. */
function joinFlow(doc: CanvasDoc, id: string, rect: Rect | undefined, direction: "row" | "column", stretched: boolean, options: GeometryOptions): LayerPatchOp[] {
  const { styles, parentId } = doc.nodes[id]!;
  if (styles.position !== "absolute") {
    const sizes = rect ? sizeInFlow(styles, rect, doc.nodes[parentId!]!, direction, stretched) : {};
    return Object.keys(sizes).length > 0 ? [{ op: "update_style", nodeId: id, styles: sizes }] : [];
  }
  const holder = holderOf(doc, id);
  const area = holder && innerArea(doc, holder, options);
  const whole = styles["box-sizing"] === "content-box";
  const sizes = !rect ? {} : whole ? { ...inPx(rect, "x"), ...inPx(rect, "y"), "box-sizing": null } : { ...sizeOfFree(styles, "x", rect, area), ...sizeOfFree(styles, "y", rect, area) };
  const needed = subtreeIds(doc.nodes, id).some((inner) => inner !== id && doc.nodes[inner]!.styles.position === "absolute" && holderOf(doc, inner)?.id === id);
  const gone = cleared(styles, [...SIDES, ...SIDES.map((side) => `margin-${side}`), "translate", "transform"]);
  return [{ op: "update_style", nodeId: id, styles: { position: needed ? "relative" : null, ...gone, ...sizes, "flex-shrink": "0" } }];
}

/** The space between a box and what stands in it, as padding. */
function paddingAround(doc: CanvasDoc, id: string, outer: Rect, content: Rect): StyleInput {
  const [top, right, bottom, left] = borderWidths(doc.nodes[id]!.styles) ?? [0, 0, 0, 0];
  const space = [content.y - outer.y - top!, end(outer, "x") - end(content, "x") - right!, end(outer, "y") - end(content, "y") - bottom!, content.x - outer.x - left!];
  return Object.fromEntries(SIDES.map((side, i) => [`padding-${side}`, `${Math.max(0, round(space[i]!))}px`]));
}

/** The new flex box as its layers stand now. Without rectangles it takes what the parent says. */
function flexStyles(parent: LayerNode, boxes: readonly Rect[], direction: "row" | "column", free: boolean): { styles: StyleInput; fills: boolean } {
  const [axis, across] = direction === "row" ? (["x", "y"] as const) : (["y", "x"] as const);
  const layout = layoutOf(parent);
  const gaps = boxes.slice(1).map((rect, i) => start(rect, axis) - end(boxes[i]!, axis));
  const gap = boxes.length > 0 ? Math.max(0, Math.round(median(gaps))) : parentGap(parent, direction);
  // Layers that their parent stretches keep being stretched. Those with a size of their own ignore it.
  const parentFills = layout === "block" ? across === "x" : stretches(parent.styles["align-items"]);
  const near = (a: number, b: number) => Math.abs(a - b) <= 1;
  const fills = !free && parentFills && boxes.every((rect) => near(start(rect, across), start(boxes[0]!, across)) && (layout !== "grid" || near(end(rect, across), end(boxes[0]!, across))));
  const align = boxes.length === 0 ? (direction === "column" ? "stretch" : "center") : fills ? "stretch" : crossAlign(boxes, across);
  return { styles: { display: "flex", "flex-direction": direction, gap: `${gap}px`, "align-items": align }, fills };
}

/** Clears the margins between layers, which the measured gap already holds, and automatic ones, which the new box takes over. */
function innerMargins(styles: StyleMap, axis: Axis, first: boolean, last: boolean): StyleInput {
  const [near, far] = axis === "x" ? ["margin-left", "margin-right"] : ["margin-top", "margin-bottom"];
  return { ...(!first || styles[near!] === "auto" ? cleared(styles, [near!]) : {}), ...(!last || styles[far!] === "auto" ? cleared(styles, [far!]) : {}) };
}

/**
 * Patches that put layers with one parent into a flex box, in the order they stand and with the median of their gaps. An empty
 * box behind all others becomes that flex box. Otherwise the first patch inserts one and holds its ID. Returns no patches for
 * artboards, for layers of different parents, for absolute layers that are turned, scaled or of unknown size, and for named grid areas.
 */
export function wrapInAutoLayoutPatches(doc: CanvasDoc, nodeIds: readonly string[], direction: "row" | "column", options: GeometryOptions = {}): LayerPatchOp[] {
  const chosen = chosenIn(doc, nodeIds).filter((id) => !isLocked(doc, id));
  const parent = chosen.length > 0 ? doc.nodes[doc.nodes[chosen[0]!]!.parentId ?? ""] : undefined;
  if (!parent || !isContainerTag(parent.tag) || chosen.some((id) => doc.nodes[id]!.parentId !== parent.id)) return [];
  const ids = [...chosen].sort((a, b) => parent.children.indexOf(a) - parent.children.indexOf(b));
  const axis: Axis = direction === "row" ? "x" : "y";
  const rects = new Map(ids.flatMap((id) => { const rect = layerRect(doc, id, options); return rect ? [[id, rect] as const] : []; }));
  const measured = rects.size === ids.length;
  const free = ids.every((id) => isFree(doc, id));
  if (ids.some((id) => doc.nodes[id]!.styles["grid-area"] !== undefined) && layoutOf(parent) === "grid") return [];
  if (free && (!measured || !ids.every((id) => onlyShifts(doc.nodes[id]!.styles) && isUpright(doc, id)))) return [];

  const back = measured && free && ids.length > 1 && isBackdrop(doc, ids, rects) ? ids[0]! : null;
  const items = (back ? ids.slice(1) : ids).sort((a, b) => (measured ? start(rects.get(a)!, axis) - start(rects.get(b)!, axis) : 0));
  const boxes = measured ? items.map((id) => rects.get(id)!) : [];
  const { styles: flex, fills } = flexStyles(parent, boxes, direction, free);
  const inside = (parentId: string) => items.flatMap((nodeId, index): LayerPatchOp[] => {
    const doubled = measured && !isFree(doc, nodeId) ? innerMargins(doc.nodes[nodeId]!.styles, axis, index === 0, index === items.length - 1) : {};
    return [
      { op: "move", nodeId, parentId, index }, ...joinFlow(doc, nodeId, measured ? rects.get(nodeId) : undefined, direction, fills, options),
      ...(Object.keys(doubled).length > 0 ? [{ op: "update_style", nodeId, styles: doubled } as const] : []),
    ];
  });

  if (back) {
    return [{ op: "update_style", nodeId: back, styles: { ...flex, ...paddingAround(doc, back, rects.get(back)!, union(boxes)) } }, ...inside(back)];
  }
  const id = (options.newId ?? createId)("n");
  const places = ids.map((item) => parent.children.indexOf(item));
  let place: StyleInput = free ? {} : boxInFlow(items.map((item) => doc.nodes[item]!), boxes, parent, direction);
  if (free) {
    const holder = holderOf(doc, ids[0]!);
    const corner = holder && innerArea(doc, holder, options);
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
