import { exportInlineHtml, exportReactTailwind } from "../core/codegen.ts";
import { RASTER_DATA_URL } from "../core/css.ts";
import { type HtmlChild, parseHtml } from "../core/html.ts";
import { importHtml } from "../core/importHtml.ts";
import { tailwindTheme } from "../core/theme.ts";
import { rootIdOf, textOf, topMost } from "../core/tree.ts";
import type { LayerNodeInput, LayerPatchOp, LayerTreeInput } from "../core/types.ts";
import {
  copySnapshotToClipboard, dataUrlToBlob, exportFrameSvg, type ExportScale, snapshot, type SnapshotOptions, type SvgExportOptions,
} from "../renderer/snapshot.ts";
import type { Editor } from "../state/editor.ts";
import { toInput } from "../state/layerInput.ts";
import { readDesignData, readSvgSource } from "./designData.ts";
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
  readonly dropped?: readonly string[];
  /** What the copied data names but does not hold. */
  readonly missing?: readonly string[];
}

const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

function isRasterImageFile(file: File): boolean {
  if (ALLOWED_IMAGE_TYPES.has(file.type.toLowerCase())) return true;
  return /\.(?:png|jpe?g|gif|webp|avif)$/i.test(file.name);
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Invalid image data")));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
    reader.readAsDataURL(file);
  });
}

function measureImageSize(dataUrl: string): Promise<{ readonly width: number; readonly height: number } | null> {
  if (typeof Image === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null);
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function pasteTarget(editor: Editor, explicitAnchor?: string | null): { readonly parentId: string; readonly at: number; readonly frameWidth?: number } | null {
  const { doc, selection, pageId } = editor.state;
  const anchor = explicitAnchor ?? selection[0] ?? doc.pages.find((item) => item.id === pageId)?.frameIds[0];
  if (!anchor || !doc.nodes[anchor]) return null;
  const node = doc.nodes[anchor]!;
  const into = canHold(doc, anchor) && (Boolean(doc.frames[anchor]) || node.children.length === 0);
  const parentId = into ? anchor : node.parentId!;
  const at = into ? node.children.length : doc.nodes[parentId]!.children.indexOf(anchor) + 1;
  const frameId = rootIdOf(doc, parentId);
  return { parentId, at, frameWidth: frameId ? doc.frames[frameId]?.width : undefined };
}

/** Inserts raster image files (from clipboard paste or drag-drop) as `<img>` layers into the active artboard/container. */
export function pasteImageFiles(editor: Editor, files: Iterable<File>, explicitAnchor?: string | null): boolean {
  const all = [...files];
  if (all.length === 0) return false;
  const images = all.filter((file) => isRasterImageFile(file) && file.size > 0 && file.size <= MAX_IMAGE_FILE_BYTES);
  if (images.length === 0) {
    if (all.some((file) => file.type.startsWith("image/") || /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|tiff?)$/i.test(file.name))) {
      editor.toast("Image could not be pasted", { detail: "Only PNG, JPEG, GIF, WebP and AVIF images up to 10 MB are supported.", tone: "error" });
      return true;
    }
    return false;
  }
  const target = pasteTarget(editor, explicitAnchor);
  if (!target) {
    editor.toast("Paste needs an artboard", { detail: "Press F and draw one, then paste again." });
    return true;
  }
  void Promise.all(images.map(async (file): Promise<LayerTreeInput | null> => {
    const dataUrl = await readFileAsDataUrl(file);
    if (!RASTER_DATA_URL.test(dataUrl)) return null;
    const natural = await measureImageSize(dataUrl);
    const maxW = Math.max(160, Math.min(640, (target.frameWidth ?? 640) - 32));
    let width = natural?.width ?? 320;
    let height = natural?.height ?? 240;
    if (width > maxW) {
      const scale = maxW / width;
      width = Math.round(width * scale);
      height = Math.round(height * scale);
    }
    const baseName = file.name.replace(/\.[^.]+$/, "").trim() || "Image";
    return {
      tag: "img",
      name: baseName,
      attrs: { src: dataUrl, alt: baseName },
      styles: { width: `${Math.max(16, width)}px`, height: `${Math.max(16, height)}px`, "max-width": "100%", "object-fit": "contain" },
    };
  })).then((nodes) => {
    const valid = nodes.filter((node): node is LayerTreeInput => node !== null);
    if (valid.length === 0) {
      editor.toast("Image could not be pasted", { detail: "Only PNG, JPEG, GIF, WebP and AVIF images up to 10 MB are supported.", tone: "error" });
      return;
    }
    const fresh = pasteTarget(editor, explicitAnchor);
    if (!fresh) {
      editor.toast("Paste needs an artboard", { detail: "Press F and draw one, then paste again." });
      return;
    }
    editor.edit(valid.map((node, i): LayerPatchOp => ({ op: "insert", parentId: fresh.parentId, index: fresh.at + i, node })), "Paste image", ({ created }) => created);
  }).catch(() => {
    editor.toast("Image could not be pasted", { tone: "error" });
  });
  return true;
}

function readPasted(editor: Editor, data: DataTransfer | null, frameWidth?: number): Pasted {
  const layers = data?.getData(LAYERS_TYPE) || (data && data.types.length > 0 ? "" : kept);
  if (layers) {
    try {
      const parsed = JSON.parse(layers) as Pasted;
      return Array.isArray(parsed?.items) ? { frames: parsed.frames === true, items: parsed.items } : { frames: false, items: [] };
    } catch {
      return { frames: false, items: [] };
    }
  }
  const design = data && readDesignData(data);
  if (design) return { frames: false, items: design.nodes, missing: design.dropped };
  const plain = data?.getData("text/plain") ?? "";
  const rawHtml = (data && readSvgSource(data)) ?? (/^\s*<[a-z][\s\S]*>\s*$/i.test(plain)
    ? plain
    : (data?.getData("text/html") ?? "").replace(/^[\s\S]*<!--StartFragment-->|<!--EndFragment-->[\s\S]*$/g, ""));
  if (rawHtml.trim()) {
    const imported = importHtml(rawHtml, { tokens: editor.state.doc.tokens, width: frameWidth });
    if (imported.nodes.length > 0) return { frames: false, items: imported.nodes, dropped: imported.dropped };
  }
  return { frames: false, items: plain.trim() ? [{ tag: "p", text: plain.trim() }] : [] };
}

const IMAGE_WRAPPER_TAGS = new Set(["html", "head", "body", "meta", "title", "style", "div", "span", "a", "figure", "picture", "p"]);

/** True when clipboard HTML wraps only an image (e.g. browser "Copy image") with no text or rich structure. */
function isImageOnlyHtml(rawHtml: string): boolean {
  const fragment = rawHtml.replace(/^[\s\S]*<!--StartFragment-->|<!--EndFragment-->[\s\S]*$/g, "");
  let hasImg = false;
  let other = false;
  const visit = (children: readonly HtmlChild[]): void => {
    for (const child of children) {
      if (other) return;
      if (typeof child === "string") {
        if (child.trim() !== "") other = true;
        continue;
      }
      if (child.tag === "img") {
        hasImg = true;
        continue;
      }
      if (child.tag === "meta" || child.tag === "style" || child.tag === "title") continue;
      if (!IMAGE_WRAPPER_TAGS.has(child.tag)) {
        other = true;
        return;
      }
      visit(child.children);
    }
  };
  visit(parseHtml(fragment));
  return hasImg && !other;
}

/** Puts copied layers after the selection, inside a selected box, or on the page if they are artboards. */
export function pasteInto(editor: Editor, data: DataTransfer | null): boolean {
  const hasLayers = Boolean(data?.getData(LAYERS_TYPE));
  const rawHtml = data?.getData("text/html") ?? "";
  // Programs that copy a drawing often add a picture of it. The drawing itself is worth more.
  const isDrawing = Boolean(data && readSvgSource(data));
  const preferImageFiles = !hasLayers && !isDrawing && (!rawHtml.trim() || isImageOnlyHtml(rawHtml));
  if (preferImageFiles && data?.files && data.files.length > 0 && pasteImageFiles(editor, data.files)) return true;
  const target = pasteTarget(editor);
  const { frames, items, dropped, missing } = readPasted(editor, data, target?.frameWidth);
  if (items.length === 0) return false;
  const { doc, pageId } = editor.state;
  if (frames) {
    const boards = items as readonly LayerTreeInput[];
    const page = doc.pages.find((item) => item.id === pageId)!;
    const right = Math.max(0, ...page.frameIds.map((id) => doc.frames[id]!.x + doc.frames[id]!.width + 80));
    const first = Math.min(...boards.map((board) => Number(board.styles?.left) || 0));
    editor.edit(boards.map((node): LayerPatchOp => ({ op: "insert", parentId: pageId, node: { ...node, styles: { ...node.styles, left: right + (Number(node.styles?.left) || 0) - first } } })), "Paste artboard", ({ created }) => created);
    return true;
  }
  if (!target) {
    editor.toast("Paste needs an artboard", { detail: "Press F and draw one, then paste again." });
    return true;
  }
  editor.edit(items.map((input, i): LayerPatchOp => ({ op: "insert", parentId: target.parentId, index: target.at + i, node: input })), "Paste", ({ created }) => created);
  if (dropped?.length) editor.reportDropped(dropped);
  if (missing?.length) editor.toast("Some parts were not in the copied data", { detail: missing.slice(0, 3).join(". ") });
  return true;
}
