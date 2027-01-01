import { createId } from "../core/ids.ts";
import { withTimeout } from "./conflictCopies.ts";
import { type CanvasStorage, errorCode } from "./types.ts";

/** Outside of the document, so that no window takes it for a part of that. */
export const TURN_KEY = "lock/agents";
/** Whoever has held the turn for longer than this has closed its page or lost its connection. */
const GONE_MS = 5_000;

/** Another agent's change is on its way. Nothing was written, and the call tries again a moment later. */
export class Occupied extends Error {}

/**
 * Two records cannot be written at once. So a change of several records is stored in part for a moment, and may be taken back.
 * Another agent must not build on that. Therefore such a change holds the turn while it is written, and all other agents wait.
 * The revisions of the records still protect everything, also from people, who never wait, and if a holder disappears.
 */
export class Turn {
  private readonly storage: CanvasStorage;
  private readonly send: (key: string, value: string | null, expectedRev: number) => Promise<number>;
  /** The revision of the record while this window holds the turn. */
  private held: number | null = null;
  /** Someone else's turn, and when this window first saw it. */
  private seen: { readonly value: string; readonly since: number } | null = null;

  constructor(storage: CanvasStorage, send: Turn["send"]) {
    this.storage = storage;
    this.send = send;
  }

  async isFree(): Promise<boolean> {
    const there = await withTimeout(this.storage.getWithRev(TURN_KEY));
    if (!there) return true;
    if (this.seen?.value !== there.value) this.seen = { value: there.value, since: Date.now() };
    else if (Date.now() - this.seen.since >= GONE_MS) await this.send(TURN_KEY, null, there.rev).catch(() => undefined);
    return false;
  }

  /** Answers false if someone else has the turn. Throws if the storage does not take the record. */
  async take(): Promise<boolean> {
    const value = createId("turn-");
    try {
      this.held = await this.send(TURN_KEY, value, 0);
      return true;
    } catch (error) {
      const there = await withTimeout(this.storage.getWithRev(TURN_KEY));
      if (there?.value === value) {
        this.held = there.rev;
        return true;
      }
      if (errorCode(error) !== "conflict") throw error;
      await this.isFree();
      return false;
    }
  }

  /** Nobody waits for this. If it fails each time, the others go on after a while. */
  async give(): Promise<void> {
    const rev = this.held;
    this.held = null;
    for (let tries = 0; rev !== null && tries < 3; tries += 1) {
      try {
        await this.send(TURN_KEY, null, rev);
        return;
      } catch (error) {
        if (errorCode(error) === "conflict") return;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }
}

