import type { Replaced } from "../core/history.ts";
import type { FrameRecord } from "../core/records.ts";
import { subtreeIds } from "../core/tree.ts";
import type { ArtboardFrame, CanvasDoc, LayerNode } from "../core/types.ts";
import { createAuthor, isEdited, joinChildren, lostEdits, mergeVersions, overtaken, putAgain, putOnTop } from "../core/versions.ts";

/** The unsaved edits of an artboard, ready to be put on top of a version that someone else has stored since. */
export interface Rebase {
  readonly id: string;
  readonly base: FrameRecord;
  readonly theirs: FrameRecord;
  /** The newer artboard with the place and size that were set here. */
  readonly frame: ArtboardFrame;
  readonly replaced: Replaced["frames"];
  readonly locals: readonly { readonly node: LayerNode; readonly frameId: string }[];
  /** Layers that were deleted here and that nobody has touched there. */
  readonly dropped: ReadonlySet<string>;
}

/** The local layers that come before newer stored versions of them. */
export interface Kept {
  readonly nodes: ReadonlyMap<string, LayerNode>;
  readonly replaced: Replaced["nodes"];
  readonly beaten: Replaced["beaten"];
  /** Layers in artboards without other unsaved edits. Their artboard has to be stored again. */
  readonly again: readonly { readonly node: LayerNode; readonly frameId: string }[];
}

const PLACE = ["pageId", "x", "y", "width", "height"] as const;
const moves = (node: LayerNode | undefined) => node?.moves ?? 0;

/** The layers `ids` as all of `records` together say: the place that was set last, and each field in its newest version. */
function versionsIn(records: readonly FrameRecord[], ids: ReadonlySet<string>): Map<string, { readonly node: LayerNode; readonly frameId: string }> {
  const found = new Map<string, { node: LayerNode; frameId: string }>();
  for (const { frame, nodes } of records) {
    for (const id in nodes) {
      if (!ids.has(id)) continue;
      const node = nodes[id]!;
      const other = found.get(id);
      const lead = other ? moves(node) - moves(other.node) : 1;
      const wins = !other || lead > 0 || (lead === 0 && frame.id < other.frameId);
      found.set(id, wins ? { node: other ? mergeVersions(node, other.node) : node, frameId: frame.id } : { ...other, node: mergeVersions(other.node, node) });
    }
  }
  return found;
}

/**
 * A person's edit that is not stored yet was made last. So it comes on top of `newer`, the artboards that others have stored
 * since, also where both have set the same field or moved the same layer. `stored` are the versions known until now, and
 * `isOpen` tells whether an artboard has unsaved edits.
 *
 * A layer can also be stored in two artboards at the same moment, and neither side knew of the other. If it was edited in both,
 * `isMet` names the artboard in which this window has met the other version while saving. So it is the later one, and keeps its
 * value. If it was moved to both, all windows show it in the same one, and the window of the other move (`own`) stores it again.
 */
export function keepMine(
  doc: CanvasDoc, homes: ReadonlyMap<string, string>, stored: readonly FrameRecord[], newer: readonly FrameRecord[],
  isOpen: (frameId: string) => boolean | null, isMet: (frameId: string) => boolean, own: ReadonlyMap<string, number>,
): Kept {
  const nodes = new Map<string, LayerNode>();
  const replaced: { was: LayerNode; theirs: LayerNode; fields: string[] }[] = [];
  const beaten: { mine: LayerNode; fields: string[] }[] = [];
  const again: { node: LayerNode; frameId: string }[] = [];
  const ids = new Set(newer.flatMap((record) => Object.keys(record.nodes)).filter((id) => homes.has(id)));
  const [before, after] = [versionsIn(stored, ids), versionsIn(newer, ids)];
  const known = new Map(stored.map((record) => [record.frame.id, record.nodes]));
  const author = doc.author ?? createAuthor();
  for (const [id, { node: found, frameId }] of after) {
    const home = homes.get(id)!;
    const was = before.get(id)?.node;
    const open = isOpen(home);
    if (!was || open === null) continue;
    const mine = doc.nodes[id]!;
    if (!open) {
      const met = home !== frameId && isMet(frameId);
      const gone = met ? [] : overtaken(mine, found, author, home === frameId);
      if (gone.length > 0) beaten.push({ mine, fields: gone });
      if (home === frameId) continue;
      const base = known.get(frameId)?.[id] ?? was;
      const top = met ? putAgain(base, mine, found, author) : { node: mine, replaced: [] };
      const fields = [...top.replaced];
      let { node } = top;
      if (own.get(id) === moves(mine) && moves(found) === moves(mine) && found.parentId !== mine.parentId) {
        if (home > frameId) node = { ...node, moves: moves(mine) + 1 };
        fields.push("parentId");
      }
      if (node !== mine) {
        nodes.set(id, node);
        again.push({ node, frameId: home });
      }
      if (fields.length > 0) replaced.push({ was: base, theirs: found, fields });
      continue;
    }
    // A version from before the last known move is a leftover. Only what it knows better counts.
    const theirs = moves(found) < moves(was) ? mergeVersions(was, found) : found;
    const top = putOnTop(was, mine, theirs, author);
    const fields = [...top.replaced];
    let { node } = top;
    if (moves(mine) > moves(was)) {
      if (mine.parentId === was.parentId) {
        // Moved and put back. Nothing of that is left to store.
        const { moves: _moves, ...rest } = node;
        node = was.moves ? { ...rest, moves: was.moves } : rest;
      } else if (moves(theirs) > moves(was) && theirs.parentId !== mine.parentId) {
        node = { ...node, moves: Math.max(moves(mine), moves(theirs)) + 1 };
        fields.push("parentId");
      }
    }
    if (node !== mine) nodes.set(id, node);
    if (fields.length > 0) replaced.push({ was, theirs, fields });
  }
  return { nodes, replaced, beaten, again };
}

/**
 * Puts the unsaved edits of an artboard on top of the newer stored one. `base` is the version both come from. Answers null if
 * the place of an edit is gone. `moved` tells whether another stored artboard holds the layer in a newer place.
 */
export function rebaseFrame(doc: CanvasDoc, base: FrameRecord, theirs: FrameRecord, moved: (layer: LayerNode) => boolean): Rebase | null {
  const { id } = base.frame;
  const author = doc.author ?? createAuthor();
  const mine = doc.frames[id]!;
  // An artboard whose page was deleted waits on the first page. Nobody has moved it there.
  const waits = !doc.pages.some((page) => page.id === base.frame.pageId);
  const set = PLACE.filter((key) => mine[key] !== base.frame[key] && mine[key] !== theirs.frame[key] && !(key === "pageId" && waits));
  const frame = { ...theirs.frame, ...Object.fromEntries(set.map((key) => [key, mine[key]])) };
  const fields = set.filter((key) => theirs.frame[key] !== base.frame[key]);
  const locals: Rebase["locals"][number][] = [];
  for (const layer of subtreeIds(doc.nodes, id)) {
    const node = doc.nodes[layer]!;
    const [was, there] = [base.nodes[layer], theirs.nodes[layer]];
    if (was && !there) {
      // Deleted or taken to another artboard there. That stands, unless it would take an edit of this client with it.
      if (!isEdited(node, was)) continue;
      if (!moved(was)) return null;
    }
    locals.push({ node: was && there ? joinChildren(was, node, there, author) : node, frameId: id });
  }
  // A layer deleted here comes back if someone has edited it since, or has put something into it.
  const gone = Object.keys(theirs.nodes).filter((layer) => base.nodes[layer] && !doc.nodes[layer]);
  const needed = new Set<string>();
  for (const layer in theirs.nodes) {
    const was = base.nodes[layer];
    const node = theirs.nodes[layer]!;
    if (was && (gone.includes(layer) ? !isEdited(node, was) : moves(node) <= moves(was))) continue;
    for (let at: string | null = layer; at !== null && !needed.has(at); at = theirs.nodes[at]?.parentId ?? null) needed.add(at);
  }
  return {
    id, base, theirs, frame, locals, dropped: new Set(gone.filter((layer) => !needed.has(layer))),
    replaced: fields.length > 0 ? [{ was: base.frame, theirs: theirs.frame, fields }] : [],
  };
}

/** Whether `after` holds every edit, new layer and move that either side has made since the version both come from, or `replaced` names it. */
export function keepsBoth(before: CanvasDoc, after: CanvasDoc, { id, base, theirs }: Rebase, replaced: Kept["replaced"]): boolean {
  const kept = (node: LayerNode, mine: boolean): boolean => {
    const was = base.nodes[node.id];
    if (was && !isEdited(node, was)) return true;
    const now = after.nodes[node.id];
    const named = mine ? [] : replaced.filter((item) => item.theirs.id === node.id).flatMap(({ fields }) => fields);
    if (!now || lostEdits(node, now).some((field) => !named.includes(field))) return false;
    return now.parentId === node.parentId || (was !== undefined && moves(node) <= moves(was)) || (!mine && moves(now) > moves(node));
  };
  return subtreeIds(before.nodes, id).every((layer) => kept(before.nodes[layer]!, true)) && Object.values(theirs.nodes).every((node) => kept(node, false));
}
