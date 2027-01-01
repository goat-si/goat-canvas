import { FRAME_PREFIX, parseFrame, serializeFrame } from "../core/records.ts";
import type { CanvasDoc } from "../core/types.ts";
import { hydrateFrameAssets } from "./assets.ts";
import { withTimeout } from "./conflictCopies.ts";
import { COPY_SUFFIX, matchesCopy, pruneRestoreMarkers, restoreMarkerKey, readMarker, type RestoreConflictResult } from "./conflicts.ts";
import type { CanvasStorage } from "./types.ts";

/** The caller serializes this with saves, including the save that persists an Undo. */
export async function completeRestore(storage: CanvasStorage, result: RestoreConflictResult, current: () => CanvasDoc): Promise<void> {
  const { doc, frameId, copyKey, copyRev, copyValue } = result;
  const expected = serializeFrame(doc, frameId);
  const placed = doc.frames[frameId]!;
  const check = () => {
    if (!expected || serializeFrame(current(), frameId) !== expected) throw new Error("The restored artboard changed during recovery");
  };
  const stored = await withTimeout(storage.getWithRev(FRAME_PREFIX + frameId));
  const hydratedStored = stored ? await hydrateFrameAssets(storage, stored.value) : null;
  const hydratedCopy = await hydrateFrameAssets(storage, copyValue);
  const frame = hydratedStored ? parseFrame(hydratedStored) : null;
  const original = hydratedCopy ? parseFrame(hydratedCopy) : null;
  if (!original || !frame || frame.frame.id !== frameId || frame.frame.restoredFrom !== copyKey ||
    frame.frame.pageId !== placed.pageId || frame.frame.x !== placed.x || frame.frame.y !== placed.y ||
    !matchesCopy({ ...doc, nodes: frame.nodes, frames: { [frameId]: frame.frame } }, frameId, original, COPY_SUFFIX)) {
    throw new Error("The restored artboard changed. Try again");
  }
  check();
  const backup = restoreMarkerKey(copyKey);
  const kept = await withTimeout(readMarker(storage, copyKey));
  if (kept && kept.value !== copyValue) throw new Error("A previous recovery is still pending");
  // Keep a pending copy discoverable until removal is confirmed, even if the saved
  // artboard still exists because the Undo that removes it could not yet be written.
  const marker = kept ?? await withTimeout(storage.set(backup, copyValue, { expectedRev: 0, keepConflict: false }));
  check();
  if (!result.backup) await withTimeout(storage.delete(copyKey, { expectedRev: copyRev }));
  check();
  // Acknowledge the destination without deleting the only remaining original payload.
  const header = [frameId, placed.pageId, placed.x, placed.y, placed.width, placed.height].join(" ");
  await withTimeout(storage.set(backup, header + "\n" + copyValue, { expectedRev: marker.rev, keepConflict: false }));
  check();
  await withTimeout(pruneRestoreMarkers(storage, current, copyKey));
  check();
}
