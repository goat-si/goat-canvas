import { isImeKey } from "./ime.ts";
import { isLocked, rootIdOf } from "../core/tree.ts";
import { isVoidTag } from "../core/sanitizer.ts";
import type { CanvasDoc } from "../core/types.ts";
import { type Camera, MAX_ZOOM } from "../renderer/camera.ts";
import type { CanvasView } from "./canvasView.ts";
import { OpenText } from "./openText.ts";
import { screenRectToCanvas } from "./snapGuides.ts";

const MIN_READABLE_PX = 11;
const TARGET_READABLE_PX = 14;

function holdsText(doc: CanvasDoc, id: string): boolean {
  const node = doc.nodes[id];
  return Boolean(node && !doc.frames[id] && node.children.length === 0 && node.text !== undefined && !isVoidTag(node.tag) && node.tag !== "svg" && node.tag !== "textarea");
}
export const canEditText = (doc: CanvasDoc, id: string): boolean => holdsText(doc, id) && !isLocked(doc, id);

/** Lets a person type straight into a text layer. Enter or a click elsewhere keeps the text, Escape takes it back. */
export class TextEditor {
  private readonly view: CanvasView;
  private stop: ((commit: boolean, preserveCamera: boolean) => void) | null = null;
  private savedCamera: { readonly camera: Camera; readonly seq: number } | null = null;

  constructor(view: CanvasView) {
    this.view = view;
  }

  get active(): boolean {
    return this.stop !== null;
  }
  /** Whether the person can go on typing. Someone else can lock the layer meanwhile. That does not end what was begun. */
  canStay(doc: CanvasDoc, id: string): boolean {
    return holdsText(doc, id) && rootIdOf(doc, id) === this.view.stage.rendererFor(id)?.frameId;
  }
  finish(commit = true, options: { readonly preserveCamera?: boolean } = {}): void {
    this.stop?.(commit, Boolean(options.preserveCamera));
  }

  private autoZoomTo(id: string, element: HTMLElement): void {
    const { camera, overlay, viewport } = this.view;
    const fontSize = Number.parseFloat(getComputedStyle(element).fontSize) || 16;
    const zoom = camera.camera.z;
    if (fontSize * zoom >= MIN_READABLE_PX) return;

    const targetZ = Math.min(MAX_ZOOM, Math.max(zoom, TARGET_READABLE_PX / fontSize));
    if (!this.savedCamera) {
      this.savedCamera = { camera: { ...camera.camera }, seq: camera.userMoveSeq };
    }
    const width = viewport.clientWidth || 1;
    const height = viewport.clientHeight || 1;
    const screenRect = overlay.rectOf(id);
    if (screenRect && screenRect.width > 0 && screenRect.height > 0) {
      const canvasRect = screenRectToCanvas(screenRect, camera.drawn);
      const insets = this.view.stageInsets();
      const centerX = insets.left + Math.max(1, width - insets.left - insets.right) / 2;
      const centerY = insets.top + Math.max(1, height - insets.top - insets.bottom) / 2;
      const cx = canvasRect.x + canvasRect.width / 2;
      const cy = canvasRect.y + canvasRect.height / 2;
      camera.animateTo({ x: centerX - cx * targetZ, y: centerY - cy * targetZ, z: targetZ }, { auto: true });
    } else {
      camera.zoomTo(targetZ, { x: width / 2, y: height / 2 }, { animate: true, auto: true });
    }
  }

  private restoreCamera(): void {
    const saved = this.savedCamera;
    this.savedCamera = null;
    if (!saved) return;
    const { camera } = this.view;
    if (camera.userMoveSeq === saved.seq) {
      camera.animateTo(saved.camera, { auto: true });
    }
  }

  start(id: string): boolean {
    this.finish(true, { preserveCamera: true });
    const { editor, stage, overlay } = this.view;
    const renderer = stage.rendererFor(id);
    const element = renderer?.elementOf(id);
    if (!renderer || !(element instanceof HTMLElement) || !canEditText(editor.state.doc, id)) {
      this.restoreCamera();
      return false;
    }
    const before = editor.state.doc.nodes[id]!.text ?? "";
    renderer.editing = id;
    element.textContent = before;
    element.setAttribute("contenteditable", "plaintext-only");
    element.toggleAttribute("data-goat-editing", true);
    editor.set({ editingId: id, selection: [id] });
    this.autoZoomTo(id, element);
    element.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = (renderer.shadow as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.() ?? getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    let composing = false;
    let pendingBlur = false;
    let blurTimer: ReturnType<typeof setTimeout> | null = null;
    const clearBlurTimer = () => {
      if (blurTimer !== null) {
        clearTimeout(blurTimer);
        blurTimer = null;
      }
    };

    const onCompositionStart = () => {
      composing = true;
    };
    const onCompositionEnd = () => {
      composing = false;
      if (pendingBlur) {
        pendingBlur = false;
        clearBlurTimer();
        queueMicrotask(() => {
          if (this.stop && renderer.shadow.activeElement !== element) this.finish();
        });
      }
    };
    const onFocus = () => {
      pendingBlur = false;
      clearBlurTimer();
    };
    const onKey = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (isImeKey(event)) return;
      if (event.key === "Escape") this.finish(false);
      else if (event.key === "Enter" && !event.shiftKey) this.finish();
      else if (event.key === " " && element.tagName === "BUTTON") document.execCommand("insertText", false, " ");
      else return;
      event.preventDefault();
    };
    // A button treats the space bar as a press. Typing in one must not do that.
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === " " && !isImeKey(event)) event.preventDefault();
    };
    const onBlur = () => {
      if (!composing) {
        this.finish();
        return;
      }
      pendingBlur = true;
      clearBlurTimer();
      blurTimer = setTimeout(() => {
        blurTimer = null;
        if (this.stop && document.hasFocus() && renderer.shadow.activeElement !== element) {
          this.finish();
        }
      }, 50);
    };
    // A browser gives no text for what is invisible. A style can make it so while the editor is open, and then the last words count.
    let words = before;
    const read = () => {
      if (!/hidden|collapse/.test(getComputedStyle(element).visibility)) words = element.innerText.replace(/\n$/, "");
      return words;
    };
    // Also comes for each step of a composition.
    const onInput = () => {
      overlay.invalidate();
      editor.noteTyping();
    };
    element.addEventListener("compositionstart", onCompositionStart);
    element.addEventListener("compositionend", onCompositionEnd);
    element.addEventListener("focus", onFocus);
    element.addEventListener("keydown", onKey);
    element.addEventListener("keyup", onKeyUp);
    element.addEventListener("blur", onBlur);
    element.addEventListener("input", onInput);
    const open = new OpenText(editor, id, read);
    this.stop = (commit, preserveCamera) => {
      this.stop = null;
      clearBlurTimer();
      const text = read();
      element.removeEventListener("compositionstart", onCompositionStart);
      element.removeEventListener("compositionend", onCompositionEnd);
      element.removeEventListener("focus", onFocus);
      element.removeEventListener("keydown", onKey);
      element.removeEventListener("keyup", onKeyUp);
      element.removeEventListener("blur", onBlur);
      element.removeEventListener("input", onInput);
      element.removeAttribute("contenteditable");
      element.toggleAttribute("data-goat-editing", false);
      renderer.editing = null;
      element.textContent = editor.state.doc.nodes[id]?.text ?? "";
      editor.set({ editingId: null });
      open.close(commit, text);
      if (!preserveCamera) this.restoreCamera();
      overlay.invalidate();
      this.view.viewport.focus({ preventScroll: true });
    };
    overlay.invalidate();
    return true;
  }
}
