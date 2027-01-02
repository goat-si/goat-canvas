import { newUses } from "../core/clash.ts";
import { nextFrameRevision } from "../core/frameRevision.ts";
import { diffDocs, type HistoryEntry, repairTree } from "../core/history.ts";
import { COMMENT_PREFIX, FRAME_PREFIX, INDEX_KEY, type IndexRecord, parseComment, parseFrame, parseIndex, serializeComment, serializeFrame, serializeIndex } from "../core/records.ts";
import { MAX_TOKENS, namedTokens, removedTokens, setTokens, type TokenMap } from "../core/tokens.ts";
import { orderBack, sameNode, shallowEqual, subtreeIds } from "../core/tree.ts";
import type { CanvasDoc, LayerNode } from "../core/types.ts";
import { sameEdits } from "../core/versions.ts";
import { withTimeout } from "./conflictCopies.ts";
import { writeOrder } from "./order.ts";
import { composeUpdate, type Entry, followFrames, inIndexOrder, type Slot, surveyOf } from "./syncRecords.ts";
import { holdsAll, type Sent } from "./trace.ts";
import type { Reader } from "./frameAssets.ts";
import { errorCode } from "./types.ts";

/**
 * What has become of one record of a change. `conflict`: someone else was faster, and nothing of the change is in it. `unknown`: it was
 * sent, and nobody can tell whether it has arrived. `refused`: the storage does not take it. `not_tried`: it was never sent.
 */
export type Outcome = "stored" | "conflict" | "unknown" | "refused" | "not_tried";

/** A document that holds nothing but what is stored, and the records it comes from. */
export interface Stored {
  readonly doc: CanvasDoc;
  readonly slots: ReadonlyMap<string, Slot>;
  readonly index: IndexRecord | null;
  /** Every record that this window has known so far. */
  readonly heard: ReadonlySet<string>;
  /** Records that have a newer version, which waits here until the person has finished typing. */
  readonly behind: readonly string[];
}

export interface Change<T> {
  /** The answer once all of it is stored. */
  readonly value: T;
  readonly label: string;
  /** The document with the change in it. The one that was handed in says that nothing has to be changed. */
  readonly doc: CanvasDoc;
  /** Records that the change relies on, whether it writes them or not. */
  readonly uses: readonly string[];
  /** The layers to point out. */
  readonly changed: readonly string[];
  /** Called once the change is on screen, with the step that leads back from what is stored of it. */
  publish(step: HistoryEntry, changed: readonly string[], earlier: HistoryEntry | null): void;
}
/** Makes the change in the newest stored document. Runs again when someone else was faster. */
export type Prepare<T> = (doc: CanvasDoc) => Promise<Change<T>>;

/** Carries an error of the caller's own through the storage code. */
export class Rejected extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super("rejected");
    this.reason = reason;
  }
}

/** GOAT gives an app tool 15 seconds. The answer needs time to travel, and a person's window can be slow. */
export const ANSWER_MS = 10_000;
/** How often someone else may be faster before a change is given up. */
export const ATTEMPTS = 20;
/** How often one write without a clear answer is sent. */
const SENDS = 3;
const RESEND_MS = 200;
/** Answers that say for certain that nothing was written. */
export const REFUSALS: ReadonlySet<string> = new Set(["value_too_large", "quota_exceeded", "disk_space_low", "rate_limited"]);

export interface Access {
  readonly storage: Reader;
  /** Whether the storage does not take this record. */
  isTooLarge(value: string): boolean;
  /** Stores what has to be there before the record: large images. Stops when `isOpen` says so, or when the writes are used up. */
  upload(value: string, isOpen: () => boolean): Promise<void>;
  /** Writes one record, or deletes it with null. Rejects with a conflict if `rev` is not its revision any more. */
  write(key: string, value: string | null, rev: number): Promise<number>;
  /** Whether the writes of this minute are used up. */
  isSpent(): boolean;
  /** Whether the storage has told that another window has deleted this record after `rev`. */
  isDeletedByOthers(key: string, rev: number): boolean;
  /** The name under which the edits are noted. */
  readonly author: string;
}

const idOf = (key: string) => key.slice((key.startsWith(COMMENT_PREFIX) ? COMMENT_PREFIX : FRAME_PREFIX).length);

/** An artboard that cannot be read uses a design token that the change removes. */
export class Unreadable extends Error {
  readonly frameId: string;
  readonly tokens: readonly string[];
  constructor(frameId: string, tokens: readonly string[]) {
    super("unreadable");
    this.frameId = frameId;
    this.tokens = tokens;
  }
}
/** Whether the text of a record that cannot be read names one of these design tokens. */
function mentions(value: string, tokens: readonly string[]): boolean {
  try {
    const { nodes } = JSON.parse(value.slice(value.indexOf("{"))) as { nodes: readonly LayerNode[] };
    return nodes.some(({ styles, attrs }) => namedTokens({ styles, attrs }).some((name) => tokens.includes(name)));
  } catch {
    // Nobody can tell where in the text it stands.
    return [...value.matchAll(/\$([\w-]+)/g)].some(([, name]) => tokens.includes(name!));
  }
}

/** `there` without what has led from `before` to `own`. What others have set since stays. */
function withoutOwn(before: TokenMap = {}, own: TokenMap = {}, there: TokenMap = {}): TokenMap {
  const tokens: Record<string, string> = { ...there };
  for (const name of setTokens(before, own)) {
    if (there[name] !== own[name]) continue;
    if (Object.hasOwn(before, name)) tokens[name] = before[name]!;
    else delete tokens[name];
  }
  return tokens;
}

/** Whether both documents show the same in this record. Revisions do not count, and with `anywhere` neither does the place on the page. */
function isSame(a: CanvasDoc, b: CanvasDoc, key: string, anywhere = false): boolean {
  const id = idOf(key);
  if (key.startsWith(COMMENT_PREFIX)) return JSON.stringify(a.comments[id]) === JSON.stringify(b.comments[id]);
  const [one, two] = [a.frames[id], b.frames[id]];
  if (!one || !two) return one === two;
  const layers = subtreeIds(a.nodes, id);
  const equal = (layer: string) => {
    const [x, y] = [a.nodes[layer], b.nodes[layer]];
    return Boolean(x && y && sameNode(x, y) && sameEdits(x, y) && (x.moves ?? 0) === (y.moves ?? 0));
  };
  return shallowEqual({ ...one, rev: 0 }, { ...two, rev: 0, ...(anywhere ? { x: one.x, y: one.y } : {}) }) && layers.length === subtreeIds(b.nodes, id).length && layers.every(equal);
}

/**
 * Stores one change of an agent, record by record. Each record is one write with the revision it is based on, so it is stored as a
 * whole or not at all. What is stored stays, whatever becomes of the rest. Nothing here touches the document on screen: the window
 * hears of these writes like of those of any other window.
 */
export class AgentWrite<T> {
  /** The records of the change in the order in which they are written. */
  readonly outcomes = new Map<string, Outcome>();
  /** What was there and what was sent, for the records that are stored or may be. */
  readonly sent = new Map<string, Sent>();
  /** Records of which this call has seen a newer version than the window had. */
  readonly seen = new Set<string>();
  /** Artboards of this change into which someone else has put a link or an instance that leads to what the change has deleted. */
  readonly cut = new Set<string>();
  /** Design tokens that the change uses and that someone else has removed meanwhile. */
  readonly gone = new Set<string>();
  /** The records that the undo step has, and the step itself. */
  readonly noted = new Set<string>();
  step: HistoryEntry | null = null;
  /**
   * The page list as this call has stored it while artboards still had to follow. It has the new design tokens of the change and also
   * those that the change removes, because stored artboards use them until each has let go of them.
   */
  listed: Sent | null = null;
  change: Change<T> | null = null;
  /** Why the storage has not taken a record. */
  code: string | undefined;

  private readonly access: Access;
  private readonly prepare: Prepare<T>;
  /** What is stored apart from this change. */
  private base: Stored;
  /** What is stored, with this change as far as it has come. */
  private slots = new Map<string, Slot>();
  private plan: readonly string[] = [];
  /** New artboards that are stored in a place that someone else has taken meanwhile. */
  private readonly misplaced = new Set<string>();
  private losses = 0;
  private isOpen = true;
  private isDone = false;
  private end = (): void => undefined;
  private readonly closed = new Promise<void>((resolve) => void (this.end = resolve));
  /** Whether it is known that what the change refers to is still there, and that nobody needs what it has taken away. */
  isChecked = false;

  constructor(access: Access, base: Stored, prepare: Prepare<T>) {
    this.access = access;
    this.base = base;
    this.prepare = prepare;
  }

  /** The name under which the edits are noted. */
  get author(): string {
    return this.access.author;
  }

  /** The caller is answered now. Nothing more is sent, and what is on its way is unknown. */
  close(): void {
    this.isOpen = false;
    this.end();
  }

  /** Whether all of the change is stored, or whether the storage has confirmed that nothing had to be changed. */
  get isWhole(): boolean {
    return this.code === undefined && (this.outcomes.size > 0 || this.isDone) && [...this.outcomes.values()].every((outcome) => outcome === "stored");
  }

  /** The records of which the storage has confirmed the write. */
  storedKeys(): string[] {
    return [...this.outcomes].filter(([, outcome]) => outcome === "stored").map(([key]) => key);
  }

  /** Whether `slot` is the newest version of this record that the call knows of. */
  isShown(key: string, slot: Slot | undefined): boolean {
    const sent = this.sent.get(key);
    if (this.outcomes.get(key) === "conflict") return false;
    if (sent) return this.outcomes.get(key) === "stored" && (slot?.value ?? null) === sent.value && (sent.value === null || slot?.rev === sent.rev);
    return (slot?.rev ?? 0) === (this.base.slots.get(key)?.rev ?? 0);
  }

  /** Whether this page list lacks something of the change that follows the artboards. */
  private isStage(value: string): boolean {
    const [there, last] = [parseIndex(value), parseIndex(this.listOf(this.change!.doc, true))];
    const pages = (list: IndexRecord | null) => JSON.stringify(list?.pages);
    return pages(there) !== pages(last) || there?.name !== last?.name || !shallowEqual(there?.tokens ?? {}, last?.tokens ?? {});
  }

  /** A record that was unknown has turned up in the storage. */
  arrived(key: string): void {
    const sent = this.sent.get(key);
    if (sent?.isStage) this.listed = sent;
    this.outcomes.set(key, sent?.isStage ? "not_tried" : "stored");
  }

  /** The step that leads back from these records of the change. */
  stepOf(keys: readonly string[]): HistoryEntry | null {
    const { change, base } = this;
    if (!change) return null;
    const ids = new Set(keys.filter((key) => key.startsWith(FRAME_PREFIX)).map(idOf));
    // A layer that came from another artboard goes back there, also if it was never taken out of it.
    const layers = new Set([base.doc, change.doc].flatMap((doc) => [...ids].filter((id) => doc.frames[id]).flatMap((id) => subtreeIds(doc.nodes, id))));
    const isListed = keys.includes(INDEX_KEY) && !this.sent.get(INDEX_KEY)?.isStage;
    const tokens = isListed ? change.doc.tokens : this.listed || keys.includes(INDEX_KEY) ? { ...base.doc.tokens, ...change.doc.tokens } : base.doc.tokens;
    const only = (doc: CanvasDoc): CanvasDoc => ({
      ...doc, frames: Object.fromEntries(Object.entries(doc.frames).filter(([id]) => ids.has(id))), nodes: Object.fromEntries(Object.entries(doc.nodes).filter(([id]) => layers.has(id))),
      pages: isListed ? doc.pages : base.doc.pages, name: isListed ? doc.name : base.doc.name,
      tokens: doc === base.doc || shallowEqual(base.doc.tokens ?? {}, tokens ?? {}) ? base.doc.tokens : tokens,
    });
    return diffDocs(only(base.doc), only(change.doc), change.label);
  }

  /** Runs until everything is stored or something stands in the way. Rejects if the change cannot be made, and then nothing of it is stored. */
  async run(): Promise<void> {
    if (this.base.behind.length > 0) await this.refresh(this.base.behind);
    await this.make();
    while (this.isOpen) {
      const key = this.next();
      if (this.sent.size === 0 && (await this.hasNews(key))) {
        if (await this.again(key ?? this.change!.uses[0] ?? INDEX_KEY)) continue;
        return;
      }
      if (!key) {
        for (const item of this.misplaced) await this.place(item);
        return this.checkUses();
      }
      if (!this.isOpen) return;
      const end = await this.store(key);
      if (end === "stored") continue;
      if (end !== "newer") return this.settle(key, end);
      if (!(await this.refresh([key]).catch(() => false))) return this.settle(key, "conflict");
      if (!(await this.again(key))) return;
    }
  }

  private settle(key: string, outcome: Outcome): void {
    this.outcomes.set(key, outcome);
    if (outcome === "stored" || outcome === "unknown") return;
    if (key === INDEX_KEY && this.listed) this.sent.set(key, this.listed);
    else this.sent.delete(key);
  }

  /** New design tokens are stored before the artboards that use them. Everything else in the page list follows the artboards. */
  private next(): string | undefined {
    const open = this.plan.filter((item) => this.outcomes.get(item) !== "stored");
    const isEarly = open.length > 1 && open.includes(INDEX_KEY) && !this.listed && setTokens(this.base.doc.tokens, this.change!.doc.tokens).length > 0;
    return isEarly ? INDEX_KEY : open[0];
  }

  private read(key: string) {
    return withTimeout(this.access.storage.getWithRev(key));
  }

  private async make(): Promise<void> {
    const { doc, slots } = this.base;
    const ready = { ...doc, author: this.access.author };
    try {
      const made = await this.prepare(ready);
      const change = made.doc === ready ? { ...made, doc } : made;
      const plan = writeOrder(doc, change.doc, slots);
      // What is stored already was made from an older version. If it would be something else now, the two do not fit together.
      for (const key of this.sent.keys()) if (!plan.includes(key) || !isSame(this.change!.doc, change.doc, key, !doc.frames[idOf(key)])) throw new Error("not the same any more");
      // A new artboard goes next to those of the others. If one of them has arrived since, it moves on.
      for (const key of this.sent.keys()) if (!isSame(this.change!.doc, change.doc, key)) this.misplaced.add(key);
      this.change = change;
      this.plan = plan;
    } catch (error) {
      throw new Rejected(error);
    }
    this.slots = new Map(slots);
    this.outcomes.clear();
    for (const key of this.plan) {
      const sent = this.sent.get(key);
      this.outcomes.set(key, sent ? "stored" : "not_tried");
      if (sent) this.land(key, sent);
      // It is written once more when the artboards are through.
      if (key === INDEX_KEY && this.listed && this.isStage(this.listed.value!)) this.outcomes.set(key, "not_tried");
    }
  }

  /** The same change, made in what is on screen. null if it does not fit there. */
  async remake(screen: CanvasDoc): Promise<CanvasDoc | null> {
    return this.prepare({ ...screen, author: this.access.author }).then(({ doc }) => ({ ...doc, author: screen.author }), () => null);
  }

  /** Makes the change anew on what is stored now. Answers false if it has to stop at `key`. Rejects if nothing of it is stored yet. */
  private async again(key: string): Promise<boolean> {
    this.losses += 1;
    if (this.losses < ATTEMPTS) {
      try {
        await this.make();
        return true;
      } catch (error) {
        if (this.sent.size === 0) throw error;
      }
    }
    this.settle(key, "conflict");
    return false;
  }

  /**
   * Looks at everything the change needs before its first write, if that is more than the record it starts with. Two windows that write
   * the same artboards meet there and not halfway.
   */
  private async hasNews(key: string | undefined): Promise<boolean> {
    const wanted = new Set([...this.plan, ...this.change!.uses]);
    // A layer that is stored in two artboards is shown with what the other one knows of it.
    const { homes } = surveyOf(this.base.doc, this.base.slots);
    for (const [other, { record }] of this.base.slots) {
      if (record && Object.keys(record.nodes).some((id) => homes.has(id) && homes.get(id) !== record.frame.id && wanted.has(FRAME_PREFIX + homes.get(id)!))) wanted.add(other);
    }
    // A layer that uses a token stands in the way of its removal, wherever it is.
    const removed = removedTokens(this.base.doc.tokens, this.change!.doc.tokens);
    if (removed.length > 0) await Promise.all((await withTimeout(this.access.storage.keys(FRAME_PREFIX))).map(async (other) => {
      const there = await this.read(other);
      if (!there || parseFrame(there.value)) wanted.add(other);
      // An image of it is missing, for example. Nobody can give it the new name, and without the old one it would lose what it shows.
      else if (mentions(there.value, removed)) throw new Rejected(new Unreadable(idOf(other), removed));
    }));
    // A change of the page list that turns out to be none was still made for the list as this window knows it.
    if (wanted.size === 0) wanted.add(INDEX_KEY);
    if (wanted.size === 1 && key && wanted.has(key)) return false;
    return this.refresh([...wanted]);
  }

  /** Takes the newest version of these records into `base`. Answers false if it has them already, or if one of them cannot be read. */
  private async refresh(keys: readonly string[]): Promise<boolean> {
    const found = new Map(await Promise.all(keys.map(async (key) => [key, await this.read(key)] as const)));
    for (const [key, there] of found) if ((there?.rev ?? 0) === ((key === INDEX_KEY && this.listed?.rev) || (this.base.slots.get(key)?.rev ?? 0))) found.delete(key);
    if (found.size === 0) return false;
    const records = [...found].map(([key, there]) => (key.startsWith(FRAME_PREFIX) && there ? parseFrame(there.value) : null));
    // An artboard can arrive before the page list that names its page.
    if (!found.has(INDEX_KEY) && records.some((record) => record && !this.base.doc.pages.some(({ id }) => id === record.frame.pageId))) found.set(INDEX_KEY, await this.read(INDEX_KEY));
    const heard = new Set([...this.base.heard, ...found.keys()]);
    const slots = new Map([...this.base.slots].map(([key, slot]) => [key, { ...slot }]));
    let { doc, index } = this.base;
    const list = found.get(INDEX_KEY);
    if (list) {
      const there = parseIndex(list.value);
      if (!there) return false;
      // What this call has stored in it before is not news. The change is made on the list without that.
      const own = this.listed && parseIndex(this.listed.value!);
      const newer = own ? { ...there, tokens: withoutOwn(index?.tokens, own.tokens, there.tokens) } : there;
      if (this.listed) {
        this.listed = { ...this.listed, value: list.value, rev: list.rev };
        this.sent.set(INDEX_KEY, this.listed);
      }
      const next = inIndexOrder(repairTree({ ...doc, name: newer.name, pages: newer.pages, tokens: newer.tokens }), newer, true);
      followFrames(slots, doc, next);
      [doc, index] = [next, newer];
      slots.set(INDEX_KEY, { rev: list.rev, value: list.value, ref: doc.pages });
      // An artboard that is new in the list has to be known, or its place would be lost when the list is written.
      const unknown = newer.pages.flatMap((page) => page.frameIds).map((id) => FRAME_PREFIX + id).filter((key) => !slots.has(key) && !heard.has(key) && !this.sent.has(key));
      for (const [key, there] of await Promise.all(unknown.map(async (key) => [key, await this.read(key)] as const))) {
        heard.add(key);
        if (there && parseFrame(there.value)) found.set(key, there);
      }
    }
    const entries: Entry[] = [];
    for (const [key, there] of found) {
      this.seen.add(key);
      if (key.startsWith(FRAME_PREFIX)) entries.push({ key, value: there?.value ?? null, rev: there?.rev ?? 0 });
      if (!key.startsWith(COMMENT_PREFIX)) continue;
      const { [idOf(key)]: _old, ...comments } = doc.comments;
      const comment = there && parseComment(there.value);
      if (comment) slots.set(key, { rev: there.rev, value: there.value, ref: comment });
      else slots.delete(key);
      doc = { ...doc, comments: comment ? { ...comments, [comment.id]: comment } : comments };
    }
    const built = composeUpdate(doc, slots, index, entries, true);
    if (built.problem) return false;
    this.base = { doc: built.doc, slots: built.slots, index, heard, behind: [] };
    return true;
  }

  private valueOf(key: string): string | null {
    const { doc } = this.change!;
    if (key === INDEX_KEY) return this.listOf(doc);
    if (key.startsWith(COMMENT_PREFIX)) return doc.comments[idOf(key)] ? serializeComment(doc.comments[idOf(key)]!) : null;
    return serializeFrame(doc, idOf(key), surveyOf(doc, this.slots).guests.get(key));
  }

  /** The stored page list with the pages of `doc`. Names, tokens, and artboards that this window cannot show stay as they are. */
  private listOf(doc: CanvasDoc, isLast = this.plan.every((key) => key === INDEX_KEY || this.outcomes.get(key) === "stored")): string {
    const { index, heard, slots, doc: before } = this.base;
    const pages = (isLast ? doc : before).pages.map((page) => {
      const listed = index?.pages.find(({ id }) => id === page.id)?.frameIds ?? [];
      const unknown = listed.filter((id) => !before.frames[id] && !page.frameIds.includes(id) && (slots.has(FRAME_PREFIX + id) || !heard.has(FRAME_PREFIX + id)));
      if (unknown.length === 0) return page;
      return { ...page, frameIds: orderBack(page.frameIds, listed.filter((id) => page.frameIds.includes(id)), listed.filter((id) => page.frameIds.includes(id) || unknown.includes(id))) };
    });
    const tokens = doc.tokens === before.tokens && index ? index.tokens : isLast ? doc.tokens : { ...before.tokens, ...doc.tokens };
    const name = doc.name === before.name && index ? index.name : doc.name;
    return serializeIndex({ name, tokens, pages, deletedFrames: index?.deletedFrames ?? [], deletedAt: index?.deletedAt ?? {} });
  }

  private land(key: string, { value, rev }: Sent): void {
    if (value === null) {
      this.slots.delete(key);
      return;
    }
    const { doc } = this.change!;
    const record = key.startsWith(FRAME_PREFIX) ? parseFrame(value) : null;
    this.slots.set(key, { rev, value, ref: record ? doc.frames[record.frame.id] : key === INDEX_KEY ? doc.pages : doc.comments[idOf(key)], ...(record ? { record } : {}) });
  }

  /** Stores the images of a record. A piece that was sent twice does no harm. Answers why it was not possible. */
  private async upload(value: string): Promise<string | undefined> {
    for (let sends = 1; ; sends += 1) {
      try {
        await this.access.upload(value, () => this.isOpen);
        return undefined;
      } catch (error) {
        const code = errorCode(error);
        if (REFUSALS.has(code) || sends >= SENDS || !this.isOpen) return code;
      }
      await new Promise((resolve) => setTimeout(resolve, RESEND_MS));
    }
  }

  /** One record. `newer` says that someone else has changed it, and that nothing of this change is in it. */
  private async store(key: string): Promise<Outcome | "newer"> {
    const { access } = this;
    const slot = this.slots.get(key);
    const rev = slot?.rev ?? 0;
    // While a name is changed in the artboards the old one is kept, so for that time there are more of them.
    if (key === INDEX_KEY && new Set([this.base.doc, this.change!.doc].flatMap(({ tokens }) => Object.keys(tokens ?? {}))).size > MAX_TOKENS && this.outcomes.size > 1) {
      this.code = "too_many_tokens";
      return "refused";
    }
    const next = this.valueOf(key);
    const sent: Sent = { was: slot?.value ?? null, value: next, rev, ...(key === INDEX_KEY && this.isStage(next!) ? { isStage: true } : {}) };
    const { value } = sent;
    if (key === INDEX_KEY && this.listed && value === sent.was) {
      this.outcomes.set(key, "stored");
      return "stored";
    }
    if (value !== null && access.isTooLarge(value)) this.code = "value_too_large";
    else if (access.isSpent()) this.code = "rate_limited";
    else this.code = undefined;
    if (this.code) return "refused";
    if (value !== null) {
      const code = await this.upload(value);
      // The record itself was not sent, so nothing of it can be stored.
      if (!this.isOpen) return "not_tried";
      this.code = code;
      if (code) return REFUSALS.has(code) ? "refused" : "not_tried";
    }
    const landed = (at: number, now = value): Outcome => {
      this.sent.set(key, { ...sent, value: now, rev: at, ...(now === value ? {} : { isShared: true }) });
      this.outcomes.set(key, "stored");
      this.land(key, this.sent.get(key)!);
      this.code = undefined;
      if (key === INDEX_KEY && this.plan.some((item) => item !== key && this.outcomes.get(item) !== "stored")) {
        this.listed = this.sent.get(key)!;
        if (sent.isStage) this.outcomes.set(key, "not_tried");
      }
      return "stored";
    };
    // Until there is an answer it is unknown, also for a caller who is answered meanwhile.
    this.sent.set(key, sent);
    this.outcomes.set(key, "unknown");
    let unclear = false;
    for (let sends = 1; ; sends += 1) {
      try {
        return landed(await access.write(key, value, rev));
      } catch (error) {
        const code = errorCode(error);
        if (code !== "conflict") {
          this.code = code;
          if (!unclear && REFUSALS.has(code)) return "refused";
          unclear = true;
        }
      }
      // Refused because of a newer version, and never sent before: nothing of it can be stored.
      if (!unclear) this.outcomes.set(key, "conflict");
      const there = await this.read(key).catch(() => undefined);
      if (there === undefined) return unclear ? "unknown" : "conflict";
      // The record is gone, but someone else has deleted it. There is nothing left to do here, and nothing to undo.
      const isTheirs = value === null && !there && access.isDeletedByOthers(key, rev);
      if ((there?.value ?? null) === value && (value !== null || unclear) && !isTheirs) return landed(there?.rev ?? 0);
      const isNewer = (there?.rev ?? 0) !== rev;
      // An earlier send can have arrived, and someone can have built on it.
      if (unclear && isNewer && !isTheirs) return there && holdsAll(key, sent, there.value, access.author) ? landed(there.rev, there.value) : "unknown";
      // A record that is missing can also have been made and deleted again. Sending it once more would bring it back.
      if (unclear && (rev === 0 || sends >= SENDS)) return "unknown";
      if (isNewer || sends >= SENDS) {
        this.settle(key, "not_tried");
        return "newer";
      }
      await new Promise((resolve) => setTimeout(resolve, RESEND_MS));
      if (!this.isOpen) return unclear ? "unknown" : "conflict";
      this.outcomes.set(key, "unknown");
    }
  }

  /** Stores a new artboard once more in its free place. It is stored already, so nothing is lost if this fails. */
  private async place(key: string): Promise<void> {
    const change = this.change!;
    const frame = change.doc.frames[idOf(key)]!;
    const rev = nextFrameRevision(frame.rev);
    const doc = { ...change.doc, frames: { ...change.doc.frames, [frame.id]: { ...frame, rev } } };
    const sent = this.sent.get(key)!;
    if (!this.isOpen || this.access.isSpent() || sent.isShared) return;
    try {
      const value = serializeFrame(doc, frame.id, surveyOf(doc, this.slots).guests.get(key));
      this.sent.set(key, { ...sent, value, rev: await this.access.write(key, value, sent.rev) });
      this.change = { ...change, doc };
    } catch {
      // Someone works in it already, or the storage has no time. It stays where it is.
    }
  }

  /**
   * Everything is stored. But an artboard or a component that the change refers to can have been deleted at the same moment. And while
   * something was deleted here, someone can have taken a layer of it to another artboard, or have put a link or an instance there that
   * leads to it. The answer names those artboards, because nothing else tells that the two changes do not fit together.
   */
  async checkUses(): Promise<void> {
    this.isDone = true;
    // Nobody hears of it any more, and the next call would have to wait.
    if (!this.isOpen) return;
    let isSure = true;
    const unsure = <T>(value: T) => () => {
      isSure = false;
      return value;
    };
    await Promise.race([this.lookAround(unsure), this.closed]);
    this.isChecked = isSure && this.isOpen;
  }

  private async lookAround(unsure: <T>(value: T) => () => T): Promise<void> {
    if (this.sent.size === 0) return;
    const { doc, uses } = this.change!;
    const before = this.base.doc;
    const deleted = Object.values(before.nodes).filter((node) => !doc.nodes[node.id] && !node.sourceId);
    /** Whether a layer leads to an artboard or a component that this change has taken away. */
    const isCut = ({ linkToArtboardId: link, instanceOf: master }: LayerNode) =>
      Boolean((link && before.frames[link] && !doc.frames[link]) || (master && before.nodes[master]?.component && !doc.nodes[master]?.component));
    const names = new Set(removedTokens(before.tokens, doc.tokens));
    if (deleted.length > 0 || names.size > 0) {
      const keys = (await withTimeout(this.access.storage.keys(FRAME_PREFIX)).catch(unsure<string[]>([]))).filter((key) => doc.frames[idOf(key)] || !this.outcomes.has(key));
      await Promise.all(keys.map(async (key) => {
        const there = await this.read(key).catch(unsure(null));
        const sent = this.sent.get(key);
        if ((there?.rev ?? 0) === (sent?.rev ?? this.base.slots.get(key)?.rev ?? 0)) return;
        const record = there && parseFrame(there.value);
        const nodes = record?.nodes ?? {};
        const leadsNowhere = (there && !record && mentions(there.value, [...names])) || Object.values(nodes).some((node) => isCut(node) || (names.size > 0 && namedTokens(node).some((name) => names.has(name))));
        if (!leadsNowhere && (sent || !deleted.some(({ id, moves = 0 }) => nodes[id] && (nodes[id].moves ?? 0) > moves))) return;
        this.seen.add(key);
        if (sent || names.size > 0) this.cut.add(key);
        else this.outcomes.set(key, "conflict");
      }));
    }
    // Whoever removes a token looks for its uses after that, and whoever uses one looks for it after that. So one of the two sees the other.
    const used = newUses([before, doc], doc.tokens);
    if (used.length > 0) {
      const there = await this.read(INDEX_KEY).catch(unsure(null));
      const list = there && parseIndex(there.value);
      if (list) for (const name of used) if (!Object.hasOwn(list.tokens ?? {}, name)) this.gone.add(name);
      if (!list) unsure(null)();
      if (this.gone.size > 0) this.seen.add(INDEX_KEY);
    }
    const written = [...this.outcomes.keys()].map(idOf).filter((id) => doc.frames[id]);
    const masters = new Set(written.flatMap((id) => subtreeIds(doc.nodes, id)).flatMap((id) => doc.nodes[id]!.instanceOf ?? []));
    const others = uses.filter((key) => key.startsWith(FRAME_PREFIX) && !this.outcomes.has(key));
    await Promise.all(others.map(async (key) => {
      const there = await this.read(key).catch(unsure(undefined));
      if (there === undefined) return;
      const nodes = there ? parseFrame(there.value)?.nodes : undefined;
      if (nodes && !Object.keys(this.base.slots.get(key)?.record?.nodes ?? {}).some((id) => masters.has(id) && !nodes[id]?.component)) return;
      this.seen.add(key);
      this.outcomes.set(key, "conflict");
    }));
  }
}
