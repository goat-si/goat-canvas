import { exportInlineHtml, exportReactTailwind } from "../core/codegen.ts";
import { tailwindTheme } from "../core/theme.ts";
import { textOf, topMost } from "../core/tree.ts";
import type { LayerNodeInput, LayerPatchOp, LayerTreeInput } from "../core/types.ts";
import {
  copySnapshotToClipboard, dataUrlToBlob, exportFrameSvg, type ExportScale, snapshot, type SnapshotOptions, type SvgExportOptions,
} from "../renderer/snapshot.ts";
import type { Editor } from "../state/editor.ts";
import { toInput } from "../state/layerInput.ts";
import { canHold } from "./drop.ts";

export const LAYERS_TYPE = "application/x-goat-canvas";

/** GOAT shows the app in a frame with an opaque origin, which may neither download nor use the clipboard API. */
const inSandbox = () => window.origin === "null";

/** Copies text by the clipboard API, or by the older command where a frame may not use that API. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (inSandbox()) throw new Error("sandboxed");
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const field = document.createElement("textarea");
    field.value = text;
    field.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.append(field);
    const focused = document.activeElement;
    field.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    return copied;
  }
}

/** Copies and says so, or shows the text to copy by hand. It never claims a copy that did not happen. */
export async function copyWithNotice(editor: Editor, text: string, done: string, title: string, detail?: string): Promise<void> {
  if (await copyText(text)) editor.toast(done, detail ? { detail } : {});
  else editor.set({ dialog: { title, note: "This window may not use the clipboard. Select the text and copy it.", text } });
}

export async function copyCode(editor: Editor, id: string | null, format: "react" | "html" | "theme"): Promise<void> {
  const { doc } = editor.state;
  if (format === "theme") return copyWithNotice(editor, tailwindTheme(doc.tokens), "Tailwind theme copied", "Tailwind theme CSS");
  if (!id) throw new Error("Select a layer to copy");
  const code = format === "react" ? exportReactTailwind(doc, id) : exportInlineHtml(doc, id);
  const name = format === "react" ? "React + Tailwind" : "HTML";
  await copyWithNotice(editor, code, `${name} copied`, `${name} code`);
}

const fileName = (name: string, scale: number, ext = "png") => `${name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").toLowerCase() || "layer"}${scale === 1 ? "" : `@${scale}x`}.${ext}`;

export async function exportPng(editor: Editor, id: string, scale: ExportScale, how: "copy" | "download", options?: SnapshotOptions): Promise<void> {
  const name = editor.state.doc.nodes[id]?.name ?? "Layer";
  try {
    const picture = snapshot(editor.state.doc, id, scale, options);
    if (!inSandbox() && how === "copy") {
      const copied = await copySnapshotToClipboard(picture);
      if (copied.ok) {
        editor.toast("PNG copied");
        return;
      }
      // The picture itself may be fine. The dialog below offers it another way.
    } else if (!inSandbox()) {
      const url = URL.createObjectURL(dataUrlToBlob((await picture).dataUrl));
      Object.assign(document.createElement("a"), { href: url, download: fileName(name, scale) }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      editor.toast("PNG saved", { detail: fileName(name, scale) });
      return;
    }
    const { dataUrl, width, height } = await picture;
    editor.set({ dialog: { title: `${name} as PNG`, note: `${width} × ${height} px. This window may not save or copy images itself. Right-click the picture to copy or save it.`, image: dataUrl } });
  } catch (error) {
    editor.toast("The picture could not be made", { detail: error instanceof Error ? error.message : undefined, tone: "error" });
  }
}

export async function exportSvg(editor: Editor, id: string, how: "copy" | "download", options?: SvgExportOptions): Promise<void> {
  const name = editor.state.doc.nodes[id]?.name ?? "Layer";
  try {
    const { svg } = exportFrameSvg(editor.state.doc, id, options);
    if (how === "copy") {
      await copyWithNotice(editor, svg, "SVG copied", `${name} as SVG`);
      return;
    }
    if (!inSandbox()) {
      const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      Object.assign(document.createElement("a"), { href: url, download: fileName(name, 1, "svg") }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      editor.toast("SVG saved", { detail: fileName(name, 1, "svg") });
      return;
    }
    editor.set({ dialog: { title: `${name} as SVG`, note: "This window may not save files directly. Copy the SVG source below.", text: svg } });
  } catch (error) {
    editor.toast("The SVG could not be made", { detail: error instanceof Error ? error.message : undefined, tone: "error" });
  }
}

let kept: string | null = null;

export function writeSelection(editor: Editor, data: DataTransfer | null): boolean {
  const { doc, selection } = editor.state;
  const ids = topMost(doc, selection);
  if (ids.length === 0) return false;
  const frames = ids.filter((id) => doc.frames[id]);
  kept = JSON.stringify({ frames: frames.length > 0, items: (frames.length > 0 ? frames : ids).map((id) => toInput(doc, id)) });
  data?.setData(LAYERS_TYPE, kept);
  data?.setData("text/html", ids.map((id) => exportInlineHtml(doc, id)).join("\n"));
  data?.setData("text/plain", ids.map((id) => textOf(doc, id) || doc.nodes[id]!.name).join("\n"));
  return true;
}

interface Pasted {
  readonly frames: boolean;
  readonly items: readonly LayerNodeInput[];
}

function readPasted(data: DataTransfer | null): Pasted {
  const layers = data?.getData(LAYERS_TYPE) || (data && data.types.length > 0 ? "" : kept);
  if (layers) {
    try {
      const parsed = JSON.parse(layers) as Pasted;
      return Array.isArray(parsed?.items) ? { frames: parsed.frames === true, items: parsed.items } : { frames: false, items: [] };
    } catch {
      return { frames: false, items: [] };
    }
  }
  const plain = data?.getData("text/plain") ?? "";
  if (/^\s*<[a-z][\s\S]*>\s*$/i.test(plain)) return { frames: false, items: [{ html: plain }] };
  const html = data?.getData("text/html") ?? "";
  if (html) return { frames: false, items: [{ html: html.replace(/^[\s\S]*<!--StartFragment-->|<!--EndFragment-->[\s\S]*$/g, "") }] };
  return { frames: false, items: plain.trim() ? [{ tag: "p", text: plain.trim() }] : [] };
}

/** Puts copied layers after the selection, inside a selected box, or on the page if they are artboards. */
export function pasteInto(editor: Editor, data: DataTransfer | null): boolean {
  const { frames, items } = readPasted(data);
  if (items.length === 0) return false;
  const { doc, selection, pageId } = editor.state;
  if (frames) {
    const boards = items as readonly LayerTreeInput[];
    const page = doc.pages.find((item) => item.id === pageId)!;
    const right = Math.max(0, ...page.frameIds.map((id) => doc.frames[id]!.x + doc.frames[id]!.width + 80));
    const first = Math.min(...boards.map((board) => Number(board.styles?.left) || 0));
    editor.edit(boards.map((node): LayerPatchOp => ({ op: "insert", parentId: pageId, node: { ...node, styles: { ...node.styles, left: right + (Number(node.styles?.left) || 0) - first } } })), "Paste artboard", ({ created }) => created);
    return true;
  }
  const anchor = selection[0] ?? doc.pages.find((item) => item.id === pageId)?.frameIds[0];
  if (!anchor) {
    editor.toast("Paste needs an artboard", { detail: "Press F and draw one, then paste again." });
    return true;
  }
  const node = doc.nodes[anchor]!;
  const into = canHold(doc, anchor) && (doc.frames[anchor] || node.children.length === 0);
  const parentId = into ? anchor : node.parentId!;
  const at = into ? node.children.length : doc.nodes[parentId]!.children.indexOf(anchor) + 1;
  editor.edit(items.map((input, i): LayerPatchOp => ({ op: "insert", parentId, index: at + i, node: input })), "Paste", ({ created }) => created);
  return true;
}
