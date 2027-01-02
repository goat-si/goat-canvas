import { replaceReferences, resolveStyleTokens, resolveSvgAttrs, tokenAttribute } from "./tokens.ts";
import { ancestorsOf, sameList, shallowEqual, subtreeIds } from "./tree.ts";
import type { CanvasDoc, LayerNode, StyleMap } from "./types.ts";

/** What an edit did besides its result. */
export interface EditFacts {
  /** Layers that were unlocked on purpose. */
  readonly unlocked?: readonly string[];
  /** Layers that were moved by name, also within their parent. */
  readonly moved?: readonly string[];
  readonly renamedTokens?: readonly { readonly from: string; readonly to: string }[];
}

/**
 * Locked layers and artboards of `before` that are changed, moved, filled or gone in `after`, whatever led to it. Everything inside
 * a locked layer counts as locked. An instance is unlocked with its component, unless it has a lock of its own.
 *
 * A new value of a token is no edit of the layers that use it, and neither is a new name. Another token in its place is one.
 *
 * Only agents are held to this. A person unlocks a layer with a click, and deleting a page or merging two versions must work.
 */
export function brokenLocks(before: CanvasDoc, after: CanvasDoc, { unlocked = [], moved = [], renamedTokens = [] }: EditFacts = {}): string[] {
  const open = new Set(unlocked);
  const wentOn = new Set(moved);
  const isHeld = (node: LayerNode) => Boolean(node.locked) && !open.has(node.id) && (node.overrides?.includes("locked") || !open.has(node.instanceOf ?? node.sourceId ?? ""));
  const inNewNames = (value: string) => renamedTokens.reduce((text, { from, to }) => replaceReferences(text, (name) => `$${name === from ? to : name}`), value);
  const renamed = (map: StyleMap, holdsTokens: (key: string) => boolean): StyleMap =>
    Object.fromEntries(Object.entries(map).map(([key, value]) => [key, holdsTokens(key) ? inNewNames(value) : value]));
  const sameValues = (a: StyleMap, b: StyleMap, resolve: typeof resolveStyleTokens, holdsTokens: (key: string) => boolean = () => true) => shallowEqual(a, b) ||
    (before.tokens !== after.tokens && (shallowEqual(renamed(a, holdsTokens), b) || shallowEqual(resolve(a, before.tokens), resolve(b, after.tokens))));
  // A link that ends because its target is gone is not an edit of the layer.
  const sameLink = (a: LayerNode, b: LayerNode) => (a.linkToArtboardId === b.linkToArtboardId && a.transition === b.transition) ||
    (b.linkToArtboardId === undefined && !after.frames[a.linkToArtboardId ?? ""]);
  const isSame = (a: LayerNode, b: LayerNode) => a === b || (
    a.tag === b.tag && a.name === b.name && a.text === b.text && a.parentId === b.parentId && Boolean(a.hidden) === Boolean(b.hidden) && Boolean(a.locked) === Boolean(b.locked) &&
    a.component === b.component && a.instanceOf === b.instanceOf && a.sourceId === b.sourceId && sameLink(a, b) &&
    sameList(a.children, b.children) && sameList(a.overrides ?? [], b.overrides ?? []) && sameValues(a.styles, b.styles, resolveStyleTokens) && sameValues(a.attrs, b.attrs, resolveSvgAttrs, tokenAttribute));
  /** The layers or artboards among which this one has its place. */
  const around = (doc: CanvasDoc, { id, parentId }: LayerNode) => (parentId === null ? doc.pages.find((page) => page.frameIds.includes(id))?.frameIds : doc.nodes[parentId]?.children) ?? [];
  /** Whether all locked layers of a list stand in the same order as before. Looked at once for each list, because a list can hold thousands. */
  const orders = new Map<readonly string[], boolean>();
  const heldInOrder = (old: readonly string[], now: readonly string[]) => {
    let isSame = orders.get(old);
    if (isSame === undefined) {
      const [was, is] = [new Set(old), new Set(now)];
      const held = (list: readonly string[], other: ReadonlySet<string>) => list.filter((id) => other.has(id) && isHeld(before.nodes[id]!));
      orders.set(old, (isSame = sameList(held(old, is), held(now, was))));
    }
    return isSame;
  };
  /** Others can come, go and change places beside a locked layer. It has moved if that was asked for, or if two locked ones have changed places. */
  const keepsPlace = (node: LayerNode) => {
    const [old, now] = [around(before, node), around(after, node)];
    if (old === now || (!wentOn.has(node.id) && heldInOrder(old, now))) return true;
    const ahead = (list: readonly string[], other: ReadonlySet<string>) =>
      list.slice(0, list.indexOf(node.id)).filter((id) => other.has(id) && (wentOn.has(node.id) || isHeld(before.nodes[id]!))).sort();
    return sameList(ahead(old, new Set(now)), ahead(now, new Set(old)));
  };

  return Object.values(before.nodes).filter((node) => {
    if (!isHeld(node) || ancestorsOf(before, node.id).some(isHeld)) return false;
    const [old, now] = [before.frames[node.id], after.frames[node.id]];
    if (old && (!now || !shallowEqual({ ...old, rev: 0 }, { ...now, rev: 0 }))) return true;
    if (!keepsPlace(node)) return true;
    return subtreeIds(before.nodes, node.id).some((id) => !after.nodes[id] || !isSame(before.nodes[id]!, after.nodes[id]!));
  }).map((node) => node.id);
}
