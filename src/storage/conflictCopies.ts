import { CONFLICT_PREFIX } from "../core/records.ts";
import { parseConflictKey, sameLook } from "./conflicts.ts";
import { type CanvasStorage, errorCode } from "./types.ts";

/** Marks the copy of the other side's version, which has the same key as ours but another time. */
export const THEIRS = "#theirs";
const COPIES_KEPT = 20;
const TIMEOUT_MS = 15_000;

export function withTimeout<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("storage_timeout")), TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** A conflict copy that is being written. It can take several attempts, and the person can go on editing meanwhile. */
interface Copy {
  copyKey: string;
  rev: number;
  /** All values this client has sent there. One of them in the storage means that the key is ours. */
  readonly sent: (string | null)[];
  /** An equal copy that was there before. Other content must not replace it. */
  readonly found?: boolean;
}

/** The conflict copies of one replacement: `conflict/<key>/<time>`, written before anything on screen is replaced. */
export class ConflictCopies {
  private readonly storage: CanvasStorage;
  private readonly send: (key: string, value: string | null, expectedRev: number | undefined) => Promise<number>;
  private readonly open = new Map<string, Copy>();
  private lastStamp = 0;

  constructor(storage: CanvasStorage, send: ConflictCopies["send"]) {
    this.storage = storage;
    this.send = send;
  }

  isUpToDate(id: string, value: string): boolean {
    return this.open.get(id)?.sent.at(-1) === value;
  }
  keyOf(id: string): string {
    return this.open.get(id)!.copyKey;
  }
  revOf(id: string): number {
    return this.open.get(id)?.rev ?? 0;
  }
  /** Ends this replacement. The next conflict of the same artboard gets a copy of its own. */
  finish(ids: Iterable<string>): void {
    for (const id of ids) this.open.delete(id);
  }

  /** Two copies can come from the same millisecond, on this client or on two. Neither may replace the other. */
  async write(id: string, value: string): Promise<void> {
    const fresh = () => {
      this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
      return `${CONFLICT_PREFIX}${id.replace(THEIRS, "")}/${this.lastStamp}`;
    };
    if (!this.open.has(id) || this.open.get(id)!.found) {
      this.open.delete(id);
      const twin = await this.findEqual(id.replace(THEIRS, ""), value);
      if (twin) {
        this.open.set(id, { ...twin, sent: [value], found: true });
        return;
      }
    }
    const copy = this.open.get(id) ?? { copyKey: fresh(), rev: 0, sent: [] };
    this.open.set(id, copy);
    for (;;) {
      const before = copy.sent.slice();
      // Noted before the answer, because it can get lost. The last place says what is certain to be there.
      copy.sent.splice(0, copy.sent.length, ...before, value, null);
      try {
        copy.rev = await this.send(copy.copyKey, value, copy.rev);
        copy.sent.push(value);
        return;
      } catch (error) {
        if (errorCode(error) !== "conflict") throw error;
        const there = await withTimeout(this.storage.getWithRev(copy.copyKey));
        if (there?.value === value && before.includes(value)) {
          copy.rev = there.rev;
          copy.sent.push(value);
          return;
        }
        if (there && before.includes(there.value)) copy.rev = there.rev;
        else Object.assign(copy, { copyKey: fresh(), rev: 0, sent: [] });
      }
    }
  }

  /** A stored copy of the same artboard that already shows what `value` shows. A second one would tell the person nothing. */
  private async findEqual(sourceKey: string, value: string): Promise<{ copyKey: string; rev: number } | null> {
    const keys = await withTimeout(this.storage.keys(`${CONFLICT_PREFIX}${sourceKey}/`));
    for (const copyKey of keys) {
      if (parseConflictKey(copyKey)?.sourceKey !== sourceKey) continue;
      const found = await withTimeout(this.storage.getWithRev(copyKey));
      if (found && sameLook(found.value, value)) return { copyKey, rev: found.rev };
    }
    return null;
  }

  /** Keeps the newest copies. */
  async prune(): Promise<void> {
    const copies = await withTimeout(this.storage.keys(CONFLICT_PREFIX));
    const stamp = (key: string) => Number(key.slice(key.lastIndexOf("/") + 1)) || 0;
    for (const key of copies.sort((a, b) => stamp(b) - stamp(a)).slice(COPIES_KEPT)) await this.send(key, null, undefined);
  }
}
