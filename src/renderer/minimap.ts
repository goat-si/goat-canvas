import { type Camera, type Point, type Rect, unionRects, viewportRectInCanvas } from "./camera.ts";

const SVG_NS = "http://www.w3.org/2000/svg";
const DEFAULT_WIDTH = 188;
const DEFAULT_HEIGHT = 124;
const DEFAULT_PADDING = 10;
const MIN_VIEWPORT_W = 8;
const MIN_VIEWPORT_H = 6;

export interface MinimapSize {
  readonly width: number;
  readonly height: number;
}

export interface MinimapFrameItem extends Rect {
  readonly id: string;
  readonly name?: string;
  readonly selected?: boolean;
}

export interface MinimapLayout {
  /** World bounding box in canvas coordinates (union of all artboards + viewport + margin). */
  readonly bounds: Rect;
  /** Uniform scale factor from canvas px to minimap px. */
  readonly scale: number;
  /** Minimap X coordinate corresponding to `bounds.x`. */
  readonly offsetX: number;
  /** Minimap Y coordinate corresponding to `bounds.y`. */
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
  readonly padding: number;
}

export interface MinimapProjectedFrame {
  readonly id: string;
  readonly rect: Rect;
  readonly name?: string;
  readonly selected?: boolean;
}

export interface MinimapProjection {
  readonly layout: MinimapLayout;
  readonly frames: readonly MinimapProjectedFrame[];
  /** Projected live viewport rectangle in minimap px (clamped to a minimum visible handle size). */
  readonly viewport: Rect;
}

/**
 * Computes a uniform, centered world-to-minimap projection covering all artboards and the live viewport.
 */
export function computeMinimapLayout(
  frames: readonly Rect[],
  viewportCanvasRect: Rect,
  size: MinimapSize,
  padding = DEFAULT_PADDING,
): MinimapLayout {
  const width = Math.max(16, size.width);
  const height = Math.max(16, size.height);
  const pad = Math.max(0, Math.min(padding, Math.min(width, height) / 3));
  const raw = unionRects([...frames, viewportCanvasRect]) ?? { x: 0, y: 0, width: 1000, height: 600 };
  const marginX = Math.max(60, raw.width * 0.08);
  const marginY = Math.max(60, raw.height * 0.08);
  const bounds: Rect = {
    x: raw.x - marginX,
    y: raw.y - marginY,
    width: Math.max(1, raw.width + marginX * 2),
    height: Math.max(1, raw.height + marginY * 2),
  };
  const innerW = Math.max(1, width - pad * 2);
  const innerH = Math.max(1, height - pad * 2);
  const scale = Math.min(innerW / bounds.width, innerH / bounds.height);
  const offsetX = pad + (innerW - bounds.width * scale) / 2;
  const offsetY = pad + (innerH - bounds.height * scale) / 2;
  return { bounds, scale, offsetX, offsetY, width, height, padding: pad };
}

/** Maps a canvas-space rectangle into minimap coordinates. */
export function projectRectToMinimap(layout: MinimapLayout, rect: Rect): Rect {
  return {
    x: layout.offsetX + (rect.x - layout.bounds.x) * layout.scale,
    y: layout.offsetY + (rect.y - layout.bounds.y) * layout.scale,
    width: Math.max(1, rect.width * layout.scale),
    height: Math.max(1, rect.height * layout.scale),
  };
}

/** Inverse-maps a minimap coordinate into a canvas-space point (for click/drag-to-pan). */
export function minimapPointToCanvas(layout: MinimapLayout, point: Point): Point {
  const safeScale = layout.scale > 0 ? layout.scale : 1;
  return {
    x: layout.bounds.x + (point.x - layout.offsetX) / safeScale,
    y: layout.bounds.y + (point.y - layout.offsetY) / safeScale,
  };
}

/**
 * Pure projection of all artboards and the current camera viewport into minimap coordinates.
 */
export function projectMinimap(
  frames: readonly MinimapFrameItem[],
  camera: Camera,
  viewportSize: MinimapSize,
  minimapSize: MinimapSize,
  padding = DEFAULT_PADDING,
  frozenLayout?: MinimapLayout,
): MinimapProjection {
  const viewCanvas = viewportRectInCanvas(camera, viewportSize);
  const layout = frozenLayout ?? computeMinimapLayout(frames, viewCanvas, minimapSize, padding);
  const projectedFrames = frames.map((frame) => ({
    id: frame.id,
    rect: projectRectToMinimap(layout, frame),
    ...(frame.name !== undefined ? { name: frame.name } : {}),
    ...(frame.selected !== undefined ? { selected: frame.selected } : {}),
  }));
  const rawViewport = projectRectToMinimap(layout, viewCanvas);
  // Guarantee a clickable/visible indicator even at 800% zoom.
  const vw = Math.max(MIN_VIEWPORT_W, rawViewport.width);
  const vh = Math.max(MIN_VIEWPORT_H, rawViewport.height);
  const viewport: Rect = {
    x: rawViewport.x + (rawViewport.width - vw) / 2,
    y: rawViewport.y + (rawViewport.height - vh) / 2,
    width: vw,
    height: vh,
  };
  return { layout, frames: projectedFrames, viewport };
}

export interface MinimapControllerOptions {
  readonly getFrames: () => readonly MinimapFrameItem[];
  readonly getCamera: () => Camera;
  readonly getViewportSize: () => MinimapSize;
  readonly onPanToCanvas: (point: Point) => void;
  readonly width?: number;
  readonly height?: number;
  readonly padding?: number;
}

/**
 * Lightweight SVG minimap controller living outside React. Renders all artboards + live viewport rect,
 * and supports smooth click/drag-to-pan without triggering React commits.
 */
export class MinimapController {
  readonly svg: SVGSVGElement;
  private readonly framesGroup: SVGGElement;
  private readonly viewportRect: SVGRectElement;
  private readonly options: MinimapControllerOptions;
  private readonly width: number;
  private readonly height: number;
  private readonly padding: number;
  private readonly frameEls = new Map<string, SVGRectElement>();
  private projection: MinimapProjection | null = null;
  private dragLayout: MinimapLayout | null = null;
  private dragPointerId = -1;
  private grabOffset: Point = { x: 0, y: 0 };

  constructor(container: HTMLElement, options: MinimapControllerOptions) {
    this.options = options;
    this.width = options.width ?? DEFAULT_WIDTH;
    this.height = options.height ?? DEFAULT_HEIGHT;
    this.padding = options.padding ?? DEFAULT_PADDING;

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "canvas-minimap");
    svg.setAttribute("data-testid", "canvas-minimap");
    svg.setAttribute("width", String(this.width));
    svg.setAttribute("height", String(this.height));
    svg.setAttribute("viewBox", `0 0 ${this.width} ${this.height}`);
    svg.setAttribute("role", "application");
    svg.setAttribute("aria-label", "Canvas minimap. Click or drag to pan.");
    svg.style.cssText = `display:block;width:${this.width}px;height:${this.height}px;border-radius:8px;background:var(--raised,#ffffff);box-shadow:var(--shadow-pop,0 0 0 0.5px rgb(18 20 24 / 0.18),0 4px 12px rgb(18 20 24 / 0.12));touch-action:none;user-select:none;cursor:grab`;

    this.framesGroup = document.createElementNS(SVG_NS, "g");
    this.framesGroup.setAttribute("data-minimap-frames", "");

    this.viewportRect = document.createElementNS(SVG_NS, "rect");
    this.viewportRect.setAttribute("data-testid", "minimap-viewport");
    this.viewportRect.setAttribute("rx", "2");
    this.viewportRect.setAttribute("fill", "var(--select-soft, rgb(20 99 230 / 0.14))");
    this.viewportRect.setAttribute("stroke", "var(--select, #1463e6)");
    this.viewportRect.setAttribute("stroke-width", "1.25");

    svg.append(this.framesGroup, this.viewportRect);
    container.append(svg);
    this.svg = svg;

    svg.addEventListener("pointerdown", this.onPointerDown);
    svg.addEventListener("pointermove", this.onPointerMove);
    svg.addEventListener("pointerup", this.onPointerUp);
    svg.addEventListener("pointercancel", this.onPointerUp);
    this.update();
  }

  getProjection(): MinimapProjection | null {
    return this.projection;
  }

  update(): void {
    const projection = projectMinimap(
      this.options.getFrames(),
      this.options.getCamera(),
      this.options.getViewportSize(),
      { width: this.width, height: this.height },
      this.padding,
      this.dragLayout ?? undefined,
    );
    this.projection = projection;

    const activeIds = new Set<string>();
    for (const frame of projection.frames) {
      activeIds.add(frame.id);
      let el = this.frameEls.get(frame.id);
      if (!el) {
        el = document.createElementNS(SVG_NS, "rect");
        el.setAttribute("data-minimap-frame", frame.id);
        el.setAttribute("rx", "1.5");
        this.framesGroup.append(el);
        this.frameEls.set(frame.id, el);
      }
      el.setAttribute("x", frame.rect.x.toFixed(2));
      el.setAttribute("y", frame.rect.y.toFixed(2));
      el.setAttribute("width", frame.rect.width.toFixed(2));
      el.setAttribute("height", frame.rect.height.toFixed(2));
      el.setAttribute("fill", frame.selected ? "var(--select-soft, rgb(20 99 230 / 0.2))" : "var(--well, #ebecef)");
      el.setAttribute("stroke", frame.selected ? "var(--select, #1463e6)" : "var(--line-strong, rgb(18 20 24 / 0.28))");
      el.setAttribute("stroke-width", frame.selected ? "1.25" : "0.75");
    }
    for (const [id, el] of this.frameEls) {
      if (activeIds.has(id)) continue;
      el.remove();
      this.frameEls.delete(id);
    }

    const vp = projection.viewport;
    this.viewportRect.setAttribute("x", vp.x.toFixed(2));
    this.viewportRect.setAttribute("y", vp.y.toFixed(2));
    this.viewportRect.setAttribute("width", vp.width.toFixed(2));
    this.viewportRect.setAttribute("height", vp.height.toFixed(2));
  }

  destroy(): void {
    this.svg.removeEventListener("pointerdown", this.onPointerDown);
    this.svg.removeEventListener("pointermove", this.onPointerMove);
    this.svg.removeEventListener("pointerup", this.onPointerUp);
    this.svg.removeEventListener("pointercancel", this.onPointerUp);
    this.svg.remove();
    this.frameEls.clear();
  }

  private localPoint(event: PointerEvent): Point {
    const rect = this.svg.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return { x: event.clientX, y: event.clientY };
    return {
      x: ((event.clientX - rect.left) / rect.width) * this.width,
      y: ((event.clientY - rect.top) / rect.height) * this.height,
    };
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    if (!this.projection) this.update();
    const proj = this.projection;
    if (!proj) return;

    this.dragPointerId = event.pointerId;
    this.dragLayout = proj.layout;
    this.svg.style.cursor = "grabbing";
    if (typeof this.svg.setPointerCapture === "function") {
      try {
        this.svg.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may not have an active pointerId.
      }
    }

    const pt = this.localPoint(event);
    const vp = proj.viewport;
    const insideVp = pt.x >= vp.x && pt.x <= vp.x + vp.width && pt.y >= vp.y && pt.y <= vp.y + vp.height;
    if (insideVp) {
      this.grabOffset = { x: vp.x + vp.width / 2 - pt.x, y: vp.y + vp.height / 2 - pt.y };
    } else {
      this.grabOffset = { x: 0, y: 0 };
      this.panFromMinimapPoint(pt);
    }
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (this.dragPointerId !== event.pointerId || !this.dragLayout) return;
    event.stopPropagation();
    this.panFromMinimapPoint(this.localPoint(event));
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (this.dragPointerId !== event.pointerId) return;
    event.stopPropagation();
    if (typeof this.svg.hasPointerCapture === "function" && this.svg.hasPointerCapture(event.pointerId)) {
      this.svg.releasePointerCapture(event.pointerId);
    }
    this.dragPointerId = -1;
    this.dragLayout = null;
    this.svg.style.cursor = "grab";
    this.update();
  };

  private panFromMinimapPoint(pt: Point): void {
    const layout = this.dragLayout ?? this.projection?.layout;
    if (!layout) return;
    const targetCanvas = minimapPointToCanvas(layout, { x: pt.x + this.grabOffset.x, y: pt.y + this.grabOffset.y });
    this.options.onPanToCanvas(targetCanvas);
    this.update();
  }
}
