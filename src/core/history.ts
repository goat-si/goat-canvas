import { settle } from "./patch.ts";
import { detachInstance, insideMaster, instanceRoot, localEdit, reconcileComponents } from "./components.ts";
import { applyOverrides, changedFields, editCount, read, same, splitTexts, withOverrides, write } from "./versions.ts";
import { orderBack, sameList, sameNode, shallowEqual, subtreeIds } from "./tree.ts";
import type { ArtboardFrame, CanvasDoc, CanvasPage, LayerNode } from "./types.ts";
import type { TokenMap } from "./tokens.ts";
import { tokenUsage } from "./tokenStudio.ts";

type Pair<T> = readonly [before: T | undefined, after: T | undefined];

/** The records one step changed. Comments are conversation, not design, so they are outside undo. */
export interface HistoryEntry {
  readonly label: string;
  readonly nodes: ReadonlyMap<string, Pair<LayerNode>>;
  readonly frames: ReadonlyMap<string, Pair<ArtboardFrame>>;
  readonly pages: readonly [readonly CanvasPage[], readonly CanvasPage[]] | null;
  readonly tokens: Pair<TokenMap> | null;
  readonly name?: readonly [string, string] | null;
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
  // Detachment need not change the dimensions, but undo still needs their
  // baseline to distinguish a later resize from an inherited master size.
  for (const [id, [a, b]] of nodes) {
    if (a?.instanceOf !== b?.instanceOf && before.frames[id] && after.frames[id]) {
      frames.set(id, [before.frames[id], after.frames[id]]);
    }
  }
  const pages = before.pages === after.pages ? null : ([before.pages, after.pages] as const);
  const tokens = before.tokens === after.tokens ? null : ([before.tokens, after.tokens] as const);
  const name = before.name === after.name ? null : ([before.name, after.name] as const);
  return nodes.size + frames.size > 0 || pages || tokens || name ? { label, nodes, frames, pages, tokens, ...(name ? { name } : {}) } : null;
}

/** Per key: goes back to `to` where the current value is still `from`, and keeps what someone else wrote since. */
function mergeFields<T extends object>(to: T, from: T, current: T, nested: readonly string[] = []): T {
  const a = to as Record<string, unknown>;
  const b = from as Record<string, unknown>;
  const c = current as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b), ...Object.keys(c)])) {
    let value: unknown;
    if ((key === "linkToArtboardId" || key === "transition") &&
      (c.linkToArtboardId !== b.linkToArtboardId || c.transition !== b.transition)) value = c[key];
    else if (nested.includes(key)) value = mergeFields(a[key] as object, b[key] as object, c[key] as object);
    else if (key === "children") value = orderBack(a[key] as string[], b[key] as string[], c[key] as string[]);
    else value = Object.is(c[key], b[key]) ? a[key] : c[key];
    if (value !== undefined) next[key] = value;
  }
  return next as T;
}

function mergeLayer(to: LayerNode, from: LayerNode, current: LayerNode): LayerNode {
  const merged = mergeFields(to, from, current, ["styles", "attrs"]);
  if ((to.instanceOf || to.sourceId) && !from.instanceOf && !from.sourceId) {
    // An edit made while detached has no override marker yet. Carry the value
    // and its new marker together before following the master again.
    const newer = localEdit({ ...from, overrides: to.overrides }, current);
    return withOverrides(merged, newer.overrides ?? to.overrides ?? []);
  }
  if (!to.overrides && !from.overrides && !current.overrides) return merged;
  const newer = new Set(changedFields(from, current));
  if (newer.has("linkToArtboardId") || newer.has("transition")) newer.add("linkToArtboardId").add("transition");
  const keep = (current.overrides ?? []).filter((key) => newer.has(key) || !from.overrides?.includes(key));
  // An inherited value can follow a master edit between undo and redo. An override still replaces it.
  const restore = (to.overrides ?? []).filter((key) => !keep.includes(key) && !newer.has(`overrides.${key}`));
  const values = applyOverrides(applyOverrides(merged, withOverrides(current, keep)), withOverrides(to, restore));
  return withOverrides(values, merged.instanceOf || merged.sourceId ? [...keep, ...restore] : []);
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
  // Its page is gone. It stays where the list has it, also when the pages get another order.
  const listed = (id: string) => doc.pages.find((page) => page.frameIds.includes(id))?.id ?? first!;
  for (const id in frames) if (first && !doc.pages.some((page) => page.id === frames[id]!.pageId)) frames[id] = { ...frames[id]!, pageId: listed(id) };
  const pages = doc.pages.map((page) => {
    // What the page does not name comes last, from left to right, so that everyone sees the same order.
    const mine = Object.values(frames).filter((frame) => frame.pageId === page.id).sort((a, b) => a.x - b.x || (a.id < b.id ? -1 : 1)).map((frame) => frame.id);
    const kept = page.frameIds.filter((id, i) => mine.includes(id) && page.frameIds.indexOf(id) === i);
    const frameIds = [...kept, ...mine.filter((id) => !kept.includes(id))];
    return sameList(frameIds, page.frameIds) ? page : { ...page, frameIds };
  });
  return { ...doc, nodes, frames, pages: pages.every((page, i) => page === doc.pages[i]) ? doc.pages : pages };
}

/** Whether an artboard is where it was and as large as it was. Its revision says nothing about that. */
const sameFrame = (a: ArtboardFrame, b: ArtboardFrame) => a.pageId === b.pageId && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

export type ReplayResult = { readonly doc: CanvasDoc; readonly changed: readonly string[] } | { readonly doc: null; readonly reason: string };

/**
 * A layer that was deleted, and that is there again. In an instance it can have come back from the component alone. Then it has lost what was
 * set in the instance. Whatever someone has set there since stays.
 */
const regained = (current: LayerNode, to: LayerNode): LayerNode => (to.sourceId && to.overrides && current.sourceId === to.sourceId && !current.overrides &&
  !Object.keys(current.edits ?? {}).some((field) => field.startsWith("overrides.")) ? withOverrides(applyOverrides(current, to), to.overrides) : current);

/** Undoes (`back`) or repeats (`forward`) one step on a document that may have moved on since. */
export function replay(doc: CanvasDoc, entry: HistoryEntry, direction: "back" | "forward"): ReplayResult {
  const order = <T,>([before, after]: Pair<T>) => (direction === "back" ? ([before, after] as const) : ([after, before] as const));
  const nodes: Record<string, LayerNode> = { ...doc.nodes };
  const frames: Record<string, ArtboardFrame> = { ...doc.frames };
  for (const [id, pair] of entry.nodes) {
    const [to, from] = order(pair);
    const current = nodes[id];
    // Moving a layer and undoing the move puts it back, but its move counter
    // stays newer. Only an outstanding content or placement edit blocks removal.
    if (!to && from && current && !sameNode(from, { ...current, moves: from.moves })) {
      const linked = [from, current].some((node) => node.instanceOf || node.sourceId || node.component);
      return { doc: null, reason: linked ? "a linked layer has changed since" : "the layer was changed by someone else since" };
    }
    if (to && (to.instanceOf || to.sourceId) && from && !from.instanceOf && !from.sourceId &&
      (!current || current.tag !== from.tag || current.component !== from.component || current.instanceOf || current.sourceId ||
        !sameList(current.children, from.children) || (to.sourceId && current.parentId !== from.parentId))) {
      return { doc: null, reason: "the detached layers have been rearranged since" };
    }
    if (to === undefined) delete nodes[id];
    else if (from === undefined) nodes[id] = current ? regained(current, to) : to;
    else if (current) nodes[id] = sameNode(current, from) ? to : mergeLayer(to, from, current);
  }
  for (const [id, pair] of entry.frames) {
    const [to, from] = order(pair);
    const current = frames[id];
    if (to === undefined && from && current && !sameFrame(from, current)) return { doc: null, reason: "the artboard was changed by someone else since" };
    if (to === undefined) delete frames[id];
    else if (from === undefined) frames[id] = current ?? to;
    else if (current) {
      let next = { ...mergeFields(to, from, current), rev: current.rev };
      const root = nodes[id];
      if (root?.instanceOf) {
        // Frame dimensions live on the artboard, but their override markers live on its root.
        const overrides = new Set(root.overrides);
        for (const axis of ["width", "height"] as const) {
          const key = `styles.${axis}`;
          const local = doc.nodes[id]?.overrides?.includes(key);
          const relinking = !doc.nodes[id]?.instanceOf;
          if ((local || relinking) && current[axis] !== from[axis]) overrides.add(key);
          else if (!local && overrides.has(key)) next = { ...next, [axis]: to[axis] };
        }
        nodes[id] = withOverrides(root, overrides);
      }
      frames[id] = next;
    }
  }
  for (const node of Object.values(nodes)) {
    const link = node.linkToArtboardId;
    if (link && doc.frames[link] && !frames[link]) return { doc: null, reason: "a layer links to the artboard since" };
    const master = node.instanceOf;
    if (master && doc.nodes[master]?.component && !nodes[master]?.component) detachInstance(nodes, node.id);
  }
  let pages = doc.pages;
  if (entry.pages) {
    const [to, from] = direction === "back" ? entry.pages : ([entry.pages[1], entry.pages[0]] as const);
    pages = doc.pages === from ? to : mergePages(to, from, doc.pages);
  }
  let tokens = doc.tokens;
  if (entry.tokens) {
    const [to, from] = order(entry.tokens);
    const retiring = Object.keys(from ?? {}).filter((key) => !Object.hasOwn(to ?? {}, key));
    const restoring = Object.keys(to ?? {}).filter((key) => !Object.hasOwn(from ?? {}, key));
    if (retiring.length && restoring.length && [...retiring, ...restoring].some((name) => tokens?.[name] !== from?.[name])) {
      return { doc: null, reason: "a token in the rename changed elsewhere" };
    }
    tokens = doc.tokens === from ? to : mergeTokens(to, from, doc.tokens);
    if (retiring.length) {
      const used = tokenUsage(nodes, { ...from, ...tokens });
      if (retiring.some((key) => !Object.hasOwn(tokens ?? {}, key) && used.has(key))) {
        return { doc: null, reason: "another edit still needs the token" };
      }
    }
  }
  let name = doc.name;
  if (entry.name) {
    const [to, from] = direction === "back" ? entry.name : ([entry.name[1], entry.name[0]] as const);
    name = doc.name === from ? to : doc.name;
  }
  const repaired = repairTree({ ...doc, name, nodes, frames, pages, tokens });
  // The box that a layer goes back to can hold text by now. Everyone else shows that as a layer next to it.
  splitTexts(repaired.nodes as Record<string, LayerNode>);
  const removed = new Set([...entry.nodes].filter(([, pair]) => order(pair)[0] === undefined).map(([id]) => id));
  for (const id in doc.nodes) {
    if (!repaired.nodes[id] && !removed.has(id)) return { doc: null, reason: "the layer it belongs to was changed by someone else since" };
  }
  for (const [id, pair] of entry.nodes) {
    const [to, from] = order(pair);
    if (to && !from && !repaired.nodes[id]) return { doc: null, reason: "the place it belongs to no longer exists" };
    // A single step can detach and move or promote a layer. Judge the final
    // parent chain, after the whole transaction has been replayed.
    const node = repaired.nodes[id];
    if (node?.instanceOf && (insideMaster(repaired, id) || (node.parentId && instanceRoot(repaired, node.parentId)))) {
      return { doc: null, reason: "the new parent would nest linked components" };
    }
  }
  const { doc: next, changed } = settle(doc, reconcileComponents(repaired, { before: doc }));
  return { doc: { ...next, pages: repaired.pages }, changed };
}

function mergePages(to: readonly CanvasPage[], from: readonly CanvasPage[], current: readonly CanvasPage[]): readonly CanvasPage[] {
  const added = current.filter((page) => !from.some((item) => item.id === page.id));
  const removed = new Set(from.filter((page) => !current.some((item) => item.id === page.id)).map((page) => page.id));
  const merged = to.filter((page) => !removed.has(page.id)).map((page) => {
    const base = from.find((item) => item.id === page.id);
    const now = current.find((item) => item.id === page.id);
    if (!base || !now) return page;
    return { ...page, name: now.name === base.name ? page.name : now.name, frameIds: orderBack(page.frameIds, base.frameIds, now.frameIds) };
  });
  const next = [...merged, ...added];
  return next.length > 0 ? next : current;
}

/** Token edits merge per name, preserving a remote write made after the local step. */
function mergeTokens(to: TokenMap | undefined, from: TokenMap | undefined, current: TokenMap | undefined): TokenMap | undefined {
  const target = to ?? {};
  const baseline = from ?? {};
  const now = current ?? {};
  const next: Record<string, string> = { ...now };
  for (const name of new Set([...Object.keys(target), ...Object.keys(baseline), ...Object.keys(now)])) {
    if (!Object.is(now[name], baseline[name])) continue;
    if (target[name] === undefined) delete next[name];
    else next[name] = target[name]!;
  }
  return Object.keys(next).length > 0 ? next : undefined;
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

/**
 * What the unsaved edits of a person were put on top of, where someone else had set the same fields. `was` is the version both
 * sides started from.
 */
export type Replaced = readonly { readonly was: LayerNode; readonly theirs: LayerNode; readonly fields: readonly string[] }[];

/**
 * The steps of a person after their unsaved edits were put on top of what others have stored. The first of these edits now
 * starts from the value of the others, so undo leads back to it. Where no step made the edit, a last step gets there.
 */
export function rebaseHistory(history: History, replaced: Replaced, doc: CanvasDoc): History {
  if (replaced.length === 0) return history;
  const past = [...history.past];
  const rewritten = new Set<HistoryEntry>();
  const others = new Map<string, Pair<LayerNode>>();
  const startFrom = (node: LayerNode, field: string, theirs: LayerNode): LayerNode => {
    const { [field]: _old, ...edits } = node.edits ?? {};
    return { ...write(node, field, read(theirs, field)), edits: theirs.edits?.[field] ? { ...edits, [field]: theirs.edits[field]! } : edits };
  };
  for (const { was, theirs, fields } of replaced) {
    const now = doc.nodes[was.id];
    if (!now) continue;
    for (const field of fields) {
      const findStep = (fits: (before: LayerNode, after: LayerNode) => boolean) => past.findLastIndex(({ nodes }) => {
        const [before, after] = nodes.get(was.id) ?? [];
        return before && after && before.edits?.[field] !== after.edits?.[field] && fits(before, after);
      });
      // The step that started from `was` has its note. If `was` came from elsewhere, each edit counts, and the first step since then
      // started from its count or a higher one.
      let i = findStep((before) => before.edits?.[field] === was.edits?.[field] && same(read(before, field), read(was, field)));
      if (i < 0) i = past.findIndex(({ nodes }) => {
        const [before, after] = nodes.get(was.id) ?? [];
        return before && after && editCount(before, field) >= editCount(was, field) && editCount(after, field) > editCount(before, field);
      });
      if (i < 0) {
        others.set(was.id, [startFrom(others.get(was.id)?.[0] ?? now, field, theirs), now]);
        continue;
      }
      const [before, after] = past[i]!.nodes.get(was.id)!;
      past[i] = { ...past[i]!, nodes: new Map(past[i]!.nodes).set(was.id, [startFrom(before!, field, theirs), after]) };
      rewritten.add(past[i]!);
    }
  }
  if (others.size > 0) past.push({ label: "Edit made elsewhere", nodes: others, frames: new Map(), pages: null, tokens: null });
  // Where the others have set the same value, nothing is left to undo.
  const counts = (entry: HistoryEntry) => !rewritten.has(entry) || entry.frames.size > 0 || entry.pages !== null || entry.tokens !== null || Boolean(entry.name) || [...entry.nodes.values()].some(([a, b]) => !a || !b || !sameNode(a, b));
  return { past: past.filter(counts).slice(-LIMIT), future: history.future };
}

export type StepResult = { readonly history: History; readonly label: string; readonly result: ReplayResult } | null;

/**
 * The step with its lists as they are `before` and `after` it now. Others can have put layers into them since it was made, and the way back
 * has to lead to exactly the order that was there.
 */
function withLists(entry: HistoryEntry, before: CanvasDoc, after: CanvasDoc): HistoryEntry {
  const nodes = new Map(entry.nodes);
  for (const [id, [a, b]] of entry.nodes) {
    const [was, now] = [before.nodes[id], after.nodes[id]];
    if (a && b && was && now && !sameList(a.children, b.children)) nodes.set(id, [{ ...a, children: was.children }, { ...b, children: now.children }]);
  }
  return { ...entry, nodes };
}

/** One step back or forward. A step that can no longer be replayed is dropped, so the next one can. */
export function step(doc: CanvasDoc, history: History, direction: "back" | "forward"): StepResult {
  const source = direction === "back" ? history.past : history.future;
  const entry = source.at(-1);
  if (!entry) return null;
  const result = replay(doc, entry, direction);
  const rest = source.slice(0, -1);
  const moved = result.doc ? [withLists(entry, ...(direction === "back" ? ([result.doc, doc] as const) : ([doc, result.doc] as const)))] : [];
  return {
    label: entry.label,
    result,
    history: direction === "back" ? { past: rest, future: [...history.future, ...moved] } : { past: [...history.past, ...moved], future: rest },
  };
}
