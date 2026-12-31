import { rootIdOf } from "../core/tree.ts";
import {
  type Camera, type DotGridOptions, dotGridStyle, type Point, type Rect, unionRects, wheelZoomFactor, wheelZooms,
} from "../renderer/camera.ts";
import { CameraController } from "../renderer/cameraController.ts";
import { MinimapController, type MinimapFrameItem } from "../renderer/minimap.ts";
import { Stage } from "../renderer/stage.ts";
import type { Editor } from "../state/editor.ts";
import { Overlay } from "./overlay.ts";
import { screenRectToCanvas } from "./snapGuides.ts";
import { PointerEngine } from "./pointerEngine.ts";
import { canEditText, TextEditor } from "./textEdit.ts";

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
  private dotGridEnabled = false;
  private dotGridOptions: DotGridOptions = {};

  constructor(editor: Editor, viewport: HTMLElement, world: HTMLElement, overlayRoot: HTMLElement) {
    this.editor = editor;
    this.viewport = viewport;
    this.stage = new Stage(world);
    this.camera = new CameraController(world);
    this.overlay = new Overlay(overlayRoot, viewport, this.stage, editor, () => this.camera.camera.z, () => this.camera.camera);
    this.text = new TextEditor(this);
    this.pointer = new PointerEngine(this);
    editor.onPulse = (ids) => this.overlay.pulse(ids);
    this.cleanup.push(
      this.camera.onChange((cam) => {
        this.overlay.invalidate();
        this.applyDotGrid(cam);
      }),
      editor.subscribe(() => this.sync()),
    );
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

  get dotGrid(): boolean {
    return this.dotGridEnabled;
  }

  /** Toggles an optional subtle phase-locked dot-grid on the viewport without touching global styles. */
  setDotGrid(enabled: boolean, options?: DotGridOptions): void {
    this.dotGridEnabled = enabled;
    if (options) this.dotGridOptions = options;
    this.applyDotGrid(this.camera.camera);
  }

  private applyDotGrid(camera: Camera): void {
    if (!this.dotGridEnabled) {
      if (this.viewport.style.backgroundImage) {
        this.viewport.style.removeProperty("background-image");
        this.viewport.style.removeProperty("background-size");
        this.viewport.style.removeProperty("background-position");
      }
      return;
    }
    const style = dotGridStyle(camera, this.dotGridOptions);
    this.viewport.style.backgroundImage = style.backgroundImage;
    this.viewport.style.backgroundSize = style.backgroundSize;
    this.viewport.style.backgroundPosition = style.backgroundPosition;
  }

  /** Mounts a live SVG minimap synced to this view's camera and artboards. Returns the controller for disposal. */
  attachMinimap(container: HTMLElement, options: { readonly width?: number; readonly height?: number; readonly padding?: number } = {}): MinimapController {
    const controller = new MinimapController(container, {
      ...options,
      getFrames: (): MinimapFrameItem[] => {
        const { doc, pageId, selection } = this.editor.state;
        const page = doc.pages.find((item) => item.id === pageId);
        return (page?.frameIds ?? [])
          .map((id) => doc.frames[id])
          .filter((frame): frame is NonNullable<typeof frame> => Boolean(frame && !doc.nodes[frame.id]?.hidden))
          .map((frame) => ({
            id: frame.id,
            x: frame.x,
            y: frame.y,
            width: frame.width,
            height: frame.height,
            name: doc.nodes[frame.id]?.name,
            selected: selection.includes(frame.id),
          }));
      },
      getCamera: () => this.camera.camera,
      getViewportSize: () => this.view(),
      onPanToCanvas: (point) => this.camera.panToCanvasPoint(point, this.view()),
    });
    const stopCam = this.camera.onChange(() => controller.update());
    const stopEditor = this.editor.subscribe(() => controller.update());
    const origDestroy = controller.destroy.bind(controller);
    controller.destroy = () => {
      stopCam();
      stopEditor();
      origDestroy();
    };
    return controller;
  }

  private sync(): void {
    const { doc, pageId, editingId } = this.editor.state;
    if (this.dotGrid !== this.editor.state.dotGrid) this.setDotGrid(this.editor.state.dotGrid);
    if (this.text.active && (!editingId || !canEditText(doc, editingId)
      || rootIdOf(doc, editingId) !== this.stage.rendererFor(editingId)?.frameId || pageId !== this.pageId)) {
      this.text.finish();
      return this.sync();
    }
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
    const bounds = unionRects(ids.flatMap((id): Rect[] => {
      const frame = this.editor.state.doc.frames[id];
      if (frame) return [frame];
      const rect = this.overlay.rectOf(id);
      return rect ? [screenRectToCanvas(rect, this.camera.drawn)] : [];
    }));
    if (bounds) this.camera.fit(bounds, this.view(), this.insets, { maxZoom: 2, animate: true });
    else this.fitPage(true);
  }

  /** Moves the camera only if the layer is outside the view. */
  reveal(id: string): void {
    const rect = this.overlay.rectOf(id);
    const { width, height } = this.view();
    if (rect && (rect.x > width - 40 || rect.y > height - 40 || rect.x + rect.width < 40 || rect.y + rect.height < 40)) this.fitSelection([id]);
  }

  zoomBy(factor: number, animate = false): void {
    this.zoomTo(this.camera.camera.z * factor, animate);
  }
  zoomTo(z: number, animate = false): void {
    const { width, height } = this.view();
    this.camera.zoomTo(z, { x: width / 2, y: height / 2 }, { animate });
  }
  zoomTo100(animate = true): void {
    this.camera.zoomTo100(this.view(), { animate });
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport.clientHeight : 1;
    if (wheelZooms(event as WheelEvent & { wheelDeltaY?: number }, this.editor.state.wheelMode)) {
      const factor = wheelZoomFactor(event, this.viewport.clientHeight || 800);
      this.camera.zoomTo(this.camera.camera.z * factor, this.local({ x: event.clientX, y: event.clientY }));
      return;
    }
    const sideways = event.shiftKey && event.deltaX === 0;
    this.camera.pan(-(sideways ? event.deltaY : event.deltaX) * unit, sideways ? 0 : -event.deltaY * unit);
  };
}
