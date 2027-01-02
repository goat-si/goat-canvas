import { isId } from "./ids.ts";
import { ancestorsOf, rootIdOf, subtreeIds } from "./tree.ts";
import type { CanvasDoc, LayerNode, LayerQuery } from "./types.ts";

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();
/** Name and text of a layer as they are compared. A layer never changes, it is replaced, so this holds for good. */
const words = new WeakMap<LayerNode, { readonly name: string; readonly text: string }>();
function wordsOf(node: LayerNode) {
  let known = words.get(node);
  if (!known) words.set(node, (known = { name: squeeze(node.name), text: squeeze(node.text ?? "") }));
  return known;
}

/** Whole values win over parts of them, and the same letter case wins over another one. Only the best kind of match counts. */
function closest(layers: readonly LayerNode[], wanted: string, whole: boolean, fields: readonly ("name" | "text")[]): readonly LayerNode[] {
  const needle = squeeze(wanted);
  if (!needle) return [];
  const lower = needle.toLowerCase();
  const kinds = [(value: string) => value === needle, (value: string) => value.toLowerCase() === lower, (value: string) => value.toLowerCase().includes(lower)];
  for (const fits of whole ? kinds.slice(0, 2) : kinds) {
    const found = layers.filter((node) => fields.some((field) => fits(wordsOf(node)[field])));
    if (found.length > 0) return found;
  }
  return [];
}

/** What a layer holds, without its own size, colors and name, so that one drawing is the same everywhere. */
function content(doc: CanvasDoc, node: LayerNode, isTop = true): string {
  const own = isTop ? [node.tag, node.attrs.viewBox, node.text] : [node.tag, node.attrs, node.styles, node.text, node.hidden];
  return JSON.stringify([own, node.children.map((id) => content(doc, doc.nodes[id]!, false))]);
}

/** The artboards or the layer that `where` names: an ID, the name of artboards, or the name of a page. Empty if there is none. */
export function scopeOf(doc: CanvasDoc, where: string): readonly string[] {
  if (isId(where) && doc.nodes[where]) return rootIdOf(doc, where) ? [where] : [];
  const page = doc.pages.find((item) => item.id === where);
  if (page) return page.frameIds;
  const named = doc.pages.flatMap((item) => item.frameIds).filter((id) => doc.nodes[id]?.name === where);
  return named.length > 0 ? named : doc.pages.filter((item) => item.name === where).flatMap((item) => item.frameIds);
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
  if (wanted.any !== undefined) layers = closest(layers, wanted.any, whole, ["name", "text"]);
  if (wanted.name !== undefined) layers = closest(layers, wanted.name, whole, ["name"]);
  if (wanted.text !== undefined) layers = closest(layers, wanted.text, whole, ["text"]);
  return layers;
}

export const pathOf = (doc: CanvasDoc, id: string) => ancestorsOf(doc, id).map((item) => item.name).reverse().join(" / ");
