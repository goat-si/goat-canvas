import { type Camera, fitCamera, type Insets, panBy, type Point, type Rect, zoomAt } from "./camera.ts";

/** Holds the camera outside React and writes it to the world element, at most once a frame. */
export class CameraController {
  camera: Camera = { x: 0, y: 0, z: 1 };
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

  set(camera: Camera): void {
    cancelAnimationFrame(this.glide);
    this.place(camera);
  }
  pan(dx: number, dy: number): void {
    this.set(panBy(this.camera, dx, dy));
  }
  zoomTo(z: number, anchor: Point): void {
    this.set(zoomAt(this.camera, anchor, z));
  }

  fit(bounds: Rect, view: { width: number; height: number }, insets: Insets, options: { maxZoom?: number; animate?: boolean } = {}): void {
    const target = fitCamera(bounds, view, insets, options.maxZoom);
    if (!options.animate || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      this.set(target);
      return;
    }
    cancelAnimationFrame(this.glide);
    const from = this.camera;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / 220);
      const ease = 1 - (1 - t) ** 3;
      this.place({ x: from.x + (target.x - from.x) * ease, y: from.y + (target.y - from.y) * ease, z: from.z + (target.z - from.z) * ease });
      if (t < 1) this.glide = requestAnimationFrame(tick);
    };
    this.glide = requestAnimationFrame(tick);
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
    const { x, y, z } = this.camera;
    // A moving layer is cheap but keeps its old pixels, so the hint goes away as soon as the camera rests.
    this.world.style.willChange = "transform";
    clearTimeout(this.settle);
    this.settle = setTimeout(() => this.world.style.removeProperty("will-change"), 140);
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
    this.world.style.setProperty("--inverse-zoom", String(1 / z));
    for (const listener of this.listeners) listener(this.camera);
  }
}
