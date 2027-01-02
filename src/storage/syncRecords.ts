import { createDoc } from "../core/pages.ts";
import { COMMENT_PREFIX, composeFrames, CONFLICT_PREFIX, dropFrame, followRemote, FRAME_PREFIX, type FrameRecord, INDEX_KEY, type IndexRecord, parseComment, parseFrame, parseIndex, serializeFrame, versionIn } from "../core/records.ts";
import { isProjectedRevision } from "../core/frameRevision.ts";
import { rootIdOf, sameNode, shallowEqual, subtreeIds } from "../core/tree.ts";
import { resolveTokenValue, tokenAttribute, type TokenMap, usedTokens } from "../core/tokens.ts";
import type { CanvasComment, CanvasDoc, LayerNode } from "../core/types.ts";
import { isOnlyCarried, knowsEdit, knowsMore, lostEdits } from "../core/versions.ts";
import { withTimeout } from "./conflictCopies.ts";
import { FrameAssets, type Reader } from "./frameAssets.ts";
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
  /** The highest revision that this window has shown for a picture that was not stored under it. Up to there the number says nothing here. */
  spent?: number;
}

export interface Entry {
  readonly key: string;
  readonly value: string | null;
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
export async function readDocument(storage: CanvasStorage, sample: CanvasDoc | null = null, reader: Reader = new FrameAssets(storage).reader) {
  const slots = new Map<string, Slot>();
  const unreadable = new Map<string, string[]>();
  const problems: string[] = [];
  const keys = await withTimeout(reader.keys("canvas/"));
  if (keys.length === 0) return { slots, unreadable, index: null, indexRef: null, unfinished: Object.keys(sample?.frames ?? {}), result: { doc: createDoc(), empty: true, problems } };
  const values = new Map(await Promise.all(keys.map(async (key) => [key, await withTimeout(reader.getWithRev(key))] as const)));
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
  doc = countStored(inIndexOrder({ ...doc, comments }, index, true), slots, records);
  for (const id in doc.frames) {
    const slot = slots.get(FRAME_PREFIX + id);
    if (slot) slot.ref = doc.frames[id];
  }
  // A damaged page list is written anew. One that is only missing is left to the client that is about to write it.
  if (storedIndex) slots.set(INDEX_KEY, { rev: storedIndex.rev, value: index ? storedIndex.value : null, ref: null });
  const indexRef = storedIndex && !index ? null : doc;
  return { slots, unreadable, index, indexRef, unfinished, result: { doc, empty: false, problems } };
}

/**
 * Brings the artboards in the order of a stored page list. Those that it does not name come last. If `isStored` says that none of
 * them was put there by the person, they stand from left to right, as everyone else sees them.
 */
export function inIndexOrder(doc: CanvasDoc, index: IndexRecord | null, isStored = false): CanvasDoc {
  if (!index) return doc;
  let moved = false;
  const pages = doc.pages.map((page) => {
    const order = index.pages.find((item) => item.id === page.id)?.frameIds;
    if (!order) return page;
    const rest = page.frameIds.filter((id) => !order.includes(id));
    if (isStored) rest.sort((a, b) => doc.frames[a]!.x - doc.frames[b]!.x || (a < b ? -1 : 1));
    const frameIds = [...order.filter((id) => page.frameIds.includes(id)), ...rest];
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
      // Shown in another artboard, and what is stored there lacks the layer, or an edit or a move that is shown: until that is stored
      // too, this version is needed. An edit that is not shown either went away with something that was deleted here.
      const node = versionIn(record, layer);
      const there = slots.get(FRAME_PREFIX + home)?.record?.nodes[layer];
      const moved = there && (node.moves ?? 0) > (there.moves ?? 0) && (doc.nodes[layer]!.moves ?? 0) >= (node.moves ?? 0);
      if (!there || moved || (knowsMore(node, there) && !knowsMore(node, doc.nodes[layer]!))) guests.set(key, [...(guests.get(key) ?? []), node]);
    }
  }
  return { doc, homes, guests };
}

/**
 * The version that an unsaved artboard and `theirs` both come from. A save whose answer got lost can have arrived, and others can have
 * built on it already. Then it is that one. null if nobody can tell: another window can have made an artboard with the same ID.
 */
export function baseOf(slot: Slot | undefined, theirs: FrameRecord): FrameRecord | null {
  const sent = (slot?.unclear ?? []).flatMap((value) => parseFrame(value) ?? []).reverse();
  const old = slot?.record;
  if (!old) return null;
  return sent.find(({ nodes }) => Object.values(nodes).some((node) => {
    const there = theirs.nodes[node.id];
    // The layers of an instance, and a text that became a layer, get the same ID in every window. So they prove nothing.
    const derived = Boolean(node.sourceId) || (node.parentId !== null && node.id.startsWith(node.parentId.slice(0, 56) + "-text"));
    return there && (old.nodes[node.id] ? knowsEdit(node, old.nodes[node.id]!, there) : !derived);
  })) ?? old;
}

/** Whether the layer is stored in `a` because someone has taken it there, or a group around it, after it was in `b`. */
export function isNewerPlace(a: FrameRecord, b: FrameRecord, layer: string): boolean {
  for (let id: string | null = layer; id && a.nodes[id] && b.nodes[id]; id = a.nodes[id]!.parentId) {
    const lead: number = (a.nodes[id]!.moves ?? 0) - (b.nodes[id]!.moves ?? 0);
    if (lead !== 0) return lead > 0;
  }
  return a.frame.id < b.frame.id;
}

/** An artboard that only follows the page list has not been edited by that. */
export function followFrames(slots: ReadonlyMap<string, Slot>, before: CanvasDoc, after: CanvasDoc): void {
  for (const id in before.frames) {
    const slot = slots.get(FRAME_PREFIX + id);
    if (slot && slot.ref === before.frames[id]) slot.ref = after.frames[id];
  }
}

/**
 * Once an artboard shows exactly what is stored, the stored revision counts, and no longer the passing one of a picture in between.
 * Whoever has stored it was told that number. Not if it has stood for another picture here, such as an unsaved edit, because an agent
 * can have read that.
 */
function countStored(doc: CanvasDoc, slots: ReadonlyMap<string, Slot>, records: readonly FrameRecord[]): CanvasDoc {
  const frames = { ...doc.frames };
  for (const { frame, nodes } of records) {
    const slot = slots.get(FRAME_PREFIX + frame.id);
    const shown = frames[frame.id];
    if (!slot || !shown) continue;
    const layers = subtreeIds(doc.nodes, frame.id);
    const isStored = layers.length === Object.keys(nodes).length && layers.every((id) => nodes[id] && sameNode(nodes[id], doc.nodes[id]!)) && shallowEqual({ ...shown, rev: 0 }, { ...frame, rev: 0 });
    if (!isStored && shown.rev === frame.rev) slot.spent = frame.rev;
    if (isStored && (slot.spent ?? 0) < frame.rev && isProjectedRevision(shown.rev)) frames[frame.id] = { ...shown, rev: frame.rev };
  }
  return { ...doc, frames };
}

/**
 * The document without the layers that it shows in another artboard only because a group around them has gone there, if the new versions
 * of `entries` know better. Either they are missing there. Then whoever has stored that has deleted them, or they are in an artboard that
 * is still to be read. Or someone has taken them out of the group.
 */
function withoutCarried(doc: CanvasDoc, current: ReadonlyMap<string, Slot>, slots: ReadonlyMap<string, Slot>, entries: readonly Entry[]): CanvasDoc {
  const gone = new Set<string>();
  for (const { key } of entries) {
    const now = slots.get(key)?.record?.nodes ?? {};
    const old = current.get(key)?.record?.nodes ?? {};
    const isTaken = (id: string) => {
      for (let at = now[id]; at; at = now[at.parentId ?? ""]) {
        const was = old[at.id];
        if (was && at.parentId !== was.parentId && (at.moves ?? 0) > (was.moves ?? 0)) return (at.moves ?? 0) >= (doc.nodes[at.id]?.moves ?? 0);
      }
      return false;
    };
    for (const was of Object.values(old)) {
      const shown = doc.nodes[was.id];
      if (!shown || (now[was.id] && !isTaken(was.id)) || shown.sourceId || FRAME_PREFIX + rootIdOf(doc, was.id) === key || !isOnlyCarried(shown, was)) continue;
      if (![...slots].some(([other, { record }]) => other !== key && record?.nodes[was.id])) gone.add(was.id);
    }
  }
  // A layer with something in it that stays is needed.
  const stays = (id: string): boolean => doc.nodes[id]!.children.some((child) => !gone.has(child) || stays(child));
  for (const id of [...gone]) if (stays(id)) gone.delete(id);
  if (gone.size === 0) return doc;
  const nodes = Object.fromEntries(Object.entries(doc.nodes).filter(([id]) => !gone.has(id)));
  for (const id of gone) {
    const parent = nodes[doc.nodes[id]!.parentId!];
    if (parent) nodes[parent.id] = { ...parent, children: parent.children.filter((child) => !gone.has(child)) };
  }
  return { ...doc, nodes };
}

/** The document with these stored artboards in it, and every other artboard without local edits built anew from what is stored. */
export function composeUpdate(before: CanvasDoc, current: ReadonlyMap<string, Slot>, index: IndexRecord | null, entries: readonly Entry[], isStored = false): Built {
  const slots = new Map<string, Slot>([...current].map(([key, slot]) => [key, { ...slot }]));
  let doc = before;
  let problem: string | null = null;
  const taken = new Set<string>();
  for (const { key, value, rev } of entries) {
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
    const shown = before.frames[id];
    // Another program can change a record without raising the revision inside. The number has stood for the version before then.
    const reused = slot?.record && slot.value !== value && slot.record.frame.rev >= record.frame.rev ? slot.record.frame.rev : 0;
    const spent = Math.max(slot?.spent ?? 0, reused, shown && slot?.ref !== shown && !isProjectedRevision(shown.rev) ? shown.rev : 0);
    slots.set(key, { rev, value, ref: doc.frames[id] ?? null, record, ...(spent > 0 ? { spent } : {}) });
    taken.add(id);
  }
  doc = withoutCarried(doc, current, slots, entries);
  const records = [...slots.values()].filter(({ ref, record }) => record && (taken.has(record.frame.id) || (doc.frames[record.frame.id] && ref === doc.frames[record.frame.id]))).map(({ record }) => record!);
  // A layer of another artboard that the document does not show was deleted here, and that is still to be stored.
  const skip = (layer: string, frameId: string) => !taken.has(frameId) && !before.nodes[layer];
  const composed = new Set(records.map(({ frame }) => frame.id));
  // A layer that had been moved to another artboard and is gone there now was deleted. An older version of it does not bring it back,
  // unless it has an edit that the deleted one did not have.
  const isDeleted = (node: LayerNode) => entries.some(({ key }) => {
    const old = current.get(key)?.record?.nodes[node.id];
    return old !== undefined && !slots.get(key)?.record?.nodes[node.id] && (old.moves ?? 0) > (node.moves ?? 0) && lostEdits(node, old).length === 0;
  });
  // An artboard with local edits stays as it is, but its stored version can hold a layer that was shown elsewhere until now.
  const spares = [...slots.values()].flatMap(({ record }) => {
    if (!record || composed.has(record.frame.id) || !doc.frames[record.frame.id]) return [];
    const { id: frameId } = record.frame;
    const own = new Set(subtreeIds(doc.nodes, frameId));
    return Object.values(record.nodes).filter((node) => !own.has(node.id) && !skip(node.id, frameId) && !isDeleted(node)).map(({ id }) => ({ node: versionIn(record, id), frameId }));
  });
  // A layer that has left an artboard in time can have its newest text only in the stored version there. If the artboard is deleted
  // here and that is not stored yet, the text must not go with it.
  const leftovers = [...slots.values()].flatMap(({ record }) => (record && !doc.frames[record.frame.id] ? Object.keys(record.nodes).filter((id) => before.nodes[id]).map((id) => versionIn(record, id)) : []));
  const { doc: next, mixed } = composeFrames(doc, records, skip, spares, leftovers);
  const { doc: followed, changed } = followRemote(before, inIndexOrder(next, index, isStored));
  const settled = countStored(followed, slots, records);
  for (const { frame } of records) {
    // Something that was edited here can be carried here with its parent. Nobody has stored that yet, so this artboard has to be saved.
    slots.get(FRAME_PREFIX + frame.id)!.ref = mixed.has(frame.id) ? null : settled.frames[frame.id];
  }
  return { slots, doc: settled, changed, problem };
}
