import { exportInlineHtml } from "./codegen.ts";
import { hash } from "./hash.ts";
import { rootIdOf } from "./tree.ts";
import type { CanvasDoc } from "./types.ts";

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PictureRequest {
  /** Artboards or layers. More than one make a sheet with a label above each. */
  readonly ids: readonly string[];
  readonly scale: number;
  /** The widest the picture may be. A sheet without one stays small, and with one grows up to it. */
  readonly maxWidth?: number;
  /** The part of the artboard or layer to draw, in its own pixels from its top left corner. */
  readonly region?: Box;
  /** Pixels of the artboard to show around a layer. */
  readonly pad?: number;
  /** Only the layer itself, without the artboard behind it. */
  readonly transparent?: boolean;
}

export interface Picture {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

/** Larger pictures are made smaller on the way to a model, which blurs them. */
export const LONGEST_SIDE = 2000;
const SHEET_WIDTH = 1440;
/** About what one screen of 1440 x 900 costs a model. A sheet is for an overview, so it must not cost more than that by itself. */
const SHEET_PIXELS = 1_300_000;
const GAP = 16;
export const LABEL = 20;
export const SHEET_BACKGROUND = "#e5e7eb";

/** What to cut out of an artboard of `board` size for the layer at `target`. Null if nothing of it is left. */
export function cropOf(board: { readonly width: number; readonly height: number }, target: Box, { region, pad = 0 }: Pick<PictureRequest, "region" | "pad">): Box | null {
  const wanted = region
    ? { x: target.x + region.x, y: target.y + region.y, width: region.width, height: region.height }
    : { x: target.x - pad, y: target.y - pad, width: target.width + pad * 2, height: target.height + pad * 2 };
  // A layer that reaches over the edge of its artboard is drawn whole. Only what the caller adds stays inside.
  const limit = region ? target : pad > 0 ? { x: Math.min(0, target.x), y: Math.min(0, target.y), width: Math.max(board.width, target.x + target.width), height: Math.max(board.height, target.y + target.height) } : wanted;
  const [left, top] = [Math.max(wanted.x, limit.x), Math.max(wanted.y, limit.y)];
  const right = Math.min(wanted.x + wanted.width, limit.x + limit.width);
  const bottom = Math.min(wanted.y + wanted.height, limit.y + limit.height);
  return right - left > 0 && bottom - top > 0 ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

export interface Plan {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  /** Where each box goes. In a sheet its label stands in the `LABEL` pixels above. */
  readonly tiles: readonly Box[];
}

const whole = (value: number) => Math.max(1, Math.round(value));

/**
 * One box fills the picture. Several stand in rows on a sheet, all at one scale. Without `maxWidth` the sheet has at most
 * `SHEET_PIXELS`.
 */
export function planPicture(boxes: readonly Box[], { scale, maxWidth }: Pick<PictureRequest, "scale" | "maxWidth">): Plan {
  if (boxes.length === 1) {
    const { width, height } = boxes[0]!;
    const fitted = Math.min(scale, (maxWidth ?? LONGEST_SIDE) / width, LONGEST_SIDE / width, LONGEST_SIDE / height);
    const size = { width: whole(width * fitted), height: whole(height * fitted) };
    return { ...size, scale: fitted, tiles: [{ x: 0, y: 0, ...size }] };
  }
  const limit = Math.min(maxWidth ?? SHEET_WIDTH, LONGEST_SIDE);
  const widest = Math.max(...boxes.map((box) => box.width));
  const layout = (columns: number, most: number): Plan => {
    const room = (limit - GAP * (columns + 1)) / columns;
    const rows = Array.from({ length: Math.ceil(boxes.length / columns) }, (_, i) => boxes.slice(i * columns, (i + 1) * columns));
    const tall = rows.reduce((sum, row) => sum + Math.max(...row.map((box) => box.height)), 0);
    const fitted = Math.max(0.01, Math.min(most, room / widest, (LONGEST_SIDE - rows.length * (GAP + LABEL + 1) - GAP) / tall));
    let y = GAP;
    const tiles = rows.flatMap((row) => {
      const at = y + LABEL;
      y = at + whole(Math.max(...row.map((box) => box.height)) * fitted) + GAP;
      return row.map((box, i) => ({ x: GAP + i * (whole(widest * fitted) + GAP), y: at, width: whole(box.width * fitted), height: whole(box.height * fitted) }));
    });
    return { width: GAP + columns * (whole(widest * fitted) + GAP), height: y, scale: fitted, tiles };
  };
  const layouts = boxes.map((_, i) => {
    let plan = layout(i + 1, scale);
    // Labels and gaps do not shrink, so the right scale is found in a few steps.
    for (let step = 0; maxWidth === undefined && step < 8 && plan.width * plan.height > SHEET_PIXELS && plan.scale > 0.02; step += 1) plan = layout(i + 1, plan.scale * Math.sqrt(SHEET_PIXELS / (plan.width * plan.height)) * 0.995);
    return plan;
  });
  // The largest pictures win. Among equals the sheet with the fewest pixels does, because pixels are what it costs.
  return layouts.reduce((best, plan) => (plan.scale > best.scale * 1.001 || (plan.scale > best.scale * 0.999 && plan.width * plan.height < best.width * best.height) ? plan : best));
}

/** Raise it when the same document is drawn in another way. */
const PAINTER = 1;

/**
 * A key for what a picture of each `id` shows. It follows the markup of the whole artboard, because a neighbour can push a layer
 * away. A `rev` would not do: a new name raises it and looks the same, and a changed token looks different and does not raise it.
 */
export function pictureKeys(doc: CanvasDoc, { ids, ...rest }: PictureRequest): string[] {
  const boards = new Map<string, string>();
  return ids.map((id) => {
    const frameId = rootIdOf(doc, id)!;
    const { width, height } = doc.frames[frameId]!;
    if (!boards.has(frameId)) boards.set(frameId, hash(exportInlineHtml(doc, frameId)));
    // On a sheet everything is smaller the more there is on it.
    return hash(JSON.stringify([PAINTER, boards.get(frameId), width, height, id, rest, ids.length]));
  });
}
