import { ASSET_CHUNK_BYTES, ASSET_PREFIX, ASSET_REF_PREFIX, type ChunkedAsset, extractFrameAssets, hydrateFrameAssets, storeFrameAssets } from "./assets.ts";
import type { CanvasStorage } from "./types.ts";

/** What reads from the storage needs. */
export type Reader = Pick<CanvasStorage, "getWithRev" | "keys">;

/** The writes of this minute are used up. What is stored of an image stays, and the next try goes on from there. */
export class OutOfBudget extends Error {
  readonly delay: number;
  constructor(delay: number) {
    super("rate_limited");
    this.delay = delay;
  }
}

/** Put before an artboard of which an image is missing or damaged, so that nobody can read it and save it without the image. */
const UNREADABLE = "image missing ";

/**
 * Large images lie next to the artboards that use them, in pieces. The rest of the storage code knows nothing of that: it reads and
 * writes whole artboards. The pieces are stored before the artboard that refers to them.
 */
export class FrameAssets {
  /** The storage with whole artboards, and without the keys of the pieces. */
  readonly reader: Reader;
  private readonly storage: CanvasStorage;
  private readonly images = new Map<string, string>();
  private readonly hashes = new Map<string, string>();
  private readonly stored = new Set<string>();
  /** The same artboard is measured first and written right after that. */
  private last: { readonly value: string; readonly parts: ReturnType<typeof extractFrameAssets> } | null = null;

  constructor(storage: CanvasStorage) {
    this.storage = storage;
    this.reader = {
      getWithRev: async (key) => {
        const found = await storage.getWithRev(key);
        if (!found?.value.includes(ASSET_REF_PREFIX)) return found;
        const value = await hydrateFrameAssets(storage, found.value, this.images);
        if (value !== null) this.noteStored(found.value);
        return { ...found, value: value ?? UNREADABLE + found.value };
      },
      keys: async (prefix) => (await storage.keys(prefix)).filter((key) => !key.startsWith(ASSET_PREFIX)),
    };
  }

  private get chunkBytes(): number {
    return Math.min(ASSET_CHUNK_BYTES, Math.max(1024, this.storage.maxValueBytes - 1024));
  }

  /** The images of an artboard that was just read are there. To look for them again would hold up a page that goes away. */
  private noteStored(value: string): void {
    for (const [, hash, count] of value.matchAll(/goat-asset:\/\/sha256\/([0-9a-f]{64})\?chunks=(\d+)/g)) {
      if (Math.ceil((this.images.get(hash!)?.length ?? 0) / this.chunkBytes) === Number(count)) this.stored.add(hash!);
    }
  }

  private split(value: string): ReturnType<typeof extractFrameAssets> {
    if (this.last?.value !== value) this.last = { value, parts: extractFrameAssets(value, { chunkBytes: this.chunkBytes, hashes: this.hashes }) };
    return this.last.parts;
  }

  /** Whether the storage does not take this record, not counting the images that are stored next to it. */
  isTooLarge(value: string): boolean {
    return new TextEncoder().encode(this.split(value).frameJson).length > this.storage.maxValueBytes;
  }

  /** The images of `value` that may not be stored yet. */
  missing(value: string): readonly ChunkedAsset[] {
    return this.split(value).assets.filter(({ hash }) => !this.stored.has(hash));
  }

  /** What is written for `value`, once its images are stored. */
  wire(value: string): string {
    return this.split(value).frameJson;
  }

  /** Stores images piece by piece. `delay` says how long the next write has to wait. Rejects with OutOfBudget if that is not zero. */
  async upload(assets: readonly ChunkedAsset[], write: (key: string, value: string) => Promise<number>, delay: () => number): Promise<void> {
    const { pausedMs } = await storeFrameAssets(this.storage, assets, write, this.stored, { cache: this.images, waitForBudget: delay });
    // The artboard itself needs room as well.
    const wait = pausedMs || delay();
    if (wait > 0) throw new OutOfBudget(wait);
  }
}
