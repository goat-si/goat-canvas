import { createDoc } from "./pages.ts";
import { isId } from "./ids.ts";
import { mergeRecord, sanitizeStyles } from "./css.ts";
import { repairTree } from "./history.ts";
import { MAX_FRAME, MAX_LAYERS, MIN_FRAME } from "./patch.ts";
import { cleanName, cleanText, isAllowedTag, isContainerTag, isSvgTag, isVoidTag, sanitizeAttrs } from "./sanitizer.ts";
import { rootIdOf, sameNode, shallowEqual, subtreeIds } from "./tree.ts";
import type { ArtboardFrame, CanvasComment, CanvasDoc, CanvasPage, LayerNode } from "./types.ts";

export const INDEX_KEY = "canvas/index";
export const FRAME_PREFIX = "canvas/frame/";
export const COMMENT_PREFIX = "canvas/comment/";
export const CONFLICT_PREFIX = "conflict/";

export interface FrameRecord {
  readonly frame: ArtboardFrame;
  readonly nodes: Readonly<Record<string, LayerNode>>;
}
export interface IndexRecord {
  readonly name: string;
  readonly pages: readonly CanvasPage[];
  /** Artboards whose keys are being deleted. Listed first, so that a half-finished delete is completed on load. */
  readonly deletedFrames: readonly string[];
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
export const serializeIndex = (index: IndexRecord) => JSON.stringify({ v: 1, ...index });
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

/** Reads a stored artboard. Stored text is as untrusted as pasted text, so each layer passes the sanitizer again. */
export function parseFrame(text: string, dropped: string[] = []): FrameRecord | null {
  const raw = parse(text);
  if (!raw || !isObject(raw.frame) || !isId(raw.frame.id) || !isId(raw.frame.pageId) || !Array.isArray(raw.nodes)) return null;
  // Two artboards that merge can pass the limit of the patch engine a little. Cutting the list would lose layers.
  if (raw.nodes.length > MAX_LAYERS * 4) return null;
  const id = raw.frame.id;
  const nodes: Record<string, LayerNode> = {};
  for (const item of raw.nodes) {
    if (!isObject(item) || !isId(item.id) || nodes[item.id] || typeof item.tag !== "string" || !isAllowedTag(item.tag)) {
      dropped.push("stored layer: not readable");
      continue;
    }
    const isRoot = item.id === id;
    if (isRoot ? !isContainerTag(item.tag) : !isId(item.parentId)) continue;
    const name = cleanName(typeof item.name === "string" ? item.name : "") || item.tag;
    nodes[item.id] = {
      id: item.id, tag: item.tag, name, parentId: isRoot ? null : (item.parentId as string),
      children: Array.isArray(item.children) ? item.children.filter(isId) : [],
      styles: mergeRecord({}, sanitizeStyles(item.styles as never, dropped, `"${name}"`)),
      attrs: mergeRecord({}, sanitizeAttrs(item.tag, item.attrs as never, dropped, `"${name}"`)),
      ...(typeof item.text === "string" && !isVoidTag(item.tag) ? { text: cleanText(item.text) } : {}),
      ...(item.hidden === true ? { hidden: true } : {}),
      ...(item.locked === true ? { locked: true } : {}),
      ...(typeof item.moves === "number" && item.moves > 0 ? { moves: Math.trunc(number(item.moves, 0)) } : {}),
    };
  }
  if (!nodes[id]) return null;
  for (const node of Object.values(nodes)) {
    const parent = node.parentId ? nodes[node.parentId] : null;
    if (parent && !isContainerTag(parent.tag) && !isSvgTag(parent.tag)) {
      dropped.push(`stored layer "${node.name}": "${parent.name}" cannot hold it`);
      delete nodes[node.id];
    }
  }
  const frame: ArtboardFrame = {
    id, pageId: raw.frame.pageId, x: number(raw.frame.x, 0), y: number(raw.frame.y, 0), width: size(raw.frame.width, 1440),
    height: size(raw.frame.height, 900), rev: Math.max(0, Math.trunc(number(raw.frame.rev, 0))),
  };
  const whole = repairTree({ ...createDoc(), pages: [{ id: frame.pageId, name: "", frameIds: [id] }], frames: { [id]: frame }, nodes });
  return whole.frames[id] ? { frame, nodes: whole.nodes } : null;
}

export function parseIndex(text: string): IndexRecord | null {
  const raw = parse(text);
  if (!raw || !Array.isArray(raw.pages)) return null;
  const pages = raw.pages.filter((page): page is Raw => isObject(page) && isId(page.id)).map((page) => ({
    id: page.id as string, name: cleanName(typeof page.name === "string" ? page.name : "") || "Page", frameIds: Array.isArray(page.frameIds) ? page.frameIds.filter(isId) : [],
  }));
  if (pages.length === 0) return null;
  return { name: cleanName(typeof raw.name === "string" ? raw.name : "") || "Untitled", pages, deletedFrames: Array.isArray(raw.deletedFrames) ? raw.deletedFrames.filter(isId) : [] };
}

/** The last moment a JavaScript date can show. */
const LAST_DATE = 8.64e15;

export function parseComment(text: string): CanvasComment | null {
  const raw = parse(text)?.comment;
  if (!isObject(raw) || !isId(raw.id) || !isId(raw.pageId) || !Array.isArray(raw.messages)) return null;
  const messages = raw.messages.filter((item): item is Raw => isObject(item) && isId(item.id) && typeof item.body === "string").slice(0, 500).map((item) => ({
    id: item.id as string, author: cleanName(typeof item.author === "string" ? item.author : "") || "Unknown", body: cleanText(item.body as string).slice(0, 4000), at: Math.min(LAST_DATE, Math.max(0, number(item.at, 0))),
  }));
  if (messages.length === 0) return null;
  return {
    id: raw.id, pageId: raw.pageId, ...(isId(raw.frameId) ? { frameId: raw.frameId } : {}), ...(isId(raw.nodeId) ? { nodeId: raw.nodeId } : {}),
    u: number(raw.u, 0.5), v: number(raw.v, 0.5), x: number(raw.x, 0), y: number(raw.y, 0), resolved: raw.resolved === true, messages,
  };
}

/**
 * Puts another writer's version of an artboard into the document. Unchanged layers keep their object. When the content
 * differs, `rev` ends above both versions, so a number an agent read before can never match other content.
 * With `keepExtra`, layers of the artboard that the record does not know stay.
 */
export function adoptFrame(doc: CanvasDoc, record: FrameRecord, keepExtra = false): { doc: CanvasDoc; changed: string[] } {
  const { frame } = record;
  const mine = new Set(doc.frames[frame.id] ? subtreeIds(doc.nodes, frame.id) : []);
  const nodes: Record<string, LayerNode> = { ...doc.nodes };
  const incoming: Record<string, LayerNode> = {};
  const changed: string[] = [];
  let strays = false;
  for (const [id, node] of Object.entries(record.nodes)) {
    const elsewhere = nodes[id] && !mine.has(id) ? rootIdOf(doc, id) : null;
    if (elsewhere) {
      const there = nodes[id]!.moves ?? 0;
      const here = node.moves ?? 0;
      strays = true;
      if (id !== frame.id && (there > here || (there === here && elsewhere < frame.id))) continue;
    }
    const old = nodes[id];
    incoming[id] = old && sameNode(old, node) ? old : node;
    if (incoming[id] !== old) changed.push(id);
  }
  let removed = false;
  for (const id of mine) {
    if (record.nodes[id]) continue;
    if (keepExtra) strays = true;
    else {
      delete nodes[id];
      removed = true;
    }
  }
  Object.assign(nodes, incoming);
  const local = doc.frames[frame.id];
  const samePlace = local && shallowEqual({ ...local, rev: 0 }, { ...frame, rev: 0 });
  if (local && samePlace && changed.length === 0 && !removed) {
    return { doc: local.rev >= frame.rev ? doc : { ...doc, frames: { ...doc.frames, [frame.id]: frame } }, changed: [] };
  }
  const rev = local ? Math.max(local.rev, frame.rev) + 1 : frame.rev;
  const pages = doc.pages.map((page) => {
    const has = page.frameIds.includes(frame.id);
    if (page.id === frame.pageId) return has ? page : { ...page, frameIds: [...page.frameIds, frame.id] };
    return has ? { ...page, frameIds: page.frameIds.filter((id) => id !== frame.id) } : page;
  });
  if (strays) reattach(nodes, [...Object.keys(doc.frames), frame.id], frame.id);
  const next = { ...doc, nodes, frames: { ...doc.frames, [frame.id]: { ...frame, rev } }, pages: pages.every((page, i) => page === doc.pages[i]) ? doc.pages : pages };
  const needsRepair = strays || !doc.pages.some((page) => page.id === frame.pageId);
  return { doc: needsRepair ? countCarried(doc, repairTree(next), record) : next, changed: changed.length > 0 || removed ? (changed.length > 0 ? changed : [frame.id]) : [frame.id] };
}

/**
 * Two people can put two boxes into each other, each the other way round. Merged, the two hold one another and hang from no
 * artboard. One of them goes to the top of `frameId`, so that neither is lost.
 */
function reattach(nodes: Record<string, LayerNode>, roots: readonly string[], frameId: string): void {
  const placed = new Map<string, boolean>();
  for (const root of roots) placed.set(root, true);
  for (const start of Object.keys(nodes).sort()) {
    const chain: string[] = [];
    let id = start;
    while (!placed.has(id) && nodes[id] && !chain.includes(id)) {
      chain.push(id);
      id = nodes[id]!.parentId ?? "";
    }
    if (!placed.has(id)) {
      const loose = nodes[id] ? id : chain.at(-1)!;
      nodes[loose] = { ...nodes[loose]!, parentId: frameId };
    }
    for (const item of chain) placed.set(item, true);
  }
}

/** A layer that followed its parent into another artboard has moved too, although no record says so yet. */
function countCarried(before: CanvasDoc, after: CanvasDoc, record: FrameRecord): CanvasDoc {
  const nodes: Record<string, LayerNode> = { ...after.nodes };
  let carried = false;
  for (const id in after.nodes) {
    const from = before.nodes[id] ? rootIdOf(before, id) : record.nodes[id] ? record.frame.id : null;
    const to = rootIdOf(after, id);
    if (!from || from === to || (record.nodes[id] && to === record.frame.id)) continue;
    nodes[id] = { ...nodes[id]!, moves: Math.max(before.nodes[id]?.moves ?? 0, record.nodes[id]?.moves ?? 0) + 1 };
    carried = true;
  }
  return carried ? { ...after, nodes } : after;
}

export function dropFrame(doc: CanvasDoc, frameId: string): CanvasDoc {
  if (!doc.frames[frameId]) return doc;
  const { [frameId]: _frame, ...frames } = doc.frames;
  return repairTree({ ...doc, frames });
}
