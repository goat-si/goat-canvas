import { MONO, SANS } from "../core/baseline.ts";
import { DEFAULT_ARTBOARD_BG, drawVector, escapeXml, isTransparentColor, parsePx, parseUnitlessOrPx } from "./vector.ts";
import { resolveStyleTokens } from "../core/tokens.ts";
import { isInside, rootIdOf } from "../core/tree.ts";
import type { CanvasDoc } from "../core/types.ts";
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
const escapeCss = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");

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
  readonly scale: number;
  readonly bodyHtml: string;
  /** The exact size of the picture. Without it, the size of the crop at this scale. */
  readonly outWidth?: number;
  readonly outHeight?: number;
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
  const outW = params.outWidth ?? Math.max(1, Math.round(cropWidth * scale));
  const outH = params.outHeight ?? Math.max(1, Math.round(cropHeight * scale));
  // A size in whole pixels can be a little off the proportions of the crop. Stretching avoids an empty edge.
  const stretch = params.outWidth === undefined ? "" : ' preserveAspectRatio="none"';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}"${stretch} viewBox="${cropX} ${cropY} ${cropWidth} ${cropHeight}"><foreignObject x="0" y="0" width="${frameWidth}" height="${frameHeight}"><div xmlns="http://www.w3.org/1999/xhtml" style="width:${frameWidth}px;height:${frameHeight}px;background:${escapeXml(wrapperBg)}"><style>${css}</style>${bodyHtml}</div></foreignObject></svg>`;
}

/**
 * Computes deterministic layer bounding rects in artboard-local coordinates purely from `CanvasDoc`.
 * Used as fallback when DOM layout metrics are unavailable (e.g. Node/SSR/happy-dom).
 */
export function estimateDocLayout(doc: CanvasDoc, frameId: string): Map<string, Rect> {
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

/** Writes down what an artboard takes from around it, so that it looks the same inside a picture. */
export function prepareForPicture(doc: CanvasDoc, frameId: string, rootEl: Element, fontFallback = SANS): void {
  inlineComputedFonts(rootEl, fontFallback);
  const rootNode = doc.nodes[frameId];
  if (rootEl instanceof HTMLElement && rootNode && !hasExplicitBg(resolveStyleTokens(rootNode.styles, doc.tokens))) {
    rootEl.style.backgroundColor = DEFAULT_ARTBOARD_BG;
  }
}

/** Isolates a sub-layer inside its artboard by hiding non-target elements without altering layout geometry. */
export function applyTransparentIsolation(doc: CanvasDoc, rootEl: Element, frameId: string, targetId: string): void {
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
          // Layers inside follow it, unless the design hides them.
          if (layerId === targetId && !el.style.visibility) el.style.visibility = "visible";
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

export interface FrameLayoutMeasurement {
  readonly rects: ReadonlyMap<string, Rect>;
  readonly measured: boolean;
}

/**
 * Read-only DOM layout measurement for a frame in artboard-local coordinates.
 * Prefers a live mounted artboard host (unscaled by zoom), then an ephemeral off-screen `FrameRenderer`,
 * and falls back cleanly to deterministic `estimateDocLayout` with `measured: false` in headless/Node environments.
 */
export function measureFrameLayout(doc: CanvasDoc, frameId: string): FrameLayoutMeasurement {
  const frame = doc.frames[frameId];
  if (!frame) return { rects: new Map(), measured: false };

  const visible = new Set<string>();
  const collectVisible = (nodeId: string) => {
    const node = doc.nodes[nodeId];
    if (!node || node.hidden) return;
    visible.add(nodeId);
    for (const childId of node.children) collectVisible(childId);
  };
  collectVisible(frameId);

  const readShadow = (host: Element, shadow: ShadowRoot, scaleX: number, scaleY: number): Map<string, Rect> | null => {
    const boardRect = host.getBoundingClientRect();
    if (boardRect.width <= 0 || boardRect.height <= 0) return null;
    const rects = new Map<string, Rect>();
    if (visible.has(frameId)) rects.set(frameId, { x: 0, y: 0, width: frame.width, height: frame.height });
    for (const el of shadow.querySelectorAll("[data-layer-id]")) {
      const layerId = el.getAttribute("data-layer-id");
      if (!layerId || layerId === frameId || !visible.has(layerId)) continue;
      const r = el.getBoundingClientRect();
      rects.set(layerId, {
        x: Math.round(((r.left - boardRect.left) / scaleX) * 100) / 100,
        y: Math.round(((r.top - boardRect.top) / scaleY) * 100) / 100,
        width: Math.round((r.width / scaleX) * 100) / 100,
        height: Math.round((r.height / scaleY) * 100) / 100,
      });
    }
    return rects;
  };

  if (typeof document !== "undefined") {
    const hosts = document.querySelectorAll(".artboard-host[data-frame-id]");
    for (const host of hosts) {
      if (host.getAttribute("data-frame-id") !== frameId || !host.shadowRoot) continue;
      const boardRect = host.getBoundingClientRect();
      if (boardRect.width > 0 && boardRect.height > 0 && frame.width > 0 && frame.height > 0) {
        const rects = readShadow(host, host.shadowRoot, boardRect.width / frame.width, boardRect.height / frame.height);
        if (rects) return { rects, measured: true };
      }
    }

    if (typeof XMLSerializer !== "undefined" && document.body) {
      const renderer = new FrameRenderer(frameId);
      renderer.host.style.cssText = `position:fixed;left:-30000px;top:0;width:${frame.width}px;height:${frame.height}px;pointer-events:none`;
      document.body.append(renderer.host);
      try {
        renderer.render(doc);
        const rects = readShadow(renderer.host, renderer.shadow, 1, 1);
        if (rects) return { rects, measured: true };
      } finally {
        renderer.host.remove();
      }
    }
  }

  return { rects: estimateDocLayout(doc, frameId), measured: false };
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

  return drawVector(doc, id, frameId, rects, background, fontFallback);
}
