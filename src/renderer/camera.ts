export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Rect extends Point {
  readonly width: number;
  readonly height: number;
}
/** A canvas point `p` is on screen at `p * z + (x, y)`. */
export interface Camera extends Point {
  readonly z: number;
}
export interface Insets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

const MAX_WHEEL_EXPONENT = 0.35;

export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number.isFinite(z) ? z : 1));
export const toCanvas = (camera: Camera, point: Point): Point => ({ x: (point.x - camera.x) / camera.z, y: (point.y - camera.y) / camera.z });
export const toScreen = (camera: Camera, point: Point): Point => ({ x: point.x * camera.z + camera.x, y: point.y * camera.z + camera.y });
export const panBy = (camera: Camera, dx: number, dy: number): Camera => ({ ...camera, x: camera.x + dx, y: camera.y + dy });

/** Returns the visible viewport rectangle expressed in canvas coordinates. */
export function viewportRectInCanvas(camera: Camera, view: { readonly width: number; readonly height: number }): Rect {
  const z = camera.z || 1;
  return {
    x: -camera.x / z,
    y: -camera.y / z,
    width: Math.max(1, view.width) / z,
    height: Math.max(1, view.height) / z,
  };
}

/** Zooms so that the canvas point under `anchor` stays under it. */
export function zoomAt(camera: Camera, anchor: Point, z: number): Camera {
  const next = clampZoom(z);
  const at = toCanvas(camera, anchor);
  return { x: anchor.x - at.x * next, y: anchor.y - at.y * next, z: next };
}

/**
 * Computes a smooth, inertia-clamped multiplicative zoom factor for wheel/pinch events.
 * Guards non-finite deltas and bounds single-event spikes to `[exp(-0.35), exp(0.35)]` (`~0.70x–1.42x`).
 */
export function wheelZoomFactor(
  event: { readonly deltaY: number; readonly deltaX: number; readonly deltaMode: number; readonly ctrlKey: boolean },
  viewportHeight = 800,
): number {
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewportHeight : 1;
  const raw = (event.deltaY || event.deltaX) * unit;
  if (!Number.isFinite(raw) || raw === 0) return 1;
  const delta = Math.max(-80, Math.min(80, raw));
  const speed = event.ctrlKey && Math.abs(event.deltaY) < 50 ? 0.01 : 0.0025;
  const exponent = Math.max(-MAX_WHEEL_EXPONENT, Math.min(MAX_WHEEL_EXPONENT, -delta * speed));
  return Math.exp(exponent);
}

export function unionRects(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null;
  const x = Math.min(...rects.map((rect) => rect.x));
  const y = Math.min(...rects.map((rect) => rect.y));
  return { x, y, width: Math.max(...rects.map((rect) => rect.x + rect.width)) - x, height: Math.max(...rects.map((rect) => rect.y + rect.height)) - y };
}

/** Centres `bounds` in the free part of the view. Never larger than `maxZoom`. */
export function fitCamera(bounds: Rect, view: { readonly width: number; readonly height: number }, insets: Insets, maxZoom = 1): Camera {
  const width = Math.max(40, view.width - insets.left - insets.right);
  const height = Math.max(40, view.height - insets.top - insets.bottom);
  const z = clampZoom(Math.min(maxZoom, width / Math.max(1, bounds.width), height / Math.max(1, bounds.height)));
  return { x: insets.left + (width - bounds.width * z) / 2 - bounds.x * z, y: insets.top + (height - bounds.height * z) / 2 - bounds.y * z, z };
}

export type WheelMode = "auto" | "zoom" | "pan";

/**
 * Whether a wheel event means zoom. Pinch arrives as Ctrl+wheel. No event tells a mouse from a trackpad for certain, so
 * "auto" looks for the fixed steps of a notched wheel, and a setting overrides the guess.
 */
export function wheelZooms(event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; deltaMode: number; deltaX: number; deltaY: number; wheelDeltaY?: number }, mode: WheelMode): boolean {
  if (event.ctrlKey || event.metaKey) return true;
  if (mode !== "auto") return mode === "zoom" && !event.shiftKey;
  if (event.shiftKey || event.deltaX !== 0) return false;
  if (event.deltaMode !== 0) return true;
  const steps = event.wheelDeltaY ?? 0;
  return steps !== 0 && steps % 120 === 0 && steps !== -3 * event.deltaY;
}

export interface DotGridOptions {
  /** Base spacing in canvas pixels (default `20`). Adapts by powers of two across zoom levels. */
  readonly baseStep?: number;
  /** Minimum screen spacing in px before doubling the canvas step (default `14`). */
  readonly minScreenStep?: number;
  /** Maximum screen spacing in px before halving the canvas step (default `40`). */
  readonly maxScreenStep?: number;
  /** Dot radius in screen px (default `1`). */
  readonly dotRadius?: number;
  /** CSS color expression for dots (default `"var(--line-strong, rgb(18 20 24 / 0.18))"`). */
  readonly color?: string;
}

export interface DotGridMetrics {
  /** Effective spacing in canvas px (power-of-two multiple of `baseStep`). */
  readonly canvasStep: number;
  /** Effective spacing in screen px (`canvasStep * camera.z`). */
  readonly screenStep: number;
  /** Phase-locked X origin offset in screen px within `[0, screenStep)`. */
  readonly offsetX: number;
  /** Phase-locked Y origin offset in screen px within `[0, screenStep)`. */
  readonly offsetY: number;
  /** Suggested subtle dot opacity (fades gently at extreme zoom-out). */
  readonly opacity: number;
}

/**
 * Computes adaptive, phase-locked dot-grid spacing and screen offsets for any camera zoom (`5%–800%`).
 */
export function computeDotGrid(camera: Camera, options: DotGridOptions = {}): DotGridMetrics {
  const baseStep = Math.max(1, options.baseStep ?? 20);
  const minScreen = Math.max(4, options.minScreenStep ?? 14);
  const maxScreen = Math.max(minScreen * 2, options.maxScreenStep ?? 40);
  const z = clampZoom(camera.z);

  let canvasStep = baseStep;
  while (canvasStep * z < minScreen) canvasStep *= 2;
  while (canvasStep * z > maxScreen && canvasStep > 1) canvasStep /= 2;

  const screenStep = canvasStep * z;
  const mod = (value: number, step: number) => ((value % step) + step) % step;
  const opacity = z < 0.12 ? Math.max(0.35, z / 0.12) : 1;
  return {
    canvasStep,
    screenStep,
    offsetX: mod(camera.x, screenStep),
    offsetY: mod(camera.y, screenStep),
    opacity,
  };
}

/** Returns ready-to-apply CSS background properties for a subtle canvas dot-grid. */
export function dotGridStyle(camera: Camera, options: DotGridOptions = {}): {
  readonly backgroundImage: string;
  readonly backgroundSize: string;
  readonly backgroundPosition: string;
} {
  const metrics = computeDotGrid(camera, options);
  const radius = Math.max(0.5, options.dotRadius ?? 1);
  const color = options.color ?? "var(--line-strong, rgb(18 20 24 / 0.18))";
  const step = `${metrics.screenStep.toFixed(2)}px`;
  return {
    backgroundImage: `radial-gradient(circle, ${color} ${radius}px, transparent ${radius}px)`,
    backgroundSize: `${step} ${step}`,
    backgroundPosition: `${metrics.offsetX.toFixed(2)}px ${metrics.offsetY.toFixed(2)}px`,
  };
}
