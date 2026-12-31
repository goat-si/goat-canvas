import { parseColor } from "./color.ts";
import { resolveStyleTokens } from "./tokens.ts";
import { ancestorsOf } from "./tree.ts";
import type { CanvasDoc } from "./types.ts";

export type ContrastCertainty = "certain" | "unknown";
export interface ContrastResult {
  readonly ratio: number | null;
  readonly certainty: ContrastCertainty;
  readonly normalAA: boolean | null;
  readonly largeAA: boolean | null;
  readonly normalAAA: boolean | null;
  readonly largeAAA: boolean | null;
  readonly reason?: string;
}

const channel = (value: number) => {
  const normalized = value / 255;
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
};

export function relativeLuminance(hex: string): number | null {
  const color = parseColor(hex);
  if (!color) return null;
  const rgb = [1, 3, 5].map((offset) => Number.parseInt(color.hex.slice(offset, offset + 2), 16)).map(channel);
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
}

export function composite(foreground: string, background: string): string | null {
  const fg = parseColor(foreground);
  const bg = parseColor(background);
  if (!fg || !bg) return null;
  const alpha = Math.min(1, Math.max(0, fg.alpha));
  const rgb = [1, 3, 5].map((offset) => Math.round((Number.parseInt(fg.hex.slice(offset, offset + 2), 16) * alpha) + (Number.parseInt(bg.hex.slice(offset, offset + 2), 16) * (1 - alpha))));
  return `rgb(${rgb.join(", ")})`;
}

export function contrastRatio(foreground: string, background: string): number | null {
  const fg = composite(foreground, background) ?? foreground;
  const foregroundL = relativeLuminance(fg);
  const backgroundL = relativeLuminance(background);
  if (foregroundL === null || backgroundL === null) return null;
  const light = Math.max(foregroundL, backgroundL);
  const dark = Math.min(foregroundL, backgroundL);
  return (light + 0.05) / (dark + 0.05);
}

export function contrast(foreground: string | undefined, background: string | undefined): ContrastResult {
  if (!foreground || !background || /gradient\(|url\(|image-set\(/i.test(`${foreground} ${background}`)) {
    return { ratio: null, certainty: "unknown", normalAA: null, largeAA: null, normalAAA: null, largeAAA: null, reason: "Images and gradients need a rendered sample" };
  }
  const ratio = contrastRatio(foreground, background);
  if (ratio === null) return { ratio: null, certainty: "unknown", normalAA: null, largeAA: null, normalAAA: null, largeAAA: null, reason: "The color notation could not be sampled" };
  return {
    ratio, certainty: "certain", normalAA: ratio >= 4.5, largeAA: ratio >= 3, normalAAA: ratio >= 7, largeAAA: ratio >= 4.5,
  };
}

/** Start at the outer surface so translucent fills composite over their actual backdrop.
 * An opaque inner layer can make a more distant image irrelevant. */
export function contrastForNode(doc: CanvasDoc, nodeId: string, rendered?: (id: string) => CSSStyleDeclaration | undefined): ContrastResult {
  const node = doc.nodes[nodeId];
  if (!node || node.tag === "img") return contrast(undefined, undefined);
  let foreground = "#000";
  let background: string | undefined = "#fff";
  for (const layer of [...ancestorsOf(doc, nodeId).reverse(), node]) {
    const computed = rendered?.(layer.id);
    const styles = resolveStyleTokens(layer.styles, doc.tokens);
    const read = (key: string) => computed?.getPropertyValue(key) || styles[key];
    if (Number(read("opacity") ?? 1) !== 1 || (read("mix-blend-mode") ?? "normal") !== "normal" ||
        (read("filter") ?? "none") !== "none" || (read("backdrop-filter") ?? "none") !== "none") {
      return { ...contrast(undefined, undefined), reason: "Effects need a rendered sample" };
    }
    foreground = read("-webkit-text-fill-color") ?? read("color") ?? foreground;
    const fill = read("background-color");
    if ((read("background-image") ?? "none") !== "none") background = undefined;
    else if (fill) {
      if (parseColor(fill)?.alpha === 1) background = fill;
      else background = background ? composite(fill, background) ?? undefined : undefined;
    }
  }
  return contrast(foreground, background);
}
