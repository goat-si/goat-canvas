import { nextFrameRevision } from "./frameRevision.ts";
import { mergeRecord, parsePx, sanitizeStyles } from "./css.ts";
import { containsComponent, detachInstance, insideMaster, instanceRoot, isTransition, localEdit, MAX_LAYERS, reconcileComponents, remapLinks } from "./components.ts";
import { findLayers, pathOf } from "./find.ts";
import { createId, isId } from "./ids.ts";
import { type CleanNode, cleanName, isContainerTag, isVoidTag, mayUse, sanitizeAttrs, sanitizeInput, takeText, UseError } from "./sanitizer.ts";
import { changedNodes, isInside, rootIdOf, shallowEqual, subtreeIds } from "./tree.ts";
import { createAuthor, noteEdits, withOverrides } from "./versions.ts";
import type { ArtboardFrame, CanvasDoc, CanvasPage, LayerNode, LayerNodeInput, LayerPatchOp, LayerQuery, LayerTreeInput, LoosePatchOp, PatchResult, StyleInput, UseEdit, UseInput } from "./types.ts";

export type PatchErrorCode = "invalid_op" | "not_found" | "invalid_target" | "id_in_use" | "ambiguous";

export class PatchError extends Error {
  readonly code: PatchErrorCode;
  readonly index: number;
  readonly details?: Readonly<Record<string, unknown>>;
  constructor(code: PatchErrorCode, index: number, message: string, details?: Readonly<Record<string, unknown>>) {
    super(`op ${index}: ${message}`);
    this.name = "PatchError";
    this.code = code;
    this.index = index;
    if (details) this.details = details;
  }
}

export const MIN_FRAME = 8;
export const MAX_FRAME = 20_000;
export { MAX_LAYERS };
export const DEFAULT_FRAME = { width: 1440, height: 900 };
const FRAME_GAP = 80;
/** How many layers one operation may reach with `all`. */
const MAX_TARGETS = 500;
/** How many layers the references of one batch may copy, so that a short text cannot fill the memory. */
const MAX_COPIED = MAX_LAYERS * 4;
const SHOWN_MATCHES = 5;
/** A part of a name is not enough to move or remove something. */
const NEEDS_WHOLE = new Set(["delete", "replace", "move"]);
const FRAME_ONLY = new Set(["position", "right", "bottom", "margin-top", "margin-right", "margin-bottom", "margin-left", "transform", "float"]);

type TailwindHtmlParser = (html: string, options: { readonly tokens?: CanvasDoc["tokens"]; readonly width?: number; readonly uses: true }) => { readonly nodes: readonly LayerTreeInput[]; readonly dropped: readonly string[] };

type Draft = { doc: CanvasDoc; nodes: Record<string, LayerNode>; frames: Record<string, ArtboardFrame>; pages: CanvasPage[] };
interface Context {
  readonly draft: Draft;
  readonly dropped: string[];
  readonly created: string[];
  readonly newId: (prefix: string) => string;
  readonly parseTailwindHtml?: TailwindHtmlParser;
  readonly copiesByParent: Map<string, Map<string, string>>;
  /** Layers that operations of this batch have named with `as`. */
  readonly names: Map<string, string>;
  readonly found: { readonly op: number; readonly ids: readonly string[] }[];
  readonly copies: { readonly op: number; readonly ids: ReadonlyMap<string, string> }[];
  readonly instances: { readonly op: number; readonly root: string }[];
  /** What references of the present operation led to, so that a name that is used often is looked up once. */
  readonly sources: Map<string, string>;
  /** Changes inside copies that a reference asked for. They follow once all layers are in place. */
  readonly edits: { readonly root: string; readonly name?: string; readonly styles?: StyleInput; readonly set: readonly UseEdit[] }[];
  /** Links that were set on purpose. They stay when the links of copies are pointed at the other copies. */
  readonly linked: Set<string>;
  copied: number;
  index: number;
}

const live = (draft: Draft): CanvasDoc => ({ ...draft.doc, nodes: draft.nodes, frames: draft.frames, pages: draft.pages });

function fail(context: Context, code: PatchErrorCode, message: string, details?: Readonly<Record<string, unknown>>): never {
  throw new PatchError(code, context.index, message, details);
}

/** `@name` stands for what an earlier operation has named with `as`. An ID cannot start with this sign. */
function real<T>(context: Context, id: T): T | string {
  if (typeof id !== "string" || !id.startsWith("@")) return id;
  return context.names.get(id.slice(1)) ?? fail(context, "not_found", `no earlier op of this batch has as: ${JSON.stringify(id.slice(1))}`);
}

const describe = (query: string | LayerQuery) => JSON.stringify(query).slice(0, 120);

/** Enough of the matches to choose from. Hosts cut long errors, so this stays short. */
const matchList = (doc: CanvasDoc, nodes: readonly LayerNode[]) => nodes.slice(0, SHOWN_MATCHES).map((node) => ({
  id: node.id, path: [pathOf(doc, node.id), node.name].filter(Boolean).join(" / ").slice(-70), ...(node.text ? { text: node.text.slice(0, 30).toWellFormed() } : {}),
}));

/** The layers that `query` means. Without `all` there must be exactly one, so that an edit never hits a layer by chance. */
function search(context: Context, given: string | LayerQuery, options: { readonly inside?: string; readonly all?: boolean; readonly whole?: boolean; readonly fits?: (node: LayerNode) => boolean; readonly prefer?: (node: LayerNode) => boolean } = {}): LayerNode[] {
  const doc = live(context.draft);
  const query = typeof given === "string" ? real(context, given) : { ...given, ...(given.in === undefined ? {} : { in: real(context, given.in) }), ...(given.like === undefined ? {} : { like: real(context, given.like) }) };
  if (typeof query === "string" ? !query.trim() : !query || ![query.name, query.text, query.tag, query.like].some((value) => typeof value === "string" && value.trim())) {
    fail(context, "invalid_op", "find needs a name, text, tag or like");
  }
  const own = typeof query === "string" && isId(query) && doc.nodes[query] && (options.inside === undefined || isInside(doc, query, options.inside)) ? doc.nodes[query] : undefined;
  const inside = options.inside === undefined ? {} : { inside: options.inside };
  let matches = own ? [own] : [...findLayers(doc, query, { ...inside, ...(options.whole ? { whole: true } : {}) })];
  if (matches.length === 0 && options.whole) {
    const near = findLayers(doc, query, inside);
    if (near.length > 0) fail(context, "not_found", `only a part of a name or text matches find ${describe(given)}. Give the whole one or an ID to move, replace or delete`, { matches: matchList(doc, near), total: near.length });
  }
  for (const narrow of [options.fits, options.prefer]) if (narrow && matches.some(narrow)) matches = matches.filter(narrow);
  const total = matches.length;
  const nth = typeof query === "string" ? undefined : query.nth;
  if (nth !== undefined) {
    if (!Number.isInteger(nth) || nth === 0) fail(context, "invalid_op", "nth counts from 1, or from -1 for the last one");
    matches = matches.slice(nth > 0 ? nth - 1 : nth, nth > 0 ? nth : nth + 1 || undefined);
  }
  if (matches.length === 0) fail(context, "not_found", total > 0 ? `find ${describe(given)} has only ${total} matches` : `nothing matches find ${describe(given)}`);
  if (options.all) {
    // A copy in an instance follows its master by itself. An edit of its own would cut it off from later changes.
    const ids = new Set(matches.map((node) => node.id));
    matches = matches.filter((node) => !ids.has(node.sourceId ?? "") && !ids.has(node.instanceOf ?? ""));
    // Another page can be the work of somebody else. Whoever means it has to say so.
    const counts = new Map<string, number>();
    for (const node of matches) {
      const pageId = doc.frames[rootIdOf(doc, node.id)!]!.pageId;
      counts.set(pageId, (counts.get(pageId) ?? 0) + 1);
    }
    if (counts.size > 1 && (typeof query === "string" || query.in === undefined)) {
      const pages = doc.pages.filter((page) => counts.has(page.id)).slice(0, SHOWN_MATCHES * 2).map(({ id, name }) => ({ id, name: name.slice(0, 30), matches: counts.get(id) }));
      fail(context, "ambiguous", `find ${describe(given)} has matches on ${counts.size} pages. Set find.in to the page or artboard you mean`, { pages, total: matches.length });
    }
    if (matches.length > MAX_TARGETS) fail(context, "invalid_op", `find ${describe(given)} has ${matches.length} matches, more than ${MAX_TARGETS}`);
    return matches;
  }
  if (matches.length > 1) {
    fail(context, "ambiguous", `find ${describe(given)} has ${total} matches. Add in, tag or nth, use an ID, or set all: true`, {
      matches: matchList(doc, matches),
      total,
    });
  }
  return matches;
}

function nodeAt(context: Context, id: unknown, field = "nodeId"): LayerNode {
  if (typeof id !== "string" || id === "") fail(context, "invalid_op", `${field} is missing`);
  return (isId(id) && context.draft.nodes[id]) || fail(context, "not_found", `no layer ${id}`);
}

function insertAt(list: readonly string[], id: string, index: number | undefined): string[] {
  const next = list.filter((item) => item !== id);
  const at = typeof index === "number" && Number.isFinite(index) ? Math.max(0, Math.min(next.length, Math.trunc(index))) : next.length;
  next.splice(at, 0, id);
  return next;
}

function containerAt(context: Context, id: unknown): LayerNode {
  const parent = nodeAt(context, id, "parentId");
  if (instanceRoot(live(context.draft), parent.id)) fail(context, "invalid_target", "detach the instance before changing its layers");
  if (!isContainerTag(parent.tag)) fail(context, "invalid_target", `<${parent.tag}> cannot hold layers`);
  if (parent.text?.trim()) fail(context, "invalid_target", `"${parent.name}" holds text, so it cannot hold layers`);
  return parent;
}

function setChildren(draft: Draft, parentId: string, children: readonly string[]): void {
  const { text: _text, ...parent } = draft.nodes[parentId]!;
  draft.nodes[parentId] = { ...parent, children };
}

function detach(draft: Draft, node: LayerNode): void {
  if (node.parentId === null) return;
  const parent = draft.nodes[node.parentId];
  if (parent) draft.nodes[parent.id] = { ...parent, children: parent.children.filter((id) => id !== node.id) };
}

function claimId(context: Context, wanted: string | undefined, prefix: string): string {
  if (wanted !== undefined) {
    const { nodes, pages } = context.draft;
    if (nodes[wanted] || pages.some((page) => page.id === wanted)) fail(context, "id_in_use", `ID ${wanted} is already in use`);
    return wanted;
  }
  return context.newId(prefix);
}

function plant(context: Context, clean: CleanNode, parentId: string | null, id: string): void {
  if (clean.use) {
    place(context, clean.use, parentId!, id);
    return;
  }
  const children = clean.children.map((child) => [child, claimId(context, child.id, "n")] as const);
  context.draft.nodes[id] = {
    id, tag: clean.tag, name: clean.name, parentId, children: children.map(([, childId]) => childId), styles: clean.styles, attrs: clean.attrs,
    ...(clean.text !== undefined ? { text: clean.text } : {}),
    ...(clean.hidden ? { hidden: true } : {}),
    ...(clean.locked ? { locked: true } : {}),
  };
  for (const [child, childId] of children) plant(context, child, id, childId);
}

const clampSize = (value: number) => Math.min(MAX_FRAME, Math.max(MIN_FRAME, Math.round(value)));
const clampPlace = (value: number) => Math.min(1_000_000, Math.max(-1_000_000, Math.round(value)));

/** Splits styles meant for an artboard into its place and size, and the styles of its root layer. */
function splitFrameStyles(context: Context, styles: Record<string, string | null>, where: string) {
  const place: { x?: number; y?: number; width?: number; height?: number } = {};
  const root: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(styles)) {
    const key = name === "left" ? "x" : name === "top" ? "y" : name === "width" || name === "height" ? name : null;
    if (key) {
      const px = parsePx(value);
      if (px === null) context.dropped.push(`style ${name} on ${where}: an artboard needs a value in px`);
      else place[key] = key === "x" || key === "y" ? clampPlace(px) : clampSize(px);
    } else if (FRAME_ONLY.has(name)) context.dropped.push(`style ${name} on ${where}: not used on an artboard`);
    else root[name] = value;
  }
  return { place, root };
}

function nextPlace(draft: Draft, pageId: string): { x: number; y: number } {
  const frames = Object.values(draft.frames).filter((frame) => frame.pageId === pageId);
  if (frames.length === 0) return { x: 0, y: 0 };
  return { x: Math.max(...frames.map((frame) => frame.x + frame.width)) + FRAME_GAP, y: Math.min(...frames.map((frame) => frame.y)) };
}

function setPage(draft: Draft, pageId: string, frameIds: readonly string[]): void {
  draft.pages = draft.pages.map((page) => (page.id === pageId ? { ...page, frameIds } : page));
}

function insertFrame(context: Context, clean: CleanNode, page: CanvasPage, index: number | undefined): string {
  const { draft } = context;
  if (!isContainerTag(clean.tag)) fail(context, "invalid_target", `<${clean.tag}> cannot be an artboard`);
  const { place, root } = splitFrameStyles(context, clean.styles, `"${clean.name}"`);
  const id = claimId(context, clean.id, "f");
  plant(context, { ...clean, styles: mergeRecord({}, root) }, null, id);
  draft.frames[id] = { id, pageId: page.id, ...nextPlace(draft, page.id), ...DEFAULT_FRAME, ...place, rev: 0 };
  setPage(draft, page.id, insertAt(page.frameIds, id, index));
  return id;
}

function copyTree(context: Context, sourceId: string, parentId: string | null, id: string, target: string): void {
  const { draft } = context;
  const ids = new Map(subtreeIds(draft.nodes, sourceId).map((key) => [key, key === sourceId ? id : context.newId("n")]));
  const together = context.copiesByParent.get(target) ?? new Map<string, string>();
  for (const [key, copy] of ids) {
    const source = draft.nodes[key]!;
    draft.nodes[copy] = {
      ...remapLinks(source, ids), id: copy, parentId: key === sourceId ? parentId : ids.get(source.parentId!)!,
      children: source.children.map((child) => ids.get(child)!),
    };
    together.set(key, copy);
  }
  context.copiesByParent.set(target, together);
  context.copies.push({ op: context.index, ids });
}

/** Puts an instance of a component, or a copy of any other layer, where a reference stands. */
function place(context: Context, input: UseInput, parentId: string, id: string): void {
  const { draft } = context;
  const key = JSON.stringify(input.use);
  const sourceId = context.sources.get(key) ?? search(context, input.use, { prefer: (node) => !!node.component })[0]!.id;
  context.sources.set(key, sourceId);
  const source = draft.nodes[sourceId]!;
  const doc = live(draft);
  context.copied += subtreeIds(draft.nodes, source.id).length;
  if (context.copied > MAX_COPIED) fail(context, "invalid_target", `the references of one batch may copy at most ${MAX_COPIED} layers`);
  if (isInside(doc, parentId, source.id)) fail(context, "invalid_target", `"${source.name}" cannot be used inside itself`);
  if (source.component) {
    if (insideMaster(doc, parentId)) fail(context, "invalid_target", "components cannot be nested");
    const { component, moves, edits, ...master } = source;
    draft.nodes[id] = { ...master, id, parentId, children: [], instanceOf: source.id };
  } else {
    if (draft.frames[source.id]) fail(context, "invalid_target", `"${source.name}" is an artboard. Copy it to a page with duplicate, or use a layer of it`);
    if (source.sourceId) fail(context, "invalid_target", `"${source.name}" belongs to an instance. Use its component or a layer outside of it`);
    if (insideMaster(doc, parentId) && containsComponent(doc, source.id)) fail(context, "invalid_target", "components cannot be nested");
    copyTree(context, source.id, parentId, id, parentId);
  }
  context.edits.push({ root: id, set: input.set ?? [], ...(input.name ? { name: input.name } : {}), ...(input.styles ? { styles: input.styles } : {}) });
}

function removeTree(draft: Draft, nodeId: string): void {
  const removed = new Set(subtreeIds(draft.nodes, nodeId));
  for (const id of removed) delete draft.nodes[id];
  for (const id in draft.nodes) {
    const node = draft.nodes[id]!;
    if (node.linkToArtboardId === nodeId) {
      const { linkToArtboardId, transition, ...rest } = node;
      draft.nodes[id] = rest;
    }
    if (node.instanceOf && removed.has(node.instanceOf)) detachInstance(draft.nodes, id);
  }
}

const pageAt = (draft: Draft, id: unknown) => draft.pages.find((item) => item.id === id);

function checkNesting(context: Context, node: LayerNode, parent: LayerNode): void {
  const doc = live(context.draft);
  if (insideMaster(doc, parent.id) && containsComponent(doc, node.id)) fail(context, "invalid_target", "components cannot be nested");
}

function propagate(context: Context, intermediate = false): void {
  const { draft } = context;
  const next = reconcileComponents(live(draft), { before: draft.doc, reject: (message) => fail(context, "invalid_target", message) });
  // The next op may remove a source just inserted by this batch. Compare
  // against the last materialized tree, while settlement still uses the original.
  if (intermediate) draft.doc = { ...next, nodes: { ...next.nodes } };
  draft.nodes = next.nodes;
  draft.frames = next.frames;
}

function instantiate(context: Context, op: Extract<LayerPatchOp, { op: "instantiate_component" }>): void {
  const { draft } = context;
  const { component, moves, edits, ...master } = nodeAt(context, op.nodeId);
  if (!component) fail(context, "invalid_target", "the layer is not a component");
  if (op.index !== undefined && (!Number.isSafeInteger(op.index) || op.index < 0)) fail(context, "invalid_op", "index must be a non-negative integer");
  const page = pageAt(draft, op.parentId);
  const parent = page ? null : containerAt(context, op.parentId);
  if (parent && insideMaster(live(draft), parent.id)) fail(context, "invalid_target", "components cannot be nested");
  const id = context.newId(page ? "f" : "n");
  if (page) {
    const frame = draft.frames[master.id];
    if (!frame) fail(context, "invalid_target", "only a frame component can make an artboard");
    draft.frames[id] = { id, pageId: page.id, ...nextPlace(draft, page.id), width: frame.width, height: frame.height, rev: 0 };
    setPage(draft, page.id, insertAt(page.frameIds, id, op.index));
  } else if (parent) setChildren(draft, parent.id, insertAt(parent.children, id, op.index));
  draft.nodes[id] = { ...master, id, parentId: parent?.id ?? null, children: [], instanceOf: master.id };
  context.instances.push({ op: context.index, root: id });
  context.created.push(id);
}

function duplicate(context: Context, op: Extract<LayerPatchOp, { op: "duplicate" }>): void {
  const { draft } = context;

  const node = nodeAt(context, op.nodeId);
  const frame = draft.frames[node.id];
  if (frame) {
    const target = op.parentId ? pageAt(draft, op.parentId) : pageAt(draft, frame.pageId);
    if (!target) fail(context, "invalid_target", "an artboard can only be copied to a page");
    const id = context.newId("f");
    copyTree(context, node.id, null, id, target.id);
    const copy = draft.nodes[id]!;
    const named = { ...copy, name: cleanName(`${node.name} copy`) };
    draft.nodes[id] = copy.instanceOf ? localEdit(copy, named) : named;
    const place = target.id === frame.pageId ? { x: frame.x + frame.width + FRAME_GAP, y: frame.y } : {};
    const { restoredFrom: _source, ...artboard } = frame;
    draft.frames[id] = { ...artboard, ...place, id, pageId: target.id, rev: 0 };
    const at = target.frameIds.indexOf(frame.id);
    setPage(draft, target.id, insertAt(target.frameIds, id, at < 0 ? undefined : at + 1));
    context.created.push(id);
    return;
  }
  const parent = op.parentId ? containerAt(context, op.parentId) : draft.nodes[node.parentId!]!;
  checkNesting(context, node, parent);
  if (isInside(live(draft), parent.id, node.id)) fail(context, "invalid_target", "a layer cannot be copied into itself");
  const id = context.newId("n");
  copyTree(context, node.id, parent.id, id, parent.id);
  const at = parent.children.indexOf(node.id);
  setChildren(draft, parent.id, insertAt(parent.children, id, at < 0 ? undefined : at + 1));
  context.created.push(id);
}

function guard<T>(context: Context, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof UseError) fail(context, "invalid_op", error.message);
    throw error;
  }
}
/** Content from outside as checked layers. A reference to a layer may stand in it. */
const clean = (context: Context, input: LayerNodeInput): CleanNode[] => guard(context, () => sanitizeInput(input, context.dropped, true));

function insert(context: Context, op: Extract<LayerPatchOp, { op: "insert" }>): void {
  const { draft } = context;

  const target = pageAt(draft, op.parentId);
  const parent = target ? null : containerAt(context, op.parentId);
  const ext = op as Extract<LayerPatchOp, { op: "insert" }> & { readonly parseTailwind?: boolean; readonly viewportWidth?: number };
  let layers: CleanNode[];
  if (ext.parseTailwind && "html" in op.node && context.parseTailwindHtml) {
    const parentFrameId = parent ? rootIdOf(live(draft), parent.id) : null;
    const width = typeof ext.viewportWidth === "number" && Number.isFinite(ext.viewportWidth)
      ? ext.viewportWidth
      : parentFrameId ? draft.frames[parentFrameId]?.width : undefined;
    const imported = guard(context, () => context.parseTailwindHtml!((op.node as { html: string }).html, { tokens: draft.doc.tokens, width, uses: true }));
    context.dropped.push(...imported.dropped);
    // Nodes returned by importHtml have already been sanitized; avoid duplicating dropped reports.
    layers = imported.nodes.flatMap((item) => sanitizeInput(item, [], true));
  } else {
    layers = clean(context, op.node);
  }
  if (layers.length === 0) fail(context, "invalid_op", "nothing is left of the inserted layer after removing disallowed content");
  if (target && layers.some((node) => node.use)) fail(context, "invalid_target", "a layer cannot be used as an artboard. Put it into one, or use duplicate");
  layers.forEach((node, offset) => {
    const index = op.index === undefined ? undefined : op.index + offset;
    if (target) {
      context.created.push(insertFrame(context, node, pageAt(draft, target.id)!, index));
      return;
    }
    const id = claimId(context, node.id, "n");
    plant(context, node, parent!.id, id);
    setChildren(draft, parent!.id, insertAt(draft.nodes[parent!.id]!.children, id, index));
    context.created.push(id);
  });
}

/**
 * Puts new content in the place of a layer. Layers that keep their tag and place keep their ID too, so that links, comments, and
 * the changes of instances stay with them.
 */
function replace(context: Context, id: string, clean: CleanNode, isRoot = true): void {
  const { draft } = context;
  const { text: _text, ...old } = draft.nodes[id]!;
  const kept = new Set<string>();
  const children = clean.children.map((child, i) => {
    // A reference to a layer that is already here keeps it, wherever the new content puts it.
    const same = typeof child.use?.use === "string" && !child.use.set?.length && !child.use.styles && !child.use.name ? child.use.use : null;
    if (same && old.children.includes(same) && !kept.has(same)) {
      kept.add(same);
      return same;
    }
    const was = old.children[i] === undefined ? undefined : draft.nodes[old.children[i]];
    const isNeeded = was && clean.children.some((other) => other.use?.use === was.id);
    if (was && !isNeeded && !kept.has(was.id) && !child.use && child.id === undefined && was.tag === child.tag && !was.component && !was.instanceOf) {
      kept.add(was.id);
      replace(context, was.id, child, false);
      return was.id;
    }
    const next = claimId(context, child.id, "n");
    plant(context, child, id, next);
    return next;
  });
  for (const gone of old.children) if (!children.includes(gone)) removeTree(draft, gone);
  draft.nodes[id] = { ...old, name: clean.named || !isRoot ? clean.name : old.name, children, styles: clean.styles, attrs: clean.attrs, ...(clean.text !== undefined ? { text: clean.text } : {}) };
}

function replaceLayer(context: Context, op: LoosePatchOp): void {
  const { draft } = context;
  const node = nodeAt(context, op.nodeId);
  if (draft.frames[node.id]) fail(context, "invalid_target", "an artboard cannot be replaced. Replace the layers inside it");
  if (instanceRoot(live(draft), node.id)) fail(context, "invalid_target", "change the component, or detach the instance before changing its layers");
  const [layer, ...more] = clean(context, op.node!);
  if (!layer || more.length > 0) fail(context, "invalid_op", "replace needs exactly one new layer");
  if (!layer.use && layer.id === undefined && layer.tag === node.tag) {
    replace(context, node.id, layer);
    return;
  }
  if (node.component) fail(context, "invalid_target", `a component keeps its outer <${node.tag}>. Replace what is inside it`);
  const id = claimId(context, layer.id, "n");
  const parent = draft.nodes[node.parentId!]!;
  const at = parent.children.indexOf(node.id);
  plant(context, layer.named || layer.use ? layer : { ...layer, name: node.name }, parent.id, id);
  setChildren(draft, parent.id, parent.children.map((child, i) => (i === at ? id : child)));
  removeTree(draft, node.id);
  context.created.push(id);
}

/** Lets go of local changes of an instance, or of one layer in it. The next propagation fills in what the component has. */
function resetOverrides(context: Context, op: LoosePatchOp, nodeId: string): void {
  const { nodes } = context.draft;
  const node = nodeAt(context, nodeId);
  if (!node.instanceOf && !node.sourceId) fail(context, "invalid_target", `"${node.name}" is not an instance and not a layer of one`);
  const isMeant = (field: string) => !op.fields || op.fields.some((wanted) => field === wanted || field.startsWith(`${wanted}.`));
  for (const id of node.instanceOf ? subtreeIds(nodes, node.id) : [node.id]) {
    const layer = nodes[id]!;
    if (layer.overrides?.some(isMeant)) nodes[id] = withOverrides(layer, layer.overrides.filter((field) => !isMeant(field)));
  }
}

/** The whole new text of a layer if only a part of it changes. */
function textOf(context: Context, nodeId: string, { old, text }: LoosePatchOp): string {
  const now = nodeAt(context, nodeId).text ?? "";
  const at = old ? now.indexOf(old) : -1;
  if (at < 0 || now.includes(old!, at + 1)) fail(context, "invalid_op", `old has to occur exactly once in "${now.slice(0, 80)}"`);
  return now.slice(0, at) + (text ?? "") + now.slice(at + old!.length);
}

/** Puts artboards into rows, in the given order. The first one stays where it is, or goes to `left` and `top`. */
function arrange(context: Context, op: LoosePatchOp, ids: readonly string[]): void {
  const { draft } = context;
  const boards = ids.map((id) => draft.frames[id] ?? fail(context, "invalid_target", "arrange places artboards. Inside one, use flex or grid styles"));
  const { columns = boards.length, gap = FRAME_GAP } = op;
  if (!Number.isInteger(columns) || columns < 1 || !Number.isFinite(gap) || gap < 0) fail(context, "invalid_op", "columns is at least 1 and gap at least 0");
  const { place } = splitFrameStyles(context, sanitizeStyles((op.styles ?? {}) as StyleInput, context.dropped, "arrange"), "arrange");
  const [left, top] = [place.x ?? boards[0]!.x, place.y ?? boards[0]!.y];
  const width = Math.max(...boards.map((board) => board.width));
  let y = top;
  for (let i = 0; i < boards.length; i += columns) {
    const row = boards.slice(i, i + columns);
    row.forEach((board, column) => { draft.frames[board.id] = { ...board, x: clampPlace(left + column * (width + gap)), y: clampPlace(y) }; });
    y += Math.max(...row.map((board) => board.height)) + gap;
  }
}

/** The plain operations behind `update`, and behind the fields that other operations set on a layer they have just made. */
function updates(op: LoosePatchOp, nodeId: string): LayerPatchOp[] {
  return [
    ...(op.name !== undefined ? [{ op: "rename", nodeId, name: op.name } as const] : []),
    ...(op.text !== undefined ? [{ op: "update_text", nodeId, text: op.text } as const] : []),
    ...(op.styles !== undefined ? [{ op: "update_style", nodeId, styles: op.styles } as const] : []),
    ...(op.attrs !== undefined ? [{ op: "update_attrs", nodeId, attrs: op.attrs } as const] : []),
    ...(op.hidden !== undefined || op.locked !== undefined ? [{ op: "toggle", nodeId, ...(op.hidden !== undefined ? { hidden: op.hidden } : {}), ...(op.locked !== undefined ? { locked: op.locked } : {}) } as const] : []),
    ...(op.linkToArtboardId !== undefined ? [{ op: "set_link", nodeId, linkToArtboardId: op.linkToArtboardId, ...(op.transition ? { transition: op.transition } : {}) } as const] : []),
  ];
}

const holdsText = (node: LayerNode) => node.children.length === 0 && !isVoidTag(node.tag) && node.tag !== "svg";

/** The layers an operation works on. */
function targetsOf(context: Context, op: LoosePatchOp): string[] {
  if ([op.nodeId, op.nodeIds, op.find].filter((way) => way !== undefined).length > 1) fail(context, "invalid_op", "use one of nodeId, nodeIds and find");
  if (op.op === "insert") {
    if (op.find !== undefined || op.nodeIds !== undefined) fail(context, "invalid_op", "insert takes parentId and no find");
    return [];
  }
  if (op.nodeIds !== undefined) {
    if (!Array.isArray(op.nodeIds) || op.nodeIds.length === 0 || op.nodeIds.length > MAX_TARGETS) fail(context, "invalid_op", `nodeIds takes 1 to ${MAX_TARGETS} IDs`);
    return [...new Set(op.nodeIds.map((id) => nodeAt(context, real(context, id), "nodeIds").id))];
  }
  if (op.find === undefined) {
    if (op.all !== undefined) fail(context, "invalid_op", "all goes with find");
    const page = op.op === "arrange" ? pageAt(context.draft, op.parentId) : undefined;
    if (page) return [...page.frameIds];
    return [real(context, op.nodeId) as string];
  }
  const isText = op.op === "update_text" || (op.op === "update" && op.text !== undefined);
  const ids = search(context, op.find, {
    all: op.all === true, whole: NEEDS_WHOLE.has(op.op), ...(isText ? { fits: holdsText } : {}), ...(op.op === "instantiate_component" ? { prefer: (node) => !!node.component } : {}),
  }).map((node) => node.id);
  context.found.push({ op: context.index, ids });
  return ids;
}

function applyOp(context: Context, op: LayerPatchOp | (LoosePatchOp & { readonly op: "replace"; readonly nodeId: string })): void {
  const { draft } = context;

  switch (op.op) {
    case "create_component": {
      const node = nodeAt(context, op.nodeId);
      const doc = live(draft);
      if (!isContainerTag(node.tag) || insideMaster(doc, node.id) || instanceRoot(doc, node.id) || containsComponent(doc, node.id)) {
        fail(context, "invalid_target", "select a frame or group without nested components");
      }
      draft.nodes[node.id] = { ...node, component: true };
      return;
    }
    case "instantiate_component": return instantiate(context, op);
    case "detach_instance": {
      const node = nodeAt(context, op.nodeId);
      if (!node.instanceOf) fail(context, "invalid_target", "select an instance to detach");
      detachInstance(draft.nodes, node.id);
      return;
    }
    case "set_link": {
      const { linkToArtboardId, transition, ...node } = nodeAt(context, op.nodeId);
      if (op.transition !== undefined && !isTransition(op.transition)) fail(context, "invalid_op", "unknown transition");
      const target = op.linkToArtboardId;
      if (target !== null && (!isId(target) || !draft.frames[target])) fail(context, "invalid_target", "select a destination artboard");
      draft.nodes[node.id] = target === null ? node : { ...node, linkToArtboardId: target, transition: op.transition ?? "instant" };
      context.linked.add(node.id);
      return;
    }
    case "insert": return insert(context, op);
    case "replace": return replaceLayer(context, op);
    case "update_style": {
      const node = nodeAt(context, op.nodeId);
      if (!op.styles || typeof op.styles !== "object") fail(context, "invalid_op", "styles is missing");
      const clean = sanitizeStyles(op.styles as StyleInput, context.dropped, `"${node.name}"`);
      const frame = draft.frames[node.id];
      if (!frame) {
        draft.nodes[node.id] = { ...node, styles: mergeRecord(node.styles, clean) };
        return;
      }
      const { place, root } = splitFrameStyles(context, clean, `"${node.name}"`);
      draft.frames[node.id] = { ...frame, ...place };
      draft.nodes[node.id] = { ...node, styles: mergeRecord(node.styles, root) };
      return;
    }
    case "update_text": {
      const node = nodeAt(context, op.nodeId);
      if (typeof op.text !== "string") fail(context, "invalid_op", "text is missing");
      if (node.children.length > 0) fail(context, "invalid_target", `"${node.name}" holds layers. Change the text of a layer inside it`);
      if (isVoidTag(node.tag) || node.tag === "svg") fail(context, "invalid_target", `<${node.tag}> has no text`);
      const autoNamed = node.text !== undefined && node.name === cleanName(node.text).slice(0, 32);
      const text = takeText(op.text, context.dropped, `"${node.name}"`);
      draft.nodes[node.id] = { ...node, text, ...(autoNamed && text.trim() ? { name: cleanName(text).slice(0, 32) } : {}) };
      return;
    }
    case "update_attrs": {
      const node = nodeAt(context, op.nodeId);
      if (!op.attrs || typeof op.attrs !== "object") fail(context, "invalid_op", "attrs is missing");
      draft.nodes[node.id] = { ...node, attrs: mergeRecord(node.attrs, sanitizeAttrs(node.tag, op.attrs, context.dropped, `"${node.name}"`)) };
      return;
    }
    case "rename": {
      const node = nodeAt(context, op.nodeId);
      const name = typeof op.name === "string" ? cleanName(op.name) : "";
      if (!name) fail(context, "invalid_op", "name is empty");
      draft.nodes[node.id] = { ...node, name };
      return;
    }
    case "toggle": {
      const { hidden, locked, ...node } = nodeAt(context, op.nodeId);
      if (typeof op.hidden !== "boolean" && typeof op.locked !== "boolean") fail(context, "invalid_op", "hidden or locked is missing");
      const nextHidden = typeof op.hidden === "boolean" ? op.hidden : hidden;
      const nextLocked = typeof op.locked === "boolean" ? op.locked : locked;
      draft.nodes[node.id] = { ...node, ...(nextHidden ? { hidden: true } : {}), ...(nextLocked ? { locked: true } : {}) };
      return;
    }
    case "move": {
      const node = nodeAt(context, op.nodeId);
      const frame = draft.frames[node.id];
      const target = pageAt(draft, op.parentId);
      if (frame) {
        if (!target) fail(context, "invalid_target", "an artboard can only move to a page");
        setPage(draft, frame.pageId, pageAt(draft, frame.pageId)?.frameIds.filter((id) => id !== frame.id) ?? []);
        setPage(draft, target.id, insertAt(pageAt(draft, target.id)!.frameIds, frame.id, op.index));
        draft.frames[frame.id] = { ...frame, pageId: target.id };
        return;
      }
      if (target) fail(context, "invalid_target", "a layer cannot move to a page. Insert a new artboard instead");
      const parent = containerAt(context, op.parentId);
      checkNesting(context, node, parent);
      if (isInside(live(draft), parent.id, node.id)) fail(context, "invalid_target", "a layer cannot move into itself");
      detach(draft, node);
      setChildren(draft, parent.id, insertAt(draft.nodes[parent.id]!.children, node.id, op.index));
      draft.nodes[node.id] = { ...draft.nodes[node.id]!, parentId: parent.id };
      return;
    }
    case "duplicate": return duplicate(context, op);
    case "delete": {
      const node = nodeAt(context, op.nodeId);
      const frame = draft.frames[node.id];
      if (frame) {
        setPage(draft, frame.pageId, pageAt(draft, frame.pageId)?.frameIds.filter((id) => id !== frame.id) ?? []);
        delete draft.frames[frame.id];
      } else detach(draft, node);
      removeTree(draft, node.id);
      return;
    }
    default:
      fail(context, "invalid_op", `unknown op ${JSON.stringify((op as { op?: unknown })?.op)?.slice(0, 40)}`);
  }
}

/** Counts each change of artboard on the layers that made it. */
function countMoves(before: CanvasDoc, nodes: Record<string, LayerNode>, frameId: string): string[] {
  const moved = subtreeIds(nodes, frameId).filter((id) => before.nodes[id] && rootIdOf(before, id) !== frameId);
  for (const id of moved) nodes[id] = { ...nodes[id]!, moves: Math.max(before.nodes[id]!.moves ?? 0, nodes[id]!.moves ?? 0) + 1 };
  return moved;
}

const sameFrame = (a: ArtboardFrame, b: ArtboardFrame) => shallowEqual({ ...a, rev: 0 }, { ...b, rev: 0 });

/** Keeps old objects where nothing changed and raises `rev` of each artboard that did change. */
export function settle(before: CanvasDoc, after: CanvasDoc): { doc: CanvasDoc; changed: string[]; frames: string[] } {
  const changed = changedNodes(before.nodes, after.nodes);
  const touched = new Set<string>();
  for (const id of changed) {
    for (const doc of [before, after]) {
      const root = doc.nodes[id] ? rootIdOf(doc, id) : null;
      if (root) touched.add(root);
    }
  }
  const nodes: Record<string, LayerNode> = {};
  const changedSet = new Set(changed);
  for (const id in after.nodes) nodes[id] = changedSet.has(id) ? after.nodes[id]! : before.nodes[id]!;
  if (touched.size > 1) for (const id of touched) if (after.frames[id]) for (const moved of countMoves(before, nodes, id)) changedSet.add(moved);
  // Without a name each step counts as someone else's. That is never wrong, only less precise.
  const author = after.author ?? createAuthor();
  for (const id of changed) {
    const old = before.nodes[id];
    const node = nodes[id];
    if (!old || !node) continue;
    const moved = old.parentId !== node.parentId && (node.moves ?? 0) <= (old.moves ?? 0);
    nodes[id] = noteEdits(old, moved ? { ...node, moves: (old.moves ?? 0) + 1 } : node, author);
  }
  const frames: Record<string, ArtboardFrame> = {};
  for (const id in after.frames) {
    const a = before.frames[id];
    const b = after.frames[id]!;
    if (!a || touched.has(id) || !sameFrame(a, b)) {
      touched.add(id);
      frames[id] = { ...b, rev: nextFrameRevision(Math.max(a?.rev ?? 0, b.rev)) };
    } else frames[id] = a;
  }
  const live = [...touched].filter((id) => frames[id]);
  return {
    doc: { ...after, nodes: changedSet.size > 0 ? nodes : before.nodes, frames: touched.size > 0 || Object.keys(before.frames).length !== Object.keys(frames).length ? frames : before.frames },
    changed: changed.filter((id) => nodes[id]),
    frames: live,
  };
}

/** Existing artboards named directly by a batch. The prepared result also lists propagated changes. */
export function framesTouchedBy(doc: CanvasDoc, ops: readonly (LayerPatchOp | LoosePatchOp)[]): string[] {
  const roots = new Set<string>();
  const context = newContext(doc);
  for (const op of ops as readonly LoosePatchOp[]) {
    // What an operation only copies from does not change, and whoever names it by `find` has not read its revision.
    const isSource = op.op === "duplicate" || op.op === "instantiate_component";
    for (const id of [op.nodeId, op.parentId, ...(op.nodeIds ?? []), ...((op.find === undefined && op.op !== "arrange") || isSource ? [] : likelyTargets(context, op))]) {
      const root = isId(id) && doc.nodes[id] ? rootIdOf(doc, id) : null;
      if (root) roots.add(root);
    }
  }
  return [...roots];
}

/** What `find` leads to before the batch has changed anything. A name that only exists later gives nothing. */
function likelyTargets(context: Context, op: LoosePatchOp): string[] {
  try {
    return targetsOf(context, op);
  } catch {
    return [];
  }
}

type PatchOptions = { readonly newId?: (prefix: string) => string; readonly parseTailwindHtml?: TailwindHtmlParser };
/** The same pairs, but for the link that an operation has set on purpose. */
const withoutLink = (copies: ReadonlyMap<string, string>, { linkToArtboardId }: LayerNode) => new Map([...copies].filter(([id]) => id !== linkToArtboardId));
const newContext = (doc: CanvasDoc, options: PatchOptions = {}): Context => ({
  draft: { doc, nodes: { ...doc.nodes }, frames: { ...doc.frames }, pages: [...doc.pages] },
  dropped: [], created: [], newId: options.newId ?? createId, ...(options.parseTailwindHtml ? { parseTailwindHtml: options.parseTailwindHtml } : {}), index: 0, copiesByParent: new Map(),
  names: new Map(), found: [], copies: [], instances: [], sources: new Map(), edits: [], linked: new Set(), copied: 0,
});

/**
 * Applies a batch as one step. A bad op throws PatchError and leaves `doc` as it was. Disallowed content never throws:
 * it is removed and listed in `dropped`.
 */
export function applyLayerPatches(doc: CanvasDoc, ops: readonly (LayerPatchOp | LoosePatchOp)[], options: PatchOptions = {}): PatchResult {
  if (!Array.isArray(ops)) throw new PatchError("invalid_op", 0, "ops is not a list");
  const context = newContext(doc, options);
  const { draft } = context;
  let pending = false;
  /** Whether an instance may look different once the edits so far have reached it. */
  let stale = false;
  const settleLinks = () => {
    if (pending) propagate(context, true);
    pending = false;
    stale = false;
  };
  const touchesMaster = (ids: readonly unknown[]) => ids.some((id) => isId(id) && draft.nodes[id] && insideMaster(live(draft), id));
  const run = (step: Parameters<typeof applyOp>[1]) => {
    const op = step as LoosePatchOp;
    let node = isId(op.nodeId) ? draft.nodes[op.nodeId] : undefined;
    // A later op may edit or unlink the result of an earlier master edit.
    if (pending && (node?.instanceOf || node?.sourceId || op.op === "delete" || op.op === "duplicate")) {
      settleLinks();
      node = draft.nodes[op.nodeId!];
    }
    const frame = node && draft.frames[node.id];
    if (node?.sourceId && (op.op === "move" || op.op === "delete" || op.op === "duplicate")) {
      fail(context, "invalid_target", "detach the instance before changing its layers");
    }
    stale ||= op.op === "instantiate_component" || op.op === "duplicate" || touchesMaster([op.nodeId, op.parentId]);
    applyOp(context, step);
    if (!node?.instanceOf && !node?.sourceId) pending = true;
    else if (op.op !== "detach_instance" && draft.nodes[node.id]) {
      draft.nodes[node.id] = localEdit(node, draft.nodes[node.id]!, frame, draft.frames[node.id]);
    }
  };
  const plain = ops as readonly LoosePatchOp[];
  plain.forEach((given, index) => {
    context.index = index;
    if (!given || typeof given !== "object") fail(context, "invalid_op", "not an object");
    // The layers of an instance exist only after they were copied from its master, and a name can mean one of them.
    if (stale && (given.find !== undefined || (given.node && mayUse(given.node)))) settleLinks();
    const op = { ...given, ...(typeof given.parentId === "string" ? { parentId: real(context, given.parentId) as string } : {}) };
    const madeBefore = context.created.length;
    const targets = targetsOf(context, op);
    if (op.op === "update") {
      const changes = updates(op, "x");
      if (changes.length === 0) fail(context, "invalid_op", "update needs name, text, styles, attrs, hidden, locked or linkToArtboardId");
    }
    if (op.op === "arrange") {
      if (targets.length === 0) fail(context, "not_found", "there is no artboard to arrange");
      arrange(context, op, targets);
    } else if (op.op === "reset_overrides") {
      for (const id of targets) resetOverrides(context, op, id);
      pending = true;
      stale = true;
    } else for (const nodeId of op.op === "insert" ? [undefined] : targets) {
      const next = { ...op, nodeId, ...(op.old !== undefined ? { text: textOf(context, nodeId!, op) } : {}), ...(typeof op.linkToArtboardId === "string" ? { linkToArtboardId: real(context, op.linkToArtboardId) as string } : {}) };
      if (op.op === "update") updates(next, nodeId!).forEach(run);
      // A layer inside another one of the list is gone with it.
      else if (!(targets.length > 1 && !draft.nodes[nodeId!])) run(next as Parameters<typeof applyOp>[1]);
    }
    const made = context.created[madeBefore];
    // Duplicates and instances take their own name, text, styles and attributes along.
    if (made && (op.op === "duplicate" || op.op === "instantiate_component")) {
      const changes = updates(op, made);
      if (changes.length > 0) settleLinks();
      changes.forEach(run);
    }
    context.sources.clear();
    if (context.edits.length > 0) settleLinks();
    while (context.edits.length > 0) {
      const { root, name, styles, set } = context.edits.shift()!;
      updates({ op: "update", ...(name ? { name } : {}), ...(styles ? { styles } : {}) }, root).forEach(run);
      for (const edit of set) {
        const [target] = search(context, edit.find, { inside: root, ...(edit.text !== undefined ? { fits: holdsText } : {}) });
        updates({ op: "update", ...(edit.text !== undefined ? { text: edit.text } : {}), ...(edit.styles ? { styles: edit.styles } : {}), ...(edit.hidden !== undefined ? { hidden: edit.hidden } : {}) }, target!.id).forEach(run);
      }
    }
    if (op.as !== undefined) {
      if (typeof op.as !== "string" || !/^[\w-]{1,40}$/.test(op.as)) fail(context, "invalid_op", "as takes letters, digits, - and _");
      const meant = made ?? targets[0];
      if (meant) context.names.set(op.as, meant);
    }
  });
  // Siblings, including the frames of a page, may point to copies made later in the same batch.
  for (const copies of context.copiesByParent.values()) for (const id of copies.values()) {
    const node = context.draft.nodes[id];
    if (node) context.draft.nodes[id] = remapLinks(node, context.linked.has(id) ? withoutLink(copies, node) : copies);
  }
  propagate(context);
  const { doc: next, changed, frames } = settle(doc, live(context.draft));
  for (const id of frames) {
    const count = subtreeIds(next.nodes, id).length;
    // A merge or an older document can be over the limit. It can still be edited and emptied, only not filled.
    if (count > MAX_LAYERS && count > subtreeIds(doc.nodes, id).length) throw new PatchError("invalid_target", ops.length - 1, `"${next.nodes[id]!.name}" would hold more than ${MAX_LAYERS} layers`);
  }
  const sources = (id: string) => new Map(subtreeIds(next.nodes, id).map((copy) => [next.nodes[copy]!.sourceId ?? next.nodes[copy]!.instanceOf ?? copy, copy]));
  const copies = [...context.copies, ...context.instances.filter(({ root }) => next.nodes[root]).map(({ op, root }) => ({ op, ids: sources(root) }))];
  const pagesChanged = context.draft.pages.some((page, i) => page !== doc.pages[i]);
  const nothing = changed.length === 0 && frames.length === 0 && !pagesChanged && next.nodes === doc.nodes && next.frames === doc.frames;
  return {
    doc: nothing ? doc : { ...next, pages: pagesChanged ? context.draft.pages : doc.pages },
    dropped: context.dropped,
    created: context.created.filter((id) => next.nodes[id]),
    ...(context.found.length > 0 ? { found: context.found } : {}),
    ...(copies.length > 0 ? { copies } : {}),
    changed,
    frames,
  };
}

