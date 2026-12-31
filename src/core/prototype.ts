import { isId } from "./ids.ts";
import { MAX_FRAME, MIN_FRAME } from "./patch.ts";
import { resolveStyleTokens } from "./tokens.ts";
import type { CanvasDoc, LayerNode } from "./types.ts";

const validSize = (value: number) => Number.isFinite(value) && value >= MIN_FRAME && value <= MAX_FRAME;

/** Resolve visibility before serializing a subtree, including token-bound and percentage opacity. */
export function visibleArtwork(doc: CanvasDoc, node: LayerNode): boolean {
  if (node.hidden) return false;
  const styles = resolveStyleTokens(node.styles, doc.tokens);
  if (/^none$/i.test(styles.display?.trim() ?? "") || /^(hidden|collapse)$/i.test(styles.visibility?.trim() ?? "")) return false;
  const opacity = styles.opacity?.trim().replace(/^calc\(\s*([^()]*)\s*\)$/i, "$1").trim().replace(/%$/, "");
  return !opacity || !(Number(opacity) <= 0);
}

function visibleFrame(doc: CanvasDoc, id: string | undefined): id is string {
  if (!isId(id)) return false;
  const frame = doc.frames[id];
  const root = doc.nodes[id];
  return !!frame && frame.id === id && validSize(frame.width) && validSize(frame.height)
    && root?.id === id && root.parentId === null && visibleArtwork(doc, root);
}

/** Live links can leave the page. Only offer a destination that still has a visible, listed artboard. */
export function presentable(doc: CanvasDoc, id: string | undefined): id is string {
  return visibleFrame(doc, id) && doc.pages.some((page) => page.id === doc.frames[id]!.pageId && page.frameIds.includes(id));
}

export function presentationOrder(doc: CanvasDoc, pageId: string): string[] {
  const ids = doc.pages.find((page) => page.id === pageId)?.frameIds ?? [];
  return [...new Set(ids)].filter((id) => visibleFrame(doc, id) && doc.frames[id]!.pageId === pageId);
}
