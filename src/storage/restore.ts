import { FRAME_PREFIX, parseFrame, serializeFrame } from "../core/records.ts";
import type { CanvasDoc } from "../core/types.ts";
import { withTimeout } from "./conflictCopies.ts";
import { COPY_SUFFIX, dismissConflictCopy, matchesCopy, type RestoreConflictResult } from "./conflicts.ts";
import type { CanvasStorage } from "./types.ts";

export async function completeRestore(storage: CanvasStorage, result: RestoreConflictResult, current: () => CanvasDoc): Promise<void> {
  const { doc, frameId, copyKey, copyRev, copyValue } = result;
  const expected = serializeFrame(doc, frameId);
  const unchanged = () => expected !== null && serializeFrame(current(), frameId) === expected;
  const stored = await withTimeout(storage.getWithRev(FRAME_PREFIX + frameId));
  const frame = stored && parseFrame(stored.value);
  const original = parseFrame(copyValue);
  if (!original || !frame || frame.frame.id !== frameId || frame.frame.restoredFrom !== copyKey ||
    !matchesCopy({ ...doc, nodes: frame.nodes, frames: { [frameId]: frame.frame } }, frameId, original, COPY_SUFFIX) || !unchanged()) {
    throw new Error("The restored artboard changed. Try again");
  }
  try {
    await withTimeout(dismissConflictCopy(storage, copyKey, copyRev));
  } finally {
    // An undo while delete is in flight needs the original again, even if the delete lost its reply.
    if (!unchanged() && !(await withTimeout(storage.getWithRev(copyKey)))) {
      await withTimeout(storage.set(copyKey, copyValue, { expectedRev: 0, keepConflict: false }));
    }
  }
  if (!unchanged()) throw new Error("The restored artboard changed during recovery");
}
