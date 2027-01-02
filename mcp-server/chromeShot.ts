import { access } from "node:fs/promises";
import { exportInlineHtml, escapeText } from "../src/core/codegen.ts";
import { type Box, cropOf, LABEL, type Picture, type PictureRequest, planPicture, SHEET_BACKGROUND } from "../src/core/picture.ts";
import { rootIdOf } from "../src/core/tree.ts";
import type { CanvasDoc } from "../src/core/types.ts";
import { ToolError } from "../src/mcp/engine.ts";
import { askPage, drawPage, type View } from "./browser.ts";

const PLACES: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = {
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
  linux: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/microsoft-edge"],
  win32: ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"],
};

export async function findChrome(): Promise<string> {
  for (const path of [process.env.CHROME_PATH, ...(PLACES[process.platform] ?? [])]) {
    if (path && (await access(path).then(() => true, () => false))) return path;
  }
  throw new ToolError("needs_browser", "A screenshot of a document file needs Chrome, Chromium or Edge. Install one or set CHROME_PATH");
}

const MAX_SIDE = 8192;

/** The pages hold checked content and no script. Nothing in them may load anything. */
const page = (style: string, body: string) => `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>html,body{margin:0;overflow:hidden}${style}</style>${body}`;
const sizeOf = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
const toUrl = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;

async function tell<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw error instanceof ToolError ? error : new ToolError("screenshot_failed", error instanceof Error ? error.message : "The picture could not be drawn");
  }
}

/** Where layers are in their artboards. All are measured in one page, each artboard alone in a box of its own, as it is drawn. */
async function measure(chrome: string, doc: CanvasDoc, ids: readonly string[]): Promise<Box[]> {
  const boards = ids.map((id) => doc.frames[rootIdOf(doc, id)!]!);
  const whole = boards.map((board): Box => ({ x: 0, y: 0, width: board.width, height: board.height }));
  if (ids.every((id, i) => id === boards[i]!.id)) return whole;
  const marked = boards.map((board, i) => `<div class="b" id="${ids[i]}" style="width:${board.width}px;height:${board.height}px">${exportInlineHtml(doc, board.id, { includeNodeIds: true })}</div>`);
  const view: View = { width: Math.max(...boards.map((board) => board.width)), height: Math.max(...boards.map((board) => board.height)), scale: 1 };
  const found = await askPage<[number, number, number, number][]>(chrome, page(".b{position:absolute;left:0;top:0}", marked.join("")), view,
    `[...document.querySelectorAll(".b")].map(b=>{const o=b.getBoundingClientRect(),t=b.querySelector('[data-node-id="'+b.id+'"]'),r=t?t.getBoundingClientRect():{x:0,y:0,width:0,height:0};return[r.x-o.x,r.y-o.y,r.width,r.height]})`);
  return whole.map((board, i) => (ids[i] === boards[i]!.id ? board : { x: found[i]![0], y: found[i]![1], width: Math.ceil(found[i]![2]), height: Math.ceil(found[i]![3]) }));
}
const isEmpty = (box: Box) => box.width <= 0 || box.height <= 0;
const nothing = () => new ToolError("screenshot_failed", "A hidden or empty layer has no picture");

/** Draws a part of a layer, a smaller picture, or several artboards on one sheet, as `src/renderer/picture.ts` does in the app. */
export const chromePicture = (doc: CanvasDoc, request: PictureRequest): Promise<Picture> => tell((async () => {
  const chrome = await findChrome();
  const boards = request.ids.map((id) => doc.frames[rootIdOf(doc, id)!]!);
  const boxes = (await measure(chrome, doc, request.ids)).map((target, i) => (isEmpty(target) ? null : cropOf(boards[i]!, target, request)));
  if (boxes.some((box) => box === null)) throw nothing();
  const plan = planPicture(boxes as Box[], request);
  const isSheet = boxes.length > 1;
  const clear = request.transparent === true;
  const tiles = plan.tiles.map((tile, i) => {
    const box = boxes[i]!;
    const [id, board] = [request.ids[i]!, boards[i]!.id];
    // Everything around the layer keeps its room and is not drawn.
    // The rules hold only in this tile, because another one can show the same artboard. What the design itself hides stays hidden.
    const at = (layer: string) => `#t${i} [data-node-id="${layer}"]`;
    const only = !clear ? "" : id === board ? `<style>${at(id)}{background:transparent!important}</style>`
      : `<style>${at(board)},${at(board)} *:not(${at(id)},${at(id)} *){visibility:hidden!important}${at(id)}{visibility:visible}</style>`;
    const label = isSheet ? `<div class="l" style="left:${tile.x}px;top:${tile.y - LABEL}px;width:${tile.width}px">${i + 1}. ${escapeText(doc.nodes[id]!.name)}</div>` : "";
    return `${label}<div class="t" id="t${i}" style="left:${tile.x}px;top:${tile.y}px;width:${tile.width}px;height:${tile.height}px"><div class="i" style="left:${-box.x * plan.scale}px;top:${-box.y * plan.scale}px;width:${boards[i]!.width}px;height:${boards[i]!.height}px;transform:scale(${plan.scale})">${only}${exportInlineHtml(doc, board, { includeNodeIds: clear })}</div></div>`;
  });
  const html = page(`body{background:${clear ? "transparent" : isSheet ? SHEET_BACKGROUND : "#ffffff"}}.t,.i,.l{position:absolute}.t{overflow:hidden;background:${clear ? "transparent" : "#ffffff"}}.i{transform-origin:0 0}.l{font:12px/${LABEL}px system-ui,sans-serif;color:#111827;white-space:nowrap;overflow:hidden}`, tiles.join(""));
  const png = await drawPage(chrome, html, { width: plan.width, height: plan.height, scale: 1, clear });
  return { dataUrl: toUrl(png), ...sizeOf(png), scale: plan.scale };
})());

/** Draws a layer or artboard whole, with an installed browser, because this process has none. */
export const chromeScreenshot = (doc: CanvasDoc, id: string, scale: 1 | 2 | 3): Promise<{ dataUrl: string; width: number; height: number }> => tell((async () => {
  const chrome = await findChrome();
  const [box] = (await measure(chrome, doc, [id])) as [Box];
  if (isEmpty(box)) throw nothing();
  if (box.width * scale > MAX_SIDE || box.height * scale > MAX_SIDE) throw new ToolError("screenshot_failed", `The image would be larger than ${MAX_SIDE} px on one side`);
  const png = await drawPage(chrome, page(`body{position:absolute;left:${-box.x}px;top:${-box.y}px}`, exportInlineHtml(doc, rootIdOf(doc, id)!)), { width: box.width, height: box.height, scale });
  return { dataUrl: toUrl(png), ...sizeOf(png) };
})());
