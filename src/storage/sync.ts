import { createDoc } from "../core/pages.ts";
import { repairTree } from "../core/history.ts";
import {
  adoptFrame, COMMENT_PREFIX, CONFLICT_PREFIX, dropFrame, FRAME_PREFIX, INDEX_KEY, type IndexRecord, parseComment, parseFrame, parseIndex,
  serializeComment, serializeFrame, serializeIndex,
} from "../core/records.ts";
import { subtreeIds } from "../core/tree.ts";
import type { CanvasComment, CanvasDoc, CanvasPage } from "../core/types.ts";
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
  layers?: ReadonlySet<string>;
  /** A record the host will not take at all. Tried again only after it changes. */
  refused?: unknown;
}

const PROBLEMS: Readonly<Record<string, string>> = {
  value_too_large: "is too large to save. Remove or shrink an image",
  quota_exceeded: "Storage is full. Delete artboards you no longer need",
  disk_space_low: "The disk is almost full",
  rate_limited: "Saving again in a moment",
  storage_timeout: "Storage does not answer. Trying again",
};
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
  private started = false;
  private stopped = false;

  constructor(storage: CanvasStorage, host: SyncHost) {
    this.storage = storage;
    this.host = host;
  }

  /** Reads everything. Throws when the storage cannot be read, and then nothing may be written either. */
  async load(): Promise<LoadResult> {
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
      this.slots.set(key, { rev: stored.rev, value: stored.value, ref: null });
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
    for (const id in doc.frames) this.markFrame(doc, id);
    if (storedIndex) this.slots.set(INDEX_KEY, { rev: storedIndex.rev, value: this.index ? storedIndex.value : null, ref: null });
    return { doc, empty: false, problems };
  }

  /** Starts listening and saving. Call it once the host holds the loaded document. */
  start(): void {
    this.started = true;
    this.stopListening = this.storage.onChange((event) => {
      if (event.key.startsWith("canvas/")) this.enqueue(() => this.receive(event));
    });
    if (this.pending().length === 0) this.host.onStatus({ state: "saved" });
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
    return this.enqueue(() => this.save());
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
    const keys: string[] = this.indexNeedsSave(doc) ? [INDEX_KEY] : [];
    const frames = Object.keys(doc.frames).filter((id) => {
      const slot = this.slots.get(FRAME_PREFIX + id);
      return slot?.ref !== doc.frames[id] && slot?.refused !== doc.frames[id];
    });
    // A layer that moved to another artboard is written there first, so that it is never missing from both.
    const gains = (id: string) => frames.some((other) => {
      const layers = other !== id && this.slots.get(FRAME_PREFIX + other)?.layers;
      return layers && subtreeIds(doc.nodes, id).some((layer) => layers.has(layer));
    });
    frames.sort((a, b) => Number(gains(b)) - Number(gains(a)));
    keys.push(...frames.map((id) => FRAME_PREFIX + id));
    for (const id in doc.comments) {
      const slot = this.slots.get(COMMENT_PREFIX + id);
      if (slot?.ref !== doc.comments[id] && slot?.refused !== doc.comments[id]) keys.push(COMMENT_PREFIX + id);
    }
    for (const key of this.slots.keys()) if (key !== INDEX_KEY && !this.recordOf(doc, key)) keys.push(key);
    return keys;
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

  private markFrame(doc: CanvasDoc, id: string): void {
    const slot = this.slots.get(FRAME_PREFIX + id);
    if (slot) this.slots.set(FRAME_PREFIX + id, { ...slot, ref: doc.frames[id], layers: new Set(subtreeIds(doc.nodes, id)) });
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
    const refused: string[] = [];
    for (let guard = 0; guard < 500; guard += 1) {
      const key = this.pending()[0];
      if (!key) break;
      const delay = this.waitForBudget();
      if (delay > 0) {
        this.host.onStatus({ state: "unsaved", detail: "Saving again in a moment" });
        this.schedule(delay);
        return;
      }
      this.host.onStatus({ state: "saving" });
      const doc = this.host.getDoc();
      const value = this.valueOf(doc, key);
      const ref = this.recordOf(doc, key);
      const slot = this.slots.get(key) ?? { rev: 0, value: null, ref: null };
      const name = key.startsWith(FRAME_PREFIX) ? doc.nodes[key.slice(FRAME_PREFIX.length)]?.name ?? "An artboard" : "A comment";
      if (value !== null && byteLength(value) > this.storage.maxValueBytes) {
        this.slots.set(key, { ...slot, refused: ref });
        refused.push(`"${name}" ${PROBLEMS.value_too_large}`);
        continue;
      }
      try {
        const rev = await this.write(key, value, slot.rev);
        this.settleSlot(doc, key, value, rev, ref);
      } catch (error) {
        const code = errorCode(error);
        if (code === "conflict") await this.conflict(key, value, ref);
        else if (code === "value_too_large") {
          this.slots.set(key, { ...slot, refused: ref });
          refused.push(`"${name}" ${PROBLEMS.value_too_large}`);
        } else throw error;
      }
    }
    if (refused.length > 0) this.host.onStatus({ state: "error", detail: refused.join(". ") });
    else if (![...this.slots.values()].some((slot) => slot.refused)) this.host.onStatus({ state: "saved" });
  }

  private settleSlot(doc: CanvasDoc, key: string, value: string | null, rev: number, ref: unknown): void {
    if (value === null) {
      this.slots.delete(key);
      return;
    }
    this.slots.set(key, { rev, value, ref });
    if (key === INDEX_KEY) this.index = parseIndex(value);
    else if (key.startsWith(FRAME_PREFIX)) this.markFrame(doc, key.slice(FRAME_PREFIX.length));
  }

  /** Someone else wrote `key` first. */
  private async conflict(key: string, mine: string | null, ref: unknown): Promise<void> {
    const remote = await withTimeout(this.storage.getWithRev(key));
    if ((remote?.value ?? null) === mine) {
      this.settleSlot(this.host.getDoc(), key, mine, remote?.rev ?? 0, ref);
      return;
    }
    if (mine === null) {
      // Deleted here, edited there: the edit survives and comes back.
      if (remote) this.take(key, remote.value, remote.rev);
      else this.slots.delete(key);
      return;
    }
    if (key === INDEX_KEY || key.startsWith(COMMENT_PREFIX)) {
      this.mergeRecord(key, remote?.value ?? null, remote?.rev ?? 0);
      return;
    }
    const frameId = key.slice(FRAME_PREFIX.length);
    const name = this.host.getDoc().nodes[frameId]?.name ?? "Artboard";
    const copyKey = `${CONFLICT_PREFIX}${key}/${Date.now()}`;
    // Layers that came from another artboard go back there, because the version that held them here is set aside.
    const layers = new Set(subtreeIds(this.host.getDoc().nodes, frameId));
    const sources = [...this.slots].filter(([other, slot]) => other !== key && slot.layers && slot.ref !== this.recordOf(this.host.getDoc(), other) && [...slot.layers].some((layer) => layers.has(layer)));
    for (const [other] of sources) {
      const value = this.valueOf(this.host.getDoc(), other);
      if (value) await this.write(`${CONFLICT_PREFIX}${other}/${Date.now()}`, value, undefined);
    }
    let copied = "";
    for (let latest = mine; latest !== copied; latest = this.valueOf(this.host.getDoc(), key) ?? copied) {
      await this.write(copyKey, latest, undefined);
      copied = latest;
    }
    this.take(key, remote?.value ?? null, remote?.rev ?? 0);
    for (const [other, slot] of sources) this.take(other, slot.value, slot.rev);
    this.host.onConflict({ frameId, name, copyKey });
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
        this.host.adopt(this.inIndexOrder(repairTree({ ...doc, name, pages })), []);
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

  private async receive(event: StorageChange): Promise<void> {
    const { key } = event;
    const slot = this.slots.get(key);
    if (slot && this.storage.optimistic && event.op === "set" && event.rev <= slot.rev) return;
    const remote = await withTimeout(this.storage.getWithRev(key));
    const value = remote?.value ?? null;
    if (value === (slot?.value ?? null)) {
      if (slot && remote) slot.rev = remote.rev;
      return;
    }
    const doc = this.host.getDoc();
    const local = this.recordOf(doc, key);
    const dirty = key === INDEX_KEY ? this.indexNeedsSave(doc) : slot ? slot.ref !== local : local !== undefined;
    if (dirty && this.storage.optimistic) {
      // Unsaved edits: the pending save meets the conflict path, which keeps both versions.
      this.schedule(0);
      return;
    }
    if (value && key.startsWith(FRAME_PREFIX)) await this.learnPageOf(value);
    this.take(key, value, remote?.rev ?? 0);
  }

  /** An artboard can arrive before the page list that names its page. */
  private async learnPageOf(value: string): Promise<void> {
    const pageId = parseFrame(value)?.frame.pageId;
    if (!pageId || this.host.getDoc().pages.some((page) => page.id === pageId)) return;
    const stored = await withTimeout(this.storage.getWithRev(INDEX_KEY));
    if (stored) this.mergeRecord(INDEX_KEY, stored.value, stored.rev);
  }

  /** Puts a stored value into the document and marks it as saved. */
  private take(key: string, value: string | null, rev: number): void {
    const doc = this.host.getDoc();
    if (key === INDEX_KEY) {
      const index = value ? parseIndex(value) : null;
      if (!index) return;
      this.index = index;
      this.slots.set(key, { rev, value, ref: null });
      this.host.adopt(this.inIndexOrder(repairTree({ ...doc, name: index.name, pages: index.pages })), []);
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
    if (value === null) {
      this.slots.delete(key);
      this.host.adopt(dropFrame(doc, id), []);
      return;
    }
    const record = parseFrame(value);
    if (!record || record.frame.id !== id) {
      const slot = this.slots.get(key);
      if (slot) this.slots.set(key, { ...slot, refused: doc.frames[id] });
      this.host.onStatus({ state: "error", detail: "Another writer stored an artboard that cannot be read. Your version is kept on screen" });
      return;
    }
    const { doc: adopted, changed } = adoptFrame(doc, record);
    const next = this.inIndexOrder(adopted);
    this.slots.set(key, { rev, value, ref: null });
    this.markFrame(next, id);
    this.host.adopt(next, changed);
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
