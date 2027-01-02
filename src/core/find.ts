import { hash } from "./hash.ts";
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

/** Attributes that only say how large or in which color something is, or how it is called. */
const LOOKS = new Set("id class title role alt width height fill stroke stroke-width stroke-linecap stroke-linejoin stroke-opacity fill-opacity opacity color".split(" "));
/** What a layer holds, without its own size, colors and name, so that one drawing is the same everywhere. */
const content = (doc: CanvasDoc, node: LayerNode): string => JSON.stringify(partsOf(doc, node, true));
function partsOf(doc: CanvasDoc, node: LayerNode, isTop: boolean): unknown {
  const attrs = isTop ? Object.entries(node.attrs).filter(([name]) => !LOOKS.has(name) && !name.startsWith("aria-")) : Object.entries(node.attrs);
  const own = isTop ? [node.tag, attrs, node.text] : [node.tag, attrs, node.styles, node.text, node.hidden];
  return [own, node.children.map((id) => partsOf(doc, doc.nodes[id]!, false))];
}
/** Whether a layer holds anything that others can hold too. Two empty boxes are not alike, they are only both empty. */
export const holdsContent = (node: LayerNode): boolean => node.children.length > 0 || Boolean(node.text?.trim()) || ["src", "d", "points"].some((name) => node.attrs[name]);
/** A short mark for a drawing. Drawings that `like` finds for each other have the same one. */
export const markOf = (doc: CanvasDoc, node: LayerNode): string => hash(content(doc, node)).slice(0, 4);

/** The artboards or the layer that `where` names: an ID, the name of artboards, or the name of a page. Empty if there is none. */
export function scopeOf(doc: CanvasDoc, where: string): readonly string[] {
  if (isId(where) && doc.nodes[where]) return rootIdOf(doc, where) ? [where] : [];
  const page = doc.pages.find((item) => item.id === where);
  if (page) return page.frameIds;
  const named = doc.pages.flatMap((item) => item.frameIds).filter((id) => doc.nodes[id]?.name === where);
  return named.length > 0 ? named : doc.pages.filter((item) => item.name === where).flatMap((item) => item.frameIds);
}

/** The layers of these artboards or layers, in document order. */
export const layersIn = (doc: CanvasDoc, scope: readonly string[]): readonly LayerNode[] => scope.flatMap((id) => subtreeIds(doc.nodes, id)).map((id) => doc.nodes[id]!);

/**
 * Those of `layers` that fit `query`. A text alone is looked for in names and in shown words. `whole` leaves out layers of which
 * only a part of the name or text fits. `in` and `nth` are up to the caller.
 */
export function matchLayers(doc: CanvasDoc, layers: readonly LayerNode[], query: string | LayerQuery, whole = false): readonly LayerNode[] {
  const wanted: LayerQuery & { readonly any?: string } = typeof query === "string" ? { any: query } : query;
  let found = layers;
  if (wanted.tag !== undefined) found = found.filter((node) => node.tag.toLowerCase() === wanted.tag!.trim().toLowerCase());
  if (wanted.like !== undefined) {
    const model = isId(wanted.like) ? doc.nodes[wanted.like] : undefined;
    const same = model && content(doc, model);
    found = model ? found.filter((node) => node.tag === model.tag && node.children.length === model.children.length && content(doc, node) === same) : [];
  }
  if (wanted.any !== undefined) found = closest(found, wanted.any, whole, ["name", "text"]);
  if (wanted.name !== undefined) found = closest(found, wanted.name, whole, ["name"]);
  if (wanted.text !== undefined) found = closest(found, wanted.text, whole, ["text"]);
  return found;
}

export const pathOf = (doc: CanvasDoc, id: string) => ancestorsOf(doc, id).map((item) => item.name).reverse().join(" / ");
