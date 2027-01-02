import { createId } from "./ids.ts";
import { applyLayerPatches } from "./patch.ts";
import { cleanName } from "./sanitizer.ts";
import type { CanvasDoc, CanvasPage, PatchResult } from "./types.ts";

export function createDoc(name = "Untitled"): CanvasDoc {
  return { id: "canvas", name, pages: [{ id: "page-1", name: "Page 1", frameIds: [] }], frames: {}, nodes: {}, comments: {} };
}

export function addPage(doc: CanvasDoc, name = `Page ${doc.pages.length + 1}`, index?: number): { doc: CanvasDoc; pageId: string } {
  const pageId = createId("p");
  const created: CanvasPage = { id: pageId, name: cleanName(name) || "Page", frameIds: [] };
  const pages = [...doc.pages];
  const at = typeof index === "number" && Number.isFinite(index) ? Math.max(0, Math.min(pages.length, Math.trunc(index))) : pages.length;
  pages.splice(at, 0, created);
  return { doc: { ...doc, pages }, pageId };
}

export function renameDoc(doc: CanvasDoc, name: string): CanvasDoc {
  const clean = cleanName(name);
  return clean && clean !== doc.name ? { ...doc, name: clean } : doc;
}

export function renamePage(doc: CanvasDoc, pageId: string, name: string): CanvasDoc {
  const clean = cleanName(name);
  return clean ? { ...doc, pages: doc.pages.map((page) => (page.id === pageId ? { ...page, name: clean } : page)) } : doc;
}

export interface PageUpdate {
  readonly pageId: string;
  readonly name: string;
}

/** Atomically renames one or more pages. Throws on unknown page IDs or empty names. */
export function updatePages(doc: CanvasDoc, updates: readonly PageUpdate[]): { readonly doc: CanvasDoc; readonly updated: readonly string[] } {
  const byId = new Map(doc.pages.map((page) => [page.id, page]));
  const nextNames = new Map<string, string>();
  for (const item of updates) {
    if (!byId.has(item.pageId)) throw new Error(`No page ${item.pageId}`);
    const clean = cleanName(item.name);
    if (!clean) throw new Error(`Page name for ${item.pageId} is empty`);
    nextNames.set(item.pageId, clean);
  }
  const updated: string[] = [];
  const pages = doc.pages.map((page) => {
    const next = nextNames.get(page.id);
    if (next === undefined || next === page.name) return page;
    updated.push(page.id);
    return { ...page, name: next };
  });
  return { doc: updated.length > 0 ? { ...doc, pages } : doc, updated };
}

/** Reorders all pages. Refuses partial lists, duplicates, or unknown page IDs. */
export function arrangePages(doc: CanvasDoc, pageIds: readonly string[]): CanvasDoc {
  const byId = new Map(doc.pages.map((page) => [page.id, page]));
  const seen = new Set<string>();
  const unknown: string[] = [];
  const duplicates: string[] = [];
  for (const id of pageIds) {
    if (!byId.has(id)) unknown.push(id);
    else if (seen.has(id)) duplicates.push(id);
    else seen.add(id);
  }
  const missing = doc.pages.map((page) => page.id).filter((id) => !seen.has(id));
  if (unknown.length > 0 || duplicates.length > 0 || missing.length > 0) {
    const parts: string[] = [];
    if (unknown.length > 0) parts.push(`unknown: ${unknown.join(", ")}`);
    if (duplicates.length > 0) parts.push(`duplicate: ${duplicates.join(", ")}`);
    if (missing.length > 0) parts.push(`missing: ${missing.join(", ")}`);
    throw new Error(`pageIds must be a complete permutation of all pages (${parts.join("; ")})`);
  }
  const pages = pageIds.map((id) => byId.get(id)!);
  const unchanged = pages.every((page, i) => page === doc.pages[i]);
  return unchanged ? doc : { ...doc, pages };
}

/** Deletes a page with its artboards and page-scoped comments, returning full PatchResult accounting. Refuses the last page. */
export function deletePageWithResult(
  doc: CanvasDoc,
  pageId: string,
  options: { readonly force?: boolean } = {},
): PatchResult & { readonly deletedFrames: readonly string[] } {
  const page = doc.pages.find((item) => item.id === pageId);
  if (!page) throw new Error(`No page ${pageId}`);
  if (doc.pages.length < 2) throw new Error("Cannot delete the last remaining page");
  if (page.frameIds.length > 0 && !options.force) {
    throw new Error(`Page ${pageId} contains ${page.frameIds.length} artboard(s). Pass force: true to delete a non-empty page`);
  }
  const deletedFrames = [...page.frameIds];
  const patched = deletedFrames.length > 0
    ? applyLayerPatches(doc, deletedFrames.map((nodeId) => ({ op: "delete", nodeId }) as const))
    : { doc, dropped: [], created: [], changed: [], frames: [] };
  const comments = Object.fromEntries(Object.entries(patched.doc.comments).filter(([, comment]) => comment.pageId !== pageId));
  const pages = patched.doc.pages.filter((item) => item.id !== pageId);
  return {
    ...patched,
    doc: { ...patched.doc, pages, comments },
    deletedFrames,
  };
}

/** Deletes a page with its artboards. The last page stays. */
export function deletePage(doc: CanvasDoc, pageId: string): CanvasDoc {
  const page = doc.pages.find((item) => item.id === pageId);
  if (!page || doc.pages.length < 2) return doc;
  return deletePageWithResult(doc, pageId, { force: true }).doc;
}
