import { CANVAS_INERT, effectiveStyles } from "./baseline.ts";
import { isTransition } from "./components.ts";
import { mergeRecord, RASTER_DATA_URL, sanitizeStyles, splitTopLevel } from "./css.ts";
import { isId } from "./ids.ts";
import { artworkVisibility, presentationOrder } from "./prototype.ts";
import { PLAYER, PLAYER_CSS } from "./prototypePlayer.ts";
import { cleanName, cleanText, isAllowedTag, isContainerTag, isSvgTag, sanitizeAttrs, scopeValue } from "./sanitizer.ts";
import { resolveStyleTokens, resolveSvgAttrs, sanitizeTokens, type TokenMap } from "./tokens.ts";
import type { CanvasDoc, LayerNode, StyleMap, Transition } from "./types.ts";

interface ArtLayer {
  parent: number;
  tag: string;
  svg: boolean;
  attrs: StyleMap;
  styles: StyleMap;
  text?: string;
  destination?: number;
  transition?: Transition;
}

/** A raster MIME label alone doesn't establish that the bytes are an image. Inspect only the header. */
function raster(value: string): boolean {
  if (!RASTER_DATA_URL.test(value)) return false;
  const start = value.indexOf(",") + 1;
  const prefix = value.slice(start, start + 16);
  if (!/^[A-Za-z0-9+/]{16}$/.test(prefix)) return false;
  const bytes = atob(prefix);
  switch (value.slice("data:image/".length, value.indexOf(";")).toLowerCase()) {
    case "png": return bytes.startsWith("\x89PNG\r\n\x1a\n");
    case "jpg":
    case "jpeg": return bytes.startsWith("\xff\xd8\xff");
    case "gif": return /^GIF8[79]a/.test(bytes);
    case "webp": return bytes.startsWith("RIFF") && bytes.slice(8) === "WEBP";
    case "avif": return /^ftyp(avis|avif)$/.test(bytes.slice(4));
    default: return false;
  }
}

// Only whole, local paint references or embedded raster images can occupy a resource slot.
// Normalize URL case before scoping, including values originating in resolved design tokens.
function resource(name: string, value: string, scope: string): string | null {
  if (!/url\s*\(/i.test(value)) return value;
  const match = /^url\(\s*(["']?)([^"'()\s]+)\1\s*\)$/i.exec(value);
  const image = name === "background-image" || name === "mask-image";
  if (image && !match) {
    const layers = splitTopLevel(value, ",");
    if (layers.length > 1) {
      const images = layers.map((layer) => resource(name, layer, scope));
      return images.includes(null) ? null : images.join(", ");
    }
  }
  const target = match?.[2];
  if (!target) return null;
  if (/^#[\w-]+$/.test(target) && /^(fill|stroke|filter|mask|clip-path|marker-start|marker-mid|marker-end)$/.test(name)) {
    return scopeValue(name, `url(${target})`, scope);
  }
  return image && raster(target) ? `url(${target})` : null;
}

function artwork(node: LayerNode, tokens: TokenMap, scope: string, parent: number): ArtLayer {
  const { tag } = node;
  const svg = isSvgTag(tag);
  const attrs: Record<string, string> = {};
  const checked = mergeRecord({}, sanitizeAttrs(tag, node.attrs, [], tag));
  for (const [name, value] of Object.entries(svg ? resolveSvgAttrs(checked, tokens) : checked)) {
    if (name.startsWith("data-") || name.startsWith("aria-") || name === "role" || name === "for") continue;
    if (!svg && (name === "id" || name === "href")) continue;
    if (name === "src" && !raster(value)) continue;
    if (name === "id" || name === "href") attrs[name] = scopeValue(name, value, scope);
    else {
      const safe = svg ? resource(name, value, scope) : value;
      if (safe !== null) attrs[name] = safe;
    }
  }
  const text = typeof node.text === "string" ? cleanText(node.text) : undefined;
  const input = effectiveStyles({ ...node, text, styles: mergeRecord({}, sanitizeStyles(node.styles, [], tag)) });
  const resolved = resolveStyleTokens(input, tokens);
  const styles: Record<string, string> = {};
  for (const [name, value] of Object.entries(sanitizeStyles(resolved, [], tag))) {
    if (value === null || CANVAS_INERT.has(name)) continue;
    const safe = resource(name, value, scope);
    if (safe !== null) styles[name] = safe;
  }
  return { parent, tag, svg, attrs, styles, text };
}

type Measure = (id: string) => Pick<CSSStyleDeclaration, "width" | "height"> | undefined;

// A transparent flex item still takes up space. Keep only its geometry, never
// its text, resource attributes, descendants, authored paint or destination.
function transparentBox(layer: ArtLayer, dimensions: ReturnType<Measure>): ArtLayer {
  const styles: Record<string, string> = { opacity: "0" };
  for (const [name, value] of Object.entries(layer.styles)) {
    if (/^(?:display|box-sizing|position|inset|left|top|right|bottom|width|height|aspect-ratio|order|align-self|justify-self|min-|max-|flex|grid-|padding-|margin-|border-.*width)/.test(name) && !/url\s*\(/i.test(value)) styles[name] = value;
  }
  if (dimensions) for (const axis of ["width", "height"] as const) {
    if (/^[\d.]+px$/.test(dimensions[axis])) styles[axis] = dimensions[axis];
  }
  return { parent: layer.parent, tag: "div", svg: false, attrs: {}, styles };
}

/** Walk only checked parent/child edges. The player gets local array indexes, never document IDs or selectors. */
function slide(doc: CanvasDoc, id: string, destinations: Map<string, number>, tokens: TokenMap, measure?: Measure) {
  const { width, height } = doc.frames[id]!;
  const root = doc.nodes[id]!;
  if (!isContainerTag(root.tag)) throw new Error("Invalid artboard");
  const layers: ArtLayer[] = [];
  const seen = new Set<string>();
  const scope = "p" + destinations.get(id);
  const stack = [{ key: id, owner: null as string | null, parent: -1 }];
  while (stack.length) {
    const { key, owner, parent } = stack.pop()!;
    const node = doc.nodes[key];
    if (!isId(key) || seen.has(key) || !node || node.id !== key || node.parentId !== owner || !isAllowedTag(node.tag)) continue;
    const visibility = artworkVisibility(node, tokens);
    if (visibility === "hidden") continue;
    seen.add(key);
    const layer = artwork(node, tokens, scope, parent);
    if (visibility === "transparent") {
      if (!layer.svg || layer.tag === "svg") layers.push(transparentBox(layer, measure?.(key)));
      continue;
    }
    const destination = destinations.get(node.linkToArtboardId ?? "");
    if (destination !== undefined && node.linkToArtboardId !== id) {
      layer.destination = destination;
      layer.transition = isTransition(node.transition) ? node.transition : "instant";
    }
    const index = layers.push(layer) - 1;
    if (Array.isArray(node.children) && (layer.svg || isContainerTag(node.tag))) {
      for (let i = node.children.length - 1; i >= 0; i--) stack.push({ key: node.children[i]!, owner: key, parent: index });
    }
  }
  return { width, height, name: cleanName(root.name), layers };
}

export function exportPrototypeHtml(doc: CanvasDoc, pageId: string, locale: "en" | "ko" = "en", measure?: Measure): string {
  const ids = presentationOrder(doc, pageId);
  if (!ids.length) throw new Error("No visible artboards on this page");
  const tokens = sanitizeTokens(doc.tokens);
  const destinations = new Map(ids.map((id, index) => [id, index]));
  const slides = ids.map((id) => slide(doc, id, destinations, tokens, measure));
  // JSON is the only authored content in the file. No '<' can reach the HTML raw-text parser.
  const data = JSON.stringify(slides).replaceAll("<", "\\u003c");
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const ko = locale === "ko";
  return `<!doctype html>
<html lang="${ko ? "ko" : "en"}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ko ? "인터랙티브 프로토타입" : "Interactive prototype"}</title>
<style nonce="${nonce}">${PLAYER_CSS}</style>
</head>
<body>
<header class="bar">
  <strong id="name" aria-live="polite"></strong>
  <span id="count"></span>
  <button id="hints" aria-pressed="false" aria-keyshortcuts="H" title="${ko ? "링크 표시" : "Hotspot hints"} (H)">${ko ? "링크 표시" : "Hints"}</button>
  <button id="prev" aria-label="${ko ? "이전 아트보드" : "Previous artboard"}" aria-keyshortcuts="ArrowLeft">←</button>
  <button id="next" aria-label="${ko ? "다음 아트보드" : "Next artboard"}" aria-keyshortcuts="ArrowRight">→</button>
</header>
<main id="stage" tabindex="-1"></main>
<script type="application/json" id="slides">${data}</script>
<script nonce="${nonce}">${PLAYER}</script>
</body>
</html>
`;
}
