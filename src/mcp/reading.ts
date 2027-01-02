import { exportBriefHtml } from "../core/codegen.ts";
import { pathOf } from "../core/find.ts";
import { outline } from "../core/outline.ts";
import { rootIdOf } from "../core/tree.ts";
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
  if (shown === total) return { ...head, format: "outline", outline: text, shown, total, hint: args.styles ? "Everything: format tree" : "With styles: styles true. Everything: format tree" };
  const hint = nextCursor ? "More lines follow: pass nextCursor as cursor" : "+N means N layers inside that are not shown. Read one of them by its ID, or find a layer by name or text";
  return { ...head, format: "outline", outline: text, shown, total, truncated: true, ...(nextCursor ? { nextCursor } : {}), hint };
}

export function readBrief(doc: CanvasDoc, head: Answer, id: string, maxChars: number | undefined): Answer {
  let html: string;
  try {
    html = exportBriefHtml(doc, id);
  } catch (error) {
    throw new ToolError("not_html", `${error instanceof Error ? error.message : "This cannot be written as HTML"}. Edit its layers one by one`, { id });
  }
  const limit = maxChars ?? DEFAULT_CHARS;
  if (html.length > limit) {
    throw new ToolError("too_large", `The brief HTML has ${html.length} characters, more than ${limit}. Read a layer inside it, or pass a larger maxChars`, { chars: html.length, hint: "format outline shows what is inside." });
  }
  return { ...head, format: "brief", html };
}

const number = (value: number) => Math.round(value * 100) / 100;

/** What the pages of a document may take of an answer that is about something else. */
const PAGES_CHARS = 1500;
export function listPages(doc: CanvasDoc, openPageId: string, full = false): Answer {
  const pages = doc.pages.map(({ id, name, frameIds }) => ({ id, name, frames: frameIds.length, open: id === openPageId }));
  // The open page first, so that it is there whatever the number of pages.
  const order = [...pages.filter((page) => page.open), ...pages.filter((page) => !page.open)];
  // A list that is not whole never stands under `pages`, as with the artboards.
  return full || sizeOf(pages) <= PAGES_CHARS ? { pages } : asManyAsFit(order, (shown) => ({
    pageLines: shown.map((page) => `${page.id} (${page.frames})${page.open ? " open" : ""} ${clip(page.name, 40)}`).join("\n"), pagesTotal: pages.length,
    truncated: true, hint: "pageLines is ID, number of artboards and name. list_frames with full: true gives pages as a list",
  }), PAGES_CHARS);
}

export function readSelection(doc: CanvasDoc, head: Answer, ids: readonly string[], full: boolean): Answer {
  const rows = ids.map((id) => {
    const node = doc.nodes[id]!;
    const frameId = rootIdOf(doc, id)!;
    return { id, kind: id === frameId ? "frame" : "layer", name: node.name, tag: node.tag, ...(node.text ? { text: node.text } : {}), frameId, frameName: doc.nodes[frameId]!.name, rev: doc.frames[frameId]!.rev };
  });
  const whole = () => ({ ...head, selection: rows });
  if (full) return whole();
  const total = rows.length;
  return firstThatFits([whole,
    () => ({ ...head, selection: rows.map(({ text, ...row }) => ({ ...row, name: clip(row.name, 60), frameName: clip(row.frameName, 40), ...(text ? { text: clip(text, 80) } : {}) })), total, truncated: true, hint: "Names and texts are cut. full: true gives everything" }),
    () => asManyAsFit(rows, (shown) => ({
      ...head, lines: shown.map((row) => `${row.id} ${row.tag} in ${row.frameId} ${clip(row.name, 40)}`).join("\n"), total, truncated: true, hint: `${shown.length < total ? "Not all of them. " : ""}full: true gives them as selection`,
    })),
  ]);
}

export function listFrames(doc: CanvasDoc, head: Answer, ids: readonly string[], manyPages: boolean, describe: (id: string) => Answer, cursor: string | undefined, full: boolean): Answer {
  const start = cursor === undefined ? 0 : ids.indexOf(cursor);
  if (start < 0) throw new ToolError("not_found", "The cursor is out of date. List the artboards again without it", { cursor });
  const rest = ids.slice(start);
  if (full) return { ...head, frames: rest.map(describe) };
  const hints = (own: string) => [own, head.hint].filter(Boolean).join(". ");
  const short = (id: string): Answer => {
    const { x, y, width, height, rev } = doc.frames[id]!;
    return { id, name: clip(doc.nodes[id]!.name, 60), ...(manyPages ? { pageId: doc.frames[id]!.pageId } : {}), x: number(x), y: number(y), width, height, rev };
  };
  const line = (id: string) => `${id} ${doc.frames[id]!.width}x${doc.frames[id]!.height}@${number(doc.frames[id]!.x)},${number(doc.frames[id]!.y)} rev ${doc.frames[id]!.rev}${manyPages ? ` on ${doc.frames[id]!.pageId}` : ""} ${clip(doc.nodes[id]!.name, 60)}`;
  const total = ids.length;
  // A list that is not whole never stands under `frames`, so that code which goes through it fails instead of missing some.
  const whole = cursor !== undefined ? [] : [
    () => ({ ...head, frames: rest.map(describe) }),
    () => ({ ...head, frames: rest.map(short), total, truncated: true, hint: hints("Short rows, without the number of layers, hidden and locked. full: true gives everything") }),
  ];
  return firstThatFits([...whole,
    () => asManyAsFit(rest, (shown) => ({
      ...head, lines: shown.map(line).join("\n"), total,
      ...(shown.length < rest.length ? { truncated: true, nextCursor: rest[shown.length], hint: hints("More artboards follow: pass nextCursor as cursor, or full: true for all of them as frames") } : { hint: hints("full: true gives them as frames") }),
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
      layers: shown.map(short), truncated: true, frames: counts().length,
      hint: `Short rows${shown.length < found.length ? ", and not all" : ""}. Narrow it with frameId, tag or more words, or pass limit for whole rows`,
    })),
  ]);
}
