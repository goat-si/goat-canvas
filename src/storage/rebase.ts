import type { FrameRecord } from "../core/records.ts";
import { subtreeIds } from "../core/tree.ts";
import type { ArtboardFrame, CanvasDoc, LayerNode } from "../core/types.ts";
import { changedFields, createAuthor, isEdited, joinChildren, lostEdits } from "../core/versions.ts";

/** The unsaved edits of an artboard, ready to be put on top of a version that someone else has stored since. */
export interface Rebase {
  readonly id: string;
  readonly base: FrameRecord;
  readonly theirs: FrameRecord;
  /** The newer artboard with the place and size that were set here. */
  readonly frame: ArtboardFrame;
  readonly locals: readonly { readonly node: LayerNode; readonly frameId: string }[];
  /** Layers that were deleted here and that nobody has touched there. */
  readonly dropped: ReadonlySet<string>;
}

const PLACE = ["pageId", "x", "y", "width", "height"] as const;

/**
 * Whether both sides have set the same field to different values, also where a writer left no note of its edit. What an
 * instance inherits is no edit. Text that meets a new layer inside becomes a layer itself (`splitText`).
 */
function contradicts(was: LayerNode, mine: LayerNode, theirs: LayerNode): boolean {
  if (mine.instanceOf || mine.sourceId || theirs.instanceOf || theirs.sourceId) return false;
  const there = new Set(changedFields(was, theirs));
  const different = new Set(changedFields(mine, theirs));
  const holdsLayers = mine.children.length + theirs.children.length > 0;
  return changedFields(was, mine).some((field) => field !== "children" && !(field === "text" && holdsLayers) && there.has(field) && different.has(field));
}

/**
 * Compares the artboard on screen and the newer stored one with `base`, the version both come from. Answers null where the
 * two sides contradict each other. `moved` tells whether another stored artboard holds the layer in a newer place.
 */
export function rebaseFrame(doc: CanvasDoc, base: FrameRecord, theirs: FrameRecord, moved: (layer: LayerNode) => boolean): Rebase | null {
  const { id } = base.frame;
  const author = doc.author ?? createAuthor();
  const mine = doc.frames[id]!;
  const frame: Record<string, unknown> = { ...theirs.frame };
  for (const key of PLACE) {
    if (mine[key] === base.frame[key] || mine[key] === theirs.frame[key]) continue;
    if (theirs.frame[key] !== base.frame[key]) return null;
    frame[key] = mine[key];
  }
  const locals: Rebase["locals"][number][] = [];
  for (const layer of subtreeIds(doc.nodes, id)) {
    const node = doc.nodes[layer]!;
    const [was, there] = [base.nodes[layer], theirs.nodes[layer]];
    if (was && !there) {
      // Deleted or taken to another artboard there. That stands, unless it would take an edit of this client with it.
      if (!isEdited(node, was)) continue;
      if (!moved(was)) return null;
    }
    if (was && there && contradicts(was, node, there)) return null;
    locals.push({ node: was && there ? joinChildren(was, node, there, author) : node, frameId: id });
  }
  // A layer deleted here comes back if someone has edited it since, or has put something into it.
  const gone = Object.keys(theirs.nodes).filter((layer) => base.nodes[layer] && !doc.nodes[layer]);
  const needed = new Set<string>();
  for (const layer in theirs.nodes) {
    const was = base.nodes[layer];
    const node = theirs.nodes[layer]!;
    if (was && (gone.includes(layer) ? !isEdited(node, was) : (node.moves ?? 0) <= (was.moves ?? 0))) continue;
    for (let at: string | null = layer; at !== null && !needed.has(at); at = theirs.nodes[at]?.parentId ?? null) needed.add(at);
  }
  return { id, base, theirs, frame: frame as unknown as ArtboardFrame, locals, dropped: new Set(gone.filter((layer) => !needed.has(layer))) };
}

/** Whether `after` holds every edit, new layer and move that either side has made since the version both come from. */
export function keepsBoth(before: CanvasDoc, after: CanvasDoc, { id, base, theirs }: Rebase): boolean {
  const kept = (node: LayerNode): boolean => {
    const was = base.nodes[node.id];
    if (was && !isEdited(node, was)) return true;
    const now = after.nodes[node.id];
    if (!now || lostEdits(node, now).length > 0) return false;
    return now.parentId === node.parentId || (was !== undefined && (node.moves ?? 0) <= (was.moves ?? 0));
  };
  return subtreeIds(before.nodes, id).every((layer) => kept(before.nodes[layer]!)) && Object.values(theirs.nodes).every(kept);
}
