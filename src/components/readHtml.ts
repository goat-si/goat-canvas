import { sanitizeInput } from "../core/sanitizer.ts";
import type { CleanNode } from "../core/sanitizer.ts";

export interface HtmlReport {
  /** What will be inserted. Empty when nothing is left. */
  readonly html: string;
  readonly layers: number;
  readonly removed: readonly string[];
  /** Why the result may look different from the page it came from. */
  readonly note: string | null;
}

const count = (nodes: readonly CleanNode[]): number => nodes.reduce((sum, node) => sum + 1 + count(node.children), 0);

/** A whole page becomes one box with the styles of its body. Its head holds nothing that can be drawn. */
export function bodyOf(source: string): string {
  const text = source.trim();
  const body = /<body\b([^>]*)>([\s\S]*?)(?:<\/body\s*>|$)/i.exec(text);
  if (body) return `<div${body[1]}>${body[2]}</div>`;
  return text.replace(/<!doctype[^>]*>/i, "").replace(/<head\b[\s\S]*?<\/head\s*>/i, "").replace(/<\/?html\b[^>]*>/gi, "").trim();
}

/** Checks pasted code with the same rules as the insert itself, before anything changes. */
export function readHtml(source: string): HtmlReport {
  const html = bodyOf(source);
  if (!/<[a-z]/i.test(html)) return { html: "", layers: 0, removed: [], note: source.trim() ? "This is not HTML. It needs at least one element, such as <div>." : null };
  const removed: string[] = [];
  const layers = count(sanitizeInput({ html }, removed));
  const react = /\bclassName=|\breturn\s*\(|=>\s*[({]/.test(source);
  const sheets = /<style\b|<link\b[^>]*stylesheet/i.test(source) || (/\sclass=/i.test(html) && !/\sstyle=/i.test(html));
  return {
    html: layers > 0 ? html : "", layers, removed,
    note: react ? "This looks like React code. Only plain HTML with inline styles is read, so copy the rendered HTML instead."
      : sheets ? "Classes and style sheets are not read, only inline styles. The result may look plain."
        : null,
  };
}
