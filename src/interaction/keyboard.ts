import { isImeKey, shortcutKey } from "./ime.ts";
import { isLocked, topMost } from "../core/tree.ts";
import type { LayerPatchOp } from "../core/types.ts";
import type { Tool } from "../state/editor.ts";
import type { CanvasView } from "./canvasView.ts";
import { pasteInto, writeSelection } from "./clipboard.ts";
import { sendToChat } from "./chat.ts";
import { canEditText } from "./textEdit.ts";

export const TOOL_KEYS: Readonly<Record<string, Tool>> = { v: "select", h: "hand", f: "frame", r: "box", t: "text", c: "comment" };
export const TOOL_CODES: Readonly<Record<string, Tool>> = { KeyV: "select", KeyH: "hand", KeyF: "frame", KeyR: "box", KeyT: "text", KeyC: "comment" };

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"));
}
/** Buttons and tree rows use arrows, Enter and Delete themselves. Shortcuts with Cmd or Ctrl work everywhere. */
const onCanvas = (target: EventTarget | null) => target === document.body || (target instanceof Element && target.closest("[data-canvas]") !== null);

export function deleteSelection(view: CanvasView): void {
  const { doc, selection } = view.editor.state;
  const ids = topMost(doc, selection).filter((id) => !isLocked(doc, id));
  view.editor.edit(ids.map((nodeId): LayerPatchOp => ({ op: "delete", nodeId })), "Delete", () => []);
}

export function duplicateSelection(view: CanvasView): void {
  const { doc, selection } = view.editor.state;
  view.editor.edit(topMost(doc, selection).map((nodeId): LayerPatchOp => ({ op: "duplicate", nodeId })), "Duplicate", ({ created }) => created);
}

/** Free layers and artboards move by px. In the flow, an arrow swaps a layer with its neighbour. */
export function nudge(view: CanvasView, dx: number, dy: number): void {
  const { doc, selection } = view.editor.state;
  const ops: LayerPatchOp[] = [];
  for (const nodeId of topMost(doc, selection)) {
    if (isLocked(doc, nodeId)) continue;
    const frame = doc.frames[nodeId];
    const node = doc.nodes[nodeId]!;
    const element = view.stage.styledElementOf(nodeId);
    const style = element ? getComputedStyle(element) : null;
    if (frame) ops.push({ op: "update_style", nodeId, styles: { left: frame.x + dx, top: frame.y + dy } });
    else if (style?.position === "absolute") {
      ops.push({ op: "update_style", nodeId, styles: { left: Math.round(Number.parseFloat(style.left) || 0) + dx, top: Math.round(Number.parseFloat(style.top) || 0) + dy, right: null, bottom: null } });
    } else if (selection.length === 1) {
      const siblings = doc.nodes[node.parentId!]!.children;
      const index = siblings.indexOf(nodeId) + (dx + dy > 0 ? 1 : -1);
      if (index >= 0 && index < siblings.length) ops.push({ op: "move", nodeId, parentId: node.parentId!, index });
    }
  }
  view.editor.edit(ops, "Nudge");
}

function selectSiblings(view: CanvasView): void {
  const { doc, selection, pageId } = view.editor.state;
  const first = selection[0] ? doc.nodes[selection[0]] : null;
  const parent = first?.parentId ? doc.nodes[first.parentId] : null;
  view.editor.select(parent ? parent.children : doc.pages.find((page) => page.id === pageId)?.frameIds ?? []);
}

function commandKey(view: CanvasView, event: KeyboardEvent, key: string): void {
  const { editor } = view;
  if (key === "z") event.shiftKey ? editor.redo() : editor.undo();
  else if (key === "y") editor.redo();
  else if (key === "d") duplicateSelection(view);
  else if (key === "a") selectSiblings(view);
  else if (key === "enter") event.shiftKey ? void sendToChat(editor) : editor.set({ modal: "present" });
  else if (key === "=" || key === "+") view.zoomBy(1.25);
  else if (key === "-") view.zoomBy(0.8);
  else if (key === "0") view.zoomTo100(true);
  else return;
  event.preventDefault();
}

export function listenToKeyboard(view: CanvasView): () => void {
  const { editor } = view;
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isImeKey(event) || editor.state.dialog || editor.state.modal) return;
    const key = shortcutKey(event);
    if (isTyping(event.composedPath()[0] ?? event.target) || view.text.active) return;
    const done = () => event.preventDefault();
    if (event.metaKey || event.ctrlKey) return commandKey(view, event, key);
    if (event.altKey) return;
    if (event.key === "?" || (event.code === "Slash" && event.shiftKey)) {
      editor.set({ modal: "shortcuts" });
      return done();
    }
    if (event.key === "Escape") {
      const { tool, openComment, selection, doc } = editor.state;
      if (openComment) editor.set({ openComment: null });
      else if (tool !== "select") editor.set({ tool: "select" });
      else if (selection.length > 0) editor.select(selection.length === 1 && doc.nodes[selection[0]!]?.parentId ? [doc.nodes[selection[0]!]!.parentId!] : []);
      return done();
    }
    if (event.shiftKey && event.code === "Digit0") return view.zoomTo100(true), done();
    if (event.shiftKey && event.code === "Digit1") return view.fitPage(true), done();
    if (event.shiftKey && event.code === "Digit2") return view.fitSelection(), done();
    if (!onCanvas(event.target)) return;
    if (key === "+" || key === "=") {
      view.zoomBy(1.25);
      return done();
    }
    if (!event.shiftKey && key === "-") {
      view.zoomBy(0.8);
      return done();
    }
    const step = event.shiftKey ? 10 : 1;
    const { selection, doc } = editor.state;
    if (event.key === "Backspace" || event.key === "Delete") deleteSelection(view);
    else if (event.key === "ArrowLeft") nudge(view, -step, 0);
    else if (event.key === "ArrowRight") nudge(view, step, 0);
    else if (event.key === "ArrowUp") nudge(view, 0, -step);
    else if (event.key === "ArrowDown") nudge(view, 0, step);
    else if (event.key === "Enter" && selection.length === 1 && canEditText(doc, selection[0]!)) view.editText(selection[0]!);
    else if (!event.shiftKey && TOOL_KEYS[key]) editor.set({ tool: TOOL_KEYS[key] });
    else return;
    done();
  };
  const onCopy = (event: ClipboardEvent) => {
    if (isTyping(event.target) || view.text.active || !getSelection()?.isCollapsed) return;
    if (!writeSelection(editor, event.clipboardData)) return;
    event.preventDefault();
    if (event.type === "cut") deleteSelection(view);
  };
  const onPaste = (event: ClipboardEvent) => {
    if (isTyping(event.target) || view.text.active) return;
    if (pasteInto(editor, event.clipboardData)) event.preventDefault();
  };
  addEventListener("keydown", onKey);
  document.addEventListener("copy", onCopy);
  document.addEventListener("cut", onCopy);
  document.addEventListener("paste", onPaste);
  return () => {
    removeEventListener("keydown", onKey);
    document.removeEventListener("copy", onCopy);
    document.removeEventListener("cut", onCopy);
    document.removeEventListener("paste", onPaste);
  };
}
