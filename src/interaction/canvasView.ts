import { type Camera, type Point, type Rect, unionRects, wheelZooms } from "../renderer/camera.ts";
import { CameraController } from "../renderer/cameraController.ts";
import { Stage } from "../renderer/stage.ts";
import type { Editor } from "../state/editor.ts";
import { Overlay } from "./overlay.ts";
import { PointerEngine } from "./pointerEngine.ts";
import { TextEditor } from "./textEdit.ts";

/** Joins the canvas parts that live outside React: camera, artboards, overlay, pointer and text input. */
export class CanvasView {
  readonly editor: Editor;
  readonly viewport: HTMLElement;
  readonly stage: Stage;
  readonly camera: CameraController;
  readonly overlay: Overlay;
  readonly text: TextEditor;
  private readonly pointer: PointerEngine;
  private readonly cleanup: (() => void)[] = [];
  private pageId = "";
  /** The camera that `fitPage` chose. Another object means that a person has moved it since. */
  private fitted: Camera | null = null;

  constructor(editor: Editor, viewport: HTMLElement, world: HTMLElement, overlayRoot: HTMLElement) {
    this.editor = editor;
    this.viewport = viewport;
    this.stage = new Stage(world);
    this.camera = new CameraController(world);
    this.overlay = new Overlay(overlayRoot, viewport, this.stage, editor, () => this.camera.camera.z);
    this.text = new TextEditor(this);
    this.pointer = new PointerEngine(this);
    editor.onPulse = (ids) => this.overlay.pulse(ids);
    this.cleanup.push(this.camera.onChange(this.overlay.invalidate), editor.subscribe(() => this.sync()));
    // A dock or a rotated phone changes the view. Until the person moves the camera, everything stays in sight.
    const resize = new ResizeObserver(() => {
      if (this.fitted === this.camera.camera) this.fitPage();
      this.overlay.invalidate();
    });
    resize.observe(viewport);
    viewport.addEventListener("wheel", this.onWheel, { passive: false });
    this.cleanup.push(() => resize.disconnect(), () => viewport.removeEventListener("wheel", this.onWheel));
    this.sync();
    this.fitPage();
  }

  destroy(): void {
    this.text.finish();
    this.pointer.destroy();
    this.camera.destroy();
    for (const stop of this.cleanup) stop();
    this.overlay.destroy();
    this.stage.destroy();
  }

  /** Browser window coordinates to coordinates inside the viewport. */
  local(client: Point): Point {
    const rect = this.viewport.getBoundingClientRect();
    return { x: client.x - rect.left, y: client.y - rect.top };
  }

  private sync(): void {
    const { doc, pageId, editingId } = this.editor.state;
    if (this.text.active && editingId === null) this.text.finish(false);
    const opened = pageId !== this.pageId;
    if (this.stage.doc !== doc || opened) this.stage.render(doc, pageId);
    this.pageId = pageId;
    if (opened) this.fitPage();
    this.overlay.invalidate();
  }

  editText(id: string): boolean {
    return this.text.start(id);
  }

  private pageRects(ids?: readonly string[]): Rect[] {
    const { doc, pageId } = this.editor.state;
    const page = doc.pages.find((item) => item.id === pageId);
    return (page?.frameIds ?? []).filter((id) => !ids || ids.includes(id)).map((id) => doc.frames[id]!).filter(Boolean);
  }
  private view() {
    return { width: this.viewport.clientWidth, height: this.viewport.clientHeight };
  }
  private readonly insets = { top: 56, right: 40, bottom: 128, left: 40 };

  fitPage(animate = false): void {
    const bounds = unionRects(this.pageRects());
    if (bounds) {
      this.camera.fit(bounds, this.view(), this.insets, { animate });
      if (!animate) this.fitted = this.camera.camera;
    } else this.camera.set({ x: this.viewport.clientWidth / 2 - 200, y: 120, z: 1 });
  }

  /** Brings the selected layers, or everything, into view. */
  fitSelection(ids: readonly string[] = this.editor.state.selection): void {
    const rects = ids.map((id) => this.overlay.rectOf(id)).filter((rect) => rect !== null);
    const { x, y, z } = this.camera.camera;
    const bounds = unionRects(rects.map((rect) => ({ x: (rect.x - x) / z, y: (rect.y - y) / z, width: rect.width / z, height: rect.height / z })));
    if (bounds) this.camera.fit(bounds, this.view(), this.insets, { maxZoom: 2, animate: true });
    else this.fitPage(true);
  }

  /** Moves the camera only if the layer is outside the view. */
  reveal(id: string): void {
    const rect = this.overlay.rectOf(id);
    const { width, height } = this.view();
    if (rect && (rect.x > width - 40 || rect.y > height - 40 || rect.x + rect.width < 40 || rect.y + rect.height < 40)) this.fitSelection([id]);
  }

  zoomBy(factor: number): void {
    this.zoomTo(this.camera.camera.z * factor);
  }
  zoomTo(z: number): void {
    const { width, height } = this.view();
    this.camera.zoomTo(z, { x: width / 2, y: height / 2 });
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport.clientHeight : 1;
    if (wheelZooms(event as WheelEvent & { wheelDeltaY?: number }, this.editor.state.wheelMode)) {
      const delta = Math.max(-80, Math.min(80, (event.deltaY || event.deltaX) * unit));
      const speed = event.ctrlKey && Math.abs(event.deltaY) < 50 ? 0.01 : 0.0025;
      this.camera.zoomTo(this.camera.camera.z * Math.exp(-delta * speed), this.local({ x: event.clientX, y: event.clientY }));
      return;
    }
    const sideways = event.shiftKey && event.deltaX === 0;
    this.camera.pan(-(sideways ? event.deltaY : event.deltaX) * unit, sideways ? 0 : -event.deltaY * unit);
  };
}
