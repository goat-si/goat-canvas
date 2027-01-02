import { rootIdOf } from "../core/tree.ts";
import {
  type Camera, type DotGridOptions, dotGridStyle, type Insets, type Point, type Rect, unionRects, wheelZoomFactor, wheelZooms,
} from "../renderer/camera.ts";
import { CameraController } from "../renderer/cameraController.ts";
import { MinimapController, type MinimapFrameItem } from "../renderer/minimap.ts";
import { Stage } from "../renderer/stage.ts";
import type { Editor } from "../state/editor.ts";
import { pasteImageFiles } from "./clipboard.ts";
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
  private drawerKey = "";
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
    editor.working.onChange = () => this.overlay.showWorking();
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
    viewport.addEventListener("dragover", this.onDragOver);
    viewport.addEventListener("drop", this.onDrop);
    this.cleanup.push(
      () => resize.disconnect(),
      () => viewport.removeEventListener("wheel", this.onWheel),
      () => viewport.removeEventListener("dragover", this.onDragOver),
      () => viewport.removeEventListener("drop", this.onDrop),
    );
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

  /** Marks the camera as no longer auto-fitted so a layout change (like collapsing a sheet) does not jump the viewport. */
  clearFitted(): void {
    this.fitted = null;
  }

  private sync(): void {
    const { doc, pageId, editingId, leftOpen, rightOpen } = this.editor.state;
    if (this.dotGrid !== this.editor.state.dotGrid) this.setDotGrid(this.editor.state.dotGrid);
    if (this.text.active && (!editingId || !canEditText(doc, editingId)
      || rootIdOf(doc, editingId) !== this.stage.rendererFor(editingId)?.frameId || pageId !== this.pageId)) {
      this.text.finish();
      return this.sync();
    }
    const opened = pageId !== this.pageId;
    if (this.stage.doc !== doc || opened) this.stage.render(doc, pageId);
    this.pageId = pageId;
    const nextDrawerKey = `${leftOpen ? 1 : 0}:${rightOpen ? 1 : 0}`;
    const drawerChanged = this.drawerKey !== "" && this.drawerKey !== nextDrawerKey;
    this.drawerKey = nextDrawerKey;
    if (opened) this.fitPage();
    else if (drawerChanged && this.fitted === this.camera.camera) {
      // At 721-859px side drawers overlay .stage without changing viewport size; refit after layout if still fitted.
      requestAnimationFrame(() => {
        if (this.fitted === this.camera.camera) this.fitPage();
      });
    }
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

  /** Computes safe stage insets dynamically from visible floating chrome and overlay drawers. */
  stageInsets(): Insets {
    const { width, height } = this.view();
    const compact = width <= 720 || height <= 420;
    const stage = this.viewport.parentElement;
    const stageRect = stage?.getBoundingClientRect();
    let top = compact ? 28 : 40;
    let bottom = compact ? 62 : 76;
    let left = compact ? 16 : 36;
    let right = compact ? 16 : 36;

    if (stage && stageRect && stageRect.width > 0 && stageRect.height > 0) {
      const tools = stage.querySelector<HTMLElement>(".tools");
      const selectionBar = stage.querySelector<HTMLElement>(".selection-bar");
      const conflictBar = stage.querySelector<HTMLElement>(".conflict-bar");
      const minimap = stage.querySelector<HTMLElement>(".minimap");

      if (conflictBar) {
        const r = conflictBar.getBoundingClientRect();
        if (r.height > 0) top = Math.max(top, Math.ceil(r.bottom - stageRect.top) + 12);
      }
      if (minimap) {
        const r = minimap.getBoundingClientRect();
        // When compact containers dock the minimap at the top edge, keep artboards clear below it.
        if (r.height > 0 && r.bottom - stageRect.top < stageRect.height / 2) {
          top = Math.max(top, Math.ceil(r.bottom - stageRect.top) + 12);
        }
      }
      if (tools) {
        const r = tools.getBoundingClientRect();
        if (r.height > 0) bottom = Math.max(bottom, Math.ceil(stageRect.bottom - r.top) + 12);
      }
      if (selectionBar) {
        const r = selectionBar.getBoundingClientRect();
        if (r.height > 0) bottom = Math.max(bottom, Math.ceil(stageRect.bottom - r.top) + 12);
      }

      const workspace = stage.closest(".workspace");
      if (workspace) {
        for (const [selector, side] of [[".panel.is-left", "left"], [".panel.is-right", "right"]] as const) {
          const panel = workspace.querySelector<HTMLElement>(selector);
          if (panel && getComputedStyle(panel).position === "absolute") {
            const w = Math.ceil(panel.getBoundingClientRect().width || panel.offsetWidth);
            if (w > 0) {
              if (side === "left") left += w;
              else right += w;
            }
          }
        }
      }
    } else if (this.editor.state.selection.length > 0 && !this.editor.state.editingId) {
      bottom = compact ? 104 : 118;
    }

    // Clamp margins so narrow/short viewports always leave usable fitting space.
    const maxH = Math.max(0, width - 48);
    if (left + right > maxH && left + right > 0) {
      const scale = maxH / (left + right);
      left = Math.floor(left * scale);
      right = Math.floor(right * scale);
    }
    const maxV = Math.max(0, height - 48);
    if (top + bottom > maxV && top + bottom > 0) {
      const scale = maxV / (top + bottom);
      top = Math.floor(top * scale);
      bottom = Math.floor(bottom * scale);
    }
    return { top, right, bottom, left };
  }

  fitPage(animate = false): void {
    const bounds = unionRects(this.pageRects());
    const insets = this.stageInsets();
    if (bounds) {
      this.camera.fit(bounds, this.view(), insets, { animate });
      if (!animate) this.fitted = this.camera.camera;
    } else this.camera.set({ x: this.viewport.clientWidth / 2 - 200, y: Math.max(80, insets.top + 24), z: 1 });
  }

  /** Brings the selected layers, or everything, into view. */
  fitSelection(ids: readonly string[] = this.editor.state.selection): void {
    const bounds = unionRects(ids.flatMap((id): Rect[] => {
      const frame = this.editor.state.doc.frames[id];
      if (frame) return [frame];
      const rect = this.overlay.rectOf(id);
      return rect ? [screenRectToCanvas(rect, this.camera.drawn)] : [];
    }));
    if (bounds) this.camera.fit(bounds, this.view(), this.stageInsets(), { maxZoom: 2, animate: true });
    else this.fitPage(true);
  }

  /** Moves the camera only if the layer is outside the view. */
  reveal(id: string): void {
    const rect = this.overlay.rectOf(id);
    const { width, height } = this.view();
    const insets = this.stageInsets();
    if (rect && (rect.x > width - insets.right || rect.y > height - insets.bottom || rect.x + rect.width < insets.left || rect.y + rect.height < insets.top)) this.fitSelection([id]);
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

  private readonly onDragOver = (event: DragEvent): void => {
    if (event.dataTransfer?.types.includes("Files")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    }
  };

  private readonly onDrop = (event: DragEvent): void => {
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    event.preventDefault();
    const hit = this.stage.hit(event.clientX, event.clientY);
    pasteImageFiles(this.editor, files, hit?.id ?? null);
  };

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.clearFitted();
    this.editor.collapseSheetToPeek();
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
