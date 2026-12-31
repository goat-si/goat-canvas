import { baselineFor, effectiveStyles, INHERITED, ROOT_STYLES } from "./baseline.ts";
import { isSvgTag, isVoidTag, scopeValue } from "./sanitizer.ts";
import { toTailwind } from "./tailwind.ts";
import { ancestorsOf, rootIdOf } from "./tree.ts";
import type { CanvasDoc, LayerNode } from "./types.ts";

const INLINE = new Set("span a strong b em i u s small mark sub sup code q cite time abbr kbd br".split(" "));
const RENAMED: Readonly<Record<string, string>> = { for: "htmlFor", readonly: "readOnly", colspan: "colSpan", rowspan: "rowSpan", datetime: "dateTime", value: "defaultValue", checked: "defaultChecked" };
const BOOLEAN = new Set(["checked", "disabled", "readonly"]);
const NUMERIC = new Set(["colspan", "rowspan", "rows", "cols", "start"]);

export const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\u00a0/g, "&nbsp;");
export const escapeAttr = (text: string) => escapeText(text).replace(/"/g, "&quot;");

function target(doc: CanvasDoc, id: string): { node: LayerNode; root: string } {
  const node = doc.nodes[id];
  const root = node && rootIdOf(doc, id);
  if (!node || !root) throw new Error(`No artboard or layer ${id}`);
  return { node, root };
}

/** The styles an exported top layer needs: its own, the text styles it inherits, and an artboard's size. */
function topStyles(doc: CanvasDoc, node: LayerNode, defaults: Readonly<Record<string, string>>): Record<string, string> {
  const own = { ...effectiveStyles(node) };
  const inherited: Record<string, string> = {};
  for (const property of INHERITED) {
    const from = ancestorsOf(doc, node.id).find((ancestor) => ancestor.styles[property]);
    const value = from?.styles[property] ?? defaults[property];
    if (value && own[property] === undefined) inherited[property] = value;
  }
  const frame = doc.frames[node.id];
  if (!frame) return { ...inherited, ...own };
  return { ...inherited, ...own, position: "relative", width: `${frame.width}px`, height: `${frame.height}px`, overflow: own.overflow ?? "hidden" };
}

/** Four sides as one shorthand, because that is what a person would write. */
function joinSides(styles: Readonly<Record<string, string>>): Record<string, string> {
  const joined: Record<string, string> = {};
  for (const [name, value] of Object.entries(styles)) {
    const box = /^(padding|margin)-(top|right|bottom|left)$/.exec(name)?.[1];
    const [top, right, bottom, left] = box ? ["top", "right", "bottom", "left"].map((side) => styles[`${box}-${side}`]) : [];
    if (box && top && right && bottom && left) {
      joined[box] = left !== right ? `${top} ${right} ${bottom} ${left}` : top !== bottom ? `${top} ${right} ${bottom}` : top !== right ? `${top} ${right}` : top;
    } else joined[name] = value;
  }
  return joined;
}

const visibleChildren = (doc: CanvasDoc, node: LayerNode) => node.children.map((id) => doc.nodes[id]).filter((child): child is LayerNode => Boolean(child && !child.hidden));

function needsBorderBox(styles: Readonly<Record<string, string>>): boolean {
  return Object.keys(styles).some((name) => /^(width|height|min-|max-|padding|border(-(top|right|bottom|left))?(-width)?$|flex)/.test(name));
}

const inlineRun = (doc: CanvasDoc, node: LayerNode) => visibleChildren(doc, node).some((child) => INLINE.has(child.tag)) && !/flex|grid/.test(node.styles.display ?? "");

/** One artboard or layer as HTML with inline styles. The writer escapes everything and only sees checked layers. */
export function exportInlineHtml(doc: CanvasDoc, id: string): string {
  const { node: top, root } = target(doc, id);
  const write = (node: LayerNode, depth: number, compact: boolean): string => {
    const pad = compact ? "" : "  ".repeat(depth);
    const styles = node === top ? topStyles(doc, node, ROOT_STYLES) : effectiveStyles(node);
    const svg = isSvgTag(node.tag);
    const all = { ...(svg && node.tag !== "svg" ? {} : baselineFor(node.tag)), ...(needsBorderBox(styles) && !svg ? { "box-sizing": "border-box" } : {}), ...joinSides(styles) };
    const css = Object.entries(all).map(([name, value]) => `${name}: ${scopeValue(name, value, root)}`).join("; ");
    const attrs = Object.entries(node.attrs).map(([name, value]) => (BOOLEAN.has(name) ? ` ${name}` : ` ${name}="${escapeAttr(scopeValue(name, value, root))}"`)).join("");
    const extra = node.tag === "button" ? ' type="button"' : node.tag === "svg" ? ' xmlns="http://www.w3.org/2000/svg"' : "";
    const open = `<${node.tag}${extra}${attrs}${css ? ` style="${escapeAttr(css)}"` : ""}>`;
    if (isVoidTag(node.tag)) return `${pad}${open}`;
    const children = visibleChildren(doc, node);
    if (children.length === 0) return `${pad}${open}${escapeText(node.text ?? "")}</${node.tag}>`;
    const tight = compact || inlineRun(doc, node);
    const inner = children.map((child) => write(child, depth + 1, tight)).join(tight ? "" : "\n");
    return tight ? `${pad}${open}${inner}</${node.tag}>` : `${pad}${open}\n${inner}\n${pad}</${node.tag}>`;
  };
  return write(top, 0, false);
}

const camel = (name: string) => name.replace(/-([a-z])/g, (_all, letter: string) => letter.toUpperCase());

function jsxAttr(name: string, value: string): string {
  if (BOOLEAN.has(name)) return ` ${RENAMED[name] ?? name}`;
  const key = RENAMED[name] ?? (/^(aria|data)-/.test(name) ? name : camel(name));
  if (NUMERIC.has(name) && /^\d+$/.test(value)) return ` ${key}={${value}}`;
  return /["\\&{}\n]/.test(value) ? ` ${key}={${JSON.stringify(value)}}` : ` ${key}="${value}"`;
}

function jsxText(text: string): string {
  return /[{}<>&\n\\]|^\s|\s$/.test(text) ? `{${JSON.stringify(text)}}` : text;
}

export function componentName(name: string): string {
  const words = name.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  const joined = words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join("");
  return /^[A-Z]/.test(joined) ? joined.slice(0, 60) : `Canvas${joined.slice(0, 54) || "Layer"}`;
}

/** One artboard or layer as a React component with Tailwind classes. Tailwind's own reset gives the same base styles. */
export function exportReactTailwind(doc: CanvasDoc, id: string): string {
  const { node: top, root } = target(doc, id);
  const write = (node: LayerNode, depth: number, compact: boolean): string => {
    const pad = compact ? "" : "  ".repeat(depth);
    const styles = Object.fromEntries(
      Object.entries(node === top ? topStyles(doc, node, {}) : effectiveStyles(node)).map(([name, value]) => [name, scopeValue(name, value, root)]),
    );
    const classes = toTailwind(styles).join(" ");
    const className = classes ? (/["\\]/.test(classes) ? ` className={${JSON.stringify(classes)}}` : ` className="${classes}"`) : "";
    const attrs = Object.entries(node.attrs).map(([name, value]) => jsxAttr(name, scopeValue(name, value, root))).join("");
    const open = `<${node.tag}${node.tag === "button" ? ' type="button"' : ""}${attrs}${className}`;
    const children = visibleChildren(doc, node);
    if (isVoidTag(node.tag) || (children.length === 0 && !node.text)) return `${pad}${open} />`;
    if (children.length === 0) return node.tag === "textarea" ? `${pad}${open} defaultValue={${JSON.stringify(node.text)}} />` : `${pad}${open}>${jsxText(node.text!)}</${node.tag}>`;
    const tight = compact || inlineRun(doc, node);
    const inner = children.map((child) => write(child, depth + 1, tight)).join(tight ? "" : "\n");
    return tight ? `${pad}${open}>${inner}</${node.tag}>` : `${pad}${open}>\n${inner}\n${pad}</${node.tag}>`;
  };
  return `export function ${componentName(top.name)}() {\n  return (\n${write(top, 2, false)}\n  );\n}\n`;
}
