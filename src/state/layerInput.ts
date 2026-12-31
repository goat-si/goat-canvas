import type { CanvasDoc, LayerTreeInput, StyleInput } from "../core/types.ts";

/** A layer or artboard as insert input without IDs, so that it can be pasted or restored as a new one. */
export function toInput(doc: CanvasDoc, id: string, change: { left?: number; top?: number; name?: string } = {}): LayerTreeInput {
  const node = doc.nodes[id]!;
  const frame = doc.frames[id];
  const place: StyleInput = frame ? { left: change.left ?? frame.x, top: change.top ?? frame.y, width: frame.width, height: frame.height } : {};
  return {
    tag: node.tag, name: change.name ?? node.name, styles: { ...node.styles, ...place }, attrs: node.attrs,
    ...(node.text !== undefined ? { text: node.text } : {}),
    ...(node.children.length > 0 ? { children: node.children.map((child) => toInput(doc, child)) } : {}),
    ...(node.hidden ? { hidden: true } : {}),
    ...(node.locked ? { locked: true } : {}),
  };
}
