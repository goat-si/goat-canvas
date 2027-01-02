import { type FrameRecord, parseFrame } from "../src/core/records.ts";
import { nameFromText } from "../src/core/sanitizer.ts";
import { rootIdOf } from "../src/core/tree.ts";
import type { ArtboardFrame, CanvasDoc, CanvasPage, LayerNode } from "../src/core/types.ts";
import { changedFields, read, same } from "../src/core/versions.ts";
import type { DocSync } from "../src/storage/sync.ts";
import { apply, sampleDoc } from "./helpers.ts";

/** Something that shows layers: a whole document, or one artboard in a conflict copy. */
export type Places = ReadonlyMap<string, ReadonlySet<string>>;
export interface View {
  readonly nodes: Readonly<Record<string, LayerNode>>;
  readonly frames: Readonly<Record<string, ArtboardFrame>>;
  readonly pages?: readonly CanvasPage[];
  /** If this is a copy, the layers and artboards that each layer was stored in at any time. */
  readonly places?: Places;
}
/** One thing that a person has done, such that it can be seen whether it is still there. */
export interface Fact {
  readonly name: string;
  /** The layer or the artboard that it is about. */
  readonly id: string;
  /** The two layers of which it says which comes first. */
  readonly pair?: readonly [string, string];
  /** The layer of which it says that it stands where it was put in its list. */
  readonly place?: string;
  /** The list of that place, and the layers that it was moved past. */
  readonly passed?: { readonly list: string; readonly ids: readonly string[] };
  /** The artboard from which a layer was deleted, and the layer that it was in. */
  readonly from?: string;
  readonly within?: string;
  holds(view: View): boolean;
}

export function viewOfCopy(value: string, places?: Places): View {
  const record = parseFrame(value);
  return record ? { nodes: record.nodes, frames: { [record.frame.id]: record.frame }, ...(places ? { places } : {}) } : { nodes: {}, frames: {} };
}
/** Notes where the layers of a stored artboard are. */
export function notePlaces(places: Map<string, Set<string>>, value: string): void {
  for (const { id, parentId } of Object.values(parseFrame(value)?.nodes ?? {})) if (parentId) places.set(id, (places.get(id) ?? new Set()).add(parentId));
}
/** All pairs that stand the other way round than before: each was put before the other by this step. */
function turned(was: readonly string[], now: readonly string[]): (readonly [string, string])[] {
  const common = now.filter((id) => was.includes(id));
  return common.flatMap((first, i) => common.slice(i + 1).flatMap((second) => (was.indexOf(first) > was.indexOf(second) ? [[first, second] as const] : [])));
}
/** Whether the layer is in a component or in an instance. Nothing in there can be a component itself. */
const isNested = (nodes: View["nodes"], id: string): boolean => {
  for (let at = nodes[nodes[id]?.parentId ?? ""]; at; at = nodes[at.parentId ?? ""]) if (at.component || at.instanceOf) return true;
  return false;
};
const inOrder = (list: readonly string[], [first, second]: readonly [string, string]) => !list.includes(first) || !list.includes(second) || list.indexOf(first) < list.indexOf(second);

/**
 * What the step from `before` to `after` has done. The deletion of a whole artboard is not in it,
 * because that gives way to an edit on purpose. `moved` is the layer that was moved. From the two lists alone nobody can tell.
 */
export function factsOf(before: CanvasDoc, after: CanvasDoc, moved?: string): Fact[] {
  const facts: Fact[] = [];
  const add = (id: string, name: string, holds: Fact["holds"], more: Pick<Fact, "pair" | "place" | "passed" | "from" | "within"> = {}) => void facts.push({ id, name, holds, ...more });
  for (const id in { ...before.nodes, ...after.nodes }) {
    const [was, now] = [before.nodes[id], after.nodes[id]];
    if (was === now) continue;
    if (!was) {
      if (!now!.sourceId) add(id, `insert ${id}`, ({ nodes }) => Boolean(nodes[id]));
      continue;
    }
    if (!now) {
      const frameId = rootIdOf(before, id)!;
      if (was.sourceId || !was.parentId || !after.nodes[was.parentId] || !after.frames[frameId]) continue;
      // If someone else takes the layer to another place at the same moment, it stays there. Nothing is lost by that. A copy has to show
      // what the layer was in, or a place to which it came back. Without that it tells nothing about the deletion.
      add(id, `delete ${id}`, ({ nodes, pages, places }) => (nodes[id] ? (nodes[id]!.moves ?? 0) > (was.moves ?? 0) : Boolean(pages ?? nodes[was.parentId!]) || [...(places?.get(id) ?? [])].some((place) => nodes[place])), { from: frameId, within: was.parentId });
      continue;
    }
    // A copy counts by what it shows. So a layer that looks the same can stand there under another ID.
    const alike = (node: LayerNode) => node.parentId === now.parentId && node.tag === now.tag && node.name === now.name && node.text === now.text;
    if (was.parentId !== now.parentId && !now.sourceId) add(id, `move ${id} to ${now.parentId}`, ({ nodes, pages }) => nodes[id]?.parentId === now.parentId || (!pages && Object.values(nodes).some(alike)));
    if (!now.sourceId && !now.instanceOf) for (const pair of turned(was.children, now.children)) add(id, `order ${pair.join()} in ${id}`, ({ nodes }) => Boolean(nodes[id]) && inOrder(nodes[id]!.children, pair), { pair });
    if (was.instanceOf && !now.instanceOf) add(id, `detach ${id}`, ({ nodes }) => Boolean(nodes[id]) && !nodes[id]!.instanceOf);
    for (const field of changedFields(was, now)) {
      if (field === "children") continue;
      // The name of a layer that nobody has named follows its text.
      if (field === "name" && [was, now].every(({ name, text }) => text !== undefined && name === nameFromText(text))) continue;
      // What an instance takes over is an edit of its master.
      if ((now.sourceId || now.instanceOf || was.sourceId || was.instanceOf) && !field.startsWith("overrides.") && !now.overrides?.includes(field)) continue;
      const value = read(now, field);
      // Once the instance is detached, its own values are plain values.
      const marks = field.startsWith("overrides.") && Boolean(value);
      add(id, `${field} ${id} = ${String(value).slice(0, 40)}`, ({ nodes }) => (nodes[id] ? same(read(nodes[id]!, field), value) || (marks && !nodes[id]!.sourceId && !nodes[id]!.instanceOf) : false) || (field === "component" && Boolean(nodes[id]) && isNested(nodes, id)) || (field === "text" && Boolean(value) && nodes[`${id}-text`]?.text === value));
    }
  }
  const list = before.nodes[moved ?? ""]?.parentId;
  if (moved && list && after.nodes[moved]?.parentId === list && !after.nodes[moved]!.sourceId) {
    // Someone else can take it out of the list at the same moment. Then this place has to be in a copy.
    const pairs = turned(before.nodes[list]!.children, after.nodes[list]!.children).filter((pair) => pair.includes(moved));
    // It also stands where it was put if it is still right behind or right before the same layer, whatever someone else has done with the
    // others. Where it was before, it had other neighbours on both sides.
    const beside = (children: readonly string[]) => [-1, 1].map((step) => children[children.indexOf(moved) + step]);
    const neighbours = beside(after.nodes[list]!.children);
    const isBeside = (children: readonly string[]) => beside(children).some((id, side) => id !== undefined && id === neighbours[side]);
    if (pairs.length > 0) add(moved, `place ${moved} in ${list}`, ({ nodes }) => nodes[moved]?.parentId === list && (isBeside(nodes[list]!.children) || pairs.some((pair) => inOrder(nodes[list]!.children, pair))), { place: moved, passed: { list, ids: pairs.flatMap((pair) => pair.filter((id) => id !== moved)) } });
  }
  for (const id in after.frames) {
    const [was, now] = [before.frames[id], after.frames[id]!];
    if (was) for (const key of ["pageId", "x", "y", "width", "height"] as const) {
      const root = after.nodes[id]!;
      if (was[key] !== now[key] && !((key === "width" || key === "height") && root.instanceOf && !root.overrides?.includes("styles." + key))) add(id, `${key} ${id} = ${now[key]}`, ({ frames }) => frames[id]?.[key] === now[key]);
    }
  }
  for (const page of after.pages) {
    const was = before.pages.find(({ id }) => id === page.id);
    const shown = ({ pages }: View) => pages?.find(({ id }) => id === page.id);
    if (!was) continue;
    if (was.name !== page.name) add(page.id, `name of page ${page.id} = ${page.name}`, (view) => shown(view)?.name === page.name);
    for (const pair of turned(was.frameIds, page.frameIds)) add(page.id, `order ${pair.join()} in page ${page.id}`, (view) => Boolean(shown(view)) && inOrder(shown(view)!.frameIds, pair));
  }
  return facts;
}

/**
 * The facts that can still be expected after someone has made `after` of `before`. `read` is what their window has read from the
 * storage. A layer can be stored in two artboards, and whoever deletes it where it is shown deletes it in the other one too.
 */
export const stillOpen = (facts: readonly Fact[], before: CanvasDoc, after: CanvasDoc, read: readonly View[] = []): Fact[] => facts.filter((fact) => {
  // Whoever takes one of two layers out of a list ends the order that they had there.
  const together = (doc: CanvasDoc) => !fact.pair || (doc.nodes[fact.id] ?? doc.pages.map(({ frameIds }) => ({ children: frameIds })).find(({ children }) => fact.pair!.every((id) => children.includes(id))))?.children.filter((id) => fact.pair!.includes(id)).length === 2;
  if (fact.holds(before) && together(before) && !together(after)) return false;
  // So does whoever moves a layer past others and then takes all of those out.
  const isPast = (doc: CanvasDoc) => fact.passed?.ids.some((id) => doc.nodes[fact.passed!.list]?.children.includes(id));
  if (fact.passed && fact.holds(before) && isPast(before) && !isPast(after)) return false;
  // The deletion of a whole artboard gives way to someone else's edit in it. Then everything in it comes back.
  if (fact.from && before.frames[fact.from] && !after.frames[fact.from]) return false;
  // Whoever deletes the group around a deleted layer has gone further. The deletion of the group counts from then on.
  if (fact.within && fact.holds(before) && before.nodes[fact.within] && !after.nodes[fact.within]) return false;
  if (fact.holds(after)) return true;
  const deleted = Boolean(before.nodes[fact.id]) && !after.nodes[fact.id];
  return !fact.holds(before) && !(deleted && read.some((view) => fact.holds(view)));
});

/** A list of four, a group in a group, a third artboard, and a component with an instance in another artboard, and an artboard that is a component with an instance that is one too. */
export const busyDoc = (): CanvasDoc => apply(sampleDoc(), [
  { op: "insert", parentId: "row", node: { id: "c", tag: "span", text: "Third" } }, { op: "insert", parentId: "row", node: { id: "d", tag: "span", text: "Fourth" } },
  { op: "insert", parentId: "hero", node: { id: "box", tag: "div", children: [{ id: "inner", tag: "div", children: [{ id: "e", tag: "p", text: "Inside" }] }, { id: "f", tag: "p", text: "Beside" }] } },
  { op: "insert", parentId: "page-1", node: { id: "third", tag: "div", name: "Third", children: [{ id: "card", tag: "div", children: [{ id: "label", tag: "p", text: "Label" }, { id: "note", tag: "p", text: "Note" }] }] } },
  { op: "create_component", nodeId: "card" }, { op: "instantiate_component", nodeId: "card", parentId: "side" }, { op: "instantiate_component", nodeId: "card", parentId: "hero" },
  { op: "insert", parentId: "page-1", node: { id: "poster", tag: "div", name: "Poster", children: [{ id: "line", tag: "p", text: "Line" }] } }, { op: "create_component", nodeId: "poster" }, { op: "instantiate_component", nodeId: "poster", parentId: "page-1" },
]);

/** The artboards that a window has read from the storage, as it knows them. */
export const readBy = (sync: DocSync): View[] => [...(sync as unknown as { slots: Map<string, { record?: FrameRecord }> }).slots.values()]
  .flatMap(({ record }) => (record ? [{ nodes: record.nodes, frames: { [record.frame.id]: record.frame } }] : []));
