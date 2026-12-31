import { settle } from "./patch.ts";
import { sameList, sameNode, shallowEqual, subtreeIds } from "./tree.ts";
import type { ArtboardFrame, CanvasDoc, CanvasPage, LayerNode } from "./types.ts";

type Pair<T> = readonly [before: T | undefined, after: T | undefined];

/** The records one step changed. Comments are conversation, not design, so they are outside undo. */
export interface HistoryEntry {
  readonly label: string;
  readonly nodes: ReadonlyMap<string, Pair<LayerNode>>;
  readonly frames: ReadonlyMap<string, Pair<ArtboardFrame>>;
  readonly pages: readonly [readonly CanvasPage[], readonly CanvasPage[]] | null;
}

function pairs<T>(before: Readonly<Record<string, T>>, after: Readonly<Record<string, T>>, same: (a: T, b: T) => boolean): Map<string, Pair<T>> {
  const found = new Map<string, Pair<T>>();
  if (before === after) return found;
  for (const id in after) {
    const a = before[id];
    if (a !== after[id] && (a === undefined || !same(a, after[id]!))) found.set(id, [a, after[id]]);
  }
  for (const id in before) if (!(id in after)) found.set(id, [before[id], undefined]);
  return found;
}

const samePlace = (a: ArtboardFrame, b: ArtboardFrame) => shallowEqual({ ...a, rev: 0 }, { ...b, rev: 0 });

export function diffDocs(before: CanvasDoc, after: CanvasDoc, label: string): HistoryEntry | null {
  const nodes = pairs(before.nodes, after.nodes, sameNode);
  const frames = pairs(before.frames, after.frames, samePlace);
  const pages = before.pages === after.pages ? null : ([before.pages, after.pages] as const);
  return nodes.size + frames.size > 0 || pages ? { label, nodes, frames, pages } : null;
}

/** Per key: goes back to `to` where the current value is still `from`, and keeps what someone else wrote since. */
function mergeFields<T extends object>(to: T, from: T, current: T, nested: readonly string[] = []): T {
  const a = to as Record<string, unknown>;
  const b = from as Record<string, unknown>;
  const c = current as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b), ...Object.keys(c)])) {
    let value: unknown;
    if (nested.includes(key)) value = mergeFields(a[key] as object, b[key] as object, c[key] as object);
    else if (key === "children") value = sameList(c[key] as string[], b[key] as string[]) ? a[key] : c[key];
    else value = Object.is(c[key], b[key]) ? a[key] : c[key];
    if (value !== undefined) next[key] = value;
  }
  return next as T;
}

/** Makes `children` and the page lists agree with `parentId` and `pageId`, which are the authority. */
export function repairTree(doc: CanvasDoc): CanvasDoc {
  const nodes: Record<string, LayerNode> = { ...doc.nodes };
  const frames: Record<string, ArtboardFrame> = { ...doc.frames };
  for (const id in frames) if (nodes[id]?.parentId !== null) delete frames[id];
  const byParent = new Map<string, string[]>();
  for (const id in nodes) {
    const parentId = nodes[id]!.parentId;
    if (parentId !== null) byParent.set(parentId, [...(byParent.get(parentId) ?? []), id]);
  }
  for (const id in nodes) {
    const node = nodes[id]!;
    const mine = byParent.get(id) ?? [];
    const kept = node.children.filter((child, i) => mine.includes(child) && node.children.indexOf(child) === i);
    const children = [...kept, ...mine.filter((child) => !kept.includes(child))];
    if (!sameList(children, node.children)) nodes[id] = { ...node, children };
  }
  const reachable = new Set(Object.keys(frames).flatMap((id) => subtreeIds(nodes, id)));
  for (const id in nodes) if (!reachable.has(id)) delete nodes[id];
  const first = doc.pages[0]?.id;
  for (const id in frames) if (first && !doc.pages.some((page) => page.id === frames[id]!.pageId)) frames[id] = { ...frames[id]!, pageId: first };
  const pages = doc.pages.map((page) => {
    const mine = Object.values(frames).filter((frame) => frame.pageId === page.id).map((frame) => frame.id);
    const kept = page.frameIds.filter((id, i) => mine.includes(id) && page.frameIds.indexOf(id) === i);
    const frameIds = [...kept, ...mine.filter((id) => !kept.includes(id))];
    return sameList(frameIds, page.frameIds) ? page : { ...page, frameIds };
  });
  return { ...doc, nodes, frames, pages: pages.every((page, i) => page === doc.pages[i]) ? doc.pages : pages };
}

export type ReplayResult = { readonly doc: CanvasDoc; readonly changed: readonly string[] } | { readonly doc: null; readonly reason: string };

/** Undoes (`back`) or repeats (`forward`) one step on a document that may have moved on since. */
export function replay(doc: CanvasDoc, entry: HistoryEntry, direction: "back" | "forward"): ReplayResult {
  const order = <T,>([before, after]: Pair<T>) => (direction === "back" ? ([before, after] as const) : ([after, before] as const));
  const nodes: Record<string, LayerNode> = { ...doc.nodes };
  const frames: Record<string, ArtboardFrame> = { ...doc.frames };
  for (const [id, pair] of entry.nodes) {
    const [to, from] = order(pair);
    const current = nodes[id];
    if (to === undefined) delete nodes[id];
    else if (from === undefined) nodes[id] = current ?? to;
    else if (current) nodes[id] = sameNode(current, from) ? to : mergeFields(to, from, current, ["styles", "attrs"]);
  }
  for (const [id, pair] of entry.frames) {
    const [to, from] = order(pair);
    const current = frames[id];
    if (to === undefined) delete frames[id];
    else if (from === undefined) frames[id] = current ?? to;
    else if (current) frames[id] = { ...mergeFields(to, from, current), rev: current.rev };
  }
  let pages = doc.pages;
  if (entry.pages) {
    const [to, from] = direction === "back" ? entry.pages : ([entry.pages[1], entry.pages[0]] as const);
    pages = doc.pages === from ? to : mergePages(to, from, doc.pages);
  }
  const repaired = repairTree({ ...doc, nodes, frames, pages });
  const removed = new Set([...entry.nodes].filter(([, pair]) => order(pair)[0] === undefined).map(([id]) => id));
  for (const id in doc.nodes) {
    if (!repaired.nodes[id] && !removed.has(id)) return { doc: null, reason: "the layer it belongs to was changed by someone else since" };
  }
  for (const [id, pair] of entry.nodes) {
    const [to, from] = order(pair);
    if (to && !from && !repaired.nodes[id]) return { doc: null, reason: "the place it belongs to no longer exists" };
  }
  const { doc: next, changed } = settle(doc, repaired);
  return { doc: { ...next, pages: repaired.pages }, changed };
}

function mergePages(to: readonly CanvasPage[], from: readonly CanvasPage[], current: readonly CanvasPage[]): readonly CanvasPage[] {
  const added = current.filter((page) => !from.some((item) => item.id === page.id));
  const removed = new Set(from.filter((page) => !current.some((item) => item.id === page.id)).map((page) => page.id));
  const merged = to.filter((page) => !removed.has(page.id)).map((page) => {
    const base = from.find((item) => item.id === page.id);
    const now = current.find((item) => item.id === page.id);
    if (!base || !now) return page;
    return { ...page, name: now.name === base.name ? page.name : now.name, frameIds: sameList(now.frameIds, base.frameIds) ? page.frameIds : now.frameIds };
  });
  const next = [...merged, ...added];
  return next.length > 0 ? next : current;
}

export interface History {
  readonly past: readonly HistoryEntry[];
  readonly future: readonly HistoryEntry[];
}

export const EMPTY_HISTORY: History = { past: [], future: [] };
const LIMIT = 200;

export function record(history: History, entry: HistoryEntry | null): History {
  return entry ? { past: [...history.past, entry].slice(-LIMIT), future: [] } : history;
}

export type StepResult = { readonly history: History; readonly label: string; readonly result: ReplayResult } | null;

/** One step back or forward. A step that can no longer be replayed is dropped, so the next one can. */
export function step(doc: CanvasDoc, history: History, direction: "back" | "forward"): StepResult {
  const source = direction === "back" ? history.past : history.future;
  const entry = source.at(-1);
  if (!entry) return null;
  const result = replay(doc, entry, direction);
  const rest = source.slice(0, -1);
  const moved = result.doc ? [entry] : [];
  return {
    label: entry.label,
    result,
    history: direction === "back" ? { past: rest, future: [...history.future, ...moved] } : { past: [...history.past, ...moved], future: rest },
  };
}
