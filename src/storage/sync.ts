import {
  type Built, composeUpdate, type Entry, inIndexOrder, nodeTokens, readDocument, type Refusal, retainTokens,
  type Slot, type Survey, surveyOf, tokenConflict,
} from "./syncRecords.ts";
import { repairTree } from "../core/history.ts";
import {
  COMMENT_PREFIX, FRAME_PREFIX, INDEX_KEY, type IndexRecord, mergePageLists, mergeTokens, parseComment, parseFrame, parseIndex,
  serializeComment, serializeFrame, serializeIndex,
} from "../core/records.ts";
import { MAX_TOKENS } from "../core/tokens.ts";
import { rootIdOf, shallowEqual, subtreeIds } from "../core/tree.ts";
import { createAuthor, lostEdits } from "../core/versions.ts";
import type { CanvasDoc, CanvasPage, LayerNode } from "../core/types.ts";
import { ASSET_CHUNK_BYTES, ASSET_PREFIX, extractFrameAssets, hydrateFrameAssets, storeFrameAssets } from "./assets.ts";
import { ConflictCopies, THEIRS, withTimeout } from "./conflictCopies.ts";
import { completeRestore } from "./restore.ts";
import type { RestoreConflictResult } from "./conflicts.ts";
import { type CanvasStorage, conflictCopyKeyOf, errorCode, type StorageChange } from "./types.ts";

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
  /** Artboards of the sample design that are still to be stored for the first time. Once out of the stored page list's note, they never come back in. */
  private unfinished = new Set<string>();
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
  private readonly assetCache = new Map<string, string>();
  private readonly storedAssets = new Set<string>();
  private readonly author = createAuthor();
  private started = false;
  private stopped = false;

  constructor(storage: CanvasStorage, host: SyncHost) {
    this.storage = storage;
    this.host = host;
    this.copies = new ConflictCopies(storage, (key, value, rev) => this.write(key, value, rev));
  }

  /** Reads everything. Throws when the storage cannot be read, and then nothing may be written either. */
  async load(sample?: () => CanvasDoc): Promise<LoadResult> {
    // Listening starts before reading, so that a change in between is not missed.
    this.stopListening();
    this.stopListening = this.storage.onChange((event) => {
      if (!event.key.startsWith("canvas/") || event.key.startsWith(ASSET_PREFIX)) return;
      // Notices can arrive out of order. An older one must not hide a newer one.
      if ((this.news.get(event.key)?.rev ?? 0) <= event.rev) this.news.set(event.key, event);
      if (this.started) void this.enqueue(() => this.readNews());
    });
    const loaded = await readDocument(this.storage, sample?.() ?? null, this.assetCache);
    this.unfinished = new Set(loaded.unfinished);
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

  private assetChunkLimit(): number {
    return Math.min(ASSET_CHUNK_BYTES, Math.max(1024, this.storage.maxValueBytes - 1024));
  }

  async saveDraft(doc: CanvasDoc, nodeId: string, ticket: object): Promise<void> {
    const frameId = rootIdOf(doc, nodeId);
    const rawValue = frameId && serializeFrame(doc, frameId);
    if (!frameId || !rawValue) throw new Error("Missing artboard");
    const { frameJson: value, assets } = extractFrameAssets(rawValue, { chunkBytes: this.assetChunkLimit() });
    const key = FRAME_PREFIX + frameId;
    const work = this.chain.then(async () => {
      if (this.stopped || !this.started) throw new Error("Storage is closed");
      if (byteLength(value) > this.storage.maxValueBytes) throw new Error("The artboard is too large");
      if (this.waitForBudget() > 0) throw new Error("Write limit reached. Try again in a minute");
      if (assets.length > 0) {
        const stored = await storeFrameAssets(this.storage, assets, (k, v, r) => this.write(k, v, r), this.storedAssets, {
          cache: this.assetCache,
          waitForBudget: () => this.waitForBudget(),
        });
        if (stored.pausedMs > 0) throw new Error("Write limit reached. Try again in a minute");
      }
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
      const refused = this.slots.get(key)?.refused;
      return !refused || !this.stillRefused(refused, survey);
    };
    const edited = new Set<string>();
    for (const id in doc.frames) {
      const slot = this.slots.get(FRAME_PREFIX + id);
      // A stored layer that the document shows nowhere was deleted here while it was stored in two artboards.
      if (slot?.ref !== doc.frames[id] || Object.keys(slot?.record?.nodes ?? {}).some((layer) => !homes.has(layer))) edited.add(id);
    }
    const deletes = [...this.slots.keys()].filter((key) => key !== INDEX_KEY && !key.startsWith(ASSET_PREFIX) && !this.recordOf(doc, key));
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
      // Deleting makes room, so it comes first. An artboard with guests waits. Once they are stored it has none. One that the stored page
      // list notes as unwritten waits for a new list, because the next window would take it for unfinished.
      ...deletes.filter((key) => !guests.has(key) && open(key) && !this.index?.unwritten?.includes(key.slice(FRAME_PREFIX.length))),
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
    const options = expectedRev === undefined ? undefined : { expectedRev, keepConflict: key.startsWith(FRAME_PREFIX) };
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
      const rawValue = this.valueOf(doc, key, survey);
      const extracted = rawValue !== null && key.startsWith(FRAME_PREFIX)
        ? extractFrameAssets(rawValue, { chunkBytes: this.assetChunkLimit() })
        : null;
      const value = extracted ? extracted.frameJson : rawValue;
      const slot = this.slots.get(key) ?? { rev: 0, value: null, ref: null };
      if (value !== null && byteLength(value) > this.storage.maxValueBytes) {
        this.refuse(key, survey);
        continue;
      }
      try {
        if (extracted && extracted.assets.length > 0) {
          const uploaded = await storeFrameAssets(this.storage, extracted.assets, (k, v, r) => this.write(k, v, r), this.storedAssets, {
            cache: this.assetCache,
            waitForBudget: () => this.waitForBudget(),
          });
          if (uploaded.pausedMs > 0) {
            this.host.onStatus({ state: "unsaved", detail: "Saving again in a moment" });
            this.pause(uploaded.pausedMs);
            return;
          }
          const frameDelay = this.waitForBudget();
          if (frameDelay > 0) {
            this.host.onStatus({ state: "unsaved", detail: "Saving again in a moment" });
            this.pause(frameDelay);
            return;
          }
        }
        if (value && this.copies.hasHostCopy(key, value)) await this.conflict(survey, key, value, ref, rawValue);
        else this.settleSlot(key, rawValue, await this.write(key, value, slot.rev), ref, doc, value);
      } catch (error) {
        const code = errorCode(error);
        if (code === "conflict") {
          const copy = conflictCopyKeyOf(error);
          if (copy && value && key.startsWith(FRAME_PREFIX)) await this.copies.adopt(key, copy, value);
          await this.conflict(survey, key, value, ref, rawValue);
        } else if (code === "value_too_large") this.refuse(key, survey);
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

  private settleSlot(key: string, value: string | null, rev: number, ref: unknown, doc: CanvasDoc | null, wireValue: string | null = value): void {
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
    this.slots.set(key, { rev, value: wireValue, ref, ...(record ? { record } : {}) });
    if (record) this.unfinished.delete(record.frame.id);
  }

  /** Someone else wrote `key` first. `survey` is of the document that `mine` was made from. */
  private async conflict(survey: Survey, key: string, mine: string | null, ref: unknown, rawMine: string | null = mine): Promise<void> {
    const { doc } = survey;
    const remote = await withTimeout(this.storage.getWithRev(key));
    const theirs = remote?.value ?? null;
    if (theirs === mine) {
      this.copies.finish([key]);
      this.settleSlot(key, rawMine, remote?.rev ?? 0, ref, doc, mine);
      return;
    }
    if (remote && this.slots.get(key)?.unclear?.includes(remote.value)) {
      this.copies.finish([key]);
      const hydrated = key.startsWith(FRAME_PREFIX) ? await hydrateFrameAssets(this.storage, remote.value, this.assetCache) : remote.value;
      if (hydrated !== null) this.settleSlot(key, hydrated, remote.rev, null, null, remote.value);
      return;
    }
    if (mine === null) {
      // Deleted here, edited there: the edit survives and comes back.
      if (!remote) this.slots.delete(key);
      else if (key.startsWith(FRAME_PREFIX)) {
        const hydrated = await hydrateFrameAssets(this.storage, remote.value, this.assetCache);
        this.waitFor(key, await this.replace([{ key, value: hydrated ?? "", wireValue: remote.value, rev: remote.rev }]));
      } else this.take(key, remote.value, remote.rev);
      return;
    }
    if (key === INDEX_KEY || key.startsWith(COMMENT_PREFIX)) {
      this.mergeRecord(key, theirs, remote?.rev ?? 0);
      return;
    }
    const frameId = key.slice(FRAME_PREFIX.length);
    const hydratedTheirs = theirs !== null ? await hydrateFrameAssets(this.storage, theirs, this.assetCache) : null;
    // Layers that came from another artboard go back there, because the version that held them here is set aside. What
    // else changed in that artboard is set aside with it.
    const layers = new Set(subtreeIds(doc.nodes, frameId));
    const sources = [...this.slots].filter(([other, slot]) => other !== key && slot.record && slot.ref !== this.recordOf(doc, other) && Object.keys(slot.record.nodes).some((layer) => layers.has(layer))).map(([other]) => other);
    const sourceEntries: Entry[] = await Promise.all(sources.map(async (other) => {
      const slot = this.slots.get(other)!;
      const hydrated = slot.value !== null ? await hydrateFrameAssets(this.storage, slot.value, this.assetCache) : null;
      return { key: other, value: slot.value === null ? null : (hydrated ?? ""), wireValue: slot.value, rev: slot.rev };
    }));
    const entries: Entry[] = [{ key, value: theirs === null ? null : (hydratedTheirs ?? ""), wireValue: theirs, rev: remote?.rev ?? 0 }, ...sourceEntries];
    this.waitFor(key, await this.replace(entries, [key, ...sources], hydratedTheirs, theirs), sources);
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
  private async replace(entries: readonly Entry[], aside: readonly string[] = [], theirs: string | null = null, wireTheirs: string | null = theirs, allowed: () => boolean = () => true): Promise<string[]> {
    const theirFrame = theirs ? parseFrame(theirs) : null;
    for (;;) {
      const { doc, homes } = surveyOf(this.host.getDoc(), this.slots);
      const built = composeUpdate(doc, this.slots, this.index, entries);
      const lost = (node: LayerNode, by?: string) => built.doc.nodes[node.id] !== undefined && lostEdits(node, built.doc.nodes[node.id]!, by).length > 0;
      const atRisk = Object.values(doc.nodes).filter((node) => lost(node, this.author)).map((node) => FRAME_PREFIX + homes.get(node.id)!);
      const extracted = new Map<string, ReturnType<typeof extractFrameAssets>>();
      const wanted = new Map<string, string | null>();
      for (const key of new Set([...aside, ...atRisk])) {
        const raw = serializeOwn(doc, key);
        if (raw === null) {
          wanted.set(key, null);
        } else {
          const ex = extractFrameAssets(raw, { chunkBytes: this.assetChunkLimit() });
          extracted.set(key, ex);
          wanted.set(key, ex.frameJson);
        }
      }
      const large = [...wanted].filter(([, value]) => value !== null && byteLength(value) > this.storage.maxValueBytes).map(([key]) => key);
      if (large.length > 0) return large;
      const hidden = theirFrame !== null && Object.values(theirFrame.nodes).some((node) => lost(node));
      if (hidden) wanted.set(entries[0]!.key + THEIRS, wireTheirs);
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
          const ex = extracted.get(id);
          if (ex && ex.assets.length > 0) {
            const uploaded = await storeFrameAssets(this.storage, ex.assets, (k, v, r) => this.write(k, v, r), this.storedAssets, {
              cache: this.assetCache,
              waitForBudget: () => this.waitForBudget(),
            });
            if (uploaded.pausedMs > 0) throw new Error("rate_limited");
          }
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
    this.slots.set(key, { rev, value: remote, ref: null });
    if (!mine || !theirs) return;
    const messages = [...theirs.messages, ...mine.messages.filter((item) => !theirs.messages.some((other) => other.id === item.id))].sort((a, b) => a.at - b.at);
    this.host.adopt({ ...doc, comments: { ...doc.comments, [mine.id]: { ...mine, resolved: mine.resolved || theirs.resolved, messages } } }, []);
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
    const hydrated = await hydrateFrameAssets(this.storage, value, this.assetCache);
    if (hydrated !== null) await this.learnPageOf(hydrated);
    // This artboard has no local edits, but another one can show an edit of a layer that it changes.
    let replaced = false;
    const large = await this.replace([{ key, value: hydrated ?? "", wireValue: value, rev: remote!.rev }], [], null, null, () => {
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
    for (const { record } of slots.values()) if (record) this.unfinished.delete(record.frame.id);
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
