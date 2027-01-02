import { BASELINE_CSS, CANVAS_INERT, effectiveStyles, ROOT_STYLES } from "../core/baseline.ts";
import { isSvgTag, scopeValue } from "../core/sanitizer.ts";
import { resolveStyleTokens, resolveSvgAttrs } from "../core/tokens.ts";
import type { CanvasDoc, LayerNode, StyleMap } from "../core/types.ts";

type LayerElement = HTMLElement | SVGElement;
const SVG_NS = "http://www.w3.org/2000/svg";
const FOCUSABLE = new Set(["button", "input", "textarea"]);
// Movement and resize use independent longhands (the document expands inset).
const GEOMETRY = new Set(["transform", "rotate", "scale", "translate", "opacity", "left", "top", "right", "bottom", "width", "height"]);
type Preview = {
  geometry: Map<string, string | null>;
  other?: [string, string | null][];
};

const rootRule = Object.entries(ROOT_STYLES).map(([name, value]) => `${name}:${value}`).join(";");
export const SHADOW_CSS = `${BASELINE_CSS}
.artboard{all:initial;display:block;box-sizing:border-box;position:relative;width:100%;height:100%;overflow:hidden;${rootRule}}
.artboard:lang(ko),[lang="ko" i],[lang^="ko-" i]{word-break:keep-all}
[data-goat-hidden]{display:none!important}
[data-goat-editing]{outline:none;white-space:pre-wrap!important;text-transform:none!important;cursor:text;min-width:1ch;user-select:text;-webkit-user-select:text}
`;

let sharedSheet: CSSStyleSheet | null = null;
function shadowSheet(): CSSStyleSheet {
  if (!sharedSheet) {
    sharedSheet = new CSSStyleSheet();
    sharedSheet.replaceSync(SHADOW_CSS);
  }
  return sharedSheet;
}

/**
 * Draws one artboard inside its own shadow root. Each layer keeps its element for life, and only what differs from the
 * last drawn version is written. Elements are built from checked data, never from an HTML string.
 */
export class FrameRenderer {
  readonly frameId: string;
  readonly host: HTMLDivElement;
  readonly shadow: ShadowRoot;
  /** DOM writes since the start. Tests use it to prove that an edit touches only its own layer. */
  writes = 0;
  /** The layer whose text a person is typing. Its content is left alone until they finish. */
  editing: string | null = null;
  private readonly elements = new Map<string, LayerElement>();
  private tokens: CanvasDoc["tokens"];
  private readonly drawn = new Map<string, LayerNode>();
  private readonly previews = new WeakMap<LayerElement, Preview>();

  constructor(frameId: string) {
    this.frameId = frameId;
    this.host = document.createElement("div");
    this.host.className = "artboard-host";
    this.host.dataset.frameId = frameId;
    this.shadow = this.host.attachShadow({ mode: "open" });
    this.shadow.adoptedStyleSheets = [shadowSheet()];
  }

  elementOf(id: string): LayerElement | null {
    return this.elements.get(id) ?? null;
  }

  render(doc: CanvasDoc): void {
    const root = doc.nodes[this.frameId];
    if (!root) return;
    const seen = new Set<string>();
    const element = this.draw(doc, root, seen);
    this.tokens = doc.tokens;
    if (element.parentNode !== this.shadow) {
      element.classList.add("artboard");
      this.shadow.append(element);
    }
    for (const [id, stale] of this.elements) {
      if (seen.has(id)) continue;
      stale.remove();
      this.elements.delete(id);
      this.drawn.delete(id);
      this.writes += 1;
    }
  }

  /** Writes styles for the length of a gesture. `restore` brings the document's own styles back. */
  preview(id: string, styles: Readonly<Record<string, string | null>>): void {
    const element = this.elements.get(id);
    if (!element) return;
    let preview = this.previews.get(element);
    if (!preview) {
      preview = { geometry: new Map() };
      this.previews.set(element, preview);
    }
    // A raw inset preview can overwrite any cached side. Keep it and its overrides in input order.
    const inset = "inset" in styles || preview.other?.some(([name]) => name === "inset");
    if (inset) preview.geometry.clear();
    let other: Preview["other"];
    for (const name in styles) {
      const value = styles[name]!;
      if (CANVAS_INERT.has(name)) continue;
      if (inset || !GEOMETRY.has(name)) {
        (other ??= []).push([name, value]);
        continue;
      }
      if (preview.geometry.get(name) === value) continue;
      preview.geometry.set(name, value);
      this.setStyle(element.style, name, value);
    }
    // Shorthands and their longhands can overwrite one another. Compare them in declaration order.
    const previous = preview.other;
    if (!other || (previous?.length === other.length && other.every(([name, value], i) =>
      previous[i]![0] === name && previous[i]![1] === value))) return;
    preview.other = other;
    for (const [name, value] of other) {
      if (value === null) element.style.removeProperty(name);
      else element.style.setProperty(name, scopeValue(name, value, this.frameId));
      this.writes += 1;
    }
  }

  restore(id: string): void {
    const element = this.elements.get(id);
    const node = this.drawn.get(id);
    if (!element || !node) return;
    const preview = this.previews.get(element);
    this.previews.delete(element);
    const styles = resolveStyleTokens(effectiveStyles(node), this.tokens);
    const { style } = element;
    if (!preview?.other && !("inset" in styles)) {
      // Move gestures can also write translate and opacity directly, without a preview.
      for (const name of GEOMETRY) {
        if (name === "translate" || name === "opacity" || preview?.geometry.has(name)) {
          this.setStyle(style, name, styles[name] ?? null);
        }
      }
      return;
    }
    // Let CSSOM expand overlapping declarations, then change only differing longhands on the layer.
    const target = document.createElement("div").style;
    for (const name in styles) {
      if (!CANVAS_INERT.has(name)) target.setProperty(name, scopeValue(name, styles[name]!, this.frameId));
    }
    for (const name of Array.from(style)) {
      if (!target.getPropertyValue(name)) this.setStyle(style, name, null);
    }
    for (const name of Array.from(target)) this.setStyle(style, name, target.getPropertyValue(name));
  }

  private setStyle(style: CSSStyleDeclaration, name: string, value: string | null): void {
    if (style.getPropertyValue(name) === (value ?? "")) return;
    if (value === null) style.removeProperty(name);
    else style.setProperty(name, value);
    this.writes += 1;
  }

  private draw(doc: CanvasDoc, node: LayerNode, seen: Set<string>): LayerElement {
    seen.add(node.id);
    let element = this.elements.get(node.id);
    let before = this.drawn.get(node.id);
    if (!element || before?.tag !== node.tag) {
      element?.remove();
      element = isSvgTag(node.tag) ? document.createElementNS(SVG_NS, node.tag) : document.createElement(node.tag);
      element.setAttribute("data-layer-id", node.id);
      if (FOCUSABLE.has(node.tag)) element.setAttribute("tabindex", "-1");
      this.elements.set(node.id, element);
      before = undefined;
      this.writes += 1;
    }
    if (before !== node || this.tokens !== doc.tokens) {
      const preview = this.previews.get(element);
      if (preview) {
        // A render can replace preview values. Invalidate the cache and reconcile against the new node on restore.
        preview.geometry.clear();
        preview.other = [];
      }
      const oldStyles = before ? resolveStyleTokens(effectiveStyles(before), this.tokens) : {};
      this.writeStyles(element, oldStyles, resolveStyleTokens(effectiveStyles(node), doc.tokens));
      const svg = isSvgTag(node.tag);
      const oldAttrs = before?.attrs ?? {};
      this.writeAttributes(element, svg ? resolveSvgAttrs(oldAttrs, this.tokens) : oldAttrs, node, svg ? resolveSvgAttrs(node.attrs, doc.tokens) : node.attrs);
      if (Boolean(before?.hidden) !== Boolean(node.hidden)) {
        element.toggleAttribute("data-goat-hidden", Boolean(node.hidden));
        this.writes += 1;
      }
      this.drawn.set(node.id, node);
    }
    if (node.children.length === 0) {
      const text = node.text ?? "";
      if (this.editing !== node.id && (element.childElementCount > 0 || element.textContent !== text)) {
        element.textContent = text;
        this.writes += 1;
      }
      return element;
    }
    if (before && before.children.length === 0) element.textContent = "";
    // Drawn before any is placed: a child may take a layer out of this very element.
    const children = node.children.map((id) => doc.nodes[id]).filter((child) => child !== undefined).map((child) => this.draw(doc, child, seen));
    // Taking an element out of the page, even for a moment, ends the typing in it. So the others move around that one.
    const typed = this.editing === null ? null : this.elements.get(this.editing) ?? null;
    const fixed = typed && children.find((child) => child.contains(typed) && child.parentNode === element);
    let cursor = element.firstChild;
    for (const drawn of children) {
      while (drawn === fixed && cursor && cursor !== drawn) {
        const next: ChildNode | null = cursor.nextSibling;
        element.append(cursor);
        this.writes += 1;
        cursor = next;
      }
      if (drawn === cursor) cursor = cursor.nextSibling;
      else {
        element.insertBefore(drawn, cursor);
        this.writes += 1;
      }
    }
    while (cursor) {
      const next = cursor.nextSibling;
      cursor.remove();
      this.writes += 1;
      cursor = next;
    }
    return element;
  }

  private writeStyles(element: LayerElement, before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): void {
    let replay = false;
    for (const name in before) {
      if (!(name in after)) {
        replay = true;
        element.style.removeProperty(name);
        this.writes += 1;
      }
    }
    for (const name in after) {
      if (CANVAS_INERT.has(name) || (!replay && before[name] === after[name])) continue;
      // A changed shorthand resets its longhands, even if their values did not change.
      if (name === "border-radius") replay = true;
      element.style.setProperty(name, scopeValue(name, after[name]!, this.frameId));
      this.writes += 1;
    }
  }

  private writeAttributes(element: LayerElement, before: StyleMap, node: LayerNode, attrs: StyleMap): void {
    for (const name in before) {
      if (!(name in attrs)) {
        element.removeAttribute(name);
        this.writes += 1;
      }
    }
    for (const name in attrs) {
      // A link on the canvas selects. Its target stays in the document and in the export.
      if (before[name] === attrs[name] || (name === "href" && node.tag === "a")) continue;
      element.setAttribute(name, scopeValue(name, attrs[name]!, this.frameId));
      this.writes += 1;
    }
  }
}
