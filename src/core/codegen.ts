import { BASELINE_CSS, baselineFor, effectiveStyles, INHERITED, ROOT_STYLES } from "./baseline.ts";
import { reconcileComponents } from "./components.ts";
import { reactComponents, type ReactComponent } from "./reactComponents.ts";
import { repairTree } from "./history.ts";
import { createDoc } from "./pages.ts";
import { parseComment, parseFrame, parseIndex, serializeComment, serializeFrame, serializeIndex } from "./records.ts";
import { shortStyles } from "./css.ts";
import { type HtmlChild, parseHtml } from "./html.ts";
import { defaultName, isSvgTag, isVoidTag, KEEP_ID, KEEP_TEXT, scopeValue } from "./sanitizer.ts";
import { toTailwind } from "./tailwind.ts";
import { checkTokenLimit, referencesToVars, resolveStyleTokens, resolveSvgAttrs, sanitizeTokens, styleTokensToVars, tokensToCss, usedTokens } from "./tokens.ts";
import { ancestorsOf, rootIdOf } from "./tree.ts";
import type { ArtboardFrame, CanvasComment, CanvasDoc, CanvasPage, LayerNode } from "./types.ts";

export const INLINE = new Set("span a strong b em i u s small mark sub sup code q cite time abbr kbd br".split(" "));
const RENAMED: Readonly<Record<string, string>> = { for: "htmlFor", readonly: "readOnly", colspan: "colSpan", rowspan: "rowSpan", datetime: "dateTime", value: "defaultValue", checked: "defaultChecked" };
const BOOLEAN = new Set(["checked", "disabled", "readonly"]);
const NUMERIC = new Set(["colspan", "rowspan", "rows", "cols", "start"]);

export const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\u00a0/g, "&nbsp;");
export const escapeAttr = (text: string) => escapeText(text).replace(/"/g, "&quot;");

export interface ExportCodeOptions {
  /** When true, emit `data-node-id` for traceability. When false (default), strip internal canvas IDs. */
  readonly includeNodeIds?: boolean;
}

/** Attributes for an export: IDs scoped to the artboard, `data-*` stripped for safety, and drawing tokens resolved. */
function exportAttrs(doc: CanvasDoc, node: LayerNode, root: string, includeNodeIds = false): [string, string][] {
  const attrs = isSvgTag(node.tag) ? resolveSvgAttrs(node.attrs, doc.tokens) : node.attrs;
  const result = Object.entries(attrs)
    .filter(([name]) => !name.startsWith("data-"))
    .map(([name, value]): [string, string] => [name, scopeValue(name, value, root)]);
  if (includeNodeIds) result.push(["data-node-id", node.id]);
  return result;
}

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

const plainSvgPart = (node: LayerNode) => isSvgTag(node.tag) && node.tag !== "svg";

/** Writes one tree as HTML. `attribute` turns the finished styles of a layer into its style or class attribute. */
function writeHtml(doc: CanvasDoc, top: LayerNode, root: string, attribute: (node: LayerNode) => string, includeNodeIds = false): string {
  const write = (node: LayerNode, depth: number, compact: boolean): string => {
    const pad = compact ? "" : "  ".repeat(depth);
    const attrs = exportAttrs(doc, node, root, includeNodeIds).map(([name, value]) => (BOOLEAN.has(name) ? ` ${name}` : ` ${name}="${escapeAttr(value)}"`)).join("");
    const extra = node.tag === "button" ? ' type="button"' : node.tag === "svg" ? ' xmlns="http://www.w3.org/2000/svg"' : "";
    const open = `<${node.tag}${extra}${attrs}${attribute(node)}>`;
    if (isVoidTag(node.tag)) return `${pad}${open}`;
    const children = visibleChildren(doc, node);
    if (children.length === 0) return `${pad}${open}${escapeText(node.text ?? "")}</${node.tag}>`;
    const tight = compact || inlineRun(doc, node);
    const inner = children.map((child) => write(child, depth + 1, tight)).join(tight ? "" : "\n");
    return tight ? `${pad}${open}${inner}</${node.tag}>` : `${pad}${open}\n${inner}\n${pad}</${node.tag}>`;
  };
  return write(top, 0, false);
}

const declarations = (styles: Readonly<Record<string, string>>, root: string) => Object.entries(styles).map(([name, value]) => `${name}: ${scopeValue(name, value, root)}`);

/** One artboard or layer as HTML with inline styles. The writer escapes everything and only sees checked layers. */
export function exportInlineHtml(doc: CanvasDoc, id: string, options: ExportCodeOptions = {}): string {
  const { node: top, root } = target(doc, id);
  return writeHtml(doc, top, root, (node) => {
    const styles = resolveStyleTokens(node === top ? topStyles(doc, node, ROOT_STYLES) : effectiveStyles(node), doc.tokens);
    const boxed: Record<string, string> = needsBorderBox(styles) && !isSvgTag(node.tag) ? { "box-sizing": "border-box" } : {};
    const css = declarations({ ...(plainSvgPart(node) ? {} : baselineFor(node.tag)), ...boxed, ...joinSides(styles) }, root).join("; ");
    return css ? ` style="${escapeAttr(css)}"` : "";
  }, options.includeNodeIds);
}

const className = (node: LayerNode) => {
  const words = node.name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return /^[a-z]/.test(words) ? words : node.tag.toLowerCase();
};

/**
 * One artboard or layer as a complete page: a small reset, the tokens as custom properties and one named class per look.
 * It loads nothing from anywhere.
 */
export function exportStandaloneHtml(doc: CanvasDoc, id: string, options: ExportCodeOptions & { readonly lang?: string; readonly title?: string } = {}): string {
  const { node: top, root } = target(doc, id);
  const looks = new Map<string, string>();
  const taken = new Set<string>();
  const body = writeHtml(doc, top, root, (node) => {
    const styles = joinSides(styleTokensToVars(node === top ? topStyles(doc, node, ROOT_STYLES) : effectiveStyles(node), doc.tokens));
    const css = declarations(styles, root).map((line) => `  ${line};`).join("\n");
    if (!css) return "";
    let name = looks.get(css);
    if (!name) {
      const base = className(node);
      name = base;
      for (let i = 2; taken.has(name); i += 1) name = `${base}-${i}`;
      taken.add(name);
      looks.set(css, name);
    }
    return ` class="${name}"`;
  }, options.includeNodeIds);
  const css = [BASELINE_CSS.trim(), tokensToCss(doc.tokens), ...[...looks].map(([rule, name]) => `.${name} {\n${rule}\n}`)].filter(Boolean).join("\n\n");
  const lang = /^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(options.lang ?? "") ? options.lang : "en";
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeText(options.title ?? top.name)}</title>
<style>
${css}
</style>
</head>
<body>
${body}
</body>
</html>
`;
}

const camel = (name: string) => name.replace(/-([a-z])/g, (_all, letter: string) => letter.toUpperCase());

const jsxName = (name: string) => RENAMED[name] ?? (/^(aria|data)-/.test(name) ? name : camel(name));

function jsxAttr(name: string, value: string): string {
  if (BOOLEAN.has(name)) return ` ${RENAMED[name] ?? name}`;
  const key = jsxName(name);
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

/**
 * One artboard or layer as a React component with Tailwind 4 classes. Tailwind's own reset gives the same base styles.
 * The tokens it uses are defined on its top element, so that the component also works outside this document.
 */
export function exportReactTailwind(doc: CanvasDoc, id: string, options: ExportCodeOptions = {}): string {
  const includeNodeIds = Boolean(options.includeNodeIds);
  const { node: top, root } = target(doc, id);
  const values: string[] = [];
  const collect = (node: LayerNode): void => {
    values.push(...Object.values(node === top ? topStyles(doc, node, {}) : node.styles));
    visibleChildren(doc, node).forEach(collect);
  };
  collect(top);
  const tokens = Object.fromEntries(usedTokens(values, doc.tokens).map((name) => [`--${name}`, referencesToVars(doc.tokens![name]!)]));
  const classesOf = (node: LayerNode) => {
    const own = styleTokensToVars(node === top ? topStyles(doc, node, {}) : effectiveStyles(node), doc.tokens);
    const styles = Object.fromEntries(Object.entries(own).map(([name, value]) => [name, scopeValue(name, value, root)]));
    return [...toTailwind(styles), ...(node === top ? toTailwind(tokens) : [])].join(" ");
  };
  const attrsOf = (node: LayerNode) => Object.fromEntries(exportAttrs(doc, node, root, includeNodeIds).map(([name, value]) =>
    [jsxName(name), BOOLEAN.has(name) ? true : NUMERIC.has(name) && /^\d+$/.test(value) ? Number(value) : value]));
  const calls = new Map<string, string>();
  const write = (node: LayerNode, depth: number, compact: boolean, template?: ReactComponent): string => {
    const pad = compact ? "" : "  ".repeat(depth);
    const call = calls.get(node.id);
    if (!template && call) return pad + call;
    const classes = classesOf(node);
    const styleProp = template?.prop(node, "ClassName", classesOf);
    const className = styleProp ? ` className={${styleProp}}` : classes ? jsxAttr("className", classes) : "";
    const attrProp = template?.prop(node, "Attrs", attrsOf);
    const attrs = attrProp ? ` {...${attrProp}}` : exportAttrs(doc, node, root, includeNodeIds).map(([name, value]) => jsxAttr(name, value)).join("");
    const open = `<${node.tag}${node.tag === "button" ? ' type="button"' : ""}${attrs}${className}`;
    const tight = compact || inlineRun(doc, node);
    const children: string[] = [];
    for (const id of node.children) {
      const child = doc.nodes[id]!;
      const visible = template?.prop(child, "Visible", (copy) => !copy.hidden);
      if (visible) {
        const indent = tight ? "" : "  ".repeat(depth + 1);
        children.push(`${indent}{${visible} && (${write(child, depth + 1, true, template)})}`);
      } else if (!child.hidden) children.push(write(child, depth + 1, tight, template));
    }
    if (children.length === 0) {
      const textProp = template?.prop(node, "Text", (copy) => copy.text ?? "");
      if (isVoidTag(node.tag) || (!node.text && !textProp)) return `${pad}${open} />`;
      if (node.tag === "textarea") return `${pad}${open} defaultValue={${textProp ?? JSON.stringify(node.text)}} />`;
      return `${pad}${open}>${textProp ? `{${textProp}}` : jsxText(node.text!)}</${node.tag}>`;
    }
    const inner = children.join(tight ? "" : "\n");
    return tight ? `${pad}${open}>${inner}</${node.tag}>` : `${pad}${open}>\n${inner}\n${pad}</${node.tag}>`;
  };
  const definitions = includeNodeIds ? [] : reactComponents(doc, top, componentName).map((template) => {
    const body = write(template.master, 2, false, template);
    for (const [id, call] of template.calls()) calls.set(id, call);
    return template.define(body);
  });
  const main = `export function ${componentName(top.name)}() {\n  return (\n${write(top, 2, false)}\n  );\n}`;
  return [main, ...definitions].join("\n\n") + "\n";
}

/**
 * The shortest HTML that gives the same layers when it is sent back to `replace`. Styles are those that a layer sets itself, and
 * each drawing, component and instance is a reference to the one that is there. Layers that have more to lose than their looks
 * carry their ID: a link, a comment, a state, or copies that follow them. What HTML cannot say stands in a comment before them.
 */
export function exportBriefHtml(doc: CanvasDoc, id: string): string {
  const { node: top } = target(doc, id);
  const isCopied = ancestorsOf(doc, id).some((node) => node.component);
  const discussed = new Set(Object.values(doc.comments).map((comment) => comment.nodeId));
  const write = (node: LayerNode, inMaster: boolean): string => {
    const state = [node.hidden ? "hidden" : "", node.locked ? "locked" : "", node.linkToArtboardId ? `opens ${node.linkToArtboardId}` : ""].filter(Boolean).join(", ");
    const note = state ? `<!--${state}-->` : "";
    if (node !== top && (node.tag === "svg" || node.instanceOf || node.component)) return `${note}<use-layer id="${node.id}"/>`;
    const text = node.text ?? "";
    // Blanks that HTML would fold stand in an attribute, and so does a text that is there but empty.
    const isPlain = (node.text !== "" || node.children.length > 0) && ( node.tag === "pre" || node.tag === "textarea" || node.children.length > 0 || text === text.replace(/\s+/g, " ").trim());
    const style = Object.entries(shortStyles(node.styles)).map(([name, value]) => `${name}:${value}`).join(";");
    const isNamed = node.attrs["aria-label"] === undefined ? node.name !== defaultName(node.tag, node.children.length > 0 ? undefined : node.text, node.styles) : node.attrs["aria-label"] !== node.name;
    const attrs = [
      ...(node !== top && (state || inMaster || discussed.has(node.id)) ? [[KEEP_ID, node.id]] : []), ...(isNamed ? [["data-name", node.name]] : []), ...Object.entries(node.attrs),
      ...(style ? [["style", style]] : []), ...(isPlain ? [] : [[KEEP_TEXT, text]]),
    ].map(([name, value]) => ` ${name}="${escapeAttr(value!).replace(/\n/g, "&#10;")}"`).join("");
    const open = `${note}<${node.tag}${attrs}>`;
    const inside = node.children.length > 0 ? node.children.map((child) => write(doc.nodes[child]!, inMaster || Boolean(node.component))).join("") : isPlain ? escapeText(text) : "";
    return isVoidTag(node.tag) ? open : `${open}${inside}</${node.tag}>`;
  };
  const html = write(top, isCopied);
  // A paragraph cannot hold a box in HTML, though a layer can. Such a part would come back in another shape.
  const shape = (elements: readonly HtmlChild[]): string => elements.map((child) => (typeof child === "string" ? "" : `${child.tag}(${shape(child.children)})`)).join("");
  const own = (node: LayerNode): string => (node !== top && (node.tag === "svg" || node.instanceOf || node.component) ? "use-layer()" : `${node.tag}(${node.children.map((child) => own(doc.nodes[child]!)).join("")})`);
  if (shape(parseHtml(html)) !== own(top)) throw new Error(`"${top.name}" holds elements that HTML does not allow in each other, such as a box in a paragraph`);
  return html;
}

function jsxStylePropName(name: string): string {
  if (name.startsWith("--")) return name;
  return name.startsWith("-webkit-") ? `Webkit${camel(name.slice(8)).replace(/^./, (c) => c.toUpperCase())}` : camel(name);
}

function formatJsxStyle(styles: Readonly<Record<string, string>>, root: string): string {
  const obj: Record<string, string> = {};
  for (const [name, value] of Object.entries(styles)) {
    obj[jsxStylePropName(name)] = scopeValue(name, value, root);
  }
  const keys = Object.keys(obj);
  if (keys.length === 0) return "";
  const serialized = JSON.stringify(obj).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return ` style={${serialized}}`;
}

/** One artboard or layer as a self-contained React component using inline JSX `style={{ ... }}` objects. */
export function exportReactInline(doc: CanvasDoc, id: string, options: ExportCodeOptions = {}): string {
  const includeNodeIds = Boolean(options.includeNodeIds);
  const { node: top, root } = target(doc, id);
  const write = (node: LayerNode, depth: number, compact: boolean): string => {
    const pad = compact ? "" : "  ".repeat(depth);
    const resolved = resolveStyleTokens(node === top ? topStyles(doc, node, ROOT_STYLES) : effectiveStyles(node), doc.tokens);
    const boxed: Record<string, string> = needsBorderBox(resolved) && !isSvgTag(node.tag) ? { "box-sizing": "border-box" } : {};
    const styles = { ...(plainSvgPart(node) ? {} : baselineFor(node.tag)), ...boxed, ...joinSides(resolved) };
    const attrs = exportAttrs(doc, node, root, includeNodeIds).map(([name, value]) => jsxAttr(name, value)).join("");
    const open = `<${node.tag}${node.tag === "button" ? ' type="button"' : ""}${attrs}${formatJsxStyle(styles, root)}`;
    const children = visibleChildren(doc, node);
    if (children.length === 0) {
      if (isVoidTag(node.tag) || !node.text) return `${pad}${open} />`;
      if (node.tag === "textarea") return `${pad}${open} defaultValue={${JSON.stringify(node.text)}} />`;
      return `${pad}${open}>${jsxText(node.text)}</${node.tag}>`;
    }
    const tight = compact || inlineRun(doc, node);
    const inner = children.map((child) => write(child, depth + 1, tight)).join(tight ? "" : "\n");
    return tight ? `${pad}${open}>${inner}</${node.tag}>` : `${pad}${open}>\n${inner}\n${pad}</${node.tag}>`;
  };
  return `export function ${componentName(top.name)}() {\n  return (\n${write(top, 2, false)}\n  );\n}\n`;
}

export const CANVAS_FILE_FORMAT = "goatcanvas";
export const CANVAS_FILE_VERSION = 1;
const MAX_FILE = 64 * 1024 * 1024;
/** Drawing and exporting go down the tree by recursion, which a hostile file could exhaust. */
const MAX_FILE_DEPTH = 500;

/** The whole document as the text of a `.goatcanvas.json` file. */
export function exportCanvasFile(doc: CanvasDoc): string {
  checkTokenLimit(doc.tokens);
  const tokens = sanitizeTokens(doc.tokens);
  const read = (text: string | null) => JSON.parse(text!) as unknown;
  return `${JSON.stringify({
    format: CANVAS_FILE_FORMAT, version: CANVAS_FILE_VERSION,
    index: read(serializeIndex({ name: doc.name, pages: doc.pages, deletedFrames: [] })),
    ...(Object.keys(tokens).length > 0 ? { tokens } : {}),
    frames: Object.keys(doc.frames).map((id) => read(serializeFrame(doc, id))),
    comments: Object.values(doc.comments).map((comment) => read(serializeComment(comment))),
  }, null, 2)}\n`;
}

export interface CanvasFileResult {
  /** The document, or null when the file cannot be used at all. `errors` says why. */
  readonly doc: CanvasDoc | null;
  readonly errors: readonly string[];
  /** Content that was left out of a usable file, one readable line each. */
  readonly dropped: readonly string[];
}

function repeated(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  return [...new Set(ids.filter((id) => seen.size === seen.add(id).size))];
}
const countOf = (value: unknown) => (Array.isArray(value) ? value.length : 0);

/** Reads and checks a `.goatcanvas.json` file. A file is as untrusted as pasted text, so each layer passes the sanitizer. */
export function parseCanvasFile(text: string): CanvasFileResult {
  const dropped: string[] = [];
  const refuse = (...errors: string[]): CanvasFileResult => ({ doc: null, errors, dropped });
  if (typeof text !== "string" || text.length > MAX_FILE) return refuse("The file is larger than 64 MB");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text.replace(/^\ufeff/, "")) as Record<string, unknown>;
  } catch {
    return refuse("The file is not valid JSON");
  }
  if (!raw || typeof raw !== "object" || raw.format !== CANVAS_FILE_FORMAT) return refuse("The file is not a GOAT Canvas document");
  if (typeof raw.version !== "number" || raw.version < 1) return refuse("The file has no valid version");
  if (raw.version > CANVAS_FILE_VERSION) return refuse(`The file has version ${raw.version}. This version of GOAT Canvas reads up to ${CANVAS_FILE_VERSION}`);
  let index;
  try {
    checkTokenLimit(raw.tokens);
    index = parseIndex(JSON.stringify(raw.index ?? null));
  } catch (error) {
    return refuse(error instanceof Error ? error.message : "Unreadable design tokens");
  }
  if (!index) return refuse("The file has no readable list of pages");
  if (!Array.isArray(raw.frames)) return refuse("The file has no list of artboards");

  const frames: ArtboardFrame[] = [];
  const nodes: LayerNode[] = [];
  raw.frames.forEach((item: unknown, i) => {
    const record = parseFrame(JSON.stringify(item ?? null), dropped, false);
    if (!record) {
      dropped.push(`artboard ${i + 1}: not readable`);
      return;
    }
    const kept = Object.values(record.nodes);
    const lost = countOf((item as { nodes?: unknown }).nodes) - kept.length;
    if (lost > 0) dropped.push(`artboard "${record.nodes[record.frame.id]!.name}": ${lost} ${lost === 1 ? "layer" : "layers"} without a valid place`);
    frames.push(record.frame);
    nodes.push(...kept);
  });
  const clashes = [["page", index.pages.map((page) => page.id)], ["artboard", frames.map((frame) => frame.id)], ["layer", nodes.map((node) => node.id)]] as const;
  const errors = clashes.flatMap(([kind, ids]) => repeated(ids).slice(0, 5).map((id) => `Two ${kind}s have the ID ${id}`));
  if (errors.length > 0) return refuse(...errors);

  const parents = new Map(nodes.map((node) => [node.id, node.parentId]));
  const depths = new Map<string, number>();
  for (const { id } of nodes) {
    const chain: string[] = [];
    let at: string | null = id;
    while (at !== null && !depths.has(at)) {
      chain.push(at);
      at = parents.get(at) ?? null;
    }
    let depth = at === null ? 0 : depths.get(at)!;
    for (const item of chain.reverse()) depths.set(item, (depth += 1));
    if (depth > MAX_FILE_DEPTH) return refuse(`Layers are nested more than ${MAX_FILE_DEPTH} levels deep`);
  }

  const comments: Record<string, CanvasComment> = {};
  const pageIds = new Set(index.pages.map((page) => page.id));
  (Array.isArray(raw.comments) ? raw.comments : []).forEach((item: unknown, i) => {
    const comment = parseComment(JSON.stringify(item ?? null));
    if (comment && pageIds.has(comment.pageId) && !comments[comment.id]) comments[comment.id] = comment;
    else dropped.push(`comment ${i + 1}: ${comment ? "its page is missing or its ID is in use" : "not readable"}`);
  });
  for (const frame of frames) if (!pageIds.has(frame.pageId)) dropped.push(`artboard ${frame.id}: its page is missing, so it moved to the first page`);
  const pages: CanvasPage[] = index.pages.map((page) => ({ ...page }));
  const tokens = sanitizeTokens(raw.tokens ?? index.tokens, dropped);
  const doc = repairTree({
    ...createDoc(index.name), pages, comments, frames: Object.fromEntries(frames.map((frame) => [frame.id, frame])), nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    ...(Object.keys(tokens).length > 0 ? { tokens } : {}),
  });
  return { doc: reconcileComponents(doc), errors: [], dropped };
}
