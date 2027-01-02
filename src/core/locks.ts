import { ancestorsOf, sameList, shallowEqual, subtreeIds } from "./tree.ts";
import type { CanvasDoc, LayerNode } from "./types.ts";

/** What a person sees of a layer. Links that end because their target is gone are not an edit of the layer. */
const looksSame = (a: LayerNode, b: LayerNode) => a === b || (
  a.tag === b.tag && a.name === b.name && a.text === b.text && a.parentId === b.parentId && Boolean(a.hidden) === Boolean(b.hidden) && Boolean(a.locked) === Boolean(b.locked) &&
  sameList(a.children, b.children) && shallowEqual(a.styles, b.styles) && shallowEqual(a.attrs, b.attrs));

/**
 * Locked layers and artboards of `before` that are changed, moved, filled or gone in `after`, whatever led to it. Everything inside
 * a locked layer counts as locked. `unlocked` are those that the caller has unlocked on purpose.
 *
 * Only agents are held to this. A person unlocks a layer with a click, and deleting a page or merging two versions must work.
 */
export function brokenLocks(before: CanvasDoc, after: CanvasDoc, unlocked: ReadonlySet<string>): string[] {
  return Object.values(before.nodes).filter((node) => {
    if (!node.locked || unlocked.has(node.id) || ancestorsOf(before, node.id).some((item) => item.locked && !unlocked.has(item.id))) return false;
    const [old, now] = [before.frames[node.id], after.frames[node.id]];
    if (old && (!now || !shallowEqual({ ...old, rev: 0 }, { ...now, rev: 0 }))) return true;
    return subtreeIds(before.nodes, node.id).some((id) => !after.nodes[id] || !looksSame(before.nodes[id]!, after.nodes[id]!));
  }).map((node) => node.id);
}
