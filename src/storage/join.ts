import { followsMaster, reconcileComponents } from "../core/components.ts";
import type { Replaced } from "../core/history.ts";
import type { FrameRecord } from "../core/records.ts";
import { settle } from "../core/patch.ts";
import { nameFromText } from "../core/sanitizer.ts";
import { ancestorsOf, rootIdOf, sameList, subtreeIds } from "../core/tree.ts";
import type { CanvasDoc, LayerNode } from "../core/types.ts";
import { changedFields, createAuthor, editCount, isAgents, isOnlyCarried, lostEdits, read, same, setLast } from "../core/versions.ts";

/** What a person has changed in an artboard and not stored yet, where it can be put into a newer version without a doubt. */
interface Edits {
  readonly fields: readonly { readonly id: string; readonly field: string }[];
  /** New layers with everything in them, named by their topmost one. */
  readonly added: readonly string[];
}
type LayerOf = (id: string) => LayerNode | undefined;
type StoredAt = (layer: string) => number | null;
export interface Joined {
  readonly doc: CanvasDoc;
  readonly replaced: Replaced;
}

const PLACE = ["x", "y", "width", "height"] as const;
const JOINS = /^(text$|styles\.|attrs\.)/;
const isLinked = (node: LayerNode) => Boolean(node.instanceOf || node.sourceId);
/** Whether nobody has named the layer, so that its name follows its text. Then a new name with a new text is no edit of its own. */
export const isNamedByText = ({ name, text }: LayerNode): boolean => text !== undefined && name === nameFromText(text);

/**
 * The edits in an artboard since `base`, or null if one of them is of another kind than text, styles, attributes and new layers.
 * `storedAt` gives the count of moves with which another artboard has a layer stored, or null.
 */
function editsOf(doc: CanvasDoc, base: FrameRecord, storedAt: StoredAt): Edits | null {
  const { id } = base.frame;
  const frame = doc.frames[id]!;
  const root = doc.nodes[id]!;
  // An instance takes its size over from the component, but not its place.
  const inherits = (key: string) => (key === "width" || key === "height") && Boolean(root.instanceOf) && !root.overrides?.includes("styles." + key);
  if (PLACE.some((key) => frame[key] !== base.frame[key] && !inherits(key))) return null;
  // An artboard whose page was deleted waits on the first page. Nobody has moved it there.
  if (frame.pageId !== base.frame.pageId && doc.pages.some((page) => page.id === base.frame.pageId)) return null;
  const fields: { id: string; field: string }[] = [];
  const added: string[] = [];
  const fresh = new Set<string>();
  const shown = new Set(subtreeIds(doc.nodes, id));
  for (const layer of shown) {
    const node = doc.nodes[layer]!;
    const was = base.nodes[layer];
    if (!was) {
      // A layer that is stored somewhere was moved here.
      if (storedAt(layer) !== null) return null;
      const parent = doc.nodes[node.parentId!]!;
      if (fresh.has(parent.id)) fresh.add(layer);
      else if (!isLinked(parent)) {
        fresh.add(layer);
        added.push(layer);
      } else if (node.overrides) return null;
      continue;
    }
    if (node.tag !== was.tag || Boolean(node.sourceId) !== Boolean(was.sourceId)) return null;
    const changed = changedFields(was, node);
    if (isLinked(node)) {
      // What an instance takes over from its master is no edit. What is set in the instance itself is.
      const own = new Set([...(was.overrides ?? []), ...(node.overrides ?? [])]);
      if (changed.some((field) => own.has(field) || field.startsWith("overrides.") || field === "instanceOf") || (!node.sourceId && node.parentId !== was.parentId)) return null;
      continue;
    }
    if (node.parentId !== was.parentId || (node.moves ?? 0) > (was.moves ?? 0)) return null;
    const both = (list: readonly string[], other: readonly string[]) => list.filter((child) => other.includes(child));
    if (!sameList(both(node.children, was.children), both(was.children, node.children))) return null;
    for (const field of changed) {
      if (field === "children") continue;
      if (!JOINS.test(field) && !(field === "name" && changed.includes("text") && isNamedByText(was) && isNamedByText(node))) return null;
      fields.push({ id: layer, field });
    }
  }
  for (const layer in base.nodes) {
    if (shown.has(layer) || followsMaster(doc, base.nodes, layer)) continue;
    // Shown in another artboard, and stored there: then it does not depend on this one where it is. Else it was deleted or moved here,
    // or it is only shown there because of a group around it.
    const now = doc.nodes[layer];
    if (!now || ((storedAt(layer) ?? -1) < (now.moves ?? 0) && !isOnlyCarried(now, base.nodes[layer]!))) return null;
  }
  return { fields, added };
}

/** Whether the person has changed nothing in this artboard. What its instances have taken over from a component elsewhere does not count. */
export function isUnedited(shown: CanvasDoc, base: FrameRecord, storedAt: StoredAt): boolean {
  const edits = shown.frames[base.frame.id] ? editsOf(shown, base, storedAt) : null;
  return edits !== null && edits.fields.length + edits.added.length === 0;
}

/** Whether something above the layer, or the layer itself, is a master or an instance. New layers mean something else there. */
const linksAbove = (doc: CanvasDoc, id: string) => [doc.nodes[id]!, ...ancestorsOf(doc, id)].map((node) => (isLinked(node) ? "instance" : node.component ? "master" : "")).join();

/**
 * Sets the fields of `edits` in `nodes`. `baseOf` gives the version of a layer that both sides started from, and `theirsOf` the one
 * that someone else has stored since. If an agent has set the same field, the person's value is shown, because it was set last. Answers
 * what it came before. null if a layer cannot take the value any more, or if another person has set the same field: undo in one window
 * is no place for the words of someone else.
 */
function setFields(nodes: Record<string, LayerNode>, edits: Edits["fields"], shown: CanvasDoc, baseOf: LayerOf, theirsOf: LayerOf, author: string): Replaced | null {
  const replaced = new Map<string, { was: LayerNode; theirs: LayerNode; fields: string[] }>();
  for (const { id, field } of edits) {
    const [was, mine, theirs] = [baseOf(id), shown.nodes[id]!, theirsOf(id)];
    if (!was || !theirs || !nodes[id] || theirs.tag !== mine.tag || isLinked(theirs) || (field === "text" && nodes[id].children.length > 0)) return null;
    const equal = same(read(mine, field), read(theirs, field));
    // Someone has given the layer a name of its own since.
    if (field === "name" && !isNamedByText(theirs)) continue;
    // Whoever has set it there has seen this edit, because a save without an answer did arrive. So theirs is the later one.
    if (!equal && mine.edits?.[field] && !lostEdits(mine, theirs).includes(field) && editCount(theirs, field) > editCount(mine, field)) continue;
    if (theirs.edits?.[field] !== was.edits?.[field] || !same(read(was, field), read(theirs, field))) {
      if (!equal && !isAgents(theirs, field)) return null;
      const item = replaced.get(id) ?? { was, theirs, fields: [] };
      item.fields.push(field);
      replaced.set(id, item);
    }
    if (!equal) nodes[id] = setLast(nodes[id], field, mine, theirs, author);
  }
  return [...replaced.values()];
}

/** The document with the new `nodes`. Where only the note of an edit is new, the layer and its artboard count as changed too. */
function withNodes(newer: CanvasDoc, nodes: Record<string, LayerNode>, author: string): CanvasDoc {
  const { doc } = settle(newer, reconcileComponents({ ...newer, nodes, author }, { before: newer }));
  const noted = Object.values(nodes).filter((node) => node !== newer.nodes[node.id] && doc.nodes[node.id] === newer.nodes[node.id]);
  const frames = { ...doc.frames };
  for (const { id } of noted) frames[rootIdOf(doc, id)!] = { ...frames[rootIdOf(doc, id)!]! };
  return { ...doc, frames, nodes: { ...doc.nodes, ...Object.fromEntries(noted.map((node) => [node.id, { ...doc.nodes[node.id]!, edits: node.edits! }])) } };
}

/**
 * The unsaved text, styles and attributes of `layers`, which someone else has taken to another artboard, set on them where they are
 * now. null if something else was changed in them too.
 */
export function followLayers(shown: CanvasDoc, newer: CanvasDoc, layers: readonly LayerNode[], baseOf: LayerOf, theirsOf: LayerOf): Joined | null {
  const author = shown.author ?? createAuthor();
  const nodes = { ...newer.nodes };
  const fields: { id: string; field: string }[] = [];
  for (const node of layers) {
    const was = baseOf(node.id);
    if (!was || isLinked(node)) return null;
    const changed = changedFields(was, node);
    for (const field of changed) {
      if (field === "children") continue;
      if (!JOINS.test(field) && !(field === "name" && changed.includes("text") && isNamedByText(was) && isNamedByText(node))) return null;
      fields.push({ id: node.id, field });
    }
  }
  const replaced = setFields(nodes, fields, shown, baseOf, theirsOf, author);
  return replaced && { doc: withNodes(newer, nodes, author), replaced };
}

/**
 * Puts what a person has changed in `shown` since `base` on top of `newer`, the document with the version of the artboard that
 * someone else has stored since. `wasSent` tells whether a new layer was in a save that got no answer. If it is missing now, it may
 * have been deleted by someone who saw it. Answers null if there is any doubt. Then the person's version has to be set aside.
 */
export function joinEdits(shown: CanvasDoc, base: FrameRecord, newer: CanvasDoc, storedAt: StoredAt, wasSent: (layer: string) => boolean): Joined | null {
  const edits = editsOf(shown, base, storedAt);
  const frameId = base.frame.id;
  if (!edits || !newer.frames[frameId] || edits.fields.some(({ id }) => newer.nodes[id] && rootIdOf(newer, id) !== frameId)) return null;
  const author = shown.author ?? createAuthor();
  const nodes: Record<string, LayerNode> = { ...newer.nodes };
  const replaced = setFields(nodes, edits.fields, shown, (id) => base.nodes[id], (id) => newer.nodes[id], author);
  if (!replaced) return null;
  for (const top of edits.added) {
    const parentId = shown.nodes[top]!.parentId!;
    const parent = nodes[parentId];
    if (!parent || rootIdOf(newer, parentId) !== frameId || parent.text !== undefined || linksAbove(shown, parentId) !== linksAbove(newer, parentId)) return null;
    for (const layer of subtreeIds(shown.nodes, top)) {
      const node = shown.nodes[layer]!;
      if (nodes[layer] || wasSent(layer) || (node.instanceOf && !newer.nodes[node.instanceOf]?.component)) return null;
      nodes[layer] = node;
    }
    const mine = shown.nodes[parentId]!.children;
    const place = mine.indexOf(top);
    const children = [...parent.children];
    const neighbour = mine.slice(0, place).findLast((id) => children.includes(id));
    // At the end it stays at the end. Else it stands behind the same layer as before.
    const last = mine.slice(place + 1).every((id) => edits.added.includes(id));
    children.splice(last ? children.length : neighbour === undefined ? 0 : children.indexOf(neighbour) + 1, 0, top);
    nodes[parentId] = { ...parent, children };
  }
  if (edits.fields.length + edits.added.length === 0) return { doc: newer, replaced: [] };
  return { doc: withNodes(newer, nodes, author), replaced };
}

