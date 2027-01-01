import type { ArtboardFrame, CanvasDoc, LayerNode } from "./types.ts";

export function rootIdOf(doc: CanvasDoc, nodeId: string): string | null {
  let node = doc.nodes[nodeId];
  for (let guard = 0; node && guard < 10_000; guard += 1) {
    if (node.parentId === null) return doc.frames[node.id] ? node.id : null;
    node = doc.nodes[node.parentId];
  }
  return null;
}

export function frameOf(doc: CanvasDoc, nodeId: string): ArtboardFrame | null {
  const root = rootIdOf(doc, nodeId);
  return root ? doc.frames[root] ?? null : null;
}

/** The layer and everything inside it, parents first. */
export function subtreeIds(nodes: CanvasDoc["nodes"], nodeId: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const queue = [nodeId];
  while (queue.length > 0) {
    const id = queue.pop()!;
    const node = nodes[id];
    if (!node || seen.has(id)) continue;
    seen.add(id);
    found.push(id);
    for (let i = node.children.length - 1; i >= 0; i -= 1) queue.push(node.children[i]!);
  }
  return found;
}

/** Ancestors from the parent up to the artboard's root layer. */
export function ancestorsOf(doc: CanvasDoc, nodeId: string): LayerNode[] {
  const result: LayerNode[] = [];
  let node = doc.nodes[nodeId];
  while (node?.parentId && result.length < 10_000) {
    node = doc.nodes[node.parentId];
    if (node) result.push(node);
  }
  return result;
}

export function isInside(doc: CanvasDoc, nodeId: string, containerId: string): boolean {
  return nodeId === containerId || ancestorsOf(doc, nodeId).some((node) => node.id === containerId);
}

/** Whether `after` takes the place away that a text layer has in `before`: it is gone, holds no text any more, or is somewhere else. */
export function losesPlace(before: CanvasDoc, after: CanvasDoc, nodeId: string): boolean {
  const node = after.nodes[nodeId];
  if (!node || node.text === undefined || node.children.length > 0) return true;
  const place = (doc: CanvasDoc) => [frameOf(doc, nodeId)?.pageId ?? "", doc.nodes[nodeId]?.tag ?? "", ...ancestorsOf(doc, nodeId).map(({ id }) => id)];
  return !sameList(place(before), place(after));
}

/** Drops every layer whose ancestor is in the list too. Keeps document order of the input. */
export function topMost(doc: CanvasDoc, ids: readonly string[]): string[] {
  const set = new Set(ids);
  return [...set].filter((id) => doc.nodes[id] && !ancestorsOf(doc, id).some((node) => set.has(node.id)));
}

/** The nearest drawing that holds this layer, or the layer itself. People select a drawing as one thing. */
export function drawingRoot(doc: CanvasDoc, nodeId: string): string {
  const chain = [doc.nodes[nodeId], ...ancestorsOf(doc, nodeId)];
  return chain.filter((node) => node?.tag === "svg").at(-1)?.id ?? nodeId;
}

export function textOf(doc: CanvasDoc, nodeId: string): string {
  return subtreeIds(doc.nodes, nodeId).map((id) => doc.nodes[id]?.text?.trim() ?? "").filter(Boolean).join(" ");
}

export function isLocked(doc: CanvasDoc, nodeId: string): boolean {
  return Boolean(doc.nodes[nodeId]?.locked) || ancestorsOf(doc, nodeId).some((node) => node.locked);
}

export function shallowEqual(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
}

export const sameList = (a: readonly string[], b: readonly string[]) => a === b || (a.length === b.length && a.every((id, i) => id === b[i]));

export function sameLinks(a: LayerNode, b: LayerNode): boolean {
  return a.component === b.component && a.instanceOf === b.instanceOf && a.sourceId === b.sourceId &&
    a.linkToArtboardId === b.linkToArtboardId && a.transition === b.transition && sameList(a.overrides ?? [], b.overrides ?? []);
}

export function sameNode(a: LayerNode, b: LayerNode): boolean {
  return (
    a === b ||
    (a.tag === b.tag && a.name === b.name && a.parentId === b.parentId && a.text === b.text && Boolean(a.hidden) === Boolean(b.hidden) &&
      Boolean(a.locked) === Boolean(b.locked) && (a.moves ?? 0) === (b.moves ?? 0) && sameLinks(a, b) && sameList(a.children, b.children) && shallowEqual(a.styles, b.styles) && shallowEqual(a.attrs, b.attrs))
  );
}

/** Layer IDs that differ between two versions, by reference first and by value second. */
export function changedNodes(before: CanvasDoc["nodes"], after: CanvasDoc["nodes"]): string[] {
  if (before === after) return [];
  const ids: string[] = [];
  for (const id in after) {
    const a = before[id];
    const b = after[id]!;
    if (a !== b && (!a || !sameNode(a, b))) ids.push(id);
  }
  for (const id in before) if (!after[id]) ids.push(id);
  return ids;
}
