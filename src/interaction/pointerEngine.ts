import { isImeKey } from "./ime.ts";
import type { CommentAnchor } from "../core/comments.ts";
import { isInside, isLocked } from "../core/tree.ts";
import { toCanvas } from "../renderer/camera.ts";
import type { CanvasView } from "./canvasView.ts";
import {
  createGesture, type Gesture, groupResizeGesture, marqueeGesture, moveFramesGesture, moveLayersGesture, panGesture, type PointerState, resizeGesture, spacingGesture,
} from "./gestures.ts";
import { type Handle, HANDLES, type Side } from "./overlay.ts";
import { canEditText } from "./textEdit.ts";

const DRAG_START = 3;

const read = (event: PointerEvent | MouseEvent): PointerState => ({
  client: { x: event.clientX, y: event.clientY },
  shift: event.shiftKey,
  alt: event.altKey,
  meta: event.metaKey,
  ctrl: event.ctrlKey,
});

/**
 * Turns pointer events into gestures. While a pointer is down nothing reaches the store: events are kept, and the
 * newest one is applied in the next animation frame. The release commits one patch.
 */
export class PointerEngine {
  private readonly view: CanvasView;
  private gesture: Gesture | null = null;
  private pointerId = -1;
  private start: PointerState | null = null;
  private latest: PointerState | null = null;
  private moved = false;
  private frame = 0;
  private hoverFrame = 0;
  private space = false;
  private alt = false;

  constructor(view: CanvasView) {
    this.view = view;
    const { viewport } = view;
    viewport.addEventListener("pointerdown", this.onDown);
    viewport.addEventListener("pointermove", this.onMove);
    viewport.addEventListener("pointerup", this.onUp);
    viewport.addEventListener("pointercancel", this.onCancel);
    viewport.addEventListener("lostpointercapture", this.onCancel);
    viewport.addEventListener("pointerleave", this.onLeave);
    viewport.addEventListener("dblclick", this.onDoubleClick);
    viewport.addEventListener("mousedown", this.onMouseDown);
    viewport.addEventListener("click", this.onClick, true);
    viewport.addEventListener("dragstart", this.prevent);
    addEventListener("keydown", this.onKey, true);
    addEventListener("keyup", this.onKeyUp, true);
    addEventListener("blur", this.onWindowBlur);
  }

  destroy(): void {
    this.finish(false);
    this.setAlt(false);
    const { viewport } = this.view;
    viewport.removeEventListener("pointerdown", this.onDown);
    viewport.removeEventListener("pointermove", this.onMove);
    viewport.removeEventListener("pointerup", this.onUp);
    viewport.removeEventListener("pointercancel", this.onCancel);
    viewport.removeEventListener("lostpointercapture", this.onCancel);
    viewport.removeEventListener("pointerleave", this.onLeave);
    viewport.removeEventListener("dblclick", this.onDoubleClick);
    viewport.removeEventListener("mousedown", this.onMouseDown);
    viewport.removeEventListener("click", this.onClick, true);
    viewport.removeEventListener("dragstart", this.prevent);
    removeEventListener("keydown", this.onKey, true);
    removeEventListener("keyup", this.onKeyUp, true);
    removeEventListener("blur", this.onWindowBlur);
    cancelAnimationFrame(this.hoverFrame);
  }

  private readonly prevent = (event: Event) => event.preventDefault();
  private insideEditedText(event: Event): boolean {
    return event.composedPath().some((node) => node instanceof HTMLElement && node.hasAttribute("data-goat-editing"));
  }
  /** Keeps buttons and fields of a design from taking focus, and text from being marked. */
  private readonly onMouseDown = (event: MouseEvent) => {
    if (!this.insideEditedText(event)) event.preventDefault();
  };
  private readonly onClick = (event: MouseEvent) => {
    if (!this.insideEditedText(event)) event.preventDefault();
  };

  private readonly onDown = (event: PointerEvent): void => {
    if (this.gesture || this.insideEditedText(event)) return;
    const { view } = this;
    view.text.finish();
    view.clearFitted?.();
    view.editor.collapseSheetToPeek();
    view.viewport.focus({ preventScroll: true });
    const pointer = read(event);
    this.setAlt(pointer.alt);
    const gesture = this.choose(event, pointer);
    if (!gesture) return;
    this.begin(gesture, event, pointer);
  };

  private begin(gesture: Gesture, event: PointerEvent, pointer: PointerState): void {
    this.gesture = gesture;
    this.pointerId = event.pointerId;
    this.start = pointer;
    this.latest = pointer;
    this.moved = false;
    this.view.viewport.setPointerCapture(event.pointerId);
  }

  private choose(event: PointerEvent, pointer: PointerState): Gesture | null {
    const { view } = this;
    const { tool, selection, doc } = view.editor.state;
    if (event.button === 1 || (event.button === 0 && (this.space || tool === "hand"))) return panGesture(view, pointer);
    if (event.button !== 0) return null;
    if (tool === "comment") {
      this.placeComment(pointer);
      return null;
    }
    if (tool === "frame" || tool === "box" || tool === "text") return createGesture(view, tool, pointer);
    const target = event.target instanceof HTMLElement ? event.target : null;
    const unlocked = selection.filter((id) => !isLocked(doc, id));
    const single = selection.length === 1 && unlocked.length === 1 ? unlocked[0]! : null;
    if (unlocked.length > 0 && target?.dataset.handle && HANDLES.includes(target.dataset.handle as Handle)) {
      const handle = target.dataset.handle as Handle;
      return unlocked.length === 1 ? resizeGesture(view, unlocked[0]!, handle, pointer) : groupResizeGesture(view, unlocked, handle, pointer);
    }
    if (target?.dataset.pad || target?.dataset.gap) {
      if (!single || !view.stage.styledElementOf(single)) return null;
      const what = target.dataset.pad ? { side: target.dataset.pad as Side } : { gap: target.dataset.gap as "x" | "y" };
      const gesture = spacingGesture(view, single, what, pointer);
      target.dataset.active = "true";
      return { ...gesture, end: (commit, moved, at) => {
        delete target.dataset.active;
        const { doc, selection } = view.editor.state;
        const editable = selection.length === 1 && selection[0] === single && !isLocked(doc, single);
        gesture.end(commit && editable, moved, at);
      } };
    }

    const deepSelect = Boolean(pointer.meta || pointer.ctrl);
    const label = target?.dataset.labelFor;
    const hit = label ? { frameId: label, id: label } : view.stage.hit(event.clientX, event.clientY);
    if (!hit) return marqueeGesture(view, null, pointer);
    if (pointer.shift) {
      view.editor.select(selection.includes(hit.id) ? selection.filter((id) => id !== hit.id) : [...selection, hit.id]);
      return hit.id === hit.frameId && !label ? marqueeGesture(view, hit.id, pointer) : null;
    }
    // Cmd/Ctrl+Click deep-selects directly into nested children, bypassing any already-selected ancestor container.
    if (deepSelect) {
      view.editor.select([hit.id]);
      const ids = view.editor.state.selection;
      const frames = ids.filter((id) => doc.frames[id] && !isLocked(doc, id));
      return frames.length > 0 ? moveFramesGesture(view, frames, pointer) : moveLayersGesture(view, ids, pointer);
    }
    const held = selection.find((id) => isInside(doc, hit.id, id));
    if (hit.id === hit.frameId && !label && !held) return marqueeGesture(view, hit.id, pointer);
    if (!held) view.editor.select([hit.id]);
    const ids = view.editor.state.selection;
    const frames = ids.filter((id) => doc.frames[id] && !isLocked(doc, id));
    const gesture = frames.length > 0 ? moveFramesGesture(view, frames, pointer) : moveLayersGesture(view, ids, pointer);
    // A press on a layer inside the selection may start a drag of the whole. Without a drag it selects that layer.
    return { ...gesture, end: (commit, moved, at) => {
      gesture.end(commit, moved, at);
      if (commit && !moved) view.editor.select([hit.id]);
    } };
  }

  private placeComment(pointer: PointerState): void {
    const { view } = this;
    const { doc, pageId } = view.editor.state;
    const hit = view.stage.hit(pointer.client.x, pointer.client.y);
    const local = view.local(pointer.client);
    const at = toCanvas(view.camera.camera, local);
    let anchor: CommentAnchor = { pageId, x: at.x, y: at.y };
    if (hit) {
      const rect = view.overlay.rectOf(hit.id)!;
      const frame = doc.frames[hit.frameId]!;
      anchor = { pageId, frameId: hit.frameId, nodeId: hit.id, u: (local.x - rect.x) / rect.width, v: (local.y - rect.y) / rect.height, x: at.x - frame.x, y: at.y - frame.y };
    }
    view.editor.set({ openComment: { kind: "draft", anchor }, tool: "select", selection: hit ? [hit.id] : [] });
  }

  private readonly onMove = (event: PointerEvent): void => {
    const pointer = read(event);
    if (!this.gesture) {
      this.latest = pointer;
      this.setAlt(pointer.alt);
      if (!this.hoverFrame && event.pointerType !== "touch") this.hoverFrame = requestAnimationFrame(this.hover);
      return;
    }
    if (event.pointerId !== this.pointerId) return;
    this.latest = pointer;
    if (!this.moved) {
      const { x, y } = this.start!.client;
      if (Math.hypot(event.clientX - x, event.clientY - y) < DRAG_START) return;
      this.moved = true;
      this.view.overlay.busy = true;
    }
    if (!this.frame) this.frame = requestAnimationFrame(this.step);
  };

  private readonly step = (): void => {
    this.frame = 0;
    if (!this.gesture || !this.moved) return;
    // The first move measures snap targets. Keep cursor/handle writes after those reads.
    this.gesture.move(this.latest!);
    if (!this.view.viewport.dataset.busy) {
      this.view.viewport.dataset.busy = "true";
      if (this.gesture.cursor) this.view.viewport.style.cursor = this.gesture.cursor;
      this.view.overlay.setHover(null);
    }
  };

  private readonly hover = (): void => {
    this.hoverFrame = 0;
    const { tool, editingId } = this.view.editor.state;
    if (this.gesture || !this.latest) return;
    const { x, y } = this.latest.client;
    this.view.overlay.setHover(tool === "hand" || tool === "frame" || editingId || this.space ? null : this.view.stage.hit(x, y)?.id ?? null);
  };

  private readonly onUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointerId) return;
    this.latest = read(event);
    this.finish(true);
  };
  private readonly onCancel = (event: PointerEvent): void => {
    if (event.pointerId === this.pointerId) this.finish(false);
  };
  private readonly onLeave = (): void => {
    this.view.overlay.setHover(null);
    this.setAlt(false);
  };
  private readonly onWindowBlur = (): void => {
    this.setSpace(false);
    this.setAlt(false);
    this.finish(false);
  };

  private finish(commit: boolean): void {
    const { gesture, view, moved } = this;
    if (!gesture) return;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.gesture = null;
    const id = this.pointerId;
    this.pointerId = -1;
    if (view.viewport.hasPointerCapture(id)) view.viewport.releasePointerCapture(id);
    // The release may be newer than the last drawn frame, and the drop place depends on it.
    if (commit && moved) gesture.move(this.latest!);
    view.overlay.busy = false;
    delete view.viewport.dataset.busy;
    view.viewport.style.cursor = "";
    gesture.end(commit, moved, this.latest!);
    view.overlay.invalidate();
  }

  private readonly onDoubleClick = (event: MouseEvent): void => {
    const { view } = this;
    if (view.editor.state.tool !== "select" || this.insideEditedText(event)) return;
    if (event.target instanceof Element && event.target.closest(".ov-spacing")) return;
    const hit = view.stage.hit(event.clientX, event.clientY);
    if (hit && canEditText(view.editor.state.doc, hit.id)) view.editText(hit.id);
  };

  private setSpace(on: boolean): void {
    this.space = on;
    this.view.viewport.classList.toggle("is-panning", on);
  }
  private setAlt(on: boolean): void {
    if (this.alt === on) return;
    this.alt = on;
    this.view.overlay.setAltMeasure(on);
  }
  private readonly onKey = (event: KeyboardEvent): void => {
    if (isImeKey(event)) return;
    if (event.key === "Escape" && this.gesture) {
      event.stopPropagation();
      event.preventDefault();
      this.finish(false);
      return;
    }
    if (event.key === "Alt" && !event.repeat && !this.view.text.active) {
      this.setAlt(true);
      if (!this.gesture && this.latest) {
        const { tool, editingId } = this.view.editor.state;
        const { x, y } = this.latest.client;
        this.view.overlay.setHover(tool === "hand" || tool === "frame" || editingId || this.space ? null : this.view.stage.hit(x, y)?.id ?? null);
      }
      return;
    }
    if ((event.key !== " " && event.code !== "Space") || this.view.text.active) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target && target !== this.view.viewport && target !== document.body) return;
    event.preventDefault();
    this.setSpace(true);
  };
  private readonly onKeyUp = (event: KeyboardEvent): void => {
    if (event.key === " " || event.code === "Space") this.setSpace(false);
    else if (event.key === "Alt") this.setAlt(false);
  };
}
