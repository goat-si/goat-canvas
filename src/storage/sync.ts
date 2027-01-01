import {
  type Built, composeUpdate, type Entry, inIndexOrder, nodeTokens, readDocument, type Refusal, retainTokens,
  type Slot, type Survey, surveyOf, tokenConflict,
} from "./syncRecords.ts";
import { diffDocs, repairTree, type Replaced } from "../core/history.ts";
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
import { lookOf, type RestoreConflictResult } from "./conflicts.ts";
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
  /**
   * Takes over a document that another writer changed. `changed` names the layers to point out. `replaced` says where edits of
   * the person came before something that others had set, so that undo leads back to it.
   */
  adopt(doc: CanvasDoc, changed: readonly string[], replaced?: Replaced): void;
  /** Tells whether a document would take the place away in which a person is typing. null or missing if nobody is typing. */
  typingGuard?(): ((next: CanvasDoc) => boolean) | null;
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

type Prepare<T> = (doc: CanvasDoc) => Promise<Change<T>>;
type End<T> = { readonly value: T } | { readonly newer: StorageChange };
/** One try to store a change for a caller. */
interface Run<T> {
  readonly screen: CanvasDoc;
  /** The newest stored version that is known, with the slots that belong to it, and the change that was made from it. */
  base: CanvasDoc;
  slots: Map<string, Slot>;
  change: Change<T>;
  /** Keys with unsaved work of the person that the change does not touch. */
  others: ReadonlySet<string>;
  /** Records that others have stored since the run began, and what they changed. The screen does not show them yet. */
  readonly joined: Map<string, Entry>;
  readonly changed: Set<string>;
  /** The keys written so far, and whether the value there is certainly ours. */
  readonly written: Map<string, boolean>;
  /** For each artboard written so far the layers that came into it from another one, as they were there. */
  readonly moved: Map<string, readonly LayerNode[]>;
}

/** Whether two page lists name the pages and the artboards that both have in the same order. */
function sameOrder(one: string, two: string): boolean {
  const [a, b] = [parseIndex(one)?.pages ?? [], parseIndex(two)?.pages ?? []];
  const ids = (pages: readonly CanvasPage[]) => new Set(pages.flatMap((page) => page.frameIds));
  const [inA, inB] = [ids(a), ids(b)];
  const order = (pages: readonly CanvasPage[]) => JSON.stringify(pages.map(({ id, name, frameIds }) => [id, name, frameIds.filter((item) => inA.has(item) && inB.has(item))]));
  return order(a) === order(b);
}

/** An artboard that only follows the page list has not been edited by that. */
function followFrames(slots: ReadonlyMap<string, Slot>, before: CanvasDoc, after: CanvasDoc): void {
  for (const id in before.frames) {
    const slot = slots.get(FRAME_PREFIX + id);
    if (slot && slot.ref === before.frames[id]) slot.ref = after.frames[id];
  }
}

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
  /** What is stored apart from a change that is on its way. */
  private settled: ReadonlyMap<string, Slot> | null = null;
  /** Artboards whose newer version waits, because it would take the place away in which a person is typing. */
  private readonly held = new Set<string>();
  /** The moves between artboards that the person has made in this window and that are stored. */
  private readonly ownMoves = new Map<string, number>();
  /** Whether a save has dropped the second stored version of a layer. What came from it is still on screen. */
  private dropped = false;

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
      if ((this.news.get(event.key)?.rev ?? 0) <= event.rev) {
        this.news.set(event.key, event);
        this.held.delete(event.key);
      }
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
      if (this.held.size > 0) this.report();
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

  /** The person has finished typing. What had to wait for that comes in now. */
  resume(): void {
    if (this.held.size === 0) return;
    this.held.clear();
    if (this.started) void this.enqueue(() => this.readNews());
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
  transact<T>(prepare: Prepare<T>): Promise<T> {
    const call: Call = { open: true, sent: false, losses: 0 };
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

  /** The document without the edits that are not stored yet, and without a change that is on its way. */
  storedDoc(): CanvasDoc {
    const slots = this.settled ?? this.slots;
    const doc = this.host.getDoc();
    const nodes = { ...doc.nodes };
    const frames = { ...doc.frames };
    const comments = { ...doc.comments };
    const unsaved = Object.keys(doc.frames).filter((id) => slots.get(FRAME_PREFIX + id)?.ref !== doc.frames[id]);
    for (const id of unsaved) {
      for (const layer of subtreeIds(doc.nodes, id)) delete nodes[layer];
      delete frames[id];
    }
    for (const [key, { record, value }] of slots) {
      if (record && !frames[record.frame.id]) {
        frames[record.frame.id] = record.frame;
        for (const layer in record.nodes) nodes[layer] ??= record.nodes[layer]!;
      }
      const comment = key.startsWith(COMMENT_PREFIX) && value ? parseComment(value) : null;
      if (comment) comments[comment.id] = comment;
    }
    return { ...doc, nodes, frames, comments };
  }

  private async attempt<T>(prepare: Prepare<T>, call: Call): Promise<T> {
    while (call.losses < ATTEMPTS) {
      if (this.stopped || !this.started) throw new StoreError("busy");
      await this.readNews();
      if (this.pending().length > 0) {
        await this.save();
        await this.readNews();
      }
      // Nobody waits any more, and the caller has heard that nothing was applied.
      if (!call.open) throw new StoreError("busy");
      const screen = this.host.getDoc();
      const change = await this.prepared(prepare, screen);
      const touched = [...change.keys, ...Object.keys({ ...screen.frames, ...change.doc.frames }).filter((id) => screen.frames[id] !== change.doc.frames[id]).map((id) => FRAME_PREFIX + id)];
      if (touched.some((key) => this.held.has(key))) throw new StoreError("refused", "typing");
      const end = change.doc === screen ? await this.confirm(change, screen) : await this.storeAll(prepare, call, change, screen);
      if ("value" in end) return end.value;
      call.losses += 1;
      this.news.set(end.newer.key, end.newer);
    }
    // The caller hears the revision that is on screen from now on.
    await this.readNews();
    throw new StoreError("contended");
  }

  /** What `prepare` makes of `base`. The same document comes back if nothing has to be changed. */
  private async prepared<T>(prepare: Prepare<T>, base: CanvasDoc): Promise<Change<T>> {
    const ready = { ...base, author: this.agent };
    const change = await prepare(ready).catch((error) => Promise.reject(new Rejected(error)));
    return change.doc === ready ? { ...change, doc: base } : change;
  }

  /** Nothing has to be changed. That is only true if the storage says the same as the screen. */
  private async confirm<T>(change: Change<T>, screen: CanvasDoc): Promise<End<T>> {
    const newer = await this.findNewer(change, [], new Map());
    if (newer) return { newer };
    if (change.keys.some((key) => this.slots.get(key)?.ref !== this.recordOf(screen, key))) throw new StoreError("refused", "not_complete");
    return { value: change.value };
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
   * Writes everything the change needs and then shows it. Answers with the newer record if someone else was faster. Then, and
   * when it throws, nothing of the change is left in the storage, except where the StoreError says so.
   */
  private async storeAll<T>(prepare: Prepare<T>, call: Call, change: Change<T>, screen: CanvasDoc): Promise<End<T>> {
    const origin = { slots: this.slots, index: this.index, indexRef: this.indexRef };
    const run: Run<T> = { screen, base: screen, change, slots: this.slots, others: new Set(), joined: new Map(), changed: new Set(), written: new Map(), moved: new Map() };
    const restore = (unknown: Iterable<string>) => {
      this.announcesDeletes = true;
      this.settled = null;
      this.slots = origin.slots;
      this.index = origin.index;
      this.indexRef = origin.indexRef;
      for (const key of [...unknown, ...run.joined.keys()]) this.news.set(key, { key, rev: (this.slots.get(key)?.rev ?? 0) + 1, op: "set", source: "unclear" });
    };
    this.settled = origin.slots;
    this.slots = new Map(origin.slots);
    this.announcesDeletes = false;
    run.others = this.othersIn(run);
    let obstacle: StorageChange | Error | null;
    try {
      obstacle = await this.writeAll(run, prepare, call);
    } catch (error) {
      restore(run.written.keys());
      throw error;
    }
    if (obstacle) {
      const left = await this.takeBack(run, origin.slots);
      restore(left.stuck);
      if (left.named.length > 0) throw new StoreError("partly", undefined, left.named);
      call.sent = false;
      if (obstacle instanceof Error) throw obstacle;
      return { newer: obstacle };
    }
    const step = diffDocs(run.base, run.change.doc, run.change.label);
    if (this.host.getDoc() === screen && !this.disturbs(run.change.doc)) {
      this.announcesDeletes = true;
      this.settled = null;
      if (run.base !== screen) this.host.adopt({ ...run.base, author: screen.author }, [...run.changed]);
      run.change.publish({ ...run.change.doc, author: screen.author }, step);
      return { value: run.change.value };
    }
    // The person went on editing meanwhile. What is stored joins the document on screen as if another window had written it.
    const own = [...run.written.keys()].map((key): Entry => ({ key, value: this.slots.get(key)?.value ?? null, rev: this.slots.get(key)?.rev ?? 0 }));
    restore([]);
    await this.absorb([...run.joined.values()]);
    const now = this.host.getDoc();
    const atOnce = await this.absorb(own);
    run.change.publish(null, atOnce ? diffDocs(now, this.host.getDoc(), run.change.label) : step);
    return { value: run.change.value };
  }

  /**
   * Puts back what was there before the change. `stuck` are the records that someone has to read again, and `named` those in
   * which a part of the change is left.
   */
  private async takeBack<T>(run: Run<T>, origin: Map<string, Slot>): Promise<{ readonly stuck: string[]; readonly named: string[] }> {
    const stuck: string[] = [];
    const named: string[] = [];
    for (const [key, ours] of [...run.written].reverse()) {
      const old = run.slots.get(key);
      // A layer that came from another artboard stays. Someone who has seen it here may have let go of it there. But it goes
      // back to its old count of moves, so that it is shown wherever else it was stored.
      const guests = run.moved.get(key) ?? [];
      const value = guests.length > 0 ? serializeFrame(run.base, key.slice(FRAME_PREFIX.length), guests) : old?.value ?? null;
      const possible = ours && (guests.length === 0 || value !== null);
      const sent = this.slots.get(key)?.value ?? null;
      const put = possible ? await this.put(key, value, this.slots.get(key)?.rev ?? 0).catch(() => null) : null;
      if (!put || "newer" in put || guests.length > 0) {
        stuck.push(key);
        // A page list that names an artboard too many or too few does no harm, because the artboards decide.
        if (key !== INDEX_KEY || (sent && old?.value && !sameOrder(sent, old.value))) named.push(key);
      } else if (run.joined.has(key)) continue;
      else if (old) origin.set(key, { ...origin.get(key)!, rev: put.rev });
      else origin.delete(key);
    }
    return { stuck, named };
  }

  /** The layers that the change shows in this artboard, as they were in another one. */
  private movedIn<T>({ base, change }: Run<T>, key: string): LayerNode[] {
    if (!key.startsWith(FRAME_PREFIX)) return [];
    const frameId = key.slice(FRAME_PREFIX.length);
    return subtreeIds(change.doc.nodes, frameId).flatMap((layer) => (base.nodes[layer] && rootIdOf(base, layer) !== frameId ? [base.nodes[layer]!] : []));
  }

  /** What the storage has not taken from the person yet is not part of the change. Asked while `slots` are those of the run. */
  private othersIn<T>({ base, change }: Run<T>): Set<string> {
    return new Set(this.pending(surveyOf(base, this.slots)).filter((key) => this.recordOf(base, key) === this.recordOf(change.doc, key)));
  }

  /** Answers null once all of the change is stored and still fits, or with what stands in its way. Throws when nobody knows. */
  private async writeAll<T>(run: Run<T>, prepare: Prepare<T>, call: Call): Promise<StorageChange | Error | null> {
    const { written } = run;
    const open = (survey: Survey) => this.pending(survey).filter((item) => !run.others.has(item));
    // Several keys cannot be written at once. Looking at all of them first leaves only a moment for someone to come in between.
    const keys = open(surveyOf(run.change.doc, this.slots));
    if (keys.length > 1) {
      const newer = await this.newest(keys);
      if (newer) return newer;
    }
    for (let guard = 0; guard < 2000; guard += 1) {
      const next = run.change.doc;
      const survey = surveyOf(next, this.slots);
      // New content first and deletions last. If the window closes halfway, something is there twice, and nothing is gone.
      const rank = (item: string) => (item === INDEX_KEY ? 1 : this.recordOf(next, item) ? 0 : 2);
      const [key] = open(survey).sort((x, y) => rank(x) - rank(y));
      if (!key) break;
      if (written.size === 0 && !call.open) return new StoreError("busy");
      if (written.size === 0 && this.waitForBudget() > 0) return new StoreError("busy", "rate_limited");
      if (key === INDEX_KEY && Object.keys(this.indexFor(next, survey).tokens ?? {}).length > MAX_TOKENS) return new StoreError("refused", "value_too_large");
      const value = this.valueOf(next, key, survey);
      if (value !== null && byteLength(value) > this.storage.maxValueBytes) return new StoreError("refused", "value_too_large");
      const slot = this.slots.get(key);
      if (written.has(key) && slot?.value === value) {
        // Stored before the operations ran again, and they came to the same.
        this.settleSlot(key, value, slot.rev, this.recordOf(next, key), next);
        continue;
      }
      this.host.onStatus({ state: "saving" });
      call.sent = true;
      let put: Awaited<ReturnType<DocSync["put"]>>;
      try {
        put = await this.put(key, value, slot?.rev ?? 0);
      } catch (error) {
        if (error instanceof StoreError && error.problem === "refused") return error;
        written.set(key, false);
        throw error;
      }
      if ("newer" in put) {
        // Before the first write everything simply starts again. Later the same operations run on the newer version, and what
        // is stored already is only written again if they come to something else.
        if (written.size === 0 || call.losses + 1 >= ATTEMPTS) return put.newer;
        try {
          if (!(await this.runAgain(run, key, prepare))) return put.newer;
        } catch (error) {
          if (error instanceof Rejected) return error;
          throw error;
        }
        call.losses += 1;
        continue;
      }
      if (!written.has(key)) run.moved.set(key, this.movedIn(run, key));
      written.set(key, put.ours && written.get(key) !== false);
      this.settleSlot(key, value, put.rev, this.recordOf(next, key), next);
    }
    if (!this.isStored(run.base, run.change.doc)) return new StoreError("refused", "not_complete");
    const newer = await this.findNewer(run.change, [...run.moved.values()].flat(), written);
    if (newer) return newer;
    const objection = run.change.objection([run.screen, this.host.getDoc()]);
    return objection && new Rejected(objection);
  }

  /** Takes the newer version of `key` into the base of the run and makes the change anew. Answers false if that cannot be done. */
  private async runAgain<T>(run: Run<T>, key: string, prepare: Prepare<T>): Promise<boolean> {
    // Someone has built on what this change has already written. Running it again would make it twice.
    if (run.written.has(key) || run.change.fixed.includes(key.slice(FRAME_PREFIX.length))) return false;
    const there = await withTimeout(this.storage.getWithRev(key));
    if (!there) return false;
    const entry: Entry = { key, value: there.value, rev: there.rev };
    if (key === INDEX_KEY) {
      const index = parseIndex(there.value);
      if (!index || this.indexNeedsSave(surveyOf(run.base, this.slots))) return false;
      const next = inIndexOrder(repairTree({ ...run.base, name: index.name, pages: index.pages, tokens: index.tokens }), index);
      const slots = new Map([...run.slots].map(([item, slot]) => [item, { ...slot }]));
      followFrames(slots, run.base, next);
      slots.set(key, { rev: there.rev, value: there.value, ref: null });
      Object.assign(run, { base: next, slots });
      this.index = index;
      this.indexRef = next;
    } else if (key.startsWith(FRAME_PREFIX)) {
      const record = parseFrame(there.value);
      if (!record || !run.base.pages.some((page) => page.id === record.frame.pageId)) return false;
      // Whoever has seen a layer in its new artboard leaves it out of the old one. This very change has moved it, so the
      // operations have to find it where it was.
      const { id } = record.frame;
      const left = [...run.moved.values()].flat().filter((node) => !record.nodes[node.id] && rootIdOf(run.base, node.id) === id);
      const value = left.length > 0 ? serializeFrame({ ...run.base, frames: { [id]: record.frame }, nodes: record.nodes }, id, left) : there.value;
      const rebase = run.slots.get(key)?.ref !== this.recordOf(run.base, key) && run.slots.has(key);
      const built = composeUpdate(run.base, run.slots, this.index, [{ ...entry, value, rebase }], this.ownMoves);
      if (built.problem || !built.whole || this.atRisk(built).length > 0 || this.disturbs(built.doc)) return false;
      Object.assign(run, { base: built.doc, slots: built.slots });
      for (const id of built.changed) run.changed.add(id);
    } else return false;
    run.joined.set(key, entry);
    const mine = [...run.written.keys()].map((item) => [item, this.slots.get(item)] as const);
    this.slots = new Map(run.slots);
    try {
      run.change = await this.prepared(prepare, run.base);
      run.others = this.othersIn(run);
      return true;
    } finally {
      for (const [item, slot] of mine) {
        if (slot) this.slots.set(item, slot);
        else this.slots.delete(item);
      }
    }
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
   * Two keys cannot be written at once. So the records a change only relies on are looked at after it was written: if none of
   * them has changed by then, the change was right at the moment it was stored. An ID that the caller chose can have been taken
   * in any artboard, and a layer that changed its artboard can have been taken to yet another one.
   */
  private async findNewer<T>({ keys, ids }: Change<T>, moved: readonly LayerNode[], written: ReadonlyMap<string, boolean>): Promise<StorageChange | null> {
    const all = ids.length + moved.length > 0 ? await withTimeout(this.storage.keys(FRAME_PREFIX)) : [];
    const wanted = [...new Set([...keys, ...all])].filter((key) => !written.has(key));
    const found = await Promise.all(wanted.map(async (key) => [key, await withTimeout(this.storage.getWithRev(key))] as const));
    for (const [key, there] of found) {
      if ((there?.rev ?? 0) === (this.slots.get(key)?.rev ?? 0)) continue;
      const nodes = there && all.includes(key) ? parseFrame(there.value)?.nodes ?? {} : {};
      if (keys.includes(key) || ids.some((id) => nodes[id]) || moved.some(({ id, moves = 0 }) => (nodes[id]?.moves ?? 0) > moves)) return this.newerOf(key, there?.rev);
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
    const edited = ({ key }: Entry) => this.slots.has(key) && this.slots.get(key)!.ref !== this.recordOf(this.host.getDoc(), key);
    if (!frames.some((entry) => entry.value === null && edited(entry))) {
      const built = this.compose(frames.map((entry) => ({ ...entry, rebase: edited(entry) })));
      if (built.whole && this.atRisk(built).length === 0 && !this.disturbs(built.doc)) {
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
    const waits = [...this.held].some((key) => this.slots.get(key)?.ref !== this.recordOf(survey.doc, key));
    if (refused.length > 0) this.host.onStatus({ state: "error", detail: [...new Set(refused)].join(". ") });
    else this.host.onStatus(waits ? { state: "unsaved", detail: "Saving when you finish typing" } : { state: "saved" });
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
      if (this.held.has(key)) return false;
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
        const rev = await this.write(key, value, slot.rev);
        if (ref && key.startsWith(FRAME_PREFIX)) {
          const frameId = key.slice(FRAME_PREFIX.length);
          for (const layer of subtreeIds(doc.nodes, frameId)) {
            const { moves = 0 } = doc.nodes[layer]!;
            if (moves > (slot.record?.nodes[layer]?.moves ?? 0)) this.ownMoves.set(layer, moves);
          }
          this.dropped ||= Object.keys(slot.record?.nodes ?? {}).some((layer) => (survey.homes.get(layer) ?? frameId) !== frameId);
        }
        this.settleSlot(key, value, rev, ref, doc);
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
      else if (key.startsWith(FRAME_PREFIX)) this.waitFor(key, await this.replace([{ key, value: remote.value, rev: remote.rev, met: true }]));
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
   * Someone else has stored a newer version of an artboard with unsaved edits. What both sides changed goes together, and
   * where both have set the same, the unsaved edit was made last and stays. Only if its place is gone, the version on screen is
   * set aside as a copy and theirs is taken over.
   */
  private async meet(entry: Entry): Promise<void> {
    const { key, value: theirs } = entry;
    const frameId = key.slice(FRAME_PREFIX.length);
    if (theirs !== null) await this.learnPageOf(theirs);
    for (const last of [false, true]) {
      if (theirs === null || !this.host.getDoc().frames[frameId]) break;
      const joined = this.compose([{ ...entry, rebase: true }]);
      if (joined.whole && this.atRisk(joined).length === 0) {
        if (this.holds(key, joined.doc)) return;
        this.copies.finish([key]);
        this.apply(joined);
        return;
      }
      // A layer that is missing here can be in another artboard by now, and the news of that still on its way.
      if (!last && !(await this.lookAround(key))) break;
    }
    if (this.holds(key, this.compose([entry]).doc)) return;
    const doc = this.host.getDoc();
    // Layers that came from another artboard go back there, because the version that held them here is set aside. What
    // else changed in that artboard is set aside with it.
    const layers = new Set(subtreeIds(doc.nodes, frameId));
    const sources = [...this.slots].filter(([other, slot]) => other !== key && slot.record && slot.ref !== this.recordOf(doc, other) && Object.keys(slot.record.nodes).some((layer) => layers.has(layer))).map(([other]) => other);
    const mine = serializeOwn(doc, key);
    if (sources.length === 0 && mine && theirs && lookOf(mine) === lookOf(theirs)) {
      // Two windows made the same design under different IDs. There is nothing to choose between.
      await this.replace([entry]);
      return;
    }
    const entries = [{ ...entry, met: true }, ...sources.map((other) => ({ key: other, value: this.slots.get(other)!.value, rev: this.slots.get(other)!.rev }))];
    this.waitFor(key, await this.replace(entries, [key, ...sources], theirs), sources);
  }

  private compose(entries: readonly Entry[]): Built {
    return composeUpdate(this.host.getDoc(), this.slots, this.index, entries, this.ownMoves);
  }

  /** Whether `next` would take the place away in which a person is typing. Ask right before it is shown, because they can begin at any time. */
  private disturbs(next: CanvasDoc): boolean {
    return this.host.typingGuard?.()?.(next) ?? false;
  }

  /** Whether the newer version of `key` has to wait until the person has finished typing. */
  private holds(key: string, next: CanvasDoc): boolean {
    if (!this.disturbs(next)) return false;
    this.held.add(key);
    if (!this.news.has(key)) this.news.set(key, { key, rev: (this.slots.get(key)?.rev ?? 0) + 1, op: "set", source: "held" });
    return true;
  }

  /** Takes over what has changed in the other artboards without waiting for the news. Answers whether there was anything. */
  private async lookAround(key: string): Promise<boolean> {
    const { frames } = this.host.getDoc();
    const clean = (await withTimeout(this.storage.keys(FRAME_PREFIX))).filter((other) => other !== key && this.slots.get(other)?.ref === frames[other.slice(FRAME_PREFIX.length)]);
    let found = false;
    for (const other of clean) {
      const there = await withTimeout(this.storage.getWithRev(other));
      if (!there || there.rev === (this.slots.get(other)?.rev ?? 0)) continue;
      found = (await this.receive({ key: other, rev: there.rev, op: "set", source: "look" })) || found;
    }
    return found;
  }

  /** Artboards with an unsaved edit of the person that `built` was made without. */
  private atRisk(built: Built): string[] {
    const doc = built.mine;
    const { homes } = surveyOf(doc, this.slots);
    const lost = (node: LayerNode) => {
      const next = built.doc.nodes[node.id];
      const home = homes.get(node.id);
      return next !== undefined && home !== undefined && this.slots.get(FRAME_PREFIX + home)?.ref !== doc.frames[home] && lostEdits(node, next, this.author).length > 0;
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
      const built = this.compose(entries);
      const wanted = new Map([...new Set([...aside, ...this.atRisk(built)])].map((key) => [key, serializeOwn(doc, key)] as const));
      const large = [...wanted].filter(([, value]) => value !== null && byteLength(value) > this.storage.maxValueBytes).map(([key]) => key);
      if (large.length > 0) return large;
      const hidden = theirFrame !== null && Object.values(theirFrame.nodes).some((node) => built.doc.nodes[node.id] !== undefined && lostEdits(node, built.doc.nodes[node.id]!).length > 0);
      if (hidden) wanted.set(entries[0]!.key + THEIRS, theirs);
      const behind = [...wanted].filter(([id, value]) => value !== null && !this.copies.isUpToDate(id, value));
      if (behind.length === 0) {
        // The person can have begun to type while the copies were written.
        if (entries[0] ? this.holds(entries[0].key, built.doc) : this.disturbs(built.doc)) return [];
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
      if (this.held.has(key)) continue;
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
      const index = key === INDEX_KEY && value ? parseIndex(value) : null;
      if (index && this.holds(key, this.withPages(index))) return false;
      if (key.startsWith(FRAME_PREFIX) && this.holds(key, this.compose([{ key, value, rev: 0 }]).doc)) return false;
      this.take(key, value, remote?.rev ?? 0);
      return true;
    }
    await this.learnPageOf(value);
    if (this.holds(key, this.compose([{ key, value, rev: remote!.rev }]).doc)) return false;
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
    this.apply(this.compose([{ key, value, rev }]));
  }

  /** The document with a stored page list, as `take` would show it. */
  private withPages(index: IndexRecord): CanvasDoc {
    return inIndexOrder(repairTree({ ...this.host.getDoc(), name: index.name, pages: index.pages, tokens: index.tokens }), index);
  }

  private apply({ slots, doc, changed, problem, replaced }: Built): void {
    if (this.indexRef?.pages === this.host.getDoc().pages) this.indexRef = { ...this.indexRef, pages: doc.pages };
    this.slots = slots;
    // A conflicting frame may win with references to a name being retired.
    const tokens = doc.tokens === this.indexRef?.tokens ? doc.tokens : retainTokens(doc.tokens, this.index?.tokens, [doc.nodes]);
    this.host.adopt(tokens === doc.tokens ? doc : { ...doc, tokens }, changed, replaced);
    if (problem) this.host.onStatus({ state: "error", detail: problem });
  }

  /**
   * Once everything is stored, the document is what the stored records say. Where a layer is stored in two artboards, a
   * series of merges can have led to a slightly different picture than reading all records at once.
   */
  private async recompose(): Promise<void> {
    const { doc, homes } = surveyOf(this.host.getDoc(), this.slots);
    const doubled = [...this.slots.values()].some(({ ref, record }) => record && ref === doc.frames[record.frame.id] && Object.keys(record.nodes).some((layer) => homes.get(layer) !== record.frame.id));
    if (!(doubled || this.dropped) || this.pending().length > 0 || this.held.size > 0) return;
    this.dropped = false;
    const { doc: next } = this.compose([]);
    if (Object.keys(next.nodes).length !== Object.keys(doc.nodes).length || Object.keys(next.nodes).some((id) => next.nodes[id] !== doc.nodes[id])) await this.replace([]);
  }

  /**
   * Takes over a page list. An artboard whose page is gone moves to the first page until its own change arrives, and does
   * not count as changed because of that. It may still come back, so the list alone never deletes it. `asStored` says that
   * the list holds no edit of this client.
   */
  private adoptPages(doc: CanvasDoc, asStored: boolean): void {
    const next = inIndexOrder(repairTree(doc), this.index);
    followFrames(this.slots, doc, next);
    if (asStored) this.indexRef = next;
    this.host.adopt(next, []);
  }
}
