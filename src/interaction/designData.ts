import { formatColor } from "../core/color.ts";
import type { LayerTreeInput } from "../core/types.ts";

/**
 * Reads the structured data that drawing and design programs put on the clipboard, and turns it into layers:
 * an SVG document, a tree of design nodes as JSON, or a flat list of drawn shapes as JSON. A format is known by its
 * shape, never by the name of a program. Nothing here is trusted: each value is read as the one type it must have, and the
 * layers still pass the sanitizer like every other insert. Data that is not clearly one of these gives null.
 */
export interface DesignData {
  readonly nodes: readonly LayerTreeInput[];
  /** What the copied data names but does not hold, one readable line each. */
  readonly dropped: readonly string[];
}

const MAX_SOURCE = 2_000_000;
/** The same limits as the sanitizer has, so that reading stops early on data that it would cut anyway. */
const MAX_LAYERS = 3900;
const MAX_DEPTH = 40;

type Json = Readonly<Record<string, unknown>>;
type Styles = Record<string, string | number>;
interface Point { readonly x: number; readonly y: number }
interface Box extends Point { readonly width: number; readonly height: number }
interface Job { layers: number; readonly dropped: Set<string> }

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const objects = (value: unknown): readonly Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e6 ? value : null);
const round = (value: number) => Math.round(value * 100) / 100;
const shown = (items: unknown) => objects(items).filter((item) => item.visible !== false);
const named = (value: unknown, other: string) => text(value).trim().slice(0, 120) || other;

/** An SVG document, also with the XML lines that files start with. */
export function readSvgSource(data: Pick<DataTransfer, "getData">): string | null {
  for (const type of ["image/svg+xml", "text/plain"]) {
    let source = data.getData(type).replace(/^\ufeff/, "").trim();
    if (source.length > MAX_SOURCE) continue;
    for (;;) {
      const end = source.startsWith("<!--") ? "-->" : source.startsWith("<?") ? "?>" : /^<!doctype svg/i.test(source) ? (/^[^>]*\[/.test(source) ? "]>" : ">") : null;
      const at = end ? source.indexOf(end) : -1;
      if (at < 0) break;
      source = source.slice(at + end!.length).trimStart();
    }
    if (/^<svg[\s>]/i.test(source) && /<\/svg>$/i.test(source)) return source;
  }
  return null;
}

export function readDesignData(data: Pick<DataTransfer, "getData">): DesignData | null {
  for (const type of ["application/json", "text/plain"]) {
    const source = data.getData(type).trim();
    if (!/^[[{]/.test(source) || source.length > MAX_SOURCE) continue;
    let value: unknown;
    try {
      value = JSON.parse(source);
    } catch {
      continue;
    }
    const job: Job = { layers: 0, dropped: new Set() };
    const nodes = readNodes(value, job) ?? readShapes(value, job);
    if (nodes && nodes.length > 0) return { nodes, dropped: [...job.dropped] };
  }
  return null;
}

/* ---- A tree of design nodes ---- */

const BOXES = new Set("FRAME GROUP SECTION COMPONENT COMPONENT_SET INSTANCE BOOLEAN_OPERATION RECTANGLE ELLIPSE".split(" "));
const OUTLINES = new Set("VECTOR STAR POLYGON REGULAR_POLYGON LINE".split(" "));
/** Their children are placed in the space of the parent, not in their own. */
const LOOSE = new Set(["GROUP", "BOOLEAN_OPERATION"]);
const BLENDS = new Set("MULTIPLY SCREEN OVERLAY DARKEN LIGHTEN COLOR_DODGE COLOR_BURN HARD_LIGHT SOFT_LIGHT DIFFERENCE EXCLUSION HUE SATURATION COLOR LUMINOSITY".split(" "));
const MAIN: Readonly<Record<string, string>> = { MIN: "flex-start", CENTER: "center", MAX: "flex-end", SPACE_BETWEEN: "space-between" };
const CROSS: Readonly<Record<string, string>> = { MIN: "flex-start", CENTER: "center", MAX: "flex-end", BASELINE: "baseline" };
const WEIGHTS: readonly (readonly [RegExp, number])[] = [
  [/thin|hairline/i, 100], [/extra ?light|ultra ?light/i, 200], [/light/i, 300], [/medium/i, 500], [/semi ?bold|demi/i, 600], [/extra ?bold|ultra ?bold/i, 800], [/black|heavy/i, 900], [/bold/i, 700],
];

/** A node has a known type and a size. Both together do not turn up in other JSON by chance. */
function isNode(value: unknown): value is Json {
  if (!isObject(value)) return false;
  const type = text(value.type);
  return (type === "TEXT" || BOXES.has(type) || OUTLINES.has(type)) && sizeOf(value) !== null;
}

function sizeOf(node: Json): { width: number; height: number } | null {
  const box = isObject(node.absoluteBoundingBox) ? node.absoluteBoundingBox : node;
  const size = isObject(node.size) ? node.size : {};
  const width = number(box.width) ?? number(size.x);
  const height = number(box.height) ?? number(size.y);
  return width !== null && height !== null && width >= 0 && height >= 0 ? { width, height } : null;
}

/** One node, a list of nodes, or an object that holds either under a usual name. */
function findNodes(value: unknown): readonly Json[] {
  if (isNode(value)) return [value];
  if (Array.isArray(value)) return value.length > 0 && value.every(isNode) ? value : [];
  if (!isObject(value)) return [];
  for (const key of ["nodes", "selection", "document", "node"]) {
    const inner = value[key];
    const list = isObject(inner) && !isNode(inner)
      ? Object.values(inner).map((item) => (isObject(item) && isNode(item.document) ? item.document : item))
      : Array.isArray(inner) ? inner : [inner];
    if (list.length > 0 && list.every(isNode)) return list;
  }
  return [];
}

function readNodes(value: unknown, job: Job): LayerTreeInput[] | null {
  const found = findNodes(value);
  if (found.length === 0) return null;
  const places = found.map((node) => placeOf(node, { x: 0, y: 0 }));
  if (found.length === 1) {
    const layer = nodeLayer(found[0]!, places[0]!, { mode: "root" }, job, 0);
    return layer ? [layer] : [];
  }
  const around = boundsOf(places);
  const children = found.flatMap((node, i) => nodeLayer(node, places[i]!, { mode: "free", origin: around }, job, 1) ?? []);
  return children.length > 0 ? [sheet(around, children)] : [];
}

/** Where a node is, in the space that all nodes share. */
function placeOf(node: Json, origin: Point): Box {
  const { width, height } = sizeOf(node)!;
  const box = isObject(node.absoluteBoundingBox) ? node.absoluteBoundingBox : null;
  if (box) return { x: number(box.x) ?? origin.x, y: number(box.y) ?? origin.y, width, height };
  return { x: origin.x + (number(node.x) ?? 0), y: origin.y + (number(node.y) ?? 0), width, height };
}

type Parent = { readonly mode: "root" } | { readonly mode: "free"; readonly origin: Point } | { readonly mode: "flow"; readonly origin: Point; readonly row: boolean };

function nodeLayer(node: Json, place: Box, parent: Parent, job: Job, depth: number): LayerTreeInput | null {
  if (job.layers >= MAX_LAYERS || depth > MAX_DEPTH) {
    job.dropped.add(depth > MAX_DEPTH ? "layers that are nested too deep" : "too many layers");
    return null;
  }
  job.layers += 1;
  const type = text(node.type);
  const name = named(node.name, type === "TEXT" ? "Text" : "Box");
  const base = { name, ...(node.visible === false ? { hidden: true } : {}) };
  const styles: Styles = { ...placement(node, place, parent), ...looks(node) };
  if (type === "TEXT") return { ...base, tag: "p", text: text(node.characters), styles: { ...styles, ...textStyles(node) } };
  const fills = shown(node.fills ?? node.background);
  const outline = OUTLINES.has(type) || type === "BOOLEAN_OPERATION" ? outlineLayer(node, place, job) : null;
  if (outline) return { ...base, tag: "svg", attrs: outline.attrs, styles: { ...styles, overflow: "visible" }, children: outline.children };
  if (type === "LINE") {
    const color = solid(shown(node.strokes).at(-1));
    return { ...base, tag: "div", styles: { ...styles, height: Math.max(1, number(node.strokeWeight) ?? 1), ...(color ? { "background-color": color } : {}) } };
  }
  if (OUTLINES.has(type)) job.dropped.add(`outline of "${name}": not in the copied data, so it became a box`);
  if (fills.some((fill) => fill.type === "IMAGE")) job.dropped.add(`picture in "${name}": not in the copied data`);
  Object.assign(styles, fillStyles(fills, place), strokeStyles(node), corners(node, type));
  if (node.clipsContent === true) styles.overflow = "hidden";
  const flow = text(node.layoutMode) === "HORIZONTAL" || text(node.layoutMode) === "VERTICAL" ? flowStyles(node) : null;
  Object.assign(styles, flow);
  const origin: Point = LOOSE.has(type) && !isObject(node.absoluteBoundingBox) ? { x: place.x - (number(node.x) ?? 0), y: place.y - (number(node.y) ?? 0) } : place;
  const inside = objects(node.children);
  if (!inside.every(isNode)) job.dropped.add(`layers in "${name}": of an unknown kind`);
  const children = inside.filter(isNode).flatMap((child) => {
    const at = placeOf(child, origin);
    const inFlow = flow && child.layoutPositioning !== "ABSOLUTE";
    return nodeLayer(child, at, inFlow ? { mode: "flow", origin: place, row: flow["flex-direction"] === "row" } : { mode: "free", origin: place }, job, depth + 1) ?? [];
  });
  return { ...base, tag: "div", styles, ...(children.length > 0 ? { children } : {}) };
}

function placement(node: Json, place: Box, parent: Parent): Styles {
  const isText = node.type === "TEXT";
  const resize = text(node.textAutoResize) || text(isObject(node.style) ? node.style.textAutoResize : "");
  const styles: Styles = { width: round(place.width), height: round(place.height) };
  if (isText) {
    delete styles.height;
    // The same font can be a little wider here. Text that grew with its words must not break because of that.
    if (resize === "WIDTH_AND_HEIGHT") {
      delete styles.width;
      styles["white-space"] = "pre";
    } else styles["white-space"] = "pre-wrap";
  }
  const turn = number(node.rotation);
  // Only without a bounding box are the numbers those of the layer before it was turned.
  if (turn && !isObject(node.absoluteBoundingBox)) Object.assign(styles, { transform: `rotate(${round(-turn)}deg)`, "transform-origin": "0 0" });
  if (parent.mode === "free") return { ...styles, position: "absolute", left: round(place.x - parent.origin.x), top: round(place.y - parent.origin.y) };
  styles.position = "relative";
  if (parent.mode === "root") return { ...styles, "flex-shrink": 0 };
  const [main, cross] = parent.row ? ["Horizontal", "Vertical"] : ["Vertical", "Horizontal"];
  const [along, across] = parent.row ? ["width", "height"] : ["height", "width"];
  const fills = text(node[`layoutSizing${main}`]) === "FILL" || number(node.layoutGrow) === 1;
  const stretches = text(node[`layoutSizing${cross}`]) === "FILL" || node.layoutAlign === "STRETCH";
  if (fills) {
    delete styles[along];
    Object.assign(styles, { flex: "1 1 0", "min-width": 0 });
  } else if (!isText) styles["flex-shrink"] = 0;
  if (stretches) {
    delete styles[across];
    styles["align-self"] = "stretch";
  }
  return styles;
}

function flowStyles(node: Json): Styles {
  const styles: Styles = { display: "flex", "flex-direction": node.layoutMode === "HORIZONTAL" ? "row" : "column", "align-items": CROSS[text(node.counterAxisAlignItems)] ?? "flex-start" };
  const main = MAIN[text(node.primaryAxisAlignItems)];
  if (main && main !== "flex-start") styles["justify-content"] = main;
  const gap = number(node.itemSpacing);
  if (gap && gap > 0 && main !== "space-between") styles.gap = gap;
  if (node.layoutWrap === "WRAP") {
    styles["flex-wrap"] = "wrap";
    const rows = number(node.counterAxisSpacing);
    if (rows !== null && rows >= 0) styles["row-gap"] = rows;
  }
  for (const side of ["Top", "Right", "Bottom", "Left"]) {
    const padding = number(node[`padding${side}`]);
    if (padding && padding > 0) styles[`padding-${side.toLowerCase()}`] = padding;
  }
  return styles;
}

/** Color channels run from 0 to 1 here. */
function colorOf(value: unknown, opacity: unknown = 1): string | null {
  if (!isObject(value)) return null;
  const channels = [value.r, value.g, value.b].map(number);
  if (channels.some((channel) => channel === null)) return null;
  const hex = `#${channels.map((channel) => Math.round(Math.min(1, Math.max(0, channel!)) * 255).toString(16).padStart(2, "0")).join("")}`;
  return formatColor({ hex, alpha: Math.min(1, Math.max(0, (number(value.a) ?? 1) * (number(opacity) ?? 1))) });
}
const solid = (paint: Json | undefined) => (paint?.type === "SOLID" ? colorOf(paint.color, paint.opacity) : null);

function gradient(paint: Json, { width, height }: Box): string | null {
  const stops = objects(paint.gradientStops).flatMap((stop) => {
    const color = colorOf(stop.color, paint.opacity);
    const at = number(stop.position);
    return color && at !== null ? [`${color} ${round(at * 100)}%`] : [];
  });
  if (stops.length < 2) return null;
  if (paint.type === "GRADIENT_RADIAL") return `radial-gradient(${stops.join(", ")})`;
  if (paint.type !== "GRADIENT_LINEAR") return null;
  const [from, to] = objects(paint.gradientHandlePositions);
  const row: readonly unknown[] = Array.isArray(paint.gradientTransform) && Array.isArray(paint.gradientTransform[0]) ? paint.gradientTransform[0] : [];
  const x = from && to ? ((number(to.x) ?? 0) - (number(from.x) ?? 0)) * width : (number(row[0]) ?? 0) / (width || 1);
  const y = from && to ? ((number(to.y) ?? 0) - (number(from.y) ?? 0)) * height : (number(row[1]) ?? 0) / (height || 1);
  const angle = x === 0 && y === 0 ? 180 : (Math.round((Math.atan2(x, -y) * 180) / Math.PI) + 360) % 360;
  return `linear-gradient(${angle}deg, ${stops.join(", ")})`;
}

/** The last fill lies on top. In CSS the first background does, and only the lowest one can be a plain color. */
function fillStyles(fills: readonly Json[], place: Box): Styles {
  const layers = [...fills].reverse();
  const images: string[] = [];
  for (const fill of layers) {
    const color = fill.type === "IMAGE" ? "#e9ebee" : solid(fill);
    if (color) {
      const last = fill === layers.at(-1) || !color.startsWith("rgba");
      if (last) return { "background-color": color, ...(images.length > 0 ? { "background-image": images.join(", ") } : {}) };
      images.push(`linear-gradient(${color}, ${color})`);
    } else {
      const image = gradient(fill, place);
      if (image) images.push(image);
    }
  }
  return images.length > 0 ? { "background-image": images.join(", ") } : {};
}

function strokeStyles(node: Json): Styles {
  const color = solid(shown(node.strokes).at(-1));
  if (!color) return {};
  const style = Array.isArray(node.strokeDashes ?? node.dashPattern) && ((node.strokeDashes ?? node.dashPattern) as unknown[]).length > 0 ? "dashed" : "solid";
  const sides = isObject(node.individualStrokeWeights) ? node.individualStrokeWeights : null;
  const widths = ["Top", "Right", "Bottom", "Left"].map((side) => number(sides?.[side.toLowerCase()]) ?? number(node[`stroke${side}Weight`]) ?? number(node.strokeWeight) ?? 1);
  if (widths.every((width) => width === 0)) return {};
  return { "border-width": widths.every((width) => width === widths[0]) ? `${widths[0]}px` : widths.map((width) => `${width}px`).join(" "), "border-style": style, "border-color": color };
}

function corners(node: Json, type: string): Styles {
  if (type === "ELLIPSE") return { "border-radius": "50%" };
  const all = number(node.cornerRadius);
  const four = Array.isArray(node.rectangleCornerRadii) ? node.rectangleCornerRadii.map(number) : ["topLeft", "topRight", "bottomRight", "bottomLeft"].map((corner) => number(node[`${corner}Radius`]));
  if (four.length === 4 && four.every((radius) => radius !== null) && new Set(four).size > 1) return { "border-radius": four.map((radius) => `${radius}px`).join(" ") };
  const radius = all ?? four[0];
  return radius ? { "border-radius": radius } : {};
}

/** Opacity, blending, shadows and blurs. */
function looks(node: Json): Styles {
  const styles: Styles = {};
  const opacity = number(node.opacity);
  if (opacity !== null && opacity < 1) styles.opacity = String(round(Math.max(0, opacity)));
  if (BLENDS.has(text(node.blendMode))) styles["mix-blend-mode"] = text(node.blendMode).toLowerCase().replace("_", "-");
  const isText = node.type === "TEXT";
  const shadows = shown(node.effects).flatMap((effect) => {
    const inner = effect.type === "INNER_SHADOW";
    const color = colorOf(effect.color);
    if (!color || !(inner && !isText || effect.type === "DROP_SHADOW")) return [];
    const offset = isObject(effect.offset) ? effect.offset : {};
    const parts = [offset.x, offset.y, effect.radius, ...(isText ? [] : [effect.spread])].map((part) => `${round(number(part) ?? 0)}px`);
    return [`${inner ? "inset " : ""}${parts.join(" ")} ${color}`];
  });
  if (shadows.length > 0) styles[isText ? "text-shadow" : "box-shadow"] = shadows.join(", ");
  for (const [type, property] of [["LAYER_BLUR", "filter"], ["BACKGROUND_BLUR", "backdrop-filter"]] as const) {
    const radius = number(shown(node.effects).find((effect) => effect.type === type)?.radius);
    // The radius there reaches twice as far as the deviation that CSS asks for.
    if (radius && radius > 0) styles[property] = `blur(${round(radius / 2)}px)`;
  }
  return styles;
}

function textStyles(node: Json): Styles {
  const own = isObject(node.style) ? node.style : node;
  const font = isObject(node.fontName) ? node.fontName : {};
  const styles: Styles = {};
  const size = number(own.fontSize);
  if (size && size > 0) styles["font-size"] = round(size);
  const family = (text(own.fontFamily) || text(font.family)).trim();
  if (/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(family)) styles["font-family"] = `"${family}", sans-serif`;
  const face = text(font.style);
  const weight = number(own.fontWeight) ?? WEIGHTS.find(([pattern]) => pattern.test(face))?.[1];
  if (weight) styles["font-weight"] = String(Math.round(Math.min(1000, Math.max(1, weight))));
  if (own.italic === true || /italic|oblique/i.test(face)) styles["font-style"] = "italic";
  const line = isObject(own.lineHeight) ? own.lineHeight : null;
  const lineValue = number(line?.value);
  if (line && lineValue) styles["line-height"] = line.unit === "PERCENT" ? String(round(lineValue / 100)) : `${round(lineValue)}px`;
  else if (number(own.lineHeightPx)) styles["line-height"] = `${round(number(own.lineHeightPx)!)}px`;
  const spacing = isObject(own.letterSpacing) ? own.letterSpacing : null;
  const spacingValue = number(spacing ? spacing.value : own.letterSpacing);
  if (spacingValue) styles["letter-spacing"] = spacing?.unit === "PERCENT" ? `${Math.round(spacingValue * 10) / 1000}em` : `${round(spacingValue)}px`;
  const align = { CENTER: "center", RIGHT: "right", JUSTIFIED: "justify" }[text(own.textAlignHorizontal)];
  if (align) styles["text-align"] = align;
  const change = { UPPER: "uppercase", LOWER: "lowercase", TITLE: "capitalize" }[text(own.textCase)];
  if (change) styles["text-transform"] = change;
  const line2 = { UNDERLINE: "underline", STRIKETHROUGH: "line-through" }[text(own.textDecoration)];
  if (line2) styles["text-decoration"] = line2;
  const color = solid(shown(node.fills).at(-1));
  if (color) styles.color = color;
  return styles;
}

/** The outline of a drawn node, when the copied data has one. */
function outlineLayer(node: Json, { width, height }: Box, job: Job): { attrs: Record<string, string>; children: LayerTreeInput[] } | null {
  const geometry = (key: string, pathKey: string) => objects(node[key]).flatMap((item) => {
    const d = text(item[pathKey]).trim();
    return /^[Mm][\d\s.,eE+\-MmLlHhVvCcSsQqTtAaZz]*$/.test(d) ? [{ d, rule: text(item.windingRule) }] : [];
  });
  const areas = [...geometry("fillGeometry", "path"), ...geometry("vectorPaths", "data")];
  const edges = geometry("strokeGeometry", "path");
  if (areas.length + edges.length === 0) return null;
  const fill = solid(shown(node.fills).at(-1));
  const stroke = solid(shown(node.strokes).at(-1));
  const path = (d: string, attrs: Record<string, string>): LayerTreeInput => {
    job.layers += 1;
    return { tag: "path", attrs: { d, ...attrs } };
  };
  const line: Record<string, string> = stroke && edges.length === 0 ? { stroke, "stroke-width": String(number(node.strokeWeight) ?? 1) } : {};
  return {
    attrs: { viewBox: `0 0 ${round(width) || 1} ${round(height) || 1}`, fill: "none" },
    children: [
      ...areas.map(({ d, rule }) => path(d, { fill: fill ?? "none", ...(rule === "EVENODD" ? { "fill-rule": "evenodd" } : {}), ...line })),
      ...(stroke ? edges.map(({ d }) => path(d, { fill: stroke })) : []),
    ],
  };
}

/* ---- A flat list of drawn shapes ---- */

const SHAPES = new Set("rectangle ellipse diamond line arrow freedraw draw text frame image".split(" "));

function isShape(value: unknown): value is Json {
  return isObject(value) && SHAPES.has(text(value.type)) && [value.x, value.y, value.width, value.height].every((part) => number(part) !== null);
}

function readShapes(value: unknown, job: Job): LayerTreeInput[] | null {
  const list = Array.isArray(value) ? value : isObject(value) && Array.isArray(value.elements) ? value.elements : [];
  if (list.length === 0 || !(Array.isArray(value) ? list.every(isShape) : list.some(isShape))) return null;
  const shapes = list.filter(isShape).filter((shape) => shape.isDeleted !== true);
  if (shapes.length < list.filter((item) => !isObject(item) || item.isDeleted !== true).length) job.dropped.add("shapes of an unknown kind");
  if (shapes.length > MAX_LAYERS / 2) job.dropped.add("too many layers");
  const kept = shapes.slice(0, MAX_LAYERS / 2);
  if (kept.length === 0) return null;
  const places = kept.map(shapeBox);
  const around = boundsOf(places);
  const layers = kept.map((shape, i) => shapeLayer(shape, places[i]!, around, job));
  return [sheet(around, layers)];
}

/** Lines may run to the left of or above their start, so their box follows from their points. */
function shapeBox(shape: Json): Box {
  const [x, y, width, height] = [number(shape.x)!, number(shape.y)!, number(shape.width)!, number(shape.height)!];
  const points = pointsOf(shape);
  if (points.length < 2) return { x: Math.min(x, x + width), y: Math.min(y, y + height), width: Math.abs(width), height: Math.abs(height) };
  const box = boundsOf(points.map((point) => ({ ...point, width: 0, height: 0 })));
  return { ...box, x: x + box.x, y: y + box.y };
}

const pointsOf = (shape: Json): Point[] => (Array.isArray(shape.points) ? shape.points.slice(0, 5000) : []).flatMap((point) => {
  const [x, y] = Array.isArray(point) ? [number(point[0]), number(point[1])] : isObject(point) ? [number(point.x), number(point.y)] : [null, null];
  return x === null || y === null ? [] : [{ x, y }];
});

function shapeLayer(shape: Json, place: Box, around: Point, job: Job): LayerTreeInput {
  const type = text(shape.type);
  const visible = (value: unknown) => (text(value) && text(value) !== "transparent" ? text(value) : null);
  const stroke = visible(shape.strokeColor);
  const fill = visible(shape.backgroundColor);
  const weight = Math.max(0, number(shape.strokeWidth) ?? 1);
  const dash = { dashed: "dashed", dotted: "dotted" }[text(shape.strokeStyle)];
  const styles: Styles = { position: "absolute", left: round(place.x - around.x), top: round(place.y - around.y), width: round(place.width), height: round(place.height) };
  const opacity = number(shape.opacity);
  if (opacity !== null && opacity < 100) styles.opacity = String(round(Math.max(0, opacity) / 100));
  const turn = number(shape.angle);
  if (turn) styles.transform = `rotate(${round((turn * 180) / Math.PI)}deg)`;

  if (type === "text") {
    const size = number(shape.fontSize);
    const line = number(shape.lineHeight);
    delete styles.height;
    return { tag: "p", name: named(shape.text, "Text").slice(0, 32), text: text(shape.text), styles: {
      ...styles, "white-space": "pre", ...(size ? { "font-size": round(size) } : {}), ...(line ? { "line-height": String(round(line)) } : {}), ...(stroke ? { color: stroke } : {}),
      ...(shape.textAlign === "center" || shape.textAlign === "right" ? { "text-align": shape.textAlign } : {}),
    } };
  }
  const points = pointsOf(shape);
  if (type === "diamond" || points.length >= 2) {
    const at = type === "diamond"
      ? [{ x: place.width / 2, y: 0 }, { x: place.width, y: place.height / 2 }, { x: place.width / 2, y: place.height }, { x: 0, y: place.height / 2 }]
      : points.map((point) => ({ x: point.x + number(shape.x)! - place.x, y: point.y + number(shape.y)! - place.y }));
    const trace = (list: readonly Point[]) => list.map(({ x, y }, i) => `${i === 0 ? "M" : "L"}${round(x)} ${round(y)}`).join("");
    const closed = type === "diamond" || (at.length > 2 && Math.hypot(at[0]!.x - at.at(-1)!.x, at[0]!.y - at.at(-1)!.y) < 1);
    const heads = type === "arrow" ? [...(shape.endArrowhead === null ? [] : [arrowHead(at.at(-2)!, at.at(-1)!)]), ...(shape.startArrowhead ? [arrowHead(at[1]!, at[0]!)] : [])] : [];
    // A level or upright line has no area. A drawing needs one to be seen.
    Object.assign(styles, { width: Math.max(1, round(place.width)), height: Math.max(1, round(place.height)) });
    return {
      tag: "svg", name: type === "diamond" ? "Diamond" : type === "arrow" ? "Arrow" : type === "line" ? "Line" : "Drawing", styles: { ...styles, overflow: "visible" },
      attrs: { viewBox: `0 0 ${styles.width} ${styles.height}`, fill: "none" },
      children: [{ tag: "path", attrs: {
        d: `${trace(at)}${closed ? "Z" : ""}${heads.map(trace).join("")}`, fill: (closed && fill) || "none", stroke: stroke ?? "none", "stroke-width": String(weight), "stroke-linecap": "round", "stroke-linejoin": "round",
        ...(dash ? { "stroke-dasharray": dash === "dashed" ? `${weight * 4} ${weight * 3}` : `0 ${weight * 2.5}` } : {}),
      } }],
    };
  }
  const name = type === "image" ? "Image" : type === "ellipse" ? "Ellipse" : type === "frame" ? named(shape.name, "Frame") : "Rectangle";
  if (type === "image") job.dropped.add("pictures among the shapes: not in the copied data");
  return { tag: "div", name, styles: {
    ...styles, ...(type === "image" ? { "background-color": "#e9ebee" } : fill ? { "background-color": fill } : {}),
    ...(stroke && weight > 0 && type !== "image" ? { "border-width": weight, "border-style": dash ?? "solid", "border-color": stroke } : {}),
    ...(type === "ellipse" ? { "border-radius": "50%" } : shape.roundness ? { "border-radius": round(Math.min(32, Math.min(place.width, place.height) / 4)) } : {}),
  } };
}

function arrowHead(from: Point, tip: Point): Point[] {
  const length = Math.min(20, Math.hypot(tip.x - from.x, tip.y - from.y) / 2);
  const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
  const wing = (turn: number) => ({ x: tip.x - length * Math.cos(angle + turn), y: tip.y - length * Math.sin(angle + turn) });
  return [wing(0.44), tip, wing(-0.44)];
}

function boundsOf(boxes: readonly Box[]): Box {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { x, y, width, height } of boxes) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + width);
    bottom = Math.max(bottom, y + height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Holds several pasted layers at the distance they had. */
const sheet = ({ width, height }: Box, children: readonly LayerTreeInput[]): LayerTreeInput =>
  ({ tag: "div", name: "Pasted design", styles: { position: "relative", width: Math.max(1, round(width)), height: Math.max(1, round(height)), "flex-shrink": 0 }, children });
