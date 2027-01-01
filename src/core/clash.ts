import { changedNodes } from "./tree.ts";
import type { CanvasDoc, LayerNode } from "./types.ts";
import { changedFields } from "./versions.ts";

/** Something that two sides have changed at the same time, each without knowing of the other. */
export interface Clash {
  readonly id: string;
  readonly name: string;
  /** The fields that both have set, or `deleted` when one side removes what the other has changed. */
  readonly fields: readonly string[];
}

export type Span = readonly [before: CanvasDoc, after: CanvasDoc];

const PLACE = ["pageId", "x", "y", "width", "height"] as const;

/** The order of the layers inside a layer does not count, because lists of two sides can be joined. */
const edits = (a: LayerNode, b: LayerNode): string[] => [...changedFields(a, b).filter((field) => field !== "children"), ...(a.parentId === b.parentId ? [] : ["place"])];

/**
 * Finds the first thing that `ours` would take away from `theirs`. The two spans can start from the same document, or ours
 * can start where theirs ends.
 */
export function findClash(theirs: Span, ours: Span): Clash | null {
  const clash = (id: string, fields: readonly string[]): Clash => ({ id, name: (theirs[1].nodes[id] ?? theirs[0].nodes[id] ?? ours[1].nodes[id])?.name ?? id, fields });
  const removed = ([before, after]: Span, id: string | null) => id !== null && Boolean(before.nodes[id]) && !after.nodes[id];
  for (const id of changedNodes(ours[0].nodes, ours[1].nodes)) {
    const [was, next] = [ours[0].nodes[id], ours[1].nodes[id]];
    const [old, now] = [theirs[0].nodes[id], theirs[1].nodes[id]];
    if (next && next.parentId !== was?.parentId && removed(theirs, next.parentId)) return clash(next.parentId!, ["deleted"]);
    if (!next) {
      if (now && (!old || edits(old, now).length > 0)) return clash(id, ["deleted"]);
    } else if (!was) {
      if (now) return clash(id, ["id"]);
    } else if (removed(theirs, id)) {
      if (edits(was, next).length > 0) return clash(id, ["deleted"]);
    } else if (old && now) {
      const different = new Set(edits(next, now));
      const set = new Set(edits(old, now));
      const fields = edits(was, next).filter((field) => set.has(field) && different.has(field));
      if (fields.length > 0) return clash(id, fields);
    }
  }
  for (const id of changedNodes(theirs[0].nodes, theirs[1].nodes)) {
    const [old, now] = [theirs[0].nodes[id], theirs[1].nodes[id]];
    if (now && now.parentId !== old?.parentId && removed(ours, now.parentId)) return clash(now.parentId!, ["deleted"]);
  }
  for (const id in ours[0].frames) {
    const [was, next] = [ours[0].frames[id]!, ours[1].frames[id]];
    const [old, now] = [theirs[0].frames[id], theirs[1].frames[id]];
    if (was === next || !old || !now || old === now) continue;
    const fields = PLACE.filter((key) => old[key] !== now[key] && (!next || (next[key] !== was[key] && next[key] !== now[key])));
    if (fields.length > 0) return clash(id, next ? fields : ["deleted"]);
  }
  for (const id in ours[1].comments) {
    const [was, next] = [ours[0].comments[id], ours[1].comments[id]!];
    const [old, now] = [theirs[0].comments[id], theirs[1].comments[id]];
    if (!was || was === next || !old) continue;
    if (!now) return clash(id, ["deleted"]);
    if (was.resolved !== next.resolved && old.resolved !== now.resolved && next.resolved !== now.resolved) return clash(id, ["resolved"]);
  }
  return null;
}
