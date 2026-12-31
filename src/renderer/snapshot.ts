import type { CanvasDoc } from "../core/types.ts";
import { rootIdOf } from "../core/tree.ts";
import { FrameRenderer, SHADOW_CSS } from "./frameRenderer.ts";

export interface Snapshot {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

const MAX_SIDE = 8192;

/**
 * Draws an artboard, or the part of it that a layer covers, as a PNG. The artboard is rendered off screen at full size and
 * drawn through an SVG with a `data:` URL, which does not taint the canvas and needs no network.
 */
export async function snapshot(doc: CanvasDoc, id: string, scale: 1 | 2): Promise<Snapshot> {
  const frameId = rootIdOf(doc, id);
  const frame = frameId ? doc.frames[frameId] : null;
  if (!frameId || !frame) throw new Error(`No artboard or layer ${id}`);
  const renderer = new FrameRenderer(frameId);
  renderer.host.style.cssText = `position:fixed;left:-30000px;top:0;width:${frame.width}px;height:${frame.height}px;pointer-events:none`;
  document.body.append(renderer.host);
  let svg: string;
  let width: number;
  let height: number;
  try {
    renderer.render(doc);
    const board = renderer.host.getBoundingClientRect();
    const layer = id === frameId ? board : renderer.elementOf(id)!.getBoundingClientRect();
    width = Math.max(1, Math.ceil(layer.width));
    height = Math.max(1, Math.ceil(layer.height));
    if (width * scale > MAX_SIDE || height * scale > MAX_SIDE) throw new Error(`The image would be larger than ${MAX_SIDE} px on one side`);
    if (layer.width === 0 || layer.height === 0) throw new Error("A hidden or empty layer has no picture");
    const body = new XMLSerializer().serializeToString(renderer.elementOf(frameId)!);
    const css = SHADOW_CSS.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="${layer.left - board.left} ${layer.top - board.top} ${width} ${height}"><foreignObject x="0" y="0" width="${frame.width}" height="${frame.height}"><div xmlns="http://www.w3.org/1999/xhtml" style="width:${frame.width}px;height:${frame.height}px"><style>${css}</style>${body}</div></foreignObject></svg>`;
  } finally {
    renderer.host.remove();
  }
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser cannot draw the picture");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { dataUrl: canvas.toDataURL("image/png"), width: canvas.width, height: canvas.height };
}

export function dataUrlToBlob(dataUrl: string): Blob {
  const [head = "", body = ""] = dataUrl.split(",");
  const bytes = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  return new Blob([bytes], { type: /data:([^;]+)/.exec(head)?.[1] ?? "image/png" });
}
