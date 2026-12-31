import { splitTopLevel } from "../core/css.ts";

export interface Stop {
  readonly color: string;
  /** 0 to 100 */
  readonly at: number;
}
export interface Gradient {
  readonly angle: number;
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

/** Reads one linear gradient with an angle or a side, and stops in percent. Everything else gives null and is left alone. */
export function parseGradient(value: string): Gradient | null {
  const inside = /^linear-gradient\((.*)\)$/i.exec(value.trim())?.[1];
  if (inside === undefined || splitTopLevel(value, ",").length !== 1) return null;
  const parts = splitTopLevel(inside, ",");
  const head = parts[0]?.toLowerCase().replace(/\s+/g, " ") ?? "";
  const degrees = /^(-?[\d.]+)deg$/.exec(head)?.[1];
  const angle = degrees !== undefined ? Number(degrees) : head.startsWith("to ") ? SIDE_ANGLES[head] : 180;
  if (angle === undefined || !Number.isFinite(angle)) return null;
  const stops: { color: string; at: number | null }[] = [];
  for (const part of degrees !== undefined || head.startsWith("to ") ? parts.slice(1) : parts) {
    const words = splitTopLevel(part, " ");
    const at = words[1] === undefined ? null : /^-?[\d.]+%$/.test(words[1]) ? Number.parseFloat(words[1]) : Number.NaN;
    if (!words[0] || words.length > 2 || Number.isNaN(at) || /^[\d.-]/.test(words[0])) return null;
    stops.push({ color: words[0], at });
  }
  if (stops.length < 2) return null;
  const placed = placeStops(stops);
  // CSS pushes a stop that lies before its neighbor forward. Sorting it instead would change the picture.
  return placed.some((stop, i) => i > 0 && stop.at < placed[i - 1]!.at) ? null : { angle: ((angle % 360) + 360) % 360, stops: placed };
}

export const formatGradient = ({ angle, stops }: Gradient): string =>
  `linear-gradient(${round(angle)}deg, ${[...stops].sort((a, b) => a.at - b.at).map((stop) => `${stop.color} ${round(stop.at)}%`).join(", ")})`;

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
    if (numbers.length < 2 || numbers.length > 4 || rest.length > 1 || numbers.some((word) => !/^-?[\d.]+px$/.test(word) && Number(word) !== 0)) return null;
    const [x = 0, y = 0, blur = 0, spread = 0] = numbers.map(Number.parseFloat);
    shadows.push({ x, y, blur, spread, color: rest[0] ?? "currentcolor", inset: words.some((word) => word.toLowerCase() === "inset") });
  }
  return shadows;
}

const px = (value: number) => (value === 0 ? "0" : `${round(value)}px`);
export const formatShadows = (shadows: readonly Shadow[]): string =>
  shadows.map(({ x, y, blur, spread, color, inset }) => [...(inset ? ["inset"] : []), px(x), px(y), px(blur), ...(spread === 0 ? [] : [px(spread)]), color].join(" ")).join(", ");

export const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"] as const;
export type Corners = readonly [string, string, string, string];

/** The four corners of a layer, from the short form and the long ones. null for elliptic corners. */
export function readCorners(styles: Readonly<Record<string, string>>): Corners | null {
  const short = splitTopLevel(styles["border-radius"] ?? "", " ");
  if ((styles["border-radius"] ?? "").includes("/")) return null;
  const [a = "", b = a, c = a, d = b] = short;
  const found = [a, b, c, d].map((value, i) => styles[`border-${CORNERS[i]}-radius`] ?? value);
  return found.some((value) => splitTopLevel(value, " ").length > 1) ? null : (found as unknown as Corners);
}

/** The same corners with one of them changed. Elliptic corners stay as they are. */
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
