import { createDoc } from "../src/core/pages.ts";
import { applyLayerPatches } from "../src/core/patch.ts";
import type { CanvasDoc, LayerPatchOp } from "../src/core/types.ts";

/** Page `page-1` with artboard `hero`: `title` (text) and `row` holding `a` and `b`. Artboard `side` is empty. */
export function sampleDoc(): CanvasDoc {
  return apply(createDoc(), [
    {
      op: "insert", parentId: "page-1", node: {
        id: "hero", tag: "section", name: "Hero", styles: { width: 800, height: 600, background: "#ffffff" }, children: [
          { id: "title", tag: "h1", name: "Title", text: "Hello", styles: { "font-size": 40 } },
          { id: "row", tag: "div", name: "Row", styles: { display: "flex", gap: 8, padding: "8px 16px" }, children: [
            { id: "a", tag: "button", name: "A", text: "First" }, { id: "b", tag: "button", name: "B", text: "Second" },
          ] },
        ],
      },
    },
    { op: "insert", parentId: "page-1", node: { id: "side", tag: "div", name: "Side", styles: { width: 300, height: 400 } } },
  ]);
}

export const apply = (doc: CanvasDoc, ops: LayerPatchOp[]) => applyLayerPatches(doc, ops).doc;

/** Every rule that must hold for any document, whatever led to it. */
export function treeProblems(doc: CanvasDoc): string[] {
  const problems: string[] = [];
  const listed = new Map<string, number>();
  for (const node of Object.values(doc.nodes)) {
    for (const child of node.children) {
      listed.set(child, (listed.get(child) ?? 0) + 1);
      if (doc.nodes[child]?.parentId !== node.id) problems.push(`${child} is listed by ${node.id}`);
    }
    if (node.parentId === null ? !doc.frames[node.id] : !doc.nodes[node.parentId]) problems.push(`${node.id} has no place`);
    if (node.text && node.children.length > 0) problems.push(`${node.id} has text and layers`);
  }
  for (const node of Object.values(doc.nodes)) if (node.parentId !== null && listed.get(node.id) !== 1) problems.push(`${node.id} is listed ${listed.get(node.id) ?? 0} times`);
  for (const frame of Object.values(doc.frames)) {
    if (!doc.nodes[frame.id]) problems.push(`${frame.id} has no root layer`);
    if (doc.pages.filter((page) => page.frameIds.includes(frame.id)).length !== 1) problems.push(`${frame.id} is not on one page`);
  }
  return problems;
}
