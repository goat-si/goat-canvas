import { type Camera, fitCamera, type Insets, panBy, type Point, type Rect, zoomAt } from "./camera.ts";

const prefersReducedMotion = (): boolean =>
  (typeof document !== "undefined" && document.documentElement.dataset.reducedMotion === "true") ||
  (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);

const sameCamera = (a: Camera, b: Camera): boolean => a.x === b.x && a.y === b.y && a.z === b.z;

/** Holds the camera outside React and writes it to the world element, at most once a frame. */
export class CameraController {
  camera: Camera = { x: 0, y: 0, z: 1 };
  drawn: Camera = this.camera;
  /** Increments on every user-initiated camera move, excluding automatic camera framing (such as inline text zoom). */
  userMoveSeq = 0;
  private readonly world: HTMLElement;
  private readonly listeners = new Set<(camera: Camera) => void>();
  private frame = 0;
  private glide = 0;
  private settle: ReturnType<typeof setTimeout> | undefined;

  constructor(world: HTMLElement) {
    this.world = world;
  }

  onChange(listener: (camera: Camera) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  set(camera: Camera, options: { readonly auto?: boolean } = {}): void {
    cancelAnimationFrame(this.glide);
    if (sameCamera(this.camera, camera)) return;
    if (!options.auto) this.userMoveSeq += 1;
    this.place(camera);
  }
  pan(dx: number, dy: number): void {
    this.set(panBy(this.camera, dx, dy));
  }
  zoomTo(z: number, anchor: Point, options: { readonly animate?: boolean; readonly auto?: boolean } = {}): void {
    const target = zoomAt(this.camera, anchor, z);
    if (options.animate) this.animateTo(target, { auto: options.auto });
    else this.set(target, { auto: options.auto });
  }

  /** Smoothly zooms to 100% keeping the viewport center anchored. */
  zoomTo100(view: { readonly width: number; readonly height: number }, options: { readonly animate?: boolean } = {}): void {
    this.zoomTo(1, { x: view.width / 2, y: view.height / 2 }, options);
  }

  /** Centers `canvasPoint` inside `view` at the current zoom level (used by minimap click/drag-to-pan). */
  panToCanvasPoint(canvasPoint: Point, view: { readonly width: number; readonly height: number }, options: { readonly animate?: boolean } = {}): void {
    const z = this.camera.z;
    const target: Camera = { x: view.width / 2 - canvasPoint.x * z, y: view.height / 2 - canvasPoint.y * z, z };
    if (options.animate) this.animateTo(target);
    else this.set(target);
  }

  /** Smoothly eases the camera to `target`, honoring `prefers-reduced-motion`. */
  animateTo(target: Camera, options: { readonly durationMs?: number; readonly auto?: boolean } = {}): void {
    if (sameCamera(this.camera, target)) return;
    if (!options.auto) this.userMoveSeq += 1;
    if (prefersReducedMotion()) {
      cancelAnimationFrame(this.glide);
      this.place(target);
      return;
    }
    cancelAnimationFrame(this.glide);
    const from = this.camera;
    const start = performance.now();
    const duration = Math.max(1, options.durationMs ?? 220);
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      if (t >= 1) {
        this.place(target);
        return;
      }
      const ease = 1 - (1 - t) ** 3;
      this.place({
        x: from.x + (target.x - from.x) * ease,
        y: from.y + (target.y - from.y) * ease,
        z: from.z + (target.z - from.z) * ease,
      });
      this.glide = requestAnimationFrame(tick);
    };
    this.glide = requestAnimationFrame(tick);
  }

  fit(bounds: Rect, view: { width: number; height: number }, insets: Insets, options: { maxZoom?: number; animate?: boolean } = {}): void {
    const target = fitCamera(bounds, view, insets, options.maxZoom);
    if (!options.animate) {
      this.set(target);
      return;
    }
    this.animateTo(target);
  }

  destroy(): void {
    cancelAnimationFrame(this.frame);
    cancelAnimationFrame(this.glide);
    clearTimeout(this.settle);
    this.listeners.clear();
  }

  private place(camera: Camera): void {
    this.camera = camera;
    if (!this.frame) this.frame = requestAnimationFrame(() => this.write());
  }

  private write(): void {
    this.frame = 0;
    this.drawn = this.camera;
    const { x, y, z } = this.drawn;
    // A moving layer is cheap but keeps its old pixels, so the hint goes away as soon as the camera rests.
    this.world.style.willChange = "transform";
    clearTimeout(this.settle);
    this.settle = setTimeout(() => this.world.style.removeProperty("will-change"), 140);
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
    this.world.style.setProperty("--inverse-zoom", String(1 / z));
    for (const listener of this.listeners) listener(this.camera);
  }
}
