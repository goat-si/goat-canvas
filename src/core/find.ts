import { isId } from "./ids.ts";
import { ancestorsOf, rootIdOf, subtreeIds } from "./tree.ts";
import type { CanvasDoc, LayerNode, LayerQuery } from "./types.ts";

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

/** Whole values win over parts of them, and the same letter case wins over another one. Only the best kind of match counts. */
function closest(layers: readonly LayerNode[], wanted: string, whole: boolean, read: (node: LayerNode) => readonly (string | undefined)[]): readonly LayerNode[] {
  const needle = squeeze(wanted);
  if (!needle) return [];
  const lower = needle.toLowerCase();
  const values = layers.map((node) => [node, read(node).map((value) => squeeze(value ?? ""))] as const);
  const kinds = [(value: string) => value === needle, (value: string) => value.toLowerCase() === lower, (value: string) => value.toLowerCase().includes(lower)];
  for (const fits of whole ? kinds.slice(0, 2) : kinds) {
    const found = values.filter(([, options]) => options.some(fits));
    if (found.length > 0) return found.map(([node]) => node);
  }
  return [];
}

/** What a layer holds, without its own size, colors and name, so that one drawing is the same everywhere. */
function content(doc: CanvasDoc, node: LayerNode, isTop = true): string {
  const own = isTop ? [node.tag, node.attrs.viewBox, node.text] : [node.tag, node.attrs, node.styles, node.text, node.hidden];
  return JSON.stringify([own, node.children.map((id) => content(doc, doc.nodes[id]!, false))]);
}

/** The artboards or the layer that `where` names: an ID, or the name of artboards. Empty if there is none. */
export function scopeOf(doc: CanvasDoc, where: string): readonly string[] {
  if (isId(where) && doc.nodes[where]) return rootIdOf(doc, where) ? [where] : [];
  const page = doc.pages.find((item) => item.id === where);
  if (page) return page.frameIds;
  return doc.pages.flatMap((item) => item.frameIds).filter((id) => doc.nodes[id]?.name === where);
}

/**
 * Every layer that fits `query`, in document order. A text alone is looked for in names and in shown words. `inside` replaces
 * `in`, and `whole` leaves out layers of which only a part of the name or text fits.
 */
export function findLayers(doc: CanvasDoc, query: string | LayerQuery, { inside, whole = false }: { readonly inside?: string; readonly whole?: boolean } = {}): readonly LayerNode[] {
  const wanted: LayerQuery & { readonly any?: string } = typeof query === "string" ? { any: query } : query;
  const scope = inside !== undefined ? [inside] : wanted.in === undefined ? doc.pages.flatMap((page) => page.frameIds) : scopeOf(doc, wanted.in);
  let layers: readonly LayerNode[] = scope.flatMap((id) => subtreeIds(doc.nodes, id)).map((id) => doc.nodes[id]!);
  if (wanted.tag !== undefined) layers = layers.filter((node) => node.tag.toLowerCase() === wanted.tag!.trim().toLowerCase());
  if (wanted.like !== undefined) {
    const model = isId(wanted.like) ? doc.nodes[wanted.like] : undefined;
    const same = model && content(doc, model);
    layers = model ? layers.filter((node) => node.tag === model.tag && node.children.length === model.children.length && content(doc, node) === same) : [];
  }
  if (wanted.any !== undefined) layers = closest(layers, wanted.any, whole, (node) => [node.name, node.text]);
  if (wanted.name !== undefined) layers = closest(layers, wanted.name, whole, (node) => [node.name]);
  if (wanted.text !== undefined) layers = closest(layers, wanted.text, whole, (node) => [node.text]);
  return layers;
}

export const pathOf = (doc: CanvasDoc, id: string) => ancestorsOf(doc, id).map((item) => item.name).reverse().join(" / ");
