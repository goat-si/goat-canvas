import type { CanvasDoc } from "./types.ts";

// Ordinary v1 revisions count up from 1. Reserve even numbers in the upper
// safe-integer range for views assembled from independently saved records.
// A later ordinary edit must never accidentally satisfy such a precondition.
const PROJECTED = 2 ** 52;

export const isProjectedRevision = (rev: number) => rev >= PROJECTED && rev % 2 === 0;

export function nextFrameRevision(rev: number): number {
  if (rev < PROJECTED - 1) return rev + 1;
  return rev + (rev % 2 === 0 ? 1 : 2);
}

/** A revision for what only this window shows at the moment. No stored version ever has it, so what was read here cannot pass for one. */
export function passingRevision(): number {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  return PROJECTED + 2 * ((high! % 2 ** 19) * 2 ** 32 + low!);
}

/** A projection is identified by the stored revision and the revisions of
 * its contributing frames. Distinguish equal totals with different sources.
 * These are document preconditions, never the storage adapter's CAS token. */
export function projectedRevision(doc: CanvasDoc, home: string, sources: ReadonlySet<string>): number {
  const inputs = [home, ...[...sources].sort()].map((id) => [id, doc.frames[id]!.rev] as const);
  // Split the 51 available bits between the edit count and a stable tag for
  // this combination of records. Keep every intermediate a safe integer.
  const range = 2 ** 24;
  let count = 0;
  let tag = 0;
  for (const [id, rev] of inputs) {
    count = (count + rev % range) % range;
    for (const char of `${id}:${rev},`) tag = (Math.imul(tag, 31) + char.charCodeAt(0)) >>> 0;
  }
  const tags = 2 ** 27;
  return PROJECTED + 2 * (count * tags + tag % tags);
}
