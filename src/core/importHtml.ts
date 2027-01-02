import { INLINE } from "./codegen.ts";
import { formatColor, parseColor } from "./color.ts";
import { oneLine, parseDeclarations, sanitizeStyles, splitTopLevel } from "./css.ts";
import { type HtmlChild, type HtmlElement, parseHtml, USE_TAG } from "./html.ts";
import { type CleanNode, isSvgTag, KEEP_TEXT, readUse, sanitizeAttrs, sanitizeInput } from "./sanitizer.ts";
import { BLURS, CONTAINERS, CORNERS, COVERS, FONTS, fourSides, KEYWORDS, lay, LEADING, paletteColor, parseBorder, RADII, SHADOWS, SIDES, TEXT, toPx, TRACKING } from "./tailwind.ts";
import { replaceVars, resolveTokenValue, type TokenMap } from "./tokens.ts";
import type { LayerTreeInput, UseInput } from "./types.ts";

export interface ImportOptions {
  /** Tokens of the document. A `var(--name)` in the pasted code becomes `$name` when the document has that token. */
  readonly tokens?: TokenMap;
  /** Width of the artboard. With it, `md:` and the other width prefixes apply where they match. Without it they are reported. */
  readonly width?: number;
  /** Keeps links to other sites on `<a>`. They never load anything, but by default an import removes every external address. */
  readonly keepLinks?: boolean;
  /** Lets `<use-layer>` stand for a layer of the document. Only the patch engine can put one there. */
  readonly uses?: boolean;
}

export interface ImportResult {
  /** One layer to insert. Several top elements are wrapped in one box. Null when nothing usable was found. */
  readonly root: LayerTreeInput | null;
  /** The top elements themselves. */
  readonly nodes: readonly LayerTreeInput[];
  /** Everything that was left out, one readable line each. */
  readonly dropped: readonly string[];
}

type Styles = Record<string, string>;
type Context = { readonly tokens: TokenMap; readonly own: Styles };

export const MAX_IMPORT_HTML_BYTES = 512 * 1024;
const MAX_SOURCE = 2_000_000;
/** Custom properties one element may define. Real pages stay far below it. */
const MAX_DEFINITIONS = 1000;
const BREAKPOINTS: Readonly<Record<string, number>> = { sm: 640, md: 768, lg: 1024, xl: 1280, "2xl": 1536 };
const px = (value: number) => `${Math.round(value * 1e4) / 1e4}px`;
const all = (names: readonly string[], value: string): Styles => Object.fromEntries(names.map((name) => [name, value]));

interface Value {
  /** The text after the prefix, without brackets. */
  readonly text: string;
  readonly arbitrary: boolean;
  /** `length` in `text-[length:12px]`. */
  readonly hint: string;
  /** `50` in `bg-black/50`. */
  readonly modifier: string | null;
  readonly negative: boolean;
}

const unbracket = (text: string) => spaceMath(text.replace(/\\_|_/g, (found) => (found === "_" ? " " : "_")));

/** CSS needs blanks around the operators of a calculation. Class names leave them out, and Tailwind adds them as this does. */
function spaceMath(text: string): string {
  if (!/(?:calc|min|max|clamp)\(/.test(text)) return text;
  const math: boolean[] = [];
  let word = "";
  let afterValue = false;
  let result = "";
  for (const [part] of text.matchAll(/--[a-z_][\w-]*|[\d.]+(?:e[+-]?\d+)?[a-z%]*|[a-z][\w-]*|\s+|./gi)) {
    if (/^\s/.test(part)) {
      result += " ";
      continue;
    }
    if (math.at(-1) && afterValue && /^[+*/-]$/.test(part)) {
      result += ` ${part} `;
      afterValue = false;
      continue;
    }
    if (part === "(") math.push(/^(calc|min|max|clamp)$/i.test(word) || (/^(var)?$/i.test(word) && math.at(-1) === true));
    if (part === ")") math.pop();
    word = /^[a-z]/i.test(part) && !part.endsWith(")") ? part : "";
    afterValue = part === ")" || /[\w%)]$/.test(part);
    result += part;
  }
  return result.replace(/ {2,}/g, " ");
}

function readValue(rest: string, negative: boolean): Value | null {
  const open = rest[0];
  if (open !== "[" && open !== "(") {
    const slash = rest.indexOf("/");
    return { text: slash < 0 ? rest : rest.slice(0, slash), arbitrary: false, hint: "", modifier: slash < 0 ? null : rest.slice(slash + 1), negative };
  }
  const end = rest.lastIndexOf(open === "[" ? "]" : ")", rest.includes("/", 1) && /[\])]\/(\[[^\]]*\]|[\w.]+)$/.test(rest) ? rest.search(/[\])]\/(\[[^\]]*\]|[\w.]+)$/) : undefined);
  const after = rest.slice(end + 1);
  if (end < 1 || (after && after[0] !== "/")) return null;
  const inside = rest.slice(1, end);
  const [, hint = "", body = ""] = /^(?:(length|color|family-name|weight|number|percentage|image|url|position|size):)?(.*)$/s.exec(inside)!;
  if (open === "(" && !/^--[\w-]+$/.test(body)) return null;
  return { text: open === "(" ? `var(${body})` : unbracket(body), arbitrary: true, hint, modifier: after ? after.slice(1) : null, negative };
}

const SCREENS: Styles = { screen: "100%", dvw: "100%", dvh: "100%", svw: "100%", svh: "100%", lvw: "100%", lvh: "100%", full: "100%", min: "min-content", max: "max-content", fit: "fit-content" };

/** A length on the spacing scale. `screen` is the artboard, because the browser window means nothing to a design. */
function length(value: Value, sized = false): string | null {
  const { text, negative } = value;
  let found: string | null = null;
  if (value.arbitrary) found = value.modifier === null ? text : null;
  else if (value.modifier !== null) {
    const parts = /^\d+$/.test(text) && /^\d+$/.test(value.modifier) && Number(value.modifier) > 0;
    found = sized && parts ? `${Math.round((Number(text) / Number(value.modifier)) * 1e8) / 1e6}%` : null;
  } else if (text === "px") found = "1px";
  else if (/^\d+(\.\d+)?$/.test(text)) found = px(Number(text) * 4);
  else if (sized && Object.hasOwn(SCREENS, text)) found = SCREENS[text]!;
  if (!found || !negative) return found;
  const amount = /^([\d.]+)(px|%|rem|em)?$/.exec(found);
  return amount ? (Number(amount[1]) === 0 ? found : `-${found}`) : `calc(${found} * -1)`;
}

function color(value: Value, { tokens, own }: Context): string | null {
  const { text, modifier, negative } = value;
  if (negative) return null;
  let base: string | null = value.arbitrary ? text : null;
  if (!value.arbitrary) {
    if (text === "transparent" || text === "inherit") base = text;
    else if (text === "current") base = "currentcolor";
    else {
      const name = [`color-${text}`, text].find((item) => Object.hasOwn(own, item) || Object.hasOwn(tokens, item));
      base = name ? `var(--${name})` : paletteColor(text);
    }
  }
  if (!base || modifier === null) return base;
  const amount = modifier.startsWith("[") ? modifier.slice(1, -1) : `${modifier}%`;
  const percent = amount.endsWith("%") ? Number(amount.slice(0, -1)) : Number(amount) * 100;
  if (!(percent >= 0 && percent <= 100)) return null;
  const known = parseColor(base);
  if (!known) return `color-mix(in oklab, ${base} ${percent}%, transparent)`;
  const alpha = Math.round(known.alpha * percent * 100) / 10_000;
  return formatColor({ hex: known.hex, alpha: 1 }).replace(/^#(..)(..)(..)$/, (hex, r, g, b) => (alpha === 1 ? hex : `rgba(${[r, g, b].map((part) => Number.parseInt(part, 16)).join(", ")}, ${alpha})`));
}

const LENGTH_LIKE = /^(?:[+-]?(?:\d|\.\d)|(?:calc|clamp|min|max)\()/;
const isLength = (value: Value) => value.hint === "length" || (value.arbitrary && !value.hint && LENGTH_LIKE.test(value.text));
const integer = (value: Value) => (value.arbitrary ? value.text : /^\d+$/.test(value.text) && value.modifier === null ? `${value.negative ? "-" : ""}${value.text}` : null);
const pick = (scale: Readonly<Record<string, string>>, value: Value) => (value.arbitrary ? value.text : value.modifier === null && Object.hasOwn(scale, value.text) ? scale[value.text]! : null);

type Reader = (value: Value | null, context: Context) => Styles | null;
const one = (property: string, read: (value: Value, context: Context) => string | null): Reader => (value, context) => many([property], read)(value, context);
const many = (properties: readonly string[], read: (value: Value, context: Context) => string | null): Reader => (value, context) => {
  const text = value && read(value, context);
  return text ? all(properties, text) : null;
};
const spaced = (properties: readonly string[], sized = false, auto = false) => many(properties, (value) => (auto && value.text === "auto" && !value.arbitrary ? "auto" : length(value, sized)));
const sideMap: Readonly<Record<string, readonly (typeof SIDES)[number][]>> = { "": SIDES, x: ["left", "right"], y: ["top", "bottom"], t: ["top"], r: ["right"], b: ["bottom"], l: ["left"], s: ["left"], e: ["right"] };
const cornerMap: Readonly<Record<string, readonly (typeof CORNERS)[number][]>> = {
  "": CORNERS, t: ["top-left", "top-right"], r: ["top-right", "bottom-right"], b: ["bottom-right", "bottom-left"], l: ["top-left", "bottom-left"],
  tl: ["top-left"], tr: ["top-right"], br: ["bottom-right"], bl: ["bottom-left"],
};

const border = (sides: readonly string[]): Reader => (value, context) => {
  const width = value === null ? "1px" : !value.arbitrary && value.modifier === null && /^\d+$/.test(value.text) ? `${value.text}px` : isLength(value) ? value.text : null;
  if (width) return all(sides.map((side) => `border-${side}-width`), width);
  const paint = value && color(value, context);
  return paint ? all(sides.map((side) => `border-${side}-color`), paint) : null;
};
const track = (property: string): Reader => one(property, (value) => (value.arbitrary ? value.text : /^[1-9]\d?$/.test(value.text) ? `repeat(${value.text}, minmax(0, 1fr))` : /^(none|subgrid)$/.test(value.text) ? value.text : null));
const span = (property: string): Reader => one(property, (value) => (value.arbitrary ? value.text : value.text === "full" ? "1 / -1" : /^\d+$/.test(value.text) ? `span ${value.text} / span ${value.text}` : null));

const ORDER_WORDS: Readonly<Record<string, string>> = { first: "-9999", last: "9999", none: "0" };
const RAW_HTML_TAGS = new Set("script style iframe noembed noframes noscript xmp plaintext textarea title".split(" "));

/** Finds `</tagName` ASCII case-insensitively in linear time, matching `parseHtml`'s raw-text closing scan. */
function findClosingRawTag(source: string, tagName: string, from: number): number {
  const needle = `</${tagName}`;
  const nLen = needle.length;
  const sLen = source.length;
  for (let i = from; i <= sLen - nLen; i += 1) {
    if (source.charCodeAt(i) !== 60 || source.charCodeAt(i + 1) !== 47) continue; // '</'
    let matched = true;
    for (let k = 2; k < nLen; k += 1) {
      let c = source.charCodeAt(i + k);
      if (c >= 65 && c <= 90) c += 32; // ASCII A-Z -> a-z
      if (c !== needle.charCodeAt(k)) { matched = false; break; }
    }
    if (!matched) continue;
    const closeGt = source.indexOf(">", i + nLen);
    return closeGt < 0 ? sLen : closeGt + 1;
  }
  return sLen;
}

/**
 * Single-pass linear detector for JSX child expressions in a text slice (comments, arrows, `&&`,
 * ternaries before tags, spread, method calls), keeping `{{name}}` placeholders valid.
 */
function detectJsxTextExpression(slice: string, followedByTag: boolean): string | null {
  if (!slice.includes("{")) return null;
  if (/\{\s*\/\*/.test(slice)) return "JSX comments ({/* ... */}) are not supported; pass plain HTML";
  if (/\{\s*\.\.\./.test(slice)) return "JSX spread expressions ({...}) are not supported; pass plain HTML";
  let i = 0;
  const len = slice.length;
  while (i < len) {
    const start = slice.indexOf("{", i);
    if (start < 0) break;
    // Allow plain double-brace template placeholders like `{{name}}` unless they contain JSX syntax.
    if (slice[start + 1] === "{") {
      const close = slice.indexOf("}}", start + 2);
      if (close > start + 2) {
        const inner = slice.slice(start + 2, close);
        if (!/\/\*|=>|&&|\.\.\./.test(inner)) {
          i = close + 2;
          continue;
        }
      }
    }
    // Scan balanced brace expression respecting quotes.
    let j = start + 1;
    let depth = 1;
    let quote = "";
    while (j < len && depth > 0) {
      const ch = slice[j]!;
      if (quote) {
        if (ch === "\\") { j += 2; continue; }
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
      }
      j += 1;
    }
    const unclosed = depth > 0;
    const expr = slice.slice(start + 1, unclosed ? len : j - 1);
    if (
      expr.includes("=>")
      || expr.includes("&&")
      || (unclosed && followedByTag && /[?(&|:]\s*$/.test(expr))
      || /\.[A-Za-z_$][\w$]*\s*\(/.test(expr)
    ) {
      return "JSX child expressions ({...}) are not supported; pass plain HTML";
    }
    // If unclosed, `expr` already spans the entire remainder of `slice`; stop immediately so scan stays strictly linear.
    if (unclosed) break;
    i = j;
  }
  return null;
}

/**
 * Detects unsupported JSX syntax (fragments `<>`/`</> `, attribute expressions `attr={...}`, spread `{...x}`,
 * JSX child expressions, self-closing raw-text tags like `<textarea />`, or JSX comments `{/* ... *\/}`)
 * outside HTML comments and raw-text tag bodies in single-pass linear time.
 */
export function detectJsxSyntax(source: string): string | null {
  if (typeof source !== "string") return null;
  if (!source.includes("{") && !source.includes("<>") && !source.includes("</>") && !source.includes("/>")) return null;
  let i = 0;
  const len = source.length;
  while (i < len) {
    const open = source.indexOf("<", i);
    const textSlice = open < 0 ? source.slice(i) : source.slice(i, open);
    const followedByTag = open >= 0 && /[A-Za-z>]/.test(source[open + 1] ?? "");
    const textErr = detectJsxTextExpression(textSlice, followedByTag);
    if (textErr) return textErr;
    if (open < 0) break;
    if (source.startsWith("<!--", open)) {
      const end = source.indexOf("-->", open + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (source.startsWith("<>", open) || source.startsWith("</>", open)) {
      return "JSX fragments (<>...</>) are not supported; pass plain HTML";
    }
    const next = source[open + 1] ?? "";
    if (!/[A-Za-z/]/.test(next)) {
      i = open + 1;
      continue;
    }
    // Scan tag header respecting quoted strings and brace expressions so `attr={() => ...}>` is caught cleanly.
    let j = open + 1;
    let quote = "";
    let brace = 0;
    let sawAttrExpr = false;
    let afterEq = false;
    while (j < len) {
      const ch = source[j]!;
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        afterEq = false;
      } else if (ch === "=") {
        afterEq = true;
      } else if (ch === "{") {
        if (afterEq || source.startsWith("{...", j) || source.startsWith("{/*", j)) {
          sawAttrExpr = true;
          break;
        }
        brace += 1;
        afterEq = false;
      } else if (ch === "}" && brace > 0) {
        brace -= 1;
      } else if (ch === ">" && brace === 0) {
        break;
      } else if (!/\s/.test(ch)) {
        afterEq = false;
      }
      j += 1;
    }
    if (sawAttrExpr) {
      return "JSX attribute expressions (attr={...} or {...spread}) are not supported; pass plain HTML with class/className=\"...\" and inline style=\"...\"";
    }
    const rawBody = source.slice(open + 1, j);
    const nameMatch = /^\/?([^\s/>]+)/.exec(rawBody);
    const tagName = (nameMatch?.[1] ?? "").toLowerCase();
    if (!rawBody.startsWith("/") && RAW_HTML_TAGS.has(tagName)) {
      if (/\/\s*$/.test(rawBody)) {
        return `Self-closing JSX <${tagName} /> is not valid HTML; write <${tagName}></${tagName}>`;
      }
      i = findClosingRawTag(source, tagName, j + 1);
      continue;
    }
    i = j + 1;
  }
  return null;
}

/** Names starting with @ are parts that only make sense together. `compose` turns them into one property. */
const READERS: Readonly<Record<string, Reader>> = {
  ...Object.fromEntries(Object.entries(sideMap).flatMap(([key, sides]) => [
    [`p${key}`, spaced(sides.map((side) => `padding-${side}`))],
    [`m${key}`, spaced(sides.map((side) => `margin-${side}`), false, true)],
    [key ? `border-${key}` : "border", border(sides)],
  ])),
  ...Object.fromEntries(Object.entries(cornerMap).map(([key, corners]) => [key ? `rounded-${key}` : "rounded", ((value) => {
    const sizes = Object.fromEntries(Object.entries(RADII).map(([size, name]) => [name, size]));
    const text = value === null ? "4px" : pick({ ...sizes, none: "0px", full: "9999px" }, value);
    return text ? all(corners.map((corner) => `border-${corner}-radius`), text) : null;
  }) satisfies Reader])),
  gap: spaced(["row-gap", "column-gap"]), "gap-x": spaced(["column-gap"]), "gap-y": spaced(["row-gap"]),
  w: many(["width"], (value) => length(value, true) ?? container(value)), h: spaced(["height"], true, true), size: spaced(["width", "height"], true, true),
  "min-w": many(["min-width"], (value) => length(value, true) ?? container(value)), "min-h": spaced(["min-height"], true, true),
  "max-w": many(["max-width"], (value) => (value.text === "none" ? "none" : value.text === "prose" ? "65ch" : container(value) ?? length(value, true))),
  "max-h": many(["max-height"], (value) => (value.text === "none" ? "none" : length(value, true))),
  basis: many(["flex-basis"], (value) => (value.text === "auto" ? "auto" : length(value, true) ?? container(value))),
  inset: spaced(SIDES, true, true), "inset-x": spaced(["left", "right"], true, true), "inset-y": spaced(["top", "bottom"], true, true),
  top: spaced(["top"], true, true), right: spaced(["right"], true, true), bottom: spaced(["bottom"], true, true), left: spaced(["left"], true, true), start: spaced(["left"], true, true), end: spaced(["right"], true, true),
  text: (value, context) => {
    if (!value) return null;
    const size = !value.arbitrary && Object.hasOwn(TEXT, value.text) ? TEXT[value.text] : undefined;
    if (!size && !isLength(value)) return one("color", color)(value, context);
    const height = value.modifier === null ? (size ? String(size[1]) : null) : READERS.leading!(readValue(value.modifier, false), context)?.["line-height"];
    if (value.modifier !== null && !height) return null;
    return { "font-size": size ? `${size[0]}px` : value.text, ...(height ? { "@line-height": height } : {}) };
  },
  font: (value) => {
    if (!value) return null;
    if (value.arbitrary) return { [value.hint === "family-name" || (value.hint !== "weight" && value.hint !== "number" && !/^(\d+$|var\()/.test(value.text)) ? "font-family" : "font-weight"]: value.text };
    return Object.hasOwn(FONTS, value.text) ? { "font-family": FONTS[value.text]! } : null;
  },
  leading: one("line-height", (value) => pick(LEADING, value) ?? length(value)), tracking: one("letter-spacing", (value) => pick(TRACKING, value)),
  bg: (value, context) => {
    if (value?.arbitrary && (/^(image|url)$/.test(value.hint) || (!value.hint && /gradient\(|^url\(/i.test(value.text)))) return { "background-image": value.text };
    if (value?.arbitrary && /^(length|size|position)$/.test(value.hint)) return { [value.hint === "position" ? "background-position" : "background-size"]: value.text };
    return one("background-color", color)(value, context);
  },
  "bg-linear": (value) => gradientTo(value), "bg-gradient": (value) => gradientTo(value),
  from: one("@from", color), via: one("@via", color), to: one("@to", color),
  shadow: one("@shadow", (value) => (value.text === "none" ? "none" : value.text === "inner" ? "inset 0 2px 4px 0 rgb(0 0 0 / 0.05)" : value.arbitrary && /^(#|rgb|hsl|okl|color|var\()/.test(value.text) ? null : pick(SHADOWS, value))),
  ring: (value, context) => {
    if (value && !value.arbitrary && value.text === "inset") return { "@ring-inset": "inset " };
    const width = value === null ? "1px" : isLength(value) ? value.text : /^\d+$/.test(value.text) ? `${value.text}px` : null;
    return width ? { "@ring-width": width } : one("@ring-color", color)(value, context);
  },
  opacity: one("opacity", (value) => (value.arbitrary ? value.text : /^\d+(\.\d+)?$/.test(value.text) ? String(Number(value.text) / 100) : null)),
  z: one("z-index", (value) => (value.text === "auto" ? "auto" : integer(value))), order: one("order", (value) => (Object.hasOwn(ORDER_WORDS, value.text) ? ORDER_WORDS[value.text]! : integer(value))),
  flex: one("flex", integer), grow: (value) => (value ? one("flex-grow", integer)(value, NOTHING) : { "flex-grow": "1" }), shrink: (value) => (value ? one("flex-shrink", integer)(value, NOTHING) : { "flex-shrink": "1" }),
  "grid-cols": track("grid-template-columns"), "grid-rows": track("grid-template-rows"), "col-span": span("grid-column"), "row-span": span("grid-row"),
  col: one("grid-column", (value) => (value.arbitrary || value.text === "auto" ? value.text : null)), row: one("grid-row", (value) => (value.arbitrary || value.text === "auto" ? value.text : null)),
  "col-start": one("grid-column-start", integer), "col-end": one("grid-column-end", integer), "row-start": one("grid-row-start", integer), "row-end": one("grid-row-end", integer),
  "auto-cols": one("grid-auto-columns", (value) => (value.arbitrary ? value.text : null)), "auto-rows": one("grid-auto-rows", (value) => (value.arbitrary ? value.text : null)),
  aspect: one("aspect-ratio", (value) => (value.arbitrary ? value.text : /^\d+$/.test(value.text) && /^\d+$/.test(value.modifier ?? "") ? `${value.text} / ${value.modifier}` : null)),
  object: one("object-position", (value) => (value.arbitrary ? value.text : null)),
  fill: one("fill", color), stroke: (value, context) => (value && (/^(length|number|percentage)$/.test(value.hint) || /^[\d.]+(px)?$/.test(value.text)) ? { "stroke-width": value.text } : one("stroke", color)(value, context)),
  rotate: one("rotate", (value) => (value.arbitrary ? value.text : /^\d+(\.\d+)?$/.test(value.text) ? `${value.negative ? "-" : ""}${value.text}deg` : null)),
  scale: one("scale", (value) => (value.arbitrary ? value.text : /^\d+(\.\d+)?$/.test(value.text) ? String((value.negative ? -1 : 1) * Number(value.text) / 100) : null)),
  "translate-x": one("@translate-x", (value) => length(value, true)), "translate-y": one("@translate-y", (value) => length(value, true)), translate: many(["@translate-x", "@translate-y"], (value) => length(value, true)),
  blur: (value) => (value ? one("filter", (item) => { const size = pick(BLURS, item); return size && `blur(${size})`; })(value, NOTHING) : { filter: "blur(8px)" }),
  "backdrop-blur": (value) => (value ? one("backdrop-filter", (item) => { const size = pick(BLURS, item); return size && `blur(${size})`; })(value, NOTHING) : { "backdrop-filter": "blur(8px)" }),
  "line-clamp": (value) => { const lines = value && integer(value); return lines ? { overflow: "hidden", display: "-webkit-box", "-webkit-box-orient": "vertical", "-webkit-line-clamp": lines } : null; },
  "underline-offset": one("text-underline-offset", (value) => (value.arbitrary || value.text === "auto" ? value.text : /^\d+$/.test(value.text) ? `${value.text}px` : null)),
  decoration: (value, context) => (value && !value.arbitrary && /^\d+$/.test(value.text) ? { "text-decoration-thickness": `${value.text}px` } : value && isLength(value) ? { "text-decoration-thickness": value.text } : one("text-decoration-color", color)(value, context)),
  indent: spaced(["text-indent"]), cursor: one("cursor", (value) => value.text),
};
const NOTHING: Context = { tokens: {}, own: {} };

function container(value: Value): string | null {
  if (value.text === "auto" && !value.arbitrary) return "auto";
  return !value.arbitrary && value.modifier === null && Object.hasOwn(CONTAINERS, value.text) ? `${CONTAINERS[value.text]}px` : null;
}

function gradientTo(value: Value | null): Styles | null {
  if (!value || value.modifier !== null) return null;
  const words: Styles = { t: "top", b: "bottom", l: "left", r: "right" };
  const to = /^to-([tb]?)([lr]?)$/.exec(value.text);
  if (to && (to[1] || to[2])) return { "@direction": `to ${[to[1], to[2]].filter(Boolean).map((letter) => words[letter!]).join(" ")} in oklab` };
  if (value.arbitrary) return { "@direction": value.text };
  return /^\d+$/.test(value.text) ? { "@direction": `${value.negative ? "-" : ""}${value.text}deg in oklab` } : null;
}

/** Each group sets one trait of numerals, in the order in which CSS lists them. */
const NUMERALS = [["ordinal"], ["slashed-zero"], ["lining-nums", "oldstyle-nums"], ["proportional-nums", "tabular-nums"], ["diagonal-fractions", "stacked-fractions"]] as const;

const WORDS = new Map<string, Styles>([
  ["shadow", { "@shadow": SHADOWS.sm! }],
  ["truncate", { overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }],
  ["break-words", { "overflow-wrap": "break-word" }], ["fixed", { position: "fixed" }], ["sticky", { position: "sticky" }],
  ["min-w-auto", { "min-width": "auto" }], ["flex-grow", { "flex-grow": "1" }], ["flex-grow-0", { "flex-grow": "0" }], ["flex-shrink", { "flex-shrink": "1" }], ["flex-shrink-0", { "flex-shrink": "0" }],
  ...["solid", "dashed", "dotted", "double", "none"].map((style): [string, Styles] => [`border-${style}`, all(SIDES.map((side) => `border-${side}-style`), style)]),
  ...NUMERALS.flatMap((group, i) => group.map((word): [string, Styles] => [word, { [`@numerals-${i}`]: word }])),
]);
for (const [property, words] of Object.entries(KEYWORDS)) {
  if (property === "text-decoration-line") continue;
  for (const [value, name] of Object.entries(words)) if (!WORDS.has(name)) WORDS.set(name, property === "overflow" ? { "overflow-x": value, "overflow-y": value } : { [property]: value });
}

/** Reads one class without its variants. `between` marks styles for the children, as `space-y-4` gives them. */
function readUtility(name: string, context: Context): { styles: Styles; between?: true } | null {
  const declared = /^\[([a-z-]+):(.+)\]$/s.exec(name);
  if (declared) return { styles: { [declared[1]!]: unbracket(declared[2]!) } };
  const word = WORDS.get(name);
  if (word) return { styles: word };
  const apart = /^(-?)(space|divide)-(x|y)(?:-(.+))?$/.exec(name);
  if (apart) {
    const [, minus, kind, axis, rest] = apart;
    const side = axis === "x" ? "right" : "bottom";
    const styles = READERS[kind === "space" ? `m${side[0]}` : `border-${side[0]}`]!(rest ? readValue(rest, minus === "-") : null, context);
    return styles && rest !== "reverse" ? { styles, between: true } : null;
  }
  if (name.startsWith("divide-")) {
    const styles = border(SIDES)(readValue(name.slice(7), false), context);
    return styles && { styles, between: true };
  }
  const negative = name.startsWith("-");
  const text = negative ? name.slice(1) : name;
  if (!negative && Object.hasOwn(READERS, text)) {
    const styles = READERS[text]!(null, context);
    return styles && { styles };
  }
  const bracket = text.search(/[[(]/);
  for (let at = text.lastIndexOf("-", bracket < 0 ? undefined : bracket); at > 0; at = text.lastIndexOf("-", at - 1)) {
    const prefix = text.slice(0, at);
    if (!Object.hasOwn(READERS, prefix)) continue;
    const value = readValue(text.slice(at + 1), negative);
    const styles = value && value.text !== "" ? READERS[prefix]!(value, context) : null;
    if (styles) return { styles };
  }
  return null;
}

function splitVariants(name: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const char of name) {
    if (char === "[" || char === "(") depth += 1;
    if (char === "]" || char === ")") depth -= 1;
    if (char === ":" && depth === 0) parts.push("");
    else parts[parts.length - 1] += char;
  }
  return parts;
}

/** Broad utilities come before narrow ones, as in Tailwind's own style sheet: `p-4` never hides `px-2`. */
const breadth = (styles: Styles) => Object.keys(styles).reduce((sum, name) => sum + 1 + (COVERS[name]?.length ?? 0), 0);

/** The order in which Tailwind writes utilities that set the same property. The last one wins, wherever it stands in the class. */
function compareNames(a: string, b: string): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const [x, y] = [/^\d+/.exec(a.slice(i, i + 16))?.[0], /^\d+/.exec(b.slice(i, i + 16))?.[0]];
    if (x && y && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (a[i] !== b[i]) return a.charCodeAt(i) - b.charCodeAt(i);
  }
  return a.length - b.length;
}

/** Classes for two corners overlap at one. Tailwind sorts them by the corners they set, in clockwise order. */
function compareCorners(a: Styles, b: Styles): number {
  const [x, y] = [a, b].map((styles) => Object.keys(styles).map((name) => CORNERS.findIndex((corner) => name === `border-${corner}-radius`)));
  const at = x!.findIndex((corner, i) => corner !== y![i]);
  return at < 0 || x!.includes(-1) || y!.includes(-1) ? 0 : x![at]! - y![at]!;
}

interface ClassStyles {
  readonly styles: Styles;
  readonly between: Styles;
  readonly unknown: string[];
}

function readClasses(classes: string, context: Context, width: number | undefined): ClassStyles {
  const found: { name: string; styles: Styles; between?: true; rank: number; breadth: number }[] = [];
  const unknown: string[] = [];
  for (const name of classes.split(/\s+/).filter(Boolean)) {
    const variants = splitVariants(name);
    const last = variants.pop()!;
    const screens = variants.map((variant) => (Object.hasOwn(BREAKPOINTS, variant) ? BREAKPOINTS[variant]! : null));
    const utility = name.length > 4000 || screens.includes(null) || (screens.length > 0 && width === undefined) ? null : readUtility(last.replace(/^!|!$/g, ""), context);
    if (!utility) unknown.push(name.slice(0, 80));
    else if (screens.every((least) => width! >= least!)) found.push({ ...utility, name: last, rank: Math.max(0, ...screens.map(Number)) + (/^!|!$/.test(last) ? 1e6 : 0), breadth: breadth(utility.styles) });
  }
  found.sort((a, b) => a.rank - b.rank || b.breadth - a.breadth || compareCorners(a.styles, b.styles) || compareNames(a.name, b.name));
  const styles: Styles = {};
  const between: Styles = {};
  for (const item of found) lay(item.between ? between : styles, item.styles);
  return { styles, between, unknown };
}

/** Turns the parts that were collected under @ names into real properties. */
function compose(parts: Styles): Styles {
  const styles: Styles = {};
  for (const [name, value] of Object.entries(parts)) if (!name.startsWith("@")) styles[name] = value;
  // As in Tailwind, a leading class wins over the line height of any text size, also of one at a wider screen.
  if (parts["@line-height"]) styles["line-height"] ??= parts["@line-height"];
  if (parts["@direction"] && (parts["@from"] || parts["@to"])) {
    const stops = [parts["@from"] ?? "transparent", ...(parts["@via"] ? [parts["@via"]] : []), parts["@to"] ?? "transparent"];
    styles["background-image"] = `linear-gradient(${[parts["@direction"], ...stops].join(", ")})`;
  }
  const ring = parts["@ring-width"] ? `${parts["@ring-inset"] ?? ""}0 0 0 ${parts["@ring-width"]} ${parts["@ring-color"] ?? "currentcolor"}` : null;
  if (ring || parts["@shadow"]) styles["box-shadow"] = [ring, parts["@shadow"] === "none" && ring ? null : parts["@shadow"]].filter(Boolean).join(", ");
  const numerals = NUMERALS.flatMap((_, i) => parts[`@numerals-${i}`] ?? []);
  if (numerals.length > 0) styles["font-variant-numeric"] = numerals.join(" ");
  if (parts["@translate-x"] || parts["@translate-y"]) styles.translate = `${parts["@translate-x"] ?? "0px"} ${parts["@translate-y"] ?? "0px"}`;
  return styles;
}

/** One declaration as longhands, so that layers of styles can be merged side by side. */
function longhands(name: string, value: string, tokens: TokenMap): Styles {
  const known = (part: string) => resolveTokenValue(part, tokens) ?? part;
  const edge = /^border(?:-(top|right|bottom|left))?(?:-(width|style|color))?$/.exec(name);
  if (edge) {
    const sides = edge[1] ? [edge[1]] : SIDES;
    if (edge[2]) {
      const values = edge[1] ? [value] : fourSides(value);
      return Object.fromEntries(sides.map((side, i) => [`border-${side}-${edge[2]}`, values[i]!]));
    }
    const parts = splitTopLevel(value, " ");
    const width = parts.find((part) => part.startsWith("$") && toPx(known(part)) !== null);
    const { width: read, style, color: paint } = parseBorder(width ? `0px ${parts.filter((part) => part !== width).join(" ")}` : parts.length === 1 && value.startsWith("$") ? `0px solid ${value}` : value);
    const found = /^(none|hidden)$/i.test(style!) ? "0px" : width ?? read!;
    return Object.assign({}, ...sides.map((side) => ({ [`border-${side}-width`]: found, [`border-${side}-style`]: style!, ...(paint ? { [`border-${side}-color`]: paint } : {}) })));
  }
  if (name === "border-radius" && !value.includes("/")) return Object.fromEntries(CORNERS.map((corner, i) => [`border-${corner}-radius`, fourSides(value)[i]!]));
  if (name === "gap" || name === "overflow") {
    const [first = value, second = first] = splitTopLevel(value, " ");
    return name === "gap" ? { "row-gap": first, "column-gap": second } : { "overflow-x": first, "overflow-y": second };
  }
  if (name === "background" && value.startsWith("$") && /gradient\(|url\(/i.test(known(value))) return { "background-image": value };
  if (name === "background" && !/gradient\(|url\(/i.test(value)) return splitTopLevel(value, " ").length === 1 && value !== "none" ? { "background-color": value, "background-image": "none" } : { background: value };
  return { [name]: value };
}

/** The shortest form a person would write: one `gap`, one `border-width`, `border-bottom` for a single line. */
function compact(styles: Styles): Styles {
  const result = { ...styles };
  const fold = (names: readonly string[], to: string, join: (values: string[]) => string | null = () => null) => {
    const values = names.map((name) => result[name]);
    if (values.some((value) => value === undefined)) return;
    const text = values.every((value) => value === values[0]) ? values[0]! : join(values as string[]);
    if (text === null) return;
    const entries = Object.entries(result).flatMap(([name, value]): [string, string][] => (name === names[0] ? [[to, text]] : names.includes(name) ? [] : [[name, value]]));
    for (const name of Object.keys(result)) delete result[name];
    Object.assign(result, Object.fromEntries(entries));
  };
  const edge = (side: string, part: string) => `border-${side}-${part}`;
  const drawn = SIDES.filter((side) => result[edge(side, "width")] !== undefined);
  for (const side of SIDES) {
    if (drawn.length > 0 && !drawn.includes(side)) for (const part of ["style", "color"]) delete result[edge(side, part)];
  }
  if (drawn.length > 0 && drawn.every((side) => toPx(result[edge(side, "width")]) === 0)) for (const side of SIDES) for (const part of ["width", "style", "color"]) delete result[edge(side, part)];
  else for (const side of drawn) result[edge(side, "style")] ??= "solid";
  const even = ["width", "style", "color"].every((part) => new Set(SIDES.map((side) => result[edge(side, part)])).size === 1);
  if (even || drawn.length === 0) for (const part of ["width", "style", "color"]) fold(SIDES.map((side) => edge(side, part)), `border-${part}`);
  else for (const side of drawn) {
    const parts = ["width", "style", "color"].map((part) => edge(side, part)).filter((name) => result[name] !== undefined);
    if (!result[edge(side, "width")]!.startsWith("$")) fold(parts, `border-${side}`, (values) => values.join(" "));
  }
  fold(CORNERS.map((corner) => `border-${corner}-radius`), "border-radius", (values) => values.join(" "));
  fold(["row-gap", "column-gap"], "gap");
  fold(["overflow-x", "overflow-y"], "overflow");
  return result;
}

/** Tailwind classes as styles, without a document. Classes that say nothing about a still picture are listed in `unknown`. */
export function tailwindStyles(classes: string, options: Pick<ImportOptions, "tokens" | "width"> = {}): { readonly styles: Record<string, string>; readonly unknown: readonly string[] } {
  const context: Context = { tokens: options.tokens ?? {}, own: {} };
  const { styles, unknown } = readClasses(classes, context, options.width);
  const result: Styles = {};
  for (const [name, value] of Object.entries(compose(styles))) lay(result, longhands(name, linkVars(value, context), context.tokens));
  return { styles: compact(result), unknown };
}

/** Fills in the custom properties that the pasted code defines, and turns those of the document into token references. */
function linkVars(value: string, { tokens, own }: Context): string {
  if (!value.includes("var(") || value.length > 4000) return value;
  return replaceVars(value, (name, fallback) => {
    const local = Object.hasOwn(own, name) ? own[name]! : null;
    if (Object.hasOwn(tokens, name) && (local === null || resolveTokenValue(local, tokens) === resolveTokenValue(`$${name}`, tokens))) return `$${name}`;
    return local ?? fallback ?? `var(--${name})`;
  });
}

/** The custom properties one element defines, on top of those around it. As in CSS, they may refer to each other in any order. */
function resolveDefinitions(defined: Styles, outer: Styles, tokens: TokenMap): Styles {
  if (Object.keys(defined).length === 0) return outer;
  const own: Styles = { ...outer };
  const names = Object.keys(defined).slice(0, MAX_DEFINITIONS);
  const open = new Set(names);
  const resolve = (name: string): void => {
    if (!open.delete(name)) return;
    const value = defined[name]!;
    delete own[name];
    if (value.length > 1000) return;
    replaceVars(value, (used) => { resolve(used); return ""; });
    const text = linkVars(value, { tokens, own });
    if (text.length <= 1000) own[name] = text;
  };
  for (const name of names) resolve(name);
  return own;
}

/** Elements that only wrap a page give up their place to what they hold. */
function unwrap(children: readonly HtmlChild[]): HtmlChild[] {
  return children.flatMap((child) => (typeof child !== "string" && (child.tag === "html" || child.tag === "head") ? unwrap(child.children) : [child]));
}

const isInline = (child: HtmlChild | undefined) => typeof child === "string" || (child !== undefined && INLINE.has(child.tag));

/** What one import shares between all its layers. */
interface Job {
  readonly options: ImportOptions;
  readonly tokens: TokenMap;
  readonly dropped: string[];
  readonly unknown: Set<string>;
}

/** Where an element stands: the custom properties around it, the styles its parent spreads, and whether that is a flex or grid box. */
interface Place {
  readonly own: Styles;
  readonly between: Styles;
  readonly boxed: boolean;
}

/** Sends declarations one by one through the sanitizer, so that a bad one never takes a good one with it. */
function checkStyles(declarations: Iterable<readonly [string, string]>, job: Job, context: Context, where: string): Styles {
  const result: Styles = {};
  for (const [name, value] of declarations) {
    if (value.replace(/url\([^()]*\)/g, "").length > 4000) {
      job.dropped.push(`style ${name.slice(0, 60)} on ${where}: too long`);
      continue;
    }
    for (const [part, text] of Object.entries(longhands(name, linkVars(value, context), job.tokens))) {
      for (const [key, item] of Object.entries(sanitizeStyles({ [part]: text }, job.dropped, where))) {
        if (item === null) delete result[key];
        else lay(result, { [key]: item });
      }
    }
  }
  return result;
}

/** The styles of one element from its parent's spread, its classes and its inline style, in rising order. */
function readStyles(element: HtmlElement, place: Place, job: Job, where: string): { styles: Styles; between: Styles; context: Context } {
  const { class: classes, classname, style } = element.attrs;
  const classText = [classes, classname].filter((part): part is string => Boolean(part && part.trim())).join(" ");
  const inline = splitTopLevel(oneLine(style ?? ""), ";").flatMap((part) => Object.entries(parseDeclarations(part)));
  const defined: Styles = {};
  for (const [, name, value] of classText.matchAll(/(?:^|\s)\[--([\w-]+):(\S*)\](?=\s|$)/g)) defined[name!] = unbracket(value!);
  for (const [name, value] of inline) if (name.startsWith("--")) defined[name.slice(2)] = value;
  if (Object.keys(defined).length > MAX_DEFINITIONS) job.dropped.push(`custom properties on ${where}: more than ${MAX_DEFINITIONS}`);
  const context: Context = { tokens: job.tokens, own: resolveDefinitions(defined, place.own, job.tokens) };
  const read = readClasses(classText.replace(/(^|\s)\[--[\w-]+:\S*\](?=\s|$)/g, "$1"), context, job.options.width);
  for (const name of read.unknown) job.unknown.add(name);
  const layers = [Object.entries(compose(place.between)), Object.entries(compose(read.styles)), inline.filter(([name]) => !name.startsWith("--"))];
  const styles = compact(layers.reduce<Styles>((base, layer) => lay(base, checkStyles(layer, job, context, where)), {}));
  if (styles["background-image"] === "none") delete styles["background-image"];
  return { styles, between: read.between, context };
}

function convert(element: HtmlElement, place: Place, job: Job): LayerTreeInput | UseInput {
  if (job.options.uses && element.tag === USE_TAG) return readUse(element);
  const where = `<${element.tag.slice(0, 60)}>`;
  const { styles, between, context } = readStyles(element, place, job, where);
  const { class: _class, classname: _classname, style: _style, hidden, ...attrs } = element.attrs;
  // Asks the sanitizer what it would store, because it also joins links that are broken up by invisible characters.
  if (element.tag === "a" && !job.options.keepLinks && /^https?:/i.test(sanitizeAttrs("a", { href: attrs.href ?? null }, [], where).href ?? "")) {
    job.dropped.push(`attribute href on ${where}: external link ${attrs.href!.replace(/\s+/g, " ").slice(0, 60)}`);
    delete attrs.href;
  }
  if (isSvgTag(element.tag)) for (const [name, value] of Object.entries(attrs)) attrs[name] = linkVars(value, context);
  const body = element.tag === "body";
  const name = attrs["data-name"] ?? attrs["aria-label"] ?? (body ? "Page" : undefined);
  // Strip all data-* attributes (e.g. data-hx-on, data-x-init, data-bs-html) so framework directives cannot enter exports.
  for (const key of Object.keys(attrs)) {
    if (key.startsWith("data-")) {
      if (key !== "data-name") job.dropped.push(`attribute ${key.slice(0, 60)} on ${where}: data-* attributes are stripped`);
      delete attrs[key];
    }
  }
  const inside: Place = { own: context.own, between, boxed: /flex|grid/.test(styles.display ?? "") };
  return { tag: body ? "div" : element.tag, styles, attrs, ...(name ? { name } : {}), ...(hidden !== undefined ? { hidden: true } : {}), ...convertContent(element, place.boxed, inside, job) };
}

/** Text or child layers. A blank between two inline parts is a visible space, elsewhere it is only indentation. */
function convertContent(element: HtmlElement, boxed: boolean, inside: Place, job: Job): Pick<LayerTreeInput, "text" | "children"> {
  const svg = isSvgTag(element.tag);
  const keepSpace = element.tag === "pre" || element.tag === "textarea";
  const squeeze = (text: string) => (keepSpace ? text : text.replace(/[ \t\n\r\f]+/g, " "));
  const source = element.children;
  const isGap = (i: number) => !inside.boxed && !svg && i > 0 && isInline(source[i - 1]) && isInline(source[i + 1]);
  const written = job.options.uses ? element.attrs[KEEP_TEXT] : undefined;
  if (written !== undefined && source.length === 0) return { text: written };
  const parts = source.filter((child, i) => typeof child !== "string" || keepSpace || child.trim() !== "" || isGap(i));
  if (parts.length === 0) return {};
  if (parts.every((part) => typeof part === "string")) {
    const text = squeeze(parts.join(""));
    return { text: keepSpace || (INLINE.has(element.tag) && !boxed) ? text : text.trim() };
  }
  const lastElement = parts.findLastIndex((part) => typeof part !== "string");
  return {
    children: parts.map((part, i) => {
      if (typeof part !== "string") return convert(part, i < lastElement ? inside : { ...inside, between: {} }, job);
      let text = squeeze(part);
      if (i === 0 || inside.boxed) text = text.trimStart();
      if (i === parts.length - 1 || inside.boxed) text = text.trimEnd();
      return { tag: svg ? "tspan" : "span", text };
    }),
  };
}

/** Turns pasted HTML with inline styles or Tailwind classes into checked layers. Rejects JSX expressions/fragments. Nothing in it ever runs or loads. */
export function importHtml(html: string, options: ImportOptions = {}): ImportResult {
  if (typeof html !== "string" || html.length > MAX_SOURCE) return { root: null, nodes: [], dropped: ["html: not a text of reasonable size"] };
  const jsxReason = detectJsxSyntax(html);
  if (jsxReason) return { root: null, nodes: [], dropped: [jsxReason] };
  const job: Job = { options, tokens: options.tokens ?? {}, dropped: [], unknown: new Set() };
  const outside: Place = { own: {}, between: {}, boxed: true };
  const tops = unwrap(parseHtml(html)).filter((child) => typeof child !== "string" || child.trim() !== "")
    .map((child): LayerTreeInput | UseInput => (typeof child === "string" ? { tag: "p", text: child.replace(/\s+/g, " ").trim() } : convert(child, outside, job)));
  // One call for all of them, so that the sanitizer's limit on layers counts the whole paste.
  const [box] = sanitizeInput({ tag: "div", name: "Imported", children: tops }, job.dropped, job.options.uses) as [CleanNode];
  for (const name of job.unknown) job.dropped.push(`class ${name}: not supported`);
  const nodes = box.children;
  return { root: nodes.length === 0 ? null : nodes.length === 1 ? nodes[0]! : box, nodes, dropped: job.dropped };
}
