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

type Field = "name" | "text" | "any";
const valuesOf = (node: LayerNode, field: Field) => (field === "any" ? [wordsOf(node).name, wordsOf(node).text] : [wordsOf(node)[field]]);
/** Layers by their words, for lists that are searched more than once. `null` stands for a list that was searched once. */
const indexes = new WeakMap<readonly LayerNode[], ReadonlyMap<string, readonly LayerNode[]> | null>();
function indexOf(layers: readonly LayerNode[]) {
  const known = indexes.get(layers);
  if (known !== undefined && known !== null) return known;
  if (known === undefined) {
    indexes.set(layers, null);
    return null;
  }
  const index = new Map<string, LayerNode[]>();
  for (const node of layers) for (const field of ["name", "text", "any"] as const) {
    for (const key of new Set(valuesOf(node, field).flatMap((value) => [`${field}=${value}`, `${field}~${value.toLowerCase()}`]))) {
      const same = index.get(key);
      if (same) same.push(node);
      else index.set(key, [node]);
    }
  }
  indexes.set(layers, index);
  return index;
}

/** Whole values win over parts of them, and the same letter case wins over another one. Only the best kind of match counts. */
function closest(layers: readonly LayerNode[], wanted: string, whole: boolean, field: Field, fits: (node: LayerNode) => boolean): readonly LayerNode[] {
  const needle = squeeze(wanted);
  if (!needle) return [];
  const lower = needle.toLowerCase();
  const index = indexOf(layers);
  const scan = (test: (value: string) => boolean) => layers.filter((node) => valuesOf(node, field).some(test) && fits(node));
  const kinds = [
    () => (index ? (index.get(`${field}=${needle}`) ?? []).filter(fits) : scan((value) => value === needle)),
    () => (index ? (index.get(`${field}~${lower}`) ?? []).filter(fits) : scan((value) => value.toLowerCase() === lower)),
    () => scan((value) => value.toLowerCase().includes(lower)),
  ];
  for (const find of whole ? kinds.slice(0, 2) : kinds) {
    const found = find();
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

/** What `where` names: a layer or artboard by ID, a page by ID, artboards by name, or pages by name. Empty if there is none. */
export function scopeOf(doc: CanvasDoc, where: string): { readonly ids: readonly string[]; readonly isPage: boolean } {
  if (isId(where) && doc.nodes[where]) return { ids: rootIdOf(doc, where) ? [where] : [], isPage: false };
  const page = doc.pages.find((item) => item.id === where);
  if (page) return { ids: page.frameIds, isPage: true };
  const named = doc.pages.flatMap((item) => item.frameIds).filter((id) => doc.nodes[id]?.name === where);
  return named.length > 0 ? { ids: named, isPage: false } : { ids: doc.pages.filter((item) => item.name === where).flatMap((item) => item.frameIds), isPage: true };
}

/** The layers of these artboards or layers, in document order. */
export const layersIn = (doc: CanvasDoc, scope: readonly string[]): readonly LayerNode[] => scope.flatMap((id) => subtreeIds(doc.nodes, id)).map((id) => doc.nodes[id]!);

/** The layers that are in `where`. An artboard or layer is not in itself, so nothing that is done inside it can hit it. */
export function layersWithin(doc: CanvasDoc, where: string): readonly LayerNode[] {
  const { ids, isPage } = scopeOf(doc, where);
  return layersIn(doc, ids).filter((node) => isPage || !ids.includes(node.id));
}

const QUERY_TEXTS = ["id", "name", "text", "tag", "like", "in"];
/** Whether `value` has the form of a search. It can come from outside, where no schema has looked at it. */
export function isQuery(value: unknown): value is string | LayerQuery {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return typeof value === "string";
  const query = value as Record<string, unknown>;
  return QUERY_TEXTS.every((key) => query[key] === undefined || typeof query[key] === "string") && (query.nth === undefined || typeof query.nth === "number");
}

/**
 * Those of `layers` that fit `query`. A text alone is looked for in names and in shown words. `whole` leaves out layers of which
 * only a part of the name or text fits. `in` and `nth` are up to the caller.
 */
export function matchLayers(doc: CanvasDoc, layers: readonly LayerNode[], query: string | LayerQuery, whole = false): readonly LayerNode[] {
  const wanted: LayerQuery & { readonly any?: string } = typeof query === "string" ? { any: query } : query;
  const tag = wanted.tag?.trim().toLowerCase();
  const model = wanted.like !== undefined && isId(wanted.like) ? doc.nodes[wanted.like] : undefined;
  if (wanted.like !== undefined && !model) return [];
  const same = model && content(doc, model);
  const fits = (node: LayerNode) => (tag === undefined || node.tag.toLowerCase() === tag)
    && (!model || (node.tag === model.tag && node.children.length === model.children.length && content(doc, node) === same));
  // The first words are looked up among all layers, the next ones among what is left.
  const words = (["any", "name", "text"] as const).flatMap((field) => (wanted[field] === undefined ? [] : [[field, wanted[field]] as const]));
  if (words.length === 0) return layers.filter(fits);
  return words.reduce((found, [field, value]) => closest(found, value, whole, field, fits), layers);
}

export const pathOf = (doc: CanvasDoc, id: string) => ancestorsOf(doc, id).map((item) => item.name).reverse().join(" / ");
