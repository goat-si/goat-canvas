import { FRAME_PREFIX, parseFrame, serializeFrame } from "../core/records.ts";
import type { CanvasDoc } from "../core/types.ts";
import { withTimeout } from "./conflictCopies.ts";
import { COPY_SUFFIX, matchesCopy, restoreMarkerKey, type RestoreConflictResult } from "./conflicts.ts";
import type { CanvasStorage } from "./types.ts";

/** Serialize cleanup with storage writes. An undo must leave either its copy or the saved artboard on disk. */
export class RestoreQueue {
  private readonly outstanding = new Map<string, string>();

  async preserve(storage: CanvasStorage): Promise<void> {
    for (const [key, value] of this.outstanding) {
      const stored = await withTimeout(storage.getWithRev(key));
      if (stored && stored.value !== value) throw new Error("A different copy already exists");
      if (!stored) await withTimeout(storage.set(key, value, { expectedRev: 0, keepConflict: false }));
      this.outstanding.delete(key);
    }
  }

  async complete(storage: CanvasStorage, result: RestoreConflictResult, current: () => CanvasDoc): Promise<void> {
    const { doc, frameId, copyKey, copyRev, copyValue } = result;
    const expected = serializeFrame(doc, frameId);
    const placed = doc.frames[frameId]!;
    const unchanged = () => expected !== null && serializeFrame(current(), frameId) === expected;
    const stored = await withTimeout(storage.getWithRev(FRAME_PREFIX + frameId));
    const frame = stored && parseFrame(stored.value);
    const original = parseFrame(copyValue);
    if (!original || !frame || frame.frame.id !== frameId || frame.frame.restoredFrom !== copyKey ||
      frame.frame.pageId !== placed.pageId || frame.frame.x !== placed.x || frame.frame.y !== placed.y ||
      !matchesCopy({ ...doc, nodes: frame.nodes, frames: { [frameId]: frame.frame } }, frameId, original, COPY_SUFFIX) || !unchanged()) {
      throw new Error("The restored artboard changed. Try again");
    }
    const backup = restoreMarkerKey(copyKey);
    const kept = await withTimeout(storage.getWithRev(backup));
    if (kept && kept.value !== copyValue) throw new Error("A previous recovery is still pending");
    const marker = kept ?? await withTimeout(storage.set(backup, copyValue, { expectedRev: 0, keepConflict: false }));
    if (!unchanged()) throw new Error("The restored artboard changed during recovery");
    if (!result.backup) await withTimeout(storage.delete(copyKey, { expectedRev: copyRev }));
    if (!unchanged()) throw new Error("The restored artboard changed during recovery");
    try {
      await withTimeout(storage.delete(backup, { expectedRev: marker.rev }));
    } finally {
      if (!unchanged()) {
        this.outstanding.set(copyKey, copyValue);
        await this.preserve(storage);
      }
    }
    if (!unchanged()) throw new Error("The restored artboard changed during recovery");
  }
}
