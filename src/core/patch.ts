import { nextFrameRevision } from "./frameRevision.ts";
import { mergeRecord, parsePx, sanitizeStyles } from "./css.ts";
import { containsComponent, detachInstance, insideMaster, instanceRoot, isTransition, localEdit, MAX_LAYERS, reconcileComponents, remapLinks } from "./components.ts";
import { createId, isId } from "./ids.ts";
import { type CleanNode, cleanName, isContainerTag, isVoidTag, nameOfText, sanitizeAttrs, sanitizeInput, takeText } from "./sanitizer.ts";
import { changedNodes, isInside, rootIdOf, shallowEqual, subtreeIds } from "./tree.ts";
import { createAuthor, noteEdits } from "./versions.ts";
import type { ArtboardFrame, CanvasDoc, CanvasPage, LayerNode, LayerPatchOp, LayerTreeInput, PatchResult, StyleInput } from "./types.ts";

export type PatchErrorCode = "invalid_op" | "not_found" | "invalid_target" | "id_in_use";

export class PatchError extends Error {
  readonly code: PatchErrorCode;
  readonly index: number;
  constructor(code: PatchErrorCode, index: number, message: string) {
    super(`op ${index}: ${message}`);
    this.name = "PatchError";
    this.code = code;
    this.index = index;
  }
}

export const MIN_FRAME = 8;
export const MAX_FRAME = 20_000;
export { MAX_LAYERS };
export const DEFAULT_FRAME = { width: 1440, height: 900 };
const FRAME_GAP = 80;
const FRAME_ONLY = new Set(["position", "right", "bottom", "margin-top", "margin-right", "margin-bottom", "margin-left", "transform", "float"]);

type TailwindHtmlParser = (html: string, options: { readonly tokens?: CanvasDoc["tokens"]; readonly width?: number }) => { readonly nodes: readonly LayerTreeInput[]; readonly dropped: readonly string[] };

type Draft = { doc: CanvasDoc; nodes: Record<string, LayerNode>; frames: Record<string, ArtboardFrame>; pages: CanvasPage[] };
interface Context {
  readonly draft: Draft;
  readonly dropped: string[];
  readonly created: string[];
  /** `of` names the layer that the new one is a copy of. */
  readonly newId: (prefix: string, of?: string) => string;
  readonly parseTailwindHtml?: TailwindHtmlParser;
  readonly copiesByParent: Map<string, Map<string, string>>;
  index: number;
}

const live = (draft: Draft): CanvasDoc => ({ ...draft.doc, nodes: draft.nodes, frames: draft.frames, pages: draft.pages });

function fail(context: Context, code: PatchErrorCode, message: string): never {
  throw new PatchError(code, context.index, message);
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

function insert(context: Context, op: Extract<LayerPatchOp, { op: "insert" }>): void {
  const { draft } = context;

  const target = pageAt(draft, op.parentId);
  const parent = target ? null : containerAt(context, op.parentId);
  const ext = op as Extract<LayerPatchOp, { op: "insert" }> & { readonly parseTailwind?: boolean; readonly viewportWidth?: number };
  let clean: CleanNode[];
  if (ext.parseTailwind && "html" in op.node && context.parseTailwindHtml) {
    const parentFrameId = parent ? rootIdOf(live(draft), parent.id) : null;
    const width = typeof ext.viewportWidth === "number" && Number.isFinite(ext.viewportWidth)
      ? ext.viewportWidth
      : parentFrameId ? draft.frames[parentFrameId]?.width : undefined;
    const imported = context.parseTailwindHtml(op.node.html, { tokens: draft.doc.tokens, width });
    context.dropped.push(...imported.dropped);
    // Nodes returned by importHtml have already been sanitized; avoid duplicating dropped reports.
    clean = imported.nodes.flatMap((item) => sanitizeInput(item, []));
  } else {
    clean = sanitizeInput(op.node, context.dropped);
  }
  if (clean.length === 0) fail(context, "invalid_op", "nothing is left of the inserted layer after removing disallowed content");
  clean.forEach((node, offset) => {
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

function applyOp(context: Context, op: LayerPatchOp): void {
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
      return;
    }
    case "insert": return insert(context, op);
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
      const autoNamed = node.text !== undefined && node.name === nameOfText(node.text);
      const text = takeText(op.text, context.dropped, `"${node.name}"`);
      draft.nodes[node.id] = { ...node, text, ...(autoNamed && text.trim() ? { name: nameOfText(text) } : {}) };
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
export function framesTouchedBy(doc: CanvasDoc, ops: readonly LayerPatchOp[]): string[] {
  const roots = new Set<string>();
  for (const op of ops) {
    for (const id of ["nodeId" in op ? op.nodeId : null, "parentId" in op ? op.parentId : null]) {
      const root = isId(id) && doc.nodes[id] ? rootIdOf(doc, id) : null;
      if (root) roots.add(root);
    }
  }
  return [...roots];
}

/**
 * Applies a batch as one step. A bad op throws PatchError and leaves `doc` as it was. Disallowed content never throws:
 * it is removed and listed in `dropped`.
 */
export function applyLayerPatches(
  doc: CanvasDoc,
  ops: readonly LayerPatchOp[],
  options: { readonly newId?: (prefix: string, index: number, of?: string) => string; readonly parseTailwindHtml?: TailwindHtmlParser } = {},
): PatchResult {
  if (!Array.isArray(ops)) throw new PatchError("invalid_op", 0, "ops is not a list");
  const context: Context = {
    draft: { doc, nodes: { ...doc.nodes }, frames: { ...doc.frames }, pages: [...doc.pages] },
    dropped: [], created: [], newId: (prefix, of) => options.newId?.(prefix, context.index, of) ?? createId(prefix), parseTailwindHtml: options.parseTailwindHtml, index: 0, copiesByParent: new Map(),
  };
  let pending = false;
  ops.forEach((op, index) => {
    context.index = index;
    if (!op || typeof op !== "object") fail(context, "invalid_op", "not an object");
    const { draft } = context;
    let node = isId(op.nodeId) ? draft.nodes[op.nodeId] : undefined;
    // A later op may edit or unlink the result of an earlier master edit.
    if (pending && (node?.instanceOf || node?.sourceId || op.op === "delete" || op.op === "duplicate")) {
      propagate(context, true);
      pending = false;
      node = draft.nodes[op.nodeId];
    }
    const frame = node && draft.frames[node.id];
    if (node?.sourceId && (op.op === "move" || op.op === "delete" || op.op === "duplicate")) {
      fail(context, "invalid_target", "detach the instance before changing its layers");
    }
    applyOp(context, op);
    if (!node?.instanceOf && !node?.sourceId) pending = true;
    else if (op.op !== "detach_instance" && draft.nodes[node.id]) {
      draft.nodes[node.id] = localEdit(node, draft.nodes[node.id]!, frame, draft.frames[node.id]);
    }
  });
  // Siblings, including the frames of a page, may point to copies made later in the same batch.
  for (const copies of context.copiesByParent.values()) for (const id of copies.values()) {
    const node = context.draft.nodes[id];
    if (node) context.draft.nodes[id] = remapLinks(node, copies);
  }
  propagate(context);
  const { doc: next, changed, frames } = settle(doc, live(context.draft));
  for (const id of frames) {
    const count = subtreeIds(next.nodes, id).length;
    // A merge or an older document can be over the limit. It can still be edited and emptied, only not filled.
    if (count > MAX_LAYERS && count > subtreeIds(doc.nodes, id).length) throw new PatchError("invalid_target", ops.length - 1, `"${next.nodes[id]!.name}" would hold more than ${MAX_LAYERS} layers`);
  }
  const pagesChanged = context.draft.pages.some((page, i) => page !== doc.pages[i]);
  const nothing = changed.length === 0 && frames.length === 0 && !pagesChanged && next.nodes === doc.nodes && next.frames === doc.frames;
  return {
    doc: nothing ? doc : { ...next, pages: pagesChanged ? context.draft.pages : doc.pages },
    dropped: context.dropped,
    created: context.created.filter((id) => next.nodes[id]),
    changed,
    frames,
  };
}

