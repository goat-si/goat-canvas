export interface Color {
  /** #rrggbb */
  readonly hex: string;
  /** 0 to 1 */
  readonly alpha: number;
}

const two = (value: number) => Math.round(Math.min(255, Math.max(0, value))).toString(16).padStart(2, "0");

/** Reads hex, rgb() and the color(srgb ...) form of computed styles. Other notations give null. */
export function parseColor(value: string | undefined): Color | null {
  const text = value?.trim().toLowerCase() ?? "";
  if (text === "transparent") return { hex: "#000000", alpha: 0 };
  if (text === "white") return { hex: "#ffffff", alpha: 1 };
  if (text === "black") return { hex: "#000000", alpha: 1 };
  const hex = /^#([0-9a-f]{3,8})$/.exec(text)?.[1];
  if (hex && [3, 4, 6, 8].includes(hex.length)) {
    const full = hex.length <= 4 ? [...hex].map((digit) => digit + digit).join("") : hex;
    return { hex: `#${full.slice(0, 6)}`, alpha: full.length === 8 ? Number.parseInt(full.slice(6), 16) / 255 : 1 };
  }
  const call = /^(rgba?|color)\(\s*(?:srgb\s+)?([^)]+)\)$/.exec(text);
  if (!call) return null;
  const parts = call[2]!.split(/[\s,/]+/).filter(Boolean);
  const scale = call[1] === "color" ? 255 : 1;
  const channel = (part: string) => (part.endsWith("%") ? (Number.parseFloat(part) / 100) * 255 : Number(part) * scale);
  const [r, g, b] = parts.slice(0, 3).map(channel);
  const alpha = parts[3] === undefined ? 1 : parts[3].endsWith("%") ? Number.parseFloat(parts[3]) / 100 : Number(parts[3]);
  if (r === undefined || g === undefined || b === undefined || [r, g, b, alpha].some(Number.isNaN)) return null;
  return { hex: `#${two(r)}${two(g)}${two(b)}`, alpha };
}

export function formatColor({ hex, alpha }: Color): string {
  if (alpha >= 1) return hex;
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${Math.round(alpha * 100) / 100})`;
}
