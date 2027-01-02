import { SANS } from "../core/baseline.ts";
import { type Box, cropOf, LABEL, type Picture, type PictureRequest, planPicture, SHEET_BACKGROUND } from "../core/picture.ts";
import { rootIdOf } from "../core/tree.ts";
import type { CanvasDoc } from "../core/types.ts";
import { FrameRenderer } from "./frameRenderer.ts";
import { applyTransparentIsolation, buildForeignObjectSvg, prepareForPicture } from "./snapshot.ts";

interface Cut {
  readonly html: string;
  readonly box: Box;
  readonly board: { readonly width: number; readonly height: number };
  readonly label: string;
}

/** Lays an artboard out away from the screen and cuts out the asked part. */
function cutOut(doc: CanvasDoc, id: string, request: PictureRequest): Cut {
  const frameId = rootIdOf(doc, id);
  const frame = frameId ? doc.frames[frameId] : undefined;
  if (!frameId || !frame) throw new Error(`No artboard or layer ${id}`);
  const renderer = new FrameRenderer(frameId);
  renderer.host.style.cssText = `position:fixed;left:-30000px;top:0;width:${frame.width}px;height:${frame.height}px;pointer-events:none`;
  document.body.append(renderer.host);
  try {
    renderer.render(doc);
    const root = renderer.elementOf(frameId)!;
    const board = renderer.host.getBoundingClientRect();
    const rect = (id === frameId ? renderer.host : renderer.elementOf(id))?.getBoundingClientRect();
    const target = rect && { x: rect.left - board.left, y: rect.top - board.top, width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
    const box = target && target.width > 0 && target.height > 0 ? cropOf(frame, target, request) : null;
    if (!box) throw new Error("A hidden or empty layer has no picture");
    prepareForPicture(doc, frameId, root);
    if (request.transparent) applyTransparentIsolation(doc, root, frameId, id);
    return { html: new XMLSerializer().serializeToString(root), box, board: frame, label: doc.nodes[id]!.name };
  } finally {
    renderer.host.remove();
  }
}

async function load(svg: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  return image;
}

/** Draws a part of a layer, a smaller picture, or several artboards on one sheet. Letters are drawn anew at the asked size. */
export async function drawPicture(doc: CanvasDoc, request: PictureRequest): Promise<Picture> {
  const cuts = request.ids.map((id) => cutOut(doc, id, request));
  const plan = planPicture(cuts.map((cut) => cut.box), request);
  const canvas = document.createElement("canvas");
  canvas.width = plan.width;
  canvas.height = plan.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser cannot draw the picture");
  const isSheet = cuts.length > 1;
  if (isSheet && !request.transparent) {
    context.fillStyle = SHEET_BACKGROUND;
    context.fillRect(0, 0, plan.width, plan.height);
  }
  if (isSheet) {
    context.font = `12px ${SANS}`;
    context.textBaseline = "middle";
  }
  // One after another, because each holds a whole artboard in memory.
  for (const [i, { html, box, board, label }] of cuts.entries()) {
    const tile = plan.tiles[i]!;
    // Always the whole artboard at this size, of which the tile shows a part. Then a part has the same pixels as the whole picture.
    const area = { x: Math.min(0, box.x), y: Math.min(0, box.y), right: Math.max(board.width, box.x + box.width), bottom: Math.max(board.height, box.y + box.height) };
    const [width, height] = [(area.right - area.x) * plan.scale, (area.bottom - area.y) * plan.scale];
    const image = await load(buildForeignObjectSvg({
      frameWidth: board.width, frameHeight: board.height, cropX: area.x, cropY: area.y, cropWidth: area.right - area.x, cropHeight: area.bottom - area.y, scale: plan.scale, bodyHtml: html, outWidth: width, outHeight: height, ...(request.transparent ? { background: "transparent" } : {}),
    }));
    context.save();
    context.beginPath();
    context.rect(tile.x, tile.y, tile.width, tile.height);
    context.clip();
    context.drawImage(image, tile.x - (box.x - area.x) * plan.scale, tile.y - (box.y - area.y) * plan.scale, width, height);
    context.restore();
    if (isSheet) {
      context.fillStyle = "#111827";
      context.fillText(`${i + 1}. ${label}`, tile.x, tile.y - LABEL / 2, Math.max(40, tile.width));
    }
  }
  return { dataUrl: canvas.toDataURL("image/png"), width: plan.width, height: plan.height, scale: plan.scale };
}
