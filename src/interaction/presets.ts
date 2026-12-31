import type { Editor } from "../state/editor.ts";
import type { CanvasView } from "./canvasView.ts";

export const PRESETS = [
  { name: "Desktop", width: 1440, height: 900 }, { name: "Tablet", width: 834, height: 1194 }, { name: "Mobile", width: 390, height: 844 },
] as const;

export function addPreset(editor: Editor, view: CanvasView, { name, width, height }: (typeof PRESETS)[number]): void {
  const node = { tag: "section", name, styles: { width, height, background: "#ffffff" } };
  const result = editor.edit([{ op: "insert", parentId: editor.state.pageId, node }], `Add ${name}`, ({ created }) => created);
  if (result) requestAnimationFrame(() => view.fitSelection());
}
