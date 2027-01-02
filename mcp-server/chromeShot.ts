import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { exportInlineHtml, escapeText } from "../src/core/codegen.ts";
import { type Box, cropOf, LABEL, type Picture, type PictureRequest, planPicture, SHEET_BACKGROUND } from "../src/core/picture.ts";
import { rootIdOf } from "../src/core/tree.ts";
import type { CanvasDoc } from "../src/core/types.ts";
import { ToolError } from "../src/mcp/engine.ts";

const run = promisify(execFile);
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

const page = (style: string, body: string, script = "") => `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-goat'"><style>html,body{margin:0;overflow:hidden}${style}</style>${body}${script}`;
const FLAGS = ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check"];

/** Draws a part of a layer, a smaller picture, or several artboards on one sheet, as `src/renderer/picture.ts` does in the app. */
export async function chromePicture(doc: CanvasDoc, request: PictureRequest): Promise<Picture> {
  const chrome = await findChrome();
  const folder = await mkdtemp(join(tmpdir(), "goat-canvas-"));
  try {
    const file = join(folder, "page.html");
    const start = (extra: string[], width: number, height: number) => run(chrome, [...FLAGS, `--user-data-dir=${join(folder, "profile")}`, `--window-size=${width},${height}`, ...extra, pathToFileURL(file).href], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    const boards = request.ids.map((id) => doc.frames[rootIdOf(doc, id)!]!);
    let targets = boards.map((board): Box => ({ x: 0, y: 0, width: board.width, height: board.height }));
    if (request.ids.some((id, i) => id !== boards[i]!.id)) {
      // All layers are measured in one go. Each artboard stands alone in its own box, as it does when it is drawn.
      const marked = request.ids.map((id, i) => `<div class="b" id="${id}" style="width:${boards[i]!.width}px;height:${boards[i]!.height}px">${exportInlineHtml(doc, boards[i]!.id, { includeNodeIds: true })}</div>`);
      await writeFile(file, page(".b{position:absolute;left:0;top:0}", marked.join(""), `<script nonce="goat">document.title=JSON.stringify([...document.querySelectorAll(".b")].map(b=>{const o=b.getBoundingClientRect(),t=b.querySelector('[data-node-id="'+b.id+'"]'),r=t?t.getBoundingClientRect():{x:0,y:0,width:0,height:0};return[r.x-o.x,r.y-o.y,r.width,r.height]}))</script>`));
      const { stdout } = await start(["--dump-dom"], Math.max(...boards.map((board) => board.width)), Math.max(...boards.map((board) => board.height)));
      const found = JSON.parse(/<title>(\[.*?\])<\/title>/.exec(stdout)?.[1] ?? "[]") as [number, number, number, number][];
      targets = targets.map((whole, i) => (request.ids[i] === boards[i]!.id ? whole : { x: found[i]?.[0] ?? 0, y: found[i]?.[1] ?? 0, width: Math.ceil(found[i]?.[2] ?? 0), height: Math.ceil(found[i]?.[3] ?? 0) }));
    }
    const boxes = targets.map((target, i) => (target.width > 0 && target.height > 0 ? cropOf(boards[i]!, target, request) : null));
    if (boxes.some((box) => box === null)) throw new ToolError("screenshot_failed", "A hidden or empty layer has no picture");
    const plan = planPicture(boxes as Box[], request);
    const isSheet = boxes.length > 1;
    const clear = request.transparent === true;
    const tiles = plan.tiles.map((tile, i) => {
      const box = boxes[i]!;
      const id = request.ids[i]!;
      const isBoard = id === boards[i]!.id;
      // Everything around the layer keeps its room and is not drawn.
      // The rules hold only in this tile, because another one can show the same artboard. What the design itself hides stays hidden.
      const at = (layer: string) => `#t${i} [data-node-id="${layer}"]`;
      const only = !clear ? "" : isBoard ? `<style>${at(id)}{background:transparent!important}</style>`
        : `<style>${at(boards[i]!.id)},${at(boards[i]!.id)} *:not(${at(id)},${at(id)} *){visibility:hidden!important}${at(id)}{visibility:visible}</style>`;
      const label = isSheet ? `<div class="l" style="left:${tile.x}px;top:${tile.y - LABEL}px;width:${tile.width}px">${i + 1}. ${escapeText(doc.nodes[request.ids[i]!]!.name)}</div>` : "";
      return `${label}<div class="t" id="t${i}" style="left:${tile.x}px;top:${tile.y}px;width:${tile.width}px;height:${tile.height}px"><div class="i" style="left:${-box.x * plan.scale}px;top:${-box.y * plan.scale}px;width:${boards[i]!.width}px;height:${boards[i]!.height}px;transform:scale(${plan.scale})">${only}${exportInlineHtml(doc, boards[i]!.id, { includeNodeIds: clear })}</div></div>`;
    });
    await writeFile(file, page(`body{background:${clear ? "transparent" : isSheet ? SHEET_BACKGROUND : "#ffffff"}}.t,.i,.l{position:absolute}.t{overflow:hidden;background:${clear ? "transparent" : "#ffffff"}}.i{transform-origin:0 0}.l{font:12px/${LABEL}px system-ui,sans-serif;color:#111827;white-space:nowrap;overflow:hidden}`, tiles.join("")));
    const picture = join(folder, "picture.png");
    await start([`--screenshot=${picture}`, ...(clear ? ["--default-background-color=00000000"] : [])], plan.width, plan.height);
    const data = await readFile(picture);
    return { dataUrl: `data:image/png;base64,${data.toString("base64")}`, width: data.readUInt32BE(16), height: data.readUInt32BE(20), scale: plan.scale };
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Draws with an installed browser, because this process has none. The page holds checked content and no script from it. */
export async function chromeScreenshot(doc: CanvasDoc, id: string, scale: 1 | 2 | 3): Promise<{ dataUrl: string; width: number; height: number }> {
  const chrome = await findChrome();
  const frameId = rootIdOf(doc, id)!;
  const frame = doc.frames[frameId]!;
  const folder = await mkdtemp(join(tmpdir(), "goat-canvas-"));
  try {
    const page = join(folder, "page.html");
    const picture = join(folder, "picture.png");
    // The layer is found by the ID that the export writes down, and measured in a first run.
    const html = (style: string, script = "") => `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-goat'"><style>html,body{margin:0;overflow:hidden}${style}</style>${exportInlineHtml(doc, frameId, { includeNodeIds: true })}${script}`;
    const start = async (extra: string[], width: number, height: number) => run(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${join(folder, "profile")}`, `--force-device-scale-factor=${scale}`, `--window-size=${width},${height}`, ...extra, pathToFileURL(page).href], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    let box = { x: 0, y: 0, width: frame.width, height: frame.height };
    if (id !== frameId) {
      await writeFile(page, html("", `<script nonce="goat">const r=document.querySelector('[data-node-id="${id}"]').getBoundingClientRect();document.title=JSON.stringify([r.x,r.y,r.width,r.height])</script>`));
      const { stdout } = await start(["--dump-dom"], frame.width, frame.height);
      const [x, y, width, height] = JSON.parse(/<title>(\[[^<]*\])<\/title>/.exec(stdout)?.[1] ?? "[0,0,0,0]") as [number, number, number, number];
      if (!width || !height) throw new ToolError("screenshot_failed", "A hidden or empty layer has no picture");
      box = { x, y, width: Math.ceil(width), height: Math.ceil(height) };
    }
    if (box.width * scale > MAX_SIDE || box.height * scale > MAX_SIDE) {
      throw new ToolError("screenshot_failed", `The image would be larger than ${MAX_SIDE} px on one side`);
    }
    await writeFile(page, html(`body{position:absolute;left:${-box.x}px;top:${-box.y}px}`));
    await start([`--screenshot=${picture}`], box.width, box.height);
    const data = await readFile(picture);
    return { dataUrl: `data:image/png;base64,${data.toString("base64")}`, width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
