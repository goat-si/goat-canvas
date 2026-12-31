import { ROOT_STYLES } from "../core/baseline.ts";
import { isSvgTag, scopeValue } from "../core/sanitizer.ts";
import { resolveStyleTokens, resolveSvgAttrs } from "../core/tokens.ts";
import type { CanvasDoc, LayerNode, StyleMap } from "../core/types.ts";
import type { Rect } from "../core/rects.ts";

export const DEFAULT_ARTBOARD_BG = "#ffffff";

export const escapeXml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const parsePx = (value: string | undefined, fallback = 0): number => {
  if (!value) return fallback;
  const trimmed = value.trim();
  if (trimmed === "0") return 0;
  const match = /^-?\d+(?:\.\d+)?(?=px$|$)/.exec(trimmed);
  return match ? Number.parseFloat(match[0]) : fallback;
};

export const parseUnitlessOrPx = (value: string | undefined, base: number, fallback: number): number => {
  if (!value) return fallback;
  const trimmed = value.trim();
  if (trimmed.endsWith("px")) return parsePx(trimmed, fallback);
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) && num > 0 ? num * base : fallback;
};

export const isTransparentColor = (value: string | undefined): boolean => {
  if (!value) return true;
  const normalized = value.trim().toLowerCase();
  return normalized === "" || normalized === "transparent" || normalized === "none" || normalized === "rgba(0, 0, 0, 0)" || normalized === "rgb(0 0 0 / 0)";
};

interface CornerRadii {
  readonly tl: number;
  readonly tr: number;
  readonly br: number;
  readonly bl: number;
}

function parseRadii(styles: Readonly<Record<string, string>>, w: number, h: number): CornerRadii {
  const maxR = Math.min(w, h) / 2;
  const clamp = (v: number) => Math.max(0, Math.min(maxR, v));
  const shorthand = styles["border-radius"];
  let tl = 0;
  let tr = 0;
  let br = 0;
  let bl = 0;
  if (shorthand) {
    const parts = shorthand.trim().split(/\s+/).map((part) => (part.endsWith("%") ? (Number.parseFloat(part) / 100) * Math.min(w, h) : parsePx(part, 0)));
    tl = parts[0] ?? 0;
    tr = parts[1] ?? tl;
    br = parts[2] ?? tl;
    bl = parts[3] ?? tr;
  }
  if (styles["border-top-left-radius"]) tl = parsePx(styles["border-top-left-radius"], tl);
  if (styles["border-top-right-radius"]) tr = parsePx(styles["border-top-right-radius"], tr);
  if (styles["border-bottom-right-radius"]) br = parsePx(styles["border-bottom-right-radius"], br);
  if (styles["border-bottom-left-radius"]) bl = parsePx(styles["border-bottom-left-radius"], bl);
  return { tl: clamp(tl), tr: clamp(tr), br: clamp(br), bl: clamp(bl) };
}

function roundedRectPath(x: number, y: number, w: number, h: number, r: CornerRadii): string {
  const x2 = x + w;
  const y2 = y + h;
  return [
    `M${(x + r.tl).toFixed(2)},${y.toFixed(2)}`,
    `H${(x2 - r.tr).toFixed(2)}`,
    r.tr > 0 ? `A${r.tr.toFixed(2)},${r.tr.toFixed(2)} 0 0 1 ${x2.toFixed(2)},${(y + r.tr).toFixed(2)}` : "",
    `V${(y2 - r.br).toFixed(2)}`,
    r.br > 0 ? `A${r.br.toFixed(2)},${r.br.toFixed(2)} 0 0 1 ${(x2 - r.br).toFixed(2)},${y2.toFixed(2)}` : "",
    `H${(x + r.bl).toFixed(2)}`,
    r.bl > 0 ? `A${r.bl.toFixed(2)},${r.bl.toFixed(2)} 0 0 1 ${x.toFixed(2)},${(y2 - r.bl).toFixed(2)}` : "",
    `V${(y + r.tl).toFixed(2)}`,
    r.tl > 0 ? `A${r.tl.toFixed(2)},${r.tl.toFixed(2)} 0 0 1 ${(x + r.tl).toFixed(2)},${y.toFixed(2)}` : "",
    "Z",
  ].filter(Boolean).join(" ");
}

interface ParsedBorder {
  readonly width: number;
  readonly color: string;
}

function parseSideBorder(styles: Readonly<Record<string, string>>, side: "top" | "right" | "bottom" | "left"): ParsedBorder {
  const wStr = styles[`border-${side}-width`] ?? styles["border-width"];
  const cStr = styles[`border-${side}-color`] ?? styles["border-color"];
  const stStr = styles[`border-${side}-style`] ?? styles["border-style"];
  const shorthand = styles[`border-${side}`] ?? styles.border;
  let width = parsePx(wStr, 0);
  let color = cStr ?? "";
  if (shorthand && shorthand !== "none" && shorthand !== "0") {
    const tokens = shorthand.trim().split(/\s+/);
    for (const token of tokens) {
      if (/^\d/.test(token)) width = width || parsePx(token, 0);
      else if (token !== "solid" && token !== "dashed" && token !== "dotted") color = color || token;
    }
  }
  if (stStr === "none" || width <= 0 || isTransparentColor(color)) return { width: 0, color: "" };
  return { width, color };
}

function extractBalancedArgs(input: string, fnName: string): string | null {
  const idx = input.toLowerCase().indexOf(`${fnName.toLowerCase()}(`);
  if (idx < 0) return null;
  let depth = 0;
  const start = idx + fnName.length + 1;
  for (let i = start; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      if (depth === 0) return input.slice(start, i);
      depth -= 1;
    }
  }
  return null;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const token = input.slice(start, i).trim();
      if (token) parts.push(token);
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseLinearGradient(value: string, gradId: string): { readonly def: string; readonly fill: string } | null {
  const inner = extractBalancedArgs(value, "linear-gradient");
  if (!inner) return null;
  const parts = splitTopLevelCommas(inner);
  if (parts.length < 2) return null;
  let angleDeg = 180;
  let startIndex = 0;
  const first = parts[0]!;
  const degMatch = /^(-?\d+(?:\.\d+)?)deg$/i.exec(first);
  if (degMatch) {
    angleDeg = Number.parseFloat(degMatch[1]!);
    startIndex = 1;
  } else if (first.startsWith("to ")) {
    if (first.includes("right")) angleDeg = 90;
    else if (first.includes("left")) angleDeg = 270;
    else if (first.includes("top")) angleDeg = 0;
    startIndex = 1;
  }
  const stops = parts.slice(startIndex);
  if (stops.length < 2) return null;
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  const x1 = 50 - Math.cos(rad) * 50;
  const y1 = 50 - Math.sin(rad) * 50;
  const x2 = 50 + Math.cos(rad) * 50;
  const y2 = 50 + Math.sin(rad) * 50;
  const stopTags = stops.map((stop, idx) => {
    const offsetMatch = /\s+(\d+(?:\.\d+)?%|\d+(?:\.\d+)?px)$/.exec(stop);
    const color = (offsetMatch ? stop.slice(0, offsetMatch.index) : stop).trim();
    const offset = offsetMatch ? offsetMatch[1]! : `${Math.round((idx / (stops.length - 1)) * 100)}%`;
    return `<stop offset="${escapeXml(offset)}" stop-color="${escapeXml(color)}"/>`;
  }).join("");
  return {
    def: `<linearGradient id="${gradId}" x1="${x1.toFixed(1)}%" y1="${y1.toFixed(1)}%" x2="${x2.toFixed(1)}%" y2="${y2.toFixed(1)}%">${stopTags}</linearGradient>`,
    fill: `url(#${gradId})`,
  };
}

function serializeNativeSvgNode(doc: CanvasDoc, node: LayerNode, frameId: string, rect?: Rect): string {
  const attrs: string[] = [];
  if (node.tag === "svg" && rect) {
    attrs.push(`x="${rect.x.toFixed(2)}"`, `y="${rect.y.toFixed(2)}"`, `width="${rect.width.toFixed(2)}"`, `height="${rect.height.toFixed(2)}"`);
  }
  for (const [key, value] of Object.entries(resolveSvgAttrs(node.attrs, doc.tokens))) {
    if (node.tag === "svg" && rect && (key === "x" || key === "y" || key === "width" || key === "height")) continue;
    attrs.push(`${key}="${escapeXml(scopeValue(key, value, frameId))}"`);
  }
  const stylePairs = Object.entries(resolveStyleTokens(node.styles, doc.tokens)).filter(([key]) => key !== "width" && key !== "height" && key !== "position" && key !== "left" && key !== "top");
  if (stylePairs.length > 0) {
    attrs.push(`style="${escapeXml(stylePairs.map(([k, v]) => `${k}:${scopeValue(k, v, frameId)}`).join(";"))}"`);
  }
  const open = `<${node.tag}${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}`;
  if (node.children.length === 0 && !node.text) return `${open}/>`;
  const inner = node.children.length > 0
    ? node.children.map((childId) => doc.nodes[childId]).filter((c): c is LayerNode => Boolean(c && !c.hidden)).map((c) => serializeNativeSvgNode(doc, c, frameId)).join("")
    : escapeXml(node.text ?? "");
  return `${open}>${inner}</${node.tag}>`;
}

interface InheritedText {
  readonly color: string;
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly fontWeight: string;
  readonly fontStyle: string;
  readonly lineHeight: number;
  readonly textAlign: string;
}

function textStyle(s: StyleMap, node: LayerNode, inherited: InheritedText, fontFallback: string): InheritedText {
  const fontSize = parsePx(s["font-size"], inherited.fontSize);
  return {
    color: s.color ?? inherited.color,
    fontFamily: s["font-family"] ? `${s["font-family"]}, ${fontFallback}` : inherited.fontFamily,
    fontSize,
    fontWeight: s["font-weight"] ?? (node.tag === "strong" || node.tag === "b" ? "700" : inherited.fontWeight),
    fontStyle: s["font-style"] ?? inherited.fontStyle,
    lineHeight: parseUnitlessOrPx(s["line-height"], fontSize, inherited.lineHeight),
    textAlign: s["text-align"] ?? (node.tag === "button" ? "center" : inherited.textAlign),
  };
}

function drawBox(s: StyleMap, rect: Rect, radii: CornerRadii, uniformRadius: boolean, backdrop: string | null, defs: string[]): string[] {
  const parts: string[] = [];
  // Background fill (solid color or linear-gradient).
  let fill = "";
  const bgProp = s["background-image"] ?? s.background ?? s["background-color"];
  if (backdrop !== null) {
    if (backdrop === "transparent") fill = "";
    else if (backdrop !== "artboard") fill = backdrop;
    else if (bgProp && !isTransparentColor(bgProp)) fill = bgProp;
    else fill = DEFAULT_ARTBOARD_BG;
  } else if (bgProp && !isTransparentColor(bgProp)) {
    fill = bgProp;
  }
  if (fill.includes("linear-gradient(")) {
    const grad = parseLinearGradient(fill, `grad-${defs.length + 1}`);
    if (grad) {
      defs.push(grad.def);
      fill = grad.fill;
    } else {
      fill = "";
    }
  }

  const topB = parseSideBorder(s, "top");
  const rightB = parseSideBorder(s, "right");
  const bottomB = parseSideBorder(s, "bottom");
  const leftB = parseSideBorder(s, "left");
  const uniformBorder = topB.width > 0 && topB.width === rightB.width && topB.width === bottomB.width && topB.width === leftB.width && topB.color === rightB.color && topB.color === bottomB.color && topB.color === leftB.color;

  if (fill || uniformBorder) {
    const strokeAttrs = uniformBorder ? ` stroke="${escapeXml(topB.color)}" stroke-width="${topB.width}"` : "";
    const fillAttr = fill ? `fill="${escapeXml(fill)}"` : `fill="none"`;
    if (uniformRadius) {
      const rAttr = radii.tl > 0 ? ` rx="${radii.tl.toFixed(2)}" ry="${radii.tl.toFixed(2)}"` : "";
      parts.push(`<rect x="${rect.x.toFixed(2)}" y="${rect.y.toFixed(2)}" width="${rect.width.toFixed(2)}" height="${rect.height.toFixed(2)}"${rAttr} ${fillAttr}${strokeAttrs}/>`);
    } else {
      parts.push(`<path d="${roundedRectPath(rect.x, rect.y, rect.width, rect.height, radii)}" ${fillAttr}${strokeAttrs}/>`);
    }
  }

  // Individual side borders when asymmetric (e.g. border-bottom: 1px solid #e2e4e8).
  if (!uniformBorder) {
    if (topB.width > 0) parts.push(`<line x1="${rect.x.toFixed(2)}" y1="${(rect.y + topB.width / 2).toFixed(2)}" x2="${(rect.x + rect.width).toFixed(2)}" y2="${(rect.y + topB.width / 2).toFixed(2)}" stroke="${escapeXml(topB.color)}" stroke-width="${topB.width}"/>`);
    if (bottomB.width > 0) parts.push(`<line x1="${rect.x.toFixed(2)}" y1="${(rect.y + rect.height - bottomB.width / 2).toFixed(2)}" x2="${(rect.x + rect.width).toFixed(2)}" y2="${(rect.y + rect.height - bottomB.width / 2).toFixed(2)}" stroke="${escapeXml(bottomB.color)}" stroke-width="${bottomB.width}"/>`);
    if (leftB.width > 0) parts.push(`<line x1="${(rect.x + leftB.width / 2).toFixed(2)}" y1="${rect.y.toFixed(2)}" x2="${(rect.x + leftB.width / 2).toFixed(2)}" y2="${(rect.y + rect.height).toFixed(2)}" stroke="${escapeXml(leftB.color)}" stroke-width="${leftB.width}"/>`);
    if (rightB.width > 0) parts.push(`<line x1="${(rect.x + rect.width - rightB.width / 2).toFixed(2)}" y1="${rect.y.toFixed(2)}" x2="${(rect.x + rect.width - rightB.width / 2).toFixed(2)}" y2="${(rect.y + rect.height).toFixed(2)}" stroke="${escapeXml(rightB.color)}" stroke-width="${rightB.width}"/>`);
  }
  return parts;
}

export function drawVector(doc: CanvasDoc, id: string, frameId: string, rects: ReadonlyMap<string, Rect>, background: string, fontFallback: string) {
  const originRect = rects.get(id);
  if (!originRect) throw new Error("A hidden or empty layer has no picture");
  const width = Math.max(1, Math.ceil(originRect.width));
  const height = Math.max(1, Math.ceil(originRect.height));
  const defs: string[] = [];
  let defSeq = 0;

  const defaultText: InheritedText = {
    color: ROOT_STYLES.color ?? "#000000",
    fontFamily: fontFallback,
    fontSize: 16,
    fontWeight: "400",
    fontStyle: "normal",
    lineHeight: 24,
    textAlign: "left",
  };

  const renderNode = (nodeId: string, inherited: InheritedText, isExportRoot: boolean): string => {
    const node = doc.nodes[nodeId];
    if (!node || node.hidden) return "";
    const absRect = rects.get(nodeId);
    if (!absRect || absRect.width <= 0 || absRect.height <= 0) return "";
    const rect: Rect = { x: absRect.x - originRect.x, y: absRect.y - originRect.y, width: absRect.width, height: absRect.height };

    if (isSvgTag(node.tag)) {
      return serializeNativeSvgNode(doc, node, frameId, rect);
    }

    const s = resolveStyleTokens(node.styles, doc.tokens);
    const nextText = textStyle(s, node, inherited, fontFallback);
    const radii = parseRadii(s, rect.width, rect.height);
    const uniformRadius = radii.tl === radii.tr && radii.tr === radii.br && radii.br === radii.bl;

    const parts = drawBox(s, rect, radii, uniformRadius, isExportRoot && nodeId === frameId ? background : null, defs);
    // Text content.
    if (node.children.length === 0 && node.text) {
      const padL = parsePx(s["padding-left"] ?? s.padding, 0);
      const padR = parsePx(s["padding-right"] ?? s.padding, 0);
      const padT = parsePx(s["padding-top"] ?? s.padding, 0);
      const anchor = nextText.textAlign === "center" ? "middle" : nextText.textAlign === "right" || nextText.textAlign === "end" ? "end" : "start";
      const textX = anchor === "middle" ? rect.x + rect.width / 2 : anchor === "end" ? rect.x + rect.width - padR : rect.x + padL;
      const lines = node.text.split("\n");
      const baselineY = rect.y + padT + nextText.fontSize * 0.85;
      const fontFamilyAttr = escapeXml(nextText.fontFamily.replace(/"/g, "'"));
      const tspans = lines.map((line, idx) =>
        `<tspan x="${textX.toFixed(2)}"${idx > 0 ? ` dy="${nextText.lineHeight.toFixed(2)}"` : ""}>${escapeXml(line)}</tspan>`
      ).join("");
      parts.push(`<text x="${textX.toFixed(2)}" y="${baselineY.toFixed(2)}" fill="${escapeXml(nextText.color)}" font-family="${fontFamilyAttr}" font-size="${nextText.fontSize}" font-weight="${escapeXml(nextText.fontWeight)}"${nextText.fontStyle !== "normal" ? ` font-style="${escapeXml(nextText.fontStyle)}"` : ""} text-anchor="${anchor}">${tspans}</text>`);
    }

    // Child layers (with clipPath when overflow is hidden).
    if (node.children.length > 0) {
      const childMarkup = node.children.map((childId) => renderNode(childId, nextText, false)).filter(Boolean).join("");
      if (childMarkup) {
        if (s.overflow === "hidden" || nodeId === frameId) {
          defSeq += 1;
          const clipId = `clip-${defSeq}`;
          const clipShape = uniformRadius
            ? `<rect x="${rect.x.toFixed(2)}" y="${rect.y.toFixed(2)}" width="${rect.width.toFixed(2)}" height="${rect.height.toFixed(2)}"${radii.tl > 0 ? ` rx="${radii.tl.toFixed(2)}" ry="${radii.tl.toFixed(2)}"` : ""}/>`
            : `<path d="${roundedRectPath(rect.x, rect.y, rect.width, rect.height, radii)}"/>`;
          defs.push(`<clipPath id="${clipId}">${clipShape}</clipPath>`);
          parts.push(`<g clip-path="url(#${clipId})">${childMarkup}</g>`);
        } else {
          parts.push(childMarkup);
        }
      }
    }

    const opacityAttr = s.opacity && s.opacity !== "1" ? ` opacity="${escapeXml(s.opacity)}"` : "";
    const content = parts.join("");
    if (!content) return "";
    return `<g${opacityAttr}>${content}</g>`;
  };

  const body = renderNode(id, defaultText, true);
  const defsTag = defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${defsTag}${body}</svg>`;
  return { svg, width, height };
}
