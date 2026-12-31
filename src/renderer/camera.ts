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

export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
export const toCanvas = (camera: Camera, point: Point): Point => ({ x: (point.x - camera.x) / camera.z, y: (point.y - camera.y) / camera.z });
export const panBy = (camera: Camera, dx: number, dy: number): Camera => ({ ...camera, x: camera.x + dx, y: camera.y + dy });

/** Zooms so that the canvas point under `anchor` stays under it. */
export function zoomAt(camera: Camera, anchor: Point, z: number): Camera {
  const next = clampZoom(z);
  const at = toCanvas(camera, anchor);
  return { x: anchor.x - at.x * next, y: anchor.y - at.y * next, z: next };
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
