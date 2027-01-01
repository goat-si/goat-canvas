import { settle } from "./patch.ts";
import { detachInstance, insideMaster, instanceRoot, localEdit, reconcileComponents } from "./components.ts";
import { applyOverrides, changedFields, joinLists, read, same, withOverrides, write } from "./versions.ts";
import { sameList, sameNode, shallowEqual, subtreeIds } from "./tree.ts";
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
  return nodes.size + frames.size > 0 || pages || tokens ? { label, nodes, frames, pages, tokens } : null;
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
    else if (key === "children") value = sameList(c[key] as string[], b[key] as string[]) ? a[key] : joinLists(b[key] as string[], a[key] as string[], c[key] as string[]);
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
    else if (from === undefined) nodes[id] = current ?? to;
    else if (current) nodes[id] = sameNode(current, from) ? to : mergeLayer(to, from, current);
  }
  for (const [id, pair] of entry.frames) {
    const [to, from] = order(pair);
    const current = frames[id];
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
  const repaired = repairTree({ ...doc, nodes, frames, pages, tokens });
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
    return { ...page, name: now.name === base.name ? page.name : now.name, frameIds: sameList(now.frameIds, base.frameIds) ? page.frameIds : now.frameIds };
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

/** What the unsaved edits of this window were put on top of, where someone else had set the same. */
export interface Replaced {
  /** `was` is the version both sides started from. The place of a layer counts as the field `parentId`. */
  readonly nodes: readonly { readonly was: LayerNode; readonly theirs: LayerNode; readonly fields: readonly string[] }[];
  readonly frames: readonly { readonly was: ArtboardFrame; readonly theirs: ArtboardFrame; readonly fields: readonly (keyof ArtboardFrame)[] }[];
  /** Stored edits of this window that were overtaken by a version made without knowledge of them. Undo leads back to `mine`. */
  readonly beaten: readonly { readonly mine: LayerNode; readonly fields: readonly string[] }[];
  /** Text that became the layer `child`, because someone else has put layers into the one it was typed into. */
  readonly texts: readonly { readonly id: string; readonly child: string; readonly was: string | undefined }[];
}

const fieldOf = (node: LayerNode, field: string) => (field === "parentId" ? node.parentId ?? undefined : read(node, field));
const withField = (node: LayerNode, field: string, from: LayerNode): LayerNode => (field === "parentId" ? { ...node, parentId: from.parentId } : write(node, field, read(from, field)));

/**
 * The steps of a person after their unsaved edits were put on top of what others have stored. The first of these edits now
 * starts from the value of the others, so undo leads back to it. Where no step made the edit, the last step gets there.
 */
export function rebaseHistory(history: History, { nodes, frames, beaten, texts }: Replaced, doc: CanvasDoc): History {
  if (nodes.length + frames.length + beaten.length + texts.length === 0) return history;
  const past = [...history.past];
  const rewritten = new Set<HistoryEntry>();
  const rewrite = (i: number, change: Partial<HistoryEntry>) => {
    past[i] = { ...past[i]!, ...change };
    rewritten.add(past[i]!);
  };
  const change = (i: number, id: string, pair: Pair<LayerNode>) => rewrite(i, { nodes: new Map(past[i]!.nodes).set(id, pair) });
  /** The step that led away from `was`, going back from what is shown now. */
  const origin = <T, V>(pairOf: (entry: HistoryEntry) => Pair<T> | undefined, valueOf: (item: T) => V, equal: (a: V, b: V) => boolean, now: T, was: T): number => {
    let value = valueOf(now);
    for (let i = past.length - 1; i >= 0; i -= 1) {
      const pair = pairOf(past[i]!);
      if (!pair) continue;
      const [before, after] = pair;
      if (!before || !after) return -1;
      if (equal(valueOf(before), valueOf(after))) continue;
      if (!equal(valueOf(after), value)) return -1;
      value = valueOf(before);
      if (equal(value, valueOf(was))) return i;
    }
    return -1;
  };
  const otherNodes = new Map<string, Pair<LayerNode>>();
  for (const { was, theirs, fields } of nodes) {
    const now = doc.nodes[was.id];
    if (!now) continue;
    for (const field of fields) {
      const i = origin((entry) => entry.nodes.get(was.id), (node) => fieldOf(node, field), same, now, was);
      if (i >= 0) {
        const [before, after] = past[i]!.nodes.get(was.id)!;
        change(i, was.id, [withField(before!, field, theirs), after]);
      } else otherNodes.set(was.id, [withField(otherNodes.get(was.id)?.[0] ?? now, field, theirs), now]);
    }
  }
  for (const { mine, fields } of beaten) {
    const now = doc.nodes[mine.id];
    const before = now && fields.reduce((node, field) => withField(node, field, mine), otherNodes.get(mine.id)?.[0] ?? now);
    if (now && before && !sameNode(before, now)) otherNodes.set(mine.id, [before, now]);
  }
  const otherFrames = new Map<string, Pair<ArtboardFrame>>();
  for (const { was, theirs, fields } of frames) {
    const now = doc.frames[was.id];
    if (!now) continue;
    for (const field of fields) {
      const i = origin((entry) => entry.frames.get(was.id), (frame) => frame[field], Object.is, now, was);
      if (i >= 0) {
        const [before, after] = past[i]!.frames.get(was.id)!;
        rewrite(i, { frames: new Map(past[i]!.frames).set(was.id, [{ ...before!, [field]: theirs[field] }, after]) });
      } else otherFrames.set(was.id, [{ ...(otherFrames.get(was.id)?.[0] ?? now), [field]: theirs[field] }, now]);
    }
  }
  for (const { id, child, was } of texts) {
    const layer = doc.nodes[child];
    let value = layer?.text;
    for (let i = past.length - 1; layer && i >= 0; i -= 1) {
      const pair = past[i]!.nodes.get(id);
      if (!pair) continue;
      const [before, after] = pair;
      if (!before || !after) break;
      if (before.text === after.text) continue;
      if (after.text !== value) break;
      value = before.text;
      const first = value === was || !value?.trim();
      const split = ({ text: _text, ...node }: LayerNode, inside: boolean): LayerNode => ({ ...node, children: inside ? [child, ...node.children] : node.children });
      change(i, id, [split(before, !first), split(after, true)]);
      change(i, child, [first ? undefined : { ...layer, text: value }, { ...layer, text: after.text }]);
      if (first) break;
    }
  }
  past.push({ label: "Edit made elsewhere", nodes: otherNodes, frames: otherFrames, pages: null, tokens: null });
  rewritten.add(past.at(-1)!);
  // Where the others have set the same value, nothing is left to undo.
  const differs = <T>(pairs: ReadonlyMap<string, Pair<T>>, equal: (a: T, b: T) => boolean) => [...pairs.values()].some(([a, b]) => !a || !b || !equal(a, b));
  const counts = (entry: HistoryEntry) => !rewritten.has(entry) || entry.pages !== null || entry.tokens !== null || differs(entry.nodes, sameNode) || differs(entry.frames, samePlace);
  return { past: past.filter(counts).slice(-LIMIT), future: history.future };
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
