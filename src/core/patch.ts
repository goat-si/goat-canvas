import { nextFrameRevision } from "./frameRevision.ts";
import { mergeRecord, parsePx, sanitizeStyles, toKebab } from "./css.ts";
import { containsComponent, detachInstance, insideMaster, instanceRoot, isTransition, localEdit, MAX_LAYERS, reconcileComponents, remapLinks } from "./components.ts";
import { holdsContent, isQuery, layersIn, layersWithin, matchLayers, pathOf, scopeOf } from "./find.ts";
import { createId, isId } from "./ids.ts";
import { type CleanNode, cleanName, isContainerTag, isVoidTag, mayUse, nameFromText, sanitizeAttrs, sanitizeInput, takeText, UseError } from "./sanitizer.ts";
import { changedNodes, isInside, rootIdOf, shallowEqual, subtreeIds, topMost } from "./tree.ts";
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
/** The same for everything that one batch copies, and for the changes inside references. */
const MAX_BATCH_COPIES = MAX_LAYERS * 20;
const MAX_EDITS = 1000;
/** How many layers the operations of one batch may reach through lists and `all`. */
const MAX_REACHED = 1000;
const SHOWN_MATCHES = 5;
const FRAME_ONLY = new Set(["position", "right", "bottom", "margin-top", "margin-right", "margin-bottom", "margin-left", "transform", "float"]);

type TailwindHtmlParser = (html: string, options: { readonly tokens?: CanvasDoc["tokens"]; readonly width?: number; readonly uses: boolean }) => { readonly nodes: readonly LayerTreeInput[]; readonly dropped: readonly string[] };

type Draft = { doc: CanvasDoc; nodes: Record<string, LayerNode>; frames: Record<string, ArtboardFrame>; pages: CanvasPage[] };
/** What an operation has made or found, as it was then. `originals` leads from the IDs of a source to those of its copy. */
interface Named {
  readonly id: string;
  readonly layers: readonly LayerNode[];
  readonly originals: ReadonlyMap<string, string>;
}
interface Replacing {
  /** The layers of the replaced part that can get a new place. */
  readonly inside: ReadonlySet<string>;
  /** Those that the new content names. Nothing else may be taken for them. */
  readonly wanted: ReadonlySet<string>;
  /** Those that have found their place in it. */
  readonly taken: Set<string>;
  /** Those whose state and link went on to a layer with another tag. */
  readonly followed: Set<string>;
}
interface Context {
  readonly draft: Draft;
  readonly dropped: string[];
  readonly created: string[];
  /** `source` is the layer that the new one is a copy of. */
  readonly newId: (prefix: string, source?: string) => string;
  readonly parseTailwindHtml?: TailwindHtmlParser;
  readonly copiesByParent: Map<string, Map<string, string>>;
  /** Layers that operations of this batch have named with `as`. */
  readonly names: Map<string, Named>;
  /** The document as the caller knows it. Names and `nth` mean the layers in it, whatever the batch has done to them so far. */
  readonly before: CanvasDoc;
  /** Layers of `before` by the scope they were looked for in. */
  readonly scopes: Map<string, readonly LayerNode[]>;
  readonly found: { readonly op: number; readonly ids: readonly string[]; readonly similar?: number }[];
  /** Things worth knowing that are no mistakes. */
  readonly notes: string[];
  /** Whether HTML may refer to layers. Only an agent's own edit may. */
  readonly references: boolean;
  readonly copies: { readonly op: number; readonly ids: ReadonlyMap<string, string> }[];
  readonly instances: { readonly op: number; readonly root: string }[];
  /** What references of the present operation led to, so that a name that is used often is looked up once. */
  readonly sources: Map<string, string>;
  /** Changes inside copies that a reference asked for. They follow once all layers are in place. */
  readonly edits: { readonly root: string; readonly own: Omit<LoosePatchOp, "op">; readonly set: readonly UseEdit[] }[];
  /** Links that were set on purpose. They stay when the links of copies are pointed at the other copies. */
  readonly linked: Set<string>;
  /** The IDs that the caller chose for new layers of this batch, and those that the layers got. */
  readonly claimed: Map<string, string>;
  readonly ownId: NonNullable<PatchOptions["ownId"]>;
  /** Layers that a replacement has left over. They go once all new content is in place, because it can refer to them. */
  readonly leftover: string[];
  /** The replacement that is going on. */
  replacing: Replacing | null;
  /** The layer that stands where the last replaced one stood. */
  replaced: string | undefined;
  /** Layers that a comment is pinned to. */
  readonly discussed: ReadonlySet<string | undefined>;
  /** Layers by scope as they are at the start of the present operation. */
  readonly present: Map<string, readonly LayerNode[]>;
  reached: number;
  readonly moved: Set<string>;
  readonly unlocked: Set<string>;
  /** Whether the batch has put layers into the document that were not there before. */
  hasNew: boolean;
  copied: number;
  referred: number;
  changes: number;
  index: number;
}

const live = (draft: Draft): CanvasDoc => ({ ...draft.doc, nodes: draft.nodes, frames: draft.frames, pages: draft.pages });

function fail(context: Context, code: PatchErrorCode, message: string, details?: Readonly<Record<string, unknown>>): never {
  throw new PatchError(code, context.index, message, details);
}

const named = (context: Context, name: string): Named => context.names.get(name) ?? fail(context, "not_found", `no earlier op of this batch has as: ${JSON.stringify(name)}`);

/** The ID of a layer that the caller means by `id`. A new layer can have got another one than the caller has chosen for it. */
const idFor = (context: Context, id: string) => context.claimed.get(id) ?? id;

/** `@name` stands for what an earlier operation has named with `as`, and `@name/ID` for the copy of that layer. No ID holds these signs. */
function real<T>(context: Context, id: T): T | string {
  if (typeof id !== "string") return id;
  if (!id.startsWith("@")) return idFor(context, id);
  const [name, original] = id.slice(1).split("/", 2) as [string, string?];
  const meant = named(context, name);
  if (original === undefined) return meant.id;
  return meant.originals.get(idFor(context, original)) ?? fail(context, "not_found", `@${name} holds no copy of a layer ${original}`);
}

/** Whether a text stands for a layer of this batch. Other texts may begin with this sign too. */
const isAlias = (context: Context, text: string) => text.startsWith("@") && context.names.has(text.slice(1).split("/", 1)[0]!);

const describe = (query: string | LayerQuery) => JSON.stringify(query).slice(0, 120);

/** Enough of the matches to choose from. Hosts cut long errors, so this stays short. */
const matchList = (doc: CanvasDoc, nodes: readonly LayerNode[]) => nodes.slice(0, SHOWN_MATCHES).map((node) => ({
  id: node.id, path: [pathOf(doc, node.id), node.name].filter(Boolean).join(" / ").slice(-70), ...(node.text ? { text: node.text.slice(0, 30).toWellFormed() } : {}),
}));

interface SearchOptions {
  /** Looks only in these layers, of which the first holds the others. */
  readonly inside?: readonly LayerNode[];
  readonly all?: boolean;
  /** Takes layers of which only a part of the name or text fits, if none fits as a whole. */
  readonly part?: boolean;
  /** Narrows the matches down if at least one of them passes. */
  readonly fits?: (node: LayerNode) => boolean;
}

/** Where to look: the layers as the caller knows them, and the document that they are from. */
function knownLayers(context: Context, where: string | undefined): readonly [doc: CanvasDoc, layers: readonly LayerNode[]] {
  if (where !== undefined && isAlias(context, where) && !where.includes("/")) {
    const { layers } = named(context, where.slice(1));
    const now = live(context.draft);
    return [{ ...now, nodes: Object.assign(Object.create(now.nodes) as Record<string, LayerNode>, Object.fromEntries(layers.map((node) => [node.id, node]))) }, layers.slice(1)];
  }
  const key = where === undefined ? "" : isAlias(context, where) ? (real(context, where) as string) : idFor(context, where);
  let layers = context.scopes.get(key);
  if (!layers) context.scopes.set(key, (layers = where === undefined ? layersIn(context.before, context.before.pages.flatMap((page) => page.frameIds)) : layersWithin(context.before, key)));
  return [context.before, layers];
}
/** The layers in the same place as they were when the present operation began, or only those that the batch has made. */
function presentLayers(context: Context, where: string | undefined, onlyNew = false): readonly LayerNode[] {
  const now = live(context.draft);
  const place = where === undefined ? "" : isAlias(context, where) ? (real(context, where) as string) : idFor(context, where);
  const key = `${onlyNew ? "new" : "all"} ${place}`;
  let layers = context.present.get(key);
  if (!layers) {
    layers = onlyNew ? presentLayers(context, where).filter((node) => !context.before.nodes[node.id]) : where === undefined ? layersIn(now, now.pages.flatMap((page) => page.frameIds)) : layersWithin(now, place);
    context.present.set(key, layers);
  }
  return layers;
}

/**
 * The layers that `given` means. Without `all` there must be exactly one, so that an edit never hits a layer by chance. They are
 * looked up as they were before the batch, so that an earlier operation changes neither their names nor their order.
 */
function search(context: Context, given: string | LayerQuery, { inside, all = false, part = false, fits }: SearchOptions = {}): LayerNode[] {
  const { draft } = context;
  const now = live(draft);
  if (!isQuery(given)) fail(context, "invalid_op", "find takes a text, or {name?, text?, tag?, like?, in?, nth?}");
  const query: string | LayerQuery = typeof given === "string" ? (isAlias(context, given) ? { id: real(context, given) as string } : given)
    : { ...given, ...(given.like === undefined ? {} : { like: real(context, given.like) as string }), ...(given.id === undefined ? {} : { id: real(context, given.id) as string }) };
  if (typeof query === "string" ? !query.trim() : ![query.id, query.name, query.text, query.tag, query.like].some((value) => typeof value === "string" && value.trim())) {
    fail(context, "invalid_op", "find needs a name, text, tag or like");
  }
  const { in: where, nth, like } = typeof query === "string" ? ({} as LayerQuery) : query;
  if (like !== undefined) {
    const model = nodeAt(context, like, "like");
    if (!holdsContent(model)) fail(context, "invalid_target", `"${model.name}" holds nothing that other layers could hold too`);
  }
  if (nth !== undefined && (!Number.isInteger(nth) || nth === 0)) fail(context, "invalid_op", "nth counts from 1, or from -1 for the last one");
  // Across several artboards the count would depend on artboards whose revision nobody has checked.
  if (nth !== undefined && inside === undefined && !(where !== undefined && isAlias(context, where))) {
    const scope = where === undefined ? null : scopeOf(context.before, where);
    if (!scope || scope.isPage || scope.ids.length !== 1) fail(context, "invalid_op", "nth counts inside one artboard or layer. Name it in find.in");
  }
  const narrow = (layers: readonly LayerNode[]) => (fits && layers.some(fits) ? layers.filter(fits) : layers);

  let matches: readonly LayerNode[];
  let looked: readonly [CanvasDoc, readonly LayerNode[]];
  let isIdToo = false;
  const isThere = (id: string) => isId(id) && draft.nodes[id] !== undefined && (inside === undefined || inside.some((node) => node.id === id));
  if (typeof query !== "string" && query.id !== undefined) {
    if (!isThere(query.id)) fail(context, "not_found", `no layer ${query.id}${inside ? " in the copy" : ""}`, { id: query.id });
    matches = [draft.nodes[query.id]!];
    looked = [now, matches];
  } else {
    looked = inside !== undefined ? [now, inside.slice(1)] : knownLayers(context, where);
    matches = narrow(matchLayers(...looked, query, true));
    // A change inside a copy means the copy itself only if nothing in it fits.
    if (inside !== undefined && matches.length === 0) matches = matchLayers(now, inside.slice(0, 1), query, true);
    if (inside === undefined) {
      if (matches.length === 0) looked = [now, presentLayers(context, where)];
      // What the batch has made counts too, so that a new layer of the same name is not passed over in silence.
      const more = matches.length === 0 ? looked[1] : context.hasNew && nth === undefined ? presentLayers(context, where, true) : [];
      const ids = new Set(matches.map((match) => match.id));
      matches = [...matches, ...narrow(matchLayers(now, more, query, true)).filter((node) => !ids.has(node.id))];
    }
    // A word can be the ID of one layer and the name of another. Both are meant as far as anybody can tell.
    const id = typeof query === "string" ? idFor(context, query) : "";
    if (isThere(id) && !matches.some((match) => match.id === id)) {
      matches = [draft.nodes[id]!, ...matches];
      isIdToo = true;
      if (all && matches.length > 1) fail(context, "ambiguous", `${describe(given)} is the ID of one layer and the name or text of others. Use nodeId for the one, or find {"name": ...} or {"text": ...} for the others`, { matches: matchList(now, matches), total: matches.length });
    }
  }
  const nearly = () => matchLayers(...looked, query).filter((node) => draft.nodes[node.id] && !matches.some((match) => match.id === node.id));
  if (matches.length === 0) {
    const near = nearly();
    if (part && near.length > 0) matches = near;
    else if (near.length > 0) fail(context, "not_found", `only a part of a name or text matches find ${describe(given)}. Give the whole one or an ID`, { matches: matchList(now, near), total: near.length });
  }
  const total = matches.length;
  if (nth !== undefined) matches = matches.slice(nth > 0 ? nth - 1 : nth, nth > 0 ? nth : nth + 1 || undefined);
  if (matches.length === 0) fail(context, "not_found", total > 0 ? `find ${describe(given)} has only ${total} matches` : `nothing matches find ${describe(given)}`);
  const there = matches.flatMap(({ id }) => draft.nodes[id] ?? []);
  if (there.length === 0) fail(context, "not_found", `what find ${describe(given)} means was removed by an earlier op of this batch`);
  if (all) {
    // A copy in an instance follows its master by itself. An edit of its own would cut it off from later changes.
    const ids = new Set(there.map((node) => node.id));
    const own = there.filter((node) => !ids.has(node.sourceId ?? "") && !ids.has(node.instanceOf ?? ""));
    // Another page can be the work of somebody else. Whoever means it has to say so.
    const counts = new Map<string, number>();
    for (const node of own) {
      const pageId = now.frames[rootIdOf(now, node.id)!]!.pageId;
      counts.set(pageId, (counts.get(pageId) ?? 0) + 1);
    }
    if (counts.size > 1) {
      const pages = now.pages.filter((page) => counts.has(page.id)).slice(0, SHOWN_MATCHES * 2).map(({ id, name }) => ({ id, name: name.slice(0, 30), matches: counts.get(id) }));
      fail(context, "ambiguous", `find ${describe(given)} has matches on ${counts.size} pages. Set find.in to the ID of the page or artboard you mean`, { pages, total: own.length });
    }
    if (own.length > MAX_TARGETS) fail(context, "invalid_op", `find ${describe(given)} has ${own.length} matches, more than ${MAX_TARGETS}`);
    return own;
  }
  // One that is gone counts too. Otherwise a new layer of the same name would be taken for it.
  if (matches.length > 1) {
    fail(context, "ambiguous", `find ${describe(given)} has ${total} matches. ${isIdToo ? "It is the ID of one of them. Use nodeId for that one, or find by name or text" : "Use an ID, add in, tag or nth, or set all: true"}`, { matches: matchList(now, there), total });
  }
  return there;
}

/** How many other layers hold the searched words only as a part. Worth a word when every match was meant. */
function similarTo(context: Context, given: string | LayerQuery, found: number): number {
  const wanted = typeof given === "string" ? given : given.name ?? given.text;
  if (!wanted || (typeof given !== "string" && given.in !== undefined && isAlias(context, given.in))) return 0;
  const needle = wanted.replace(/\s+/g, " ").trim().toLowerCase();
  const [, layers] = knownLayers(context, typeof given === "string" ? undefined : given.in);
  const fields = (node: LayerNode) => (typeof given === "string" ? [node.name, node.text] : given.name !== undefined ? [node.name] : [node.text]);
  return Math.max(0, layers.filter((node) => !node.sourceId && fields(node).some((value) => value?.replace(/\s+/g, " ").toLowerCase().includes(needle))).length - found);
}

function nodeAt(context: Context, id: unknown, field = "nodeId"): LayerNode {
  if (typeof id !== "string" || id === "") fail(context, "invalid_op", `${field} is missing`);
  return (isId(id) && context.draft.nodes[id]) || fail(context, "not_found", `no layer ${id}`, { id });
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
    const isFree = !context.claimed.has(wanted) && !pages.some((page) => page.id === wanted);
    const id = (isFree && context.ownId(wanted, context.index, Boolean(nodes[wanted]))) || fail(context, "id_in_use", `ID ${wanted} is already in use`);
    context.claimed.set(wanted, id);
    return id;
  }
  return context.newId(prefix);
}

function plant(context: Context, clean: CleanNode, parentId: string | null, id: string): void {
  context.hasNew = true;
  if (clean.use) {
    place(context, clean.use, parentId!, id);
    return;
  }
  const children = clean.children.map((child) => {
    const kept = takeOver(context, child, id);
    return [child, kept ?? claimId(context, child.id, "n"), kept !== undefined] as const;
  });
  context.draft.nodes[id] = {
    id, tag: clean.tag, name: clean.name, parentId, children: children.map(([, childId]) => childId), styles: clean.styles, attrs: clean.attrs,
    ...(clean.text !== undefined ? { text: clean.text } : {}),
    ...(clean.hidden ? { hidden: true } : {}),
    ...(clean.locked ? { locked: true } : {}),
  };
  for (const [child, childId, isKept] of children) {
    if (!isKept) {
      plant(context, child, id, childId);
      follow(context, child, childId);
    } else if (!child.use) replace(context, childId, child, false);
  }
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
  context.hasNew = true;
  context.copied += subtreeIds(draft.nodes, sourceId).length;
  if (context.copied > MAX_BATCH_COPIES) fail(context, "invalid_target", `one batch may copy at most ${MAX_BATCH_COPIES} layers`);
  const ids = new Map(subtreeIds(draft.nodes, sourceId).map((key) => [key, key === sourceId ? id : context.newId("n", key)]));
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
  const sourceId = context.sources.get(key) ?? search(context, input.use, { fits: (node) => !!node.component })[0]!.id;
  context.sources.set(key, sourceId);
  const source = nodeAt(context, sourceId);
  const doc = live(draft);
  context.referred += subtreeIds(draft.nodes, source.id).length;
  if (context.referred > MAX_COPIED) fail(context, "invalid_target", `the references of one batch may copy at most ${MAX_COPIED} layers`);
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
  context.changes += input.set?.length ?? 0;
  if (context.changes > MAX_EDITS) fail(context, "invalid_op", `the references of one batch may change at most ${MAX_EDITS} layers`);
  context.edits.push({ root: id, set: input.set ?? [], own: { ...(input.name ? { name: input.name } : {}), ...(input.styles ? { styles: input.styles } : {}) } });
}

function removeTree(draft: Draft, nodeId: string): void {
  const removed = new Set(subtreeIds(draft.nodes, nodeId));
  // Only artboards are linked to, and only components have instances.
  const isNamed = draft.nodes[nodeId]?.parentId === null || [...removed].some((id) => draft.nodes[id]!.component);
  for (const id of removed) delete draft.nodes[id];
  if (isNamed) for (const id in draft.nodes) {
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
  const id = context.newId(page ? "f" : "n", master.id);
  if (page) {
    const frame = draft.frames[master.id];
    if (!frame) fail(context, "invalid_target", "only a frame component can make an artboard");
    draft.frames[id] = { id, pageId: page.id, ...nextPlace(draft, page.id), width: frame.width, height: frame.height, rev: 0 };
    setPage(draft, page.id, insertAt(page.frameIds, id, op.index));
  } else if (parent) setChildren(draft, parent.id, insertAt(parent.children, id, op.index));
  draft.nodes[id] = { ...master, id, parentId: parent?.id ?? null, children: [], instanceOf: master.id };
  context.hasNew = true;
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
    const id = context.newId("f", node.id);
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
  const id = context.newId("n", node.id);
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
const clean = (context: Context, input: LayerNodeInput): CleanNode[] => guard(context, () => sanitizeInput(input, context.dropped, context.references));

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
    const imported = guard(context, () => context.parseTailwindHtml!((op.node as { html: string }).html, { tokens: draft.doc.tokens, width, uses: context.references }));
    context.dropped.push(...imported.dropped);
    // Nodes returned by importHtml have already been sanitized; avoid duplicating dropped reports.
    layers = imported.nodes.flatMap((item) => sanitizeInput(item, [], context.references));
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
 * Puts new content in the place of a layer. Layers that keep their tag, name and place keep their ID too, so that links, comments,
 * and the changes of instances stay with them. Under another name a layer is a new one, which must not inherit that it was hidden.
 */
function replace(context: Context, id: string, clean: CleanNode, isRoot = true): void {
  const { draft } = context;
  const { text: _text, ...old } = draft.nodes[id]!;
  const meant = continued(context, id, old.children, clean.children);
  const children = clean.children.map((child, i) => {
    const was = meant[i];
    if (was && !child.use) replace(context, was, child, false);
    if (was) return was;
    const next = claimId(context, child.id, "n");
    plant(context, child, id, next);
    follow(context, child, next);
    return next;
  });
  context.leftover.push(...old.children.filter((child) => !children.includes(child)));
  const { hidden } = old;
  draft.nodes[id] = {
    ...old, parentId: draft.nodes[id]!.parentId, name: clean.named || !isRoot ? clean.name : old.name, children, styles: clean.styles, attrs: clean.attrs, ...(clean.text !== undefined ? { text: clean.text } : {}), ...(hidden || clean.hidden ? { hidden: true } : {}),
  };
}

const isOwn = (node: LayerNode) => !node.component && !node.instanceOf;
/** The ID in a reference that changes nothing of the layer it names. */
const plainReference = (context: Context, { use }: CleanNode) => {
  const id = use && !use.set?.length && !use.styles && !use.name ? (typeof use.use === "string" ? use.use : use.use.id) : undefined;
  return id === undefined ? undefined : idFor(context, id);
};
/** The layer that goes on in this place, by the ID in its HTML. */
const keptIn = (context: Context, { keep }: CleanNode) => (keep === undefined ? undefined : idFor(context, keep));
/** All layers that new content names: to go on with, or to stay as they are. */
function namedIn(context: Context, clean: CleanNode): { readonly id: string; readonly isWhole: boolean }[] {
  const id = keptIn(context, clean) ?? plainReference(context, clean);
  return [...(id === undefined ? [] : [{ id, isWhole: clean.keep === undefined }]), ...clean.children.flatMap((child) => namedIn(context, child))];
}
/** What moves along with a layer that stays whole cannot be taken out of it. Neither can a part of an instance. */
function movable({ nodes }: Draft, layers: readonly string[], wanted: ReturnType<typeof namedIn>): Set<string> {
  const inside = new Set(layers);
  const whole = wanted.flatMap(({ id, isWhole }) => (isWhole && inside.has(id) ? subtreeIds(nodes, id).slice(1) : []));
  for (const id of [...whole, ...layers.filter((id) => nodes[id]!.sourceId)]) inside.delete(id);
  return inside;
}

/** Gives a layer that the new content names its new parent, wherever in the replaced part it was. Each can be taken once. */
function takeOver(context: Context, child: CleanNode, parentId: string): string | undefined {
  const { draft, replacing } = context;
  const id = keptIn(context, child) ?? plainReference(context, child);
  const node = id === undefined ? undefined : draft.nodes[id];
  if (!replacing || !node || !replacing.inside.has(node.id) || replacing.taken.has(node.id)) return undefined;
  if (!child.use && (node.tag !== child.tag || !isOwn(node))) return undefined;
  replacing.taken.add(node.id);
  if (node.parentId !== parentId) {
    detach(draft, node);
    draft.nodes[node.id] = { ...node, parentId };
  }
  return node.id;
}

const stateOf = (node: LayerNode): Omit<LoosePatchOp, "op"> => ({
  ...(node.hidden ? { hidden: true } : {}), ...(node.locked ? { locked: true } : {}), ...(node.linkToArtboardId ? { linkToArtboardId: node.linkToArtboardId, transition: node.transition ?? "instant" } : {}),
});
/** A layer that comes back with another tag is a new one. Its state and its link go on with it. */
function follow(context: Context, child: CleanNode, id: string): void {
  const { draft, replacing } = context;
  const kept = keptIn(context, child);
  const was = kept !== undefined && replacing?.inside.has(kept) && !replacing.taken.has(kept) && !replacing.followed.has(kept) ? draft.nodes[kept] : undefined;
  if (!was) return;
  replacing!.followed.add(was.id);
  context.edits.push({ root: id, set: [], own: stateOf(was) });
}

/** What can be read in new content, and in layers that are there. A reference counts as the layer it names, not as its words. */
const signOf = (context: Context, clean: CleanNode): string => (clean.use ? `\u0000${plainReference(context, clean) ?? "?"}\u0000` : (clean.text ?? "") + clean.children.map((child) => signOf(context, child)).join(""));
function signAt(draft: Draft, id: string, isTop = true): string {
  const node = draft.nodes[id]!;
  return !isTop && (node.tag === "svg" || node.instanceOf || node.component) ? `\u0000${id}\u0000` : (node.text ?? "") + node.children.map((child) => signAt(draft, child, false)).join("");
}
/**
 * Which layers each new one goes on with. An ID and a reference say it themselves. Others need the same tag and name among the old
 * children: first one that reads the same, so that taking a row out moves nothing, then the one in the same place, then any that is
 * left. A layer that has more to lose than its looks is not taken by a guess: only its ID or the same content leads to it.
 */
function continued(context: Context, parentId: string, old: readonly string[], fresh: readonly CleanNode[]): (string | undefined)[] {
  const { draft, replacing } = context;
  const result = fresh.map((child) => takeOver(context, child, parentId));
  const free = new Set(old.filter((id) => !replacing?.wanted.has(id)));
  const take = (i: number, id: string | undefined) => {
    if (id !== undefined && result[i] === undefined && free.delete(id)) result[i] = id;
  };
  const isPlain = (id: string) => isOwn(draft.nodes[id]!);
  const hasState = (id: string) => Boolean(draft.nodes[id]!.hidden || draft.nodes[id]!.locked || draft.nodes[id]!.linkToArtboardId || context.discussed.has(id));
  const open = () => fresh.flatMap((child, i) => (result[i] === undefined && !child.use && child.id === undefined && !replacing?.inside.has(keptIn(context, child) ?? "") ? [[child, i] as const] : []));
  const fits = (child: CleanNode, id: string) => {
    const node = draft.nodes[id]!;
    // A layer that was named after its text has no name to keep when the text changes.
    const isSameName = node.name === child.name || (!child.named && node.text !== undefined && node.name === nameFromText(node.text));
    return free.has(id) && node.tag === child.tag && isSameName && isPlain(id);
  };
  const signs = new Map(old.map((id) => [id, signAt(draft, id)]));
  for (const [child, i] of open()) {
    const sign = signOf(context, child);
    const same = old.filter((id) => fits(child, id) && signs.get(id) === sign);
    take(i, same.find((id) => !hasState(id)) ?? (same.length === 1 ? same[0] : undefined));
  }
  const loose = (child: CleanNode, id: string) => fits(child, id) && !hasState(id);
  for (const [child, i] of open()) if (old[i] !== undefined && loose(child, old[i])) take(i, old[i]);
  for (const [child, i] of open()) take(i, old.find((id) => loose(child, id)));
  return result;
}

function replaceLayer(context: Context, op: LoosePatchOp): void {
  const { draft } = context;
  const node = nodeAt(context, op.nodeId);
  if (draft.frames[node.id]) fail(context, "invalid_target", "an artboard cannot be replaced. Replace the layers inside it");
  const [layer, ...more] = clean(context, op.node!);
  if (!layer || more.length > 0) fail(context, "invalid_op", "replace needs exactly one new layer");
  const layers = subtreeIds(draft.nodes, node.id).slice(1);
  const masters = layers.filter((id) => draft.nodes[id]!.component);
  const wanted = namedIn(context, layer);
  // New content around the layer itself: it goes on in there, with all it has.
  const isWrapped = layer.children.flatMap((child) => namedIn(context, child)).some(({ id }) => id === node.id);
  const instance = instanceRoot(live(draft), node.id);
  if (instance && (instance.id !== node.id || !isWrapped)) fail(context, "invalid_target", instance.id !== node.id ? "change the component, or detach the instance before changing its layers" : "an instance looks like its component. Change that, detach the instance, or delete it and insert something else");
  const replacing: Replacing = { inside: movable(draft, isWrapped ? [node.id, ...layers] : layers, wanted), wanted: new Set(wanted.map(({ id }) => id)), taken: new Set(), followed: new Set([node.id]) };
  context.replacing = replacing;
  const finish = () => {
    context.replacing = null;
    const leftover = context.leftover.splice(0).filter((id) => draft.nodes[id] && !replacing.taken.has(id));
    const gone = new Set(leftover.flatMap((id) => subtreeIds(draft.nodes, id)));
    const changed = new Map<string, number>();
    for (const { sourceId, overrides } of Object.values(draft.nodes)) if (sourceId && overrides?.length && gone.has(sourceId)) changed.set(sourceId, (changed.get(sourceId) ?? 0) + 1);
    for (const id of gone) {
      const { name, hidden, locked, linkToArtboardId } = draft.nodes[id]!;
      const own = replacing.followed.has(id) || draft.nodes[id]!.sourceId ? [] : [hidden ? "that it was hidden" : "", locked ? "its lock" : "", linkToArtboardId ? "its link" : ""];
      const lost = [...own, context.discussed.has(id) ? "the place of a comment" : "", changed.has(id) ? `changes in ${changed.get(id)} ${changed.get(id) === 1 ? "instance" : "instances"}` : ""].filter(Boolean);
      if (lost.length > 0) context.notes.push(`replace removed "${name}" (${id}) and with it ${lost.join(", ")}`);
    }
    for (const id of leftover) if (draft.nodes[id]) removeTree(draft, id);
    const lost = masters.filter((id) => !draft.nodes[id]);
    if (lost.length > 0) fail(context, "invalid_target", "this would remove a component. Keep it with <use-layer id=\"...\"/>, or delete it by itself", { components: lost.slice(0, 10) });
  };
  const meant = keptIn(context, layer) ?? "";
  const inner = replacing.inside.has(meant) ? draft.nodes[meant]! : undefined;
  const isInner = inner !== undefined && inner.tag === layer.tag && isOwn(inner);
  if (!layer.use && layer.id === undefined && layer.tag === node.tag && !isWrapped && !isInner) {
    replace(context, node.id, layer);
    follow(context, layer, node.id);
    finish();
    return;
  }
  // "Make all of them like this one" also meets the one itself.
  if (layer.use && !layer.use.set?.length && !layer.use.styles && !layer.use.name && search(context, layer.use.use, { fits: (item) => !!item.component })[0]!.id === node.id) {
    context.replacing = null;
    return;
  }
  if (node.component && !isWrapped) fail(context, "invalid_target", `a component keeps its outer <${node.tag}>. Replace what is inside it`);
  const parent = draft.nodes[node.parentId!]!;
  const at = parent.children.indexOf(node.id);
  // A layer from inside can take the place of the boxes around it.
  const kept = takeOver(context, layer, parent.id);
  const id = kept ?? claimId(context, layer.id, "n");
  if (kept === undefined) plant(context, layer.named || layer.use ? layer : { ...layer, name: node.name }, parent.id, id);
  else if (!layer.use) replace(context, kept, layer, false);
  setChildren(draft, parent.id, parent.children.map((child, i) => (i === at ? id : child)));
  // The place keeps its state and its link, whatever stands in it, unless the layer is still there. In an instance they are changes of its own.
  const own = draft.nodes[kept ?? ""];
  if (!replacing.taken.has(node.id)) context.edits.push({ root: id, set: [], own: { ...stateOf(node), ...(own ? stateOf(own) : {}) } });
  if (own?.linkToArtboardId && node.linkToArtboardId && own.linkToArtboardId !== node.linkToArtboardId) context.notes.push(`"${own.name}" (${own.id}) keeps its own link. The one of "${node.name}" (${node.id}) is gone`);
  follow(context, layer, id);
  context.leftover.push(node.id);
  finish();
  context.replaced = id;
  if (kept === undefined) context.created.push(id);
}

/** Lets go of local changes of an instance, or of one layer in it. The next propagation fills in what the component has. */
function resetOverrides(context: Context, op: LoosePatchOp, nodeId: string): void {
  const { nodes } = context.draft;
  const node = nodeAt(context, nodeId);
  if (!node.instanceOf && !node.sourceId) fail(context, "invalid_target", `"${node.name}" is not an instance and not a layer of one`);
  // A link and its transition are one change.
  const wanted = op.fields?.flatMap((field) => (field === "linkToArtboardId" || field === "transition" ? ["linkToArtboardId", "transition"] : field.startsWith("styles.") ? [`styles.${toKebab(field.slice(7))}`] : [field]));
  const isMeant = (field: string) => !wanted || wanted.some((name) => field === name || field.startsWith(`${name}.`));
  const ids = node.instanceOf ? subtreeIds(nodes, node.id) : [node.id];
  const own = ids.flatMap((id) => nodes[id]!.overrides ?? []);
  if (op.fields && !own.some(isMeant)) fail(context, "invalid_op", `"${node.name}" has no change of its own in ${op.fields.slice(0, 5).join(", ")}`, { changed: [...new Set(own)].slice(0, 20) });
  if (own.length === 0) context.notes.push(`"${node.name}" (${node.id}) has no change of its own`);
  for (const id of ids) {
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
  const others = Object.values(draft.frames).filter((frame) => !ids.includes(frame.id) && frame.pageId === boards[0]!.pageId);
  for (const id of ids) {
    const board = draft.frames[id]!;
    const under = others.find((other) => board.x < other.x + other.width && other.x < board.x + board.width && board.y < other.y + other.height && other.y < board.y + board.height);
    if (under) context.notes.push(`"${draft.nodes[id]!.name}" now lies on "${draft.nodes[under.id]!.name}" (${under.id})`);
  }
}

/** Operations that do the same on each layer, in whatever order. */
const SAME_CHANGE = new Set(["update", "update_style", "update_text", "update_attrs", "rename", "toggle", "set_link"]);
/** Layers of instances last. Between the two kinds all components have to be brought up to date, which takes long in a large document. */
const plainFirst = ({ nodes }: Draft, ids: readonly string[]) => {
  const isCopy = (id: string) => Boolean(nodes[id]?.sourceId || nodes[id]?.instanceOf);
  return [...ids.filter((id) => !isCopy(id)), ...ids.filter(isCopy)];
};

/** From the IDs of the source to those in the copy or instance at `root`. */
function originalsOf({ draft, copies }: Context, root: string): ReadonlyMap<string, string> {
  const copy = copies.find(({ ids }) => ids.values().next().value === root);
  return copy?.ids ?? new Map(subtreeIds(draft.nodes, root).flatMap((id) => {
    const { sourceId, instanceOf } = draft.nodes[id]!;
    return sourceId || (id === root && instanceOf) ? [[(sourceId ?? instanceOf)!, id] as const] : [];
  }));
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
  const ids = findTargets(context, op);
  if (ids.length > 1) context.reached += ids.length;
  if (context.reached > MAX_REACHED) fail(context, "invalid_op", `the lists and matches of one batch reach more than ${MAX_REACHED} layers. Send it in parts`);
  return ids;
}
function findTargets(context: Context, op: LoosePatchOp): string[] {
  if ([op.nodeId, op.nodeIds, op.find].filter((way) => way !== undefined).length > 1) fail(context, "invalid_op", "use one of nodeId, nodeIds and find");
  if (op.op === "insert" && op.find === undefined) {
    if (op.nodeIds !== undefined || op.all !== undefined) fail(context, "invalid_op", "insert puts a layer into one parent");
    return [];
  }
  if (op.op === "insert" && (op.all || op.parentId !== undefined || op.nodeId !== undefined)) fail(context, "invalid_op", "insert puts a layer into one parent: give parentId, or find for one layer");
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
  const fits = isText ? holdsText : op.op === "instantiate_component" ? (node: LayerNode) => !!node.component : undefined;
  const ids = search(context, op.find, { all: op.all === true, part: op.old !== undefined, ...(fits ? { fits } : {}) }).map((node) => node.id);
  const similar = op.all ? similarTo(context, op.find, ids.length) : 0;
  context.found.push({ op: context.index, ids, ...(similar > 0 ? { similar } : {}) });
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
      const autoNamed = node.text !== undefined && node.name === nameFromText(node.text);
      const text = takeText(op.text, context.dropped, `"${node.name}"`);
      draft.nodes[node.id] = { ...node, text, ...(autoNamed && text.trim() ? { name: nameFromText(text) } : {}) };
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
      if (op.locked === false) context.unlocked.add(node.id);
      draft.nodes[node.id] = { ...node, ...(nextHidden ? { hidden: true } : {}), ...(nextLocked ? { locked: true } : {}) };
      return;
    }
    case "move": {
      const node = nodeAt(context, op.nodeId);
      context.moved.add(node.id);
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

type PatchOptions = {
  /**
   * Makes the ID of a new layer. For a copy, `source` is the ID of its original, so that a batch that runs again can give it the same one.
   * `index` is the operation.
   */
  readonly newId?: (prefix: string, source: string | undefined, index: number) => string;
  /** The ID for a new layer for which the caller has chosen `wanted`, or null if that is not free. `isTaken` if a layer has it. */
  readonly ownId?: (wanted: string, index: number, isTaken: boolean) => string | null;
  readonly parseTailwindHtml?: TailwindHtmlParser;
  /** Lets `<use-layer>` in HTML stand for a layer of the document. Not for HTML that comes from somewhere else. */
  readonly references?: boolean;
};
/** The same pairs, but for the link that an operation has set on purpose. */
const withoutLink = (copies: ReadonlyMap<string, string>, { linkToArtboardId }: LayerNode) => new Map([...copies].filter(([id]) => id !== linkToArtboardId));
function newContext(doc: CanvasDoc, options: PatchOptions = {}): Context {
  const context: Context = {
    draft: { doc, nodes: { ...doc.nodes }, frames: { ...doc.frames }, pages: [...doc.pages] },
    dropped: [], created: [], newId: (prefix, source) => options.newId?.(prefix, source, context.index) ?? createId(prefix), ownId: options.ownId ?? ((wanted, _index, isTaken) => (isTaken ? null : wanted)), ...(options.parseTailwindHtml ? { parseTailwindHtml: options.parseTailwindHtml } : {}), index: 0, copiesByParent: new Map(),
    names: new Map(), before: doc, scopes: new Map(), notes: [], references: options.references === true, found: [], copies: [], instances: [], sources: new Map(), edits: [], linked: new Set(), claimed: new Map(), leftover: [], replacing: null, replaced: undefined, discussed: new Set(Object.values(doc.comments).map((comment) => comment.nodeId)), present: new Map(), moved: new Set(), unlocked: new Set(), reached: 0, hasNew: false, copied: 0, referred: 0, changes: 0,
  };
  return context;
}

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
    if (pending && stale && (node?.instanceOf || node?.sourceId || op.op === "delete" || op.op === "duplicate")) {
      settleLinks();
      node = draft.nodes[op.nodeId!];
    }
    const frame = node && draft.frames[node.id];
    if (node?.sourceId && (op.op === "move" || op.op === "delete" || op.op === "duplicate")) {
      fail(context, "invalid_target", "detach the instance before changing its layers");
    }
    stale ||= op.op === "instantiate_component" || touchesMaster([op.nodeId, op.parentId]) || (op.op === "duplicate" && isId(op.nodeId) && draft.nodes[op.nodeId] !== undefined && containsComponent(live(draft), op.nodeId));
    applyOp(context, step);
    if (op.op === "replace" || (!node?.instanceOf && !node?.sourceId)) pending = true;
    else if (op.op !== "detach_instance" && draft.nodes[node.id]) {
      draft.nodes[node.id] = localEdit(node, draft.nodes[node.id]!, frame, draft.frames[node.id]);
    }
  };
  /** Puts a list at `index`, counted without its layers, and keeps its order. */
  const moveTogether = (op: LoosePatchOp, ids: readonly string[]) => {
    const list = () => pageAt(draft, op.parentId)?.frameIds ?? draft.nodes[op.parentId ?? ""]?.children ?? [];
    let before = list().filter((id) => !ids.includes(id))[Math.max(0, op.index!) - 1] ?? (op.index! > 0 ? list().filter((id) => !ids.includes(id)).at(-1) : undefined);
    for (const nodeId of ids) {
      const index = before === undefined ? 0 : list().filter((id) => id !== nodeId).indexOf(before) + 1;
      run({ op: "move", nodeId, parentId: op.parentId!, index });
      before = nodeId;
    }
  };
  const plain = ops as readonly LoosePatchOp[];
  plain.forEach((given, index) => {
    context.index = index;
    if (!given || typeof given !== "object") fail(context, "invalid_op", "not an object");
    // The layers of an instance exist only after they were copied from its master, and a name can mean one of them.
    if (stale && (given.find !== undefined || (given.node && mayUse(given.node)))) settleLinks();
    context.present.clear();
    context.replaced = undefined;
    const asked = {
      ...given, ...(typeof given.parentId === "string" ? { parentId: real(context, given.parentId) as string } : {}),
      ...(typeof given.linkToArtboardId === "string" ? { linkToArtboardId: real(context, given.linkToArtboardId) as string } : {}),
    };
    const madeBefore = context.created.length;
    const targets = targetsOf(context, asked);
    // For insert, find names the parent.
    const op = asked.op === "insert" && asked.find !== undefined ? { ...asked, parentId: targets[0]! } : asked;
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
    } else if (op.op === "move" && targets.length > 1 && op.index !== undefined) {
      moveTogether(op as LoosePatchOp & { readonly op: "move" }, targets);
    } else {
      const order = op.op === "insert" ? [undefined] : op.op === "replace" && targets.length > 1 ? topMost(live(draft), targets) : SAME_CHANGE.has(op.op) ? plainFirst(draft, targets) : targets;
      // All texts are read first. A change of a component reaches its instances before their turn comes.
      const steps = order.map((nodeId) => ({ ...op, nodeId, ...(op.old !== undefined ? { text: textOf(context, nodeId!, op) } : {}) }));
      for (const next of steps) {
        const { nodeId } = next;
        if (op.op === "update") updates(next, nodeId!).forEach(run);
        // A layer inside another one of the list is gone with it.
        else if (!(targets.length > 1 && !draft.nodes[nodeId!])) run(next as Parameters<typeof applyOp>[1]);
      }
    }
    const made = context.created[madeBefore];
    // Duplicates and instances take their own name, text, styles and attributes along.
    if (made && (op.op === "duplicate" || op.op === "instantiate_component")) {
      const changes = context.created.slice(madeBefore).flatMap((id) => updates(op, id));
      if (changes.length > 0) settleLinks();
      changes.forEach(run);
    }
    context.sources.clear();
    if (context.edits.length > 0) settleLinks();
    while (context.edits.length > 0) {
      const { root, own, set } = context.edits.shift()!;
      updates({ op: "update", ...own }, root).forEach(run);
      const [inside, originals] = set.length > 0 ? [layersIn(live(draft), [root]), originalsOf(context, root)] : [[], null];
      for (const edit of set) {
        const original = typeof edit.find === "string" ? edit.find : edit.find.id;
        const copy = original === undefined ? undefined : originals!.get(idFor(context, original));
        const [target] = search(context, copy === undefined ? edit.find : { id: copy }, { inside, ...(edit.text !== undefined ? { fits: holdsText } : {}) });
        updates({ op: "update", ...(edit.text !== undefined ? { text: edit.text } : {}), ...(edit.styles ? { styles: edit.styles } : {}), ...(edit.hidden !== undefined ? { hidden: edit.hidden } : {}) }, target!.id).forEach(run);
      }
    }
    if (op.as !== undefined) {
      if (typeof op.as !== "string" || !/^[\w-]{1,40}$/.test(op.as)) fail(context, "invalid_op", "as takes letters, digits, - and _");
      const meant = made ?? context.replaced ?? targets[0];
      if (meant && draft.nodes[meant]) {
        // The layers of an instance are there only after they came from the component.
        if (draft.nodes[meant]!.instanceOf) settleLinks();
        context.names.set(op.as, { id: meant, layers: layersIn(live(draft), [meant]), originals: originalsOf(context, meant) });
      }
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
    ...(context.notes.length > 0 ? { notes: context.notes } : {}),
    ...(copies.length > 0 ? { copies } : {}),
    ...(context.claimed.size > 0 ? { ids: context.claimed } : {}),
    ...(context.moved.size > 0 ? { moved: [...context.moved] } : {}),
    ...(context.unlocked.size > 0 ? { unlocked: [...context.unlocked] } : {}),
    changed,
    frames,
  };
}

