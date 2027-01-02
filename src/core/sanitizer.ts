import { mergeRecord, oneLine, parseDeclarations, RASTER_DATA_URL, rejectCssValue, sanitizeStyles } from "./css.ts";
import { isQuery } from "./find.ts";
import { type HtmlChild, type HtmlElement, parseHtml, svgCase, USE_TAG, VOID_TAGS } from "./html.ts";
import { isId } from "./ids.ts";
import type { AttrInput, LayerNodeInput, LayerQuery, LayerTreeInput, UseEdit, UseInput } from "./types.ts";

const HTML_TAGS = new Set(
  `div section article aside header footer main nav figure figcaption address h1 h2 h3 h4 h5 h6 p span a strong b em i u s small
  mark sub sup code pre blockquote q cite time abbr kbd ul ol li dl dt dd table caption thead tbody tfoot tr th td hr br
  img button label input textarea`.split(/\s+/),
);
export const SVG_TAGS = new Set(
  `svg g path rect circle ellipse line polyline polygon text tspan defs linearGradient radialGradient stop clipPath mask pattern
  symbol use marker filter feGaussianBlur feOffset feBlend feColorMatrix feComposite feFlood feMerge feMergeNode
  feDropShadow feMorphology`.split(/\s+/),
);
/** Removed together with everything inside them. Any other unknown tag becomes a plain box. */
const FORBIDDEN = new Set(
  `script style link meta base title iframe frame frameset object embed applet template noscript noembed noframes xmp plaintext
  audio video source track picture portal canvas math slot param select option foreignobject image animate set animatetransform
  animatemotion mpath discard feimage`.split(/\s+/),
);
const TEXT_TAGS = new Set("p h1 h2 h3 h4 h5 h6 span a strong b em i u s small mark sub sup code pre q cite time abbr kbd li dt dd th td label button figcaption caption blockquote".split(" "));
const INLINE = new Set("span a strong b em i u s small mark sub sup code q cite time abbr kbd".split(" "));

const HTML_ATTRS = new Set(
  "id title role lang dir alt src href width height type placeholder value checked disabled readonly for rows cols colspan rowspan start datetime".split(" "),
);
const SVG_ATTRS = new Set(
  `id role viewBox preserveAspectRatio width height x y x1 y1 x2 y2 cx cy r rx ry fx fy d points dx dy offset transform
  gradientUnits gradientTransform spreadMethod patternUnits patternContentUnits patternTransform clipPathUnits maskUnits
  maskContentUnits markerWidth markerHeight markerUnits refX refY orient pathLength href fill fill-opacity fill-rule stroke
  stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity color
  stop-color stop-opacity clip-path clip-rule mask filter marker-start marker-mid marker-end vector-effect paint-order
  text-anchor dominant-baseline font-size font-family font-weight letter-spacing in in2 result stdDeviation mode operator
  values type k1 k2 k3 k4 flood-color flood-opacity radius filterUnits primitiveUnits shape-rendering`.split(/\s+/),
);
const INPUT_TYPES = new Set("text email password number search tel url checkbox radio range date time color".split(" "));
const BOOLEAN_ATTRS = new Set(["checked", "disabled", "readonly"]);

/** Written by `exportBriefHtml` and read only where references are: which layer an element was, and a text whose blanks count. */
export const KEEP_ID = "canvas-id";
export const KEEP_TEXT = "canvas-text";

export const MAX_DEPTH = 48;
export const MAX_NODES = 4000;
export const MAX_TEXT = 20_000;
const MAX_ATTR = 20_000;

export interface CleanNode {
  readonly id?: string;
  readonly tag: string;
  readonly name: string;
  readonly text?: string;
  readonly styles: Record<string, string>;
  readonly attrs: Record<string, string>;
  readonly children: CleanNode[];
  readonly hidden?: boolean;
  readonly locked?: boolean;
  /** The caller gave this name. Otherwise it follows from the content. */
  readonly named?: boolean;
  /** The layer that `brief` HTML was made of. `replace` goes on with it. */
  readonly keep?: string;
  /** Stands for a layer of the document. `patch.ts` puts it here, with these styles and name on top. */
  readonly use?: UseInput;
}

export const isSvgTag = (tag: string) => SVG_TAGS.has(tag) && !HTML_TAGS.has(tag);
export const isVoidTag = (tag: string) => VOID_TAGS.has(tag);
export const isAllowedTag = (tag: string) => HTML_TAGS.has(tag) || SVG_TAGS.has(tag);

/** Whether a layer may hold child layers. Drawings are one layer to a person, so they are not a drop target. */
export const isContainerTag = (tag: string) => HTML_TAGS.has(tag) && !isVoidTag(tag) && tag !== "textarea";

const stripInvisible = (value: string) => value.replace(/[\u0000-\u0020\u007f-\u00a0\u200b-\u200f\u2028\u2029\ufeff]/g, "");

/** A link target that may be stored. It is exported, but the canvas never puts it on a live element. */
export function safeHref(value: string): string | null {
  const compact = stripInvisible(value);
  if (/^#[\w-]*$/.test(compact)) return compact;
  return /^(https?:\/\/|mailto:)/i.test(compact) ? compact : null;
}

const show = (value: string) => value.replace(/\s+/g, " ").slice(0, 60);

/** Checks attributes for one tag. A null value means "remove this attribute". */
export function sanitizeAttrs(tag: string, input: AttrInput | undefined, dropped: string[], where: string): Record<string, string | null> {
  const clean: Record<string, string | null> = {};
  if (!input || typeof input !== "object") return clean;
  const svg = isSvgTag(tag);
  for (const [rawName, raw] of Object.entries(input)) {
    const name = svg ? svgCase(rawName.replace(/^xlink:/i, "")) : rawName.toLowerCase();
    if (name === "style" || name === "xmlns" || name === "data-name" || name === KEEP_ID || name === KEEP_TEXT) continue;
    const drop = (reason: string) => dropped.push(`attribute ${show(name)} on ${where}: ${reason}`);
    if (/^on/i.test(name)) {
      drop("event handler");
      continue;
    }
    const common = /^aria-[a-z]+$/.test(name) || /^data-(?!goat)[a-z0-9-]+$/.test(name);
    if (!common && !(svg ? SVG_ATTRS : HTML_ATTRS).has(name)) {
      drop("not supported");
      continue;
    }
    if (raw === null || raw === false) {
      clean[name] = null;
      continue;
    }
    if (typeof raw === "object" || typeof raw === "undefined") {
      drop("not a text value");
      continue;
    }
    const given = raw === true ? "" : String(raw);
    if (name === "src") {
      // An image is data, not text. It is taken whole or not at all, because a cut image still looks valid.
      const image = given.trim();
      if (tag !== "img" || !RASTER_DATA_URL.test(image)) drop(`only an embedded image is allowed, not ${show(given)}`);
      else clean.src = image;
      continue;
    }
    if (given.length > MAX_ATTR && name !== "d") {
      drop("too long");
      continue;
    }
    const value = svg ? oneLine(given) : cleanText(given);
    if (name === "href") {
      const href = svg ? (/^#[\w-]+$/.test(value.trim()) ? value.trim() : null) : tag === "a" ? safeHref(value) : null;
      if (href === null) drop(`unsafe link ${show(value)}`);
      else clean.href = href;
      continue;
    }
    if (name === "id" || name === "for") {
      if (/^[\w-]{1,80}$/.test(value)) clean[name] = value;
      else drop("not a plain ID");
      continue;
    }
    if (name === "type" && tag === "input" && !INPUT_TYPES.has(value.toLowerCase())) {
      drop(`input type ${show(value)}`);
      continue;
    }
    if (name === "type" && tag === "button") continue;
    if (svg && !common) {
      const reason = name === "d" || name === "points" ? (/^[\s\d.,+\-eEa-zA-Z]*$/.test(value) ? null : "not path data") : rejectCssValue(value);
      if (reason) {
        drop(reason);
        continue;
      }
    }
    clean[name] = BOOLEAN_ATTRS.has(name) ? "" : value;
  }
  return clean;
}

const NAMES: Record<string, string> = {
  img: "Image", svg: "Drawing", button: "Button", a: "Link", input: "Input", textarea: "Text area", ul: "List", ol: "List", li: "List item",
  nav: "Navigation", header: "Header", footer: "Footer", main: "Main", section: "Section", table: "Table", tr: "Row", td: "Cell", th: "Cell",
  hr: "Divider", form: "Form", label: "Label", br: "Line break",
};

/** The name that a layer gets from its text. */
export const nameFromText = (text: string): string => cleanName(text).slice(0, 32);

export function cleanName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

export function defaultName(tag: string, text: string | undefined, styles: Readonly<Record<string, string>>): string {
  if (text?.trim()) return nameFromText(text);
  if (NAMES[tag]) return NAMES[tag];
  if (styles.display?.includes("flex")) return styles["flex-direction"]?.startsWith("column") ? "Stack" : "Row";
  return isSvgTag(tag) ? tag : "Box";
}

export class UseError extends Error {}

interface Budget {
  nodes: number;
  /** References to layers are only for callers that can look them up. Elsewhere the element is an unknown one. */
  readonly uses: boolean;
}

/** Whether this input can hold references to layers. */
export const mayUse = (input: LayerNodeInput): boolean => ("html" in input ? typeof input.html === "string" && input.html.toLowerCase().includes(USE_TAG) : JSON.stringify(input).includes('"use"') || JSON.stringify(input).includes(USE_TAG));

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** What a tree from outside says about a reference. It has passed no schema. */
function checkUse({ use, name, styles, set = [] }: UseInput): void {
  if (!isQuery(use)) throw new UseError("use takes an ID or name, or {name?, text?, tag?, like?, in?, nth?}");
  if ((name !== undefined && typeof name !== "string") || (styles !== undefined && !isRecord(styles))) throw new UseError("beside use, name takes a text and styles an object");
  const isEdit = (edit: unknown) => isRecord(edit) && isQuery(edit.find) && (edit.text === undefined || typeof edit.text === "string") && (edit.styles === undefined || isRecord(edit.styles)) && (edit.hidden === undefined || typeof edit.hidden === "boolean");
  if (!Array.isArray(set) || !set.every(isEdit)) throw new UseError("set is a list of {find, text?, styles?, hidden?}");
}

/** `<use-layer name="Row" in="Inbox" style="..."><set name="Title" style="...">New words</set></use-layer>` */
export function readUse(element: HtmlElement): UseInput {
  const query = ({ id, name, text, tag, in: scope, nth }: Record<string, string>): string | LayerQuery => (id ? { id } : {
    ...(name ? { name } : {}), ...(text ? { text } : {}), ...(tag ? { tag } : {}), ...(scope ? { in: scope } : {}), ...(nth ? { nth: Number(nth) } : {}),
  });
  const inside = element.children.filter((child) => typeof child !== "string" || child.trim() !== "");
  return {
    use: query(element.attrs), ...(element.attrs.rename ? { name: element.attrs.rename } : {}), ...(element.attrs.style ? { styles: parseDeclarations(oneLine(element.attrs.style)) } : {}),
    set: inside.map((child): UseEdit => {
      if (typeof child === "string" || child.tag !== "set" || child.children.some((part) => typeof part !== "string")) {
        throw new UseError(`<${USE_TAG}> holds only <set name="...">text</set>. Close it with /> if nothing is set`);
      }
      const { style, hidden, ...wanted } = child.attrs;
      const text = child.children.join("");
      return { find: query(wanted), ...(child.children.length > 0 ? { text } : {}), ...(style ? { styles: parseDeclarations(oneLine(style)) } : {}), ...(hidden !== undefined ? { hidden: hidden !== "false" } : {}) };
    }),
  };
}

function cleanTree(input: LayerTreeInput | UseInput, dropped: string[], budget: Budget, depth: number): CleanNode | null {
  if ("use" in input) {
    if (!budget.uses || depth > MAX_DEPTH || budget.nodes >= MAX_NODES) {
      dropped.push(`<${USE_TAG}>: ${budget.uses ? "nested too deep or too many layers" : "only an agent's edit can use a layer again"}`);
      return null;
    }
    // An import has been through here once already. Then the reference is inside a checked layer.
    const use = isRecord(input.use) && "use" in input.use ? (input.use as unknown as UseInput) : input;
    checkUse(use);
    budget.nodes += 1 + (use.set?.length ?? 0);
    return { tag: "div", name: "", styles: {}, attrs: {}, children: [], use };
  }
  const rawTag = typeof input.tag === "string" ? input.tag.trim() : input.text !== undefined && !input.children ? "p" : "div";
  let tag = HTML_TAGS.has(rawTag.toLowerCase()) ? rawTag.toLowerCase() : svgCase(rawTag);
  if (FORBIDDEN.has(rawTag.toLowerCase())) {
    dropped.push(`<${show(rawTag.toLowerCase())}>: element not allowed`);
    return null;
  }
  if (!isAllowedTag(tag)) {
    dropped.push(`<${show(rawTag)}>: turned into a box`);
    tag = "div";
  }
  if (depth > MAX_DEPTH || budget.nodes >= MAX_NODES) {
    dropped.push(`<${tag}>: ${depth > MAX_DEPTH ? "nested too deep" : "too many layers"}`);
    return null;
  }
  budget.nodes += 1;
  const where = `<${tag}>${typeof input.name === "string" && input.name ? ` "${show(input.name)}"` : ""}`;
  const attrStyle = typeof input.attrs?.style === "string" ? parseDeclarations(input.attrs.style) : undefined;
  const styles = mergeRecord(mergeRecord({}, sanitizeStyles(attrStyle, dropped, where)), sanitizeStyles(input.styles, dropped, where));
  const attrs = mergeRecord({}, sanitizeAttrs(tag, input.attrs, dropped, where));
  const given = typeof input.text === "string" || typeof input.text === "number" ? String(input.text) : undefined;
  let text = given === undefined ? undefined : takeText(given, dropped, where);
  const children: CleanNode[] = [];
  const leaf = !isContainerTag(tag) && !isSvgTag(tag);
  if (Array.isArray(input.children) && input.children.length > 0 && leaf) {
    const inner = input.children.map((child) => (child && typeof child === "object" && "text" in child ? child.text : null));
    if (tag === "textarea" && inner.every((part) => typeof part === "string")) text = cleanText(inner.join(""));
    dropped.push(`layers inside ${where}: it cannot hold any`);
  } else if (Array.isArray(input.children) && input.children.length > 0) {
    if (text?.trim()) {
      const run = cleanTree({ tag: isSvgTag(tag) ? "tspan" : "span", text }, dropped, budget, depth + 1);
      if (run) children.push(run);
    }
    text = undefined;
    for (const child of input.children) children.push(...cleanInput(child, dropped, budget, depth + 1));
  }
  if (isVoidTag(tag)) text = undefined;
  const name = typeof input.name === "string" ? cleanName(input.name) : "";
  return {
    ...(isId(input.id) ? { id: input.id } : {}),
    tag,
    name: name || defaultName(tag, text, styles),
    ...(name ? { named: true } : {}),
    ...(budget.uses && isId(input.attrs?.[KEEP_ID]) ? { keep: input.attrs[KEEP_ID] } : {}),
    ...(text !== undefined ? { text } : {}),
    styles,
    attrs,
    children,
    ...(input.hidden === true ? { hidden: true } : {}),
    ...(input.locked === true ? { locked: true } : {}),
  };
}

/** Text for a layer. What is over the limit is cut and named. */
export function takeText(text: string, dropped: string[], where: string): string {
  if (text.length > MAX_TEXT) dropped.push(`text of ${where}: cut to ${MAX_TEXT} characters`);
  return cleanText(text);
}

/** Text that every reader accepts: no control characters, no half characters. */
export function cleanText(text: string): string {
  return text.slice(0, MAX_TEXT).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/g, "").toWellFormed();
}

function htmlToTree(element: HtmlElement, uses: boolean): LayerTreeInput | UseInput {
  if (uses && element.tag === USE_TAG) return readUse(element);
  const keepSpace = element.tag === "pre" || element.tag === "textarea";
  const parts = element.children.filter((child) => typeof child !== "string" || keepSpace || child.trim() !== "" || isInlineGap(element, child));
  const name = element.attrs["data-name"] ?? element.attrs["aria-label"];
  const base: LayerTreeInput = { tag: element.tag, attrs: element.attrs, ...(name ? { name } : {}) };
  // A text with line breaks of its own cannot stand between tags, where they are only indentation.
  if (uses && element.attrs[KEEP_TEXT] !== undefined && parts.length === 0) return { ...base, text: element.attrs[KEEP_TEXT] };
  const squeeze = (text: string) => (keepSpace ? text : text.replace(/[ \t\n\r\f]+/g, " "));
  if (parts.every((part) => typeof part === "string")) {
    const text = squeeze(parts.join(""));
    return text.trim() ? { ...base, text: keepSpace || INLINE.has(element.tag) ? text : text.trim() } : base;
  }
  const svg = SVG_TAGS.has(element.tag) && !HTML_TAGS.has(element.tag);
  return {
    ...base,
    children: parts.map((part, index) => {
      if (typeof part !== "string") return htmlToTree(part, uses);
      let text = squeeze(part);
      if (index === 0) text = text.trimStart();
      if (index === parts.length - 1) text = text.trimEnd();
      return { tag: svg ? "tspan" : "span", text };
    }),
  };
}

/** A blank between two inline elements is a visible space. Between blocks it is only indentation. */
function isInlineGap(parent: HtmlElement, gap: string): boolean {
  if (!TEXT_TAGS.has(parent.tag) || gap.includes("\n")) return false;
  const at = parent.children.indexOf(gap);
  return at > 0 && at < parent.children.length - 1;
}

function cleanInput(input: LayerNodeInput, dropped: string[], budget: Budget, depth: number): CleanNode[] {
  if (!input || typeof input !== "object") {
    dropped.push("layer: not an object");
    return [];
  }
  if ("html" in input) {
    if (typeof input.html !== "string" || input.html.length > 2_000_000) {
      dropped.push("html: not a text of reasonable size");
      return [];
    }
    return parseHtml(input.html)
      .filter((child: HtmlChild) => typeof child !== "string" || child.trim() !== "")
      .map((child) => cleanTree(typeof child === "string" ? { tag: "p", text: child.replace(/\s+/g, " ").trim() } : htmlToTree(child, budget.uses), dropped, budget, depth))
      .filter((node) => node !== null);
  }
  const node = cleanTree(input, dropped, budget, depth);
  return node ? [node] : [];
}

/** Turns one insert input into checked layers. An HTML fragment may give more than one. `uses` allows references to layers. */
export function sanitizeInput(input: LayerNodeInput, dropped: string[], uses = false): CleanNode[] {
  return cleanInput(input, dropped, { nodes: 0, uses }, 0);
}

const URL_REF = /url\(\s*(["']?)#([\w-]+)\1\s*\)/g;

/** Prefixes an ID or a reference to one, so that drawings in two artboards never share a gradient or a mask. */
export function scopeValue(name: string, value: string, scope: string): string {
  if (name === "id" || name === "for") return `${scope}-${value}`;
  if (name === "href") return value.startsWith("#") && value.length > 1 ? `#${scope}-${value.slice(1)}` : value;
  if (name === "aria-labelledby" || name === "aria-describedby" || name === "aria-controls" || name === "aria-owns" || name === "aria-activedescendant") {
    return value.split(/\s+/).map((id) => `${scope}-${id}`).join(" ");
  }
  return value.includes("url(") ? value.replace(URL_REF, (_all, _quote, id) => `url(#${scope}-${id})`) : value;
}
