import { BASELINE_CSS, CANVAS_INERT, effectiveStyles, ROOT_STYLES } from "../core/baseline.ts";
import { isSvgTag, scopeValue } from "../core/sanitizer.ts";
import { resolveStyleTokens, resolveSvgAttrs } from "../core/tokens.ts";
import type { CanvasDoc, LayerNode, StyleMap } from "../core/types.ts";

type LayerElement = HTMLElement | SVGElement;
const SVG_NS = "http://www.w3.org/2000/svg";
const FOCUSABLE = new Set(["button", "input", "textarea"]);

const rootRule = Object.entries(ROOT_STYLES).map(([name, value]) => `${name}:${value}`).join(";");
export const SHADOW_CSS = `${BASELINE_CSS}
.artboard{all:initial;display:block;box-sizing:border-box;position:relative;width:100%;height:100%;overflow:hidden;${rootRule}}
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
    for (const [name, value] of Object.entries(styles)) {
      if (value === null) element.style.removeProperty(name);
      else element.style.setProperty(name, value);
    }
  }

  restore(id: string): void {
    const element = this.elements.get(id);
    const node = this.drawn.get(id);
    if (!element || !node) return;
    element.removeAttribute("style");
    this.writeStyles(element, {}, resolveStyleTokens(effectiveStyles(node), this.tokens));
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
    let cursor = element.firstChild;
    for (const drawn of children) {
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
