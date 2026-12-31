import { parseColor } from "./color.ts";
import { splitTopLevel } from "./css.ts";

type Rules = Readonly<Record<string, string>>;

export const KEYWORDS: Readonly<Record<string, Rules>> = {
  display: { flex: "flex", "inline-flex": "inline-flex", grid: "grid", "inline-grid": "inline-grid", block: "block", inline: "inline", "inline-block": "inline-block", none: "hidden", contents: "contents", table: "table", "flow-root": "flow-root" },
  position: { relative: "relative", absolute: "absolute", static: "static" },
  "flex-direction": { row: "flex-row", column: "flex-col", "row-reverse": "flex-row-reverse", "column-reverse": "flex-col-reverse" },
  "flex-wrap": { wrap: "flex-wrap", nowrap: "flex-nowrap", "wrap-reverse": "flex-wrap-reverse" },
  "align-items": { center: "items-center", "flex-start": "items-start", "flex-end": "items-end", stretch: "items-stretch", baseline: "items-baseline" },
  "align-self": { center: "self-center", "flex-start": "self-start", "flex-end": "self-end", stretch: "self-stretch", auto: "self-auto", baseline: "self-baseline" },
  "align-content": { center: "content-center", "flex-start": "content-start", "flex-end": "content-end", "space-between": "content-between", "space-around": "content-around", "space-evenly": "content-evenly", stretch: "content-stretch" },
  "justify-content": { center: "justify-center", "flex-start": "justify-start", "flex-end": "justify-end", "space-between": "justify-between", "space-around": "justify-around", "space-evenly": "justify-evenly" },
  "justify-items": { center: "justify-items-center", start: "justify-items-start", end: "justify-items-end", stretch: "justify-items-stretch" },
  "justify-self": { center: "justify-self-center", start: "justify-self-start", end: "justify-self-end", stretch: "justify-self-stretch", auto: "justify-self-auto" },
  "place-items": { center: "place-items-center", start: "place-items-start", end: "place-items-end", stretch: "place-items-stretch" },
  "place-content": { center: "place-content-center", start: "place-content-start", end: "place-content-end", "space-between": "place-content-between" },
  "text-align": { left: "text-left", center: "text-center", right: "text-right", justify: "text-justify" },
  "font-weight": { "100": "font-thin", "200": "font-extralight", "300": "font-light", "400": "font-normal", normal: "font-normal", "500": "font-medium", "600": "font-semibold", "700": "font-bold", bold: "font-bold", "800": "font-extrabold", "900": "font-black" },
  "font-style": { italic: "italic", normal: "not-italic" },
  "text-transform": { uppercase: "uppercase", lowercase: "lowercase", capitalize: "capitalize", none: "normal-case" },
  "text-decoration": { underline: "underline", overline: "overline", "line-through": "line-through", none: "no-underline" },
  "text-decoration-line": { underline: "underline", overline: "overline", "line-through": "line-through", none: "no-underline" },
  "text-decoration-style": { solid: "decoration-solid", dashed: "decoration-dashed", dotted: "decoration-dotted", double: "decoration-double", wavy: "decoration-wavy" },
  "text-overflow": { ellipsis: "text-ellipsis", clip: "text-clip" },
  "text-wrap": { balance: "text-balance", pretty: "text-pretty", nowrap: "text-nowrap", wrap: "text-wrap" },
  "white-space": { nowrap: "whitespace-nowrap", "pre-line": "whitespace-pre-line", "pre-wrap": "whitespace-pre-wrap", pre: "whitespace-pre", normal: "whitespace-normal", "break-spaces": "whitespace-break-spaces" },
  overflow: { hidden: "overflow-hidden", auto: "overflow-auto", visible: "overflow-visible", scroll: "overflow-scroll", clip: "overflow-clip" },
  "overflow-x": { hidden: "overflow-x-hidden", auto: "overflow-x-auto", visible: "overflow-x-visible", scroll: "overflow-x-scroll", clip: "overflow-x-clip" },
  "overflow-y": { hidden: "overflow-y-hidden", auto: "overflow-y-auto", visible: "overflow-y-visible", scroll: "overflow-y-scroll", clip: "overflow-y-clip" },
  "overflow-wrap": { "break-word": "wrap-break-word", anywhere: "wrap-anywhere" },
  "object-fit": { cover: "object-cover", contain: "object-contain", fill: "object-fill", none: "object-none", "scale-down": "object-scale-down" },
  "object-position": { center: "object-center", top: "object-top", bottom: "object-bottom", left: "object-left", right: "object-right" },
  "background-size": { cover: "bg-cover", contain: "bg-contain", auto: "bg-auto" },
  "background-position": { center: "bg-center", top: "bg-top", bottom: "bg-bottom", left: "bg-left", right: "bg-right" },
  "background-repeat": { "no-repeat": "bg-no-repeat", repeat: "bg-repeat", "repeat-x": "bg-repeat-x", "repeat-y": "bg-repeat-y" },
  "background-image": { none: "bg-none" },
  "background-clip": { text: "bg-clip-text", "padding-box": "bg-clip-padding", "border-box": "bg-clip-border", "content-box": "bg-clip-content" },
  flex: { "1": "flex-1", "1 1 0": "flex-1", "1 1 0%": "flex-1", none: "flex-none", "0 0 auto": "flex-none", auto: "flex-auto", "1 1 auto": "flex-auto", initial: "flex-initial", "0 1 auto": "flex-initial" },
  "flex-grow": { "1": "grow", "0": "grow-0" },
  "flex-shrink": { "1": "shrink", "0": "shrink-0" },
  "grid-auto-flow": { row: "grid-flow-row", column: "grid-flow-col", dense: "grid-flow-dense", "row dense": "grid-flow-row-dense", "column dense": "grid-flow-col-dense" },
  "grid-auto-columns": { auto: "auto-cols-auto", "min-content": "auto-cols-min", "max-content": "auto-cols-max", "minmax(0, 1fr)": "auto-cols-fr" },
  "grid-auto-rows": { auto: "auto-rows-auto", "min-content": "auto-rows-min", "max-content": "auto-rows-max", "minmax(0, 1fr)": "auto-rows-fr" },
  "aspect-ratio": { "1": "aspect-square", "1 / 1": "aspect-square", "16 / 9": "aspect-video", auto: "aspect-auto" },
  fill: { none: "fill-none" },
  stroke: { none: "stroke-none" },
  "word-break": { "keep-all": "break-keep", "break-all": "break-all", normal: "break-normal" },
  "vertical-align": { baseline: "align-baseline", top: "align-top", middle: "align-middle", bottom: "align-bottom", sub: "align-sub", super: "align-super" },
  "list-style-type": { disc: "list-disc", decimal: "list-decimal", none: "list-none" },
  "list-style-position": { inside: "list-inside", outside: "list-outside" },
  "border-collapse": { collapse: "border-collapse", separate: "border-separate" },
  "box-sizing": { "border-box": "box-border", "content-box": "box-content" },
  "table-layout": { auto: "table-auto", fixed: "table-fixed" },
  "pointer-events": { none: "pointer-events-none", auto: "pointer-events-auto" },
  "user-select": { none: "select-none", text: "select-text", all: "select-all", auto: "select-auto" },
  visibility: { visible: "visible", hidden: "invisible", collapse: "collapse" },
  isolation: { isolate: "isolate", auto: "isolation-auto" },
  resize: { none: "resize-none", both: "resize", vertical: "resize-y", horizontal: "resize-x" },
  "-webkit-font-smoothing": { antialiased: "antialiased", auto: "subpixel-antialiased" },
  "mix-blend-mode": { normal: "mix-blend-normal", multiply: "mix-blend-multiply", screen: "mix-blend-screen", overlay: "mix-blend-overlay" },
};

/* The scales below repeat the default theme of Tailwind CSS 4.3 (MIT). A test compares them with the installed theme. */
export const RADII: Rules = { "2px": "xs", "4px": "sm", "6px": "md", "8px": "lg", "12px": "xl", "16px": "2xl", "24px": "3xl", "32px": "4xl" };
/** Font size in px, and the unitless line height that the class sets with it, rounded up so that 14px gives a line of 20px and not 19.98px. */
export const TEXT: Readonly<Record<string, readonly [number, number]>> = {
  xs: [12, 1.33334], sm: [14, 1.42858], base: [16, 1.5], lg: [18, 1.55556], xl: [20, 1.4], "2xl": [24, 1.33334], "3xl": [30, 1.2],
  "4xl": [36, 1.11112], "5xl": [48, 1], "6xl": [60, 1], "7xl": [72, 1], "8xl": [96, 1], "9xl": [128, 1],
};
export const CONTAINERS: Readonly<Record<string, number>> = { "3xs": 256, "2xs": 288, xs: 320, sm: 384, md: 448, lg: 512, xl: 576, "2xl": 672, "3xl": 768, "4xl": 896, "5xl": 1024, "6xl": 1152, "7xl": 1280 };
export const LEADING: Rules = { none: "1", tight: "1.25", snug: "1.375", normal: "1.5", relaxed: "1.625", loose: "2" };
export const TRACKING: Rules = { tighter: "-0.05em", tight: "-0.025em", normal: "0em", wide: "0.025em", wider: "0.05em", widest: "0.1em" };
export const BLURS: Rules = { none: "0px", xs: "4px", sm: "8px", md: "12px", lg: "16px", xl: "24px", "2xl": "40px", "3xl": "64px" };
export const SHADOWS: Rules = {
  "2xs": "0 1px rgb(0 0 0 / 0.05)", xs: "0 1px 2px 0 rgb(0 0 0 / 0.05)",
  sm: "0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)", md: "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)",
  lg: "0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)", xl: "0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)",
  "2xl": "0 25px 50px -12px rgb(0 0 0 / 0.25)",
};
export const FONTS: Rules = {
  sans: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', 'Noto Sans', Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol', 'Noto Color Emoji'",
  serif: "ui-serif, Georgia, Cambria, 'Times New Roman', Times, serif",
  mono: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
};
const SHADES = "50 100 200 300 400 500 600 700 800 900 950".split(" ");
/** The palette as sRGB hex, because the color picker reads hex. Colors outside sRGB are clipped, as an sRGB screen does. */
const PALETTE: Rules = {
  red: "fef2f2 ffe2e2 ffc9c9 ffa2a2 ff6467 fb2c36 e7000b c10007 9f0712 82181a 460809",
  orange: "fff7ed ffedd4 ffd6a7 ffb86a ff8904 ff6900 f54900 ca3500 9f2d00 7e2a0c 441306",
  amber: "fffbeb fef3c6 fee685 ffd230 ffb900 fe9a00 e17100 bb4d00 973c00 7b3306 461901",
  yellow: "fefce8 fef9c2 fff085 ffdf20 fdc700 f0b100 d08700 a65f00 894b00 733e0a 432004",
  lime: "f7fee7 ecfcca d8f999 bbf451 9ae600 7ccf00 5ea500 497d00 3c6300 35530e 192e03",
  green: "f0fdf4 dcfce7 b9f8cf 7bf1a8 05df72 00c950 00a63e 008236 016630 0d542b 032e15",
  emerald: "ecfdf5 d0fae5 a4f4cf 5ee9b5 00d492 00bc7d 009966 007a55 006045 004f3b 002c22",
  teal: "f0fdfa cbfbf1 96f7e4 46ecd5 00d5be 00bba7 009689 00786f 005f5a 0b4f4a 022f2e",
  cyan: "ecfeff cefafe a2f4fd 53eafd 00d3f2 00b8db 0092b8 007595 005f78 104e64 053345",
  sky: "f0f9ff dff2fe b8e6fe 74d4ff 00bcff 00a6f4 0084d1 0069a8 00598a 024a70 052f4a",
  blue: "eff6ff dbeafe bedbff 8ec5ff 51a2ff 2b7fff 155dfc 1447e6 193cb8 1c398e 162456",
  indigo: "eef2ff e0e7ff c6d2ff a3b3ff 7c86ff 615fff 4f39f6 432dd7 372aac 312c85 1e1a4d",
  violet: "f5f3ff ede9fe ddd6ff c4b4ff a684ff 8e51ff 7f22fe 7008e7 5d0ec0 4d179a 2f0d68",
  purple: "faf5ff f3e8ff e9d4ff dab2ff c27aff ad46ff 9810fa 8200db 6e11b0 59168b 3c0366",
  fuchsia: "fdf4ff fae8ff f6cfff f4a8ff ed6aff e12afb c800de a800b7 8a0194 721378 4b004f",
  pink: "fdf2f8 fce7f3 fccee8 fda5d5 fb64b6 f6339a e60076 c6005c a3004c 861043 510424",
  rose: "fff1f2 ffe4e6 ffccd3 ffa1ad ff637e ff2056 ec003f c70036 a50036 8b0836 4d0218",
  slate: "f8fafc f1f5f9 e2e8f0 cad5e2 90a1b9 62748e 45556c 314158 1d293d 0f172b 020618",
  gray: "f9fafb f3f4f6 e5e7eb d1d5dc 99a1af 6a7282 4a5565 364153 1e2939 101828 030712",
  zinc: "fafafa f4f4f5 e4e4e7 d4d4d8 9f9fa9 71717b 52525c 3f3f46 27272a 18181b 09090b",
  neutral: "fafafa f5f5f5 e5e5e5 d4d4d4 a1a1a1 737373 525252 404040 262626 171717 0a0a0a",
  stone: "fafaf9 f5f5f4 e7e5e4 d6d3d1 a6a09b 79716b 57534d 44403b 292524 1c1917 0c0a09",
  mauve: "fafafa f3f1f3 e7e4e7 d7d0d7 a89ea9 79697b 594c5b 463947 2a212c 1d161e 0c090c",
  olive: "fbfbf9 f4f4f0 e8e8e3 d8d8d0 abab9c 7c7c67 5b5b4b 474739 2b2b22 1d1d16 0c0c09",
  mist: "f9fbfb f1f3f3 e3e7e8 d0d6d8 9ca8ab 67787c 4b585b 394447 22292b 161b1d 090b0c",
  taupe: "fbfaf9 f3f1f1 e8e4e3 d8d2d0 aba09c 7c6d67 5b4f4b 473c39 2b2422 1d1816 0c0a09",
};
const COLORS = new Map<string, string>([["white", "#ffffff"], ["black", "#000000"]]);
for (const [family, shades] of Object.entries(PALETTE)) shades.split(" ").forEach((hex, i) => COLORS.set(`${family}-${SHADES[i]}`, `#${hex}`));
const COLOR_NAMES = new Map<string, string>();
for (const [name, hex] of COLORS) if (!COLOR_NAMES.has(hex)) COLOR_NAMES.set(hex, name);

/** `blue-500` as hex, or null for a name the default theme does not have. */
export const paletteColor = (name: string): string | null => COLORS.get(name) ?? null;

export const SIDES = ["top", "right", "bottom", "left"] as const;
export const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"] as const;
const LENGTH = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)[a-z%]*|thin|medium|thick|(?:calc|min|max|clamp)\(.*\))$/i;
const BORDER_STYLES = /^(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/i;

const sidesOf = (name: string) => SIDES.map((side) => `${name}-${side}`);
/** What a shorthand resets besides itself. */
export const COVERS: Readonly<Record<string, readonly string[]>> = {
  flex: ["flex-grow", "flex-shrink", "flex-basis"], gap: ["row-gap", "column-gap"], overflow: ["overflow-x", "overflow-y"], padding: sidesOf("padding"), margin: sidesOf("margin"),
  "grid-column": ["grid-column-start", "grid-column-end"], "grid-row": ["grid-row-start", "grid-row-end"], "border-radius": CORNERS.map((corner) => `border-${corner}-radius`),
  "text-decoration": ["text-decoration-line", "text-decoration-color", "text-decoration-style", "text-decoration-thickness"],
  "place-items": ["align-items", "justify-items"], "place-content": ["align-content", "justify-content"],
};

/** Lays declarations over each other. A later one moves to the end, so that the order of the result is the order that counts. */
export function lay(base: Record<string, string>, next: Rules): Record<string, string> {
  for (const [name, value] of Object.entries(next)) {
    for (const covered of [name, ...(COVERS[name] ?? [])]) delete base[covered];
    base[name] = value;
  }
  return base;
}

/** One to four values in the order top, right, bottom, left, or clockwise from the top left corner. */
export function fourSides(value: string): [string, string, string, string] {
  const [a = value, b = a, c = a, d = b] = splitTopLevel(value, " ");
  return [a, b, c, d];
}

export interface BorderSide {
  readonly width?: string;
  readonly style?: string;
  readonly color?: string;
}

/** Reads `1px solid red` in any order. Of two parts that could be anything, such as variables, the first is the width. */
export function parseBorder(value: string): BorderSide {
  const parts = splitTopLevel(value, " ");
  const style = parts.find((part) => BORDER_STYLES.test(part));
  const rest = parts.filter((part) => part !== style);
  const width = rest.find((part) => LENGTH.test(part)) ?? (rest.length > 1 ? rest[0] : undefined);
  const color = rest.find((part) => part !== width);
  return { width: width ?? (style ? "3px" : "0px"), style: style ?? "none", ...(color ? { color } : {}) };
}

/** What each side ends up with after all border declarations in their order. */
export function borderSides(styles: Rules): BorderSide[] {
  const sides: { width?: string; style?: string; color?: string }[] = SIDES.map(() => ({}));
  for (const [name, value] of Object.entries(styles)) {
    const match = /^border(?:-(top|right|bottom|left))?(?:-(width|style|color))?$/.exec(name);
    if (!match) continue;
    const [, side, part] = match as unknown as [string, string | undefined, "width" | "style" | "color" | undefined];
    const whole = part ? null : parseBorder(value);
    const values = part && !side ? fourSides(value) : null;
    SIDES.forEach((at, i) => {
      if (side && side !== at) return;
      if (whole) sides[i] = { ...whole };
      else sides[i]![part!] = values ? values[i]! : value;
    });
  }
  return sides;
}

/** A length in px. One rem is 16px, as in every browser's default. */
export function toPx(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = /^(-?(?:\d+(?:\.\d*)?|\.\d+))(px|rem)?$/.exec(value.trim());
  if (!match || (!match[2] && Number(match[1]) !== 0)) return null;
  return Number(match[1]) * (match[2] === "rem" ? 16 : 1);
}

const VARIABLE = /^var\((--[A-Za-z][\w-]*)\)$/;
/** A value inside square brackets: spaces become underscores, real underscores are escaped. */
const bracket = (value: string) => {
  const quoted = value.includes("'") ? value : value.replace(/"/g, "'");
  return `[${quoted.replace(/_/g, "\\_").replace(/\s*,\s*/g, ",").replace(/\s+/g, "_")}]`;
};
const arbitrary = (property: string, value: string) => `[${property}:${bracket(value).slice(1)}`;

/** A utility with a value of its own. `kind` tells Tailwind what the value is where one prefix serves two properties. */
function custom(prefix: string, value: string, kind = "", always = false): string {
  const name = VARIABLE.exec(value)?.[1];
  if (name) return `${prefix}-(${kind ? `${kind}:` : ""}${name})`;
  return `${prefix}-[${kind && (always || value.includes("var(")) ? `${kind}:` : ""}${bracket(value).slice(1)}`;
}

const FRACTIONS = [2, 3, 4, 5, 6, 12].flatMap((of) => Array.from({ length: of - 1 }, (_, i) => [`${i + 1}/${of}`, ((i + 1) / of) * 100] as const));
const SIZE_WORDS: Rules = { "min-content": "min", "max-content": "max", "fit-content": "fit" };
const SCREEN_WORDS: Rules = { "100vh": "screen", "100dvh": "dvh", "100svh": "svh", "100lvh": "lvh" };

function spacing(prefix: string, value: string, sized = false): string {
  if (value.startsWith("-") && !/^(m[trblxy]?|inset(-[xy])?|top|right|bottom|left|translate-[xy]|indent)$/.test(prefix) && toPx(value) !== 0) return custom(prefix, value);
  const px = toPx(value);
  if (px === 0) return `${prefix}-0`;
  if (value === "auto" && /^(m[trblxy]?|basis|w|h|size|min-[wh]|inset|top|left|right|bottom)$/.test(prefix)) return `${prefix}-auto`;
  if (sized) {
    if (value === "100%") return `${prefix}-full`;
    if (/^((min|max)-)?[wh]$|^size$/.test(prefix) && Object.hasOwn(SIZE_WORDS, value)) return `${prefix}-${SIZE_WORDS[value]}`;
    if (/^((min|max)-)?h$/.test(prefix) && Object.hasOwn(SCREEN_WORDS, value)) return `${prefix}-${SCREEN_WORDS[value]}`;
    if (/^((min|max)-)?w$/.test(prefix) && value === "100vw") return `${prefix}-screen`;
    const percent = /^(-?)([\d.]+)%$/.exec(value);
    const part = percent && FRACTIONS.find(([, amount]) => Math.abs(amount - Number(percent[2])) < 0.001);
    if (part) return `${percent[1]}${prefix}-${part[0]}`;
  }
  if (px !== null) {
    const amount = Math.abs(px);
    const sign = px < 0 ? "-" : "";
    if (amount === 1) return `${sign}${prefix}-px`;
    if (amount % 2 === 0 && amount <= 384) return `${sign}${prefix}-${amount / 4}`;
  }
  return custom(prefix, value);
}

/** Four sides as the shortest set of classes: p-4, px-4 py-2, or one class per side. */
function sides(values: readonly (string | undefined)[], names: { all: string; x: string; y: string; each: readonly string[] }, write: (prefix: string, value: string) => string): string[] {
  const [top, right, bottom, left] = values;
  if (top !== undefined && top === right && top === bottom && top === left) return [write(names.all, top)];
  const found: string[] = [];
  if (left !== undefined && left === right) found.push(write(names.x, left));
  else found.push(...(right !== undefined ? [write(names.each[1]!, right)] : []), ...(left !== undefined ? [write(names.each[3]!, left)] : []));
  if (top !== undefined && top === bottom) found.push(write(names.y, top));
  else found.push(...(top !== undefined ? [write(names.each[0]!, top)] : []), ...(bottom !== undefined ? [write(names.each[2]!, bottom)] : []));
  return found;
}
const sideNames = (prefix: string, joint = "") => ({ all: prefix, x: `${prefix}${joint}x`, y: `${prefix}${joint}y`, each: ["t", "r", "b", "l"].map((side) => `${prefix}${joint}${side}`) });

function color(prefix: string, value: string): string {
  if (/^transparent$/i.test(value)) return `${prefix}-transparent`;
  if (/^currentcolor$/i.test(value)) return `${prefix}-current`;
  const parsed = parseColor(value);
  const name = parsed && COLOR_NAMES.get(parsed.hex);
  if (name) {
    const percent = Math.round(parsed.alpha * 10_000) / 100;
    if (percent === 100) return `${prefix}-${name}`;
    if (Number.isInteger(percent)) return `${prefix}-${name}/${percent}`;
  }
  return custom(prefix, value, "color", !/^(#|rgb|hsl|oklch|oklab|lab|lch|color\()/i.test(value));
}

/** `border border-b-0 border-gray-200`: the common width first, then the sides that differ. */
function borders(styles: Rules): string[] {
  const all = borderSides(styles);
  if (all.every((side) => side.width === undefined)) {
    const colors = all.map((side) => side.color);
    const style = all[0]!.style;
    return [...(style && style !== "solid" && all.every((side) => side.style === style) ? [`border-${style}`] : []), ...sides(colors, sideNames("border", "-"), color)];
  }
  const widths = all.map(({ width, style }) => (width === undefined ? undefined : /^(none|hidden)$/i.test(style ?? "") || toPx(width) === 0 ? "0px" : width));
  const write = (prefix: string, value: string) => {
    const px = toPx(value);
    return px === 1 ? prefix : px !== null && Number.isInteger(px) && px >= 0 ? `${prefix}-${px}` : custom(prefix, value, "length", px === null);
  };
  const names = sideNames("border", "-");
  const common = widths.find((width, i) => width && width !== "0px" && widths.filter((other, j) => j !== i && other === width).length === 2);
  const found = common
    ? [write("border", common), ...widths.flatMap((width, i) => (width === common ? [] : [write(names.each[i]!, width ?? "0px")]))]
    : sides(widths.every((width) => width === "0px" || width === undefined) ? widths : widths.map((width) => (width === "0px" ? undefined : width)), names, write);
  const seen = all.filter((_, i) => widths[i] !== undefined && widths[i] !== "0px");
  if (seen.length === 0) return found;
  const style = seen[0]!.style ?? "solid";
  if (seen.some((side) => (side.style ?? "solid") !== style)) found.push(...all.flatMap((side, i) => (seen.includes(side) ? [arbitrary(`border-${SIDES[i]}-style`, side.style ?? "solid")] : [])));
  else if (style !== "solid") found.push(/^(dashed|dotted|double)$/.test(style) ? `border-${style}` : arbitrary("border-style", style));
  if (seen.every((side) => side.color === seen[0]!.color)) return seen[0]!.color ? [...found, color("border", seen[0]!.color)] : found;
  return [...found, ...sides(all.map((side) => (seen.includes(side) ? side.color : undefined)), names, color)];
}

function radius(prefix: string, value: string): string {
  const px = toPx(value);
  if (px === 0) return `${prefix}-none`;
  if (px !== null && px >= 999) return `${prefix}-full`;
  const name = px === null ? undefined : RADII[`${px}px`];
  return name ? `${prefix}-${name}` : custom(prefix, value);
}

function radii(styles: Rules): string[] {
  const whole = styles["border-radius"];
  if (whole?.includes("/")) return [custom("rounded", whole)];
  const base = whole === undefined ? [] : fourSides(whole);
  const [tl, tr, br, bl] = CORNERS.map((corner, i) => styles[`border-${corner}-radius`] ?? base[i]);
  if (tl !== undefined && tl === tr && tl === br && tl === bl) return [radius("rounded", tl)];
  const pairs = tl === tr && br === bl ? { t: tl, b: br } : tl === bl && tr === br ? { l: tl, r: tr } : { tl, tr, br, bl };
  return Object.entries(pairs).flatMap(([at, value]) => (value === undefined || toPx(value) === 0 ? [] : [radius(`rounded-${at}`, value)]));
}

const sameText = (a: string, b: string) => a.replace(/["']/g, "").replace(/\s+/g, "") === b.replace(/["']/g, "").replace(/\s+/g, "");
const nameOf = (scale: Rules, value: string) => Object.entries(scale).find(([, item]) => sameText(item, value))?.[0];

function leading(value: string): string {
  const name = nameOf(LEADING, value);
  if (name) return `leading-${name}`;
  return toPx(value) ? spacing("leading", value) : custom("leading", value);
}

function text(styles: Rules): string[] {
  const size = styles["font-size"];
  const height = styles["line-height"];
  const px = toPx(size);
  const named = height === undefined ? undefined : Object.entries(TEXT).find(([, [amount]]) => amount === px);
  const found: string[] = [];
  if (named) found.push(`text-${named[0]}`);
  else if (size !== undefined) found.push(/^(inherit|initial|unset)$/.test(size) ? arbitrary("font-size", size) : custom("text", size, "length", !/^[\d.]+(px|rem|em|%)$/.test(size)));
  if (height !== undefined && !(named && Math.abs(Number(height) - named[1][1]) < 1e-4)) found.push(leading(height));
  return found;
}

function gradient(value: string): string[] | null {
  const parts = /^linear-gradient\((.*)\)$/s.exec(value) && splitTopLevel(value.slice(16, -1), ",");
  const to = parts && /^to ((?:top|bottom)(?: (?:left|right))?|left|right) in oklab$/.exec(parts[0]!)?.[1];
  const stops = parts ? parts.slice(1) : [];
  if (!to || stops.length < 2 || stops.length > 3 || stops.some((stop) => splitTopLevel(stop, " ").length > 1)) return null;
  const names = stops.length === 2 ? ["from", "to"] : ["from", "via", "to"];
  return [`bg-linear-to-${to.split(" ").map((word) => word[0]).join("")}`, ...stops.map((stop, i) => color(names[i]!, stop))];
}

const count = (prefix: string, value: string) => (/^-?\d+$/.test(value) ? `${value.startsWith("-") ? "-" : ""}${prefix}-${value.replace("-", "")}` : value === "auto" ? `${prefix}-auto` : custom(prefix, value));
const tracks = (prefix: string, value: string) => {
  const equal = /^repeat\((\d+), ?minmax\(0(?:px)?, ?1fr\)\)$/.exec(value)?.[1];
  return equal ? `${prefix}-${equal}` : /^(none|subgrid)$/.test(value) ? `${prefix}-${value}` : custom(prefix, value);
};
const span = (prefix: string, value: string) => {
  const amount = /^span (\d+)(?: ?\/ ?span \1)?$/.exec(value)?.[1];
  return amount ? `${prefix}-span-${amount}` : /^1 ?\/ ?-1$/.test(value) ? `${prefix}-span-full` : value === "auto" ? `${prefix}-auto` : custom(prefix, value);
};
const blur = (prefix: string, property: string, value: string) => {
  const amount = /^blur\(([^()]+)\)$/.exec(value)?.[1];
  const name = amount && nameOf(BLURS, amount);
  return name ? `${prefix}-${name}` : amount ? custom(prefix, amount) : arbitrary(property, value);
};

/** How one property is written when no keyword fits. */
const WRITERS: Readonly<Record<string, (value: string) => string | string[]>> = {
  width: (value) => spacing("w", value, true), height: (value) => spacing("h", value, true),
  "min-width": (value) => spacing("min-w", value, true), "min-height": (value) => spacing("min-h", value, true), "max-height": (value) => (value === "none" ? "max-h-none" : spacing("max-h", value, true)),
  "max-width": (value) => {
    const named = Object.entries(CONTAINERS).find(([, px]) => px === toPx(value))?.[0];
    return value === "none" ? "max-w-none" : named ? `max-w-${named}` : spacing("max-w", value, true);
  },
  "flex-basis": (value) => spacing("basis", value, true),
  gap: (value) => { const [row, column = row] = splitTopLevel(value, " "); return row === column ? spacing("gap", row!) : [spacing("gap-x", column!), spacing("gap-y", row!)]; },
  "row-gap": (value) => spacing("gap-y", value), "column-gap": (value) => spacing("gap-x", value), "text-indent": (value) => spacing("indent", value),
  "background-color": (value) => color("bg", value), color: (value) => color("text", value), fill: (value) => color("fill", value), stroke: (value) => color("stroke", value), "text-decoration-color": (value) => color("decoration", value),
  "background-image": (value) => gradient(value) ?? (/^(repeating-)?(linear|radial|conic)-gradient\(/.test(value) ? custom("bg", value, "image") : arbitrary("background-image", value)),
  "letter-spacing": (value) => { const name = nameOf(TRACKING, value) ?? (value === "normal" || toPx(value) === 0 ? "normal" : null); return name ? `tracking-${name}` : custom("tracking", value); },
  "font-family": (value) => { const name = nameOf(FONTS, value); return name ? `font-${name}` : custom("font", value, "family-name", true); },
  "font-weight": (value) => (/^(\d+$|var\()/.test(value) ? custom("font", value, "weight") : arbitrary("font-weight", value)),
  "box-shadow": (value) => { const name = nameOf(SHADOWS, value); return name ? `shadow-${name}` : value === "none" ? "shadow-none" : value.includes("var(") ? arbitrary("box-shadow", value) : custom("shadow", value); },
  opacity: (value) => { const percent = Math.round(Number(value.replace("%", "")) * (value.endsWith("%") ? 1 : 100) * 100) / 100; return Number.isInteger(percent) && percent >= 0 && percent <= 100 ? `opacity-${percent}` : custom("opacity", value); },
  "z-index": (value) => count("z", value), order: (value) => count("order", value),
  flex: (value) => (/^\d+$/.test(value) ? `flex-${value}` : custom("flex", value)), "flex-grow": (value) => count("grow", value), "flex-shrink": (value) => count("shrink", value),
  "aspect-ratio": (value) => { const parts = /^(\d+) ?\/ ?(\d+)$/.exec(value); return parts ? `aspect-${parts[1]}/${parts[2]}` : custom("aspect", value); },
  "grid-template-columns": (value) => tracks("grid-cols", value), "grid-template-rows": (value) => tracks("grid-rows", value),
  "grid-column": (value) => span("col", value), "grid-row": (value) => span("row", value),
  "grid-column-start": (value) => count("col-start", value), "grid-column-end": (value) => count("col-end", value), "grid-row-start": (value) => count("row-start", value), "grid-row-end": (value) => count("row-end", value),
  "stroke-width": (value) => (/^\d+$/.test(value) ? `stroke-${value}` : custom("stroke", value, "length", !/^[\d.]+(px)?$/.test(value))),
  "text-underline-offset": (value) => { const px = toPx(value); return px !== null && Number.isInteger(px) && px >= 0 ? `underline-offset-${px}` : custom("underline-offset", value); },
  "font-variant-numeric": (value) => (/^((ordinal|slashed-zero|lining-nums|oldstyle-nums|proportional-nums|tabular-nums|diagonal-fractions|stacked-fractions) ?)+$/.test(value) ? value.split(/\s+/) : arbitrary("font-variant-numeric", value)),
  filter: (value) => blur("blur", "filter", value), "backdrop-filter": (value) => blur("backdrop-blur", "backdrop-filter", value),
  rotate: (value) => { const degrees = /^(-?)(\d+)deg$/.exec(value); return degrees ? `${degrees[1]}rotate-${degrees[2]}` : arbitrary("rotate", value); },
  scale: (value) => { const percent = Math.round(Number(value) * 1e4) / 100; return Number.isInteger(percent) && percent >= 0 ? `scale-${percent}` : arbitrary("scale", value); },
  translate: (value) => { const [x, y, z] = splitTopLevel(value, " "); return x && y && !z ? [spacing("translate-x", x, true), spacing("translate-y", y, true)] : arbitrary("translate", value); },
  cursor: (value) => (/^[a-z-]+$/.test(value) ? `cursor-${value}` : arbitrary("cursor", value)),
};
const GLOBAL = /^(inherit|initial|unset|revert|revert-layer)$/i;

/** Properties that are written together. The first one found in the styles decides where their classes stand. */
const GROUPS: readonly { readonly of: RegExp; readonly write: (styles: Rules) => string[] | null }[] = [
  { of: /^border(-(top|right|bottom|left))?(-(width|style|color))?$/, write: borders },
  { of: /^border-(top-left-|top-right-|bottom-left-|bottom-right-)?radius$/, write: radii },
  { of: /^(font-size|line-height)$/, write: text },
  { of: /^(top|right|bottom|left)$/, write: (styles) => {
    const names = { all: "inset", x: "inset-x", y: "inset-y", each: SIDES };
    return sides(SIDES.map((side) => styles[side]), names, (prefix, value) => spacing(prefix, value, true));
  } },
  { of: /^(width|height)$/, write: ({ width, height }) => (width && width === height && !/v[wh]$/.test(width) ? [spacing("size", width, true)] : null) },
  { of: /^(overflow|text-overflow|white-space)$/, write: (styles) => (styles.overflow === "hidden" && styles["text-overflow"] === "ellipsis" && styles["white-space"] === "nowrap" ? ["truncate"] : null) },
  { of: /^(overflow|display|-webkit-box-orient|-webkit-line-clamp)$/, write: (styles) => {
    const lines = styles["-webkit-line-clamp"];
    return lines && /^\d+$/.test(lines) && styles.overflow === "hidden" && styles.display === "-webkit-box" && styles["-webkit-box-orient"] === "vertical" ? [`line-clamp-${lines}`] : null;
  } },
];

/** Styles as Tailwind 4 classes: the default scale where it says the same, a value in brackets otherwise. */
export function toTailwind(declared: Rules): string[] {
  const styles = lay({}, declared);
  const outside: string[] = [];
  for (const [prefix, name] of [["p", "padding"], ["m", "margin"]] as const) {
    const base = styles[name] === undefined ? [] : fourSides(styles[name]);
    outside.push(...sides(SIDES.map((side, i) => styles[`${name}-${side}`] ?? base[i]), sideNames(prefix), spacing));
  }
  const classes: string[] = [];
  const written = new Set<string>();
  for (const [property, value] of Object.entries(styles)) {
    if (/^(padding|margin)(-|$)/.test(property) || written.has(property)) continue;
    const group = GROUPS.find(({ of, write }) => of.test(property) && write(styles));
    if (group) {
      classes.push(...group.write(styles)!);
      for (const name of Object.keys(styles)) if (group.of.test(name)) written.add(name);
      continue;
    }
    const words = KEYWORDS[property];
    const keyword = words && Object.hasOwn(words, value) ? words[value] : undefined;
    const write = WRITERS[property];
    if (keyword) classes.push(keyword);
    else if (write && !GLOBAL.test(value)) classes.push(...[write(value)].flat());
    else classes.push(arbitrary(property, value));
  }
  return [...new Set([...classes, ...outside])];
}
