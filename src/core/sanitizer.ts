import { mergeRecord, oneLine, parseDeclarations, RASTER_DATA_URL, rejectCssValue, sanitizeStyles } from "./css.ts";
import { type HtmlChild, type HtmlElement, parseHtml, svgCase, VOID_TAGS } from "./html.ts";
import { isId } from "./ids.ts";
import type { AttrInput, LayerNodeInput, LayerTreeInput } from "./types.ts";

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
    if (name === "style" || name === "xmlns" || name === "data-name") continue;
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

export function cleanName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

/** The name of a text layer that nobody has named. */
export const nameOfText = (text: string): string => cleanName(text).slice(0, 32);

function defaultName(tag: string, text: string | undefined, styles: Readonly<Record<string, string>>): string {
  if (text?.trim()) return nameOfText(text);
  if (NAMES[tag]) return NAMES[tag];
  if (styles.display?.includes("flex")) return styles["flex-direction"]?.startsWith("column") ? "Stack" : "Row";
  return isSvgTag(tag) ? tag : "Box";
}

interface Budget {
  nodes: number;
}

function cleanTree(input: LayerTreeInput, dropped: string[], budget: Budget, depth: number): CleanNode | null {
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

function htmlToTree(element: HtmlElement): LayerTreeInput {
  const keepSpace = element.tag === "pre" || element.tag === "textarea";
  const parts = element.children.filter((child) => typeof child !== "string" || keepSpace || child.trim() !== "" || isInlineGap(element, child));
  const name = element.attrs["data-name"] ?? element.attrs["aria-label"];
  const base: LayerTreeInput = { tag: element.tag, attrs: element.attrs, ...(name ? { name } : {}) };
  const squeeze = (text: string) => (keepSpace ? text : text.replace(/[ \t\n\r\f]+/g, " "));
  if (parts.every((part) => typeof part === "string")) {
    const text = squeeze(parts.join(""));
    return text.trim() ? { ...base, text: keepSpace || INLINE.has(element.tag) ? text : text.trim() } : base;
  }
  const svg = SVG_TAGS.has(element.tag) && !HTML_TAGS.has(element.tag);
  return {
    ...base,
    children: parts.map((part, index) => {
      if (typeof part !== "string") return htmlToTree(part);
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
      .map((child) => cleanTree(typeof child === "string" ? { tag: "p", text: child.replace(/\s+/g, " ").trim() } : htmlToTree(child), dropped, budget, depth))
      .filter((node) => node !== null);
  }
  const node = cleanTree(input, dropped, budget, depth);
  return node ? [node] : [];
}

/** Turns one insert input into checked layers. An HTML fragment may give more than one. */
export function sanitizeInput(input: LayerNodeInput, dropped: string[]): CleanNode[] {
  return cleanInput(input, dropped, { nodes: 0 }, 0);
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
