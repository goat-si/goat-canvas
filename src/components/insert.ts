import { applyLayerPatches, PatchError } from "../core/patch.ts";
import { ancestorsOf, isLocked, rootIdOf } from "../core/tree.ts";
import type { CanvasDoc, LayerNodeInput, LayerPatchOp, PatchResult } from "../core/types.ts";
import type { CanvasView } from "../interaction/canvasView.ts";
import { canHold } from "../interaction/drop.ts";
import { addPreset } from "../interaction/presets.ts";
import { FrameRenderer } from "../renderer/frameRenderer.ts";
import type { Editor } from "../state/editor.ts";
import type { ArtboardSize } from "./blocks.ts";

export const addArtboard = (editor: Editor, view: CanvasView, size: ArtboardSize): void => addPreset(editor, view, size as Parameters<typeof addPreset>[2]);

export interface Place {
  readonly parentId: string;
  readonly index: number;
}
interface Wanted {
  readonly node: LayerNodeInput;
  readonly name: string;
  readonly wide: boolean;
  /** Width of the artboard that is made when no artboard can take the layer. */
  readonly width?: number;
  /** Always makes a new artboard. */
  readonly alone?: boolean;
}

/** The artboard nearest to the middle of the view that is not locked. */
function nearestFrame(view: CanvasView): string | null {
  const { doc, pageId } = view.editor.state;
  const middle = { x: view.viewport.clientWidth / 2, y: view.viewport.clientHeight / 2 };
  let best: { id: string; far: number } | null = null;
  for (const id of doc.pages.find((page) => page.id === pageId)?.frameIds ?? []) {
    const rect = view.overlay.rectOf(id);
    if (!rect || doc.nodes[id]?.locked) continue;
    const far = Math.hypot(Math.max(rect.x - middle.x, 0, middle.x - rect.x - rect.width), Math.max(rect.y - middle.y, 0, middle.y - rect.y - rect.height));
    if (!best || far < best.far) best = { id, far };
  }
  return best?.id ?? null;
}

/** Where a new layer goes. null means that it needs an artboard of its own. */
export function placeFor(doc: CanvasDoc, anchor: string | null, wide: boolean): Place | null {
  if (!anchor || !doc.nodes[anchor] || isLocked(doc, anchor)) return null;
  if (wide) {
    const root = doc.nodes[rootIdOf(doc, anchor) ?? ""];
    const sideways = root?.styles.display?.includes("flex") && !root.styles["flex-direction"]?.startsWith("column");
    if (!root || sideways || !canHold(doc, root.id)) return null;
    const top = [anchor, ...ancestorsOf(doc, anchor).map((node) => node.id)].at(-2);
    return { parentId: root.id, index: top ? root.children.indexOf(top) + 1 : root.children.length };
  }
  let id = anchor;
  // A box that holds something already is a finished thing, such as a card. The next one goes beside it, as with paste.
  if (canHold(doc, id) && (doc.frames[id] || doc.nodes[id]!.children.length === 0)) return { parentId: id, index: doc.nodes[id]!.children.length };
  while (doc.nodes[id]?.parentId) {
    const parentId = doc.nodes[id]!.parentId!;
    if (canHold(doc, parentId)) return { parentId, index: doc.nodes[parentId]!.children.indexOf(id) + 1 };
    id = parentId;
  }
  return null;
}

/** The height an artboard would have if its content could take the room it wants. */
export function naturalHeight(doc: CanvasDoc, frameId: string): number {
  const renderer = new FrameRenderer(frameId);
  renderer.host.style.cssText = `position:fixed;left:-30000px;top:0;width:${doc.frames[frameId]!.width}px;pointer-events:none`;
  document.body.append(renderer.host);
  try {
    renderer.render(doc);
    renderer.preview(frameId, { height: "auto" });
    return Math.ceil(renderer.elementOf(frameId)!.getBoundingClientRect().height);
  } finally {
    renderer.host.remove();
  }
}

/** An artboard grows by what was added. One that was cut off on purpose stays cut off. */
export function grownHeight(height: number, before: number, after: number): number {
  return before > height ? height + Math.max(0, after - before) : Math.max(height, after);
}

/** The ops of one insert, with the new height of the artboard in the same step. */
export function insertOps(doc: CanvasDoc, pageId: string, place: Place | null, { node, name, width = 1280 }: Wanted): LayerPatchOp[] {
  if (!place) {
    const board = (height: number): LayerPatchOp => ({ op: "insert", parentId: pageId, node: { tag: "section", name, styles: { width, height, background: "#ffffff" }, children: [node] } });
    const trial = applyLayerPatches(doc, [board(900)]);
    return [board(naturalHeight(trial.doc, trial.created[0]!) || 900)];
  }
  const insert: LayerPatchOp = { op: "insert", parentId: place.parentId, index: place.index, node };
  const frameId = rootIdOf(doc, place.parentId)!;
  const { height } = doc.frames[frameId]!;
  const grown = grownHeight(height, naturalHeight(doc, frameId), naturalHeight(applyLayerPatches(doc, [insert]).doc, frameId));
  return grown > height ? [insert, { op: "update_style", nodeId: frameId, styles: { height: grown } }] : [insert];
}

/** Puts a block or imported HTML on the canvas as one undo step, selects it and brings it into view. */
export function insertLayer(editor: Editor, view: CanvasView, wanted: Wanted): boolean {
  view.text.finish();
  const { doc, pageId, selection } = editor.state;
  const anchor = selection[0] && !isLocked(doc, selection[0]) ? selection[0] : wanted.wide ? null : nearestFrame(view);
  const place = wanted.alone ? null : placeFor(doc, anchor, wanted.wide);
  let ops: LayerPatchOp[];
  try {
    ops = insertOps(doc, pageId, place, wanted);
  } catch (error) {
    if (!(error instanceof PatchError)) throw error;
    editor.toast(`${wanted.name} could not be added`, { detail: error.message.replace(/^op \d+: /, ""), tone: "error" });
    return false;
  }
  const pick = (result: PatchResult) => (place || wanted.alone ? result.created : result.doc.nodes[result.created[0]!]?.children ?? []);
  if (!editor.edit(ops, `Insert ${wanted.name}`, pick)) return false;
  requestAnimationFrame(() => (place ? view.reveal(editor.state.selection[0] ?? "") : view.fitSelection()));
  return true;
}
