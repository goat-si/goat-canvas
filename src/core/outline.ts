import { markOf } from "./find.ts";
import { shortStyles } from "./css.ts";
import { defaultName } from "./sanitizer.ts";
import type { CanvasDoc, LayerNode } from "./types.ts";

export interface OutlineOptions {
  /** The size of the text as `weigh` counts it. */
  readonly maxChars: number;
  /** Levels below the first. Without it, as many as fit, so that no part of the design is missing without a word. */
  readonly depth?: number;
  /** Adds the styles that each layer sets itself. */
  readonly styles?: boolean;
  /** Shows the shapes inside drawings. Otherwise a drawing is one line. */
  readonly drawings?: boolean;
  /** `nextCursor` of the answer before. */
  readonly cursor?: string;
}

export interface Outline {
  readonly text: string;
  readonly shown: number;
  /** Layers in all, where a drawing counts as one. */
  readonly total: number;
  /** Where to go on, if there are more lines at this depth. */
  readonly nextCursor?: string;
}

const LONG_TEXT = 80;
/** How much of the words inside a closed layer is shown. The first that fits for all of them. */
const PREVIEWS = [60, 25, 0];
const LONG_VALUE = 160;
const cut = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit).toWellFormed()}…+${text.length - limit}` : text);
const encoder = new TextEncoder();
/**
 * What a text costs inside a JSON answer, in characters. Hosts and models count Korean and other scripts as more than Latin
 * letters, so 7,000 bytes weigh as much as 4,000 characters.
 */
export function weigh(json: string): number {
  return Math.max(json.length, Math.ceil((encoder.encode(json).length * 4) / 7));
}

/** The largest number up to `limit` that passes. Each smaller one passes too. */
function most(limit: number, passes: (count: number) => boolean): number {
  let [good, bad] = [0, limit + 1];
  while (bad - good > 1) {
    const middle = Math.floor((good + bad) / 2);
    if (passes(middle)) good = middle;
    else bad = middle;
  }
  return good;
}

interface Row {
  readonly id: string;
  readonly head: string;
  readonly css: string;
  readonly tail: string;
}

/** The first words inside a layer that is not opened. */
function preview(doc: CanvasDoc, node: LayerNode, limit: number): string {
  if (limit === 0) return "";
  const words: string[] = [];
  let size = 0;
  const visit = (id: string): boolean => {
    const { text, children } = doc.nodes[id]!;
    const shown = text?.replace(/\s+/g, " ").trim();
    if (shown) {
      words.push(shown);
      size += shown.length + 3;
    }
    return size > limit || children.some(visit);
  };
  node.children.some(visit);
  const all = words.join(" · ");
  return all.length > limit ? `${all.slice(0, limit).toWellFormed()}…` : all;
}

/**
 * `id tag+12 {styles} Name 'text'`, where +12 means 12 layers inside that are not shown. Everything that is no name or text is
 * glued to the tag, because a name can look like anything. After `~` come the first words inside a closed layer.
 */
function toRow(doc: CanvasDoc, node: LayerNode, level: number, folded: number, styles: boolean, previews: number): Row {
  const text = node.text?.trim() ? node.text : undefined;
  // A name that only says what the tag and the text say already is no name. A component is placed by its name, whatever it is.
  const isEcho = !node.component && node.name === defaultName(node.tag, text, node.styles);
  const frame = doc.frames[node.id];
  const first = folded > 0 ? preview(doc, node, previews) : "";
  const flags = [
    node.tag === "svg" && isEcho && node.children.length > 0 ? `@${markOf(doc, node)}` : "",
    folded > 0 ? `+${folded}` : "", node.component ? "!component" : "", node.instanceOf ? `!instance:${node.instanceOf}` : "", node.linkToArtboardId ? `!opens:${node.linkToArtboardId}` : "", node.hidden ? "!hidden" : "", node.locked ? "!locked" : "",
  ].join("");
  return {
    id: node.id,
    head: `${" ".repeat(level)}${node.id} ${node.tag}${flags}${frame ? ` ${frame.width}x${frame.height}@${frame.x},${frame.y} rev ${frame.rev}` : ""}`,
    css: styles ? Object.entries(shortStyles(node.styles)).map(([name, value]) => `${name}:${cut(value, LONG_VALUE)}`).join(";") : "",
    tail: `${isEcho ? "" : ` ${node.name}`}${text === undefined ? "" : ` '${cut(text, LONG_TEXT).replace(/\n/g, "\\n")}'`}${first ? ` ~'${first}'` : ""}`,
  };
}

/** Styles that several lines share are written once, above them. */
function write(rows: readonly Row[]): string {
  const uses = new Map<string, number>();
  for (const { css } of rows) if (css) uses.set(css, (uses.get(css) ?? 0) + 1);
  const shared = new Map([...uses].filter(([css, count]) => count > 1 && css.length > 12).map(([css], i) => [css, `.s${i + 1}`]));
  return [
    ...[...shared].map(([css, name]) => `${name} {${css}}`),
    ...rows.map(({ head, css, tail }) => `${head}${css ? shared.get(css) ?? ` {${css}}` : ""}${tail}`),
  ].join("\n");
}

/**
 * One line for each layer, indented by depth, with whole IDs. If not everything fits, the deepest levels are folded first, so
 * that every part of the design is named and says how much is inside.
 */
export function outline(doc: CanvasDoc, roots: readonly string[], options: OutlineOptions): Outline {
  const { maxChars, styles = false, drawings = false } = options;
  const inside = (node: LayerNode) => (node.tag === "svg" && !drawings && !roots.includes(node.id) ? [] : node.children);
  const count = (id: string): number => inside(doc.nodes[id]!).reduce((sum, child) => sum + 1 + count(child), 0);
  let previews = 0;
  const list = (isOpen: (id: string, level: number) => boolean): Row[] => {
    const rows: Row[] = [];
    const visit = (id: string, level: number) => {
      const node = doc.nodes[id]!;
      const children = inside(node);
      const open = children.length > 0 && isOpen(id, level);
      rows.push(toRow(doc, node, level, children.length > 0 && !open ? count(id) : 0, styles, previews));
      if (open) for (const child of children) visit(child, level + 1);
    };
    for (const id of roots) visit(id, 0);
    return rows;
  };
  const fits = (rows: readonly Row[]) => weigh(JSON.stringify(write(rows))) <= maxChars;
  const total = roots.reduce((sum, id) => sum + 1 + count(id), 0);

  const [, given, from] = /^(\d{1,3}):(\S+)$/.exec(options.cursor ?? "") ?? [];
  if (options.cursor !== undefined && given === undefined) return { text: "", shown: 0, total };
  let depth = given === undefined ? options.depth : Number(given);
  if (depth === undefined) {
    const open = new Set<string>();
    let level: readonly string[] = roots;
    for (;;) {
      const next = level.filter((id) => inside(doc.nodes[id]!).length > 0);
      if (next.length === 0) return finish(list((id) => open.has(id)));
      const wider = new Set([...open, ...next]);
      if (fits(list((id) => wider.has(id)))) {
        for (const id of next) open.add(id);
        level = next.flatMap((id) => inside(doc.nodes[id]!));
        continue;
      }
      // The first level is the whole answer to "what is in here". If it is too long, it comes in parts.
      if (open.size === 0) break;
      // What is left goes to the words inside the closed layers first. Without names they are the only way to tell them apart.
      previews = PREVIEWS.find((limit) => {
        previews = limit;
        return fits(list((id) => open.has(id)));
      })!;
      // Several artboards are all shown to the same depth. Inside one, the room that is left goes to what still fits.
      if (roots.length > 1) return finish(list((id) => open.has(id)));
      const upTo = (count: number) => {
        const some = new Set([...open, ...next.slice(0, count)]);
        return list((id) => some.has(id));
      };
      return finish(upTo(most(next.length, (count) => fits(upTo(count)))));
    }
    depth = fits(list(() => false)) ? 1 : 0;
  }

  const rows = list((_id, level) => level < depth!);
  const start = from === undefined ? 0 : rows.findIndex((row) => row.id === from);
  if (start < 0) return { text: "", shown: 0, total };
  // At least one line, so that going on always gets further.
  const end = start + Math.max(1, most(rows.length - start, (count) => fits(rows.slice(start, start + count))));
  return { ...finish(rows.slice(start, end)), ...(end < rows.length ? { nextCursor: `${depth}:${rows[end]!.id}` } : {}) };

  function finish(shownRows: readonly Row[]): Outline {
    return { text: write(shownRows), shown: shownRows.length, total };
  }
}
