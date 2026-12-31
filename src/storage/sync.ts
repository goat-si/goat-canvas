import { createDoc } from "../core/pages.ts";
import { repairTree } from "../core/history.ts";
import {
  adoptFrame, COMMENT_PREFIX, CONFLICT_PREFIX, dropFrame, FRAME_PREFIX, INDEX_KEY, type IndexRecord, parseComment, parseFrame, parseIndex,
  serializeComment, serializeFrame, serializeIndex,
} from "../core/records.ts";
import { rootIdOf, sameNode, subtreeIds } from "../core/tree.ts";
import type { CanvasComment, CanvasDoc, CanvasPage, LayerNode } from "../core/types.ts";
import { type CanvasStorage, errorCode, type StorageChange } from "./types.ts";

export type SaveState = "saved" | "saving" | "unsaved" | "error";
export interface SaveStatus {
  readonly state: SaveState;
  readonly detail?: string;
}
export interface ConflictNotice {
  readonly frameId: string;
  readonly name: string;
  readonly copyKey: string;
}
export interface SyncHost {
  getDoc(): CanvasDoc;
  /** Takes over a document that another writer changed. `changed` names the layers to point out. */
  adopt(doc: CanvasDoc, changed: readonly string[]): void;
  onStatus(status: SaveStatus): void;
  onConflict(notice: ConflictNotice): void;
}
export interface LoadResult {
  readonly doc: CanvasDoc;
  /** True after a successful listing without any record. Only then may a first document be written. */
  readonly empty: boolean;
  readonly problems: readonly string[];
}

interface Slot {
  rev: number;
  value: string | null;
  /** The record object this value was written from. Another object means unsaved changes. */
  ref: unknown;
  /** Every layer in the stored value, also those that the document shows in another artboard. */
  layers?: Readonly<Record<string, LayerNode>>;
  /** A record the host will not take at all. Tried again only after it changes. */
  refused?: { readonly ref: unknown; readonly why: string };
  /** Values whose write had no clear answer. If one turns up in the storage, it is ours. */
  unclear?: readonly string[];
}

const PROBLEMS: Readonly<Record<string, string>> = {
  value_too_large: "is too large to save. Remove or shrink an image",
  quota_exceeded: "Storage is full. Delete artboards you no longer need",
  disk_space_low: "The disk is almost full",
  rate_limited: "Saving again in a moment",
  storage_timeout: "Storage does not answer. Trying again",
};
const FULL = new Set(["quota_exceeded", "disk_space_low"]);
const COPIES_KEPT = 20;
const TIMEOUT_MS = 15_000;
const RETRY_MS = 5_000;

function withTimeout<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("storage_timeout")), TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Keeps what either side added, deleted or renamed since `base`. If both renamed a page, the local name stays. */
function mergePageLists(base: readonly CanvasPage[], mine: readonly CanvasPage[], theirs: readonly CanvasPage[]): readonly CanvasPage[] {
  const find = (pages: readonly CanvasPage[], id: string) => pages.find((page) => page.id === id);
  const kept = theirs.filter((page) => find(mine, page.id) || !find(base, page.id)).map((page) => {
    const local = find(mine, page.id);
    const before = find(base, page.id);
    return local && before && local.name !== before.name ? { ...page, name: local.name } : page;
  });
  const merged = [...kept, ...mine.filter((page) => !find(base, page.id) && !find(theirs, page.id))];
  return merged.length > 0 ? merged : mine;
}

/** Whether an artboard looks as it is stored. Stored layers that the document shows in another artboard do not count. */
function showsStored(doc: CanvasDoc, frameId: string, stored: Readonly<Record<string, LayerNode>>): boolean {
  const here = new Set(subtreeIds(doc.nodes, frameId));
  return [...here].every((id) => {
    const node = stored[id];
    return node && sameNode(doc.nodes[id]!, { ...node, children: node.children.filter((child) => here.has(child)) });
  });
}

const byteLength = (text: string) => new TextEncoder().encode(text).length;

/**
 * Keeps the document and the storage in step. All storage work runs one after another, so an echo of our own write is
 * looked at only after its revision is known.
 */
export class DocSync {
  readonly storage: CanvasStorage;
  private readonly host: SyncHost;
  private readonly slots = new Map<string, Slot>();
  private readonly unreadable = new Map<string, string[]>();
  private index: IndexRecord | null = null;
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private writes: number[] = [];
  private stopListening: () => void = () => {};
  /** The newest change of each key that still has to be looked at. */
  private readonly news = new Map<string, StorageChange>();
  private started = false;
  private stopped = false;

  constructor(storage: CanvasStorage, host: SyncHost) {
    this.storage = storage;
    this.host = host;
  }

  /** Reads everything. Throws when the storage cannot be read, and then nothing may be written either. */
  async load(): Promise<LoadResult> {
    // Listening starts before reading, so that a change in between is not missed.
    this.stopListening();
    this.stopListening = this.storage.onChange((event) => {
      if (!event.key.startsWith("canvas/")) return;
      // Notices can arrive out of order. An older one must not hide a newer one.
      if ((this.news.get(event.key)?.rev ?? 0) <= event.rev) this.news.set(event.key, event);
      if (this.started) void this.enqueue(() => this.readNews());
    });
    const problems: string[] = [];
    const keys = await withTimeout(this.storage.keys("canvas/"));
    if (keys.length === 0) return { doc: createDoc(), empty: true, problems };
    const values = new Map(await Promise.all(keys.map(async (key) => [key, await withTimeout(this.storage.getWithRev(key))] as const)));
    const storedIndex = values.get(INDEX_KEY);
    this.index = storedIndex ? parseIndex(storedIndex.value) : null;
    if (storedIndex && !this.index) {
      problems.push("The page list was damaged and has been rebuilt");
      await this.storage.set(`${CONFLICT_PREFIX}${INDEX_KEY}/${Date.now()}`, storedIndex.value);
    }
    const base = createDoc();
    let doc: CanvasDoc = { ...base, name: this.index?.name ?? base.name, pages: this.index?.pages ?? [] };
    const deleted = new Set(this.index?.deletedFrames ?? []);
    for (const [key, stored] of values) {
      if (!stored || !key.startsWith(FRAME_PREFIX)) continue;
      const id = key.slice(FRAME_PREFIX.length);
      if (deleted.has(id)) {
        this.slots.set(key, { rev: stored.rev, value: stored.value, ref: "deleted" });
        continue;
      }
      const record = parseFrame(stored.value);
      if (!record || record.frame.id !== id) {
        problems.push(`Artboard ${id} could not be read. It was left as it is`);
        const pageId = this.index?.pages.find((page) => page.frameIds.includes(id))?.id ?? "";
        this.unreadable.set(pageId, [...(this.unreadable.get(pageId) ?? []), id]);
        continue;
      }
      if (!doc.pages.some((page) => page.id === record.frame.pageId) && !this.index) {
        doc = { ...doc, pages: [...doc.pages, { id: record.frame.pageId, name: `Page ${doc.pages.length + 1}`, frameIds: [] }] };
      }
      doc = adoptFrame(doc, record).doc;
      this.slots.set(key, { rev: stored.rev, value: stored.value, ref: null, layers: record.nodes });
    }
    if (doc.pages.length === 0) doc = { ...doc, pages: base.pages };
    const comments: Record<string, CanvasComment> = {};
    for (const [key, stored] of values) {
      if (!stored || !key.startsWith(COMMENT_PREFIX)) continue;
      const comment = parseComment(stored.value);
      if (!comment) {
        problems.push("A comment could not be read. It was left as it is");
        continue;
      }
      comments[comment.id] = comment;
      this.slots.set(key, { rev: stored.rev, value: stored.value, ref: comment });
    }
    doc = this.inIndexOrder(repairTree({ ...doc, comments }));
    for (const id in doc.frames) this.markClean(doc, id);
    if (storedIndex) this.slots.set(INDEX_KEY, { rev: storedIndex.rev, value: this.index ? storedIndex.value : null, ref: null });
    return { doc, empty: false, problems };
  }

  /** Starts listening and saving. Call it once the host holds the loaded document. */
  start(): void {
    this.started = true;
    if (this.news.size > 0) void this.enqueue(() => this.readNews());
    if (this.pending().length === 0) this.report();
    else this.noteChange();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.stopListening();
  }

  /** Tells the sync that the document may have changed. */
  noteChange(): void {
    if (!this.started || this.stopped || this.pending().length === 0) return;
    this.host.onStatus({ state: "unsaved" });
    this.schedule(this.storage.saveDelayMs);
  }

  /** Saves now. Used when the page is about to go away. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.started || this.stopped) return Promise.resolve();
    return this.enqueue(async () => {
      await this.readNews();
      await this.save();
      await this.readNews();
    });
  }

  async readCopy(copyKey: string): Promise<string | null> {
    return (await withTimeout(this.storage.getWithRev(copyKey)))?.value ?? null;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (!this.stopped) await work();
    }).catch((error) => this.fail(error));
    return this.chain;
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, delay);
  }

  private fail(error: unknown): void {
    const code = errorCode(error);
    this.host.onStatus({ state: "error", detail: PROBLEMS[code] ?? `Not saved (${code})` });
    this.schedule(RETRY_MS);
  }

  /** The status once nothing is left to do now. Records that were refused stay named until they fit. */
  private report(): void {
    const doc = this.host.getDoc();
    const refused = [...this.slots].filter(([key, slot]) => slot.refused && slot.refused.ref === this.recordOf(doc, key)).map(([, slot]) => slot.refused!.why);
    this.host.onStatus(refused.length > 0 ? { state: "error", detail: refused.join(". ") } : { state: "saved" });
  }

  private indexFor(doc: CanvasDoc): IndexRecord {
    const pages: CanvasPage[] = doc.pages.map((page) => ({ ...page, frameIds: [...page.frameIds, ...(this.unreadable.get(page.id) ?? [])] }));
    const deletedFrames = [...this.slots.keys()].filter((key) => key.startsWith(FRAME_PREFIX)).map((key) => key.slice(FRAME_PREFIX.length)).filter((id) => !doc.frames[id]);
    return { name: doc.name, pages, deletedFrames };
  }

  private indexNeedsSave(doc: CanvasDoc): boolean {
    const slot = this.slots.get(INDEX_KEY);
    if (!slot?.value) return true;
    const stored = this.index;
    const next = this.indexFor(doc);
    return !stored || serializeIndex({ ...stored, deletedFrames: [] }) !== serializeIndex({ ...next, deletedFrames: [] }) || next.deletedFrames.some((id) => !stored.deletedFrames.includes(id));
  }

  /** Keys whose stored value is behind the document, in the order in which they must be written. */
  private pending(): string[] {
    const doc = this.host.getDoc();
    const waits = (key: string, record: unknown) => {
      const slot = this.slots.get(key);
      if (slot?.refused && slot.refused.ref === record) return false;
      // A stored layer that the document shows nowhere was deleted while it was stored in two artboards.
      return slot?.ref !== record || Object.keys(slot?.layers ?? {}).some((layer) => !doc.nodes[layer]);
    };
    const frames = Object.keys(doc.frames).filter((id) => waits(FRAME_PREFIX + id, doc.frames[id]));
    // A layer that moved to another artboard is written there first, so that it is never missing from both.
    const gains = (id: string) => frames.some((other) => {
      const layers = other !== id && this.slots.get(FRAME_PREFIX + other)?.layers;
      return layers && subtreeIds(doc.nodes, id).some((layer) => layers[layer]);
    });
    frames.sort((a, b) => Number(gains(b)) - Number(gains(a)));
    const deletes = [...this.slots.keys()].filter((key) => key !== INDEX_KEY && !this.recordOf(doc, key));
    // Deleting makes room, so it comes first, unless a layer of the artboard still waits to be stored elsewhere.
    const free = deletes.filter((key) => this.guestsOf(doc, key).length === 0);
    return [
      ...(this.indexNeedsSave(doc) ? [INDEX_KEY] : []),
      ...free,
      ...frames.map((id) => FRAME_PREFIX + id),
      ...Object.keys(doc.comments).filter((id) => waits(COMMENT_PREFIX + id, doc.comments[id])).map((id) => COMMENT_PREFIX + id),
      ...deletes.filter((key) => !free.includes(key)),
    ];
  }

  /** Stored layers of this artboard that the document shows in another one whose stored value does not hold them yet. */
  private guestsOf(doc: CanvasDoc, key: string): LayerNode[] {
    const slot = this.slots.get(key);
    if (!slot?.layers || !slot.value) return [];
    const id = key.slice(FRAME_PREFIX.length);
    const { layers } = slot;
    return Object.keys(layers).filter((layer) => {
      const home = doc.nodes[layer] ? rootIdOf(doc, layer) : null;
      return home && home !== id && !this.slots.get(FRAME_PREFIX + home)?.layers?.[layer];
    }).map((layer) => layers[layer]!);
  }

  private recordOf(doc: CanvasDoc, key: string): unknown {
    if (key.startsWith(FRAME_PREFIX)) return doc.frames[key.slice(FRAME_PREFIX.length)];
    if (key.startsWith(COMMENT_PREFIX)) return doc.comments[key.slice(COMMENT_PREFIX.length)];
    return doc.pages;
  }

  private valueOf(doc: CanvasDoc, key: string): string | null {
    if (key === INDEX_KEY) return serializeIndex(this.indexFor(doc));
    if (key.startsWith(FRAME_PREFIX)) return serializeFrame(doc, key.slice(FRAME_PREFIX.length));
    const comment = doc.comments[key.slice(COMMENT_PREFIX.length)];
    return comment ? serializeComment(comment) : null;
  }

  /** Notes that the document shows this artboard as it is stored, unless a merge has put a layer in it that is not stored there. */
  private markClean(doc: CanvasDoc, id: string): void {
    const key = FRAME_PREFIX + id;
    const slot = this.slots.get(key);
    if (!slot) return;
    this.slots.set(key, { ...slot, ref: showsStored(doc, id, slot.layers ?? {}) ? doc.frames[id] : null });
  }

  private waitForBudget(): number {
    const now = Date.now();
    this.writes = this.writes.filter((at) => now - at < 60_000);
    return this.writes.length < this.storage.writesPerMinute ? 0 : this.writes[0]! + 60_000 - now;
  }

  private async write(key: string, value: string | null, expectedRev: number | undefined): Promise<number> {
    this.writes.push(Date.now());
    const options = expectedRev === undefined ? undefined : { expectedRev };
    if (value === null) {
      await withTimeout(this.storage.delete(key, options));
      return 0;
    }
    return (await withTimeout(this.storage.set(key, value, options))).rev;
  }

  private async save(): Promise<void> {
    const full = new Set<string>();
    const boarded = new Set<string>();
    let problem: unknown = null;
    for (let guard = 0; guard < 2000; guard += 1) {
      // An artboard that was stored with guests waits until their new artboard is stored too.
      const key = this.pending().find((item) => !full.has(item) && !(boarded.has(item) && this.guestsOf(this.host.getDoc(), item).length > 0));
      if (!key) break;
      const delay = this.waitForBudget();
      if (delay > 0) {
        this.host.onStatus({ state: "unsaved", detail: "Saving again in a moment" });
        this.schedule(delay);
        return;
      }
      this.host.onStatus({ state: "saving" });
      const doc = this.host.getDoc();
      const isFrame = key.startsWith(FRAME_PREFIX);
      const guests = isFrame ? this.guestsOf(doc, key) : [];
      const value = guests.length > 0 ? serializeFrame(doc, key.slice(FRAME_PREFIX.length), guests) : this.valueOf(doc, key);
      // With guests on board this is not the final version, so the artboard is written once more afterwards.
      const ref = guests.length > 0 ? null : this.recordOf(doc, key);
      const slot = this.slots.get(key) ?? { rev: 0, value: null, ref: null };
      const refuse = () => {
        const name = isFrame ? doc.nodes[key.slice(FRAME_PREFIX.length)]?.name ?? "An artboard" : "A comment";
        this.slots.set(key, { ...slot, refused: { ref: this.recordOf(doc, key), why: `"${name}" ${PROBLEMS.value_too_large}` } });
      };
      if (value !== null && byteLength(value) > this.storage.maxValueBytes) {
        refuse();
        continue;
      }
      try {
        this.settleSlot(key, value, await this.write(key, value, slot.rev), ref);
        if (guests.length > 0) boarded.add(key);
      } catch (error) {
        const code = errorCode(error);
        if (code === "conflict") await this.conflict(doc, key, value, ref);
        else if (code === "value_too_large") refuse();
        else {
          if (value !== null) this.slots.set(key, { ...slot, unclear: [...(slot.unclear ?? []), value].slice(-4) });
          if (!FULL.has(code)) throw error;
          full.add(key);
          problem = error;
        }
      }
    }
    if (problem) this.fail(problem);
    else this.report();
  }

  private settleSlot(key: string, value: string | null, rev: number, ref: unknown): void {
    if (value === null) {
      this.slots.delete(key);
      return;
    }
    if (key === INDEX_KEY) this.index = parseIndex(value);
    const layers = key.startsWith(FRAME_PREFIX) ? parseFrame(value)?.nodes : undefined;
    this.slots.set(key, { rev, value, ref, ...(layers ? { layers } : {}) });
  }

  /** Someone else wrote `key` first. `doc` is the document that `mine` was made from. */
  private async conflict(doc: CanvasDoc, key: string, mine: string | null, ref: unknown): Promise<void> {
    const remote = await withTimeout(this.storage.getWithRev(key));
    const theirs = remote?.value ?? null;
    if (theirs === mine) {
      this.settleSlot(key, mine, remote?.rev ?? 0, ref);
      return;
    }
    if (remote && this.slots.get(key)?.unclear?.includes(remote.value)) {
      // An earlier write of ours did land. The newer version goes on top of it.
      this.settleSlot(key, remote.value, remote.rev, null);
      return;
    }
    if (mine === null) {
      // Deleted here, edited there: the edit survives and comes back.
      if (remote) this.take(key, remote.value, remote.rev);
      else this.slots.delete(key);
      return;
    }
    if (key === INDEX_KEY || key.startsWith(COMMENT_PREFIX)) {
      this.mergeRecord(key, theirs, remote?.rev ?? 0);
      return;
    }
    const frameId = key.slice(FRAME_PREFIX.length);
    // Layers that came from another artboard go back there, because the version that held them here is set aside. What
    // else changed in that artboard is set aside with it.
    const layers = new Set(subtreeIds(doc.nodes, frameId));
    const sources = [...this.slots].filter(([other, slot]) => other !== key && slot.value && slot.layers && slot.ref !== this.recordOf(doc, other) && Object.keys(slot.layers).some((layer) => layers.has(layer)));
    const copies = [key, ...sources.map(([source]) => source)].map((other) => ({ other, copyKey: `${CONFLICT_PREFIX}${other}/${Date.now()}`, value: null as string | null }));
    // The person may go on editing while the copies are written. Nothing is set aside before every copy is up to date.
    for (let behind = copies; behind.length > 0; ) {
      for (const copy of behind) {
        const latest = this.valueOf(this.host.getDoc(), copy.other);
        if (latest !== null) await this.write(copy.copyKey, latest, undefined);
        copy.value = latest;
      }
      behind = copies.filter((copy) => this.valueOf(this.host.getDoc(), copy.other) !== copy.value);
    }
    const names = this.host.getDoc().nodes;
    const notices = copies.filter((copy) => copy.value !== null).map(({ other, copyKey }): ConflictNotice => {
      const id = other.slice(FRAME_PREFIX.length);
      return { frameId: id, name: names[id]?.name ?? "Artboard", copyKey };
    });
    this.take(key, theirs, remote?.rev ?? 0);
    const taken = new Set([frameId]);
    for (const [other, slot] of sources) {
      this.take(other, slot.value, slot.rev, taken);
      taken.add(other.slice(FRAME_PREFIX.length));
    }
    for (const notice of notices) this.host.onConflict(notice);
    await this.pruneCopies();
  }

  /** Page names, order and comment threads merge without loss, so they need no conflict copy. */
  private mergeRecord(key: string, remote: string | null, rev: number): void {
    const doc = this.host.getDoc();
    if (key === INDEX_KEY) {
      const theirs = remote ? parseIndex(remote) : null;
      if (theirs) {
        const pages = mergePageLists(this.index?.pages ?? [], doc.pages, theirs.pages);
        const name = this.index && doc.name !== this.index.name ? doc.name : theirs.name;
        this.index = theirs;
        this.adoptPages({ ...doc, name, pages });
      }
      this.slots.set(key, { rev, value: remote, ref: null });
      return;
    }
    const mine = doc.comments[key.slice(COMMENT_PREFIX.length)];
    const theirs = remote ? parseComment(remote) : null;
    this.slots.set(key, { rev, value: remote, ref: null });
    if (!mine || !theirs) return;
    const messages = [...theirs.messages, ...mine.messages.filter((item) => !theirs.messages.some((other) => other.id === item.id))].sort((a, b) => a.at - b.at);
    this.host.adopt({ ...doc, comments: { ...doc.comments, [mine.id]: { ...mine, resolved: mine.resolved || theirs.resolved, messages } } }, []);
  }

  private async pruneCopies(): Promise<void> {
    const copies = await withTimeout(this.storage.keys(CONFLICT_PREFIX));
    const stamp = (key: string) => Number(key.slice(key.lastIndexOf("/") + 1)) || 0;
    for (const key of copies.sort((a, b) => stamp(b) - stamp(a)).slice(COPIES_KEPT)) await this.write(key, null, undefined);
  }

  private async readNews(): Promise<void> {
    if (this.news.size === 0) return;
    for (const [key, event] of [...this.news]) {
      // Taken off the list only after it was read, so that a failed read is tried again.
      const done = await this.receive(event);
      if (done && this.news.get(key) === event) this.news.delete(key);
    }
    if (this.pending().length === 0) this.report();
    else this.schedule(this.storage.saveDelayMs);
  }

  /** Answers false while unsaved edits stand in the way. The notice is needed again if they go away without a save. */
  private async receive(event: StorageChange): Promise<boolean> {
    const { key } = event;
    const slot = this.slots.get(key);
    if (slot && this.storage.optimistic && event.op === "set" && event.rev <= slot.rev) return true;
    const remote = await withTimeout(this.storage.getWithRev(key));
    const value = remote?.value ?? null;
    if (value === (slot?.value ?? null)) {
      if (slot && remote) slot.rev = remote.rev;
      return true;
    }
    const doc = this.host.getDoc();
    const local = this.recordOf(doc, key);
    const dirty = key === INDEX_KEY ? this.indexNeedsSave(doc) : slot ? slot.ref !== local : local !== undefined;
    if (dirty && this.storage.optimistic) {
      // Unsaved edits: the pending save meets the conflict path, which keeps both versions.
      if (this.pending().includes(key)) this.schedule(0);
      return false;
    }
    if (value && key.startsWith(FRAME_PREFIX)) await this.learnPageOf(value);
    this.take(key, value, remote?.rev ?? 0);
    return true;
  }

  /** An artboard can arrive before the page list that names its page. */
  private async learnPageOf(value: string): Promise<void> {
    const pageId = parseFrame(value)?.frame.pageId;
    if (!pageId || this.host.getDoc().pages.some((page) => page.id === pageId)) return;
    const stored = await withTimeout(this.storage.getWithRev(INDEX_KEY));
    if (stored) this.mergeRecord(INDEX_KEY, stored.value, stored.rev);
  }

  /** Puts a stored value into the document and marks it as saved. `taken` names artboards that the same step has just put in. */
  private take(key: string, value: string | null, rev: number, taken: ReadonlySet<string> = new Set()): void {
    const doc = this.host.getDoc();
    if (key === INDEX_KEY) {
      const index = value ? parseIndex(value) : null;
      if (!index) return;
      this.index = index;
      this.slots.set(key, { rev, value, ref: null });
      this.adoptPages({ ...doc, name: index.name, pages: index.pages });
      return;
    }
    if (key.startsWith(COMMENT_PREFIX)) {
      const id = key.slice(COMMENT_PREFIX.length);
      const comment = value ? parseComment(value) : null;
      const { [id]: _old, ...comments } = doc.comments;
      if (comment) this.slots.set(key, { rev, value, ref: comment });
      else this.slots.delete(key);
      this.host.adopt({ ...doc, comments: comment ? { ...comments, [id]: comment } : comments }, []);
      return;
    }
    const id = key.slice(FRAME_PREFIX.length);
    const clean = new Set([...this.cleanFrames(doc), ...taken]);
    if (value === null) {
      this.slots.delete(key);
      const { doc: next, changed } = this.bringBack(doc, dropFrame(doc, id), key, clean);
      this.host.adopt(next, changed);
      return;
    }
    const record = parseFrame(value);
    if (!record || record.frame.id !== id) {
      const slot = this.slots.get(key);
      const why = "Another writer stored an artboard that cannot be read. Your version is kept on screen";
      if (slot) this.slots.set(key, { ...slot, refused: { ref: doc.frames[id], why } });
      this.host.onStatus({ state: "error", detail: why });
      return;
    }
    this.slots.set(key, { rev, value, ref: null, layers: record.nodes });
    const adopted = adoptFrame(doc, record);
    const back = this.bringBack(doc, adopted.doc, key, clean);
    const changed = [...adopted.changed, ...back.changed];
    let next = back.doc;
    next = this.inIndexOrder(next);
    this.markClean(next, id);
    // Artboards that only gave or got a layer because of this change match their stored version as well.
    for (const other of clean) if (next.frames[other]) this.markClean(next, other);
    this.host.adopt(next, [...new Set(changed)]);
  }

  /**
   * A layer on its way between artboards is stored in both for a while and shown in one: where its `moves` is higher. The
   * notices can come in another order than the writes, so after each change the other stored versions are asked again.
   */
  private bringBack(before: CanvasDoc, after: CanvasDoc, key: string, clean: ReadonlySet<string>): { doc: CanvasDoc; changed: string[] } {
    let doc = after;
    const changed: string[] = [];
    for (const [other, slot] of [...this.slots]) {
      const home = other.slice(FRAME_PREFIX.length);
      if (other === key || !slot.value || !slot.layers || !clean.has(home) || !doc.frames[home]) continue;
      const belongsHere = Object.values(slot.layers).some((stored) => {
        const shown = doc.nodes[stored.id];
        if (!shown) return before.nodes[stored.id] !== undefined;
        const lead = (stored.moves ?? 0) - (shown.moves ?? 0);
        const place = lead < 0 ? null : rootIdOf(doc, stored.id);
        return place !== null && place !== home && (lead > 0 || home < place);
      });
      const stored = belongsHere ? parseFrame(slot.value) : null;
      if (!stored) continue;
      const again = adoptFrame(doc, stored, true);
      doc = again.doc;
      changed.push(...again.changed);
      this.markClean(doc, home);
    }
    return { doc, changed };
  }

  private cleanFrames(doc: CanvasDoc): Set<string> {
    return new Set(Object.keys(doc.frames).filter((id) => this.slots.get(FRAME_PREFIX + id)?.ref === doc.frames[id]));
  }

  /**
   * Takes over a page list. An artboard whose page is gone moves to the first page until its own change arrives, and does
   * not count as changed because of that. It may still come back, so the list alone never deletes it.
   */
  private adoptPages(doc: CanvasDoc): void {
    const clean = this.cleanFrames(doc);
    const next = this.inIndexOrder(repairTree(doc));
    for (const id of clean) if (next.frames[id]) this.markClean(next, id);
    this.host.adopt(next, []);
  }

  private inIndexOrder(doc: CanvasDoc): CanvasDoc {
    if (!this.index) return doc;
    let moved = false;
    const pages = doc.pages.map((page) => {
      const order = this.index!.pages.find((item) => item.id === page.id)?.frameIds;
      if (!order) return page;
      const frameIds = [...order.filter((id) => page.frameIds.includes(id)), ...page.frameIds.filter((id) => !order.includes(id))];
      if (frameIds.every((id, i) => id === page.frameIds[i])) return page;
      moved = true;
      return { ...page, frameIds };
    });
    return moved ? { ...doc, pages } : doc;
  }
}
