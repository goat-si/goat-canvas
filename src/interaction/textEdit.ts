import { isImeKey } from "./ime.ts";
import { isLocked, rootIdOf } from "../core/tree.ts";
import { isVoidTag } from "../core/sanitizer.ts";
import type { CanvasDoc } from "../core/types.ts";
import type { CanvasView } from "./canvasView.ts";
import { OpenText } from "./openText.ts";

function holdsText(doc: CanvasDoc, id: string): boolean {
  const node = doc.nodes[id];
  return Boolean(node && !doc.frames[id] && node.children.length === 0 && node.text !== undefined && !isVoidTag(node.tag) && node.tag !== "svg" && node.tag !== "textarea");
}
export const canEditText = (doc: CanvasDoc, id: string): boolean => holdsText(doc, id) && !isLocked(doc, id);

/** Lets a person type straight into a text layer. Enter or a click elsewhere keeps the text, Escape takes it back. */
export class TextEditor {
  private readonly view: CanvasView;
  private stop: ((commit: boolean) => void) | null = null;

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
  finish(commit = true): void {
    this.stop?.(commit);
  }

  start(id: string): boolean {
    this.finish();
    const { editor, stage, overlay } = this.view;
    const renderer = stage.rendererFor(id);
    const element = renderer?.elementOf(id);
    if (!renderer || !(element instanceof HTMLElement) || !canEditText(editor.state.doc, id)) return false;
    const before = editor.state.doc.nodes[id]!.text ?? "";
    renderer.editing = id;
    element.textContent = before;
    element.setAttribute("contenteditable", "plaintext-only");
    element.toggleAttribute("data-goat-editing", true);
    editor.set({ editingId: id, selection: [id] });
    element.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = (renderer.shadow as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.() ?? getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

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
    const onBlur = () => this.finish();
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
    element.addEventListener("keydown", onKey);
    element.addEventListener("keyup", onKeyUp);
    element.addEventListener("blur", onBlur);
    element.addEventListener("input", onInput);
    const open = new OpenText(editor, id, read);
    this.stop = (commit) => {
      this.stop = null;
      const text = read();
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
      overlay.invalidate();
      this.view.viewport.focus({ preventScroll: true });
    };
    overlay.invalidate();
    return true;
  }
}
