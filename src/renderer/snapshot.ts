import { MONO, ROOT_STYLES, SANS } from "../core/baseline.ts";
import { isSvgTag, scopeValue } from "../core/sanitizer.ts";
import { resolveStyleTokens, resolveSvgAttrs } from "../core/tokens.ts";
import { isInside, rootIdOf } from "../core/tree.ts";
import type { CanvasDoc, LayerNode } from "../core/types.ts";
import type { Rect } from "./camera.ts";
import { FrameRenderer, SHADOW_CSS } from "./frameRenderer.ts";

export type ExportScale = 1 | 2 | 3;
export type SnapshotBackground = "artboard" | "transparent" | string;

export interface Snapshot {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

export interface SnapshotOptions {
  /** `"artboard"` (default) preserves the artboard backdrop (`#ffffff` fallback); `"transparent"` isolates the target over alpha; any CSS color sets a custom backdrop. */
  readonly background?: SnapshotBackground;
  /** Font fallback stack embedded into the snapshot CSS (defaults to core `SANS`). */
  readonly fontFallback?: string;
  /** Optional custom SVG->dataUrl rasterizer (primarily for deterministic headless tests). */
  readonly rasterize?: (svg: string, pixelWidth: number, pixelHeight: number) => Promise<string>;
}

export interface ClipboardCopyResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface SvgExportOptions {
  readonly background?: SnapshotBackground;
  readonly fontFallback?: string;
  /** `"vector"` (default) emits clean standalone SVG primitives (`<rect>`, `<path>`, `<line>`, `<text>`, nested `<svg>`). `"foreignObject"` wraps HTML+CSS. */
  readonly mode?: "vector" | "foreignObject";
}

export interface SvgExportResult {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
}

export const MAX_SIDE = 8192;
const DEFAULT_ARTBOARD_BG = "#ffffff";

const escapeXml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const escapeCss = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");

const parsePx = (value: string | undefined, fallback = 0): number => {
  if (!value) return fallback;
  const trimmed = value.trim();
  if (trimmed === "0") return 0;
  const match = /^-?\d+(?:\.\d+)?(?=px$|$)/.exec(trimmed);
  return match ? Number.parseFloat(match[0]) : fallback;
};

const parseUnitlessOrPx = (value: string | undefined, base: number, fallback: number): number => {
  if (!value) return fallback;
  const trimmed = value.trim();
  if (trimmed.endsWith("px")) return parsePx(trimmed, fallback);
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) && num > 0 ? num * base : fallback;
};

const isTransparentColor = (value: string | undefined): boolean => {
  if (!value) return true;
  const normalized = value.trim().toLowerCase();
  return normalized === "" || normalized === "transparent" || normalized === "none" || normalized === "rgba(0, 0, 0, 0)" || normalized === "rgb(0 0 0 / 0)";
};

const hasExplicitBg = (styles: Readonly<Record<string, string>>): boolean =>
  !isTransparentColor(styles.background) || !isTransparentColor(styles["background-color"]) || Boolean(styles["background-image"] && styles["background-image"] !== "none");

/** Builds a self-contained XHTML-in-SVG document used for crisp high-DPI PNG rasterization. */
export function buildForeignObjectSvg(params: {
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly cropX: number;
  readonly cropY: number;
  readonly cropWidth: number;
  readonly cropHeight: number;
  readonly scale: ExportScale;
  readonly bodyHtml: string;
  readonly background?: SnapshotBackground;
  readonly fontFallback?: string;
}): string {
  const { frameWidth, frameHeight, cropX, cropY, cropWidth, cropHeight, scale, bodyHtml } = params;
  const fontFallback = params.fontFallback ?? SANS;
  const bg = params.background ?? "artboard";
  const wrapperBg = bg === "transparent" ? "transparent" : bg === "artboard" ? DEFAULT_ARTBOARD_BG : bg;
  const extraCss = `
.artboard{font-family:${fontFallback};}
code,kbd,pre{font-family:${MONO};}
`;
  const css = escapeCss(`${SHADOW_CSS}\n${extraCss}`);
  const outW = Math.max(1, Math.round(cropWidth * scale));
  const outH = Math.max(1, Math.round(cropHeight * scale));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="${cropX} ${cropY} ${cropWidth} ${cropHeight}"><foreignObject x="0" y="0" width="${frameWidth}" height="${frameHeight}"><div xmlns="http://www.w3.org/1999/xhtml" style="width:${frameWidth}px;height:${frameHeight}px;background:${escapeXml(wrapperBg)}"><style>${css}</style>${bodyHtml}</div></foreignObject></svg>`;
}

/**
 * Computes deterministic layer bounding rects in artboard-local coordinates purely from `CanvasDoc`.
 * Used as fallback when DOM layout metrics are unavailable (e.g. Node/SSR/happy-dom).
 */
function estimateDocLayout(doc: CanvasDoc, frameId: string): Map<string, Rect> {
  const rects = new Map<string, Rect>();
  const frame = doc.frames[frameId];
  if (!frame) return rects;
  rects.set(frameId, { x: 0, y: 0, width: frame.width, height: frame.height });

  const layoutChildren = (nodeId: string, parentRect: Rect) => {
    const node = doc.nodes[nodeId];
    if (!node || node.hidden) return;
    const s = resolveStyleTokens(node.styles, doc.tokens);
    const padL = parsePx(s["padding-left"] ?? s.padding, 0);
    const padR = parsePx(s["padding-right"] ?? s.padding, 0);
    const padT = parsePx(s["padding-top"] ?? s.padding, 0);
    const padB = parsePx(s["padding-bottom"] ?? s.padding, 0);
    const isRow = Boolean(s.display?.includes("flex") && (s["flex-direction"] ?? "row").startsWith("row"));
    const gap = parsePx(isRow ? (s["column-gap"] ?? s.gap) : (s["row-gap"] ?? s.gap), 0);
    const innerX = parentRect.x + padL;
    const innerY = parentRect.y + padT;
    const innerW = Math.max(1, parentRect.width - padL - padR);
    const innerH = Math.max(1, parentRect.height - padT - padB);

    let cursorX = innerX;
    let cursorY = innerY;
    for (const childId of node.children) {
      const child = doc.nodes[childId];
      if (!child || child.hidden) continue;
      const cs = resolveStyleTokens(child.styles, doc.tokens);
      const fontSize = parsePx(cs["font-size"], 16);
      const lineHeight = parseUnitlessOrPx(cs["line-height"], fontSize, fontSize * 1.4);
      const estTextW = child.text ? Math.min(innerW, Math.max(fontSize, child.text.length * fontSize * 0.56)) : innerW;
      const estTextH = child.text ? Math.max(lineHeight, child.text.split("\n").length * lineHeight) : 40;
      const w = parsePx(cs.width, child.children.length > 0 ? (isRow ? Math.max(40, Math.floor(innerW / Math.max(1, node.children.length))) : innerW) : estTextW);
      const h = parsePx(cs.height, child.children.length > 0 ? (isRow ? innerH : Math.max(40, Math.floor(innerH / Math.max(1, node.children.length)))) : estTextH);

      let rect: Rect;
      if (cs.position === "absolute") {
        const left = cs.left !== undefined ? parsePx(cs.left, 0) : cs.right !== undefined ? parentRect.width - w - parsePx(cs.right, 0) : 0;
        const top = cs.top !== undefined ? parsePx(cs.top, 0) : cs.bottom !== undefined ? parentRect.height - h - parsePx(cs.bottom, 0) : 0;
        rect = { x: parentRect.x + left, y: parentRect.y + top, width: Math.max(1, w), height: Math.max(1, h) };
      } else {
        rect = { x: cursorX, y: cursorY, width: Math.max(1, w), height: Math.max(1, h) };
        if (isRow) cursorX += rect.width + gap;
        else cursorY += rect.height + gap;
      }
      rects.set(childId, rect);
      if (child.children.length > 0 && child.tag !== "svg") layoutChildren(childId, rect);
    }
  };

  layoutChildren(frameId, { x: 0, y: 0, width: frame.width, height: frame.height });
  return rects;
}

/** Captures computed styles on every rendered layer element when in a real browser environment. */
function inlineComputedFonts(root: Element, fallbackFont: string): void {
  if (typeof getComputedStyle !== "function") return;
  const walk = (el: Element) => {
    if (el instanceof HTMLElement) {
      const cs = getComputedStyle(el);
      if (!el.style.fontFamily && cs.fontFamily) el.style.fontFamily = `${cs.fontFamily}, ${fallbackFont}`;
      if (!el.style.color && cs.color) el.style.color = cs.color;
    }
    for (const child of el.children) walk(child);
  };
  walk(root);
}

/** Isolates a sub-layer inside its artboard by hiding non-target elements without altering layout geometry. */
function applyTransparentIsolation(doc: CanvasDoc, rootEl: Element, frameId: string, targetId: string): void {
  if (targetId === frameId) {
    if (rootEl instanceof HTMLElement) {
      rootEl.style.background = "transparent";
      rootEl.style.backgroundColor = "transparent";
    }
    return;
  }
  const walk = (el: Element) => {
    const layerId = el.getAttribute("data-layer-id");
    if (layerId) {
      const inTarget = isInside(doc, layerId, targetId);
      const isAncestor = isInside(doc, targetId, layerId);
      if (el instanceof HTMLElement || el instanceof SVGElement) {
        if (inTarget) {
          el.style.visibility = "visible";
        } else if (isAncestor) {
          el.style.visibility = "hidden";
        } else {
          el.style.visibility = "hidden";
          return;
        }
      }
    }
    for (const child of el.children) walk(child);
  };
  walk(rootEl);
}

async function defaultRasterize(svg: string, pixelWidth: number, pixelHeight: number): Promise<string> {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser cannot draw the picture");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
}

/**
 * Draws an artboard, or the part of it that a layer covers, as a crisp 1x/2x/3x PNG.
 * Renders off-screen at full size and rasterizes through a self-contained SVG `data:` URL
 * with inline font fallback, accurate computed styles, and transparent vs artboard background control.
 */
export async function snapshot(doc: CanvasDoc, id: string, scale: ExportScale = 1, options: SnapshotOptions = {}): Promise<Snapshot> {
  const frameId = rootIdOf(doc, id);
  const frame = frameId ? doc.frames[frameId] : null;
  if (!frameId || !frame) throw new Error(`No artboard or layer ${id}`);
  if (scale !== 1 && scale !== 2 && scale !== 3) throw new Error(`Unsupported export scale: ${String(scale)}`);

  const background = options.background ?? "artboard";
  const fontFallback = options.fontFallback ?? SANS;

  let svg: string;
  let width: number;
  let height: number;

  if (typeof document !== "undefined" && typeof XMLSerializer !== "undefined") {
    const renderer = new FrameRenderer(frameId);
    renderer.host.style.cssText = `position:fixed;left:-30000px;top:0;width:${frame.width}px;height:${frame.height}px;pointer-events:none`;
    document.body.append(renderer.host);
    try {
      renderer.render(doc);
      const rootEl = renderer.elementOf(frameId)!;
      const targetEl = id === frameId ? rootEl : renderer.elementOf(id);
      if (!targetEl) throw new Error(`No artboard or layer ${id}`);

      const boardRect = renderer.host.getBoundingClientRect();
      const targetRect = id === frameId ? boardRect : targetEl.getBoundingClientRect();
      let cropX = targetRect.left - boardRect.left;
      let cropY = targetRect.top - boardRect.top;
      let rawW = targetRect.width;
      let rawH = targetRect.height;

      // In headless test DOMs (e.g. happy-dom), getBoundingClientRect returns 0x0.
      // When a custom rasterizer is supplied, fall back cleanly to deterministic doc layout.
      if ((rawW === 0 || rawH === 0) && options.rasterize) {
        const estimated = estimateDocLayout(doc, frameId).get(id);
        if (estimated && !doc.nodes[id]?.hidden) {
          cropX = estimated.x;
          cropY = estimated.y;
          rawW = estimated.width;
          rawH = estimated.height;
        }
      }
      if (rawW === 0 || rawH === 0) throw new Error("A hidden or empty layer has no picture");

      width = Math.max(1, Math.ceil(rawW));
      height = Math.max(1, Math.ceil(rawH));
      if (width * scale > MAX_SIDE || height * scale > MAX_SIDE) {
        throw new Error(`The image would be larger than ${MAX_SIDE} px on one side`);
      }

      inlineComputedFonts(rootEl, fontFallback);
      if (background === "transparent") {
        applyTransparentIsolation(doc, rootEl, frameId, id);
      } else if (background === "artboard") {
        const rootNode = doc.nodes[frameId];
        if (rootEl instanceof HTMLElement && rootNode && !hasExplicitBg(resolveStyleTokens(rootNode.styles, doc.tokens))) {
          rootEl.style.backgroundColor = DEFAULT_ARTBOARD_BG;
        }
      } else if (rootEl instanceof HTMLElement && id === frameId) {
        rootEl.style.background = background;
      }

      const bodyHtml = new XMLSerializer().serializeToString(rootEl);
      svg = buildForeignObjectSvg({
        frameWidth: frame.width,
        frameHeight: frame.height,
        cropX,
        cropY,
        cropWidth: width,
        cropHeight: height,
        scale,
        bodyHtml,
        background,
        fontFallback,
      });
    } finally {
      renderer.host.remove();
    }
  } else if (options.rasterize) {
    const layout = estimateDocLayout(doc, frameId);
    const targetRect = layout.get(id);
    if (!targetRect || doc.nodes[id]?.hidden) throw new Error("A hidden or empty layer has no picture");
    width = Math.max(1, Math.ceil(targetRect.width));
    height = Math.max(1, Math.ceil(targetRect.height));
    if (width * scale > MAX_SIDE || height * scale > MAX_SIDE) {
      throw new Error(`The image would be larger than ${MAX_SIDE} px on one side`);
    }
    svg = exportFrameSvg(doc, id, { background, fontFallback }).svg;
  } else {
    throw new Error("This environment cannot render a PNG snapshot");
  }

  const pixelWidth = width * scale;
  const pixelHeight = height * scale;
  const rasterize = options.rasterize ?? defaultRasterize;
  const dataUrl = await rasterize(svg, pixelWidth, pixelHeight);
  return { dataUrl, width: pixelWidth, height: pixelHeight };
}

export function dataUrlToBlob(dataUrl: string): Blob {
  const [head = "", body = ""] = dataUrl.split(",");
  const bytes = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  return new Blob([bytes], { type: /data:([^;]+)/.exec(head)?.[1] ?? "image/png" });
}

/**
 * Copies a PNG snapshot to the system clipboard using the Safari-safe lazy `Promise<Blob>` pattern,
 * with graceful fallback reporting in opaque sandboxes or unsupported browsers.
 */
export async function copySnapshotToClipboard(source: Snapshot | Promise<Snapshot>): Promise<ClipboardCopyResult> {
  if (typeof window !== "undefined" && window.origin === "null") {
    return { ok: false, reason: "sandboxed" };
  }
  if (typeof navigator === "undefined" || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    return { ok: false, reason: "unsupported" };
  }
  try {
    const blobPromise = Promise.resolve(source).then(({ dataUrl }) => dataUrlToBlob(dataUrl));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blobPromise })]);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "clipboard-write-failed" };
  }
}

interface CornerRadii {
  readonly tl: number;
  readonly tr: number;
  readonly br: number;
  readonly bl: number;
}

function parseRadii(styles: Readonly<Record<string, string>>, w: number, h: number): CornerRadii {
  const maxR = Math.min(w, h) / 2;
  const clamp = (v: number) => Math.max(0, Math.min(maxR, v));
  const shorthand = styles["border-radius"];
  let tl = 0;
  let tr = 0;
  let br = 0;
  let bl = 0;
  if (shorthand) {
    const parts = shorthand.trim().split(/\s+/).map((part) => (part.endsWith("%") ? (Number.parseFloat(part) / 100) * Math.min(w, h) : parsePx(part, 0)));
    tl = parts[0] ?? 0;
    tr = parts[1] ?? tl;
    br = parts[2] ?? tl;
    bl = parts[3] ?? tr;
  }
  if (styles["border-top-left-radius"]) tl = parsePx(styles["border-top-left-radius"], tl);
  if (styles["border-top-right-radius"]) tr = parsePx(styles["border-top-right-radius"], tr);
  if (styles["border-bottom-right-radius"]) br = parsePx(styles["border-bottom-right-radius"], br);
  if (styles["border-bottom-left-radius"]) bl = parsePx(styles["border-bottom-left-radius"], bl);
  return { tl: clamp(tl), tr: clamp(tr), br: clamp(br), bl: clamp(bl) };
}

function roundedRectPath(x: number, y: number, w: number, h: number, r: CornerRadii): string {
  const x2 = x + w;
  const y2 = y + h;
  return [
    `M${(x + r.tl).toFixed(2)},${y.toFixed(2)}`,
    `H${(x2 - r.tr).toFixed(2)}`,
    r.tr > 0 ? `A${r.tr.toFixed(2)},${r.tr.toFixed(2)} 0 0 1 ${x2.toFixed(2)},${(y + r.tr).toFixed(2)}` : "",
    `V${(y2 - r.br).toFixed(2)}`,
    r.br > 0 ? `A${r.br.toFixed(2)},${r.br.toFixed(2)} 0 0 1 ${(x2 - r.br).toFixed(2)},${y2.toFixed(2)}` : "",
    `H${(x + r.bl).toFixed(2)}`,
    r.bl > 0 ? `A${r.bl.toFixed(2)},${r.bl.toFixed(2)} 0 0 1 ${x.toFixed(2)},${(y2 - r.bl).toFixed(2)}` : "",
    `V${(y + r.tl).toFixed(2)}`,
    r.tl > 0 ? `A${r.tl.toFixed(2)},${r.tl.toFixed(2)} 0 0 1 ${(x + r.tl).toFixed(2)},${y.toFixed(2)}` : "",
    "Z",
  ].filter(Boolean).join(" ");
}

interface ParsedBorder {
  readonly width: number;
  readonly color: string;
}

function parseSideBorder(styles: Readonly<Record<string, string>>, side: "top" | "right" | "bottom" | "left"): ParsedBorder {
  const wStr = styles[`border-${side}-width`] ?? styles["border-width"];
  const cStr = styles[`border-${side}-color`] ?? styles["border-color"];
  const stStr = styles[`border-${side}-style`] ?? styles["border-style"];
  const shorthand = styles[`border-${side}`] ?? styles.border;
  let width = parsePx(wStr, 0);
  let color = cStr ?? "";
  if (shorthand && shorthand !== "none" && shorthand !== "0") {
    const tokens = shorthand.trim().split(/\s+/);
    for (const token of tokens) {
      if (/^\d/.test(token)) width = width || parsePx(token, 0);
      else if (token !== "solid" && token !== "dashed" && token !== "dotted") color = color || token;
    }
  }
  if (stStr === "none" || width <= 0 || isTransparentColor(color)) return { width: 0, color: "" };
  return { width, color };
}

function extractBalancedArgs(input: string, fnName: string): string | null {
  const idx = input.toLowerCase().indexOf(`${fnName.toLowerCase()}(`);
  if (idx < 0) return null;
  let depth = 0;
  const start = idx + fnName.length + 1;
  for (let i = start; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      if (depth === 0) return input.slice(start, i);
      depth -= 1;
    }
  }
  return null;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const token = input.slice(start, i).trim();
      if (token) parts.push(token);
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseLinearGradient(value: string, gradId: string): { readonly def: string; readonly fill: string } | null {
  const inner = extractBalancedArgs(value, "linear-gradient");
  if (!inner) return null;
  const parts = splitTopLevelCommas(inner);
  if (parts.length < 2) return null;
  let angleDeg = 180;
  let startIndex = 0;
  const first = parts[0]!;
  const degMatch = /^(-?\d+(?:\.\d+)?)deg$/i.exec(first);
  if (degMatch) {
    angleDeg = Number.parseFloat(degMatch[1]!);
    startIndex = 1;
  } else if (first.startsWith("to ")) {
    if (first.includes("right")) angleDeg = 90;
    else if (first.includes("left")) angleDeg = 270;
    else if (first.includes("top")) angleDeg = 0;
    startIndex = 1;
  }
  const stops = parts.slice(startIndex);
  if (stops.length < 2) return null;
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  const x1 = 50 - Math.cos(rad) * 50;
  const y1 = 50 - Math.sin(rad) * 50;
  const x2 = 50 + Math.cos(rad) * 50;
  const y2 = 50 + Math.sin(rad) * 50;
  const stopTags = stops.map((stop, idx) => {
    const offsetMatch = /\s+(\d+(?:\.\d+)?%|\d+(?:\.\d+)?px)$/.exec(stop);
    const color = (offsetMatch ? stop.slice(0, offsetMatch.index) : stop).trim();
    const offset = offsetMatch ? offsetMatch[1]! : `${Math.round((idx / (stops.length - 1)) * 100)}%`;
    return `<stop offset="${escapeXml(offset)}" stop-color="${escapeXml(color)}"/>`;
  }).join("");
  return {
    def: `<linearGradient id="${gradId}" x1="${x1.toFixed(1)}%" y1="${y1.toFixed(1)}%" x2="${x2.toFixed(1)}%" y2="${y2.toFixed(1)}%">${stopTags}</linearGradient>`,
    fill: `url(#${gradId})`,
  };
}

function serializeNativeSvgNode(doc: CanvasDoc, node: LayerNode, frameId: string, rect?: Rect): string {
  const attrs: string[] = [];
  if (node.tag === "svg" && rect) {
    attrs.push(`x="${rect.x.toFixed(2)}"`, `y="${rect.y.toFixed(2)}"`, `width="${rect.width.toFixed(2)}"`, `height="${rect.height.toFixed(2)}"`);
  }
  for (const [key, value] of Object.entries(resolveSvgAttrs(node.attrs, doc.tokens))) {
    if (node.tag === "svg" && rect && (key === "x" || key === "y" || key === "width" || key === "height")) continue;
    attrs.push(`${key}="${escapeXml(scopeValue(key, value, frameId))}"`);
  }
  const stylePairs = Object.entries(resolveStyleTokens(node.styles, doc.tokens)).filter(([key]) => key !== "width" && key !== "height" && key !== "position" && key !== "left" && key !== "top");
  if (stylePairs.length > 0) {
    attrs.push(`style="${escapeXml(stylePairs.map(([k, v]) => `${k}:${scopeValue(k, v, frameId)}`).join(";"))}"`);
  }
  const open = `<${node.tag}${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}`;
  if (node.children.length === 0 && !node.text) return `${open}/>`;
  const inner = node.children.length > 0
    ? node.children.map((childId) => doc.nodes[childId]).filter((c): c is LayerNode => Boolean(c && !c.hidden)).map((c) => serializeNativeSvgNode(doc, c, frameId)).join("")
    : escapeXml(node.text ?? "");
  return `${open}>${inner}</${node.tag}>`;
}

/**
 * Exports an artboard or layer as a clean, standalone vector SVG (`exportFrameSvg`).
 * Produces true vector primitives (`<rect>`, `<path>`, `<line>`, `<text>`, `<clipPath>`, nested `<svg>`)
 * that open cleanly in Figma, Illustrator, and browsers without requiring `<foreignObject>`.
 */
export function exportFrameSvg(doc: CanvasDoc, id: string, options: SvgExportOptions = {}): SvgExportResult {
  const frameId = rootIdOf(doc, id);
  const frame = frameId ? doc.frames[frameId] : null;
  if (!frameId || !frame) throw new Error(`No artboard or layer ${id}`);
  const rootTarget = doc.nodes[id];
  if (!rootTarget || rootTarget.hidden) throw new Error("A hidden or empty layer has no picture");

  const background = options.background ?? "artboard";
  const fontFallback = options.fontFallback ?? SANS;

  // Measure live DOM rects when mounted in a browser with real layout, otherwise fall back to deterministic doc layout.
  const rects = new Map<string, Rect>();
  let measuredFromDom = false;
  if (typeof document !== "undefined" && typeof XMLSerializer !== "undefined") {
    const renderer = new FrameRenderer(frameId);
    renderer.host.style.cssText = `position:fixed;left:-30000px;top:0;width:${frame.width}px;height:${frame.height}px;pointer-events:none`;
    document.body.append(renderer.host);
    try {
      renderer.render(doc);
      const boardRect = renderer.host.getBoundingClientRect();
      if (boardRect.width > 0 && boardRect.height > 0) {
        measuredFromDom = true;
        const collect = (nodeId: string) => {
          const node = doc.nodes[nodeId];
          if (!node || node.hidden) return;
          const el = nodeId === frameId ? renderer.host : renderer.elementOf(nodeId);
          if (el) {
            const r = el.getBoundingClientRect();
            rects.set(nodeId, { x: r.left - boardRect.left, y: r.top - boardRect.top, width: r.width, height: r.height });
          }
          for (const childId of node.children) collect(childId);
        };
        collect(frameId);
        if (options.mode === "foreignObject") {
          const targetRect = rects.get(id) ?? { x: 0, y: 0, width: frame.width, height: frame.height };
          const w = Math.max(1, Math.ceil(targetRect.width));
          const h = Math.max(1, Math.ceil(targetRect.height));
          const bodyHtml = new XMLSerializer().serializeToString(renderer.elementOf(frameId)!);
          const svg = buildForeignObjectSvg({
            frameWidth: frame.width,
            frameHeight: frame.height,
            cropX: targetRect.x,
            cropY: targetRect.y,
            cropWidth: w,
            cropHeight: h,
            scale: 1,
            bodyHtml,
            background,
            fontFallback,
          });
          return { svg, width: w, height: h };
        }
      }
    } finally {
      renderer.host.remove();
    }
  }
  if (!measuredFromDom) {
    for (const [nodeId, rect] of estimateDocLayout(doc, frameId)) rects.set(nodeId, rect);
  }

  const originRect = rects.get(id) ?? { x: 0, y: 0, width: frame.width, height: frame.height };
  const width = Math.max(1, Math.ceil(originRect.width));
  const height = Math.max(1, Math.ceil(originRect.height));
  const defs: string[] = [];
  let defSeq = 0;

  interface InheritedText {
    readonly color: string;
    readonly fontFamily: string;
    readonly fontSize: number;
    readonly fontWeight: string;
    readonly fontStyle: string;
    readonly lineHeight: number;
    readonly textAlign: string;
  }

  const defaultText: InheritedText = {
    color: ROOT_STYLES.color ?? "#000000",
    fontFamily: fontFallback,
    fontSize: 16,
    fontWeight: "400",
    fontStyle: "normal",
    lineHeight: 24,
    textAlign: "left",
  };

  const renderNode = (nodeId: string, inherited: InheritedText, isExportRoot: boolean): string => {
    const node = doc.nodes[nodeId];
    if (!node || node.hidden) return "";
    const absRect = rects.get(nodeId);
    if (!absRect || absRect.width <= 0 || absRect.height <= 0) return "";
    const rect: Rect = { x: absRect.x - originRect.x, y: absRect.y - originRect.y, width: absRect.width, height: absRect.height };

    if (isSvgTag(node.tag)) {
      return serializeNativeSvgNode(doc, node, frameId, rect);
    }

    const s = resolveStyleTokens(node.styles, doc.tokens);
    const fontSize = parsePx(s["font-size"], inherited.fontSize);
    const nextText: InheritedText = {
      color: s.color ?? inherited.color,
      fontFamily: s["font-family"] ? `${s["font-family"]}, ${fontFallback}` : inherited.fontFamily,
      fontSize,
      fontWeight: s["font-weight"] ?? (node.tag === "strong" || node.tag === "b" ? "700" : inherited.fontWeight),
      fontStyle: s["font-style"] ?? inherited.fontStyle,
      lineHeight: parseUnitlessOrPx(s["line-height"], fontSize, inherited.lineHeight),
      textAlign: s["text-align"] ?? (node.tag === "button" ? "center" : inherited.textAlign),
    };

    const parts: string[] = [];
    const radii = parseRadii(s, rect.width, rect.height);
    const uniformRadius = radii.tl === radii.tr && radii.tr === radii.br && radii.br === radii.bl;

    // Background fill (solid color or linear-gradient).
    let fill = "";
    const bgProp = s["background-image"] ?? s.background ?? s["background-color"];
    if (isExportRoot && nodeId === frameId) {
      if (background === "transparent") fill = "";
      else if (background !== "artboard") fill = background;
      else if (bgProp && !isTransparentColor(bgProp)) fill = bgProp;
      else fill = DEFAULT_ARTBOARD_BG;
    } else if (bgProp && !isTransparentColor(bgProp)) {
      fill = bgProp;
    }
    if (fill.includes("linear-gradient(")) {
      defSeq += 1;
      const grad = parseLinearGradient(fill, `grad-${defSeq}`);
      if (grad) {
        defs.push(grad.def);
        fill = grad.fill;
      } else {
        fill = "";
      }
    }

    const topB = parseSideBorder(s, "top");
    const rightB = parseSideBorder(s, "right");
    const bottomB = parseSideBorder(s, "bottom");
    const leftB = parseSideBorder(s, "left");
    const uniformBorder = topB.width > 0 && topB.width === rightB.width && topB.width === bottomB.width && topB.width === leftB.width && topB.color === rightB.color && topB.color === bottomB.color && topB.color === leftB.color;

    if (fill || uniformBorder) {
      const strokeAttrs = uniformBorder ? ` stroke="${escapeXml(topB.color)}" stroke-width="${topB.width}"` : "";
      const fillAttr = fill ? `fill="${escapeXml(fill)}"` : `fill="none"`;
      if (uniformRadius) {
        const rAttr = radii.tl > 0 ? ` rx="${radii.tl.toFixed(2)}" ry="${radii.tl.toFixed(2)}"` : "";
        parts.push(`<rect x="${rect.x.toFixed(2)}" y="${rect.y.toFixed(2)}" width="${rect.width.toFixed(2)}" height="${rect.height.toFixed(2)}"${rAttr} ${fillAttr}${strokeAttrs}/>`);
      } else {
        parts.push(`<path d="${roundedRectPath(rect.x, rect.y, rect.width, rect.height, radii)}" ${fillAttr}${strokeAttrs}/>`);
      }
    }

    // Individual side borders when asymmetric (e.g. border-bottom: 1px solid #e2e4e8).
    if (!uniformBorder) {
      if (topB.width > 0) parts.push(`<line x1="${rect.x.toFixed(2)}" y1="${(rect.y + topB.width / 2).toFixed(2)}" x2="${(rect.x + rect.width).toFixed(2)}" y2="${(rect.y + topB.width / 2).toFixed(2)}" stroke="${escapeXml(topB.color)}" stroke-width="${topB.width}"/>`);
      if (bottomB.width > 0) parts.push(`<line x1="${rect.x.toFixed(2)}" y1="${(rect.y + rect.height - bottomB.width / 2).toFixed(2)}" x2="${(rect.x + rect.width).toFixed(2)}" y2="${(rect.y + rect.height - bottomB.width / 2).toFixed(2)}" stroke="${escapeXml(bottomB.color)}" stroke-width="${bottomB.width}"/>`);
      if (leftB.width > 0) parts.push(`<line x1="${(rect.x + leftB.width / 2).toFixed(2)}" y1="${rect.y.toFixed(2)}" x2="${(rect.x + leftB.width / 2).toFixed(2)}" y2="${(rect.y + rect.height).toFixed(2)}" stroke="${escapeXml(leftB.color)}" stroke-width="${leftB.width}"/>`);
      if (rightB.width > 0) parts.push(`<line x1="${(rect.x + rect.width - rightB.width / 2).toFixed(2)}" y1="${rect.y.toFixed(2)}" x2="${(rect.x + rect.width - rightB.width / 2).toFixed(2)}" y2="${(rect.y + rect.height).toFixed(2)}" stroke="${escapeXml(rightB.color)}" stroke-width="${rightB.width}"/>`);
    }

    // Text content.
    if (node.children.length === 0 && node.text) {
      const padL = parsePx(s["padding-left"] ?? s.padding, 0);
      const padR = parsePx(s["padding-right"] ?? s.padding, 0);
      const padT = parsePx(s["padding-top"] ?? s.padding, 0);
      const anchor = nextText.textAlign === "center" ? "middle" : nextText.textAlign === "right" || nextText.textAlign === "end" ? "end" : "start";
      const textX = anchor === "middle" ? rect.x + rect.width / 2 : anchor === "end" ? rect.x + rect.width - padR : rect.x + padL;
      const lines = node.text.split("\n");
      const baselineY = rect.y + padT + nextText.fontSize * 0.85;
      const fontFamilyAttr = escapeXml(nextText.fontFamily.replace(/"/g, "'"));
      const tspans = lines.map((line, idx) =>
        `<tspan x="${textX.toFixed(2)}"${idx > 0 ? ` dy="${nextText.lineHeight.toFixed(2)}"` : ""}>${escapeXml(line)}</tspan>`
      ).join("");
      parts.push(`<text x="${textX.toFixed(2)}" y="${baselineY.toFixed(2)}" fill="${escapeXml(nextText.color)}" font-family="${fontFamilyAttr}" font-size="${nextText.fontSize}" font-weight="${escapeXml(nextText.fontWeight)}"${nextText.fontStyle !== "normal" ? ` font-style="${escapeXml(nextText.fontStyle)}"` : ""} text-anchor="${anchor}">${tspans}</text>`);
    }

    // Child layers (with clipPath when overflow is hidden).
    if (node.children.length > 0) {
      const childMarkup = node.children.map((childId) => renderNode(childId, nextText, false)).filter(Boolean).join("");
      if (childMarkup) {
        if (s.overflow === "hidden" || nodeId === frameId) {
          defSeq += 1;
          const clipId = `clip-${defSeq}`;
          const clipShape = uniformRadius
            ? `<rect x="${rect.x.toFixed(2)}" y="${rect.y.toFixed(2)}" width="${rect.width.toFixed(2)}" height="${rect.height.toFixed(2)}"${radii.tl > 0 ? ` rx="${radii.tl.toFixed(2)}" ry="${radii.tl.toFixed(2)}"` : ""}/>`
            : `<path d="${roundedRectPath(rect.x, rect.y, rect.width, rect.height, radii)}"/>`;
          defs.push(`<clipPath id="${clipId}">${clipShape}</clipPath>`);
          parts.push(`<g clip-path="url(#${clipId})">${childMarkup}</g>`);
        } else {
          parts.push(childMarkup);
        }
      }
    }

    const opacityAttr = s.opacity && s.opacity !== "1" ? ` opacity="${escapeXml(s.opacity)}"` : "";
    const content = parts.join("");
    if (!content) return "";
    return `<g data-layer-id="${escapeXml(node.id)}"${node.name ? ` data-name="${escapeXml(node.name)}"` : ""}${opacityAttr}>${content}</g>`;
  };

  const body = renderNode(id, defaultText, true);
  const defsTag = defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${defsTag}${body}</svg>`;
  return { svg, width, height };
}
