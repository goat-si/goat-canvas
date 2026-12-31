import { isInside, isLocked } from "../core/tree.ts";
import type { CanvasDoc, LayerPatchOp } from "../core/types.ts";
import { canHold, moveOps } from "../interaction/drop.ts";

export interface DropPlace {
  readonly id: string;
  readonly where: "before" | "after" | "inside";
}

/** Puts artboards in front of another one, in the order they have in the list. */
function boardOps(doc: CanvasDoc, ids: readonly string[], pageId: string, beforeId: string | null): LayerPatchOp[] {
  const start = doc.pages.find((page) => page.id === pageId)!.frameIds;
  let list = [...start];
  const ops = ids.map((nodeId): LayerPatchOp => {
    list = list.filter((id) => id !== nodeId);
    const index = beforeId ? list.indexOf(beforeId) : list.length;
    list.splice(index, 0, nodeId);
    return { op: "move", nodeId, parentId: pageId, index };
  });
  return list.every((id, i) => id === start[i]) ? [] : ops;
}

/** The moves of a drop in the layer list. Empty when the layers may not go there. */
export function dropOps(doc: CanvasDoc, moving: readonly string[], { id, where }: DropPlace): LayerPatchOp[] {
  if (moving.length === 0 || moving.some((item) => isInside(doc, id, item) || isLocked(doc, item))) return [];
  const after = (siblings: readonly string[]) => {
    const rest = siblings.filter((item) => !moving.includes(item));
    return where === "before" ? id : where === "after" ? rest[rest.indexOf(id) + 1] ?? null : null;
  };
  const boards = moving.filter((item) => doc.frames[item]);
  if (boards.length > 0) {
    const frame = doc.frames[id];
    if (boards.length < moving.length || !frame || where === "inside") return [];
    return boardOps(doc, boards, frame.pageId, after(doc.pages.find((page) => page.id === frame.pageId)!.frameIds));
  }
  const parentId = where === "inside" ? id : doc.nodes[id]?.parentId;
  if (!parentId || !canHold(doc, parentId) || isLocked(doc, parentId)) return [];
  return moveOps(doc, moving, parentId, after(doc.nodes[parentId]!.children));
}

/**
 * Where a drop lands for a pointer at `at`, from 0 at the top of a row to 1 at its bottom. null when nothing would move.
 * Below an open row comes its first layer, so there the lower edge means the place in front of that one.
 */
export function placeAt(doc: CanvasDoc, moving: readonly string[], id: string, at: number, open = false): DropPlace | null {
  const layers = moving.every((item) => !doc.frames[item]);
  const inside = layers && canHold(doc, id);
  const first = open && layers ? doc.nodes[id]?.children[0] : undefined;
  const place: DropPlace = inside && at > 0.28 && at < 0.72 ? { id, where: "inside" } : at < 0.5 ? { id, where: "before" } : first ? { id: first, where: "before" } : { id, where: "after" };
  return dropOps(doc, moving, place).length > 0 ? place : null;
}
