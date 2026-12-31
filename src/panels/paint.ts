import { splitTopLevel } from "../core/css.ts";

export interface Stop {
  readonly color: string;
  /** 0 to 100 */
  readonly at: number;
}
export interface Gradient {
  readonly angle: number;
  /** Absent for linear gradients. An empty shape keeps the CSS radial default. */
  readonly radial?: "" | "circle" | "ellipse";
  readonly stops: readonly Stop[];
}

const round = (value: number) => Math.round(value * 100) / 100;
const SIDE_ANGLES: Readonly<Record<string, number>> = { "to top": 0, "to right": 90, "to bottom": 180, "to left": 270 };

/** Fills in the places that CSS works out itself, which is evenly between the known ones. */
function placeStops(stops: readonly { color: string; at: number | null }[]): Stop[] {
  const at = stops.map((stop, i) => stop.at ?? (i === 0 ? 0 : i === stops.length - 1 ? 100 : null));
  return stops.map(({ color }, i) => {
    if (at[i] !== null) return { color, at: at[i]! };
    let before = i;
    let after = i;
    while (at[before] === null) before -= 1;
    while (at[after] === null) after += 1;
    return { color, at: round(at[before]! + ((at[after]! - at[before]!) * (i - before)) / (after - before)) };
  });
}

const isColor = (word: string) => /^(?:#[\da-f]{3,8}|[a-z]+|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(.+\))$/i.test(word);

export function parseGradient(value: string): Gradient | null {
  return /^linear-gradient\(/i.test(value.trim()) ? parseFillGradient(value) : null;
}

/** Only edit a single gradient whose stops the 0–100% track can represent. */
export function parseFillGradient(value: string): Gradient | null {
  const match = /^(linear|radial)-gradient\((.*)\)$/i.exec(value.trim());
  if (!match || splitTopLevel(value, ",").length !== 1) return null;
  const parts = splitTopLevel(match[2]!, ",");
  const head = parts[0]?.toLowerCase().replace(/\s+/g, " ") ?? "";
  let angle = 180;
  let radial: Gradient["radial"];
  if (match[1]!.toLowerCase() === "radial") {
    radial = head === "circle" || head === "ellipse" ? head : "";
    if (radial) parts.shift();
  } else if (head.startsWith("to ") || head.endsWith("deg")) {
    const degrees = /^(-?(?:\d*\.)?\d+)deg$/.exec(head)?.[1];
    const direction = degrees === undefined ? SIDE_ANGLES[head] : Number(degrees);
    if (direction === undefined || !Number.isFinite(direction)) return null;
    angle = ((direction % 360) + 360) % 360;
    parts.shift();
  }
  const stops: { color: string; at: number | null }[] = [];
  for (const part of parts) {
    const [color, place, extra] = splitTopLevel(part, " ");
    if (!color || extra || (!isColor(color) && !/^\$[a-z][\w-]*$/i.test(color))) return null;
    if (place && !/^(?:\d*\.)?\d+%$/.test(place)) return null;
    const at = place ? Number.parseFloat(place) : null;
    if (at !== null && at > 100) return null;
    stops.push({ color, at });
  }
  if (stops.length < 2) return null;
  const placed = placeStops(stops);
  // Sorting descending positions would change how CSS renders the original.
  if (placed.some((stop, i) => i > 0 && stop.at < placed[i - 1]!.at)) return null;
  return radial === undefined ? { angle, stops: placed } : { radial, angle, stops: placed };
}

export function formatGradient({ angle, radial, stops }: Gradient): string {
  const colors = [...stops].sort((a, b) => a.at - b.at).map((stop) => `${stop.color} ${stop.at}%`).join(", ");
  return radial === undefined ? `linear-gradient(${round(angle)}deg, ${colors})` : `radial-gradient(${radial ? radial + ", " : ""}${colors})`;
}

export function reverseGradient(gradient: Gradient): Gradient {
  return { ...gradient, stops: [...gradient.stops].reverse().map(({ color, at }) => ({ color, at: round(100 - at) })) };
}

export interface Shadow {
  readonly x: number;
  readonly y: number;
  readonly blur: number;
  readonly spread: number;
  readonly color: string;
  readonly inset: boolean;
}

/** Reads a list of shadows in px. null when a part of it is written in another way. */
export function parseShadows(value: string): Shadow[] | null {
  if (!value.trim() || value.trim() === "none") return [];
  const shadows: Shadow[] = [];
  for (const layer of splitTopLevel(value, ",")) {
    const words = splitTopLevel(layer, " ");
    const numbers = words.filter((word) => /^-?(\d|\.\d)/.test(word));
    const rest = words.filter((word) => !numbers.includes(word) && word.toLowerCase() !== "inset");
    if (numbers.length < 2 || numbers.length > 4 || rest.length > 1 || numbers.some((word) => !/^-?(?:\d*\.)?\d+px$/.test(word) && Number(word) !== 0)) return null;
    const [x = 0, y = 0, blur = 0, spread = 0] = numbers.map(Number.parseFloat);
    if (blur < 0 || ![x, y, blur, spread].every(Number.isFinite) || (rest[0] && !isColor(rest[0]))) return null;
    shadows.push({ x, y, blur, spread, color: rest[0] ?? "currentcolor", inset: words.some((word) => word.toLowerCase() === "inset") });
  }
  return shadows;
}

const px = (value: number) => (value === 0 ? "0" : `${round(value)}px`);
export const formatShadows = (shadows: readonly Shadow[]): string =>
  shadows.map(({ x, y, blur, spread, color, inset }) => [...(inset ? ["inset"] : []), px(x), px(y), px(blur), ...(spread === 0 ? [] : [px(spread)]), color].join(" ")).join(", ");

/** Keep other filter functions in order. Multiple blurs cannot share a single field. */
export function parseBlur(text: string) {
  const parts = text.trim() === "none" ? [] : splitTopLevel(text, " ");
  let index = parts.length;
  let value = "";
  for (const [i, part] of parts.entries()) {
    if (/^(brightness|contrast|drop-shadow|grayscale|hue-rotate|invert|opacity|saturate|sepia)\(.*\)$/i.test(part) && !/\)[a-z-]+\(/i.test(part)) continue;
    const blur = /^blur\((?:(\d*\.?\d+)px|(0))\)$/i.exec(part);
    if (!blur || value) return null;
    index = i;
    value = blur[1] ?? blur[2]!;
  }
  return {
    value,
    write(next: string): string | null {
      const result = [...parts];
      result.splice(index, 1, ...(Number(next) > 0 ? [`blur(${next}px)`] : []));
      return result.join(" ") || null;
    },
  };
}

export const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"] as const;
export type Corners = readonly [string, string, string, string];

/** The four corners of a layer, from the short form and the long ones. null when expanding the shorthand could change its meaning. */
export function readCorners(styles: Readonly<Record<string, string>>): Corners | null {
  const short = splitTopLevel(styles["border-radius"] ?? "", " ");
  if (short.length > 4 || (styles["border-radius"] ?? "").includes("/")) return null;
  const [a = "", b = a, c = a, d = b] = short;
  const found = [a, b, c, d].map((value, i) => styles[`border-${CORNERS[i]}-radius`] ?? value);
  return found.some((value) => /\$|^(inherit|initial|unset|revert|revert-layer)$/i.test(value) || splitTopLevel(value, " ").length > 1) ? null : (found as unknown as Corners);
}

/** The same corners with one of them changed. Custom radii stay as they are. */
export function changeCorner(styles: Readonly<Record<string, string>>, at: number, value: string): Record<string, string | null> {
  const corners = readCorners(styles);
  return corners ? writeCorners(corners.map((corner, i) => (i === at ? value : corner)) as unknown as Corners) : {};
}

/** Always the short form alone. Both forms side by side would depend on the order they were written in. */
export function writeCorners(corners: Corners | null): Record<string, string | null> {
  const values = corners?.map((value) => value || "0px");
  const same = values?.every((value) => value === values[0]);
  const short = !values || corners!.every((value) => value === "") ? null : same ? values[0]! : values.join(" ");
  // The long names go first. On an element, removing them later would take the short form away with them.
  return { ...Object.fromEntries(CORNERS.map((corner) => [`border-${corner}-radius`, null])), "border-radius": short };
}
