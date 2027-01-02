import { exportBriefHtml } from "../core/codegen.ts";
import { pathOf } from "../core/find.ts";
import { outline } from "../core/outline.ts";
import type { CanvasDoc, LayerNode } from "../core/types.ts";
import { asManyAsFit, DEFAULT_CHARS, firstThatFits, sizeOf } from "./budget.ts";
import { ToolError } from "./engine.ts";

type Answer = Record<string, unknown>;
const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit).toWellFormed()}…` : text);

export interface OutlineArgs {
  readonly depth?: number;
  readonly styles?: boolean;
  readonly drawings?: boolean;
  readonly cursor?: string;
  readonly maxChars?: number;
}

/** One line a layer. `head` is what the answer says about the artboard. */
export function readOutline(doc: CanvasDoc, head: Answer, roots: readonly string[], args: OutlineArgs): Answer {
  const { maxChars = DEFAULT_CHARS, ...options } = args;
  // The hint and the names of the fields take their part of the answer too.
  const room = Math.max(200, maxChars - sizeOf(head) - 260);
  const { text, shown, total, nextCursor } = outline(doc, roots, { ...options, maxChars: room });
  if (args.cursor !== undefined && shown === 0) throw new ToolError("not_found", "The cursor is out of date. Read again without it", { cursor: args.cursor });
  const hint = nextCursor ? "More lines follow: pass nextCursor as cursor" : "+N means N layers inside that are not shown. Read one of them by its ID, or find a layer by name or text";
  return { ...head, format: "outline", outline: text, shown, total, ...(shown < total ? { truncated: true, ...(nextCursor ? { nextCursor } : {}), hint } : {}) };
}

export function readBrief(doc: CanvasDoc, head: Answer, id: string, maxChars: number | undefined): Answer {
  const html = exportBriefHtml(doc, id);
  const limit = maxChars ?? DEFAULT_CHARS;
  if (html.length > limit) {
    throw new ToolError("too_large", `The brief HTML has ${html.length} characters, more than ${limit}. Read a layer inside it, or pass a larger maxChars`, { chars: html.length, hint: "format outline shows what is inside." });
  }
  return { ...head, format: "brief", html };
}

const number = (value: number) => Math.round(value * 100) / 100;

export function listFrames(doc: CanvasDoc, head: Answer, ids: readonly string[], describe: (id: string) => Answer, cursor: string | undefined): Answer {
  const start = cursor === undefined ? 0 : ids.indexOf(cursor);
  if (start < 0) throw new ToolError("not_found", "The cursor is out of date. List the artboards again without it", { cursor });
  const rest = ids.slice(start);
  const short = (id: string): Answer => {
    const { x, y, width, height, rev } = doc.frames[id]!;
    return { id, name: clip(doc.nodes[id]!.name, 60), x: number(x), y: number(y), width, height, rev };
  };
  return firstThatFits([
    () => ({ ...head, frames: rest.map(describe) }),
    () => ({ ...head, frames: rest.map(short) }),
    () => asManyAsFit(rest, (shown) => ({
      ...head, frames: shown.map(short), total: ids.length,
      ...(shown.length < rest.length ? { truncated: true, nextCursor: rest[shown.length], hint: "More artboards follow: pass nextCursor as cursor" } : {}),
    })),
  ]);
}

interface Hit {
  readonly frame: string;
  readonly node: LayerNode;
}

/** The part of a text around the searched words. */
function around(text: string, needle: string, limit = 80): string {
  const at = needle ? text.toLowerCase().indexOf(needle) : 0;
  const start = at > limit / 2 ? Math.max(0, at - 20) : 0;
  return `${start > 0 ? "…" : ""}${clip(text.slice(start).toWellFormed(), limit)}`;
}

export function foundLayers(doc: CanvasDoc, found: readonly Hit[], needle: string, limit: number | undefined): Answer {
  const byFrame: Record<string, { frameId: string; frameName: string; rev: number; count: number }> = {};
  for (const { frame } of found) {
    byFrame[frame] ??= { frameId: frame, frameName: doc.nodes[frame]!.name, rev: doc.frames[frame]!.rev, count: 0 };
    byFrame[frame]!.count += 1;
  }
  const full = ({ frame, node }: Hit) => ({
    id: node.id, name: node.name, tag: node.tag, ...(node.text ? { text: node.text } : {}), frameId: frame, rev: doc.frames[frame]!.rev, path: pathOf(doc, node.id),
  });
  // Whoever names a number of layers gets that many, as they are.
  if (limit !== undefined) return { total: found.length, byFrame, layers: found.slice(0, limit).map(full) };
  const first = found.slice(0, 50);
  // The name and the path say the same for every layer of a list, so each of them is left out where the text or the frame has it.
  const short = ({ frame, node }: Hit) => ({
    id: node.id, tag: node.tag, ...(node.text?.trim().startsWith(node.name) ? {} : { name: clip(node.name, 60) }), ...(node.text ? { text: around(node.text, needle) } : {}), frameId: frame,
  });
  const counts = () => Object.values(byFrame).sort((a, b) => b.count - a.count);
  return firstThatFits([
    () => ({ total: found.length, byFrame, layers: first.map(full) }),
    () => asManyAsFit(found.slice(0, 200), (shown) => ({
      total: found.length,
      byFrame: Object.fromEntries(counts().slice(0, 12).map((frame) => [frame.frameId, { ...frame, frameName: clip(frame.frameName, 40) }])),
      layers: shown.map(short),
      ...(shown.length < found.length || counts().length > 12 ? { truncated: true, frames: counts().length, hint: "Narrow it with frameId, tag or more words, or pass limit" } : {}),
    })),
  ]);
}

/** Long lists in answers to changes say how long they are. The first names are enough to go on. */
export const capped = (name: string, items: readonly string[], limit = 20): Answer => (items.length > limit ? { [name]: items.slice(0, 5), [`${name}Total`]: items.length } : { [name]: items });
