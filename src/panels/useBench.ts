import { MIXED } from "../components/controls.tsx";
import { isLocked } from "../core/tree.ts";
import type { ArtboardFrame, CanvasDoc, LayerNode, LayerPatchOp, StyleInput } from "../core/types.ts";
import type { CanvasView } from "../interaction/canvasView.ts";
import type { Editor } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";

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
  put(property: string, label: string): (value: string) => void;
  /** Shows styles on the canvas without storing them. null brings the stored ones back. */
  preview(styles: Readonly<Record<string, string | null>> | null): void;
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

export function useBench(): Bench | null {
  const { editor, view } = useApp();
  const doc = useEditor((state) => state.doc);
  const selection = useEditor((state) => state.selection);
  const nodes = selection.map((id) => doc.nodes[id]).filter((node) => node !== undefined);
  const first = nodes[0];
  if (!first) return null;
  const computed = nodes.map((node) => view.stage.styledElementOf(node.id)).filter((element) => element !== null).map((element) => getComputedStyle(element));
  const read = (property: string): string => {
    const value = first.styles[property] ?? "";
    return nodes.every((node) => (node.styles[property] ?? "") === value) ? value : MIXED;
  };
  const set = (styles: StyleInput, label: string) => {
    editor.edit(nodes.map((node): LayerPatchOp => ({ op: "update_style", nodeId: node.id, styles })), label);
  };
  const preview = (styles: Readonly<Record<string, string | null>> | null) => {
    for (const node of nodes) {
      const renderer = view.stage.rendererFor(node.id);
      if (styles) renderer?.preview(node.id, styles);
      else renderer?.restore(node.id);
    }
    view.overlay.invalidate();
  };
  return {
    editor, view, doc, nodes, first, read, set, preview,
    frame: nodes.length === 1 ? doc.frames[first.id] ?? null : null,
    locked: nodes.some((node) => isLocked(doc, node.id)),
    drawing: nodes.some((node) => node.tag === "svg"),
    now: (property, format = (style) => style.getPropertyValue(property)) => {
      const values = new Set(computed.map(format));
      return values.size === 1 ? shorten([...values][0]!) : values.size > 1 ? MIXED : "";
    },
    put: (property, label) => (value) => set({ [property]: value || null }, label),
    scrub: (property) => (value) => preview(value === null ? null : { [property]: value || null }),
  };
}
