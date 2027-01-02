import type { StyleInput } from "./types.ts";

const PROPERTIES = new Set(
  `accent-color align-content align-items align-self appearance aspect-ratio backdrop-filter backface-visibility
  background-attachment background-blend-mode background-clip background-color background-image background-origin
  background-position background-position-x background-position-y background-repeat background-size
  border-top border-right border-bottom border-left border-width border-style border-color
  border-top-width border-right-width border-bottom-width border-left-width
  border-top-style border-right-style border-bottom-style border-left-style
  border-top-color border-right-color border-bottom-color border-left-color
  border-radius border-top-left-radius border-top-right-radius border-bottom-left-radius border-bottom-right-radius
  border-collapse border-spacing bottom box-shadow box-sizing caption-side clip-path clip-rule color column-gap column-count
  column-width columns cursor direction display fill fill-opacity fill-rule filter flex flex-basis flex-direction flex-flow
  flex-grow flex-shrink flex-wrap float clear font-family font-feature-settings font-kerning font-size font-stretch font-style
  font-variant font-variant-numeric font-variation-settings font-weight gap grid-area grid-auto-columns grid-auto-flow
  grid-auto-rows grid-column grid-column-end grid-column-start grid-row grid-row-end grid-row-start grid-template-areas
  grid-template-columns grid-template-rows height hyphens inset isolation justify-content justify-items justify-self left
  letter-spacing line-break line-height list-style-position list-style-type margin-bottom margin-left margin-right margin-top
  mask-image mask-position mask-repeat mask-size max-height max-width min-height min-width mix-blend-mode object-fit
  object-position opacity order outline outline-color outline-offset outline-style outline-width overflow overflow-wrap
  overflow-x overflow-y padding-bottom padding-left padding-right padding-top paint-order perspective place-content
  place-items place-self pointer-events position resize right rotate row-gap scale stop-color stop-opacity stroke
  stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity stroke-width tab-size
  table-layout text-align text-align-last text-decoration text-decoration-color text-decoration-line text-decoration-style
  text-decoration-thickness text-indent text-overflow text-shadow text-transform text-underline-offset text-wrap top transform
  transform-origin transition translate unicode-bidi user-select vertical-align visibility white-space width word-break
  word-spacing writing-mode z-index -webkit-line-clamp -webkit-box-orient -webkit-background-clip -webkit-text-fill-color
  -webkit-font-smoothing`.split(/\s+/),
);

const FUNCTIONS = new Set(
  `rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix light-dark calc min max clamp round abs minmax repeat fit-content
  linear-gradient radial-gradient conic-gradient repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient
  translate translatex translatey translatez translate3d scale scalex scaley scalez scale3d rotate rotatex rotatey rotatez
  rotate3d skew skewx skewy matrix matrix3d perspective blur brightness contrast drop-shadow grayscale hue-rotate invert opacity
  saturate sepia cubic-bezier steps linear circle ellipse inset polygon path rect xywh`.split(/\s+/),
);

export const UNITLESS = new Set(
  `opacity z-index flex flex-grow flex-shrink order font-weight line-height fill-opacity stroke-opacity stop-opacity scale
  aspect-ratio column-count columns -webkit-line-clamp grid-row grid-row-start grid-row-end grid-column grid-column-start grid-column-end grid-area
  stroke-width stroke-miterlimit flood-opacity tab-size orphans widows`.split(/\s+/),
);

const SIDES = ["top", "right", "bottom", "left"] as const;
export const RASTER_DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/]+=*$/i;
const SAFE_URL = /url\(\s*(["']?)(?:#[\w-]+|data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/]+=*)\1\s*\)/gi;
const CONTROL = /[\u0000-\u001f\u007f\ud800-\udfff\ufffe\uffff]/u;

/** Line breaks end a quoted text in CSS and start new declarations, so they become blanks before a value is checked. */
export const oneLine = (value: string) => value.replace(/[\t\n\r\f]+/g, " ").trim();

/** Why a CSS value may not enter the document, or null when it may. */
export function rejectCssValue(value: string): string | null {
  if (CONTROL.test(value)) return "control character";
  const rest = value.replace(SAFE_URL, "none");
  if (rest.length > 4000) return "too long";
  if (rest.includes("\\")) return "CSS escape";
  if (rest.includes("/*")) return "comment";
  const bare = rest.replace(/"[^"]*"|'[^']*'/g, (text) => (/[<>]/.test(text) ? "<" : " "));
  if (/["']/.test(bare)) return "unbalanced quote";
  if (/[;{}<>@!]/.test(bare)) return "character that ends a declaration";
  for (const [, name] of bare.matchAll(/(-{0,2}[A-Za-z_][\w-]*)\s*\(/g)) {
    const lower = name!.toLowerCase();
    if (lower === "url") return "external url()";
    if (!FUNCTIONS.has(lower)) return `function ${lower}()`;
  }
  let depth = 0;
  for (const char of bare) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (depth < 0) break;
  }
  return depth === 0 ? null : "unbalanced bracket";
}

export function toKebab(name: string): string {
  if (name.startsWith("--")) return name;
  const kebab = name.trim().replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  return /^(webkit|moz|ms)-/.test(kebab) ? `-${kebab}` : kebab;
}

/** Splits at `separator` outside brackets and quotes. */
export function splitTopLevel(value: string, separator: " " | "," | ";" | "/"): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let current = "";
  for (const char of value) {
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    const splits = separator === " " ? /\s/.test(char) : char === separator;
    if (splits && depth === 0 && !quote) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export function parseDeclarations(css: string): Record<string, string> {
  const styles: Record<string, string> = {};
  for (const part of splitTopLevel(css, ";")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    styles[part.slice(0, colon).trim().toLowerCase()] = part.slice(colon + 1).replace(/!\s*important\s*$/i, "").trim();
  }
  return styles;
}

const BORDER_STYLES = /^(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/i;
const isLength = (value: string) => /^(?:[+-]?(?:\d+\.?\d*|\.\d+)[a-z%]*|thin|medium|thick|calc\(.*\))$/i.test(value);

/** Turns the shorthands the inspector edits side by side into longhands, so that the two never disagree. */
function expand(property: string, value: string | null): Record<string, string | null> {
  if (property === "padding" || property === "margin" || property === "inset") {
    const parts = value === null ? [] : splitTopLevel(value, " ");
    const [top, right = top, bottom = top, left = right] = parts;
    const sides = [top, right, bottom, left];
    return Object.fromEntries(SIDES.map((side, i) => [property === "inset" ? side : `${property}-${side}`, sides[i] ?? null]));
  }
  if (property === "background") {
    if (value === null) return { "background-color": null, "background-image": null };
    if (/gradient\(|url\(/i.test(value)) {
      const layers = splitTopLevel(value, ",");
      const simple = layers.every((layer) => splitTopLevel(layer, " ").length === 1);
      return simple ? { "background-image": value } : { "background-image": layers.map((l) => splitTopLevel(l, " ").find((p) => /gradient\(|url\(/i.test(p)) ?? "none").join(", ") };
    }
    return value === "none" ? { "background-color": null, "background-image": null } : { "background-color": value };
  }
  if (property === "border") {
    if (value === null || /^(none|0(px)?)$/i.test(value)) return { "border-width": null, "border-style": null, "border-color": null };
    const parts = splitTopLevel(value, " ");
    const width = parts.find(isLength);
    const style = parts.find((part) => BORDER_STYLES.test(part));
    const color = parts.find((part) => part !== width && part !== style);
    return { "border-width": width ?? "1px", "border-style": style ?? "solid", ...(color ? { "border-color": color } : {}) };
  }
  return { [property]: value };
}

/** Checks style input. Removed entries are named in `dropped`. A null value means "remove this property". */
export function sanitizeStyles(input: StyleInput | undefined, dropped: string[], where: string): Record<string, string | null> {
  const clean: Record<string, string | null> = {};
  if (!input || typeof input !== "object") return clean;
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = toKebab(rawName);
    const shorthand = name === "padding" || name === "margin" || name === "background" || name === "border";
    if (!shorthand && !PROPERTIES.has(name)) {
      dropped.push(`style ${name.slice(0, 60)} on ${where}: property not supported`);
      continue;
    }
    if (rawValue === null || rawValue === "") {
      Object.assign(clean, expand(name, null));
      continue;
    }
    if (typeof rawValue !== "string" && typeof rawValue !== "number") {
      dropped.push(`style ${name} on ${where}: not a text value`);
      continue;
    }
    const value = typeof rawValue === "number" ? `${rawValue}${rawValue !== 0 && !UNITLESS.has(name) ? "px" : ""}` : oneLine(rawValue);
    const reason = rejectCssValue(value);
    if (reason) {
      dropped.push(`style ${name} on ${where}: ${reason}`);
      continue;
    }
    if (name === "position" && !/^(static|relative|absolute)$/i.test(value)) {
      dropped.push(`style position: ${value.slice(0, 20)} on ${where}: leaves the artboard`);
      continue;
    }
    Object.assign(clean, expand(name, value));
  }
  return clean;
}

export function mergeRecord(base: Readonly<Record<string, string>>, change: Readonly<Record<string, string | null>>): Record<string, string> {
  const next: Record<string, string> = { ...base };
  for (const [key, value] of Object.entries(change)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

/**
 * Styles as a person would write them: four sides as `padding`, and width, style and color as `border`. Only where
 * `sanitizeStyles` makes the same longhands of it again.
 */
export function shortStyles(styles: Readonly<Record<string, string>>): Record<string, string> {
  let result: Record<string, string> = { ...styles };
  const fold = (name: string, parts: readonly string[], value: string | null) => {
    if (value === null || parts.some((part) => styles[part] === undefined) || styles[name] !== undefined) return;
    const back = sanitizeStyles({ [name]: value }, [], "");
    if (Object.keys(back).length !== parts.length || parts.some((part) => back[part] !== styles[part])) return;
    const rest = Object.entries(result).flatMap(([key, item]): [string, string][] => (key === parts[0] ? [[name, value]] : parts.includes(key) ? [] : [[key, item]]));
    result = Object.fromEntries(rest);
  };
  for (const name of ["padding", "margin"]) {
    const parts = SIDES.map((side) => `${name}-${side}`);
    const [top, right, bottom, left] = parts.map((part) => styles[part] ?? "") as [string, string, string, string];
    fold(name, parts, [top, right, bottom, left].some((value) => !value || /\s/.test(value)) ? null : left !== right ? `${top} ${right} ${bottom} ${left}` : top !== bottom ? `${top} ${right} ${bottom}` : top !== right ? `${top} ${right}` : top);
  }
  const border = ["border-width", "border-style", "border-color"];
  fold("border", border, border.map((part) => styles[part]).join(" "));
  return result;
}

export function parsePx(value: string | number | null | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const match = /^\s*(-?(?:\d+\.?\d*|\.\d+))(px)?\s*$/i.exec(value ?? "");
  return match ? Number(match[1]) : null;
}
