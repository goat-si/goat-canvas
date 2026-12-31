import { componentName, escapeText, exportInlineHtml, exportReactTailwind } from "../core/codegen.ts";
import { tailwindTheme } from "../core/theme.ts";
import type { CanvasDoc } from "../core/types.ts";
import type { CodeFile } from "../interaction/download.ts";

export type Format = "react" | "html" | "theme";

export function codeOf(doc: CanvasDoc, id: string | null, format: Format): string {
  if (format === "theme") return tailwindTheme(doc.tokens);
  if (!id) throw new Error("Select a layer to export");
  return format === "react" ? exportReactTailwind(doc, id) : exportInlineHtml(doc, id);
}

/** The code as a file that works by itself: a component module, or a page that a browser can open. */
export function fileOf(doc: CanvasDoc, id: string | null, format: Format): CodeFile {
  if (format === "theme") return { name: "theme.css", type: "text/css", text: codeOf(doc, null, format) };
  if (!id) throw new Error("Select a layer to export");
  const name = doc.nodes[id]?.name ?? "Layer";
  const text = codeOf(doc, id, format);
  if (format === "react") return { name: `${componentName(name)}.tsx`, type: "text/plain", text };
  const slug = name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").toLowerCase() || "layer";
  return {
    name: `${slug}.html`, type: "text/html",
    text: `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${escapeText(name)}</title>\n</head>\n<body style="margin: 0">\n${text}\n</body>\n</html>\n`,
  };
}

export type Piece = readonly [kind: "" | "tag" | "text" | "word", text: string];
/** Longer code is shown without colors, because every colored piece is an element of its own. */
const COLORED = 40_000;

/** Splits code into tags, quoted text, keywords and the rest. The pieces always join to the same code. */
export function colorCode(code: string): Piece[] {
  if (code.length > COLORED) return [["", code]];
  const pieces: Piece[] = [];
  let at = 0;
  for (const match of code.matchAll(/("(?:[^"\\]|\\.)*")|(<\/?[A-Za-z][\w.]*|\/?>)|\b(export|function|return)\b/g)) {
    if (match.index > at) pieces.push(["", code.slice(at, match.index)]);
    pieces.push([match[1] ? "text" : match[2] ? "tag" : "word", match[0]]);
    at = match.index + match[0].length;
  }
  if (at < code.length) pieces.push(["", code.slice(at)]);
  return pieces;
}
