import { IconButton } from "../../components/controls.tsx";
import type { IconName } from "../../components/icons.tsx";
import { useT } from "../../app/locale.ts";
import type { LayerPatchOp } from "../../core/types.ts";
import { dominantAxis, tidyShifts } from "../../core/arrange.ts";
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
  const camera = view.camera.drawn;
  return nodes.flatMap(({ id }) => {
    const rect = view.overlay.rectOf(id);
    return rect ? [{ id, rect: screenRectToCanvas(rect, camera) }] : [];
  });
}

/** Aligns and distributes artboards and free layers. A layer in a row or column aligns itself across that direction. */
export function ArrangeBar({ bench }: { bench: Bench }) {
  const t = useT();
  const { view, doc, nodes, editor, locked } = bench;
  const boards = nodes.every((node) => doc.frames[node.id]);
  const styleOf = (id: string) => {
    const element = view.stage.styledElementOf(id);
    return element ? getComputedStyle(element) : null;
  };
  const free = !boards && nodes.every((node) => !doc.frames[node.id] && styleOf(node.id)?.position === "absolute");
  const parents = nodes.map((node) => node.parentId ? view.stage.styledElementOf(node.parentId) : null);
  const axes = new Set(parents.map((parent) => parent && getComputedStyle(parent).display.includes("flex") ? flowAxis(parent) : null));
  const parentId = nodes[0]?.parentId;
  const parent = parentId ? doc.nodes[parentId] : null;
  const flow = parents[0] && getComputedStyle(parents[0]);
  const flexAxis = !boards && !free && parent && flow?.display.includes("flex") && nodes.every((node) => node.parentId === parentId)
    ? flowAxis(parents[0]!) : null;
  // Changing the parent's gap would also move unselected siblings. Mixed
  // positioned children and wrapped lines cannot share one equal interval.
  const fullFlexGroup = flexAxis && flow?.flexWrap === "nowrap" && parent?.children.length === nodes.length
    && nodes.every(({ id }) => styleOf(id)?.position !== "absolute" && styleOf(id)?.display !== "none");
  /** The direction in which a layer in the flow can choose its own place. */
  const cross: Axis | null = boards || free || axes.size !== 1 ? null : axes.has("x") ? "y" : axes.has("y") ? "x" : null;

  const mixed = !boards && nodes.some((node) => doc.frames[node.id]);
  const partialFlex = flexAxis && !fullFlexGroup;
  const flexReason = flow?.flexWrap !== "nowrap" ? "Select a single unwrapped flex group" : "Select all items in the flex group";
  const why = locked ? "Locked" : mixed ? "Select only artboards, or only layers" : partialFlex ? flexReason : fullFlexGroup ? "Use the flex direction" : boards ? "Select two or more artboards" : "Set Place to Free, or put it in a row or column";
  const canAlign = (edge: Edge) => !locked && (boards ? nodes.length > 1 : free || cross === axisOf(edge));
  const canSpread = (axis: Axis) => !locked && nodes.length > 2 && (boards || free || (fullFlexGroup && flexAxis === axis));
  const canTidy = canSpread("x") || canSpread("y");

  const move = (axis: Axis, shifts: readonly Shift[], label: string) => {
    if (fullFlexGroup && flexAxis === axis) {
      editor.edit([{ op: "update_style", nodeId: parentId!, styles: { "justify-content": "space-between", gap: null, "row-gap": null, "column-gap": null } }], label);
      return;
    }
    const ops = shifts.filter((shift) => Math.round(shift.by) !== 0).map(({ id, by: distance }): LayerPatchOp => {
      const by = Math.round(distance);
      const frame = doc.frames[id];
      if (frame) return { op: "update_style", nodeId: id, styles: axis === "x" ? { left: frame.x + by } : { top: frame.y + by } };
      const now = Number.parseFloat(styleOf(id)?.[axis === "x" ? "left" : "top"] ?? "") || 0;
      return { op: "update_style", nodeId: id, styles: axis === "x" ? { left: Math.round(now + by), right: null } : { top: Math.round(now + by), bottom: null } };
    });
    editor.edit(ops, label);
  };
  const tidy = () => {
    if (fullFlexGroup) {
      const reset = nodes.filter((node) => node.styles["align-self"] && node.styles["align-self"] !== "auto")
        .map((node): LayerPatchOp => ({ op: "update_style", nodeId: node.id, styles: { "align-self": null } }));
      editor.edit([
        { op: "update_style", nodeId: parentId!, styles: { "justify-content": "space-between", "align-items": "center", gap: null, "row-gap": null, "column-gap": null } },
        ...reset,
      ], "Auto tidy-up");
      return;
    }
    const items = itemsOf(bench);
    if (items.length !== nodes.length) return;
    const axis = dominantAxis(items);
    const shifts = tidyShifts(items, axis);
    const ops = shifts.flatMap(({ id, x, y }): LayerPatchOp[] => {
      const frame = doc.frames[id];
      if (frame) return [{ op: "update_style", nodeId: id, styles: { left: frame.x + Math.round(x), top: frame.y + Math.round(y) } }];
      const style = styleOf(id);
      if (!style) return [];
      const nowX = Number.parseFloat(style.left) || 0;
      const nowY = Number.parseFloat(style.top) || 0;
      return [{ op: "update_style", nodeId: id, styles: { left: Math.round(nowX + x), top: Math.round(nowY + y), right: null, bottom: null } }];
    });
    if (ops.length === nodes.length) editor.edit(ops, "Auto tidy-up");
  };
  const align = (edge: Edge) => {
    if (cross) return bench.set({ "align-self": SELF[edge] }, "Align");
    const items = itemsOf(bench);
    const camera = view.camera.drawn;
    const box = nodes.length === 1 && nodes[0]!.parentId ? view.overlay.rectOf(nodes[0]!.parentId) : null;
    const within = box ? screenRectToCanvas(box, camera) : unionRects(items.map((item) => item.rect));
    if (within) move(axisOf(edge), alignShifts(items, edge, within), "Align");
  };
  return (
    <div className="arrange" role="toolbar" aria-label={t("Arrange")}>
      {EDGES.map(([edge, icon, label]) => (
        <IconButton key={edge} icon={icon} label={t(label)} disabled={!canAlign(edge)} title={canAlign(edge) ? t(label) : `${t(label)}. ${t(why)}`} onClick={() => align(edge)} />
      ))}
      <IconButton icon="spreadX" label={t("Distribute across")} disabled={!canSpread("x")} title={canSpread("x") ? t("Distribute across") : `${t("Distribute across")}. ${t(nodes.length <= 2 ? "Select three or more" : why)}`} onClick={() => move("x", spreadShifts(itemsOf(bench), "x"), "Distribute")} />
      <IconButton icon="spreadY" label={t("Distribute down")} disabled={!canSpread("y")} title={canSpread("y") ? t("Distribute down") : `${t("Distribute down")}. ${t(nodes.length <= 2 ? "Select three or more" : why)}`} onClick={() => move("y", spreadShifts(itemsOf(bench), "y"), "Distribute")} />
      <IconButton icon="fit" label={t("Auto tidy-up")} disabled={!canTidy} title={canTidy ? t("Auto tidy-up") : `${t("Auto tidy-up")}. ${t(nodes.length <= 2 ? "Select three or more" : why)}`} onClick={tidy} />
    </div>
  );
}
