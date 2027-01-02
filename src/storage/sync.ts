import { baseOf, type Built, composeUpdate, type Entry, followFrames, inIndexOrder, isNewerPlace, nodeTokens, readDocument, type Refusal, retainTokens, type Slot, type Survey, surveyOf, tokenConflict } from "./syncRecords.ts";
import { followsMaster } from "../core/components.ts";
import { movedItems } from "../core/clash.ts";
import { repairTree, type Replaced } from "../core/history.ts";
import {
  COMMENT_PREFIX, dropFrame, FRAME_PREFIX, type FrameRecord, INDEX_KEY, type IndexRecord, mergePageLists, mergeTokens, parseComment, parseFrame, parseIndex,
  serializeComment, serializeFrame, serializeIndex, versionIn,
} from "../core/records.ts";
import { MAX_TOKENS, removedTokens } from "../core/tokens.ts";
import { orderBack, rootIdOf, sameNode, shallowEqual, subtreeIds } from "../core/tree.ts";
import { changedFields, createAgent, createAuthor, includesEdits, isAgents, lastAuthor, losesOrder, lostEdits, mergeVersions, read, same, sameEdits } from "../core/versions.ts";
import type { CanvasDoc, CanvasPage, LayerNode } from "../core/types.ts";
import { ASSET_PREFIX } from "./assets.ts";
import { ConflictCopies, THEIRS, withTimeout } from "./conflictCopies.ts";
import { FrameAssets, OutOfBudget } from "./frameAssets.ts";
import { completeRestore } from "./restore.ts";
import { lookOf, type RestoreConflictResult } from "./conflicts.ts";
import { followLayers, isNamedByText, isUnedited, joinEdits } from "./join.ts";
import { AgentWrite, ANSWER_MS, type Prepare, Rejected, REFUSALS, type Stored } from "./agentWrite.ts";
import { holdsAll, type Sent, traceOf } from "./trace.ts";
import { type CanvasStorage, conflictError, errorCode, type StorageChange } from "./types.ts";

export type SaveState = "saved" | "saving" | "unsaved" | "error";
export interface SaveStatus {
  readonly state: SaveState;
  readonly detail?: string;
}
export interface ConflictNotice {
  readonly frameId: string;
  readonly name: string;
  readonly copyKey: string;
  /** The revision of the copy, if no other window is known to refer to it. */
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
/** From the first sign that a page goes away to the last one, with a slow server. */
export const LEAVING_MS = 5_000;
/** The part of the shared writes of a minute that agents leave to people. */
const KEPT_FOR_PEOPLE = 40;
/** And of those that a window allows itself. */
const KEPT_IN_WINDOW = 30;
/** How long a write without an answer can still arrive, as far as a caller who reads has to be told of it. */
const UNSURE_MS = 60_000;
/** How long such a caller waits for the storage. */
const CATCH_UP_MS = 4_000;
/** The source of a notice that this window has given itself, because it does not know what is stored. */
const UNCLEAR = "unclear";
/** The local version of an artboard for a conflict copy: what a person sees, without guests. */
const serializeOwn = (doc: CanvasDoc, key: string) => serializeFrame(doc, key.slice(FRAME_PREFIX.length));

/**
 * Keeps the document and the storage in step. All storage work runs one after another, so an echo of our own write is
 * looked at only after its revision is known.
 */
export class DocSync {
  readonly storage: CanvasStorage;
  private readonly host: SyncHost;
  private slots = new Map<string, Slot>();
  /** Artboards of the sample design that are still to be stored for the first time. Once out of the stored page list's note, they never come back in. */
  private unfinished = new Set<string>();
  private unreadable = new Map<string, string[]>();
  /** Every record that this window has known so far. */
  private readonly heard = new Set<string>();
  private index: IndexRecord | null = null;
  /** The index fields that hold no edit of this client beyond the stored index. */
  private indexRef: Pick<CanvasDoc, "pages" | "name" | "tokens"> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = 0;
  /** No save starts by itself before this time, because the budget is used up or the storage asked for a pause. */
  private notBefore = 0;
  private writes: number[] = [];
  /** The last write of each record that the storage has told of, and the revisions that the answers to own writes have named. */
  private readonly lastWrites = new Map<string, StorageChange>();
  private readonly confirmed = new Map<string, number>();
  /** The name under which the storage tells of writes from this window, once the two have met. */
  private ownSource: string | null = null;
  /** The writes of the last minute that the storage has told of, from all windows. */
  private allWrites: number[] = [];
  private stopListening: () => void = () => {};
  /** The newest change of each key that still has to be looked at. */
  private readonly news = new Map<string, StorageChange>();
  private readonly assets: FrameAssets;
  private readonly copies: ConflictCopies;
  private readonly drafts = new WeakMap<object, ConflictCopies>();
  private author = createAuthor();
  /** All names that the person has had in this window. */
  private readonly authors = new Set([this.author]);
  /** Agents in this window edit under a name of their own, so that their edits never pass for the person's. */
  private agent = createAgent();
  /**
   * The layers as this window has stored them, with the notes of its edits. Someone who has not seen those can bring back a layer that was
   * deleted here. Its next edit would be counted from there, and under the same name others would take it for one that they know.
   */
  private readonly given = { person: new Map<string, LayerNode>(), agent: new Map<string, LayerNode>() };
  /** The calls of agents, one after the other. They do not wait in the queue of the person's saves, nor those behind them. */
  private agents: Promise<unknown> = Promise.resolve();
  /** The call that is writing now. What the person does meanwhile in the same artboards is saved when that is on screen. */
  private running: AgentWrite<unknown> | null = null;
  /**
   * The starter design that this window has put into an empty storage, as long as an artboard of it is not stored. Another window that
   * opens at the same moment begins with the same one, so it is the version that both come from.
   */
  private readonly seeds = new Map<string, FrameRecord>();
  private isFirst = false;
  private started = false;
  private stopped = false;
  /** Artboards whose newer version waits, because it would take the place away in which a person is typing. */
  private readonly held = new Set<string>();
  /** The moves between artboards that the person has made in this window and that are stored, with the artboard each came from and the layer it went into. */
  private readonly ownMoves = new Map<string, { readonly moves: number; readonly from: string; readonly to: string | null }>();
  /** Layers from `ownMoves` that someone else has taken out of the same artboard at the same moment. */
  private readonly contested = new Set<string>();
  /** The artboards from which someone else has taken a layer that the person had moved here, before that move was stored. */
  private readonly takenFrom = new Map<string, string>();

  /** When the page last began to go away, and what went into a copy then. A browser says that twice, and the person can still stay. */
  private leftAt = Number.NEGATIVE_INFINITY;
  private readonly leftWith = new Map<string, { readonly value: string; readonly at: number }>();
  /** Whether a save has dropped the second stored version of a layer. What came from it is still on screen. */
  private dropped = false;
  /** Writes of agents that nobody knows the outcome of. When one of them turns up it gets its undo step. */
  private unknown: readonly { readonly key: string; readonly sent: Sent; readonly by: string; readonly at: number; readonly publish: () => void }[] = [];
  /** Calls that were answered before they had ended. */
  private readonly late = new Set<AgentWrite<unknown>>();
  /** Calls of which something can come to the screen. */
  private readonly landing = new Set<AgentWrite<unknown>>();

  constructor(storage: CanvasStorage, host: SyncHost) {
    this.storage = storage;
    this.host = host;
    this.assets = new FrameAssets(storage);
    this.copies = new ConflictCopies(this.assets.reader, (key, value, rev) => this.write(key, value, rev));
  }

  /** Reads everything. Throws when the storage cannot be read, and then nothing may be written either. */
  async load(sample?: () => CanvasDoc): Promise<LoadResult> {
    // Listening starts before reading, so that a change in between is not missed.
    this.stopListening();
    this.stopListening = this.storage.onChange((event) => {
      if (this.storage.sharedWritesPerMinute !== undefined) this.allWrites.push(Date.now());
      if (event.key.startsWith(ASSET_PREFIX)) return;
      this.lastWrites.set(event.key, event);
      if (this.confirmed.get(event.key) === event.rev) this.ownSource = event.source;
      if (!event.key.startsWith("canvas/")) return;
      // Notices can arrive out of order. An older one must not hide a newer one.
      if ((this.news.get(event.key)?.rev ?? 0) <= event.rev) {
        this.news.set(event.key, event);
        this.held.delete(event.key);
      }
      if (this.started) void this.enqueue(() => this.readNews());
    });
    const loaded = await readDocument(this.storage, sample?.() ?? null, this.assets.reader);
    this.unfinished = new Set(loaded.unfinished);
    this.isFirst = loaded.result.empty;
    this.slots = loaded.slots;
    this.unreadable = loaded.unreadable;
    this.index = loaded.index;
    this.indexRef = loaded.indexRef;
    return loaded.result;
  }

  /** Starts listening and saving. Call it once the host holds the loaded document. */
  start(): void {
    this.started = true;
    for (const id of this.isFirst ? Object.keys(this.host.getDoc().frames) : this.unfinished) {
      const seed = parseFrame(serializeFrame(this.host.getDoc(), id)!);
      if (seed) this.seeds.set(FRAME_PREFIX + id, seed);
    }
    this.host.adopt({ ...this.host.getDoc(), author: this.author }, []);
    if (this.news.size > 0) void this.enqueue(() => this.readNews());
    if (this.pending().length === 0) this.report();
    else {
      this.noteChange();
      // An earlier window could not finish its first save. This does not wait, so that nobody edits in between.
      if (this.index?.unwritten) void this.flush();
    }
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
      if (this.held.size > 0 || this.running) this.report();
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

  /** Saves now. Used when the page is out of sight or goes away. */
  flush(isLeaving = false): Promise<void> {
    this.running = null;
    if (isLeaving) {
      this.leftAt = Date.now();
      this.keepHeld();
    }
    return this.sweep(isLeaving);
  }

  /**
   * The page goes away while a newer version waits for the end of typing, and with it every edit in the same artboard. There is no time to
   * find out whether the two fit together, so the version on screen becomes a copy. It is sent before an equal one is looked for.
   */
  private keepHeld(): void {
    const { doc } = surveyOf(this.host.getDoc(), this.slots);
    for (const key of this.held) {
      const value = this.slots.get(key)?.ref === this.recordOf(doc, key) ? null : serializeOwn(doc, key);
      const last = this.leftWith.get(key);
      if (value === null || (last?.value === value && Date.now() - last.at < LEAVING_MS)) continue;
      this.leftWith.set(key, { value, at: Date.now() });
      void this.enqueue(async () => {
        const copies = new ConflictCopies(this.assets.reader, (copy, data, rev) => this.write(copy, data, rev));
        await copies.write(key, value, true);
        this.host.onConflict({ copyKey: copies.keyOf(key), copyRev: copies.revOf(key), frameId: key.slice(FRAME_PREFIX.length), name: this.nameOf(doc, key) });
      });
    }
  }

  private sweep(isLeaving = false): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.started || this.stopped) return Promise.resolve();
    return this.enqueue(async () => {
      await this.readNews();
      await this.save(isLeaving);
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
      if (this.assets.isTooLarge(value)) throw new Error("The artboard is too large");
      if (this.waitForBudget() > 0) throw new Error("Write limit reached. Try again in a minute");
      const drafts = this.drafts.get(ticket) ?? new ConflictCopies(this.assets.reader, (copy, data, rev) => this.write(copy, data, rev));
      this.drafts.set(ticket, drafts);
      await drafts.write(key, value, true).catch((error) => {
        throw error instanceof OutOfBudget ? new Error("Write limit reached. Try again in a minute") : error;
      });
      this.host.onConflict({ copyKey: drafts.keyOf(key), copyRev: drafts.revOf(key), frameId, name: this.nameOf(doc, key) });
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

  /** Without revisions nothing stops an agent's write and a save of the person from overlapping, so there they wait for each other. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    if (this.storage.optimistic) return work();
    return new Promise((resolve, reject) => {
      void this.enqueue(() => work().then(resolve, reject)).then(() => reject(new Error("storage_closed")));
    });
  }

  /** Reads this record again with the next news, also if no news of it comes. */
  private askAgain(key: string): void {
    this.news.set(key, { key, rev: Math.max(this.news.get(key)?.rev ?? 0, (this.slots.get(key)?.rev ?? 0) + 1), op: "set", source: UNCLEAR });
  }

  /** What is stored, without the edits of the person that are not stored yet. */
  private stored(): Stored {
    const { doc } = surveyOf(this.host.getDoc(), this.slots);
    const heard = new Set([...this.heard, ...this.slots.keys()]);
    const behind = [...this.held];
    const slots = new Map([...this.slots].map(([key, { rev, value, ref, record }]) => [key, { rev, value, ref, ...(record ? { record } : {}) }]));
    const { index } = this;
    let clean = doc;
    if (index && this.indexNeedsSave(surveyOf(doc, this.slots))) {
      clean = inIndexOrder(repairTree({ ...doc, name: index.name, pages: index.pages, tokens: index.tokens }), index, true);
      followFrames(slots, doc, clean);
    }
    const open = Object.keys(clean.comments).filter((id) => slots.get(COMMENT_PREFIX + id)?.ref !== clean.comments[id]);
    const gone = [...slots].filter(([key, { value }]) => key.startsWith(COMMENT_PREFIX) && value !== null && !clean.comments[key.slice(COMMENT_PREFIX.length)]).map(([key]) => key.slice(COMMENT_PREFIX.length));
    if (open.length + gone.length > 0) {
      const comments = { ...clean.comments };
      for (const id of [...open, ...gone]) {
        const slot = slots.get(COMMENT_PREFIX + id);
        const comment = slot?.value ? parseComment(slot.value) : null;
        if (comment) comments[id] = comment;
        else delete comments[id];
        if (slot) slot.ref = comment;
      }
      clean = { ...clean, comments };
    }
    const edited = Object.keys(clean.frames).filter((id) => slots.get(FRAME_PREFIX + id)?.ref !== clean.frames[id]);
    const entries = [...slots].filter(([, { record }]) => record && (edited.includes(record.frame.id) || !clean.frames[record.frame.id])).map(([key, { value, rev }]): Entry => ({ key, value, rev }));
    // The list names a deleted artboard before it is gone. Who opens the document now does not see it, so nobody can build on it.
    const withoutDeleted = (stored: CanvasDoc) => (this.storage.optimistic ? index?.deletedFrames ?? [] : []).filter((id) => stored.frames[id] && index!.deletedAt?.[id] === slots.get(FRAME_PREFIX + id)?.rev).reduce(dropFrame, stored);
    if (edited.length + entries.length === 0) return { doc: withoutDeleted(clean), slots, index, heard, behind };
    const [nodes, frames] = [{ ...clean.nodes }, { ...clean.frames }];
    for (const id of edited) {
      for (const layer of subtreeIds(clean.nodes, id)) delete nodes[layer];
      delete frames[id];
    }
    const built = composeUpdate({ ...clean, nodes, frames }, slots, index, entries, true);
    return { doc: withoutDeleted(built.doc), slots: built.slots, index, heard, behind };
  }

  /** Whether a newer version of this artboard waits until the person has finished typing. */
  isBehind(frameId: string): boolean {
    return this.held.has(FRAME_PREFIX + frameId);
  }

  /** The document without the edits of the person that are not stored yet. */
  storedDoc(): CanvasDoc {
    return this.stored().doc;
  }

  /**
   * Stores a change for a caller who waits for the outcome. `prepare` makes it in the newest stored document, and again when someone else
   * was faster. Answers in time, also when the storage does not. Rejects with what `prepare` throws if the change cannot be made.
   */
  transact<T>(prepare: Prepare<T>): Promise<AgentWrite<T>> {
    const write = (from: Stored) => {
      if (this.isForgotten("agent", from.doc)) this.agent = createAgent();
      return new AgentWrite<T>({
        storage: this.assets.reader, author: this.agent, isSpent: () => this.isSpent(),
        isTooLarge: (value) => this.assets.isTooLarge(value),
        upload: (value, isOpen) => this.upload(value, () => Number(!isOpen() || this.isSpent())),
        isDeletedByOthers: (key, rev) => {
          const last = this.lastWrites.get(key);
          return last?.op === "delete" && last.rev > rev && this.ownSource !== null && last.source !== this.ownSource;
        },
        write: (key, value, rev) => this.write(key, value, rev),
      }, from, prepare);
    };
    let run: AgentWrite<T> | null = null;
    let isLate = false;
    const work = async (): Promise<AgentWrite<T>> => {
      if (isLate || this.stopped || !this.started) return write(this.stored());
      // What the person has done so far comes first, if the storage takes it.
      await this.flush();
      const rejections: Rejected[] = [];
      const own = await this.inTurn(async () => {
        const now = write(this.stored());
        run = now;
        if (isLate) return now;
        this.running = now;
        this.landing.add(now);
        await now.run().catch((error: unknown) => {
          if (error instanceof Rejected) rejections.push(error);
          else now.code ??= errorCode(error);
        });
        return now;
      });
      await this.show(own).finally(() => this.landing.delete(own));
      if (rejections[0]) throw rejections[0].reason;
      return own;
    };
    // The limit counts from the call, because what comes before it can be what takes so long.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<AgentWrite<T>>((resolve) => {
      timer = setTimeout(() => {
        isLate = true;
        run?.close();
        this.running = null;
        void this.enqueue(() => this.readNews());
        this.noteChange();
        resolve(run ?? write(this.stored()));
      }, ANSWER_MS);
    });
    const job = this.agents.then(work);
    this.agents = job.catch(() => undefined);
    return Promise.race([job, limit]).finally(() => {
      clearTimeout(timer);
      if (!isLate || !run) return;
      const ended = run;
      this.late.add(ended);
      void job.catch(() => undefined).finally(() => void this.late.delete(ended));
    });
  }

  /**
   * For a caller who reads after an answer that was not sure. Waits a moment for what is still on its way, and looks at the storage. Answers
   * the records of which nobody can tell yet, because what is on screen says nothing about them.
   */
  async catchUp(): Promise<readonly string[]> {
    const open = () => this.unknown.filter(({ at }) => Date.now() - at < UNSURE_MS);
    if (this.late.size === 0 && open().length === 0) return [];
    const work = async () => {
      await this.agents;
      for (const key of new Set(open().map((item) => item.key))) await this.enqueue(async () => void (await this.receive({ key, rev: 0, op: "set", source: UNCLEAR })));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => void (timer = setTimeout(resolve, CATCH_UP_MS)));
    await Promise.race([work().catch(() => undefined), limit]);
    clearTimeout(timer);
    const sent = [...this.late].flatMap(({ outcomes }) => [...outcomes].filter(([, outcome]) => outcome === "unknown").map(([key]) => key));
    return [...new Set([...open().map(({ key }) => key), ...sent])];
  }

  /** Brings what an agent has stored, and what it has met on the way, to the screen. The window takes it like a change from elsewhere. */
  private async show<T>(run: AgentWrite<T>): Promise<void> {
    for (const [key, { value }] of run.sent) if (run.outcomes.get(key) !== "conflict") this.noteGiven("agent", key, value);
    const isShown = () => {
      if (this.running === run) this.running = null;
    };
    const keys = [...new Set([...run.sent.keys(), ...run.seen])];
    // Also without a write of its own: what others have stored meanwhile may have waited for this call.
    if (keys.length + this.news.size > 0) await this.enqueue(async () => {
      // Not before its turn, or news that waits already would show the artboards of this call one after the other.
      isShown();
      this.showTokens(run);
      await this.showStored(run);
      const stored = run.storedKeys();
      if (stored.every((key) => run.isShown(key, this.slots.get(key)))) this.note(run, stored);
      // What is shown now need not be read again. The person's next save would have to wait for that.
      for (const key of keys) if (!run.isShown(key, this.slots.get(key))) this.askAgain(key);
      await this.readNews();
      // Where the person has gone on editing, their save meets the newer version.
      if (keys.some((key) => this.news.has(key) && !this.held.has(key))) await this.save();
      await this.readNews();
    });
    isShown();
    // What the person has done meanwhile had to wait. Not every host tells this window of its own writes, which would start the save too.
    this.noteChange();
    // What has arrived after all, and the caller has no answer yet, belongs to the same step.
    let isLater = false;
    for (const [key, outcome] of run.outcomes) {
      if (outcome !== "unknown" || !holdsAll(key, run.sent.get(key)!, this.slots.get(key)?.value ?? null, run.author)) continue;
      run.arrived(key);
      isLater = true;
    }
    const isWhole = isLater && [...run.outcomes.values()].every((outcome) => outcome === "stored");
    if (isWhole) run.code = undefined;
    this.note(run, run.storedKeys());
    const unknown = [...run.outcomes].filter(([, outcome]) => outcome === "unknown");
    this.unknown = [...this.unknown, ...unknown.map(([key]) => ({ key, sent: run.sent.get(key)!, by: run.author, at: Date.now(), publish: () => this.note(run, [key]) }))].slice(-20);
    // Only after the step is there, because the change is on screen already and the person can undo.
    if (isWhole) await run.checkUses().catch(() => undefined);
  }

  /**
   * Notes these records of a call as its undo step. That has to happen as soon as they are on screen, or the person's next undo takes back
   * what they have done themselves. Records that come later go into the same step.
   */
  private note<T>(run: AgentWrite<T>, keys: readonly string[]): void {
    const fresh = keys.filter((key) => !run.noted.has(key));
    for (const key of fresh) run.noted.add(key);
    const step = fresh.length > 0 ? run.stepOf([...run.noted]) : null;
    if (!step) return;
    run.change!.publish(step, run.change!.changed.filter((id) => this.host.getDoc().nodes[id]), run.step);
    run.step = step;
  }

  /** Shows the design tokens of a call together with its artboards, or those would be without colours until the page list is read. */
  private showTokens<T>(run: AgentWrite<T>): void {
    const sent = run.sent.get(INDEX_KEY);
    const index = sent?.value && run.outcomes.get(INDEX_KEY) === "stored" ? parseIndex(sent.value) : null;
    const known = this.slots.get(INDEX_KEY)?.value ?? null;
    if (!sent || !index || !this.index || known !== (run.listed ? run.listed.was : sent.was) || this.isOutdated(INDEX_KEY, sent)) return;
    if (this.indexNeedsSave(surveyOf(this.host.getDoc(), this.slots)) || shallowEqual(index.tokens ?? {}, this.index.tokens ?? {}) || this.retiresShown(index)) return;
    this.take(INDEX_KEY, sent.value, sent.rev);
  }

  /** Whether a page list lacks design tokens that an artboard still uses whose newer version waits until the person has finished typing. */
  private retiresShown(index: IndexRecord): boolean {
    const gone = new Set(removedTokens(this.index?.tokens, index.tokens));
    const { nodes, frames } = this.host.getDoc();
    return gone.size > 0 && [...this.held].map((key) => key.slice(FRAME_PREFIX.length)).some((id) => frames[id] && subtreeIds(nodes, id).some((layer) => nodeTokens(nodes[layer]!, this.index?.tokens).some((name) => gone.has(name))));
  }

  /** Whether the storage has told of a newer version than the one that a call has stored. */
  private isOutdated(key: string, { value, rev }: Sent): boolean {
    const last = this.lastWrites.get(key);
    if (!last) return false;
    return value === null ? last.op === "set" && last.rev > (this.slots.get(key)?.rev ?? 0) : last.rev > rev;
  }

  private isBusy(key: string): boolean {
    return key.startsWith(FRAME_PREFIX) && Boolean(this.running?.sent.has(key));
  }

  /**
   * Shows the artboards that an agent of this window has stored, all at once. The layers are pointed out later, with the undo step. If
   * the person has gone on editing in them meanwhile, the change is made once more in what is on screen, so that both are there. Where
   * that does not fit, the person's edits meet it like a change from elsewhere.
   */
  private async showStored<T>(run: AgentWrite<T>): Promise<void> {
    const stored = [...run.sent].filter(([key]) => key.startsWith(FRAME_PREFIX) && run.outcomes.get(key) === "stored");
    const isEdited = (key: string) => this.slots.get(key)?.ref !== this.recordOf(this.host.getDoc(), key);
    for (let tries = 0; tries < 3; tries += 1) {
      // Not if this window has heard of a newer version already. An artboard that is deleted since would come back.
      if (stored.length === 0 || stored.some(([key, sent]) => (this.slots.get(key)?.value ?? null) !== sent.was || this.isOutdated(key, sent))) return;
      if (!stored.some(([key]) => isEdited(key))) {
        const built = this.compose(stored.map(([key, { value, rev }]) => ({ key, value, rev })));
        if (!this.disturbs(built.doc) && this.atRisk(built.doc).length === 0) this.apply({ ...built, changed: [] });
        return;
      }
      if (!run.isWhole || stored.some(([, { isShared }]) => isShared)) return;
      const screen = this.host.getDoc();
      const made = await run.remake(screen);
      if (!made || this.disturbs(made)) return;
      if (this.host.getDoc() === screen) return this.settleStored(made, stored);
    }
  }

  /** `made` holds the agent's change and edits of the person that are not stored yet. */
  private settleStored(made: CanvasDoc, stored: readonly (readonly [string, Sent])[]): void {
    const [nodes, frames] = [{ ...made.nodes }, { ...made.frames }];
    for (const [key, { value, rev }] of stored) {
      const record = value === null ? null : parseFrame(value);
      if (!record) {
        this.slots.delete(key);
        continue;
      }
      const { id } = record.frame;
      // A layer that came here with the change, and that the person has put somewhere else meanwhile, was moved once more.
      for (const { id: layer, moves = 0 } of Object.values(record.nodes)) {
        if (nodes[layer] && rootIdOf(made, layer) !== id && (nodes[layer].moves ?? 0) <= moves) nodes[layer] = { ...nodes[layer], moves: moves + 1 };
      }
      const layers = made.frames[id] ? subtreeIds(made.nodes, id) : [];
      const equal = (layer: string) => Boolean(record.nodes[layer]) && sameNode(record.nodes[layer]!, made.nodes[layer]!) && sameEdits(record.nodes[layer]!, made.nodes[layer]!);
      const isClean = frames[id] !== undefined && shallowEqual({ ...frames[id], rev: 0 }, { ...record.frame, rev: 0 }) && layers.length === Object.keys(record.nodes).length && layers.every(equal);
      if (isClean) frames[id] = { ...frames[id]!, rev: record.frame.rev };
      this.slots.set(key, { rev, value, ref: isClean ? frames[id] : null, record });
    }
    this.host.adopt({ ...made, nodes, frames }, []);
  }

  private noteGiven(who: "person" | "agent", key: string, value: string | null): void {
    const record = value !== null && key.startsWith(FRAME_PREFIX) ? parseFrame(value) : null;
    for (const node of Object.values(record?.nodes ?? {})) if (node.edits) this.given[who].set(node.id, node);
  }

  /** Whether `next` shows a layer without an edit that this window has stored in it, made by someone who did not know of that. */
  private isForgotten(who: "person" | "agent", next: CanvasDoc): boolean {
    const given = this.given[who];
    const { nodes } = this.host.getDoc();
    const isLost = Object.values(next.nodes).some((node) => (who === "agent" || node !== nodes[node.id]) && given.has(node.id) && !includesEdits(given.get(node.id)!, node, this[who === "agent" ? "agent" : "author"]));
    if (isLost) given.clear();
    return isLost;
  }

  /** `value` is what this window shows of `key` from now on. */
  private turnedUp(key: string, value: string | null): void {
    for (const run of this.landing) if (run.sent.has(key) && !run.noted.has(key) && holdsAll(key, run.sent.get(key)!, value, run.author)) this.note(run, [key]);
    const found = this.unknown.filter((item) => item.key === key && holdsAll(key, item.sent, value, item.by));
    if (found.length === 0) return;
    this.unknown = this.unknown.filter((item) => !found.includes(item));
    for (const { publish } of found) publish();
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
      void this.sweep();
    }, at - now);
  }

  private pause(delay: number): void {
    this.notBefore = Date.now() + delay;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.schedule(0);
  }

  private fail(error: unknown): void {
    if (error instanceof OutOfBudget) {
      this.host.onStatus({ state: "unsaved", detail: "Saving again in a moment" });
      this.pause(error.delay);
      return;
    }
    const code = errorCode(error);
    this.host.onStatus({ state: "error", detail: PROBLEMS[code] ?? `Not saved (${code})` });
    this.pause(RETRY_MS);
  }

  /** The status once nothing is left to do now. What was refused stays named until it fits. */
  private report(): void {
    const survey = surveyOf(this.host.getDoc(), this.slots);
    const refused = [...this.slots.values()].filter((slot) => slot.refused && this.stillRefused(slot.refused, survey)).map((slot) => slot.refused!.why);
    const isEdited = (key: string) => this.slots.get(key)?.ref !== this.recordOf(survey.doc, key);
    if (refused.length > 0) this.host.onStatus({ state: "error", detail: [...new Set(refused)].join(". ") });
    else if ([...this.held].some(isEdited)) this.host.onStatus({ state: "unsaved", detail: "Saving when you finish typing" });
    else {
      // Whatever it waits for, an artboard that differs from the stored one is not saved.
      const keys = new Set([...Object.keys(survey.doc.frames).map((id) => FRAME_PREFIX + id), ...[...this.slots.keys()].filter((key) => key.startsWith(FRAME_PREFIX)), ...[...(this.running?.sent.keys() ?? [])].filter((key) => key.startsWith(FRAME_PREFIX))]);
      this.host.onStatus([...keys].some(isEdited) ? { state: "unsaved" } : { state: "saved" });
    }
  }

  private indexFor(doc: CanvasDoc, { guests } = surveyOf(doc, this.slots)): IndexRecord {
    for (const key of this.slots.keys()) this.heard.add(key);
    const pages: CanvasPage[] = doc.pages.map((page) => {
      const frameIds = [...page.frameIds, ...(this.unreadable.get(page.id) ?? [])];
      // An artboard of someone else can be in the stored list before its own record arrives. It keeps its place there.
      const stored = this.index?.pages.find(({ id }) => id === page.id)?.frameIds ?? [];
      const coming = stored.filter((id) => !this.heard.has(FRAME_PREFIX + id) && !doc.frames[id] && !frameIds.includes(id));
      return { ...page, frameIds: coming.length === 0 ? frameIds : orderBack(frameIds, stored.filter((id) => frameIds.includes(id)), stored.filter((id) => frameIds.includes(id) || coming.includes(id))) };
    });
    // An artboard that keeps the only stored version of a layer is not named yet, or a reload would finish its deletion.
    const deletedFrames = [...this.slots.keys()].filter((key) => key.startsWith(FRAME_PREFIX) && !guests.has(key)).map((key) => key.slice(FRAME_PREFIX.length)).filter((id) => !doc.frames[id]);
    const tokens = doc.tokens === this.indexRef?.tokens ? doc.tokens : retainTokens(doc.tokens, this.index?.tokens,
      [...this.slots.values()].flatMap(({ record, ref }) => record && ref !== doc.frames[record.frame.id] ? [record.nodes] : []));
    const unwritten = [...this.unfinished].filter((id) => doc.frames[id]);
    return { name: doc.name, pages, tokens, deletedFrames, deletedAt: Object.fromEntries(deletedFrames.map((id) => [id, this.slots.get(FRAME_PREFIX + id)!.rev])), ...(unwritten.length > 0 ? { unwritten } : {}) };
  }

  private indexNeedsSave(survey: Survey): boolean {
    const { doc } = survey;
    const next = this.indexFor(doc, survey);
    if (next.tokens && Object.keys(next.tokens).length > MAX_TOKENS) return true;
    // The note goes as soon as the first save is through. Later it could bring back an artboard that was deleted.
    if (this.index?.unwritten?.length && !next.unwritten) return true;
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
      if (this.held.has(key) || this.isBusy(key)) return false;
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
    // If an artboard that is too large to be saved has a newer version as well, that is also open for the layers that the person has taken
    // out of it. Saved somewhere else, their edits would pass for ones that were made with knowledge of the other version.
    const waiting = [...this.slots].filter(([key, { refused, record, ref }]) => refused && record && this.news.has(key) && doc.frames[record.frame.id] && ref !== doc.frames[record.frame.id]);
    const clashing = new Set(waiting.flatMap(([, { record }]) => Object.keys(record!.nodes)));
    const settled = (id: string) => clashing.size === 0 || waiting.some(([key]) => key === FRAME_PREFIX + id) || !subtreeIds(doc.nodes, id).some((layer) => clashing.has(layer));
    const frames = [...first, ...[...edited].filter((id) => !first.has(id))].filter((id) => ready(id) && settled(id)).map((id) => FRAME_PREFIX + id);
    const comments = Object.keys(doc.comments).map((id) => COMMENT_PREFIX + id).filter((key) => this.slots.get(key)?.ref !== this.recordOf(doc, key));
    const keys = [
      ...(indexDirty && open(INDEX_KEY) ? [INDEX_KEY] : []),
      // Deleting makes room, so it comes first. An artboard with guests waits. Once they are stored it has none. One that the stored page
      // list notes as unwritten waits for a new list, because the next window would take it for unfinished.
      ...deletes.filter((key) => !guests.has(key) && open(key) && !this.index?.unwritten?.includes(key.slice(FRAME_PREFIX.length))),
      ...[...frames, ...comments].filter(open),
    ];
    // If a layer that was deleted here is stored in two artboards, the older version goes first. Else others would see it come back
    // there. The page list names the deleted artboards, so it waits for that too.
    const recordAt = (key: string) => this.slots.get(key)?.record;
    const olderThan = (key: string): string[] => {
      if (key === INDEX_KEY) return deletes.flatMap(olderThan);
      const gone = Object.keys(recordAt(key)?.nodes ?? {}).filter((layer) => !homes.has(layer));
      return gone.length === 0 ? [] : keys.filter((other) => other !== key && gone.some((layer) => recordAt(other)?.nodes[layer] && isNewerPlace(recordAt(key)!, recordAt(other)!, layer)));
    };
    return [...new Set(keys.flatMap((key) => [...olderThan(key), key]))];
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

  /** Whether all windows together have used what agents may use, so that a person's save still finds room. */
  private isCrowded(): boolean {
    const since = Date.now() - 60_000;
    this.allWrites = this.allWrites.filter((at) => at > since);
    return this.allWrites.length >= (this.storage.sharedWritesPerMinute ?? Number.POSITIVE_INFINITY) - KEPT_FOR_PEOPLE;
  }

  private waitForBudget(): number {
    const now = Date.now();
    this.writes = this.writes.filter((at) => now - at < 60_000);
    return this.writes.length < this.storage.writesPerMinute ? 0 : this.writes[0]! + 60_000 - now;
  }

  /** Whether agents have to wait, so that there is still room for what the person does in this window and in others. */
  private isSpent(): boolean {
    const { writesPerMinute } = this.storage;
    return this.waitForBudget() > 0 || this.writes.length >= writesPerMinute - Math.min(KEPT_IN_WINDOW, writesPerMinute / 4) || this.isCrowded();
  }

  /** Stores the images of `value` that are not there yet. An artboard must not refer to one that is missing. */
  private async upload(value: string, delay = () => this.waitForBudget()): Promise<void> {
    const missing = this.assets.missing(value);
    if (missing.length > 0) await this.assets.upload(missing, async (key, chunk) => {
      this.writes.push(Date.now());
      return (await withTimeout(this.storage.set(key, chunk))).rev;
    }, delay);
  }

  private async write(key: string, value: string | null, expectedRev: number | undefined): Promise<number> {
    // A page that goes away gets nothing done after a wait, so there is none without a reason.
    if (value !== null && this.assets.missing(value).length > 0) await this.upload(value);
    this.writes.push(Date.now());
    // The host would keep a copy of every refused write, also of one that merges or that is equal. `meet` decides about copies.
    const options = expectedRev === undefined ? undefined : { expectedRev, keepConflict: false };
    if (value === null) {
      const deleted = await withTimeout(this.storage.delete(key, options));
      if (!deleted && expectedRev !== undefined) throw conflictError();
      return 0;
    }
    const { rev } = await withTimeout(this.storage.set(key, this.assets.wire(value), options));
    this.confirmed.set(key, rev);
    const last = this.lastWrites.get(key);
    if (last?.rev === rev) this.ownSource = last.source;
    return rev;
  }

  /** A page that is leaving gets no answers any more, so it asks for nothing before it writes. */
  private async save(isLeaving = false): Promise<void> {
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
      if (value !== null && this.assets.isTooLarge(value)) {
        this.refuse(key, survey);
        continue;
      }
      if (!isLeaving && (await this.learnSources(key, survey))) continue;
      // Only from here on the record itself can have arrived although there was no answer.
      let isSent = false;
      try {
        if (value !== null && this.assets.missing(value).length > 0) await this.upload(value);
        isSent = true;
        const rev = await this.write(key, value, slot.rev);
        this.noteMoves(key, value);
        this.dropped ||= Object.keys(slot.record?.nodes ?? {}).some((layer) => FRAME_PREFIX + (survey.homes.get(layer) ?? "") !== key && survey.homes.has(layer));
        this.settleSlot(key, value, rev, ref, doc);
      } catch (error) {
        const code = errorCode(error);
        if (code === "conflict") await this.conflict(survey, key, value, ref);
        else if (code === "value_too_large") this.refuse(key, survey);
        else {
          if (value !== null && isSent && !REFUSALS.has(code)) this.slots.set(key, { ...slot, unclear: [...(slot.unclear ?? []), value].slice(-4) });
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

  /**
   * Looks once more at the artboards from which `key` takes layers over. Someone who moves a group stores it in its new artboard first. Until
   * the old one is read again, this window can show a layer that they have deleted in it, and it would come back with this save.
   * Answers whether there was something new, and then everything is open again.
   */
  private async learnSources(key: string, { doc }: Survey): Promise<boolean> {
    const frameId = key.slice(FRAME_PREFIX.length);
    if (!key.startsWith(FRAME_PREFIX) || !doc.frames[frameId] || !this.storage.optimistic) return false;
    const stored = this.slots.get(key)?.record?.nodes ?? {};
    const fresh = subtreeIds(doc.nodes, frameId).filter((id) => !stored[id]);
    for (const [other, slot] of [...this.slots]) {
      if (other === key || !fresh.some((id) => slot.record?.nodes[id])) continue;
      const there = await withTimeout(this.assets.reader.getWithRev(other));
      if ((there?.rev ?? 0) === slot.rev || this.held.has(other) || this.isBusy(other)) continue;
      const survey = surveyOf(this.host.getDoc(), this.slots);
      const ref = this.recordOf(survey.doc, other);
      if (slot.ref === ref) await this.receive({ key: other, rev: there?.rev ?? 0, op: there ? "set" : "delete", source: UNCLEAR });
      else await this.conflict(survey, other, this.valueOf(survey.doc, other, survey), ref);
      if (this.slots.get(other)?.rev !== slot.rev) return true;
    }
    return false;
  }

  /** `value` is stored under `key` now and was sent by the person's own save. Notes the layers that it has moved there. */
  private noteMoves(key: string, value: string | null): void {
    this.noteGiven("person", key, value);
    const record = value !== null && key.startsWith(FRAME_PREFIX) ? parseFrame(value) : null;
    const old = this.slots.get(key)?.record;
    for (const { id, moves = 0, parentId } of Object.values(record?.nodes ?? {})) {
      if (moves <= (old?.nodes[id]?.moves ?? 0)) continue;
      const taken = this.takenFrom.get(id);
      const from = [...this.slots].find(([other, slot]) => other !== key && slot.record?.nodes[id])?.[0] ?? taken;
      if (from || old?.nodes[id]) this.ownMoves.set(id, { moves, from: from ?? key, to: parentId });
      this.takenFrom.delete(id);
      if (taken) this.contested.add(id);
      else this.contested.delete(id);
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
    this.seeds.delete(key);
    if (value === null) {
      this.slots.delete(key);
      return;
    }
    if (key === INDEX_KEY) {
      this.index = parseIndex(value);
      this.unfinished = new Set(this.index?.unwritten);
      if (doc) this.indexRef = shallowEqual(doc.tokens ?? {}, this.index?.tokens ?? {}) ? doc : { ...doc, tokens: this.index?.tokens };
    }
    const record = key.startsWith(FRAME_PREFIX) ? parseFrame(value) : null;
    this.slots.set(key, { rev, value, ref, ...(record ? { record } : {}) });
    if (record) this.unfinished.delete(record.frame.id);
  }

  /** Someone else wrote `key` first. `survey` is of the document that `mine` was made from. */
  private async conflict(survey: Survey, key: string, mine: string | null, ref: unknown): Promise<void> {
    const { doc } = survey;
    const remote = await withTimeout(this.assets.reader.getWithRev(key));
    const theirs = remote?.value ?? null;
    const known = this.slots.get(key);
    if (remote && known && theirs === known.value) {
      // Only the revision is new. Nobody has changed anything.
      known.rev = remote.rev;
      return;
    }
    if (theirs === mine) {
      this.copies.finish([key]);
      this.noteMoves(key, mine);
      this.settleSlot(key, mine, remote?.rev ?? 0, ref, doc);
      return;
    }
    if (remote && this.slots.get(key)?.unclear?.includes(remote.value)) {
      this.copies.finish([key]);
      this.noteMoves(key, remote.value);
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
      if (key === INDEX_KEY && theirs) await this.learnFramesOf(theirs);
      this.mergeRecord(key, theirs, remote?.rev ?? 0);
      return;
    }
    await this.meet({ key, value: theirs, rev: remote?.rev ?? 0 });
  }

  /**
   * Someone else has stored a newer version of an artboard with unsaved edits. Text, styles, attributes and new layers of the
   * person go on top of it. If they have changed anything else, or there is any doubt, the version on screen is set aside as a copy
   * and theirs is taken over.
   */
  private async meet(entry: Entry): Promise<void> {
    const { key, value: theirs } = entry;
    const frameId = key.slice(FRAME_PREFIX.length);
    if (theirs !== null) await this.learnPageOf(theirs);
    const record = theirs === null ? null : parseFrame(theirs);
    for (const [layer, { from }] of this.ownMoves) if (from === key && this.slots.get(key)?.record?.nodes[layer] && !record?.nodes[layer]) this.contested.add(layer);
    const doc = this.host.getDoc();
    // Writing a copy takes time. If the person edits this artboard meanwhile, it meets the newer version once more.
    const untouched = () => this.host.getDoc().frames[frameId] === doc.frames[frameId];
    const { built, replaced = [] } = this.follow(this.compose([entry]), [entry]);
    const base = record && (baseOf(this.slots.get(key), record) ?? this.seeds.get(key) ?? null);
    const unclear = (this.slots.get(key)?.unclear ?? []).flatMap((value) => parseFrame(value) ?? []);
    const joined = base && doc.frames[frameId] ? joinEdits(doc, this.shownFrom(key, base), built.doc, (layer) => this.storedAt(layer, key), (layer) => unclear.some((sent) => sent.nodes[layer])) : null;
    // A layer that someone has edited and moved here since can have unsaved edits on top of theirs. Then theirs needs a copy first.
    const hides = theirs !== null && joined !== null && this.hidesStored(key, theirs, joined.doc);
    if (joined && base && !hides && this.atRisk(joined.doc, base).length === 0) {
      if (this.holds(key, joined.doc)) return;
      this.copies.finish([key]);
      this.apply({ ...built, doc: joined.doc }, [...replaced, ...joined.replaced]);
      this.turnedUp(key, theirs);
      return;
    }
    if (this.holds(key, built.doc)) return;
    const was = this.slots.get(key)?.record;
    if (joined?.doc === built.doc || (theirs === null && was && isUnedited(doc, this.shownFrom(key, was), (layer) => this.storedAt(layer, key)))) {
      // Nothing of the person is open here. Only what the newer version changes in other artboards has to be set aside.
      this.waitFor(key, await this.replace([entry], [], null, untouched));
      this.turnedUp(key, theirs);
      return;
    }
    // Layers that came from another artboard go back there, because the version that held them here is set aside. What
    // else changed in that artboard is set aside with it.
    const layers = new Set(subtreeIds(doc.nodes, frameId));
    const sources = [...this.slots].filter(([other, slot]) => other !== key && slot.record && slot.ref !== this.recordOf(doc, other) && Object.keys(slot.record.nodes).some((layer) => layers.has(layer))).map(([other]) => other);
    const mine = serializeOwn(doc, key);
    const isTwin = () => {
      const own = [...subtreeIds(doc.nodes, frameId)].filter((layer) => layer !== frameId && record?.nodes[layer]);
      return lookOf(mine!) === lookOf(theirs!) && (own.length === 0 || lookOf(mine!, true) === lookOf(theirs!, true));
    };
    if (sources.length === 0 && mine && theirs && isTwin()) {
      // Two windows made the same design under different IDs. There is nothing to choose between.
      this.waitFor(key, await this.replace([entry], [], null, untouched));
      return;
    }
    const entries = [entry, ...sources.map((other) => ({ key: other, value: this.slots.get(other)!.value, rev: this.slots.get(other)!.rev }))];
    this.waitFor(key, await this.replace(entries, [key, ...sources], theirs), sources);
  }

  /**
   * `record` as the document shows it. A layer that is stored in two artboards has the newest of both, and a layer that is stored
   * inside of a group follows it to the artboard where the group is shown. The person has not edited anything by that. A version with an
   * edit that the shown layer was made without does not count, or the two would pass for one after the other.
   */
  private shownFrom(key: string, record: FrameRecord): FrameRecord {
    const { nodes: shown } = this.host.getDoc();
    const inside = new Set(subtreeIds(shown, record.frame.id));
    const nodes = { ...record.nodes };
    for (const [other, slot] of this.slots) {
      if (other === key || !slot.record) continue;
      for (const id in slot.record.nodes) {
        const node = versionIn(slot.record, id);
        const here = nodes[node.id];
        if (shown[node.id] && lostEdits(node, shown[node.id]!).length > 0) continue;
        if (here) nodes[node.id] = mergeVersions(here, node);
        else if (inside.has(node.id) && shown[node.id]!.parentId === node.parentId) nodes[node.id] = { ...node, moves: shown[node.id]!.moves ?? 0 };
      }
    }
    return { ...record, nodes };
  }

  /** The highest count of moves with which an artboard other than `key` has this layer stored. null if none has it. */
  private storedAt(layer: string, key: string): number | null {
    const found = [...this.slots].flatMap(([other, { record }]) => (other !== key && record?.nodes[layer] ? [record.nodes[layer]!.moves ?? 0] : []));
    return found.length > 0 ? Math.max(...found) : null;
  }

  private compose(entries: readonly Entry[]): Built {
    const doc = this.host.getDoc();
    return composeUpdate(doc, this.slots, this.listed(), entries, doc.pages === this.indexRef?.pages);
  }

  /** The stored page list with the order of the artboards that the person has given them since. */
  private listed(): IndexRecord | null {
    return this.index && { ...this.index, pages: mergePageLists(this.index.pages, this.host.getDoc().pages, this.index.pages) };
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
    // The last save of a page that goes away can be what finds the newer version.
    if (Date.now() - this.leftAt < LEAVING_MS) this.keepHeld();
    return true;
  }

  /**
   * Artboards with an edit or a move of the person that `next` was made without. `base` is the version on which the artboard that was
   * just joined was edited. What the person has taken back there since does not count.
   */
  private atRisk(next: CanvasDoc, base?: FrameRecord, from = this.host.getDoc()): string[] {
    const { doc, homes } = surveyOf(from, this.slots);
    // Someone else can take a layer out of the list in which the person has just given it another place.
    const losesPlaceIn = (node: LayerNode, home: string) => {
      const slot = this.slots.get(FRAME_PREFIX + home);
      const was = slot?.ref === doc.frames[home] ? undefined : slot?.record?.nodes[node.id];
      return was !== undefined && !node.sourceId && !node.instanceOf && was.children !== node.children && movedItems(was.children, node.children).some((id) => next.nodes[id]?.parentId !== node.id);
    };
    const lost = (node: LayerNode) => {
      const now = next.nodes[node.id];
      const home = homes.get(node.id);
      if (!home) return false;
      if (!now) return home !== base?.frame.id && this.isOpenEdit(node, home, doc);
      const was = home === base?.frame.id ? base.nodes[node.id] : undefined;
      const counts = (field: string) => (!was || node.edits?.[field] === was.edits?.[field] || !same(read(node, field), read(was, field))) && !(field === "name" && isNamedByText(node) && now.text === node.text);
      return lostEdits(node, now, this.authors).some(counts) || losesOrder(node, now, this.authors) || losesPlaceIn(node, home) || (now.parentId !== node.parentId && this.isOpenMove(node, now, home));
    };
    // What the person has deleted, and what is not stored yet, can come back with a second stored version. If the group around it was taken
    // to another artboard before that, only that one shows the group without it.
    const isOpen = (id: string | undefined) => id !== undefined && doc.frames[id] !== undefined && this.slots.get(FRAME_PREFIX + id)?.ref !== doc.frames[id];
    const back = [...this.slots.values()].flatMap(({ record }) => (!record || record.frame.id === base?.frame.id ? [] : Object.values(record.nodes)
      .filter(({ id }) => !doc.nodes[id] && next.nodes[id] && !followsMaster(doc, record.nodes, id))
      .flatMap(({ parentId }) => [record.frame.id, homes.get(parentId ?? "")].filter(isOpen).map((id) => FRAME_PREFIX + id!))));
    return [...new Set([...Object.values(doc.nodes).filter(lost).map((node) => FRAME_PREFIX + homes.get(node.id)!), ...back])];
  }

  /**
   * `built` is the document with `entries` in it. If these hold layers that were taken out of an artboard with unsaved edits, the
   * text, styles and attributes that the person has set in them go along.
   */
  private follow(built: Built, entries: readonly Entry[]): { readonly built: Built; readonly replaced?: Replaced } {
    const { doc, homes } = surveyOf(this.host.getDoc(), this.slots);
    const baseOf = (id: string) => this.slots.get(FRAME_PREFIX + homes.get(id)!)?.record?.nodes[id];
    const theirs = new Map<string, LayerNode>();
    for (const { key, value } of entries) {
      for (const node of Object.values((value !== null && parseFrame(value)?.nodes) || {})) {
        const [mine, home] = [doc.nodes[node.id], homes.get(node.id)];
        if (!mine || !home || FRAME_PREFIX + home === key || (node.moves ?? 0) <= (mine.moves ?? 0) || this.slots.get(FRAME_PREFIX + home)?.ref === doc.frames[home]) continue;
        const was = baseOf(node.id);
        if (was && changedFields(was, mine).some((field) => field !== "children")) theirs.set(node.id, node);
      }
    }
    const joined = theirs.size > 0 ? followLayers(doc, built.doc, [...theirs.keys()].map((id) => doc.nodes[id]!), baseOf, (id) => theirs.get(id)) : null;
    return joined ? { built: { ...built, doc: joined.doc }, replaced: joined.replaced } : { built };
  }

  /** Whether the layer is new or was edited or moved here, and its artboard is not stored since. */
  private isOpenEdit(node: LayerNode, home: string, doc: CanvasDoc): boolean {
    const slot = this.slots.get(FRAME_PREFIX + home);
    if (slot?.ref === doc.frames[home]) return false;
    const was = slot?.record?.nodes[node.id];
    return was ? lostEdits(node, was).length > 0 || (!node.sourceId && (node.moves ?? 0) > (was.moves ?? 0)) : !node.sourceId;
  }

  /** Whether the person has moved the layer to where it is shown, and whoever has put it somewhere else may not have seen that. */
  private isOpenMove(node: LayerNode, now: LayerNode, home: string): boolean {
    const { moves = 0 } = node;
    const dirty = this.slots.get(FRAME_PREFIX + home)?.ref !== this.host.getDoc().frames[home];
    // Or it is stored nowhere at the moment: the artboard it came from has lost it, and where it has gone was not read yet.
    const known = this.storedAt(node.id, "");
    if (dirty && !node.sourceId && (known === null || moves > known)) return true;
    const own = this.ownMoves.get(node.id);
    // If someone else has moved the group around it since, it has a higher count, but it is still where the person has put it.
    return own !== undefined && own.moves <= moves && own.to === node.parentId && ((now.moves ?? 0) <= own.moves || this.contested.has(node.id) || (own.from !== FRAME_PREFIX + home && Boolean(this.slots.get(own.from)?.record?.nodes[node.id])));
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
      const { built, replaced } = aside.length === 0 ? this.follow(this.compose(entries), entries) : { built: this.compose(entries) };
      const wanted = new Map([...new Set([...aside, ...this.atRisk(built.doc)])].map((key) => [key, serializeOwn(doc, key)] as const));
      const large = [...wanted].filter(([, value]) => value !== null && this.assets.isTooLarge(value)).map(([key]) => key);
      if (large.length > 0) return large;
      const hidden = theirFrame !== null && Object.values(theirFrame.nodes).some((node) => built.doc.nodes[node.id] !== undefined && lostEdits(node, built.doc.nodes[node.id]!).length > 0);
      if (hidden) wanted.set(entries[0]!.key + THEIRS, theirs);
      for (const { key, value } of entries) if (value !== null && this.hidesStored(key, value, built.doc)) wanted.set(key + THEIRS, value);
      const behind = [...wanted].filter(([id, value]) => value !== null && !this.copies.isUpToDate(id, value));
      if (behind.length === 0) {
        // The person can have begun to type while the copies were written.
        if (entries[0] ? this.holds(entries[0].key, built.doc) : this.disturbs(built.doc)) return [];
        if (!allowed()) return [];
        if (wanted.size > 0) {
          // What is shown from now on lacks edits of the person. The count of the next ones starts from what is there, so under the
          // same name they could pass for those.
          this.author = createAuthor();
          this.authors.add(this.author);
        }
        this.apply({ ...built, doc: { ...built.doc, author: this.author } }, replaced);
        // One notice for each artboard. The copy of their version has one if there is none of the person's.
        const told = [...wanted].filter(([id, value]) => value !== null && !(id.endsWith(THEIRS) && wanted.get(id.slice(0, -THEIRS.length))));
        const notices = told.map(([id]): ConflictNotice => {
          const key = id.replace(THEIRS, "");
          return { frameId: key.slice(FRAME_PREFIX.length), name: this.nameOf(doc.frames[key.slice(FRAME_PREFIX.length)] ? doc : built.doc, key), copyKey: this.copies.keyOf(id), copyRev: this.copies.revOf(id) };
        });
        this.copies.finish(wanted.keys());
        for (const notice of notices) this.host.onConflict(notice);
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

  /**
   * Whether `next` shows an edit of the person where `value`, which is new under `key`, has another one in the same field, or another
   * place for the layer than an unsaved one. Of two edits that were made without each other only one can be shown. The person's can be
   * stored already, in the artboard to which the layer was moved here. Whoever made the other one may not see that.
   */
  private hidesStored(key: string, value: string, next: CanvasDoc): boolean {
    const { doc, homes } = surveyOf(this.host.getDoc(), this.slots);
    const known = this.slots.get(key)?.record?.nodes;
    return Object.values(parseFrame(value)?.nodes ?? {}).some((node) => {
      const [mine, now, home] = [doc.nodes[node.id], next.nodes[node.id], homes.get(node.id)];
      if (!mine || !now || !home) return false;
      const isOpen = this.isOpenEdit(mine, home, doc);
      const before = known?.[node.id];
      // They have given a layer another place in this list, and the person has taken it out of it without knowing that.
      const isTakenOut = (id: string) => doc.nodes[id] !== undefined && doc.nodes[id].parentId !== node.id && next.nodes[id]?.parentId !== node.id && (this.ownMoves.has(id) || this.isOpenEdit(doc.nodes[id], homes.get(id)!, doc));
      if (before && !node.sourceId && !node.instanceOf && !isAgents(node, "children") && movedItems(before.children, node.children).some(isTakenOut)) return true;
      if (isOpen && !before && !node.sourceId && now.parentId !== node.parentId) return true;
      // The person's move can be stored already, and someone else has moved the layer as often to another place. They may hear of it too late
      // to keep that themselves.
      const own = this.ownMoves.get(node.id);
      if (own && !before && own.to === now.parentId && now.parentId !== node.parentId && own.moves === (node.moves ?? 0)) return true;
      const lost = lostEdits(node, now).filter((field) => !same(read(node, field), read(now, field)));
      return lost.some((field) => (isOpen || this.authors.has(lastAuthor(now, field) ?? "")) && (!before || lostEdits(node, before).includes(field)));
    });
  }

  /** Page names, order and comment threads merge without loss, so they need no conflict copy. */
  private mergeRecord(key: string, remote: string | null, rev: number): void {
    const doc = this.host.getDoc();
    if (key === INDEX_KEY) {
      const theirs = remote ? parseIndex(remote) : null;
      if (theirs) {
        // A save whose answer got lost can have arrived, and the person can have taken it back since.
        const was = this.slots.get(key)?.value ?? null;
        const landed = (this.slots.get(key)?.unclear ?? []).findLast((value) => traceOf(key, { was, value }, remote).all);
        const base = landed ? parseIndex(landed) : this.index;
        const edited = landed !== undefined || this.indexNeedsSave(surveyOf(doc, this.slots));
        const pages = edited ? mergePageLists(base?.pages ?? [], doc.pages, theirs.pages) : theirs.pages;
        const name = edited && base && doc.name !== base.name ? doc.name : theirs.name;
        const tokens = edited ? mergeTokens(base?.tokens, doc.tokens, theirs.tokens) : theirs.tokens;
        const collision = edited && tokenConflict(base?.tokens, doc.tokens, theirs.tokens, tokens);
        if (collision) {
          this.news.set(key, { key, op: "set", rev, source: "conflict" });
          this.refuse(key, surveyOf(doc, this.slots), `Design token "${collision}" changed elsewhere. Undo your token change and try again`);
          return;
        }
        const next = { ...doc, name, pages, tokens };
        if (this.holds(key, inIndexOrder(repairTree(next), { ...theirs, pages }))) return;
        this.index = theirs;
        this.adoptPages(next, !edited);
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

  /** Finds out which saves have arrived although their answer got lost, before anything else is compared with what is stored. */
  private async clearUp(): Promise<void> {
    for (const [key, { unclear }] of [...this.slots]) {
      if (!unclear || !key.startsWith(FRAME_PREFIX) || ![...this.news.keys()].some((other) => other !== key)) continue;
      const there = await withTimeout(this.assets.reader.getWithRev(key));
      if (!there || !this.slots.get(key)?.unclear?.includes(there.value)) continue;
      this.noteMoves(key, there.value);
      this.settleSlot(key, there.value, there.rev, null, null);
    }
  }

  private async readNews(): Promise<void> {
    if (this.news.size === 0) return;
    await this.clearUp();
    for (const [key, event] of [...this.news]) {
      if (this.held.has(key) || this.isBusy(key)) continue;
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
    if (slot && this.storage.optimistic && event.op === "set" && event.source !== UNCLEAR && event.rev <= slot.rev) return true;
    const remote = await withTimeout(this.assets.reader.getWithRev(key));
    const value = remote?.value ?? null;
    if (value === (slot?.value ?? null)) {
      if (slot && remote) slot.rev = remote.rev;
      this.turnedUp(key, value);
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
    if (dirty && key.startsWith(FRAME_PREFIX)) {
      // Without revisions nothing refuses the pending save, and it would write over the newer version. So the two meet here.
      const survey = surveyOf(doc, this.slots);
      await this.conflict(survey, key, this.valueOf(survey.doc, key, survey), this.recordOf(survey.doc, key));
      return !this.held.has(key);
    }
    if (!value || !key.startsWith(FRAME_PREFIX)) {
      const index = key === INDEX_KEY && value ? parseIndex(value) : null;
      if (index && slot?.unclear) {
        this.mergeRecord(key, value, remote?.rev ?? 0);
        if (this.pending().includes(key)) this.schedule(0);
        return !this.held.has(key);
      }
      if (index && this.retiresShown(index)) {
        this.held.add(key);
        return false;
      }
      if (index && this.holds(key, this.withPages(index))) return false;
      if (key.startsWith(FRAME_PREFIX) && this.holds(key, this.compose([{ key, value, rev: 0 }]).doc)) return false;
      this.take(key, value, remote?.rev ?? 0);
      this.turnedUp(key, value);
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
    if (replaced) this.turnedUp(key, value);
    return replaced;
  }

  /** An artboard can arrive before the page list that names its page. */
  private async learnPageOf(value: string): Promise<void> {
    const pageId = parseFrame(value)?.frame.pageId;
    if (!pageId || this.host.getDoc().pages.some((page) => page.id === pageId)) return;
    const stored = await withTimeout(this.assets.reader.getWithRev(INDEX_KEY));
    if (stored) this.mergeRecord(INDEX_KEY, stored.value, stored.rev);
  }

  /** Reads the artboards that a page list names and this window has not heard of yet. Else their place in the list would be lost. */
  private async learnFramesOf(list: string): Promise<void> {
    for (const id of parseIndex(list)?.pages.flatMap((page) => page.frameIds) ?? []) {
      const key = FRAME_PREFIX + id;
      if (this.slots.has(key) || this.host.getDoc().frames[id]) continue;
      const there = await withTimeout(this.assets.reader.getWithRev(key));
      if (there && parseFrame(there.value)) await this.receive({ key, rev: there.rev, op: "set", source: "list" });
    }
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

  private apply({ slots, doc, changed, problem }: Built, replaced?: Replaced): void {
    for (const key of slots.keys()) this.seeds.delete(key);
    this.noteTaken(slots);
    if (this.indexRef?.pages === this.host.getDoc().pages) this.indexRef = { ...this.indexRef, pages: doc.pages };
    this.slots = slots;
    for (const { record } of slots.values()) if (record) this.unfinished.delete(record.frame.id);
    // A conflicting frame may win with references to a name being retired.
    const tokens = doc.tokens === this.indexRef?.tokens ? doc.tokens : retainTokens(doc.tokens, this.index?.tokens, [doc.nodes]);
    if (this.isForgotten("person", doc)) {
      this.author = createAuthor();
      this.authors.add(this.author);
    }
    this.host.adopt({ ...doc, tokens, author: this.author }, changed, replaced);
    if (problem) this.host.onStatus({ state: "error", detail: problem });
  }

  /** Notes the layers that are missing in newer versions of artboards, if the person has moved them somewhere else and that is not stored yet. */
  private noteTaken(slots: ReadonlyMap<string, Slot>): void {
    const { nodes } = this.host.getDoc();
    for (const [key, { record: old }] of this.slots) {
      const record = slots.get(key)?.record;
      if (!old || record === old) continue;
      for (const { id, moves = 0 } of Object.values(old.nodes)) {
        const now = nodes[id];
        if (!record?.nodes[id] && now && !now.sourceId && (now.moves ?? 0) > moves && this.storedAt(id, key) === null) this.takenFrom.set(id, key);
      }
    }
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
    const next = inIndexOrder(repairTree(doc), this.index && { ...this.index, pages: doc.pages }, asStored);
    followFrames(this.slots, doc, next);
    if (asStored) this.indexRef = next;
    this.host.adopt(next, []);
  }
}
