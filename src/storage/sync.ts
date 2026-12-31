import { createDoc } from "../core/pages.ts";
import { repairTree } from "../core/history.ts";
import {
  COMMENT_PREFIX, composeFrames, CONFLICT_PREFIX, dropFrame, followRemote, FRAME_PREFIX, type FrameRecord, INDEX_KEY, type IndexRecord, parseComment, parseFrame, parseIndex,
  serializeComment, serializeFrame, serializeIndex,
} from "../core/records.ts";
import { subtreeIds } from "../core/tree.ts";
import { knowsMore, lostEdits, newMarks } from "../core/versions.ts";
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
  /** The record object of the document that holds no edit of this client beyond `value`. Another object means unsaved edits. */
  ref: unknown;
  /** The stored artboard. It can hold layers that the document shows in another artboard. */
  record?: FrameRecord;
  refused?: Refusal;
  /** Values whose write had no clear answer. If one turns up in the storage, it is ours. */
  unclear?: readonly string[];
}

interface Entry {
  readonly key: string;
  readonly value: string | null;
  readonly rev: number;
}
/** What the document becomes when some stored artboards are put in. Nothing has happened yet. */
interface Built {
  readonly slots: Map<string, Slot>;
  readonly doc: CanvasDoc;
  readonly changed: readonly string[];
  readonly problem: string | null;
}
/** A conflict copy that is being written. It can take several attempts, and the person can go on editing meanwhile. */
interface Copy {
  copyKey: string;
  rev: number;
  /** All values this client has sent there. One of them in the storage means that the key is ours. */
  readonly sent: (string | null)[];
}

/** Something that cannot be stored now. It is tried again as soon as one of the records it depends on has changed. */
interface Refusal {
  readonly why: string;
  readonly because: readonly (readonly [key: string, record: unknown, guests: string])[];
}

/** Where each layer is shown, and what each artboard still has to keep for another one. Made once for each question. */
interface Survey {
  readonly doc: CanvasDoc;
  readonly homes: ReadonlyMap<string, string>;
  readonly guests: ReadonlyMap<string, readonly LayerNode[]>;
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

/** The local version of an artboard for a conflict copy: what a person sees, without guests. */
const serializeOwn = (doc: CanvasDoc, key: string) => serializeFrame(doc, key.slice(FRAME_PREFIX.length));

const byteLength = (text: string) => new TextEncoder().encode(text).length;

/**
 * Keeps the document and the storage in step. All storage work runs one after another, so an echo of our own write is
 * looked at only after its revision is known.
 */
export class DocSync {
  readonly storage: CanvasStorage;
  private readonly host: SyncHost;
  private slots = new Map<string, Slot>();
  private readonly unreadable = new Map<string, string[]>();
  private index: IndexRecord | null = null;
  /** The pages and the name that hold no edit of this client beyond the stored index. */
  private indexRef: Pick<CanvasDoc, "pages" | "name"> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = 0;
  /** No save starts by itself before this time, because the budget is used up or the storage asked for a pause. */
  private notBefore = 0;
  private writes: number[] = [];
  private stopListening: () => void = () => {};
  /** The newest change of each key that still has to be looked at. */
  private readonly news = new Map<string, StorageChange>();
  private readonly copies = new Map<string, Copy>();
  private lastStamp = 0;
  /** The document as it was last looked at, and the marks of all edits made on this client. */
  private seen: CanvasDoc | null = null;
  private readonly mine = new Set<string>();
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
    const { deletedFrames = [], deletedAt = {} } = this.index ?? {};
    const records: FrameRecord[] = [];
    for (const [key, stored] of values) {
      if (!stored || !key.startsWith(FRAME_PREFIX)) continue;
      const id = key.slice(FRAME_PREFIX.length);
      // Without revisions nothing shows whether an edit has brought the artboard back since, so there it stays.
      if (this.storage.optimistic && deletedFrames.includes(id) && deletedAt[id] === stored.rev) {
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
      records.push(record);
      this.slots.set(key, { rev: stored.rev, value: stored.value, ref: null, record });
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
      this.slots.set(key, { rev: stored.rev, value: stored.value, ref: comment });
    }
    doc = this.inIndexOrder({ ...doc, comments });
    for (const id in doc.frames) this.markSaved(doc, id);
    // A damaged page list is written anew. One that is only missing is left to the client that is about to write it.
    if (storedIndex) this.slots.set(INDEX_KEY, { rev: storedIndex.rev, value: this.index ? storedIndex.value : null, ref: null });
    this.indexRef = storedIndex && !this.index ? null : doc;
    return { doc, empty: false, problems };
  }

  /** Starts listening and saving. Call it once the host holds the loaded document. */
  start(): void {
    this.started = true;
    this.seen = this.host.getDoc();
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
    if (this.stopped) return;
    const now = Date.now();
    const at = Math.max(now + delay, this.notBefore);
    if (this.timer !== undefined && this.due <= at) return;
    clearTimeout(this.timer);
    this.due = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, at - now);
  }

  private pause(delay: number): void {
    this.notBefore = Date.now() + delay;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.schedule(0);
  }

  private fail(error: unknown): void {
    const code = errorCode(error);
    this.host.onStatus({ state: "error", detail: PROBLEMS[code] ?? `Not saved (${code})` });
    this.pause(RETRY_MS);
  }

  /** The status once nothing is left to do now. What was refused stays named until it fits. */
  private report(): void {
    const survey = this.survey();
    const refused = [...this.slots.values()].filter((slot) => slot.refused && this.stillRefused(slot.refused, survey)).map((slot) => slot.refused!.why);
    this.host.onStatus(refused.length > 0 ? { state: "error", detail: [...new Set(refused)].join(". ") } : { state: "saved" });
  }

  private indexFor(doc: CanvasDoc, { guests } = this.survey(doc)): IndexRecord {
    const pages: CanvasPage[] = doc.pages.map((page) => ({ ...page, frameIds: [...page.frameIds, ...(this.unreadable.get(page.id) ?? [])] }));
    // An artboard that keeps the only stored version of a layer is not named yet, or a reload would finish its deletion.
    const deletedFrames = [...this.slots.keys()].filter((key) => key.startsWith(FRAME_PREFIX) && !guests.has(key)).map((key) => key.slice(FRAME_PREFIX.length)).filter((id) => !doc.frames[id]);
    return { name: doc.name, pages, deletedFrames, deletedAt: Object.fromEntries(deletedFrames.map((id) => [id, this.slots.get(FRAME_PREFIX + id)!.rev])) };
  }

  private indexNeedsSave(survey: Survey): boolean {
    const { doc } = survey;
    const next = this.indexFor(doc, survey);
    if (this.index && next.deletedFrames.some((id) => this.index!.deletedAt?.[id] !== next.deletedAt![id])) return true;
    if (this.indexRef?.pages === doc.pages && this.indexRef.name === doc.name) return false;
    const list = ({ name, pages }: IndexRecord) => serializeIndex({ name, pages, deletedFrames: [] });
    return !this.index || list(this.index) !== list(next);
  }

  /** Learns which edits were made here. Everything that comes from others goes through `adopt`. */
  private track(): void {
    const doc = this.host.getDoc();
    if (this.seen === doc || !this.started) return;
    for (const id in doc.nodes) if (doc.nodes[id] !== this.seen?.nodes[id]) for (const mark of newMarks(this.seen?.nodes[id], doc.nodes[id]!)) this.mine.add(mark);
    this.seen = doc;
  }
  private adopt(doc: CanvasDoc, changed: readonly string[]): void {
    this.track();
    this.host.adopt(doc, changed);
    this.seen = this.host.getDoc();
  }

  private survey(doc = this.host.getDoc()): Survey {
    this.track();
    const homes = new Map<string, string>();
    for (const id in doc.frames) for (const layer of subtreeIds(doc.nodes, id)) homes.set(layer, id);
    const guests = new Map<string, LayerNode[]>();
    for (const [key, { record }] of this.slots) {
      if (!record) continue;
      for (const layer in record.nodes) {
        const home = homes.get(layer);
        if (!home || home === record.frame.id) continue;
        // Shown in another artboard, and what is stored there lacks the layer or an edit that is shown: until that is stored too,
        // this version is needed. An edit that is not shown either went away with something that was deleted here.
        const node = record.nodes[layer]!;
        const there = this.slots.get(FRAME_PREFIX + home)?.record?.nodes[layer];
        if (!there || (knowsMore(node, there) && !knowsMore(node, doc.nodes[layer]!))) guests.set(key, [...(guests.get(key) ?? []), node]);
      }
    }
    return { doc, homes, guests };
  }

  private dependsOn(key: string, { doc, guests }: Survey): Refusal["because"][number] {
    return [key, this.recordOf(doc, key), (guests.get(key) ?? []).map((node) => node.id).join()];
  }
  private stillRefused({ because }: Refusal, survey: Survey): boolean {
    return because.every(([key, record, guests]) => {
      const now = this.dependsOn(key, survey);
      return now[1] === record && now[2] === guests;
    });
  }

  /**
   * Keys that hold an edit of this client which is not stored, in the order in which they must be written. What only looks
   * different because of a merge is not written: every other client comes to the same picture from the same records.
   */
  private pending(survey = this.survey()): string[] {
    const { doc, homes, guests } = survey;
    const open = (key: string) => {
      const refused = this.slots.get(key)?.refused;
      return !refused || !this.stillRefused(refused, survey);
    };
    const edited = new Set<string>();
    for (const id in doc.frames) {
      const slot = this.slots.get(FRAME_PREFIX + id);
      // A stored layer that the document shows nowhere was deleted here while it was stored in two artboards.
      if (slot?.ref !== doc.frames[id] || Object.keys(slot?.record?.nodes ?? {}).some((layer) => !homes.has(layer))) edited.add(id);
    }
    const deletes = [...this.slots.keys()].filter((key) => key !== INDEX_KEY && !this.recordOf(doc, key));
    // Before an artboard is written or deleted, the layers it would let go of need their new artboard stored.
    const first = new Set<string>();
    for (const key of [...deletes, ...[...edited].map((id) => FRAME_PREFIX + id)]) for (const node of guests.get(key) ?? []) first.add(homes.get(node.id)!);
    const frames = [...first, ...[...edited].filter((id) => !first.has(id))].map((id) => FRAME_PREFIX + id);
    const comments = Object.keys(doc.comments).map((id) => COMMENT_PREFIX + id).filter((key) => this.slots.get(key)?.ref !== this.recordOf(doc, key));
    return [
      ...(this.indexNeedsSave(survey) ? [INDEX_KEY] : []),
      // Deleting makes room, so it comes first. An artboard with guests waits. Once they are stored it has none.
      ...deletes.filter((key) => !guests.has(key) && open(key)),
      ...[...frames, ...comments].filter(open),
    ];
  }

  private recordOf(doc: CanvasDoc, key: string): unknown {
    if (key.startsWith(FRAME_PREFIX)) return doc.frames[key.slice(FRAME_PREFIX.length)];
    if (key.startsWith(COMMENT_PREFIX)) return doc.comments[key.slice(COMMENT_PREFIX.length)];
    return doc.pages;
  }

  private valueOf(doc: CanvasDoc, key: string, survey = this.survey(doc)): string | null {
    if (key === INDEX_KEY) return serializeIndex(this.indexFor(doc, survey));
    if (key.startsWith(FRAME_PREFIX)) return serializeFrame(doc, key.slice(FRAME_PREFIX.length), survey.guests.get(key));
    const comment = doc.comments[key.slice(COMMENT_PREFIX.length)];
    return comment ? serializeComment(comment) : null;
  }

  /** Notes that this artboard holds no edit of this client that is not stored. */
  private markSaved(doc: CanvasDoc, id: string): void {
    const slot = this.slots.get(FRAME_PREFIX + id);
    if (slot) slot.ref = doc.frames[id];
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
    let problem: unknown = null;
    for (let guard = 0; guard < 2000; guard += 1) {
      const survey = this.survey();
      const key = this.pending(survey).find((item) => !full.has(item));
      if (!key) break;
      const delay = this.waitForBudget();
      if (delay > 0) {
        this.host.onStatus({ state: "unsaved", detail: "Saving again in a moment" });
        this.pause(delay);
        return;
      }
      this.host.onStatus({ state: "saving" });
      const { doc } = survey;
      const ref = this.recordOf(doc, key);
      const value = this.valueOf(doc, key, survey);
      const slot = this.slots.get(key) ?? { rev: 0, value: null, ref: null };
      if (value !== null && byteLength(value) > this.storage.maxValueBytes) {
        this.refuse(key, survey);
        continue;
      }
      try {
        this.settleSlot(key, value, await this.write(key, value, slot.rev), ref, doc);
      } catch (error) {
        const code = errorCode(error);
        if (code === "conflict") await this.conflict(survey, key, value, ref);
        else if (code === "value_too_large") this.refuse(key, survey);
        else {
          if (value !== null) this.slots.set(key, { ...slot, unclear: [...(slot.unclear ?? []), value].slice(-4) });
          if (!FULL.has(code)) throw error;
          full.add(key);
          problem = error;
        }
      }
    }
    if (problem) this.fail(problem);
    else {
      await this.recompose();
      this.report();
    }
  }

  /** Sets `key` aside until it, or one of the other records that are in the way, changes. */
  private refuse(key: string, survey: Survey, why = this.tooLarge(survey.doc, key), others: readonly string[] = []): void {
    const slot = this.slots.get(key) ?? { rev: 0, value: null, ref: null };
    this.slots.set(key, { ...slot, refused: { why, because: [key, ...others].map((item) => this.dependsOn(item, survey)) } });
  }
  private nameOf(doc: CanvasDoc, key: string): string {
    return key.startsWith(FRAME_PREFIX) ? doc.nodes[key.slice(FRAME_PREFIX.length)]?.name ?? "An artboard" : "A comment";
  }
  private tooLarge(doc: CanvasDoc, key: string): string {
    return `"${this.nameOf(doc, key)}" ${PROBLEMS.value_too_large}`;
  }

  private settleSlot(key: string, value: string | null, rev: number, ref: unknown, doc: CanvasDoc | null): void {
    if (value === null) {
      this.slots.delete(key);
      return;
    }
    if (key === INDEX_KEY) {
      this.index = parseIndex(value);
      if (doc) this.indexRef = doc;
    }
    const record = key.startsWith(FRAME_PREFIX) ? parseFrame(value) : null;
    this.slots.set(key, { rev, value, ref, ...(record ? { record } : {}) });
  }

  /** Someone else wrote `key` first. `survey` is of the document that `mine` was made from. */
  private async conflict(survey: Survey, key: string, mine: string | null, ref: unknown): Promise<void> {
    const { doc } = survey;
    const remote = await withTimeout(this.storage.getWithRev(key));
    const theirs = remote?.value ?? null;
    if (theirs === mine) {
      this.settleSlot(key, mine, remote?.rev ?? 0, ref, doc);
      return;
    }
    if (remote && this.slots.get(key)?.unclear?.includes(remote.value)) {
      // An earlier write of ours did land. The newer version goes on top of it.
      this.settleSlot(key, remote.value, remote.rev, null, null);
      return;
    }
    if (mine === null) {
      // Deleted here, edited there: the edit survives and comes back.
      if (!remote) this.slots.delete(key);
      else if (key.startsWith(FRAME_PREFIX)) this.waitFor(key, await this.replace([{ key, value: remote.value, rev: remote.rev }]));
      else this.take(key, remote.value, remote.rev);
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
    const sources = [...this.slots].filter(([other, slot]) => other !== key && slot.record && slot.ref !== this.recordOf(doc, other) && Object.keys(slot.record.nodes).some((layer) => layers.has(layer))).map(([other]) => other);
    const entries = [{ key, value: theirs, rev: remote?.rev ?? 0 }, ...sources.map((other) => ({ key: other, value: this.slots.get(other)!.value, rev: this.slots.get(other)!.rev }))];
    this.waitFor(key, await this.replace(entries, [key, ...sources], theirs), sources);
  }

  /** Leaves a conflict open while artboards are too large for the copy that would settle it. */
  private waitFor(key: string, large: readonly string[], sources: readonly string[] = []): void {
    if (large.length === 0) return;
    const now = this.survey();
    const name = now.doc.frames[key.slice(FRAME_PREFIX.length)] ? `"${this.nameOf(now.doc, key)}"` : "An artboard you deleted";
    const why = `${name} was also changed somewhere else. To keep both versions, ${large.map((item) => `"${this.nameOf(now.doc, item)}"`).join(" and ")} must become smaller first`;
    this.refuse(key, now, why, [...new Set([...sources, ...large])].filter((item) => item !== key));
  }

  /**
   * Puts stored artboards into the document. Before that it writes conflict copies: of the artboards in `aside`, and of every
   * artboard that shows an edit made here which the new picture was made without. So whoever has made an edit keeps it.
   * `theirs` is the stored value of a conflict, kept as well if the new picture shows something else in its place.
   *
   * Answers the artboards that are too large for a copy. Then nothing was replaced. `allowed` is asked right before replacing,
   * because the copies take time.
   */
  private async replace(entries: readonly Entry[], aside: readonly string[] = [], theirs: string | null = null, allowed: () => boolean = () => true): Promise<string[]> {
    const theirFrame = theirs ? parseFrame(theirs) : null;
    for (;;) {
      const { doc, homes } = this.survey();
      const built = this.build(entries);
      const lost = (node: LayerNode, whose?: (mark: string) => boolean) => built.doc.nodes[node.id] !== undefined && lostEdits(node, built.doc.nodes[node.id]!, whose).length > 0;
      const atRisk = Object.values(doc.nodes).filter((node) => lost(node, (mark) => this.mine.has(mark))).map((node) => FRAME_PREFIX + homes.get(node.id)!);
      const wanted = new Map([...new Set([...aside, ...atRisk])].map((key) => [key, serializeOwn(doc, key)] as const));
      const large = [...wanted].filter(([, value]) => value !== null && byteLength(value) > this.storage.maxValueBytes).map(([key]) => key);
      if (large.length > 0) return large;
      const hidden = theirFrame !== null && Object.values(theirFrame.nodes).some((node) => lost(node));
      if (hidden) wanted.set(`${entries[0]!.key}#theirs`, theirs);
      const behind = [...wanted].filter(([id, value]) => value !== null && this.copies.get(id)?.sent.at(-1) !== value);
      if (behind.length === 0) {
        if (!allowed()) return [];
        this.apply(built);
        const notices = [...wanted].filter(([id, value]) => value !== null && !id.endsWith("#theirs")).map(([key]): ConflictNotice => ({ frameId: key.slice(FRAME_PREFIX.length), name: this.nameOf(doc, key), copyKey: this.copies.get(key)!.copyKey }));
        for (const id of wanted.keys()) this.copies.delete(id);
        for (const notice of notices) this.host.onConflict(notice);
        if (wanted.size > 0) await this.pruneCopies();
        return [];
      }
      for (const [id, value] of behind) {
        try {
          await this.writeCopy(id, value!);
        } catch (error) {
          if (errorCode(error) !== "value_too_large") throw error;
          return [id.replace("#theirs", "")];
        }
      }
    }
  }

  /** Two copies can come from the same millisecond, on this client or on two. Neither may replace the other. */
  private async writeCopy(id: string, value: string): Promise<void> {
    const fresh = () => {
      this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
      return `${CONFLICT_PREFIX}${id.replace("#theirs", "")}/${this.lastStamp}`;
    };
    const copy = this.copies.get(id) ?? { copyKey: fresh(), rev: 0, sent: [] };
    this.copies.set(id, copy);
    for (;;) {
      const before = copy.sent.slice();
      // Noted before the answer, because it can get lost. The last place says what is certain to be there.
      copy.sent.splice(0, copy.sent.length, ...before, value, null);
      try {
        copy.rev = await this.write(copy.copyKey, value, copy.rev);
        copy.sent.push(value);
        return;
      } catch (error) {
        if (errorCode(error) !== "conflict") throw error;
        const there = await withTimeout(this.storage.getWithRev(copy.copyKey));
        if (there && before.includes(there.value)) copy.rev = there.rev;
        else Object.assign(copy, { copyKey: fresh(), rev: 0 });
      }
    }
  }

  /** Page names, order and comment threads merge without loss, so they need no conflict copy. */
  private mergeRecord(key: string, remote: string | null, rev: number): void {
    const doc = this.host.getDoc();
    if (key === INDEX_KEY) {
      const theirs = remote ? parseIndex(remote) : null;
      if (theirs) {
        const edited = this.indexNeedsSave(this.survey(doc));
        const pages = edited ? mergePageLists(this.index?.pages ?? [], doc.pages, theirs.pages) : theirs.pages;
        const name = edited && this.index && doc.name !== this.index.name ? doc.name : theirs.name;
        this.index = theirs;
        this.adoptPages({ ...doc, name, pages }, !edited);
      }
      this.slots.set(key, { rev, value: remote, ref: null });
      return;
    }
    const mine = doc.comments[key.slice(COMMENT_PREFIX.length)];
    const theirs = remote ? parseComment(remote) : null;
    this.slots.set(key, { rev, value: remote, ref: null });
    if (!mine || !theirs) return;
    const messages = [...theirs.messages, ...mine.messages.filter((item) => !theirs.messages.some((other) => other.id === item.id))].sort((a, b) => a.at - b.at);
    this.adopt({ ...doc, comments: { ...doc.comments, [mine.id]: { ...mine, resolved: mine.resolved || theirs.resolved, messages } } }, []);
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
    const dirty = key === INDEX_KEY ? this.indexNeedsSave(this.survey(doc)) : slot ? slot.ref !== local : local !== undefined;
    if (dirty && this.storage.optimistic) {
      // Unsaved edits: the pending save meets the conflict path, which keeps both versions.
      if (this.pending().includes(key)) this.schedule(0);
      return false;
    }
    if (!value || !key.startsWith(FRAME_PREFIX)) {
      this.take(key, value, remote?.rev ?? 0);
      return true;
    }
    await this.learnPageOf(value);
    // This artboard has no local edits, but another one can show an edit of a layer that it changes.
    let replaced = false;
    const large = await this.replace([{ key, value, rev: remote!.rev }], [], null, () => {
      const { frames } = this.host.getDoc();
      const id = key.slice(FRAME_PREFIX.length);
      // Copies take time. If the person has edited this artboard meanwhile, its own conflict comes first.
      replaced = !frames[id] || this.slots.get(key)?.ref === frames[id];
      return replaced;
    });
    for (const item of large) this.refuse(item, this.survey());
    return replaced;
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
      this.adoptPages({ ...doc, name: index.name, pages: index.pages }, true);
      return;
    }
    if (key.startsWith(COMMENT_PREFIX)) {
      const id = key.slice(COMMENT_PREFIX.length);
      const comment = value ? parseComment(value) : null;
      const { [id]: _old, ...comments } = doc.comments;
      if (comment) this.slots.set(key, { rev, value, ref: comment });
      else this.slots.delete(key);
      this.adopt({ ...doc, comments: comment ? { ...comments, [id]: comment } : comments }, []);
      return;
    }
    this.apply(this.build([{ key, value, rev }]));
  }

  /** The document with these stored artboards in it, and every other artboard without local edits built anew from what is stored. */
  private build(entries: readonly Entry[]): Built {
    const before = this.host.getDoc();
    const slots = new Map<string, Slot>([...this.slots].map(([key, slot]) => [key, { ...slot }]));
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
        if (slot) slot.refused = { why: problem, because: [this.dependsOn(key, this.survey())] };
        continue;
      }
      slots.set(key, { rev, value, ref: doc.frames[id] ?? null, record });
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
    const followed = followRemote(before, this.inIndexOrder(next));
    for (const { frame } of records) {
      // Something that was edited here can be carried here with its parent. Nobody has stored that yet, so this artboard has to be saved.
      slots.get(FRAME_PREFIX + frame.id)!.ref = mixed.has(frame.id) ? null : followed.doc.frames[frame.id];
    }
    return { slots, doc: followed.doc, changed: followed.changed, problem };
  }

  private apply({ slots, doc, changed, problem }: Built): void {
    if (this.indexRef?.pages === this.host.getDoc().pages) this.indexRef = doc;
    this.slots = slots;
    this.adopt(doc, changed);
    if (problem) this.host.onStatus({ state: "error", detail: problem });
  }

  /**
   * Once everything is stored, the document is what the stored records say. Where a layer is stored in two artboards, a
   * series of merges can have led to a slightly different picture than reading all records at once.
   */
  private async recompose(): Promise<void> {
    const { doc, homes } = this.survey();
    const doubled = [...this.slots.values()].some(({ ref, record }) => record && ref === doc.frames[record.frame.id] && Object.keys(record.nodes).some((layer) => homes.get(layer) !== record.frame.id));
    if (!doubled || this.pending().length > 0) return;
    const { doc: next } = this.build([]);
    if (Object.keys(next.nodes).length !== Object.keys(doc.nodes).length || Object.keys(next.nodes).some((id) => next.nodes[id] !== doc.nodes[id])) await this.replace([]);
  }

  private cleanFrames(doc: CanvasDoc): string[] {
    return Object.keys(doc.frames).filter((id) => this.slots.get(FRAME_PREFIX + id)?.ref === doc.frames[id]);
  }

  /**
   * Takes over a page list. An artboard whose page is gone moves to the first page until its own change arrives, and does
   * not count as changed because of that. It may still come back, so the list alone never deletes it. `asStored` says that
   * the list holds no edit of this client.
   */
  private adoptPages(doc: CanvasDoc, asStored: boolean): void {
    const clean = this.cleanFrames(doc);
    const next = this.inIndexOrder(repairTree(doc));
    for (const id of clean) this.markSaved(next, id);
    if (asStored) this.indexRef = next;
    this.adopt(next, []);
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
