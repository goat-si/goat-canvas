import { createId } from "./ids.ts";
import { applyLayerPatches } from "./patch.ts";
import { cleanName } from "./sanitizer.ts";
import type { CanvasDoc } from "./types.ts";

export function createDoc(name = "Untitled"): CanvasDoc {
  return { id: "canvas", name, pages: [{ id: "page-1", name: "Page 1", frameIds: [] }], frames: {}, nodes: {}, comments: {} };
}

export function addPage(doc: CanvasDoc, name = `Page ${doc.pages.length + 1}`): { doc: CanvasDoc; pageId: string } {
  const pageId = createId("p");
  return { doc: { ...doc, pages: [...doc.pages, { id: pageId, name: cleanName(name) || "Page", frameIds: [] }] }, pageId };
}

export function renameDoc(doc: CanvasDoc, name: string): CanvasDoc {
  const clean = cleanName(name);
  return clean && clean !== doc.name ? { ...doc, name: clean } : doc;
}

export function renamePage(doc: CanvasDoc, pageId: string, name: string): CanvasDoc {
  const clean = cleanName(name);
  return clean ? { ...doc, pages: doc.pages.map((page) => (page.id === pageId ? { ...page, name: clean } : page)) } : doc;
}

/** Deletes a page with its artboards. The last page stays. */
export function deletePage(doc: CanvasDoc, pageId: string): CanvasDoc {
  const page = doc.pages.find((item) => item.id === pageId);
  if (!page || doc.pages.length < 2) return doc;
  const emptied = applyLayerPatches(doc, page.frameIds.map((nodeId) => ({ op: "delete", nodeId }) as const)).doc;
  return { ...emptied, pages: emptied.pages.filter((item) => item.id !== pageId) };
}
