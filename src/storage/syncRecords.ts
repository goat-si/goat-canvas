import { createDoc } from "../core/pages.ts";
import { COMMENT_PREFIX, composeFrames, CONFLICT_PREFIX, dropFrame, followRemote, FRAME_PREFIX, type FrameRecord, INDEX_KEY, type IndexRecord, parseComment, parseFrame, parseIndex, serializeFrame } from "../core/records.ts";
import { subtreeIds } from "../core/tree.ts";
import { resolveTokenValue, tokenAttribute, type TokenMap, usedTokens } from "../core/tokens.ts";
import type { CanvasComment, CanvasDoc, LayerNode } from "../core/types.ts";
import { knowsMore } from "../core/versions.ts";
import { ASSET_PREFIX, hydrateFrameAssets } from "./assets.ts";
import { withTimeout } from "./conflictCopies.ts";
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
  readonly wireValue?: string | null;
  readonly rev: number;
}
/** What the document becomes when some stored artboards are put in. Nothing has happened yet. */
export interface Built {
  readonly slots: Map<string, Slot>;
  readonly doc: CanvasDoc;
  readonly changed: readonly string[];
  readonly problem: string | null;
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

/** `sample` is the design that a first visit begins with. */
export async function readDocument(storage: CanvasStorage, sample: CanvasDoc | null = null, assetCache: Map<string, string> = new Map()) {
  const slots = new Map<string, Slot>();
  const unreadable = new Map<string, string[]>();
  const problems: string[] = [];
  const allKeys = await withTimeout(storage.keys("canvas/"));
  const keys = allKeys.filter((key) => !key.startsWith(ASSET_PREFIX));
  if (keys.length === 0) return { slots, unreadable, index: null, indexRef: null, unfinished: Object.keys(sample?.frames ?? {}), result: { doc: createDoc(), empty: true, problems } };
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
    const hydrated = await hydrateFrameAssets(storage, stored.value, assetCache);
    const record = hydrated === null ? null : parseFrame(hydrated);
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
  // The page list is stored before its artboards. If the window of a first visit is gone too early, it names artboards that were never
  // written, and notes them. Those of the sample design are known, so this window goes on with that first save. They have no slot, like
  // anything new. Without the note they stay away, because a list can also go on naming an artboard that was deleted.
  const unfinished: string[] = [];
  for (const page of index?.pages ?? []) {
    for (const id of page.frameIds) {
      const frame = sample?.frames[id];
      if (!frame || values.has(FRAME_PREFIX + id) || !index!.unwritten?.includes(id)) continue;
      records.push(parseFrame(serializeFrame({ ...sample!, frames: { [id]: { ...frame, pageId: page.id } } }, id)!)!);
      unfinished.push(id);
    }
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
  for (const id in doc.frames) {
    const slot = slots.get(FRAME_PREFIX + id);
    if (slot) slot.ref = doc.frames[id];
  }
  // A damaged page list is written anew. One that is only missing is left to the client that is about to write it.
  if (storedIndex) slots.set(INDEX_KEY, { rev: storedIndex.rev, value: index ? storedIndex.value : null, ref: null });
  const indexRef = storedIndex && !index ? null : doc;
  return { slots, unreadable, index, indexRef, unfinished, result: { doc, empty: false, problems } };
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

/** The document with these stored artboards in it, and every other artboard without local edits built anew from what is stored. */
export function composeUpdate(before: CanvasDoc, current: ReadonlyMap<string, Slot>, index: IndexRecord | null, entries: readonly Entry[]): Built {
  const slots = new Map<string, Slot>([...current].map(([key, slot]) => [key, { ...slot }]));
  let doc = before;
  let problem: string | null = null;
  const taken = new Set<string>();
  for (const { key, value, wireValue, rev } of entries) {
    const id = key.slice(FRAME_PREFIX.length);
    const slot = slots.get(key);
    if (value === null) {
      slots.delete(key);
      doc = dropFrame(doc, id);
      continue;
    }
    const record = parseFrame(value);
    if (!record || record.frame.id !== id) {
      problem = "Another writer stored an artboard that cannot be read. Your version is kept on screen";
      if (slot) slot.refused = { why: problem, because: [[key, before.frames[id], (surveyOf(before, current).guests.get(key) ?? []).map((node) => node.id).join()]] };
      continue;
    }
    slots.set(key, { rev, value: wireValue !== undefined ? wireValue : value, ref: doc.frames[id] ?? null, record });
    taken.add(id);
  }
  const records = [...slots.values()].filter(({ ref, record }) => record && (taken.has(record.frame.id) || (doc.frames[record.frame.id] && ref === doc.frames[record.frame.id]))).map(({ record }) => record!);
  // A layer of another artboard that the document does not show was deleted here, and that is still to be stored.
  const skip = (layer: string, frameId: string) => !taken.has(frameId) && !before.nodes[layer];
  const composed = new Set(records.map(({ frame }) => frame.id));
  // An artboard with local edits stays as it is, but its stored version can hold a layer that was shown elsewhere until now.
  const spares = [...slots.values()].flatMap(({ record }) => {
    if (!record || composed.has(record.frame.id) || !doc.frames[record.frame.id]) return [];
    const { id: frameId } = record.frame;
    const own = new Set(subtreeIds(doc.nodes, frameId));
    return Object.values(record.nodes).filter((node) => !own.has(node.id) && !skip(node.id, frameId)).map((node) => ({ node, frameId }));
  });
  const { doc: next, mixed } = composeFrames(doc, records, skip, spares);
  const followed = followRemote(before, inIndexOrder(next, index));
  for (const { frame } of records) {
    // Something that was edited here can be carried here with its parent. Nobody has stored that yet, so this artboard has to be saved.
    slots.get(FRAME_PREFIX + frame.id)!.ref = mixed.has(frame.id) ? null : followed.doc.frames[frame.id];
  }
  return { slots, doc: followed.doc, changed: followed.changed, problem };
}
