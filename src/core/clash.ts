import { changedNodes, sameList } from "./tree.ts";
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

/** The order of the layers inside a layer is looked at layer by layer in `findClash`, because most changes of a list fit together. */
const edits = (a: LayerNode, b: LayerNode): string[] => [...changedFields(a, b).filter((field) => field !== "children"), ...(a.parentId === b.parentId ? [] : ["place"])];

/** The items that can have been moved to get from `was` to `next`. If two have changed places, it can have been either of them. */
export function movedItems(was: readonly string[], next: readonly string[]): string[] {
  const place = new Map(was.map((id, i) => [id, i]));
  const ids = next.filter((id) => place.has(id));
  const at = ids.map((id) => place.get(id)!);
  // The longest row that can stay as it is, counted up to each item and from there on.
  const before = at.map(() => 1);
  const after = at.map(() => 1);
  for (let i = 0; i < at.length; i += 1) for (let j = 0; j < i; j += 1) if (at[j]! < at[i]!) before[i] = Math.max(before[i]!, before[j]! + 1);
  for (let i = at.length - 1; i >= 0; i -= 1) for (let j = i + 1; j < at.length; j += 1) if (at[j]! > at[i]!) after[i] = Math.max(after[i]!, after[j]! + 1);
  const most = Math.max(0, ...before);
  const inRow = ids.map((_, i) => before[i]! + after[i]! - 1 === most);
  // An item that every longest row needs has stayed.
  const stays = (i: number) => inRow[i] && !ids.some((_, j) => j !== i && inRow[j] && before[j] === before[i]);
  return ids.filter((_, i) => !stays(i));
}

/** A layer that both sides have moved in the same list, to different places. */
function movedTwice(theirs: Span, ours: Span, id: string): string | undefined {
  const list = (doc: CanvasDoc) => doc.nodes[id]?.children ?? [];
  const [old, now, was, next] = [...theirs, ...ours].map(list) as [readonly string[], readonly string[], readonly string[], readonly string[]];
  const set = movedItems(old, now);
  if (set.length === 0 || sameList(next.filter((item) => now.includes(item)), now.filter((item) => next.includes(item)))) return undefined;
  return movedItems(was, next).find((item) => set.includes(item));
}

/**
 * Finds the first thing that `ours` would take away from `theirs`. The two spans can start from the same document, or ours
 * can start where theirs ends.
 */
export function findClash(theirs: Span, ours: Span): Clash | null {
  const clash = (id: string, fields: readonly string[]): Clash => ({ id, name: (theirs[1].nodes[id] ?? theirs[0].nodes[id] ?? ours[1].nodes[id])?.name ?? id, fields });
  const removed = ([before, after]: Span, id: string | null) => id !== null && Boolean(before.nodes[id]) && !after.nodes[id];
  /** Whether they have given the layer another place in the list out of which ours takes it. */
  const placed = (list: string | null | undefined, id: string) => {
    const [old, now] = [theirs[0].nodes[list ?? ""], theirs[1].nodes[list ?? ""]];
    return old !== undefined && now !== undefined && old !== now && movedItems(old.children, now.children).includes(id);
  };
  for (const id of changedNodes(ours[0].nodes, ours[1].nodes)) {
    const [was, next] = [ours[0].nodes[id], ours[1].nodes[id]];
    const [old, now] = [theirs[0].nodes[id], theirs[1].nodes[id]];
    if (next && next.parentId !== was?.parentId && removed(theirs, next.parentId)) return clash(next.parentId!, ["deleted"]);
    if (was && next?.parentId !== was.parentId && !(was.parentId && removed(ours, was.parentId)) && placed(was.parentId, id)) return clash(id, [next ? "place" : "deleted"]);
    if (!next) {
      if (now && (!old || edits(old, now).length > 0 || movedItems(old.children, now.children).length > 0)) return clash(id, ["deleted"]);
    } else if (!was) {
      if (now && !old) return clash(id, ["id"]);
    } else if (removed(theirs, id)) {
      if (edits(was, next).length > 0) return clash(id, ["deleted"]);
    } else if (old && now) {
      const different = new Set(edits(next, now));
      const set = new Set(edits(old, now));
      const fields = edits(was, next).filter((field) => set.has(field) && different.has(field));
      if (fields.length > 0) return clash(id, fields);
      const twice = movedTwice(theirs, ours, id);
      if (twice) return clash(twice, ["place"]);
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
