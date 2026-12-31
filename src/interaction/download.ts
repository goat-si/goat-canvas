import type { CanvasView } from "./canvasView.ts";
import { readStudioLocale, translate } from "../app/locale.ts";
import { exportPrototypeHtml } from "../core/prototypeExport.ts";
import type { Editor } from "../state/editor.ts";

export interface CodeFile {
  readonly name: string;
  readonly type: string;
  readonly text: string;
}

/** Saves a file, or shows its text where a frame may not download. */
export function saveFile(editor: Editor, file: CodeFile): void {
  if (window.origin === "null") {
    editor.set({ dialog: { title: file.name, note: "This window may not save files. Select the text and copy it.", text: file.text } });
    return;
  }
  const url = URL.createObjectURL(new Blob([file.text], { type: `${file.type};charset=utf-8` }));
  Object.assign(document.createElement("a"), { href: url, download: file.name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  editor.toast(translate("{file} saved", readStudioLocale(), { file: file.name }));
}

export function savePrototype(view: CanvasView, pageId: string): void {
  const { editor } = view;
  try {
    const text = exportPrototypeHtml(editor.state.doc, pageId, readStudioLocale(), (id) => {
      const element = view.stage.styledElementOf(id);
      return element ? getComputedStyle(element) : undefined;
    });
    saveFile(editor, { name: "prototype.html", type: "text/html", text });
  } catch (error) {
    editor.toast("Could not export prototype", { tone: "error", detail: error instanceof Error ? error.message : undefined });
  }
}
