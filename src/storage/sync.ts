import {
  type Built, composeUpdate, type Entry, inIndexOrder, nodeTokens, readDocument, type Refusal, retainTokens,
  type Slot, type Survey, surveyOf, tokenConflict,
} from "./syncRecords.ts";
import { diffDocs, repairTree } from "../core/history.ts";
import {
  COMMENT_PREFIX, FRAME_PREFIX, INDEX_KEY, type IndexRecord, mergePageLists, mergeTokens, parseComment, parseFrame, parseIndex,
  serializeComment, serializeFrame, serializeIndex,
} from "../core/records.ts";
import { MAX_TOKENS } from "../core/tokens.ts";
import { rootIdOf, shallowEqual, subtreeIds } from "../core/tree.ts";
import { createAuthor, lostEdits } from "../core/versions.ts";
import type { CanvasDoc, CanvasPage, LayerNode } from "../core/types.ts";
import { ConflictCopies, THEIRS, withTimeout } from "./conflictCopies.ts";
import { completeRestore } from "./restore.ts";
import { type RestoreConflictResult, sameLook } from "./conflicts.ts";
import { ANSWER_MS, ATTEMPTS, type Call, type Change, REFUSALS, Rejected, SENDS, StoreError } from "./transaction.ts";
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
  readonly copyRev?: number;
}
export interface SyncHost {
  getDoc(): CanvasDoc;
  /** Takes over a document that another writer changed. `changed` names the layers to point out. */
  adopt(doc: CanvasDoc, changed: readonly string[]): void;
  onStatus(status: SaveStatus): void;
  onConflict(notice: ConflictNotice): void;
}
export type LoadResult = Awaited<ReturnType<typeof readDocument>>["result"];

const PROBLEMS: Readonly<Record<string, string>> = {
  value_too_large: "is too large to save. Remove or shrink an image",
  quota_exceeded: "Storage is full. Delete artboards you no longer need",
  disk_space_low: "The disk is almost full",
  rate_limited: "Saving again in a moment",
  storage_timeout: "Storage does not answer. Trying again",
};
const FULL = new Set(["quota_exceeded", "disk_space_low"]);
const RETRY_MS = 5_000;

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
  private unreadable = new Map<string, string[]>();
  private index: IndexRecord | null = null;
  /** The index fields that hold no edit of this client beyond the stored index. */
  private indexRef: Pick<CanvasDoc, "pages" | "name" | "tokens"> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = 0;
  /** No save starts by itself before this time, because the budget is used up or the storage asked for a pause. */
  private notBefore = 0;
  private writes: number[] = [];
  private stopListening: () => void = () => {};
  /** The newest change of each key that still has to be looked at. */
  private readonly news = new Map<string, StorageChange>();
  private readonly copies: ConflictCopies;
  private readonly drafts = new WeakMap<object, ConflictCopies>();
  private readonly author = createAuthor();
  /** Agents in this window edit under a name of their own, so that their edits never pass for the person's. */
  private readonly agent = createAuthor();
  private started = false;
  private stopped = false;
  /** False while a change for a caller is written. Its page list must not promise a deletion that may still be refused. */
  private announcesDeletes = true;

  constructor(storage: CanvasStorage, host: SyncHost) {
    this.storage = storage;
    this.host = host;
    this.copies = new ConflictCopies(storage, (key, value, rev) => this.write(key, value, rev));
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
    const loaded = await readDocument(this.storage);
    this.slots = loaded.slots;
    this.unreadable = loaded.unreadable;
    this.index = loaded.index;
    this.indexRef = loaded.indexRef;
    return loaded.result;
  }

  /** Starts listening and saving. Call it once the host holds the loaded document. */
  start(): void {
    this.started = true;
    this.host.adopt({ ...this.host.getDoc(), author: this.author }, []);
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
    if (!this.started || this.stopped) return;
    if (this.pending().length === 0) {
      // Undo can clear the last local edit that stood in the way of a remote index.
      if (this.slots.get(INDEX_KEY)?.refused) this.schedule(0);
      return;
    }
    this.host.onStatus({ state: "unsaved" });
    this.schedule(this.saveDelay());
  }

  /** Steady work on many artboards is spread over the minute. Else the budget runs out, and then nothing is stored for long. */
  private saveDelay(): number {
    const { saveDelayMs, writesPerMinute } = this.storage;
    if (this.waitForBudget() > 0 || this.writes.length <= writesPerMinute / 4) return saveDelayMs;
    const perWrite = (this.writes[0]! + 60_000 - Date.now()) / (writesPerMinute - this.writes.length);
    return Math.max(saveDelayMs, this.pending().length * Math.max(60_000 / writesPerMinute, perWrite));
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

  async saveDraft(doc: CanvasDoc, nodeId: string, ticket: object): Promise<void> {
    const frameId = rootIdOf(doc, nodeId);
    const value = frameId && serializeFrame(doc, frameId);
    if (!frameId || !value) throw new Error("Missing artboard");
    const key = FRAME_PREFIX + frameId;
    const work = this.chain.then(async () => {
      if (this.stopped || !this.started) throw new Error("Storage is closed");
      if (byteLength(value) > this.storage.maxValueBytes) throw new Error("The artboard is too large");
      if (this.waitForBudget() > 0) throw new Error("Write limit reached. Try again in a minute");
      const drafts = this.drafts.get(ticket) ?? new ConflictCopies(this.storage, (copy, data, rev) => this.write(copy, data, rev));
      this.drafts.set(ticket, drafts);
      await drafts.write(key, value);
      this.host.onConflict({ copyKey: drafts.keyOf(key), copyRev: drafts.revOf(key), frameId, name: this.nameOf(doc, key) });
      await drafts.prune().catch((error) => this.fail(error));
    });
    // The caller retains and reports failed drafts. Later saves must not inherit the rejection.
    this.chain = work.catch(() => undefined);
    return work;
  }

  async finishRestore(result: RestoreConflictResult): Promise<void> {
    await this.flush();
    const { frameId } = result;
    const slot = this.slots.get(FRAME_PREFIX + frameId);
    if (this.stopped || !slot?.record || slot.ref !== this.host.getDoc().frames[frameId]
      || !this.index?.pages.some((page) => page.frameIds.includes(frameId))) {
      throw new Error("The restored artboard could not be saved. Try again");
    }
    const cleanup = this.chain.then(() => completeRestore(this.storage, result, () => this.host.getDoc()));
    this.chain = cleanup.catch((error) => this.fail(error));
    return cleanup;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (!this.stopped) await work();
    }).catch((error) => this.fail(error));
    return this.chain;
  }

  /**
   * Runs a change for a caller who waits for the outcome, and answers once it is stored. `prepare` gets the newest document,
   * and runs again on a newer one when someone else stores first. Nothing is shown before it is stored, so nothing ever has
   * to be taken back from the screen. Rejects with what `prepare` throws, or with a StoreError.
   */
  transact<T>(prepare: (doc: CanvasDoc) => Promise<Change<T>>): Promise<T> {
    const call: Call = { open: true, sent: false };
    const work = this.chain.then(() => this.attempt(prepare, call));
    this.chain = work.then(() => this.rest(), (error) => this.rest(error));
    return new Promise((resolve, reject) => {
      // Counted from the call, because the work before it can be what takes so long.
      const late = setTimeout(() => {
        call.open = false;
        reject(new StoreError(call.sent ? "unconfirmed" : "busy"));
      }, ANSWER_MS);
      work.then(resolve, (error) => {
        if (error instanceof Rejected) reject(error.reason);
        else reject(error instanceof StoreError ? error : new StoreError(call.sent ? "unconfirmed" : "refused", errorCode(error)));
      }).finally(() => clearTimeout(late));
    });
  }

  /** The document without the edits that are not stored yet. */
  storedDoc(): CanvasDoc {
    const doc = this.host.getDoc();
    const nodes = { ...doc.nodes };
    const frames = { ...doc.frames };
    const comments = { ...doc.comments };
    const unsaved = Object.keys(doc.frames).filter((id) => this.slots.get(FRAME_PREFIX + id)?.ref !== doc.frames[id]);
    for (const id of unsaved) {
      for (const layer of subtreeIds(doc.nodes, id)) delete nodes[layer];
      delete frames[id];
    }
    for (const [key, { record, value }] of this.slots) {
      if (record && !frames[record.frame.id]) {
        frames[record.frame.id] = record.frame;
        for (const layer in record.nodes) nodes[layer] ??= record.nodes[layer]!;
      }
      const comment = key.startsWith(COMMENT_PREFIX) && value ? parseComment(value) : null;
      if (comment) comments[comment.id] = comment;
    }
    return { ...doc, nodes, frames, comments };
  }

  private async attempt<T>(prepare: (doc: CanvasDoc) => Promise<Change<T>>, call: Call): Promise<T> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      if (this.stopped || !this.started) throw new StoreError("busy");
      await this.readNews();
      if (this.pending().length > 0) {
        await this.save();
        await this.readNews();
      }
      // Nobody waits any more, and the caller has heard that nothing was applied.
      if (!call.open) throw new StoreError("busy");
      const base = this.host.getDoc();
      const ready = { ...base, author: this.agent };
      const change = await prepare(ready).catch((error) => Promise.reject(new Rejected(error)));
      if (change.doc === ready) return change.value;
      const newer = await this.storeAll(base, change, call);
      if (!newer) return change.value;
      this.news.set(newer.key, newer);
    }
    throw new StoreError("contended");
  }

  /** Brings the status and the timer in step after a change for a caller. */
  private rest(error?: unknown): void {
    if (this.stopped) return;
    const known = error === undefined || error instanceof Rejected || (error instanceof StoreError && error.problem !== "unconfirmed");
    if (!known) {
      this.fail(error instanceof StoreError ? new Error("storage_timeout") : error);
      return;
    }
    if (this.news.size > 0) void this.enqueue(() => this.readNews());
    if (this.pending().length > 0) this.noteChange();
    else this.report();
  }

  /**
   * Writes everything `change` needs and then shows it. Answers with the newer record if someone else was faster. Then, and
   * when it throws, nothing of the change is left in the storage, except where the StoreError says so.
   */
  private async storeAll<T>(base: CanvasDoc, change: Change<T>, call: Call): Promise<StorageChange | null> {
    const before = { slots: this.slots, index: this.index, indexRef: this.indexRef };
    /** The keys written so far, and whether the value there is certainly ours. */
    const written = new Map<string, boolean>();
    const restore = (unknown: Iterable<string>) => {
      this.announcesDeletes = true;
      this.slots = before.slots;
      this.index = before.index;
      this.indexRef = before.indexRef;
      for (const key of unknown) this.news.set(key, { key, rev: (this.slots.get(key)?.rev ?? 0) + 1, op: "set", source: "unclear" });
    };
    this.slots = new Map(before.slots);
    this.announcesDeletes = false;
    let obstacle: StorageChange | Error | null;
    const progress = { next: change.doc, written };
    try {
      obstacle = await this.writeAll(base, change, call, progress);
    } catch (error) {
      restore(written.keys());
      throw error;
    }
    if (obstacle) {
      const stuck: string[] = [];
      for (const [key, ours] of [...written].reverse()) {
        const old = before.slots.get(key);
        // A layer that came from another artboard stays. Someone who has seen it here may have let go of it there.
        const put = ours && !this.movedIn(base, progress.next, key) ? await this.put(key, old?.value ?? null, this.slots.get(key)?.rev ?? 0).catch(() => null) : null;
        if (!put || "newer" in put) stuck.push(key);
        else if (old) before.slots.set(key, { ...old, rev: put.rev });
        else before.slots.delete(key);
      }
      restore(stuck);
      // A page list that names an artboard too many or too few does no harm, because the artboards decide.
      const left = stuck.filter((key) => key !== INDEX_KEY);
      if (left.length > 0) throw new StoreError("partly", undefined, left);
      call.sent = false;
      if (obstacle instanceof Error) throw obstacle;
      return obstacle;
    }
    this.announcesDeletes = true;
    const now = this.host.getDoc();
    if (now === base && progress.next === change.doc) {
      change.publish({ ...change.doc, author: base.author }, diffDocs(base, change.doc, change.label));
      return null;
    }
    // The person went on editing meanwhile, or others did in one of the artboards. What is stored joins the document on
    // screen as if another window had written it.
    const entries = [...written.keys()].map((key): Entry => ({ key, value: this.slots.get(key)?.value ?? null, rev: this.slots.get(key)?.rev ?? 0 }));
    restore([]);
    const joined = await this.absorb(entries);
    change.publish(null, joined && progress.next === change.doc ? diffDocs(now, this.host.getDoc(), change.label) : diffDocs(base, change.doc, change.label));
    return null;
  }

  /** Whether `next` shows a layer in this artboard that `base` shows in another one. */
  private movedIn(base: CanvasDoc, next: CanvasDoc, key: string): boolean {
    const frameId = key.slice(FRAME_PREFIX.length);
    return key.startsWith(FRAME_PREFIX) && subtreeIds(next.nodes, frameId).some((layer) => base.nodes[layer] && rootIdOf(base, layer) !== frameId);
  }

  /** Answers null once all of `change` is stored and still fits, or with what stands in its way. Throws when nobody knows. */
  private async writeAll<T>(base: CanvasDoc, change: Change<T>, call: Call, progress: { next: CanvasDoc; readonly written: Map<string, boolean> }): Promise<StorageChange | Error | null> {
    const { written } = progress;
    // What the storage has not taken from the person yet is not part of this change.
    const others = new Set(this.pending(surveyOf(base, this.slots)).filter((key) => this.recordOf(base, key) === this.recordOf(change.doc, key)));
    const open = (survey: Survey) => this.pending(survey).filter((item) => !others.has(item));
    // Several keys cannot be written at once. Looking at all of them first leaves only a moment for someone to come in between.
    const keys = open(surveyOf(change.doc, this.slots));
    if (keys.length > 1) {
      const newer = await this.newest(keys);
      if (newer) return newer;
    }
    for (let guard = 0; guard < 2000; guard += 1) {
      const { next } = progress;
      const survey = surveyOf(next, this.slots);
      // New content first and deletions last. If the window closes halfway, something is there twice, and nothing is gone.
      const rank = (item: string) => (item === INDEX_KEY ? 1 : this.recordOf(next, item) ? 0 : 2);
      const [key] = open(survey).sort((a, b) => rank(a) - rank(b));
      if (!key) break;
      if (written.size === 0 && !call.open) return new StoreError("busy");
      if (written.size === 0 && this.waitForBudget() > 0) return new StoreError("busy", "rate_limited");
      if (key === INDEX_KEY && Object.keys(this.indexFor(next, survey).tokens ?? {}).length > MAX_TOKENS) return new StoreError("refused", "value_too_large");
      const value = this.valueOf(next, key, survey);
      if (value !== null && byteLength(value) > this.storage.maxValueBytes) return new StoreError("refused", "value_too_large");
      this.host.onStatus({ state: "saving" });
      call.sent = true;
      let put: Awaited<ReturnType<DocSync["put"]>>;
      try {
        put = await this.put(key, value, this.slots.get(key)?.rev ?? 0);
      } catch (error) {
        if (error instanceof StoreError && error.problem === "refused") return error;
        written.set(key, false);
        throw error;
      }
      if ("newer" in put) {
        // Before the first write the operations simply run again. Later the rest of the change goes on top of the newer
        // version, if that holds nothing the caller should have known.
        const entry = written.size > 0 && !change.fixed.includes(key.slice(FRAME_PREFIX.length)) ? await this.joinNewer(next, key) : null;
        if (!entry) return put.newer;
        progress.next = entry;
        continue;
      }
      written.set(key, put.ours && written.get(key) !== false);
      this.settleSlot(key, value, put.rev, this.recordOf(next, key), next);
    }
    if (!this.isStored(base, progress.next)) return new StoreError("refused", "not_complete");
    const newer = await this.findNewer(change, written);
    if (newer) return newer;
    const objection = change.objection(this.host.getDoc());
    return objection && new Rejected(objection);
  }

  /** `next` with the newer version of one of its artboards under the changes that are still to be stored, or null if they contradict. */
  private async joinNewer(next: CanvasDoc, key: string): Promise<CanvasDoc | null> {
    if (!key.startsWith(FRAME_PREFIX) || !this.recordOf(next, key)) return null;
    const there = await withTimeout(this.storage.getWithRev(key));
    if (!there) return null;
    const built = composeUpdate(next, this.slots, this.index, [{ key, value: there.value, rev: there.rev, rebase: true }]);
    if (!built.whole) return null;
    this.slots = built.slots;
    return built.doc;
  }

  /** The first of these keys that has a newer version than this window knows. */
  private async newest(keys: readonly string[]): Promise<StorageChange | null> {
    for (const [key, there] of await Promise.all(keys.map(async (item) => [item, await withTimeout(this.storage.getWithRev(item))] as const))) {
      if ((there?.rev ?? 0) !== (this.slots.get(key)?.rev ?? 0)) return this.newerOf(key, there?.rev);
    }
    return null;
  }

  /** Whether the storage holds everything in which `next` differs from `base`. */
  private isStored(base: CanvasDoc, next: CanvasDoc): boolean {
    const held = <R>(prefix: string, was: Readonly<Record<string, R>>, is: Readonly<Record<string, R>>) => Object.keys({ ...was, ...is }).every((id) => {
      const slot = this.slots.get(prefix + id);
      return was[id] === is[id] || (is[id] ? slot?.ref === is[id] : !slot);
    });
    return held(FRAME_PREFIX, base.frames, next.frames) && held(COMMENT_PREFIX, base.comments, next.comments) && (base.pages === next.pages || !this.indexNeedsSave(surveyOf(next, this.slots)));
  }

  /**
   * Two keys cannot be written at once. So the artboards a change only relies on are looked at after it was written: if none
   * of them has changed by then, the change was right at the moment it was stored. An ID that the caller chose can have been
   * taken in any artboard.
   */
  private async findNewer<T>({ frames, ids }: Change<T>, written: ReadonlyMap<string, boolean>): Promise<StorageChange | null> {
    const named = new Set(frames.map((id) => FRAME_PREFIX + id));
    const keys = [...new Set([...named, ...(ids.length > 0 ? await withTimeout(this.storage.keys(FRAME_PREFIX)) : [])])].filter((key) => !written.has(key));
    const found = await Promise.all(keys.map(async (key) => [key, await withTimeout(this.storage.getWithRev(key))] as const));
    for (const [key, there] of found) {
      if ((there?.rev ?? 0) === (this.slots.get(key)?.rev ?? 0)) continue;
      if (named.has(key) || ids.some((id) => there?.value.includes(`"id":${JSON.stringify(id)}`))) return this.newerOf(key, there?.rev);
    }
    return null;
  }

  private newerOf(key: string, rev: number | undefined): StorageChange {
    return { key, rev: rev ?? (this.slots.get(key)?.rev ?? 0) + 1, op: rev === undefined ? "delete" : "set", source: "conflict" };
  }

  /**
   * One write for a caller. A write without a clear answer is looked up before it is sent again, so that the same change is
   * never made twice. `ours` is false when the same value can also come from someone else.
   */
  private async put(key: string, value: string | null, expected: number): Promise<{ readonly rev: number; readonly ours: boolean } | { readonly newer: StorageChange }> {
    let unclear = false;
    for (let sends = 1; ; sends += 1) {
      try {
        return { rev: await this.write(key, value, expected), ours: true };
      } catch (error) {
        const code = errorCode(error);
        if (code !== "conflict") {
          if (!unclear && REFUSALS.has(code)) throw new StoreError("refused", code);
          unclear = true;
        }
        const there = await withTimeout(this.storage.getWithRev(key));
        if ((there?.value ?? null) === value) return { rev: there?.rev ?? 0, ours: false };
        // Something else is there. The lost write may have landed before it.
        if ((there?.rev ?? 0) !== expected && unclear) throw new StoreError("unconfirmed", code);
        if ((there?.rev ?? 0) !== expected || (!unclear && sends >= SENDS)) return { newer: this.newerOf(key, there?.rev) };
        // A record that is missing can also have been made and deleted again. Sending it once more would bring it back.
        if (unclear && (expected === 0 || sends >= SENDS)) throw new StoreError("unconfirmed", code);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }

  /** Takes records that are stored into a document with unsaved edits. Answers whether it happened in one go and without a copy. */
  private async absorb(entries: readonly Entry[]): Promise<boolean> {
    for (const { key, value, rev } of entries.filter((entry) => !entry.key.startsWith(FRAME_PREFIX))) {
      const doc = this.host.getDoc();
      const edited = key === INDEX_KEY ? this.indexNeedsSave(surveyOf(doc, this.slots)) : (this.slots.get(key)?.ref ?? undefined) !== this.recordOf(doc, key);
      if (edited) this.mergeRecord(key, value, rev);
      else this.take(key, value, rev);
    }
    const frames = entries.filter(({ key }) => key.startsWith(FRAME_PREFIX));
    const doc = this.host.getDoc();
    const edited = ({ key }: Entry) => this.slots.has(key) && this.slots.get(key)!.ref !== this.recordOf(this.host.getDoc(), key);
    if (!frames.some((entry) => entry.value === null && edited(entry))) {
      const built = composeUpdate(doc, this.slots, this.index, frames.map((entry) => ({ ...entry, rebase: edited(entry) })));
      if (built.whole && this.atRisk(doc, built).length === 0) {
        this.apply(built);
        return true;
      }
    }
    for (const entry of frames) {
      if (edited(entry)) await this.meet(entry);
      else await this.replace([entry]);
    }
    return false;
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
    const survey = surveyOf(this.host.getDoc(), this.slots);
    const refused = [...this.slots.values()].filter((slot) => slot.refused && this.stillRefused(slot.refused, survey)).map((slot) => slot.refused!.why);
    this.host.onStatus(refused.length > 0 ? { state: "error", detail: [...new Set(refused)].join(". ") } : { state: "saved" });
  }

  private indexFor(doc: CanvasDoc, { guests } = surveyOf(doc, this.slots)): IndexRecord {
    const pages: CanvasPage[] = doc.pages.map((page) => ({ ...page, frameIds: [...page.frameIds, ...(this.unreadable.get(page.id) ?? [])] }));
    // An artboard that keeps the only stored version of a layer is not named yet, or a reload would finish its deletion.
    const deletedFrames = !this.announcesDeletes ? [] : [...this.slots.keys()].filter((key) => key.startsWith(FRAME_PREFIX) && !guests.has(key)).map((key) => key.slice(FRAME_PREFIX.length)).filter((id) => !doc.frames[id]);
    const tokens = doc.tokens === this.indexRef?.tokens ? doc.tokens : retainTokens(doc.tokens, this.index?.tokens,
      [...this.slots.values()].flatMap(({ record, ref }) => record && ref !== doc.frames[record.frame.id] ? [record.nodes] : []));
    return { name: doc.name, pages, tokens, deletedFrames, deletedAt: Object.fromEntries(deletedFrames.map((id) => [id, this.slots.get(FRAME_PREFIX + id)!.rev])) };
  }

  private indexNeedsSave(survey: Survey): boolean {
    const { doc } = survey;
    const next = this.indexFor(doc, survey);
    if (next.tokens && Object.keys(next.tokens).length > MAX_TOKENS) return true;
    if (this.index && next.deletedFrames.some((id) => this.index!.deletedAt?.[id] !== next.deletedAt![id])) return true;
    if (this.indexRef?.pages === doc.pages && this.indexRef.name === doc.name && this.indexRef.tokens === doc.tokens) return false;
    const list = ({ name, pages, tokens }: IndexRecord) => serializeIndex({ name, pages, tokens, deletedFrames: [] });
    return !this.index || list(this.index) !== list(next);
  }

  private dependsOn(key: string, survey: Survey): Refusal["because"][number] {
    const { doc, guests } = survey;
    return [key, key === INDEX_KEY ? JSON.stringify(this.indexFor(doc, survey)) : this.recordOf(doc, key), (guests.get(key) ?? []).map((node) => node.id).join()];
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
  private pending(survey = surveyOf(this.host.getDoc(), this.slots)): string[] {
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
    const indexDirty = this.indexNeedsSave(survey);
    // Never publish a reference before its definition, even if an overfull
    // index or a conflicting rename prevents that definition being saved.
    const additions = indexDirty && doc.tokens && doc.tokens !== this.indexRef?.tokens
      ? new Set(Object.keys(doc.tokens).filter((name) => !Object.hasOwn(this.index?.tokens ?? {}, name))) : null;
    const ready = (id: string) => !additions?.size || !subtreeIds(doc.nodes, id).some((layer) =>
      nodeTokens(doc.nodes[layer]!, doc.tokens).some((name) => additions.has(name)));
    const frames = [...first, ...[...edited].filter((id) => !first.has(id))].filter(ready).map((id) => FRAME_PREFIX + id);
    const comments = Object.keys(doc.comments).map((id) => COMMENT_PREFIX + id).filter((key) => this.slots.get(key)?.ref !== this.recordOf(doc, key));
    return [
      ...(indexDirty && open(INDEX_KEY) ? [INDEX_KEY] : []),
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

  private valueOf(doc: CanvasDoc, key: string, survey = surveyOf(doc, this.slots)): string | null {
    if (key === INDEX_KEY) return serializeIndex(this.indexFor(doc, survey));
    if (key.startsWith(FRAME_PREFIX)) return serializeFrame(doc, key.slice(FRAME_PREFIX.length), survey.guests.get(key));
    const comment = doc.comments[key.slice(COMMENT_PREFIX.length)];
    return comment ? serializeComment(comment) : null;
  }

  private waitForBudget(): number {
    const now = Date.now();
    this.writes = this.writes.filter((at) => now - at < 60_000);
    return this.writes.length < this.storage.writesPerMinute ? 0 : this.writes[0]! + 60_000 - now;
  }

  private async write(key: string, value: string | null, expectedRev: number | undefined): Promise<number> {
    this.writes.push(Date.now());
    // The host would keep a copy of every refused write, also of one that merges or that is equal. `meet` decides about copies.
    const options = expectedRev === undefined ? undefined : { expectedRev, keepConflict: false };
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
      const survey = surveyOf(this.host.getDoc(), this.slots);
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
      if (key === INDEX_KEY) {
        const staged = this.indexFor(doc, survey).tokens;
        if (Object.keys(staged ?? {}).length > MAX_TOKENS) {
          this.refuse(key, survey, staged === doc.tokens
            ? "More than 1,000 design tokens. Remove some to save the page list"
            : "Saving both token names would exceed 1,000 tokens. Remove an unused token or undo the rename");
          continue;
        }
      }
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
    if (key === INDEX_KEY) return "Page list and design tokens";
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
      if (doc) this.indexRef = shallowEqual(doc.tokens ?? {}, this.index?.tokens ?? {}) ? doc : { ...doc, tokens: this.index?.tokens };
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
      this.copies.finish([key]);
      this.settleSlot(key, mine, remote?.rev ?? 0, ref, doc);
      return;
    }
    if (remote && this.slots.get(key)?.unclear?.includes(remote.value)) {
      this.copies.finish([key]);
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
    await this.meet({ key, value: theirs, rev: remote?.rev ?? 0 });
  }

  /**
   * Someone else has stored a newer version of an artboard with unsaved edits. What both sides changed goes together. Only if
   * something would be lost, the version on screen is set aside as a copy and theirs is taken over.
   */
  private async meet(entry: Entry): Promise<void> {
    const { key, value: theirs } = entry;
    const { doc } = surveyOf(this.host.getDoc(), this.slots);
    const frameId = key.slice(FRAME_PREFIX.length);
    if (theirs !== null && doc.frames[frameId]) {
      const joined = composeUpdate(doc, this.slots, this.index, [{ ...entry, rebase: true }]);
      if (joined.whole && this.atRisk(doc, joined).length === 0) {
        this.copies.finish([key]);
        this.apply(joined);
        return;
      }
    }
    // Layers that came from another artboard go back there, because the version that held them here is set aside. What
    // else changed in that artboard is set aside with it.
    const layers = new Set(subtreeIds(doc.nodes, frameId));
    const sources = [...this.slots].filter(([other, slot]) => other !== key && slot.record && slot.ref !== this.recordOf(doc, other) && Object.keys(slot.record.nodes).some((layer) => layers.has(layer))).map(([other]) => other);
    const mine = serializeOwn(doc, key);
    if (sources.length === 0 && mine && theirs && sameLook(mine, theirs)) {
      // Two windows made the same design under different IDs. There is nothing to choose between.
      await this.replace([entry]);
      return;
    }
    const entries = [entry, ...sources.map((other) => ({ key: other, value: this.slots.get(other)!.value, rev: this.slots.get(other)!.rev }))];
    this.waitFor(key, await this.replace(entries, [key, ...sources], theirs), sources);
  }

  /** Artboards with an edit made in this window that `built` was made without. */
  private atRisk(doc: CanvasDoc, built: Built): string[] {
    const { homes } = surveyOf(doc, this.slots);
    const lost = (node: LayerNode) => {
      const next = built.doc.nodes[node.id];
      return next !== undefined && [this.author, this.agent].some((author) => lostEdits(node, next, author).length > 0);
    };
    return Object.values(doc.nodes).filter(lost).map((node) => FRAME_PREFIX + homes.get(node.id)!);
  }

  /** Leaves a conflict open while artboards are too large for the copy that would settle it. */
  private waitFor(key: string, large: readonly string[], sources: readonly string[] = []): void {
    if (large.length === 0) return;
    const now = surveyOf(this.host.getDoc(), this.slots);
    const name = now.doc.frames[key.slice(FRAME_PREFIX.length)] ? `"${this.nameOf(now.doc, key)}"` : "An artboard you deleted";
    const why = `${name} was also changed somewhere else. To keep both versions, ${large.map((item) => `"${this.nameOf(now.doc, item)}"`).join(" and ")} must become smaller first`;
    this.refuse(key, now, why, [...new Set([...sources, ...large])].filter((item) => item !== key));
  }

  /** Store both sides at risk before replacing any artboard. Recheck after each write, since editing can continue.
   * Return the artboards too large to copy without replacing anything. Check allowed just before adoption.
   */
  private async replace(entries: readonly Entry[], aside: readonly string[] = [], theirs: string | null = null, allowed: () => boolean = () => true): Promise<string[]> {
    const theirFrame = theirs ? parseFrame(theirs) : null;
    for (;;) {
      const doc = this.host.getDoc();
      const built = composeUpdate(doc, this.slots, this.index, entries);
      const wanted = new Map([...new Set([...aside, ...this.atRisk(doc, built)])].map((key) => [key, serializeOwn(doc, key)] as const));
      const large = [...wanted].filter(([, value]) => value !== null && byteLength(value) > this.storage.maxValueBytes).map(([key]) => key);
      if (large.length > 0) return large;
      const hidden = theirFrame !== null && Object.values(theirFrame.nodes).some((node) => built.doc.nodes[node.id] !== undefined && lostEdits(node, built.doc.nodes[node.id]!).length > 0);
      if (hidden) wanted.set(entries[0]!.key + THEIRS, theirs);
      const behind = [...wanted].filter(([id, value]) => value !== null && !this.copies.isUpToDate(id, value));
      if (behind.length === 0) {
        if (!allowed()) return [];
        this.apply(built);
        const notices = [...wanted].filter(([id, value]) => value !== null && !id.endsWith(THEIRS)).map(([key]): ConflictNotice => ({ frameId: key.slice(FRAME_PREFIX.length), name: this.nameOf(doc, key), copyKey: this.copies.keyOf(key), copyRev: this.copies.revOf(key) }));
        this.copies.finish(wanted.keys());
        for (const notice of notices) this.host.onConflict(notice);
        if (wanted.size > 0) await this.copies.prune();
        return [];
      }
      for (const [id, value] of behind) {
        try {
          await this.copies.write(id, value!);
        } catch (error) {
          if (errorCode(error) !== "value_too_large") throw error;
          return [id.replace(THEIRS, "")];
        }
      }
    }
  }

  /** Page names, order and comment threads merge without loss, so they need no conflict copy. */
  private mergeRecord(key: string, remote: string | null, rev: number): void {
    const doc = this.host.getDoc();
    if (key === INDEX_KEY) {
      const theirs = remote ? parseIndex(remote) : null;
      if (theirs) {
        const edited = this.indexNeedsSave(surveyOf(doc, this.slots));
        const pages = edited ? mergePageLists(this.index?.pages ?? [], doc.pages, theirs.pages) : theirs.pages;
        const name = edited && this.index && doc.name !== this.index.name ? doc.name : theirs.name;
        const tokens = edited ? mergeTokens(this.index?.tokens, doc.tokens, theirs.tokens) : theirs.tokens;
        const collision = edited && tokenConflict(this.index?.tokens, doc.tokens, theirs.tokens, tokens);
        if (collision) {
          this.news.set(key, { key, op: "set", rev, source: "conflict" });
          this.refuse(key, surveyOf(doc, this.slots), `Design token "${collision}" changed elsewhere. Undo your token change and try again`);
          return;
        }
        this.index = theirs;
        this.adoptPages({ ...doc, name, pages, tokens }, !edited);
      }
      this.slots.set(key, { rev, value: remote, ref: null });
      return;
    }
    const mine = doc.comments[key.slice(COMMENT_PREFIX.length)];
    const theirs = remote ? parseComment(remote) : null;
    const stored = this.slots.get(key)?.value;
    const base = stored ? parseComment(stored) : null;
    this.slots.set(key, { rev, value: remote, ref: null });
    if (!mine || !theirs) return;
    const messages = [...theirs.messages, ...mine.messages.filter((item) => !theirs.messages.some((other) => other.id === item.id))].sort((a, b) => a.at - b.at);
    // Whoever has resolved or reopened the thread since decides. The last state both knew does not.
    const resolved = base && mine.resolved === base.resolved ? theirs.resolved : mine.resolved;
    this.host.adopt({ ...doc, comments: { ...doc.comments, [mine.id]: { ...mine, resolved, messages } } }, []);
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
    const dirty = key === INDEX_KEY ? this.indexNeedsSave(surveyOf(doc, this.slots)) : slot ? slot.ref !== local : local !== undefined;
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
    for (const item of large) this.refuse(item, surveyOf(this.host.getDoc(), this.slots));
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
      this.adoptPages({ ...doc, name: index.name, pages: index.pages, tokens: index.tokens }, true);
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
    this.apply(composeUpdate(doc, this.slots, this.index, [{ key, value, rev }]));
  }

  private apply({ slots, doc, changed, problem }: Built): void {
    if (this.indexRef?.pages === this.host.getDoc().pages) this.indexRef = { ...this.indexRef, pages: doc.pages };
    this.slots = slots;
    // A conflicting frame may win with references to a name being retired.
    const tokens = doc.tokens === this.indexRef?.tokens ? doc.tokens : retainTokens(doc.tokens, this.index?.tokens, [doc.nodes]);
    this.host.adopt(tokens === doc.tokens ? doc : { ...doc, tokens }, changed);
    if (problem) this.host.onStatus({ state: "error", detail: problem });
  }

  /**
   * Once everything is stored, the document is what the stored records say. Where a layer is stored in two artboards, a
   * series of merges can have led to a slightly different picture than reading all records at once.
   */
  private async recompose(): Promise<void> {
    const { doc, homes } = surveyOf(this.host.getDoc(), this.slots);
    const doubled = [...this.slots.values()].some(({ ref, record }) => record && ref === doc.frames[record.frame.id] && Object.keys(record.nodes).some((layer) => homes.get(layer) !== record.frame.id));
    if (!doubled || this.pending().length > 0) return;
    const { doc: next } = composeUpdate(doc, this.slots, this.index, []);
    if (Object.keys(next.nodes).length !== Object.keys(doc.nodes).length || Object.keys(next.nodes).some((id) => next.nodes[id] !== doc.nodes[id])) await this.replace([]);
  }

  /**
   * Takes over a page list. An artboard whose page is gone moves to the first page until its own change arrives, and does
   * not count as changed because of that. It may still come back, so the list alone never deletes it. `asStored` says that
   * the list holds no edit of this client.
   */
  private adoptPages(doc: CanvasDoc, asStored: boolean): void {
    const next = inIndexOrder(repairTree(doc), this.index);
    for (const id in doc.frames) {
      const slot = this.slots.get(FRAME_PREFIX + id);
      if (slot && slot.ref === doc.frames[id]) slot.ref = next.frames[id];
    }
    if (asStored) this.indexRef = next;
    this.host.adopt(next, []);
  }
}
