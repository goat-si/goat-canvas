import { type ArrangeMode, dominantAxis, tidyShifts } from "../core/arrange.ts";
import { exportCanvasFile } from "../core/codegen.ts";
import { pathOf } from "../core/find.ts";
import { type AlignMode, alignLayerPatches, areaAround, canMove, hasOwnPlace, isUpright, layerRect, moveLayerPatches, type Rect } from "../core/geometry.ts";
import { exportPrototypeHtml } from "../core/prototypeExport.ts";
import { rootIdOf, subtreeIds, topMost } from "../core/tree.ts";
import type { CanvasDoc, LayerPatchOp } from "../core/types.ts";
import { exportFrameSvg, measureFrameLayout } from "../renderer/snapshot.ts";
import { asManyAsFit } from "./budget.ts";
import { ToolError } from "./engine.ts";

type Answer = Record<string, unknown>;

/** Every component with what an agent needs to place it: its name, where it is, and the names of the words in it. */
export function listComponents(doc: CanvasDoc): Answer {
  const uses = new Map<string, number>();
  for (const node of Object.values(doc.nodes)) if (node.instanceOf) uses.set(node.instanceOf, (uses.get(node.instanceOf) ?? 0) + 1);
  const masters = doc.pages.flatMap((page) => page.frameIds).flatMap((id) => subtreeIds(doc.nodes, id)).filter((id) => doc.nodes[id]!.component);
  const describe = (id: string) => {
    const inside = subtreeIds(doc.nodes, id);
    const frameId = rootIdOf(doc, id)!;
    const words = inside.flatMap((layer) => (doc.nodes[layer]!.text?.trim() ? [doc.nodes[layer]!.name] : []));
    return { id, name: doc.nodes[id]!.name, frameId, rev: doc.frames[frameId]!.rev, ...(id === frameId ? {} : { path: pathOf(doc, id) }), layers: inside.length, instances: uses.get(id) ?? 0, texts: words.slice(0, 6) };
  };
  return asManyAsFit(masters, (shown) => ({
    total: masters.length, components: shown.map(describe),
    ...(shown.length < masters.length ? { truncated: true, hint: "Find the others by name with find_layers" } : {}),
  }));
}

const MODES: Readonly<Record<string, AlignMode>> = {
  "align-left": "left", "align-center": "center-x", "align-right": "right", "align-top": "top", "align-middle": "center-y", "align-bottom": "bottom", "distribute-h": "distribute-h", "distribute-v": "distribute-v",
};

/** Lines up artboards or absolute layers, from where they are drawn. */
export function arrangeOps(doc: CanvasDoc, ids: readonly string[], mode: ArrangeMode, gap: number | undefined): LayerPatchOp[] {
  const fixed = ids.filter((id) => !hasOwnPlace(doc, id));
  if (fixed.length > 0) {
    throw new ToolError("invalid_target", "Only artboards and layers with position: absolute have a place of their own. Others follow their parent: change its gap, justify-content or align-items", { nodeIds: fixed.slice(0, 20) });
  }
  const chosen = topMost(doc, ids);
  const measured: Record<string, Rect> = {};
  for (const frameId of new Set(chosen.map((id) => rootIdOf(doc, id)!))) {
    const frame = doc.frames[frameId]!;
    const layout = measureFrameLayout(doc, frameId);
    // An estimate is good enough to describe a layer, and not to move one.
    if (layout.measured) for (const [id, rect] of layout.rects) if (id !== frameId) measured[id] = { ...rect, x: rect.x + frame.x, y: rect.y + frame.y };
  }
  const rects = new Map(chosen.map((id) => [id, isUpright(doc, id) ? layerRect(doc, id, { measured }) : null]));
  const axes = mode === "tidy" ? (["x", "y"] as const) : /left|center|right|-h$/.test(mode) ? (["x"] as const) : (["y"] as const);
  const lost = chosen.filter((id) => !rects.get(id) || !axes.every((axis) => canMove(doc, id, axis, { measured })) || (chosen.length === 1 && !doc.frames[id] && mode !== "tidy" && !areaAround(doc, id, { measured })));
  if (lost.length > 0) {
    throw new ToolError("invalid_target", "The place of some layers is not known. They are hidden, or a transform puts them or the box around them in their place, or nothing is drawn here and they or the boxes around them have no place and size in px. Nothing was applied", { nodeIds: lost.slice(0, 20) });
  }
  if (mode !== "tidy") return alignLayerPatches(doc, chosen, MODES[mode]!, { measured });
  const items = chosen.map((id) => ({ id, rect: rects.get(id)! }));
  return moveLayerPatches(doc, tidyShifts(items, dominantAxis(items), gap), { measured });
}

/** Larger exports belong into a file and not into a conversation. */
const MAX_ASSET = 30_000;

export function readAsset(doc: CanvasDoc, id: string | undefined, format: "svg" | "prototype-html" | "canvas-json"): Answer {
  const page = doc.pages.find((item) => item.id === id);
  const need = (what: string): never => {
    throw new ToolError("invalid_args", `${format} needs ${what}`, { path: "read_asset.id" });
  };
  const write = (): string => {
    if (format === "canvas-json") return exportCanvasFile(doc);
    const frameId = id !== undefined && doc.nodes[id] ? rootIdOf(doc, id) : null;
    if (format === "prototype-html") return exportPrototypeHtml(doc, page?.id ?? (frameId ? doc.frames[frameId]!.pageId : need("a page or artboard ID")));
    if (!frameId) return need("an artboard or layer ID");
    return exportFrameSvg(doc, id!).svg;
  };
  let content: string;
  try {
    content = write();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("export_failed", error instanceof Error ? error.message : "The export failed");
  }
  if (content.length > MAX_ASSET) {
    throw new ToolError("asset_too_large", `The ${format} export has ${content.length} characters, more than ${MAX_ASSET}. Export a smaller part, or ask the person to save it with Export in the app`, { chars: content.length, maxChars: MAX_ASSET });
  }
  const mimeType = { svg: "image/svg+xml", "prototype-html": "text/html", "canvas-json": "application/json" }[format];
  const isEstimated = format === "svg" && !measureFrameLayout(doc, rootIdOf(doc, id!)!).measured;
  return { ...(id !== undefined ? { id } : {}), format, mimeType, chars: content.length, ...(isEstimated ? { estimated: true, hint: "Nothing is drawn here, so places and sizes are estimated. Use the open app or screenshot for exact ones" } : {}), content };
}
