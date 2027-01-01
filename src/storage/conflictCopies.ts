import { CONFLICT_PREFIX } from "../core/records.ts";
import { lookOf, parseConflictKey } from "./conflicts.ts";
import { type CanvasStorage, errorCode } from "./types.ts";

/** Marks the copy of the other side's version, which belongs to the same artboard as ours. */
export const THEIRS = "#theirs";
const COPIES_KEPT = 20;
const TIMEOUT_MS = 15_000;
const MINUTE = 60_000;
const TWIN_MS = 300;

export function withTimeout<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("storage_timeout")), TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

interface Copy {
  readonly copyKey: string;
  readonly rev: number;
  readonly value: string;
  /** Written for this replacement. A copy that was there before belongs to someone else too. */
  readonly made: boolean;
}

/** The time of a copy, to the minute. The rest follows from its content, so that two windows give an equal copy the same key. */
function stampOf(look: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < look.length; i += 1) hash = Math.imul(hash ^ look.charCodeAt(i), 0x01000193) >>> 0;
  return Math.floor(Date.now() / MINUTE) * MINUTE + (hash % MINUTE);
}

/**
 * The conflict copies of one replacement: `conflict/<key>/<time>`, written before anything on screen is replaced. A copy never
 * changes. If the person goes on editing meanwhile, a new one takes its place.
 */
export class ConflictCopies {
  private readonly storage: CanvasStorage;
  private readonly send: (key: string, value: string | null, expectedRev: number | undefined) => Promise<number>;
  private readonly open = new Map<string, Copy>();
  /** Keys written for a replacement that is not finished, also if the answer got lost. */
  private readonly sent = new Set<string>();

  constructor(storage: CanvasStorage, send: ConflictCopies["send"]) {
    this.storage = storage;
    this.send = send;
  }

  isUpToDate(id: string, value: string): boolean {
    return this.open.get(id)?.value === value;
  }
  keyOf(id: string): string {
    return this.open.get(id)!.copyKey;
  }
  revOf(id: string): number {
    return this.open.get(id)?.rev ?? 0;
  }
  /** Ends this replacement. The next conflict of the same artboard gets a copy of its own. */
  finish(ids: Iterable<string>): void {
    for (const id of ids) {
      this.sent.delete(this.open.get(id)?.copyKey ?? "");
      this.open.delete(id);
    }
  }

  async write(id: string, value: string): Promise<void> {
    const source = id.replace(THEIRS, "");
    const look = lookOf(value);
    const last = this.open.get(id);
    const copy = (await this.findEqual(source, value, look)) ?? (await this.orTwin(source, await this.create(source, value, look), look));
    this.open.set(id, copy);
    if (!last?.made || last.copyKey === copy.copyKey) return;
    // Nobody needs the version from a moment ago.
    await this.remove(last);
  }

  private async create(source: string, value: string, look: string): Promise<Copy> {
    for (let stamp = stampOf(look); ; stamp += 1) {
      const copyKey = `${CONFLICT_PREFIX}${source}/${stamp}`;
      const again = this.sent.has(copyKey);
      this.sent.add(copyKey);
      try {
        return { copyKey, rev: await this.send(copyKey, value, 0), value, made: true };
      } catch (error) {
        if (errorCode(error) !== "conflict") throw error;
        // Someone else was first. Only a write from before, whose answer got lost, can have made it ours.
        if (!again) this.sent.delete(copyKey);
        const equal = await this.claim(copyKey, value, look);
        if (equal) return equal;
        this.sent.delete(copyKey);
      }
    }
  }

  /**
   * Two windows that make the same copy on both sides of a full minute give it different keys. One of the two is enough: the window
   * with the later key takes the other one at once. The other window waits for that first, so that they do not change places.
   */
  private async orTwin(source: string, copy: Copy, look: string): Promise<Copy> {
    if (!copy.made) return copy;
    const twins = async () => {
      const keys = (await withTimeout(this.storage.keys(`${CONFLICT_PREFIX}${source}/`))).filter((key) => key !== copy.copyKey && parseConflictKey(key)?.sourceKey === source);
      const values = await Promise.all(keys.map(async (key) => [key, await withTimeout(this.storage.getWithRev(key))] as const));
      return values.filter(([, there]) => there && lookOf(there.value) === look).map(([key]) => key).sort();
    };
    let [twin] = await twins();
    if (twin && twin > copy.copyKey) {
      await new Promise((resolve) => setTimeout(resolve, TWIN_MS));
      [twin] = await twins();
    }
    const other = twin === undefined ? null : await this.claim(twin, copy.value, look);
    if (!other) return copy;
    this.sent.delete(copy.copyKey);
    await this.remove(copy);
    return other;
  }

  /** Removes a copy, unless another window has taken it for its own since. */
  private async remove({ copyKey, rev }: Copy): Promise<void> {
    await this.send(copyKey, null, rev).catch((error) => {
      if (errorCode(error) !== "conflict") throw error;
    });
  }

  /** A stored copy of the same artboard that already shows what `value` shows. A second one would tell the person nothing. */
  private async findEqual(source: string, value: string, look: string): Promise<Copy | null> {
    for (const copyKey of await withTimeout(this.storage.keys(`${CONFLICT_PREFIX}${source}/`))) {
      const equal = parseConflictKey(copyKey)?.sourceKey === source ? await this.claim(copyKey, value, look) : null;
      if (equal) return equal;
    }
    return null;
  }

  /** Takes over an equal copy. Writing it once more gives it a new revision, so that whoever made it does not remove it now. */
  private async claim(copyKey: string, value: string, look: string): Promise<Copy | null> {
    for (;;) {
      const found = await withTimeout(this.storage.getWithRev(copyKey));
      if (!found || (found.value !== value && lookOf(found.value) !== look)) return null;
      if (this.sent.has(copyKey) && found.value === value) return { copyKey, rev: found.rev, value, made: true };
      try {
        return { copyKey, rev: await this.send(copyKey, found.value, found.rev), value, made: false };
      } catch (error) {
        if (errorCode(error) !== "conflict") throw error;
      }
    }
  }

  /** Keeps the newest copies. */
  async prune(): Promise<void> {
    const copies = await withTimeout(this.storage.keys(CONFLICT_PREFIX));
    const stamp = (key: string) => Number(key.slice(key.lastIndexOf("/") + 1)) || 0;
    for (const key of copies.sort((a, b) => stamp(b) - stamp(a)).slice(COPIES_KEPT)) await this.send(key, null, undefined);
  }
}
