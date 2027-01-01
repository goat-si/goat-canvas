import {
  baseOf, type Built, composeUpdate, type Entry, inIndexOrder, nodeTokens, readDocument, type Refusal, retainTokens,
  type Slot, type Survey, surveyOf, tokenConflict,
} from "./syncRecords.ts";
import { unlikeMaster } from "../core/components.ts";
import { diffDocs, type HistoryEntry, repairTree, type Replaced } from "../core/history.ts";
import {
  COMMENT_PREFIX, FRAME_PREFIX, type FrameRecord, GONE_LAYERS, INDEX_KEY, type IndexRecord, mergePageLists, mergeTokens, parseComment, parseFrame, parseIndex,
  serializeComment, serializeFrame, serializeIndex,
} from "../core/records.ts";
import { MAX_TOKENS } from "../core/tokens.ts";
import { changedNodes, orderBack, rootIdOf, sameNode, shallowEqual, subtreeIds } from "../core/tree.ts";
import { changedFields, createAuthor, includesEdits, knowsEdit, losesOrder, lostEdits, read, same, sameEdits } from "../core/versions.ts";
import type { CanvasDoc, CanvasPage, LayerNode } from "../core/types.ts";
import { ConflictCopies, THEIRS, withTimeout } from "./conflictCopies.ts";
import { completeRestore } from "./restore.ts";
import { lookOf, type RestoreConflictResult } from "./conflicts.ts";
import { followLayers, joinEdits } from "./join.ts";
import { packSteps, unpackSteps, withoutHalf } from "./repair.ts";
import { ANSWER_MS, ATTEMPTS, type Call, type Change, REFUSALS, Rejected, SENDS, StoreError } from "./transaction.ts";
import { type Sent, stepOf, traceOf } from "./trace.ts";
import { GONE_MS, Occupied, type Plan, Turn, TURN_KEY } from "./turn.ts";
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
/** How long a call waits before it looks again whether another agent's change has come to its end. */
const TURN_MS = 120;
/** The source of a notice that this window has given itself, because it does not know what is stored. */
const UNCLEAR = "unclear";
/** Another agent has taken the turn over, because this window was too slow. It takes back what this one has written. */
const LOST = Symbol("lost");

/** The local version of an artboard for a conflict copy: what a person sees, without guests. */
const serializeOwn = (doc: CanvasDoc, key: string) => serializeFrame(doc, key.slice(FRAME_PREFIX.length));

const byteLength = (text: string) => new TextEncoder().encode(text).length;

type Prepare<T> = (doc: CanvasDoc, stored: boolean) => Promise<Change<T>>;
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
  readonly written: Map<string, Sent & { readonly sure: boolean }>;
  /** For each artboard written so far the layers that came into it from another one, as they were there. */
  readonly moved: Map<string, readonly LayerNode[]>;
  /** The change as it was when this run has begun, and each time it was made anew. */
  readonly steps: HistoryEntry[];
  /** Whether this run holds the turn. */
  inTurn: boolean;
}

/** Whether someone has deleted the layer from this artboard, in the place where `node` has it. */
const isGone = ({ gone }: FrameRecord, { id, moves = 0 }: LayerNode) => (gone?.[id] ?? -1) >= moves;

/** The components in which this layer is. */
function mastersOf(doc: CanvasDoc, id: string): string[] {
  const found: string[] = [];
  for (let at = doc.nodes[id]; at; at = at.parentId ? doc.nodes[at.parentId] : undefined) if (at.component) found.push(at.id);
  return found;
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
  /** Every record that this window has known so far. */
  private readonly heard = new Set<string>();
  private index: IndexRecord | null = null;
  /** The index fields that hold no edit of this client beyond the stored index. */
  private indexRef: Pick<CanvasDoc, "pages" | "name" | "tokens"> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = 0;
  private watch: ReturnType<typeof setTimeout> | undefined;
  /** No save starts by itself before this time, because the budget is used up or the storage asked for a pause. */
  private notBefore = 0;
  private writes: number[] = [];
  private stopListening: () => void = () => {};
  /** The newest change of each key that still has to be looked at. */
  private readonly news = new Map<string, StorageChange>();
  private readonly copies: ConflictCopies;
  private readonly turn: Turn;
  private readonly drafts = new WeakMap<object, ConflictCopies>();
  private author = createAuthor();
  /** All names that the person has had in this window. */
  private readonly authors = new Set([this.author]);
  /** Agents in this window edit under a name of their own, so that their edits never pass for the person's. */
  private agent = createAuthor();
  private started = false;
  private stopped = false;
  /** False while a change for a caller is written. Its page list must not promise a deletion that may still be refused. */
  private announcesDeletes = true;
  /** What is stored apart from a change that is on its way. */
  private settled: ReadonlyMap<string, Slot> | null = null;
  /** Artboards whose newer version waits, because it would take the place away in which a person is typing. */
  private readonly held = new Set<string>();
  /** The moves between artboards that the person has made in this window and that are stored, with the artboard each came from. */
  private readonly ownMoves = new Map<string, { readonly moves: number; readonly from: string }>();
  /** Layers from `ownMoves` that someone else has taken out of the same artboard at the same moment. */
  private readonly contested = new Set<string>();

  /** Whether a save has dropped the second stored version of a layer. What came from it is still on screen. */
  private dropped = false;
  /** Changes for callers that are stored, or may be, and are not shown yet. */
  private expected: readonly { readonly sent: Map<string, Sent>; readonly found: Map<string, Sent>; readonly change: Change<unknown>; readonly by: string }[] = [];

  constructor(storage: CanvasStorage, host: SyncHost) {
    this.storage = storage;
    this.host = host;
    this.copies = new ConflictCopies(storage, (key, value, rev) => this.write(key, value, rev));
    this.turn = new Turn(storage, (key, value, rev) => this.write(key, value, rev));
  }

  /** Reads everything. Throws when the storage cannot be read, and then nothing may be written either. */
  async load(): Promise<LoadResult> {
    // Listening starts before reading, so that a change in between is not missed.
    this.stopListening();
    this.stopListening = this.storage.onChange((event) => {
      if (event.key === TURN_KEY && event.op === "set") {
        this.turn.notice(event.rev);
        this.watchTurn();
      }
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
    void this.enqueue(async () => {
      if (this.storage.optimistic && (await this.turn.look()) !== "free") this.watchTurn();
    });
    if (this.news.size > 0) void this.enqueue(() => this.readNews());
    if (this.pending().length === 0) this.report();
    else this.noteChange();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.watch);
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
    const work = this.inTurn(prepare, call);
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

  /** Runs the change, again and again while another agent's change is on its way. Nothing else in this window has to wait for that. */
  private async inTurn<T>(prepare: Prepare<T>, call: Call): Promise<T> {
    for (;;) {
      const step = this.chain.then(() => this.attempt(prepare, call));
      this.chain = step.then(() => this.rest(), (error) => this.rest(error instanceof Occupied ? undefined : error));
      try {
        return await step;
      } catch (error) {
        if (!(error instanceof Occupied)) throw error;
      }
      let found: Awaited<ReturnType<Turn["look"]>>;
      do {
        await new Promise((resolve) => setTimeout(resolve, TURN_MS));
        found = await this.turn.look().catch(() => "held");
        if (found === "gone") await this.enqueue(() => this.repair());
      } while (found !== "free" && call.open && !this.stopped);
    }
  }

  /** Someone has taken the turn. If nothing more is heard of them, this window takes their change back, also if it has no agent. */
  private watchTurn(): void {
    if (this.stopped || !this.storage.optimistic) return;
    clearTimeout(this.watch);
    this.watch = setTimeout(() => void this.enqueue(async () => {
      const found = await this.turn.look();
      if (found === "gone") await this.repair();
      if (found !== "free" && !this.turn.isHeld) this.watchTurn();
    }), GONE_MS + 100);
  }

  /** Takes over the turn of a holder that is gone. If only a part of its change is stored, that is taken back. */
  private async repair(): Promise<void> {
    const plan = await this.turn.takeOver();
    if (!plan) return;
    try {
      // The holder can wake up at any time. None of its writes fits any more once its records have a new revision.
      for (const key of plan.keys) await this.moveOn(key);
      const steps = unpackSteps(plan.steps);
      const call: Call = { open: true, sent: false, losses: 0 };
      await this.attempt(async (doc) => {
        const { doc: next, changed } = withoutHalf(doc, steps, (id) => this.wasWritten(id, plan.turn));
        return { value: null, label: "", doc: next, keys: [], ids: [], fixed: [], objection: () => null, publish: (done) => void (done && this.host.adopt(done, changed)) };
      }, call);
      await this.turn.give();
    } catch (error) {
      // The record stays, so that this is tried again, here or in another window.
      this.turn.drop();
      if (!(error instanceof StoreError || error instanceof Rejected || error instanceof Occupied)) throw error;
    }
  }

  /** Whether an artboard was written in this turn. One that is gone was deleted in it if the page list still names it, because a person stores that first. */
  private wasWritten(id: string, turn: string): boolean {
    const slot = this.slots.get(FRAME_PREFIX + id);
    return slot?.record ? slot.record.turn === turn : Boolean(this.index?.pages.some(({ frameIds }) => frameIds.includes(id)));
  }

  /** Gives a record a new revision and leaves it as it is. */
  private async moveOn(key: string): Promise<void> {
    for (let tries = 0; tries < SENDS; tries += 1) {
      const there = await withTimeout(this.storage.getWithRev(key));
      this.askAgain(key);
      if (!there) return;
      try {
        await this.write(key, there.value, there.rev);
        return;
      } catch (error) {
        // Whoever was faster has given it a new revision. That can have been the old holder, so it is looked at once more.
        if (errorCode(error) !== "conflict") throw error;
      }
    }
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
      const waits = touched.filter((key) => this.held.has(key));
      if (waits.length > 0) {
        const named = waits.filter((key) => change.fixed.includes(key.slice(FRAME_PREFIX.length)));
        throw named.length > 0 ? new StoreError("overtaken", undefined, named, await this.revsOf(named)) : new StoreError("refused", "typing");
      }
      let end: End<T>;
      try {
        end = change.doc === screen ? await this.confirm(change, screen) : await this.storeAll(prepare, call, change, screen);
      } catch (error) {
        // The caller hears the revisions that are on screen from now on.
        if (error instanceof StoreError && (error.problem === "overtaken" || error.problem === "partly")) await this.readNews();
        throw error;
      }
      if ("value" in end) return end.value;
      call.losses += 1;
      this.news.set(end.newer.key, end.newer);
    }
    await this.readNews();
    throw new StoreError("contended");
  }

  /** The revisions of these artboards as they are stored. null for one that is gone. */
  private async revsOf(keys: readonly string[]): Promise<Record<string, number | null>> {
    const found = await Promise.all(keys.map(async (key) => [key.slice(FRAME_PREFIX.length), parseFrame((await withTimeout(this.storage.getWithRev(key)))?.value ?? "")?.frame.rev ?? null] as const));
    return Object.fromEntries(found);
  }

  /** What `prepare` makes of `base`. The same document comes back if nothing has to be changed. `stored` says that the change is stored already. */
  private async prepared<T>(prepare: Prepare<T>, base: CanvasDoc, stored = false): Promise<Change<T>> {
    const ready = { ...base, author: this.agent };
    const change = await prepare(ready, stored).catch((error) => Promise.reject(new Rejected(error)));
    return change.doc === ready ? { ...change, doc: base } : change;
  }

  /** Nothing has to be changed. That is only true if the storage says the same as the screen. */
  private async confirm<T>(change: Change<T>, screen: CanvasDoc): Promise<End<T>> {
    const newer = await this.findNewer({ base: screen, change, written: new Map() });
    if (newer instanceof Error) throw newer;
    if (newer) return { newer };
    if (change.keys.some((key) => this.slots.get(key)?.ref !== this.recordOf(screen, key))) throw new StoreError("refused", "not_complete");
    // What looks as if it were done already can be half of a change that is taken back a moment later.
    if (this.storage.optimistic && !this.turn.isHeld) await this.whenFree();
    return { value: change.value };
  }

  private async whenFree(): Promise<void> {
    if ((await this.turn.look()) !== "free") throw new Occupied();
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
    const run: Run<T> = { screen, base: screen, change, slots: this.slots, others: new Set(), joined: new Map(), changed: new Set(), written: new Map(), moved: new Map(), steps: [], inTurn: false };
    const restore = (unknown: Iterable<string>) => {
      this.announcesDeletes = true;
      this.settled = null;
      this.slots = origin.slots;
      this.index = origin.index;
      this.indexRef = origin.indexRef;
      for (const key of [...unknown, ...run.joined.keys()]) this.askAgain(key);
    };
    this.settled = origin.slots;
    this.slots = new Map(origin.slots);
    this.announcesDeletes = false;
    run.others = this.othersIn(run);
    const giveWay = async (): Promise<never> => {
      await this.removeNew(run);
      this.agent = createAuthor();
      restore(run.written.keys());
      call.losses += 1;
      throw new Occupied();
    };
    let obstacle: Awaited<ReturnType<DocSync["writeAll"]>>;
    try {
      obstacle = await this.writeAll(run, prepare, call);
      if (obstacle === null && run.inTurn) {
        // Only now the change counts. Until then the next one in turn would have taken it back.
        const end = await this.turn.give();
        if (end === "unknown") throw new StoreError("unconfirmed");
        if (end === "lost") obstacle = LOST;
      }
    } catch (error) {
      restore(run.written.keys());
      this.expect(run);
      // Nobody knows how much of it is stored. The record of the turn stays, so that no half of it is left.
      if (run.inTurn && run.written.size > 0) this.turn.drop();
      else if (run.inTurn) void this.turn.give();
      throw error;
    }
    if (obstacle === LOST) return giveWay();
    if (obstacle) {
      if (run.inTurn && run.written.size > 0 && !(await this.turn.keep())) return giveWay();
      const left = run.written.size > 0 ? await this.takeBack(run, call, origin.slots) : { stuck: [], named: [] };
      if (run.inTurn && (await this.turn.give()) === "lost" && run.written.size > 0) {
        restore(left.stuck);
        throw new StoreError("unconfirmed");
      }
      // Someone can have seen what was there for a moment. The next change must not pass for that one.
      if (run.written.size > 0) this.agent = createAuthor();
      restore(left.stuck);
      if (left.named.length > 0) throw new StoreError("partly", undefined, left.named);
      call.sent = false;
      if (obstacle instanceof Error) throw obstacle;
      return { newer: obstacle };
    }
    if (this.host.getDoc() === screen && !this.disturbs(run.change.doc)) {
      this.announcesDeletes = true;
      this.settled = null;
      if (run.base !== screen) this.host.adopt({ ...run.base, author: screen.author }, [...run.changed]);
      run.change.publish({ ...run.change.doc, author: screen.author }, diffDocs(run.base, run.change.doc, run.change.label));
      return { value: run.change.value };
    }
    const landed = [...run.written.keys()].map((key): Entry => ({ key, value: this.slots.get(key)?.value ?? null, rev: this.slots.get(key)?.rev ?? 0 }));
    restore([]);
    await this.show(run, prepare, landed);
    return { value: run.change.value };
  }

  /**
   * Brings a stored change to a screen on which the person has gone on editing. What others have stored comes first. Then the same
   * operations run on the document of the person, so that their unsaved edits stay what they are.
   */
  private async show<T>(run: Run<T>, prepare: Prepare<T>, landed: readonly Entry[]): Promise<void> {
    for (const entry of run.joined.values()) {
      const doc = this.host.getDoc();
      const edited = entry.key === INDEX_KEY ? this.indexNeedsSave(surveyOf(doc, this.slots)) : this.slots.get(entry.key)?.ref !== this.recordOf(doc, entry.key) && this.slots.has(entry.key);
      if (entry.key === INDEX_KEY) this.mergeRecord(entry.key, entry.value, entry.rev);
      else if (edited) await this.meet(entry);
      else if (!this.holds(entry.key, this.compose([entry]).doc)) await this.replace([entry]);
    }
    for (let tries = 0; tries < ATTEMPTS && ![...run.joined.keys()].some((key) => this.held.has(key)); tries += 1) {
      const now = this.host.getDoc();
      const again = await this.prepared(prepare, now, true).catch(() => null);
      if (this.host.getDoc() !== now) continue;
      if (!again || this.disturbs(again.doc)) break;
      const doc = this.settleLanded(landed, again.doc);
      run.change.publish({ ...doc, author: now.author }, diffDocs(now, doc, run.change.label));
      return;
    }
    // It does not go together with what the person is doing. So it comes in like a change from another window.
    for (const { key } of landed) this.askAgain(key);
    this.expect(run);
  }

  /** Marks what a call has stored as saved. An artboard that shows more than that still has to be saved. */
  private settleLanded(landed: readonly Entry[], doc: CanvasDoc): CanvasDoc {
    const frames = { ...doc.frames };
    const nodes = { ...doc.nodes };
    const next = { ...doc, frames, nodes };
    for (const { key, value, rev } of landed) {
      const record = key.startsWith(FRAME_PREFIX) && value !== null ? parseFrame(value) : null;
      // What the call has taken to this artboard and the person has put somewhere else meanwhile was moved once more than the call knew.
      for (const { id: layer, moves = 0 } of Object.values(record?.nodes ?? {})) {
        if (nodes[layer] && rootIdOf(doc, layer) !== record!.frame.id && (nodes[layer].moves ?? 0) <= moves) nodes[layer] = { ...nodes[layer], moves: moves + 1 };
      }
      if (!record) {
        this.settleSlot(key, value, rev, key.startsWith(COMMENT_PREFIX) && this.valueOf(doc, key) === value ? this.recordOf(doc, key) : null, null);
        continue;
      }
      const { id } = record.frame;
      const equal = (layer: string) => Boolean(record.nodes[layer]) && sameNode(record.nodes[layer]!, doc.nodes[layer]!) && sameEdits(record.nodes[layer]!, doc.nodes[layer]!);
      const same = frames[id] && shallowEqual({ ...frames[id], rev: 0 }, { ...record.frame, rev: 0 }) && subtreeIds(doc.nodes, id).every(equal) && Object.keys(record.nodes).every((layer) => doc.nodes[layer]);
      if (same) frames[id] = { ...frames[id]!, rev: record.frame.rev };
      this.slots.set(key, { rev, value, ref: same ? frames[id] : null, record });
    }
    if (landed.some(({ key }) => key === INDEX_KEY) && !this.indexNeedsSave(surveyOf(next, this.slots))) this.indexRef = next;
    return next;
  }

  /** Reads this record again with the next news, also if no news of it comes. */
  private askAgain(key: string): void {
    this.news.set(key, { key, rev: Math.max(this.news.get(key)?.rev ?? 0, (this.slots.get(key)?.rev ?? 0) + 1), op: "set", source: UNCLEAR });
  }

  /** Notes a change that is stored, or may be, and is not shown yet. When it turns up it gets its undo step. */
  private expect<T>({ written, change }: Run<T>): void {
    const sent = new Map([...written].filter(([key, { value }]) => key.startsWith(FRAME_PREFIX) && value !== null));
    if (sent.size > 0) this.expected = [...this.expected, { sent, found: new Map<string, Sent>(), change, by: this.agent }].slice(-10);
  }

  /** `value` is what this window shows of the artboard `key` from now on. */
  private turnedUp(key: string, value: string | null): void {
    const nodes = value === null ? {} : parseFrame(value)?.nodes ?? {};
    for (const { sent, found, by } of this.expected) {
      const item = sent.get(key);
      if (!item || !traceOf(key, item, value).all) continue;
      // Someone else can have done the same. Only what has the agent's mark is the agent's.
      const ours = Object.values(parseFrame(item.value!)?.nodes ?? {}).every((node) => !nodes[node.id] || includesEdits(node, nodes[node.id]!, by));
      if (!ours) continue;
      found.set(key, item);
      sent.delete(key);
    }
  }

  private settleExpected(): void {
    for (const { sent, found, change } of this.expected) {
      if (found.size === 0 || [...sent.keys()].some((key) => this.news.has(key))) continue;
      change.publish(null, stepOf(found, change.label));
      found.clear();
    }
    this.expected = this.expected.filter(({ sent, found }) => sent.size + found.size > 0);
  }

  /**
   * Puts back what was there before the change. `stuck` are the records that someone has to read again, and `named` those in
   * which a part of the change is left.
   */
  private async takeBack<T>(run: Run<T>, call: Call, origin: Map<string, Slot>): Promise<{ readonly stuck: string[]; readonly named: string[] }> {
    const stuck: string[] = [];
    const named: string[] = [];
    const before = surveyOf(run.base, run.slots);
    const needed = await this.neededByOthers(run).catch(() => new Set(run.written.keys()));
    const deleted = await this.deletedSince(run).catch(() => new Set<string>());
    for (const [key, sent] of [...run.written].reverse()) {
      const old = run.slots.get(key);
      // A layer that came from another artboard stays. Someone who has seen it here may have let go of it there. But it goes
      // back to its old count of moves, so that it is shown wherever else it was stored.
      const guests = (run.moved.get(key) ?? []).filter((node) => !deleted.has(node.id));
      // Without leftovers of layers that are shown in another artboard. If that is deleted meanwhile, they would appear here.
      const clean = old && key.startsWith(FRAME_PREFIX) && old.ref === this.recordOf(run.base, key) ? serializeFrame(run.base, key.slice(FRAME_PREFIX.length), before.guests.get(key), old.record) : null;
      const value = guests.length > 0 ? serializeFrame(run.base, key.slice(FRAME_PREFIX.length), guests) : clean ?? old?.value ?? null;
      const possible = sent.sure && !needed.has(key) && (guests.length === 0 || value !== null);
      const put = possible ? await this.put(call, key, value, this.slots.get(key)?.rev ?? 0).catch(() => null) : null;
      if (put && !("newer" in put) && guests.length === 0) {
        if (run.joined.has(key)) continue;
        const record = value !== null && key.startsWith(FRAME_PREFIX) ? parseFrame(value) : null;
        if (old) origin.set(key, { ...origin.get(key)!, rev: put.rev, value, ...(record ? { record } : {}) });
        else origin.delete(key);
        continue;
      }
      stuck.push(key);
      // Someone else can have removed it already. Then nothing of it is left.
      const there = await withTimeout(this.storage.getWithRev(key)).catch(() => undefined);
      if (there === undefined || guests.length > 0 || traceOf(key, sent, there?.value ?? null).some) named.push(key);
    }
    const back = [...run.written].filter(([key, sent]) => key.startsWith(FRAME_PREFIX) && sent.value === null && !stuck.includes(key)).map(([key]) => key.slice(FRAME_PREFIX.length));
    if (back.length > 0 && !(await this.listAgain(call, back, run.slots.get(INDEX_KEY)?.value ?? null).catch(() => false))) named.push(INDEX_KEY);
    for (const key of await this.carriedOn(run).catch(() => [])) if (!named.includes(key)) named.push(key);
    return { stuck, named };
  }

  /** The layers that this change has taken to another artboard and that someone else has deleted where they were. */
  private async deletedSince<T>({ base, screen, moved }: Run<T>): Promise<Set<string>> {
    const nodes = [...moved.values()].flat();
    const keys = [...new Set(nodes.map((node) => FRAME_PREFIX + (rootIdOf(base, node.id) ?? rootIdOf(screen, node.id))))];
    const records = await Promise.all(keys.map(async (key) => parseFrame((await withTimeout(this.storage.getWithRev(key)))?.value ?? "")));
    return new Set(nodes.filter((node) => records.some((record) => record && isGone(record, node))).map(({ id }) => id));
  }

  /** These artboards were gone for a moment. Someone else can have stored a page list without them since. Gives them their place again. */
  private async listAgain(call: Call, frames: readonly string[], before: string | null): Promise<boolean> {
    const old = parseIndex(before ?? "");
    for (let tries = 0; tries < SENDS; tries += 1) {
      const there = await withTimeout(this.storage.getWithRev(INDEX_KEY));
      const index = there && parseIndex(there.value);
      if (!old || !index) return true;
      const pages = index.pages.map((page) => {
        const was = old.pages.find(({ id }) => id === page.id)?.frameIds ?? [];
        const missing = frames.filter((id) => was.includes(id) && !index.pages.some(({ frameIds }) => frameIds.includes(id)));
        return missing.length === 0 ? page : { ...page, frameIds: orderBack(was.filter((id) => page.frameIds.includes(id) || missing.includes(id)), was.filter((id) => page.frameIds.includes(id)), page.frameIds) };
      });
      if (pages.every((page, i) => page === index.pages[i])) return true;
      const put = await this.put(call, INDEX_KEY, serializeIndex({ ...index, pages }), there.rev);
      if (!("newer" in put)) {
        this.askAgain(INDEX_KEY);
        return true;
      }
    }
    return false;
  }

  /** The artboards to which someone else has taken a layer with what this change has made or set in it, before it was taken back. */
  private async carriedOn<T>({ base, change, written }: Run<T>): Promise<string[]> {
    const ours = changedNodes(base.nodes, change.doc.nodes).flatMap((id) => change.doc.nodes[id] ?? []);
    const keys = (await withTimeout(this.storage.keys(FRAME_PREFIX))).filter((key) => !written.has(key));
    const found = await Promise.all(keys.map(async (key) => [key, parseFrame((await withTimeout(this.storage.getWithRev(key)))?.value ?? "")?.nodes ?? {}] as const));
    return found.filter(([, nodes]) => ours.some((node) => nodes[node.id] && !node.sourceId && (base.nodes[node.id] ? knowsEdit(node, base.nodes[node.id]!, nodes[node.id]!) : (nodes[node.id]!.moves ?? 0) > (node.moves ?? 0)))).map(([key]) => key);
  }

  /** The records of a change that others rely on already: they have linked to its new artboard, commented on it, or used its new component. */
  private async neededByOthers<T>({ base, change, written }: Run<T>): Promise<Set<string>> {
    const made = new Map<string, string>();
    for (const id in change.doc.frames) if (!base.frames[id]) made.set(id, FRAME_PREFIX + id);
    for (const node of Object.values(change.doc.nodes)) if (node.component && !base.nodes[node.id]?.component) made.set(node.id, FRAME_PREFIX + rootIdOf(change.doc, node.id));
    const needed = new Set<string>();
    if (made.size === 0) return needed;
    const keys = [...(await withTimeout(this.storage.keys(FRAME_PREFIX))), ...(await withTimeout(this.storage.keys(COMMENT_PREFIX)))];
    for (const [key, there] of await Promise.all(keys.map(async (key) => [key, await withTimeout(this.storage.getWithRev(key))] as const))) {
      if (!there || written.get(key)?.value === there.value) continue;
      const own = parseFrame(written.get(key)?.value ?? "")?.nodes ?? {};
      const uses = key.startsWith(COMMENT_PREFIX) ? [parseComment(there.value)?.frameId]
        : Object.values(parseFrame(there.value)?.nodes ?? {}).flatMap((node) => [node.linkToArtboardId, node.instanceOf].filter((id) => id !== own[node.id]?.linkToArtboardId && id !== own[node.id]?.instanceOf));
      for (const id of uses) if (id && made.has(id)) needed.add(made.get(id)!);
    }
    return needed;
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
  private async writeAll<T>(run: Run<T>, prepare: Prepare<T>, call: Call): Promise<StorageChange | Error | typeof LOST | null> {
    const { written } = run;
    const open = (survey: Survey) => this.pending(survey).filter((item) => !run.others.has(item));
    // Several keys cannot be written at once. Looking at all of them first leaves only a moment for someone to come in between.
    const keys = open(surveyOf(run.change.doc, this.slots));
    if (this.waitForBudget() > 0) return new StoreError("busy", "rate_limited");
    const first = [...new Set([...keys, ...run.change.keys])];
    if (this.storage.optimistic && !this.turn.isHeld) {
      if (first.length > 1) await this.takeTurn(run, keys);
      else await this.whenFree();
    }
    // Whatever an earlier run of this call has left when it lost its turn was taken back before the turn was free again.
    call.sent = false;
    const ahead = first.length > 1 ? await this.newest(first) : null;
    if (ahead) return ahead;
    for (let guard = 0; guard < 2000; guard += 1) {
      const next = run.change.doc;
      const survey = surveyOf(next, this.slots);
      // New content first, so that nothing is gone if the window closes halfway. The page list comes last. Until then it can name an
      // artboard that is gone, which does no harm. The other way round an artboard that stays after all would lose its place.
      const rank = (item: string) => (item === INDEX_KEY ? 2 : this.recordOf(next, item) ? 0 : 1);
      const [key] = open(survey).sort((x, y) => rank(x) - rank(y));
      if (!key) break;
      if (written.size === 0 && !call.open) return new StoreError("busy");
      if (written.size === 0 && this.waitForBudget() > 0) return new StoreError("busy", "rate_limited");
      if (key === INDEX_KEY && Object.keys(this.indexFor(next, survey).tokens ?? {}).length > MAX_TOKENS) return new StoreError("refused", "value_too_large");
      const value = this.valueOf(next, key, survey);
      if (value !== null && byteLength(value) > this.storage.maxValueBytes) return new StoreError("refused", "value_too_large");
      const slot = this.slots.get(key);
      const before = written.get(key);
      if (before && slot?.value === value) {
        // Stored before the operations ran again, and they came to the same.
        this.settleSlot(key, value, slot.rev, this.recordOf(next, key), next);
        continue;
      }
      const was = before ? before.was : run.slots.get(key)?.value ?? null;
      if (this.turn.isHeld && !(await this.turn.keep())) return LOST;
      this.host.onStatus({ state: "saving" });
      call.sent = true;
      let put: Awaited<ReturnType<DocSync["put"]>>;
      try {
        put = await this.put(call, key, value, slot?.rev ?? 0);
      } catch (error) {
        if (error instanceof StoreError && error.problem === "refused") return error;
        written.set(key, { was, value, sure: false });
        throw error;
      }
      if ("newer" in put) {
        // Before the first write everything simply starts again. Later the same operations run on the newer version, and what
        // is stored already is only written again if they come to something else.
        if (run.inTurn && !(await this.turn.isMine())) return LOST;
        if (written.size === 0 || call.losses + 1 >= ATTEMPTS) return put.newer;
        try {
          if (!(await this.runAgain(run, key, prepare))) return put.newer;
          if (run.inTurn && !(await this.turn.change(this.planOf(run, open(surveyOf(run.change.doc, this.slots)))))) return LOST;
        } catch (error) {
          if (error instanceof Rejected) return error;
          throw error;
        }
        call.losses += 1;
        continue;
      }
      if (!before) run.moved.set(key, this.movedIn(run, key));
      written.set(key, { was, value, sure: put.ours && before?.sure !== false });
      this.settleSlot(key, value, put.rev, this.recordOf(next, key), next);
    }
    if (!this.isStored(run.base, run.change.doc)) return new StoreError("refused", "not_complete");
    const newer = await this.findNewer(run);
    if (newer) return newer;
    const objection = run.change.objection([run.screen, this.host.getDoc()]);
    return objection && new Rejected(objection);
  }

  private async takeTurn<T>(run: Run<T>, keys: readonly string[]): Promise<void> {
    try {
      run.inTurn = await this.turn.take(this.planOf(run, keys));
    } catch (error) {
      // Deleting must work in a full storage too.
      if (FULL.has(errorCode(error)) && keys.every((key) => key === INDEX_KEY || !this.recordOf(run.change.doc, key))) return this.whenFree();
      throw new StoreError("refused", errorCode(error));
    }
    if (!run.inTurn) throw new Occupied();
  }

  /** What the next one in turn needs to take this change back. */
  private planOf<T>({ base, change, written, steps }: Run<T>, keys: readonly string[]): Plan {
    const step = diffDocs(base, change.doc, change.label);
    if (step) steps.push(step);
    // Some of them are written only when others are stored, so not all are open yet.
    const frames = Object.keys({ ...base.frames, ...change.doc.frames }).filter((id) => base.frames[id] !== change.doc.frames[id]).map((id) => FRAME_PREFIX + id);
    return { keys: [...new Set([...written.keys(), ...keys, ...frames, ...(base.pages === change.doc.pages ? [] : [INDEX_KEY])])], steps: packSteps(steps) };
  }

  /** Removes the records that this run has made although its turn was over. Nobody else knows of them. */
  private async removeNew<T>({ written }: Run<T>): Promise<void> {
    for (const [key, { was, sure }] of written) {
      if (was === null && sure) await this.write(key, null, this.slots.get(key)?.rev ?? 0).catch(() => undefined);
    }
  }

  /** Takes the newer version of `key` into the base of the run and makes the change anew. Answers false if that cannot be done. */
  private async runAgain<T>(run: Run<T>, key: string, prepare: Prepare<T>): Promise<boolean> {
    // Someone has built on what this change has already written. Running it again would make it twice.
    if (run.written.has(key) || run.change.fixed.includes(key.slice(FRAME_PREFIX.length))) return false;
    const there = await withTimeout(this.storage.getWithRev(key));
    if (!there) return false;
    const entry: Entry = { key, value: there.value, rev: there.rev };
    let { base } = run;
    let slots = new Map([...run.slots].map(([item, slot]) => [item, { ...slot }]));
    const entries: Entry[] = [];
    if (key === INDEX_KEY) {
      const index = parseIndex(there.value);
      if (!index || this.indexNeedsSave(surveyOf(run.base, this.slots))) return false;
      base = inIndexOrder(repairTree({ ...run.base, name: index.name, pages: index.pages, tokens: index.tokens }), index);
      followFrames(slots, run.base, base);
      slots.set(key, { rev: there.rev, value: there.value, ref: null });
      // An artboard that is new in the list has to be known, or its place would be lost when the list is written.
      const unknown = index.pages.flatMap((page) => page.frameIds).filter((id) => !run.base.frames[id] && !slots.has(FRAME_PREFIX + id) && !run.written.has(FRAME_PREFIX + id)).map((id) => FRAME_PREFIX + id);
      for (const [item, found] of await Promise.all(unknown.map(async (item) => [item, await withTimeout(this.storage.getWithRev(item))] as const))) {
        if (found && parseFrame(found.value)) entries.push({ key: item, value: found.value, rev: found.rev });
      }
      this.index = index;
      this.indexRef = base;
    } else if (key.startsWith(FRAME_PREFIX)) {
      const record = parseFrame(there.value);
      // Unsaved edits of the person have to meet the newer version first.
      if (!record || run.slots.get(key)?.ref !== this.recordOf(run.base, key) || !run.base.pages.some((page) => page.id === record.frame.pageId)) return false;
      // Whoever has seen a layer in its new artboard leaves it out of the old one. This very change has moved it, so the
      // operations have to find it where it was.
      const { id } = record.frame;
      const left = [...run.moved.values()].flat().filter((node) => !record.nodes[node.id] && !isGone(record, node) && rootIdOf(run.base, node.id) === id);
      entries.push({ ...entry, value: left.length > 0 ? serializeFrame({ ...run.base, frames: { [id]: record.frame }, nodes: record.nodes }, id, left) : there.value });
    } else return false;
    if (entries.length > 0) {
      const built = composeUpdate(base, slots, this.index, entries);
      if (built.problem || this.atRisk(built.doc, undefined, run.base).length > 0) return false;
      base = built.doc;
      slots = built.slots;
      for (const id of built.changed) run.changed.add(id);
    }
    if (this.disturbs(base)) return false;
    Object.assign(run, { base, slots });
    run.joined.set(key, entry);
    for (const item of entries) if (item.key !== key) run.joined.set(item.key, item);
    const mine = [...run.written.keys()].map((item) => [item, this.slots.get(item)] as const);
    this.slots = new Map(run.slots);
    try {
      run.change = await this.prepared(prepare, run.base);
      run.others = this.othersIn(run);
      // Half of someone else's change to a component can be in there. An edit of its master would not reach the instances then.
      const known = new Set(unlikeMaster(run.screen));
      return unlikeMaster(run.change.doc).every((id) => known.has(id));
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
   * Two keys cannot be written at once. So everything is looked at once more after it was written. The records a change only relies
   * on must be the same as before. What it has written must still be there as a whole. And no other artboard may have got something
   * that the change did not know of: an ID that the caller chose, a newer place of a layer that it has touched, a link to what it has
   * deleted, or another version of a master whose instance it has written.
   */
  private async findNewer<T>({ base, change, written }: Pick<Run<T>, "base" | "change" | "written">): Promise<StorageChange | StoreError | null> {
    const layers = changedNodes(base.nodes, change.doc.nodes).flatMap((id) => base.nodes[id] ?? []);
    const frames = change.ids.length + layers.length > 0 ? await withTimeout(this.storage.keys(FRAME_PREFIX)) : [];
    const gone = new Set(layers.filter(({ id }) => !change.doc.nodes[id]).map(({ id }) => id));
    const edited = new Set(changedNodes(base.nodes, change.doc.nodes).flatMap((id) => [...mastersOf(base, id), ...mastersOf(change.doc, id)]));
    const masters = new Set([...written.keys()].filter((key) => key.startsWith(FRAME_PREFIX)).flatMap((key) => subtreeIds(change.doc.nodes, key.slice(FRAME_PREFIX.length)).flatMap((id) => change.doc.nodes[id]?.instanceOf ?? [])));
    // Artboards that its page list leaves out because they were gone, although someone may just have put them back.
    const listed = (value: string | null | undefined) => parseIndex(value ?? "")?.pages.flatMap((page) => page.frameIds) ?? [];
    const list = written.get(INDEX_KEY);
    const left = new Set(listed(list?.was).filter((id) => !listed(list?.value).includes(id) && !gone.has(id)).map((id) => FRAME_PREFIX + id));
    const wanted = [...new Set([...change.keys, ...frames, ...left, ...written.keys()])].filter((key) => written.size > 1 || !written.has(key));
    const found = await Promise.all(wanted.map(async (key) => [key, await withTimeout(this.storage.getWithRev(key))] as const));
    for (const [key, there] of found) {
      if ((there?.rev ?? 0) === (this.slots.get(key)?.rev ?? 0)) continue;
      const sent = written.get(key);
      if (sent) {
        if (!traceOf(key, sent, there?.value ?? null).all) return new StoreError("overtaken", undefined, [key]);
        continue;
      }
      const nodes = there && frames.includes(key) ? parseFrame(there.value)?.nodes ?? {} : {};
      const relies = (there !== null && left.has(key)) || Object.values(nodes).some((node) => gone.has(node.linkToArtboardId ?? "") || gone.has(node.instanceOf ?? "") || edited.has(node.instanceOf ?? "")) || [...masters].some((id) => nodes[id] || this.slots.get(key)?.record?.nodes[id]);
      if (relies || change.keys.includes(key) || change.ids.some((id) => nodes[id]) || layers.some(({ id, moves = 0 }) => nodes[id] && ((nodes[id]!.moves ?? 0) > moves || !change.doc.nodes[id]))) return this.newerOf(key, there?.rev);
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
  private async put(call: Call, key: string, value: string | null, expected: number): Promise<{ readonly rev: number; readonly ours: boolean } | { readonly newer: StorageChange }> {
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
        // An artboard that is gone was deleted by someone else, unless a delete from here got no answer.
        if ((there?.value ?? null) === value && (value !== null || unclear)) return { rev: there?.rev ?? 0, ours: false };
        // Something else is there. The lost write may have landed before it.
        if ((there?.rev ?? 0) !== expected && unclear) throw new StoreError("unconfirmed", code);
        if ((there?.rev ?? 0) !== expected || (!unclear && sends >= SENDS)) return { newer: this.newerOf(key, there?.rev) };
        // A record that is missing can also have been made and deleted again. Sending it once more would bring it back. And once
        // the caller has been answered, the saves of the person do not wait any longer.
        if (unclear && (expected === 0 || sends >= SENDS || !call.open)) throw new StoreError("unconfirmed", code);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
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
    for (const key of this.slots.keys()) this.heard.add(key);
    const pages: CanvasPage[] = doc.pages.map((page) => {
      const frameIds = [...page.frameIds, ...(this.unreadable.get(page.id) ?? [])];
      // An artboard of someone else can be in the stored list before its own record arrives. It keeps its place there.
      const stored = this.index?.pages.find(({ id }) => id === page.id)?.frameIds ?? [];
      const coming = stored.filter((id) => !this.heard.has(FRAME_PREFIX + id) && !doc.frames[id] && !frameIds.includes(id));
      return { ...page, frameIds: coming.length === 0 ? frameIds : orderBack(frameIds, stored.filter((id) => frameIds.includes(id)), stored.filter((id) => frameIds.includes(id) || coming.includes(id))) };
    });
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
    if (key.startsWith(FRAME_PREFIX)) {
      // A save of the person keeps the note of the last turn, also while this window holds a turn itself.
      const turn = (this.announcesDeletes ? undefined : this.turn.name) ?? this.slots.get(key)?.record?.turn;
      return serializeFrame(doc, key.slice(FRAME_PREFIX.length), survey.guests.get(key), { gone: this.goneFrom(key, survey), turn });
    }
    const comment = doc.comments[key.slice(COMMENT_PREFIX.length)];
    return comment ? serializeComment(comment) : null;
  }

  /** The layers that were in this artboard and are deleted now. */
  private goneFrom(key: string, { homes }: Survey): Record<string, number> {
    const { nodes = {}, gone = {} } = this.slots.get(key)?.record ?? {};
    const now = Object.values(nodes).filter((node) => !node.sourceId).map(({ id, moves = 0 }) => [id, moves] as const);
    return Object.fromEntries([...Object.entries(gone).filter(([id]) => !nodes[id]), ...now].filter(([id]) => !homes.has(id)).slice(-GONE_LAYERS));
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
      const deleted = await withTimeout(this.storage.delete(key, options));
      if (!deleted && expectedRev !== undefined) throw conflictError();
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
        this.noteMoves(key, value);
        this.dropped ||= Object.keys(slot.record?.nodes ?? {}).some((layer) => FRAME_PREFIX + (survey.homes.get(layer) ?? "") !== key && survey.homes.has(layer));
        this.settleSlot(key, value, rev, ref, doc);
      } catch (error) {
        const code = errorCode(error);
        if (code === "conflict") await this.conflict(survey, key, value, ref);
        else if (code === "value_too_large") this.refuse(key, survey);
        else {
          if (value !== null && !REFUSALS.has(code)) this.slots.set(key, { ...slot, unclear: [...(slot.unclear ?? []), value].slice(-4) });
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

  /** `value` is stored under `key` now and was sent by the person's own save. Notes the layers that it has moved there. */
  private noteMoves(key: string, value: string | null): void {
    const record = value !== null && key.startsWith(FRAME_PREFIX) ? parseFrame(value) : null;
    const old = this.slots.get(key)?.record;
    for (const { id, moves = 0 } of Object.values(record?.nodes ?? {})) {
      if (moves <= (old?.nodes[id]?.moves ?? 0)) continue;
      const from = [...this.slots].find(([other, slot]) => other !== key && slot.record?.nodes[id])?.[0];
      if (from || old?.nodes[id]) this.ownMoves.set(id, { moves, from: from ?? key });
      this.contested.delete(id);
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
    const base = record && baseOf(this.slots.get(key), record);
    const unclear = (this.slots.get(key)?.unclear ?? []).flatMap((value) => parseFrame(value) ?? []);
    const joined = base && doc.frames[frameId] ? joinEdits(doc, base, built.doc, (layer) => this.storedAt(layer, key), (layer) => unclear.some((sent) => sent.nodes[layer])) : null;
    if (joined && base && this.atRisk(joined.doc, base).length === 0) {
      if (this.holds(key, joined.doc)) return;
      this.copies.finish([key]);
      this.apply({ ...built, doc: joined.doc }, [...replaced, ...joined.replaced]);
      this.turnedUp(key, theirs);
      return;
    }
    if (this.holds(key, built.doc)) return;
    if (joined?.doc === built.doc) {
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
    if (sources.length === 0 && mine && theirs && lookOf(mine) === lookOf(theirs)) {
      // Two windows made the same design under different IDs. There is nothing to choose between.
      this.waitFor(key, await this.replace([entry], [], null, untouched));
      return;
    }
    const entries = [entry, ...sources.map((other) => ({ key: other, value: this.slots.get(other)!.value, rev: this.slots.get(other)!.rev }))];
    this.waitFor(key, await this.replace(entries, [key, ...sources], theirs), sources);
  }

  /** The highest count of moves with which an artboard other than `key` has this layer stored. null if none has it. */
  private storedAt(layer: string, key: string): number | null {
    const found = [...this.slots].flatMap(([other, { record }]) => (other !== key && record?.nodes[layer] ? [record.nodes[layer]!.moves ?? 0] : []));
    return found.length > 0 ? Math.max(...found) : null;
  }

  private compose(entries: readonly Entry[]): Built {
    return composeUpdate(this.host.getDoc(), this.slots, this.listed(), entries);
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
    return true;
  }

  /**
   * Artboards with an edit or a move of the person that `next` was made without. `base` is the version on which the artboard that was
   * just joined was edited. What the person has taken back there since does not count.
   */
  private atRisk(next: CanvasDoc, base?: FrameRecord, from = this.host.getDoc()): string[] {
    const { doc, homes } = surveyOf(from, this.slots);
    const lost = (node: LayerNode) => {
      const now = next.nodes[node.id];
      const home = homes.get(node.id);
      if (!home) return false;
      if (!now) return home !== base?.frame.id && this.isOpenEdit(node, home, doc);
      const was = home === base?.frame.id ? base.nodes[node.id] : undefined;
      const counts = (field: string) => !was || node.edits?.[field] === was.edits?.[field] || !same(read(node, field), read(was, field));
      return lostEdits(node, now, this.authors).some(counts) || losesOrder(node, now, this.authors) || (now.parentId !== node.parentId && this.isOpenMove(node, now, home));
    };
    return [...new Set(Object.values(doc.nodes).filter(lost).map((node) => FRAME_PREFIX + homes.get(node.id)!))];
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
    if (dirty && moves > (this.storedAt(node.id, "") ?? moves)) return true;
    const own = this.ownMoves.get(node.id);
    return own?.moves === moves && ((now.moves ?? 0) === moves || this.contested.has(node.id) || (own.from !== FRAME_PREFIX + home && Boolean(this.slots.get(own.from)?.record?.nodes[node.id])));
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
      const large = [...wanted].filter(([, value]) => value !== null && byteLength(value) > this.storage.maxValueBytes).map(([key]) => key);
      if (large.length > 0) return large;
      const hidden = theirFrame !== null && Object.values(theirFrame.nodes).some((node) => built.doc.nodes[node.id] !== undefined && lostEdits(node, built.doc.nodes[node.id]!).length > 0);
      if (hidden) wanted.set(entries[0]!.key + THEIRS, theirs);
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
      const there = await withTimeout(this.storage.getWithRev(key));
      if (!there || !this.slots.get(key)?.unclear?.includes(there.value)) continue;
      this.noteMoves(key, there.value);
      this.settleSlot(key, there.value, there.rev, null, null);
    }
  }

  private async readNews(): Promise<void> {
    if (this.news.size === 0) return;
    await this.clearUp();
    for (const [key, event] of [...this.news]) {
      if (this.held.has(key)) continue;
      // Taken off the list only after it was read, so that a failed read is tried again.
      const done = await this.receive(event);
      if (done && this.news.get(key) === event) this.news.delete(key);
    }
    this.settleExpected();
    if (this.pending().length === 0) this.report();
    else this.schedule(this.storage.saveDelayMs);
  }

  /** Answers false while unsaved edits stand in the way. The notice is needed again if they go away without a save. */
  private async receive(event: StorageChange): Promise<boolean> {
    const { key } = event;
    const slot = this.slots.get(key);
    if (slot && this.storage.optimistic && event.op === "set" && event.source !== UNCLEAR && event.rev <= slot.rev) return true;
    const remote = await withTimeout(this.storage.getWithRev(key));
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
    if (!value || !key.startsWith(FRAME_PREFIX)) {
      const index = key === INDEX_KEY && value ? parseIndex(value) : null;
      if (index && slot?.unclear) {
        this.mergeRecord(key, value, remote?.rev ?? 0);
        if (this.pending().includes(key)) this.schedule(0);
        return !this.held.has(key);
      }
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
    if (replaced) this.turnedUp(key, value);
    return replaced;
  }

  /** An artboard can arrive before the page list that names its page. */
  private async learnPageOf(value: string): Promise<void> {
    const pageId = parseFrame(value)?.frame.pageId;
    if (!pageId || this.host.getDoc().pages.some((page) => page.id === pageId)) return;
    const stored = await withTimeout(this.storage.getWithRev(INDEX_KEY));
    if (stored) this.mergeRecord(INDEX_KEY, stored.value, stored.rev);
  }

  /** Reads the artboards that a page list names and this window has not heard of yet. Else their place in the list would be lost. */
  private async learnFramesOf(list: string): Promise<void> {
    for (const id of parseIndex(list)?.pages.flatMap((page) => page.frameIds) ?? []) {
      const key = FRAME_PREFIX + id;
      if (this.slots.has(key) || this.host.getDoc().frames[id]) continue;
      const there = await withTimeout(this.storage.getWithRev(key));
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
    const next = inIndexOrder(repairTree(doc), this.index && { ...this.index, pages: doc.pages });
    followFrames(this.slots, doc, next);
    if (asStored) this.indexRef = next;
    this.host.adopt(next, []);
  }
}
