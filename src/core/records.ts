import { isProjectedRevision, passingRevision } from "./frameRevision.ts";
import { MAX_STORED_MESSAGES } from "./comments.ts";
import { createDoc } from "./pages.ts";
import { checkedRoles, dropNested, dropOrphans, parseLinks, reconcileComponents } from "./components.ts";
import { isId } from "./ids.ts";
import { mergeRecord, sanitizeStyles } from "./css.ts";
import { repairTree } from "./history.ts";
import { MAX_FRAME, MAX_LAYERS, MIN_FRAME } from "./patch.ts";
import { cleanName, cleanText, isAllowedTag, isContainerTag, isSvgTag, isVoidTag, sanitizeAttrs } from "./sanitizer.ts";
import { checkTokenLimit, replaceReferences, sanitizeTokens, type TokenMap } from "./tokens.ts";
import { orderBack, sameList, sameNode, shallowEqual, subtreeIds } from "./tree.ts";
import { mergeVersions, parseEdits, sameEdits, splitTexts } from "./versions.ts";
import type { ArtboardFrame, CanvasComment, CanvasDoc, CanvasPage, LayerNode } from "./types.ts";

export const INDEX_KEY = "canvas/index";
export const FRAME_PREFIX = "canvas/frame/";
export const COMMENT_PREFIX = "canvas/comment/";
export const CONFLICT_PREFIX = "conflict/";

export interface FrameRecord {
  readonly frame: ArtboardFrame;
  readonly nodes: Readonly<Record<string, LayerNode>>;
  /**
   * The layers that a list names as they were written, if one of them is not stored here. A group that waits here only until its new
   * artboard has the newest version can stand alone, and the order of the layers in it can be what is newest.
   */
  readonly lists?: Readonly<Record<string, readonly string[]>>;
}
export interface IndexRecord {
  readonly tokens?: TokenMap;
  readonly name: string;
  readonly pages: readonly CanvasPage[];
  /** Artboards whose keys are being deleted. Listed first, so that a half-finished delete is completed on load. */
  readonly deletedFrames: readonly string[];
  /** The revision each of them had when it was deleted. A newer one was brought back by an edit and must not be deleted. */
  readonly deletedAt?: Readonly<Record<string, number>>;
  /** During the first save, the artboards of the sample design that are still to be stored. One that is missing was not deleted then. */
  readonly unwritten?: readonly string[];
}

/** `guests` are layers on their way to another artboard. They stay here until that one is stored. */
export function serializeFrame(doc: CanvasDoc, frameId: string, guests: readonly LayerNode[] = []): string | null {
  const frame = doc.frames[frameId];
  if (!frame) return null;
  const own = subtreeIds(doc.nodes, frameId);
  const here = new Set([...own, ...guests.map((node) => node.id)]);
  const kept = guests.map((node) => (node.parentId && here.has(node.parentId) ? node : { ...node, parentId: frameId }));
  return JSON.stringify({ v: 1, frame, nodes: [...own.map((id) => doc.nodes[id]), ...kept] });
}
function indexTokens(input: unknown) {
  const tokens = sanitizeTokens(input);
  return Object.keys(tokens).length ? { tokens } : {};
}
export function serializeIndex({ tokens, ...index }: IndexRecord): string {
  checkTokenLimit(tokens);
  return JSON.stringify({ v: 1, ...index, ...indexTokens(tokens) });
}
export const serializeComment = (comment: CanvasComment) => JSON.stringify({ v: 1, comment });

type Raw = Record<string, unknown>;
const isObject = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
const number = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const size = (value: unknown, fallback: number) => Math.min(MAX_FRAME, Math.max(MIN_FRAME, number(value, fallback)));

function parse(text: string): Raw | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) && value.v === 1 ? value : null;
  } catch {
    return null;
  }
}

/** Reads one stored layer. The root of an artboard has no parent. */
export function parseLayer(item: unknown, dropped: string[] = []): LayerNode | null {
  if (!isObject(item) || !isId(item.id) || typeof item.tag !== "string" || !isAllowedTag(item.tag)) {
    dropped.push("stored layer: not readable");
    return null;
  }
  const name = cleanName(typeof item.name === "string" ? item.name : "") || item.tag;
  return {
    id: item.id, tag: item.tag, name, parentId: isId(item.parentId) ? item.parentId : null,
    children: Array.isArray(item.children) ? item.children.filter(isId) : [],
    styles: mergeRecord({}, sanitizeStyles(item.styles as never, dropped, `"${name}"`)),
    attrs: mergeRecord({}, sanitizeAttrs(item.tag, item.attrs as never, dropped, `"${name}"`)),
    ...(typeof item.text === "string" && !isVoidTag(item.tag) ? { text: cleanText(item.text) } : {}),
    ...(item.hidden === true ? { hidden: true } : {}),
    ...(item.locked === true ? { locked: true } : {}),
    ...parseLinks(item),
    ...(typeof item.moves === "number" && item.moves > 0 ? { moves: Math.trunc(number(item.moves, 0)) } : {}),
    ...parseEdits(item.edits),
  };
}

/** Reads the place and the size of a stored artboard. */
export function parsePlace(raw: unknown): ArtboardFrame | null {
  if (!isObject(raw) || !isId(raw.id) || !isId(raw.pageId)) return null;
  const restoredFrom = typeof raw.restoredFrom === "string" && /^conflict\/canvas\/frame\/[A-Za-z0-9_-]{1,64}\/\d+$/.test(raw.restoredFrom) ? raw.restoredFrom : undefined;
  return {
    id: raw.id, pageId: raw.pageId, x: number(raw.x, 0), y: number(raw.y, 0), width: size(raw.width, 1440),
    height: size(raw.height, 900), rev: Math.max(0, Math.trunc(number(raw.rev, 0))),
    ...(restoredFrom ? { restoredFrom } : {}),
  };
}

/** Reads a stored artboard. Stored text is as untrusted as pasted text, so each layer passes the sanitizer again. */
export function parseFrame(text: string, dropped: string[] = [], guests = true): FrameRecord | null {
  const raw = parse(text);
  const frame = raw && parsePlace(raw.frame);
  if (!frame || !Array.isArray(raw.nodes)) return null;
  // Two artboards that merge can pass the limit of the patch engine a little. Cutting the list would lose layers.
  if (raw.nodes.length > MAX_LAYERS * 4) return null;
  const { id } = frame;
  const nodes: Record<string, LayerNode> = {};
  for (const item of raw.nodes) {
    const node = parseLayer(item, dropped);
    if (!node || nodes[node.id] || (node.id === id ? !isContainerTag(node.tag) : node.parentId === null)) continue;
    nodes[node.id] = node.id === id ? { ...node, parentId: null } : node;
  }
  if (!nodes[id]) return null;
  for (const node of Object.values(nodes)) {
    const parent = node.parentId ? nodes[node.parentId] : null;
    if (parent && !isContainerTag(parent.tag) && !isSvgTag(parent.tag)) {
      dropped.push(`stored layer "${node.name}": "${parent.name}" cannot hold it`);
      delete nodes[node.id];
    }
  }
  const whole = repairTree({ ...createDoc(), pages: [{ id: frame.pageId, name: "", frameIds: [id] }], frames: { [id]: frame }, nodes });
  if (!whole.frames[id]) return null;
  const lists = Object.values(nodes).filter(({ id: layer, children }) => whole.nodes[layer] && children.some((child) => !whole.nodes[child])).map(({ id: layer, children }) => [layer, children] as const);
  return { frame, nodes: checkedRoles(whole, id, guests), ...(lists.length > 0 ? { lists: Object.fromEntries(lists) } : {}) };
}

/** A stored layer to be merged with other versions of it, with everything that its list names. */
export function versionIn({ nodes, lists }: FrameRecord, id: string): LayerNode {
  const list = lists && Object.hasOwn(lists, id) ? lists[id] : undefined;
  return list ? { ...nodes[id]!, children: list } : nodes[id]!;
}

export function parseIndex(text: string): IndexRecord | null {
  const raw = parse(text);
  if (!raw || !Array.isArray(raw.pages)) return null;
  checkTokenLimit(raw.tokens);
  const pages = raw.pages.filter((page): page is Raw => isObject(page) && isId(page.id)).map((page) => ({
    id: page.id as string, name: cleanName(typeof page.name === "string" ? page.name : "") || "Page", frameIds: Array.isArray(page.frameIds) ? page.frameIds.filter(isId) : [],
  }));
  if (pages.length === 0) return null;
  return { ...indexTokens(raw.tokens), name: cleanName(typeof raw.name === "string" ? raw.name : "") || "Untitled", pages, deletedFrames: Array.isArray(raw.deletedFrames) ? raw.deletedFrames.filter(isId) : [],
    deletedAt: Object.fromEntries(Object.entries(isObject(raw.deletedAt) ? raw.deletedAt : {}).filter((item): item is [string, number] => isId(item[0]) && typeof item[1] === "number")),
    ...(Array.isArray(raw.unwritten) ? { unwritten: raw.unwritten.filter(isId) } : {}),
  };
}

/** Local edits win ties. Tokens untouched here follow the stored document, including deletions. */
export function mergeTokens(base: TokenMap = {}, mine: TokenMap = {}, theirs: TokenMap = {}): TokenMap | undefined {
  const next = { ...theirs };
  for (const name of Object.keys(base)) if (!Object.hasOwn(mine, name)) delete next[name];
  for (const [name, value] of Object.entries(mine)) if (base[name] !== value) next[name] = value;
  // A new alias on one side can still use a name retired on the other.
  // Carry along just the missing definitions from the alias's source.
  const pending = Object.keys(next);
  for (const name of pending) {
    const value = next[name]!;
    if (!value.includes("$")) continue;
    const source = mine[name] === value ? mine : theirs;
    replaceReferences(value, (ref) => {
      if (!Object.hasOwn(next, ref) && Object.hasOwn(source, ref)) {
        next[ref] = source[ref]!;
        pending.push(ref);
      }
      return "$" + ref;
    });
  }
  return Object.keys(next).length ? next : undefined;
}

/** The last moment a JavaScript date can show. */
const LAST_DATE = 8.64e15;

export function parseComment(text: string): CanvasComment | null {
  const raw = parse(text)?.comment;
  if (!isObject(raw) || !isId(raw.id) || !isId(raw.pageId) || !Array.isArray(raw.messages)) return null;
  const messages = raw.messages.filter((item): item is Raw => isObject(item) && isId(item.id) && typeof item.body === "string").slice(0, MAX_STORED_MESSAGES).map((item) => ({
    id: item.id as string, author: cleanName(typeof item.author === "string" ? item.author : "") || "Unknown", body: cleanText(item.body as string).slice(0, 4000), at: Math.min(LAST_DATE, Math.max(0, number(item.at, 0))),
  }));
  if (messages.length === 0) return null;
  return {
    id: raw.id, pageId: raw.pageId, ...(isId(raw.frameId) ? { frameId: raw.frameId } : {}), ...(isId(raw.nodeId) ? { nodeId: raw.nodeId } : {}),
    u: number(raw.u, 0.5), v: number(raw.v, 0.5), x: number(raw.x, 0), y: number(raw.y, 0), resolved: raw.resolved === true, messages,
  };
}

/**
 * For layers moving between two records, higher moves wins, then smaller artboard ID. Merge each field by edit version.
 * Spares supply layers from records with local edits. Mixed frames contain local edits that still need saving.
 */
export function composeFrames(
  doc: CanvasDoc, records: readonly FrameRecord[], skip: (layer: string, frameId: string) => boolean = () => false,
  spares: readonly { readonly node: LayerNode; readonly frameId: string }[] = [], leftovers: readonly LayerNode[] = [],
): { doc: CanvasDoc; mixed: ReadonlySet<string> } {
  const placed = new Set(records.map(({ frame }) => frame.id));
  const nodes: Record<string, LayerNode> = {};
  const origin = new Map<string, string>();
  const shown = new Set<string>();
  const versions = new Map<string, { readonly node: LayerNode; readonly local: boolean }[]>();
  const offer = (node: LayerNode, frameId: string, asShown = false) => {
    versions.set(node.id, [...(versions.get(node.id) ?? []), { node, local: asShown }]);
    const rival = nodes[node.id];
    if (rival && node.id !== frameId) {
      const lead = (node.moves ?? 0) - (rival.moves ?? 0);
      const from = origin.get(node.id)!;
      if (from === node.id || lead < 0 || (lead === 0 && from < frameId)) return;
    }
    nodes[node.id] = node;
    origin.set(node.id, frameId);
    if (asShown) shown.add(node.id);
    else shown.delete(node.id);
  };
  for (const id in doc.frames) if (!placed.has(id)) for (const layer of subtreeIds(doc.nodes, id)) offer(doc.nodes[layer]!, id, true);
  for (const record of records) for (const layer in record.nodes) if (!skip(layer, record.frame.id)) offer(versionIn(record, layer), record.frame.id);
  for (const { node, frameId } of spares) offer(node, frameId);
  // What a layer has in an artboard that is about to be deleted says nothing about its place.
  for (const node of leftovers) if (nodes[node.id]) versions.get(node.id)!.push({ node, local: false });
  for (const [id, all] of versions) {
    if (all.length < 2) continue;
    // What is stored first, so that a local version only counts where it knows more.
    const stored = all.filter((item) => !item.local).reduce((node, item) => mergeVersions(node, item.node), nodes[id]!);
    nodes[id] = all.filter((item) => item.local).reduce((node, item) => mergeVersions(node, item.node), stored);
    if (nodes[id] !== stored) shown.add(id);
  }

  const frames = { ...doc.frames };
  for (const { frame } of records) frames[frame.id] = frame;
  hangUp(nodes, origin);
  // Sorted, so that layers which a parent does not list yet are added in the same order everywhere.
  const sorted = Object.fromEntries(Object.keys(nodes).sort().map((id) => [id, nodes[id]!]));
  const repaired = repairTree({ ...doc, nodes: sorted, frames });
  const whole = { ...repaired, nodes: { ...repaired.nodes } };
  dropOrphans(whole.nodes);
  for (const id in whole.frames) dropNested(whole.nodes, id);
  for (const [layer, box] of splitTexts(whole.nodes)) {
    origin.set(layer, origin.get(box)!);
    if (shown.has(box)) shown.add(layer);
  }
  // A layer that followed its parent into another artboard has moved too, although no record says so yet.
  const carried: Record<string, LayerNode> = {};
  const mixed = new Set<string>();
  for (const id in whole.frames) {
    for (const layer of subtreeIds(whole.nodes, id)) {
      if (shown.has(layer) && placed.has(id)) mixed.add(id);
      if (origin.get(layer) !== id) carried[layer] = { ...whole.nodes[layer]!, moves: (whole.nodes[layer]!.moves ?? 0) + 1 };
    }
  }
  return { doc: reconcileComponents({ ...whole, nodes: { ...whole.nodes, ...carried } }), mixed };
}

/**
 * Two people can put two boxes into each other, each the other way round. Merged, the two hold one another and hang from no
 * artboard. One of them goes to the top of the artboard it came from, so that neither is lost. The same holds for a layer
 * whose parent is gone.
 */
function hangUp(nodes: Record<string, LayerNode>, origin: ReadonlyMap<string, string>): void {
  const safe = new Set<string>();
  for (const start of Object.keys(nodes).sort()) {
    const chain = new Set<string>();
    let id = start;
    while (!safe.has(id) && !chain.has(id) && nodes[id]) {
      chain.add(id);
      const parentId = nodes[id]!.parentId;
      if (parentId === null) break;
      if (!nodes[parentId] || chain.has(parentId)) {
        nodes[id] = { ...nodes[id]!, parentId: origin.get(id)! };
        break;
      }
      id = parentId;
    }
    for (const item of chain) safe.add(item);
  }
}

/**
 * Compares a document with the one that others changed. Layers and artboards that look the same keep their object. An
 * artboard that looks different gets a `rev` above both versions, so that a number an agent read before never matches it.
 */
export function followRemote(before: CanvasDoc, after: CanvasDoc): { doc: CanvasDoc; changed: string[] } {
  const homes = (doc: CanvasDoc) => new Map(Object.keys(doc.frames).flatMap((id) => subtreeIds(doc.nodes, id).map((layer) => [layer, id] as const)));
  const was = homes(before);
  const is = homes(after);
  const nodes: Record<string, LayerNode> = {};
  const changed = new Set<string>();
  const touched = new Set<string>();
  for (const id in after.nodes) {
    const old = before.nodes[id];
    if (old && sameNode(old, after.nodes[id]!)) nodes[id] = sameEdits(old, after.nodes[id]!) ? old : after.nodes[id]!;
    else {
      nodes[id] = after.nodes[id]!;
      changed.add(id);
      touched.add(is.get(id)!);
    }
    if (was.has(id) && was.get(id) !== is.get(id)) touched.add(was.get(id)!).add(is.get(id)!);
  }
  for (const id in before.nodes) if (!nodes[id] && was.has(id)) touched.add(was.get(id)!);
  const frames: Record<string, ArtboardFrame> = {};
  for (const id in after.frames) {
    const old = before.frames[id];
    const now = after.frames[id]!;
    const moved = !old || !shallowEqual({ ...old, rev: 0 }, { ...now, rev: 0 });
    if (moved) changed.add(id);
    // Do not consume the first authored revision after a projection merely
    // by observing it. A watcher and a fresh reader must see the same token.
    if (!old || (isProjectedRevision(now.rev) && now.rev !== old.rev)) frames[id] = now;
    // A higher revision than the one shown so far is new here as well. Whoever has written it can go on with the number it was told.
    else if (moved || touched.has(id)) frames[id] = now.rev > old.rev ? now : { ...now, rev: passingRevision() };
    // Once the stored version shows the same, its revision counts again.
    else frames[id] = old.rev >= now.rev && !(isProjectedRevision(old.rev) && !isProjectedRevision(now.rev)) ? old : now;
  }
  // An artboard from which something only disappeared is pointed out as a whole.
  const marked = new Set([...changed].map((layer) => is.get(layer)));
  for (const id of touched) if (frames[id] && !marked.has(id)) changed.add(id);
  return { doc: { ...after, nodes, frames }, changed: [...changed] };
}

export function dropFrame(doc: CanvasDoc, frameId: string): CanvasDoc {
  if (!doc.frames[frameId]) return doc;
  const { [frameId]: _frame, ...frames } = doc.frames;
  return repairTree({ ...doc, frames });
}

/**
 * Keeps what either side added, deleted or renamed since `base`. If both renamed a page, the local name stays. A new order of the
 * artboards stays if only one side has changed it, else the other side decides.
 */
export function mergePageLists(base: readonly CanvasPage[], mine: readonly CanvasPage[], theirs: readonly CanvasPage[]): readonly CanvasPage[] {
  const find = (pages: readonly CanvasPage[], id: string) => pages.find((page) => page.id === id);
  const kept = theirs.filter((page) => find(mine, page.id) || !find(base, page.id)).map((page) => {
    const local = find(mine, page.id);
    const before = find(base, page.id);
    if (!local || !before) return page;
    const common = (list: readonly string[], other: readonly string[]) => list.filter((id) => other.includes(id));
    const reordered = !sameList(common(local.frameIds, before.frameIds), common(before.frameIds, local.frameIds));
    // A new artboard that does not stand at the end was put there.
    const known = local.frameIds.map((id) => before.frameIds.includes(id));
    const placed = known.lastIndexOf(true) > known.indexOf(false) && known.includes(false);
    return { ...page, name: local.name !== before.name ? local.name : page.name, frameIds: reordered || placed ? orderBack(local.frameIds, before.frameIds, page.frameIds) : page.frameIds };
  });
  const merged = [...kept, ...mine.filter((page) => !find(base, page.id) && !find(theirs, page.id))];
  return merged.length > 0 ? merged : mine;
}
