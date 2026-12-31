import { IconButton } from "../../components/controls.tsx";
import type { IconName } from "../../components/icons.tsx";
import type { LayerPatchOp } from "../../core/types.ts";
import { flowAxis } from "../../interaction/drop.ts";
import { unionRects } from "../../renderer/camera.ts";
import { alignShifts, type Axis, axisOf, type Edge, type Item, type Shift, spreadShifts } from "../../core/rects.ts";
import { screenRectToCanvas } from "../../interaction/snapGuides.ts";
import type { Bench } from "../useBench.ts";

const EDGES: readonly (readonly [Edge, IconName, string])[] = [
  ["left", "alignLeft", "Align left edges"], ["center", "alignCenter", "Align centers"], ["right", "alignRight", "Align right edges"],
  ["top", "alignTop", "Align top edges"], ["middle", "alignMiddle", "Align middles"], ["bottom", "alignBottom", "Align bottom edges"],
];
const SELF: Readonly<Record<Edge, string>> = { left: "flex-start", center: "center", right: "flex-end", top: "flex-start", middle: "center", bottom: "flex-end" };

/** Where layers are on the canvas, whatever the zoom. */
function itemsOf({ view, nodes }: Bench): Item[] {
  const camera = view.camera.camera;
  return nodes.flatMap(({ id }) => {
    const rect = view.overlay.rectOf(id);
    return rect ? [{ id, rect: screenRectToCanvas(rect, camera) }] : [];
  });
}

/** Aligns and distributes artboards and free layers. A layer in a row or column aligns itself across that direction. */
export function ArrangeBar({ bench }: { bench: Bench }) {
  const { view, doc, nodes, editor, locked } = bench;
  const boards = nodes.every((node) => doc.frames[node.id]);
  const styleOf = (id: string) => {
    const element = view.stage.styledElementOf(id);
    return element ? getComputedStyle(element) : null;
  };
  const free = !boards && nodes.every((node) => !doc.frames[node.id] && styleOf(node.id)?.position === "absolute");
  const parents = nodes.map((node) => (node.parentId ? view.stage.styledElementOf(node.parentId) : null));
  const axes = new Set(parents.map((parent) => (parent && getComputedStyle(parent).display.includes("flex") ? flowAxis(parent) : null)));
  /** The direction in which a layer in the flow can choose its own place. */
  const cross: Axis | null = boards || free || axes.size !== 1 ? null : axes.has("x") ? "y" : axes.has("y") ? "x" : null;

  const mixed = !boards && nodes.some((node) => doc.frames[node.id]);
  const why = locked ? "Locked" : mixed ? "Select only artboards, or only layers" : boards ? "Select two or more artboards" : "Set Place to Free, or put it in a row or column";
  const canAlign = (edge: Edge) => !locked && (boards ? nodes.length > 1 : free || cross === axisOf(edge));
  const canSpread = !locked && (boards || free) && nodes.length > 2;

  const move = (axis: Axis, shifts: readonly Shift[], label: string) => {
    const ops = shifts.filter((shift) => Math.round(shift.by) !== 0).map(({ id, by: distance }): LayerPatchOp => {
      const by = Math.round(distance);
      const frame = doc.frames[id];
      if (frame) return { op: "update_style", nodeId: id, styles: axis === "x" ? { left: frame.x + by } : { top: frame.y + by } };
      const now = Number.parseFloat(styleOf(id)?.[axis === "x" ? "left" : "top"] ?? "") || 0;
      return { op: "update_style", nodeId: id, styles: axis === "x" ? { left: Math.round(now + by), right: null } : { top: Math.round(now + by), bottom: null } };
    });
    editor.edit(ops, label);
  };
  const align = (edge: Edge) => {
    if (cross) return bench.set({ "align-self": SELF[edge] }, "Align");
    const items = itemsOf(bench);
    const camera = view.camera.camera;
    const box = nodes.length === 1 && nodes[0]!.parentId ? view.overlay.rectOf(nodes[0]!.parentId) : null;
    const within = box ? screenRectToCanvas(box, camera) : unionRects(items.map((item) => item.rect));
    if (within) move(axisOf(edge), alignShifts(items, edge, within), "Align");
  };
  return (
    <div className="arrange" role="toolbar" aria-label="Arrange">
      {EDGES.map(([edge, icon, label]) => (
        <IconButton key={edge} icon={icon} label={label} disabled={!canAlign(edge)} title={canAlign(edge) ? label : `${label}. ${why}`} onClick={() => align(edge)} />
      ))}
      <IconButton icon="spreadX" label="Distribute across" disabled={!canSpread} title={canSpread ? "Distribute across" : "Distribute across. Select three or more"} onClick={() => move("x", spreadShifts(itemsOf(bench), "x"), "Distribute")} />
      <IconButton icon="spreadY" label="Distribute down" disabled={!canSpread} title={canSpread ? "Distribute down" : "Distribute down. Select three or more"} onClick={() => move("y", spreadShifts(itemsOf(bench), "y"), "Distribute")} />
    </div>
  );
}
