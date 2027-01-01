import { createDoc } from "../core/pages.ts";
import { COMMENT_PREFIX, composeFrames, CONFLICT_PREFIX, dropFrame, followRemote, FRAME_PREFIX, type FrameRecord, INDEX_KEY, type IndexRecord, parseComment, parseFrame, parseIndex } from "../core/records.ts";
import { subtreeIds } from "../core/tree.ts";
import type { Replaced } from "../core/history.ts";
import { resolveTokenValue, tokenAttribute, type TokenMap, usedTokens } from "../core/tokens.ts";
import type { CanvasComment, CanvasDoc, LayerNode } from "../core/types.ts";
import { knowsMore } from "../core/versions.ts";
import { withTimeout } from "./conflictCopies.ts";
import { keepMine, keepsBoth, type Rebase, rebaseFrame } from "./rebase.ts";
import type { CanvasStorage } from "./types.ts";

export interface Slot {
  rev: number;
  value: string | null;
  /** The record object of the document that holds no edit of this client beyond `value`. Another object means unsaved edits. */
  ref: unknown;
  /** The stored artboard. It can hold layers that the document shows in another artboard. */
  record?: FrameRecord;
  refused?: Refusal;
  /** Values whose write had no clear answer. If one turns up in the storage, it is ours. */
  unclear?: readonly string[];
}

export interface Entry {
  readonly key: string;
  readonly value: string | null;
  readonly rev: number;
  /** Puts the unsaved edits of this client on top, instead of replacing them. */
  readonly rebase?: boolean;
  /** This client has met the version while saving its own. So what it has stored in another artboard meanwhile is the later one. */
  readonly met?: boolean;
}
/** What the document becomes when some stored artboards are put in. Nothing has happened yet. */
export interface Built {
  readonly slots: Map<string, Slot>;
  readonly doc: CanvasDoc;
  readonly changed: readonly string[];
  readonly problem: string | null;
  /** Whether the unsaved edits of each entry with `rebase` fit on top of it, and nothing of either side is missing. */
  readonly whole: boolean;
  /** The document from before, with its unsaved edits as they go on top of the newer versions. */
  readonly mine: CanvasDoc;
  /** What these edits were put on top of. */
  readonly replaced: Replaced;
}
/** Something that cannot be stored now. It is tried again as soon as one of the records it depends on has changed. */
export interface Refusal {
  readonly why: string;
  readonly because: readonly (readonly [key: string, record: unknown, guests: string])[];
}

/** Where each layer is shown, and what each artboard still has to keep for another one. Made once for each question. */
export interface Survey {
  readonly doc: CanvasDoc;
  readonly homes: ReadonlyMap<string, string>;
  readonly guests: ReadonlyMap<string, readonly LayerNode[]>;
}

export const nodeTokens = (node: LayerNode, tokens?: TokenMap) =>
  usedTokens([...Object.values(node.styles), ...Object.entries(node.attrs).filter(([key]) => tokenAttribute(key)).map(([, value]) => value)], tokens);

/** A rename spans the index and one or more artboards. Keep the old names readable
 * until the last stored artboard that still uses them has been replaced. */
export function retainTokens(next: CanvasDoc["tokens"], stored: TokenMap = {}, records: readonly CanvasDoc["nodes"][]) {
  const removed = new Set(Object.keys(stored).filter((key) => !Object.hasOwn(next ?? {}, key)));
  if (!removed.size) return next;
  const keep: Record<string, string> = {};
  for (const nodes of records) {
    for (const node of Object.values(nodes)) {
      for (const key of nodeTokens(node, stored)) {
        if (removed.delete(key)) keep[key] = stored[key]!;
      }
      if (!removed.size) break;
    }
    if (!removed.size) break;
  }
  return Object.keys(keep).length ? { ...next, ...keep } : next;
}

/** A competing creation or deletion cannot be resolved by choosing a winner:
 * artboards may already depend on what each name means. */
export function tokenConflict(base: TokenMap = {}, mine: TokenMap = {}, theirs: TokenMap = {}, merged: TokenMap = {}): string | undefined {
  const collision = [...new Set([...Object.keys(base), ...Object.keys(mine)])].find((name) =>
    Object.hasOwn(base, name) !== Object.hasOwn(mine, name) &&
    theirs[name] !== base[name] && theirs[name] !== mine[name]);
  // Two individually valid alias edits can form a cycle when combined.
  return collision ?? Object.keys(merged).find((name) => {
    const value = merged[name]!;
    if (!value.includes("$") || resolveTokenValue(value, merged) !== null) return false;
    return resolveTokenValue(value, mine[name] === value ? mine : theirs) !== null;
  });
}

export async function readDocument(storage: CanvasStorage) {
  const slots = new Map<string, Slot>();
  const unreadable = new Map<string, string[]>();
  const problems: string[] = [];
  const keys = await withTimeout(storage.keys("canvas/"));
  if (keys.length === 0) return { slots, unreadable, index: null, indexRef: null, result: { doc: createDoc(), empty: true, problems } };
  const values = new Map(await Promise.all(keys.map(async (key) => [key, await withTimeout(storage.getWithRev(key))] as const)));
  const storedIndex = values.get(INDEX_KEY);
  const index = storedIndex ? parseIndex(storedIndex.value) : null;
  if (storedIndex && !index) {
    problems.push("The page list was damaged and has been rebuilt");
    await storage.set(`${CONFLICT_PREFIX}${INDEX_KEY}/${Date.now()}`, storedIndex.value);
  }
  const base = createDoc();
  let doc: CanvasDoc = { ...base, tokens: index?.tokens, name: index?.name ?? base.name, pages: index?.pages ?? [] };
  const { deletedFrames = [], deletedAt = {} } = index ?? {};
  const records: FrameRecord[] = [];
  for (const [key, stored] of values) {
    if (!stored || !key.startsWith(FRAME_PREFIX)) continue;
    const id = key.slice(FRAME_PREFIX.length);
    // Without revisions nothing shows whether an edit has brought the artboard back since, so there it stays.
    if (storage.optimistic && deletedFrames.includes(id) && deletedAt[id] === stored.rev) {
      slots.set(key, { rev: stored.rev, value: stored.value, ref: "deleted" });
      continue;
    }
    const record = parseFrame(stored.value);
    if (!record || record.frame.id !== id) {
      problems.push(`Artboard ${id} could not be read. It was left as it is`);
      const pageId = index?.pages.find((page) => page.frameIds.includes(id))?.id ?? "";
      unreadable.set(pageId, [...(unreadable.get(pageId) ?? []), id]);
      continue;
    }
    if (!doc.pages.some((page) => page.id === record.frame.pageId) && !index) {
      doc = { ...doc, pages: [...doc.pages, { id: record.frame.pageId, name: `Page ${doc.pages.length + 1}`, frameIds: [] }] };
    }
    records.push(record);
    slots.set(key, { rev: stored.rev, value: stored.value, ref: null, record });
  }
  if (doc.pages.length === 0) doc = { ...doc, pages: base.pages };
  doc = composeFrames(doc, records).doc;
  const comments: Record<string, CanvasComment> = {};
  for (const [key, stored] of values) {
    if (!stored || !key.startsWith(COMMENT_PREFIX)) continue;
    const comment = parseComment(stored.value);
    if (!comment) {
      problems.push("A comment could not be read. It was left as it is");
      continue;
    }
    comments[comment.id] = comment;
    slots.set(key, { rev: stored.rev, value: stored.value, ref: comment });
  }
  doc = inIndexOrder({ ...doc, comments }, index);
  for (const id in doc.frames) slots.get(FRAME_PREFIX + id)!.ref = doc.frames[id];
  // A damaged page list is written anew. One that is only missing is left to the client that is about to write it.
  if (storedIndex) slots.set(INDEX_KEY, { rev: storedIndex.rev, value: index ? storedIndex.value : null, ref: null });
  const indexRef = storedIndex && !index ? null : doc;
  return { slots, unreadable, index, indexRef, result: { doc, empty: false, problems } };
}

export function inIndexOrder(doc: CanvasDoc, index: IndexRecord | null): CanvasDoc {
  if (!index) return doc;
  let moved = false;
  const pages = doc.pages.map((page) => {
    const order = index.pages.find((item) => item.id === page.id)?.frameIds;
    if (!order) return page;
    const frameIds = [...order.filter((id) => page.frameIds.includes(id)), ...page.frameIds.filter((id) => !order.includes(id))];
    if (frameIds.every((id, i) => id === page.frameIds[i])) return page;
    moved = true;
    return { ...page, frameIds };
  });
  return moved ? { ...doc, pages } : doc;
}

export function surveyOf(doc: CanvasDoc, slots: ReadonlyMap<string, Slot>): Survey {
  const homes = new Map<string, string>();
  for (const id in doc.frames) for (const layer of subtreeIds(doc.nodes, id)) homes.set(layer, id);
  const guests = new Map<string, LayerNode[]>();
  for (const [key, { record }] of slots) {
    if (!record) continue;
    for (const layer in record.nodes) {
      const home = homes.get(layer);
      if (!home || home === record.frame.id) continue;
      // Shown in another artboard, and what is stored there lacks the layer or an edit that is shown: until that is stored too,
      // this version is needed. An edit that is not shown either went away with something that was deleted here.
      const node = record.nodes[layer]!;
      const there = slots.get(FRAME_PREFIX + home)?.record?.nodes[layer];
      if (!there || (knowsMore(node, there) && !knowsMore(node, doc.nodes[layer]!))) guests.set(key, [...(guests.get(key) ?? []), node]);
    }
  }
  return { doc, homes, guests };
}

const NO_MOVES: ReadonlyMap<string, number> = new Map();

/**
 * The version that an unsaved artboard and `theirs` both come from. If the answer of a save got lost, others can have built on it
 * already. What `theirs` has from there was sent by this window.
 */
function baseOf(slot: Slot | undefined, theirs: FrameRecord): FrameRecord | null {
  const sent = (slot?.unclear ?? []).flatMap((value) => parseFrame(value) ?? []).reverse();
  const base = slot?.record ?? sent[0];
  if (!base) return null;
  const landed = Object.keys(theirs.nodes).flatMap((id) => (base.nodes[id] ? [] : sent.find(({ nodes }) => nodes[id])?.nodes[id] ?? []));
  return landed.length > 0 ? { ...base, nodes: { ...base.nodes, ...Object.fromEntries(landed.map((node) => [node.id, node])) } } : base;
}

/**
 * The document with these stored artboards in it, and every other artboard without local edits built anew from what is stored.
 * `own` are the stored moves of this window.
 */
export function composeUpdate(shown: CanvasDoc, current: ReadonlyMap<string, Slot>, index: IndexRecord | null, entries: readonly Entry[], own = NO_MOVES): Built {
  const slots = new Map<string, Slot>([...current].map(([key, slot]) => [key, { ...slot }]));
  let problem: string | null = null;
  let whole = true;
  const taken = new Set<string>();
  const rebased = new Map<string, Rebase>();
  const read = entries.map((entry) => {
    const record = entry.value === null ? null : parseFrame(entry.value);
    return { ...entry, id: entry.key.slice(FRAME_PREFIX.length), record: record?.frame.id === entry.key.slice(FRAME_PREFIX.length) ? record : null };
  });
  const isOpen = (id: string) => {
    if (current.get(FRAME_PREFIX + id)?.ref === shown.frames[id]) return false;
    // The version on screen gives way to the stored one, and its edits with it.
    return read.some((entry) => entry.id === id && !entry.rebase) ? null : true;
  };
  const incoming = read.flatMap(({ record }) => record ?? []);
  const isMet = (id: string) => read.some((entry) => entry.id === id && (entry.rebase || entry.met));
  const bases = new Map(read.flatMap(({ key, record, rebase }) => (rebase && record ? [[key, baseOf(current.get(key), record)] as const] : [])));
  const stored = [...new Set([...current.keys(), ...bases.keys()])].flatMap((key) => bases.get(key) ?? current.get(key)?.record ?? []);
  const kept = keepMine(shown, surveyOf(shown, current).homes, stored, incoming, isOpen, isMet, own);
  const before = kept.nodes.size > 0 ? { ...shown, nodes: { ...shown.nodes, ...Object.fromEntries(kept.nodes) } } : shown;
  let doc = before;
  for (const { key, id, value, rev, rebase, record } of read) {
    const slot = slots.get(key);
    if (value === null) {
      slots.delete(key);
      doc = dropFrame(doc, id);
      continue;
    }
    if (!record) {
      problem = "Another writer stored an artboard that cannot be read. Your version is kept on screen";
      if (slot) slot.refused = { why: problem, because: [[key, before.frames[id], (surveyOf(before, current).guests.get(key) ?? []).map((node) => node.id).join()]] };
      continue;
    }
    taken.add(id);
    if (rebase) {
      const moved = (layer: LayerNode) => [...slots].some(([other, { record: there }]) => other !== key && (there?.nodes[layer.id]?.moves ?? 0) > (layer.moves ?? 0));
      const base = bases.get(key);
      const mine = base && before.frames[id] ? rebaseFrame(before, base, record, moved) : null;
      if (mine) rebased.set(id, mine);
      else whole = false;
    }
    slots.set(key, { rev, value, ref: doc.frames[id] ?? null, record });
  }
  const records = [...slots.values()].filter(({ ref, record }) => record && (taken.has(record.frame.id) || (doc.frames[record.frame.id] && ref === doc.frames[record.frame.id])))
    .map(({ record }) => ({ ...record!, frame: rebased.get(record!.frame.id)?.frame ?? record!.frame }));
  // A layer of another artboard that the document does not show was deleted here, and that is still to be stored.
  const skip = (layer: string, frameId: string) => (taken.has(frameId) ? Boolean(rebased.get(frameId)?.dropped.has(layer)) : !before.nodes[layer]);
  const composed = new Set(records.map(({ frame }) => frame.id));
  // An artboard with local edits stays as it is, but its stored version can hold a layer that was shown elsewhere until now.
  const spares = [...slots.values()].flatMap(({ record }) => {
    if (!record || composed.has(record.frame.id) || !doc.frames[record.frame.id]) return [];
    const { id: frameId } = record.frame;
    const own = new Set(subtreeIds(doc.nodes, frameId));
    return Object.values(record.nodes).filter((node) => !own.has(node.id) && !skip(node.id, frameId)).map((node) => ({ node, frameId }));
  });
  const { doc: next, mixed, split } = composeFrames(doc, records, skip, spares, [...[...rebased.values()].flatMap(({ locals }) => locals), ...kept.again]);
  const followed = followRemote(before, inIndexOrder(next, index));
  for (const { frame } of records) {
    // Something that was edited here can be carried here with its parent. Nobody has stored that yet, so this artboard has to
    // be saved. The same holds for edits that were put on top.
    slots.get(FRAME_PREFIX + frame.id)!.ref = mixed.has(frame.id) || rebased.has(frame.id) ? null : followed.doc.frames[frame.id];
  }
  for (const mine of rebased.values()) whole &&= keepsBoth(before, followed.doc, mine, kept.replaced);
  const wasText = (id: string) => [...current.values()].find(({ record }) => record?.nodes[id])?.record!.nodes[id]!.text;
  const texts = split.filter(({ id }) => shown.nodes[id]?.text?.trim()).map((item) => ({ ...item, was: wasText(item.id) })).filter(({ id, was }) => shown.nodes[id]!.text !== was);
  const replaced: Replaced = { nodes: kept.replaced, beaten: kept.beaten, frames: [...rebased.values()].flatMap((mine) => mine.replaced), texts };
  return { slots, doc: followed.doc, changed: followed.changed, problem, whole, mine: before, replaced };
}
