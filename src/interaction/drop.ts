import { isContainerTag } from "../core/sanitizer.ts";
import { isInside } from "../core/tree.ts";
import type { CanvasDoc, LayerPatchOp } from "../core/types.ts";
import type { Point, Rect } from "../renderer/camera.ts";
import type { Stage } from "../renderer/stage.ts";
import type { Overlay } from "./overlay.ts";

export interface DropTarget {
  readonly parentId: string;
  /** The child the layer lands in front of, or null for the end. */
  readonly beforeId: string | null;
  readonly line: Rect | null;
  readonly parentRect: Rect | null;
}

export function canHold(doc: CanvasDoc, id: string): boolean {
  const node = doc.nodes[id];
  return Boolean(node && isContainerTag(node.tag) && !node.text?.trim() && !node.locked);
}

export function flowAxis(element: Element): "x" | "y" {
  const style = getComputedStyle(element);
  return style.display.includes("flex") && style.flexDirection.startsWith("row") ? "x" : "y";
}

/** Near the edge of a box a layer lands beside it, not in it. Otherwise nothing could go between two boxes that touch. */
function nearEdge(doc: CanvasDoc, stage: Stage, id: string, client: Point): boolean {
  const parentId = doc.nodes[id]?.parentId;
  const element = stage.styledElementOf(id);
  const parent = parentId ? stage.styledElementOf(parentId) : null;
  if (!element || !parent) return false;
  const rect = element.getBoundingClientRect();
  const [at, size] = flowAxis(parent) === "x" ? [client.x - rect.left, rect.width] : [client.y - rect.top, rect.height];
  const band = Math.min(10, size / 4);
  return at < band || at > size - band;
}

/** Finds the box under the pointer and the gap between its children where a layer would land. */
export function findDrop(doc: CanvasDoc, stage: Stage, overlay: Overlay, client: Point, moving: readonly string[]): DropTarget | null {
  const dragged = (id: string) => moving.some((item) => isInside(doc, id, item));
  const hit = stage.hit(client.x, client.y, dragged);
  if (!hit) return null;
  let parentId: string | null = hit.id;
  while (parentId && !canHold(doc, parentId)) parentId = doc.nodes[parentId]?.parentId ?? null;
  // One step only. Where a box and its last child end together, the layer goes after the child.
  if (parentId && nearEdge(doc, stage, parentId, client)) parentId = doc.nodes[parentId]!.parentId;
  const element = parentId ? stage.styledElementOf(parentId) : null;
  if (!parentId || !element) return null;
  const axis = flowAxis(element);
  const origin = overlay.toLocal(new DOMRect(client.x, client.y, 0, 0));
  const parentRect = overlay.rectOf(parentId);
  const children = doc.nodes[parentId]!.children.filter((id) => !moving.includes(id)).map((id) => ({ id, rect: overlay.rectOf(id), element: stage.styledElementOf(id) }))
    .filter((child): child is { id: string; rect: Rect; element: HTMLElement | SVGElement } => Boolean(child.rect && child.element && getComputedStyle(child.element).position !== "absolute"));
  const middle = (rect: Rect) => (axis === "x" ? rect.x + rect.width / 2 : rect.y + rect.height / 2);
  const at = children.findIndex((child) => origin[axis] < middle(child.rect));
  const next = at < 0 ? null : children[at]!;
  const previous = at < 0 ? children.at(-1) : children[at - 1];
  return { parentId, beforeId: next?.id ?? null, parentRect, line: dropLine(axis, previous?.rect, next?.rect, parentRect) };
}

function dropLine(axis: "x" | "y", previous: Rect | undefined, next: Rect | undefined, parent: Rect | null): Rect | null {
  const near = next ?? previous;
  if (!near) return parent ? { x: parent.x + 6, y: parent.y + 6, width: Math.max(8, parent.width - 12), height: 2 } : null;
  if (axis === "x") {
    const x = previous && next ? (previous.x + previous.width + next.x) / 2 : next ? next.x - 3 : previous!.x + previous!.width + 3;
    return { x: x - 1, y: near.y, width: 2, height: near.height };
  }
  const y = previous && next ? (previous.y + previous.height + next.y) / 2 : next ? next.y - 3 : previous!.y + previous!.height + 3;
  return { x: near.x, y: y - 1, width: near.width, height: 2 };
}

/** Move ops that put `ids` side by side in front of `beforeId`. Empty when they are there already. */
export function moveOps(doc: CanvasDoc, ids: readonly string[], parentId: string, beforeId: string | null): LayerPatchOp[] {
  const start = doc.nodes[parentId]!.children;
  let list = [...start];
  const ops = ids.map((nodeId): LayerPatchOp => {
    list = list.filter((id) => id !== nodeId);
    const at = beforeId ? list.indexOf(beforeId) : list.length;
    const index = at < 0 ? list.length : at;
    list.splice(index, 0, nodeId);
    return { op: "move", nodeId, parentId, index };
  });
  return list.length === start.length && list.every((id, i) => id === start[i]) ? [] : ops;
}
