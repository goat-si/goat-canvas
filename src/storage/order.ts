import { COMMENT_PREFIX, FRAME_PREFIX, INDEX_KEY } from "../core/records.ts";
import { shallowEqual, subtreeIds } from "../core/tree.ts";
import type { CanvasDoc, LayerNode } from "../core/types.ts";
import { type Slot, surveyOf } from "./syncRecords.ts";

const SPLIT = {
  move: "Move the layers in one direction first, and those in the other direction with a second call",
  link: "Insert the artboards first, and set the links with a second call",
  unlink: "Delete one artboard with each call",
  use: "Create or change the components first, and insert their instances with a second call",
  change: "Add layers to the component first, and take the others out with a second call",
} as const;
type Reason = keyof typeof SPLIT;
/** `reason` says why `first` has to be stored first. Without one it only should, if nothing else speaks against it. */
interface Edge {
  readonly first: string;
  readonly then: string;
  readonly reason: Reason | null;
}

/** Artboards that each need the other one stored first. No order of single writes leads there without a broken state in between. */
export class Tangled extends Error {
  readonly frames: readonly string[];
  /** How the caller can split the change. */
  readonly advice: string;
  constructor(frames: readonly string[], reasons: Iterable<Reason>) {
    super("tangled");
    this.frames = frames;
    this.advice = [...new Set(reasons)].map((reason) => SPLIT[reason]).join(". ");
  }
}

function homesOf(doc: CanvasDoc): Map<string, string> {
  return new Map(Object.keys(doc.frames).flatMap((id) => subtreeIds(doc.nodes, id).map((layer) => [layer, id] as const)));
}

/**
 * The records in which `next` differs from `before`, in an order in which the stored document is valid after each write: what others
 * refer to comes before whatever refers to it, a layer is stored in its new artboard before it leaves the old one, and deletions come
 * last. `slots` hold what is stored for `before`. Throws Tangled if there is no such order.
 */
export function writeOrder(before: CanvasDoc, next: CanvasDoc, slots: ReadonlyMap<string, Slot>): string[] {
  const { homes: is, guests } = surveyOf(next, slots);
  const was = homesOf(before);
  const keys = new Set(Object.keys({ ...before.frames, ...next.frames }).filter((id) => before.frames[id] !== next.frames[id]).map((id) => FRAME_PREFIX + id));
  const edges: Edge[] = [];
  const order = (first: string | undefined, then: string | undefined, reason: Reason | null) => {
    if (first && then && first !== then) edges.push({ first: FRAME_PREFIX + first, then: FRAME_PREFIX + then, reason });
  };

  for (const [layer, from] of was) if (is.has(layer)) order(is.get(layer), from, "move");
  for (const [key, { record }] of slots) {
    if (!record) continue;
    const { id } = record.frame;
    // A second stored version of a layer that is deleted now. It has to go first, or the layer would come back there.
    for (const layer in record.nodes) {
      if (is.has(layer) || !was.has(layer)) continue;
      keys.add(key);
      order(id, was.get(layer), "move");
    }
    // The artboard that is deleted can hold the newest text of a layer that is shown somewhere else.
    if (next.frames[id]) continue;
    for (const { id: layer } of guests.get(key) ?? []) {
      keys.add(FRAME_PREFIX + is.get(layer)!);
      order(is.get(layer), id, "move");
    }
  }

  for (const [layer, home] of is) {
    const link = next.nodes[layer]!.linkToArtboardId;
    if (link && next.frames[link] && !before.frames[link]) order(link, home, "link");
  }
  for (const [layer, home] of was) {
    const link = before.nodes[layer]!.linkToArtboardId;
    if (link && before.frames[link] && !next.frames[link]) order(home, link, "unlink");
  }

  const inside = (doc: CanvasDoc, id: string) => new Set(subtreeIds(doc.nodes, id));
  const isMaster = (node: LayerNode | undefined) => Boolean(node?.component);
  for (const [layer, home] of is) {
    const master = next.nodes[layer]!.instanceOf;
    if (!master || !isMaster(next.nodes[master])) continue;
    // If the master cannot be stored, its instances need not be tried.
    order(is.get(master), home, null);
    if (!isMaster(before.nodes[master])) {
      order(is.get(master), home, "use");
      continue;
    }
    const isNew = before.nodes[layer]?.instanceOf !== master;
    const [old, now] = [inside(before, master), inside(next, master)];
    // Until both are stored, readers fill the instance from the master. They add what is missing, but they take nothing away.
    if (!isNew && [...old].some((id) => !now.has(id))) order(home, is.get(master), "change");
    if ([...now].some((id) => !old.has(id))) order(is.get(master), home, isNew ? "use" : "change");
  }
  for (const [layer, home] of was) {
    const master = before.nodes[layer]!.instanceOf;
    if (master && isMaster(before.nodes[master]) && !isMaster(next.nodes[master])) order(home, was.get(master), "unlink");
  }

  const comments = Object.keys({ ...before.comments, ...next.comments }).filter((id) => before.comments[id] !== next.comments[id]).map((id) => COMMENT_PREFIX + id);
  const sorted = sortKeys(keys, edges, (key) => !next.frames[key.slice(FRAME_PREFIX.length)]);
  // The page list can name an artboard that is gone, and an artboard that it does not name comes last in its page.
  return [...sorted, ...comments, ...(before.pages === next.pages && before.name === next.name && shallowEqual(before.tokens ?? {}, next.tokens ?? {}) ? [] : [INDEX_KEY])];
}

/** All windows sort alike, so that two that write the same artboards meet at the first one, where nothing is stored yet. */
function sortKeys(keys: ReadonlySet<string>, edges: readonly Edge[], isDeleted: (key: string) => boolean): string[] {
  const left = [...keys].sort().sort((a, b) => Number(isDeleted(a)) - Number(isDeleted(b)));
  let open = edges.filter(({ first, then }) => keys.has(first) && keys.has(then));
  const sorted: string[] = [];
  while (left.length > 0) {
    const isFree = (key: string) => !open.some(({ then }) => then === key);
    if (!left.some(isFree)) open = open.filter(({ reason }) => reason);
    const at = left.findIndex(isFree);
    if (at < 0) {
      // What only waits for the others is not a part of the knot.
      for (let size = -1; size !== open.length; ) {
        size = open.length;
        open = open.filter(({ then }) => open.some(({ first }) => first === then));
      }
      throw new Tangled([...new Set(open.map(({ first }) => first.slice(FRAME_PREFIX.length)))], open.flatMap(({ reason }) => reason ?? []));
    }
    const [key] = left.splice(at, 1);
    sorted.push(key!);
    open = open.filter(({ first }) => first !== key);
  }
  return sorted;
}
