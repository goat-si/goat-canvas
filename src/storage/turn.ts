import { createId } from "../core/ids.ts";
import { withTimeout } from "./conflictCopies.ts";
import { type CanvasStorage, errorCode, type StoredValue } from "./types.ts";

/** Outside of the document, so that no window takes it for a part of that. */
export const TURN_KEY = "lock/agents";
/** Whoever has not touched the turn for this long has closed its page, lost its connection or fallen asleep. */
export const GONE_MS = 5_000;
/** A holder that has not touched the turn for this long does that before it writes on. The rest of the time is for that write to arrive. */
const FRESH_MS = 2_000;

/** Another agent's change is on its way. Nothing was written, and the call tries again when that has come to its end. */
export class Occupied extends Error {}

/** What a holder is about to do. Whoever takes the turn over needs it to take the change back. */
export interface Plan {
  /** Every record that the change can write. */
  readonly keys: readonly string[];
  /** The steps of the change as ASCII text. */
  readonly steps: string;
}
type Found = "free" | "held" | "gone";

/** A moment on the two clocks of this machine. One can be set, and the other can stand still while the machine sleeps. */
const moment = () => [Date.now(), performance.now()] as const;
type Moment = ReturnType<typeof moment>;
const since = ([date, time]: Moment) => {
  const [now, later] = moment();
  return { least: Math.min(now - date, later - time), most: Math.max(now - date, later - time) };
};

interface Stored extends Plan {
  /** The turn that has begun the change. Each artboard that is written in it names it. */
  readonly turn: string;
  /** The records that hold the steps, if they are too long for this one. */
  readonly parts: readonly string[];
}
/** `id` is different for everyone who takes the turn, so that nobody takes the record of another one for their own. */
const pack = (id: string, { turn, keys, steps, parts }: Stored) => JSON.stringify({ v: 1, id, turn, keys, ...(parts.length > 0 ? { parts } : { steps }) });
function unpack(text: string): Stored {
  let raw: unknown = null;
  try {
    raw = JSON.parse(text);
  } catch {
    // Not written by this version. There is nothing to take back then.
  }
  const { turn, keys, steps, parts } = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const names = (list: unknown, start: string) => (Array.isArray(list) ? list.filter((key): key is string => typeof key === "string" && key.startsWith(start) && /^[\w/-]+$/.test(key)) : []);
  return { turn: typeof turn === "string" ? turn : "", keys: names(keys, "canvas/"), steps: typeof steps === "string" ? steps : "", parts: names(parts, TURN_KEY + "/") };
}

/**
 * Two records cannot be written at once. So a change of several records is stored in part for a moment, and may be taken back.
 * Another agent must not build on that. Therefore such a change holds the turn while it is written, and all other agents wait.
 * The change counts from the moment in which its turn is given back, and not before. If a holder disappears, the next one takes
 * the turn over, together with the plan, and takes the change back.
 *
 * No time is stored and no clock is compared with another one: whoever waits measures how long the record has not changed.
 */
export class Turn {
  private readonly storage: CanvasStorage;
  private readonly send: (key: string, value: string | null, expectedRev: number) => Promise<number>;
  private held: { readonly turn: string; readonly value: string; readonly rev: number; readonly touched: Moment; readonly parts: readonly string[] } | null = null;
  /** Someone else's turn as it was when it last changed. */
  private seen: { readonly value: string | null; readonly rev: number; readonly at: Moment } | null = null;

  constructor(storage: CanvasStorage, send: Turn["send"]) {
    this.storage = storage;
    this.send = send;
  }

  get isHeld(): boolean {
    return this.held !== null;
  }
  /** The name of the turn that this window holds. */
  get name(): string | undefined {
    return this.held?.turn;
  }

  private read(): Promise<StoredValue | null> {
    return withTimeout(this.storage.getWithRev(TURN_KEY));
  }

  /** The record has just changed. */
  notice(rev: number): void {
    this.seen = { value: null, rev, at: moment() };
  }

  async look(): Promise<Found> {
    const there = await this.read();
    if (!there) {
      this.seen = null;
      return "free";
    }
    const { seen } = this;
    const same = seen?.rev === there.rev && (seen.value === null || seen.value === there.value);
    this.seen = { ...there, at: same ? seen.at : moment() };
    return since(this.seen.at).least >= GONE_MS ? "gone" : "held";
  }

  /** Writes the record. Answers false if someone else has changed it. */
  private async write(value: string, rev: number, { turn, parts }: Pick<Stored, "turn" | "parts">): Promise<boolean> {
    // The others measure from the moment in which this arrives. That is never before now.
    const touched = moment();
    try {
      this.held = { turn, value, rev: await this.send(TURN_KEY, value, rev), touched, parts };
      return true;
    } catch (error) {
      const there = await this.read();
      if (there && there.rev !== rev && there.value === value) {
        this.held = { turn, value, rev: there.rev, touched, parts };
        return true;
      }
      if (errorCode(error) !== "conflict") throw error;
      return false;
    }
  }

  /** Steps that are too long for one record go before it in several, under keys that only this holder uses. */
  private async store(turn: string, plan: Plan): Promise<{ readonly value: string; readonly parts: readonly string[] }> {
    const id = createId("turn-");
    const value = pack(id, { ...plan, turn, parts: [] });
    const limit = this.storage.maxValueBytes;
    if (value.length <= limit) return { value, parts: [] };
    const pieces = Array.from({ length: Math.ceil(plan.steps.length / limit) }, (_, i) => plan.steps.slice(i * limit, (i + 1) * limit));
    const parts = pieces.map((_, i) => `${TURN_KEY}/${id}/${i}`);
    for (const [i, piece] of pieces.entries()) await this.send(parts[i]!, piece, 0);
    return { value: pack(id, { ...plan, turn, parts }), parts };
  }

  /** Answers false if someone else has the turn. Throws if the storage does not take the record. */
  async take(plan: Plan): Promise<boolean> {
    const turn = createId("turn-");
    const { value, parts } = await this.store(turn, plan);
    if (await this.write(value, 0, { turn, parts })) return true;
    await this.remove(parts);
    return false;
  }

  /** Puts a new plan in the place of the old one. Answers false if the turn is lost. */
  async change(plan: Plan): Promise<boolean> {
    const old = this.held;
    if (!old) return false;
    const { value, parts } = await this.store(old.turn, plan);
    const kept = await this.write(value, old.rev, { turn: old.turn, parts });
    await this.remove(kept ? old.parts : parts);
    if (!kept) this.held = null;
    return kept;
  }

  /** To be asked before each write. Answers false if the turn is lost. */
  async keep(): Promise<boolean> {
    const { held } = this;
    if (!held) return false;
    if (since(held.touched).most < FRESH_MS) return true;
    if (await this.write(held.value, held.rev, held)) return true;
    this.held = null;
    return false;
  }

  /** Whether the storage still says that this window has the turn. */
  async isMine(): Promise<boolean> {
    return this.held !== null && (await this.read())?.rev === this.held.rev;
  }

  /** Takes the turn from a holder that is gone. Answers what that one was doing, or null if someone else was faster. */
  async takeOver(): Promise<(Plan & { readonly turn: string }) | null> {
    if ((await this.look()) !== "gone" || !this.seen?.value) return null;
    const { value, rev } = this.seen;
    const old = unpack(value);
    const pieces = await Promise.all(old.parts.map((name) => withTimeout(this.storage.getWithRev(name))));
    const id = createId("turn-");
    // The record goes on naming the old turn, because this window can disappear as well. What it writes names its own.
    if (!(await this.write(pack(id, old), rev, { turn: id, parts: old.parts }))) return null;
    this.seen = null;
    return { turn: old.turn, keys: old.keys, steps: old.parts.length > 0 ? pieces.map((piece) => piece?.value ?? "").join("") : old.steps };
  }

  /** Forgets the turn and leaves its record where it is. Someone will take the change back. */
  drop(): void {
    this.held = null;
  }

  /** Gives the turn back. `lost` says that someone else has taken it over, and `unknown` that the storage has not answered. */
  async give(): Promise<"given" | "lost" | "unknown"> {
    const { held } = this;
    this.held = null;
    if (!held) return "given";
    let unclear = false;
    for (let tries = 0; tries < 3; tries += 1) {
      if (tries > 0) await new Promise((resolve) => setTimeout(resolve, 200));
      try {
        await this.send(TURN_KEY, null, held.rev);
        void this.remove(held.parts).catch(() => undefined);
        return "given";
      } catch (error) {
        // After a write without an answer nobody can tell whether the turn was given back or taken away.
        if (errorCode(error) === "conflict") return unclear ? "unknown" : "lost";
        unclear = true;
      }
    }
    return "unknown";
  }

  private async remove(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const there = await withTimeout(this.storage.getWithRev(key));
      if (there) await this.send(key, null, there.rev).catch(() => undefined);
    }
  }
}

