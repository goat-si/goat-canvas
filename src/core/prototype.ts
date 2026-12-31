import { isId } from "./ids.ts";
import { MAX_FRAME, MIN_FRAME } from "./patch.ts";
import { resolveStyleTokens } from "./tokens.ts";
import type { CanvasDoc, LayerNode } from "./types.ts";

const validSize = (value: number) => Number.isFinite(value) && value >= MIN_FRAME && value <= MAX_FRAME;

/** Opacity accepts numbers, percentages and CSS math. Parse only dimensionless
 * arithmetic, leaving unrecognized expressions out of shared artwork. */
function opacityValue(css: string): number {
  const text = css.trim().toLowerCase();
  if (!text || /^(initial|inherit|unset|revert|revert-layer)$/.test(text)) return 1;
  let at = 0;
  function take(pattern: RegExp): string | undefined {
    while (/\s/.test(text[at] ?? "")) at++;
    const match = pattern.exec(text.slice(at))?.[0];
    if (match) at += match.length;
    return match;
  }
  function atom(depth: number): number {
    if (depth > 48) return NaN;
    const number = take(/^[+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?%?/);
    if (number) return number.endsWith("%") ? Number(number.slice(0, -1)) / 100 : Number(number);
    const fn = take(/^(?:calc|min|max|clamp|abs)?\(/);
    if (!fn) return NaN;
    const args = [sum(depth + 1)];
    while (take(/^,/)) args.push(sum(depth + 1));
    if (!take(/^\)/)) return NaN;
    if (fn === "min(") return Math.min(...args);
    if (fn === "max(") return Math.max(...args);
    if (fn === "clamp(") return args.length === 3 ? Math.max(args[0]!, Math.min(args[1]!, args[2]!)) : NaN;
    if (args.length !== 1) return NaN;
    return fn === "abs(" ? Math.abs(args[0]!) : args[0]!;
  }
  function product(depth: number): number {
    let value = atom(depth);
    for (let op; (op = take(/^[*/]/));) {
      const right = atom(depth);
      value = op === "*" ? value * right : value / right;
    }
    return value;
  }
  function sum(depth: number): number {
    let value = product(depth);
    for (let op; (op = take(/^[+-]/));) {
      const right = product(depth);
      value = op === "+" ? value + right : value - right;
    }
    return value;
  }
  const value = atom(0);
  return at === text.length && Number.isFinite(value) ? value : NaN;
}

export function artworkVisibility(node: LayerNode, tokens: CanvasDoc["tokens"]): "hidden" | "transparent" | "visible" {
  if (node.hidden) return "hidden";
  const styles = resolveStyleTokens(node.styles, tokens);
  if (/^none$/i.test(styles.display?.trim() ?? "")) return "hidden";
  if (/^(hidden|collapse)$/i.test(styles.visibility?.trim() ?? "")) return "transparent";
  return opacityValue(styles.opacity ?? "") > 0 ? "visible" : "transparent";
}

function visibleFrame(doc: CanvasDoc, id: string | undefined): id is string {
  if (!isId(id)) return false;
  const frame = doc.frames[id];
  const root = doc.nodes[id];
  return !!frame && frame.id === id && validSize(frame.width) && validSize(frame.height)
    && root?.id === id && root.parentId === null && artworkVisibility(root, doc.tokens) === "visible";
}

/** Live links can leave the page. Only offer a destination that still has a visible, listed artboard. */
export function presentable(doc: CanvasDoc, id: string | undefined): id is string {
  return visibleFrame(doc, id) && doc.pages.some((page) => page.id === doc.frames[id]!.pageId && page.frameIds.includes(id));
}

export function presentationOrder(doc: CanvasDoc, pageId: string): string[] {
  const ids = doc.pages.find((page) => page.id === pageId)?.frameIds ?? [];
  return [...new Set(ids)].filter((id) => visibleFrame(doc, id) && doc.frames[id]!.pageId === pageId);
}
