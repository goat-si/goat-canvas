import { ancestorsOf } from "../core/tree.ts";
import type { CanvasDoc } from "../core/types.ts";

/** The layers a person should look at. A box also counts as changed when a layer in it came or went, and that says nothing new. */
export function innermost(doc: CanvasDoc, ids: readonly string[]): string[] {
  const alive = ids.filter((id) => doc.nodes[id]);
  const holders = new Set(alive.flatMap((id) => ancestorsOf(doc, id).map((node) => node.id)));
  return alive.filter((id) => !holders.has(id));
}
