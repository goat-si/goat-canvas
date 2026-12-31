import { splitTopLevel } from "./css.ts";

type Rules = Readonly<Record<string, string>>;

const KEYWORDS: Readonly<Record<string, Rules>> = {
  display: { flex: "flex", "inline-flex": "inline-flex", grid: "grid", "inline-grid": "inline-grid", block: "block", inline: "inline", "inline-block": "inline-block", none: "hidden", contents: "contents", table: "table" },
  position: { relative: "relative", absolute: "absolute", static: "static" },
  "flex-direction": { row: "flex-row", column: "flex-col", "row-reverse": "flex-row-reverse", "column-reverse": "flex-col-reverse" },
  "flex-wrap": { wrap: "flex-wrap", nowrap: "flex-nowrap", "wrap-reverse": "flex-wrap-reverse" },
  "align-items": { center: "items-center", "flex-start": "items-start", "flex-end": "items-end", stretch: "items-stretch", baseline: "items-baseline" },
  "align-self": { center: "self-center", "flex-start": "self-start", "flex-end": "self-end", stretch: "self-stretch", auto: "self-auto" },
  "justify-content": { center: "justify-center", "flex-start": "justify-start", "flex-end": "justify-end", "space-between": "justify-between", "space-around": "justify-around", "space-evenly": "justify-evenly" },
  "text-align": { left: "text-left", center: "text-center", right: "text-right", justify: "text-justify" },
  "font-weight": { "100": "font-thin", "200": "font-extralight", "300": "font-light", "400": "font-normal", normal: "font-normal", "500": "font-medium", "600": "font-semibold", "700": "font-bold", bold: "font-bold", "800": "font-extrabold", "900": "font-black" },
  "font-style": { italic: "italic", normal: "not-italic" },
  "text-transform": { uppercase: "uppercase", lowercase: "lowercase", capitalize: "capitalize", none: "normal-case" },
  "text-decoration": { underline: "underline", "line-through": "line-through", none: "no-underline" },
  "white-space": { nowrap: "whitespace-nowrap", "pre-line": "whitespace-pre-line", "pre-wrap": "whitespace-pre-wrap", pre: "whitespace-pre", normal: "whitespace-normal" },
  overflow: { hidden: "overflow-hidden", auto: "overflow-auto", visible: "overflow-visible", scroll: "overflow-scroll" },
  "object-fit": { cover: "object-cover", contain: "object-contain", fill: "object-fill", none: "object-none" },
  "border-style": { solid: "border-solid", dashed: "border-dashed", dotted: "border-dotted", double: "border-double", none: "border-none" },
  flex: { "1": "flex-1", "1 1 0": "flex-1", "1 1 0%": "flex-1", none: "flex-none", auto: "flex-auto" },
  "flex-grow": { "1": "grow", "0": "grow-0" },
  "flex-shrink": { "1": "shrink", "0": "shrink-0" },
  fill: { none: "fill-none" },
  "word-break": { "keep-all": "break-keep", "break-all": "break-all" },
};

const SPACED: Readonly<Record<string, string>> = {
  width: "w", height: "h", "min-width": "min-w", "min-height": "min-h", "max-width": "max-w", "max-height": "max-h", gap: "gap", "row-gap": "gap-y",
  "column-gap": "gap-x", top: "top", right: "right", bottom: "bottom", left: "left", "flex-basis": "basis",
};
const ARBITRARY: Readonly<Record<string, string>> = {
  "background-color": "bg", color: "text", "font-size": "text", "line-height": "leading", "letter-spacing": "tracking", "border-color": "border",
  "z-index": "z", "aspect-ratio": "aspect", fill: "fill",
};
const RADII: Rules = { "2px": "rounded-xs", "4px": "rounded-sm", "6px": "rounded-md", "8px": "rounded-lg", "12px": "rounded-xl", "16px": "rounded-2xl", "24px": "rounded-3xl" };

/** A value inside square brackets: spaces become underscores, real underscores are escaped. */
const bracket = (value: string) => `[${value.replace(/_/g, "\\_").replace(/\s*,\s*/g, ",").replace(/\s+/g, "_")}]`;
const arbitrary = (property: string, value: string) => `[${property}:${bracket(value).slice(1)}`;

function spacing(prefix: string, value: string): string {
  const px = /^(-?)(\d+(?:\.\d+)?)px$/.exec(value);
  if (value === "0" || value === "0px") return `${prefix}-0`;
  if (value === "auto" && /^(-?m|basis|w|h|top|left|right|bottom)/.test(prefix)) return `${prefix}-auto`;
  if (value === "100%") return `${prefix}-full`;
  if (px) {
    const amount = Number(px[2]);
    if (amount === 1) return `${px[1]}${prefix}-px`;
    if (amount % 2 === 0 && amount <= 384) return `${px[1]}${prefix}-${amount / 4}`;
  }
  return `${prefix}-${bracket(value)}`;
}

/** Four sides as the shortest set of classes: p-4, px-4 py-2, or one class per side. */
function sides(prefix: string, values: readonly (string | undefined)[]): string[] {
  const [top, right, bottom, left] = values;
  if (top !== undefined && top === right && top === bottom && top === left) return [spacing(prefix, top)];
  const found: string[] = [];
  if (left !== undefined && left === right) found.push(spacing(`${prefix}x`, left));
  else found.push(...(right !== undefined ? [spacing(`${prefix}r`, right)] : []), ...(left !== undefined ? [spacing(`${prefix}l`, left)] : []));
  if (top !== undefined && top === bottom) found.push(spacing(`${prefix}y`, top));
  else found.push(...(top !== undefined ? [spacing(`${prefix}t`, top)] : []), ...(bottom !== undefined ? [spacing(`${prefix}b`, bottom)] : []));
  return found;
}

export function toTailwind(styles: Rules): string[] {
  const classes: string[] = [];
  for (const [prefix, name] of [["p", "padding"], ["m", "margin"]] as const) {
    classes.push(...sides(prefix, ["top", "right", "bottom", "left"].map((side) => styles[`${name}-${side}`])));
  }
  const box: string[] = [];
  for (const [property, value] of Object.entries(styles)) {
    if (/^(padding|margin)-/.test(property)) continue;
    const words = KEYWORDS[property];
    const keyword = words && Object.hasOwn(words, value) ? words[value] : undefined;
    if (keyword) box.push(keyword);
    else if (SPACED[property]) box.push(spacing(SPACED[property], value));
    else if (property === "border-radius" && /^9{3,5}px$/.test(value)) box.push("rounded-full");
    else if (property === "border-radius" && splitTopLevel(value, " ").length === 1) box.push((Object.hasOwn(RADII, value) && RADII[value]) || `rounded-${bracket(value)}`);
    else if (property === "border-width" && /^\d+px$/.test(value)) box.push(value === "1px" ? "border" : `border-${bracket(value)}`);
    else if (property === "box-shadow") box.push(value === "none" ? "shadow-none" : arbitrary(property, value));
    else if (property === "opacity" && /^(0|1|0?\.\d{1,2})$/.test(value)) box.push(`opacity-${Math.round(Number(value) * 100)}`);
    else if (ARBITRARY[property] && !/^(inherit|initial|unset)$/.test(value)) {
      const typed = property === "color" || property === "border-color" ? /^(#|rgb|hsl|oklch|oklab|lab|lch|color)/i.test(value) : property !== "font-size" || /^[\d.]+(px|rem|em|%)$/.test(value);
      box.push(typed ? `${ARBITRARY[property]}-${bracket(value)}` : arbitrary(property, value));
    } else box.push(arbitrary(property, value));
  }
  return [...box, ...classes];
}
