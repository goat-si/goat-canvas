import { useLayoutEffect, useMemo } from "react";
import { MIXED } from "../components/controls.tsx";
import { resolveTokenValue } from "../core/tokens.ts";
import { isLocked } from "../core/tree.ts";
import type { ArtboardFrame, CanvasDoc, LayerNode, LayerPatchOp, StyleInput } from "../core/types.ts";
import type { CanvasView } from "../interaction/canvasView.ts";
import type { Editor } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";

type Preview = Readonly<Record<string, string | null>>;

/** What the sections of the inspector work with: the selected layers, their styles, and the ways to show and store a change. */
export interface Bench {
  readonly editor: Editor;
  readonly view: CanvasView;
  readonly doc: CanvasDoc;
  readonly nodes: readonly LayerNode[];
  readonly first: LayerNode;
  /** Set when one artboard is selected. */
  readonly frame: ArtboardFrame | null;
  readonly locked: boolean;
  readonly drawing: boolean;
  /** The stored value, "" when it is not set, or `MIXED` when the layers differ. */
  read(property: string): string;
  /** What the browser shows for a property that is not set. Only if it is the same for every selected layer. */
  now(property: string, format?: (style: CSSStyleDeclaration) => string): string;
  set(styles: StyleInput, label: string): void;
  /** `set` where each layer gets styles of its own, still as one step. */
  setEach(styles: (node: LayerNode) => StyleInput, label: string): void;
  put(property: string, label: string): (value: string) => void;
  /** Shows styles on the canvas without storing them. null brings the stored ones back. */
  preview(styles: Preview | ((node: LayerNode) => Preview) | null): void;
  /** `preview` for one property, in the form a dragged field needs. */
  scrub(property: string): (value: string | null) => void;
}

/** A length for a field: px goes without saying, and two decimals are enough to read. */
export const shorten = (value: string) => value.replace(/^(-?[\d.]+)px$/, (_all, number: string) => String(Math.round(Number(number) * 100) / 100));
/** A bare number means px. Anything else must be a length the browser understands. */
export const length = (property: string) => (text: string): string | null => {
  if (text === "") return "";
  const value = /^-?[\d.]+$/.test(text) ? `${text}px` : text;
  return CSS.supports(property, value) ? value : null;
};
export const px = (text: string) => (/^-?\d+(\.\d+)?(px)?$/.test(text) ? `${Number.parseFloat(text)}px` : null);

/** One queue per selection. A commit uses the field's latest draft, never the last painted frame. */
function previewQueue(view: CanvasView, doc: CanvasDoc, nodes: readonly LayerNode[]) {
  let frame: number | null = null;
  let latest: Parameters<Bench["preview"]>[0] = null;
  let painted = false;
  const restore = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    latest = null;
    if (!painted) return;
    painted = false;
    for (const node of nodes) view.stage.rendererFor(node.id)?.restore(node.id);
    view.overlay.invalidate();
  };
  const paint = () => {
    frame = null;
    if (!latest) return;
    painted = true;
    for (const node of nodes) {
      const styles = typeof latest === "function" ? latest(node) : latest;
      const resolved = Object.fromEntries(Object.entries(styles).map(([name, value]) =>
        [name, value === null ? null : resolveTokenValue(value, doc.tokens)]));
      view.stage.rendererFor(node.id)?.preview(node.id, resolved);
    }
    view.overlay.invalidate();
  };
  const preview: Bench["preview"] = (styles) => {
    if (!styles) return restore();
    latest = styles;
    frame ??= requestAnimationFrame(paint);
  };
  return { preview, restore };
}

export function useBench(): Bench | null {
  const { editor, view } = useApp();
  const doc = useEditor((state) => state.doc);
  const selection = useEditor((state) => state.selection);
  const typingId = useEditor((state) => state.typingId);
  const nodes = useMemo(() => selection.map((id) => doc.nodes[id]).filter((node) => node !== undefined), [selection, doc]);
  const { preview, restore } = useMemo(() => previewQueue(view, doc, nodes), [view, doc, nodes]);
  useLayoutEffect(() => restore, [restore]);
  const first = nodes[0];
  if (!first) return null;
  const computed = nodes.map((node) => view.stage.styledElementOf(node.id)).filter((element) => element !== null).map((element) => getComputedStyle(element));
  const read = (property: string): string => {
    const value = first.styles[property] ?? "";
    return nodes.every((node) => (node.styles[property] ?? "") === value) ? value : MIXED;
  };
  const setEach = (styles: (node: LayerNode) => StyleInput, label: string) => {
    restore();
    editor.edit(nodes.map((node): LayerPatchOp => ({ op: "update_style", nodeId: node.id, styles: styles(node) })), label);
  };
  const set = (styles: StyleInput, label: string) => setEach(() => styles, label);
  return {
    editor, view, doc, nodes, first, read, set, setEach, preview,
    frame: nodes.length === 1 ? doc.frames[first.id] ?? null : null,
    // A lock that someone else sets does not end the typing that was begun.
    locked: nodes.some((node) => node.id !== typingId && isLocked(doc, node.id)),
    drawing: nodes.some((node) => node.tag === "svg"),
    now: (property, format = (style) => style.getPropertyValue(property)) => {
      const values = new Set(computed.map(format));
      return values.size === 1 ? shorten([...values][0]!) : values.size > 1 ? MIXED : "";
    },
    put: (property, label) => (value) => set({ [property]: value || null }, label),
    scrub: (property) => (value) => preview(value === null ? null : { [property]: value || null }),
  };
}
